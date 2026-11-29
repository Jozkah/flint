use crate::gguf::helpers;
use crate::gguf::types::{GgufMetadata, KVCacheError, KVCacheEstimate};
use std::collections::HashMap;
use std::fs::File;
use std::io::BufReader;

/// True when the URL's host is a loopback address or `localhost`.
fn is_loopback_url(url: &str) -> bool {
    let rest = url.split_once("://").map_or(url, |(_, r)| r);
    let auth = rest.split(['/', '?', '#']).next().unwrap_or("");
    let auth = auth.rsplit('@').next().unwrap_or(auth);
    let host = if let Some(v6) = auth.strip_prefix('[') {
        v6.split(']').next().unwrap_or("")
    } else {
        auth.split(':').next().unwrap_or("")
    };
    host.eq_ignore_ascii_case("localhost")
        || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// True for a path that names a remote file rather than a local one. The one
/// scheme check every gguf entry point shares, so a URL is never read as a path.
pub fn is_remote(path: &str) -> bool {
    path.starts_with("http://") || path.starts_with("https://")
}

/// Whether the host of `url` is an address that is never a model server: the
/// link-local range (cloud metadata endpoints live at 169.254.169.254), the
/// unspecified address, multicast or broadcast. Loopback and LAN addresses
/// stay allowed (a local model server is a use of this), and so does any host
/// name; this only shuts the literal addresses a webview-supplied URL has no
/// business reaching (O08-019).
pub(crate) fn is_forbidden_remote_host(url: &reqwest::Url) -> bool {
    use std::net::IpAddr;
    let Some(host) = url.host_str() else {
        return true;
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    let Ok(ip) = host.parse::<IpAddr>() else {
        return false;
    };
    let ip = match ip {
        IpAddr::V6(v6) => v6.to_ipv4_mapped().map_or(IpAddr::V6(v6), IpAddr::V4),
        v4 => v4,
    };
    match ip {
        IpAddr::V4(v4) => {
            v4.is_link_local() || v4.is_unspecified() || v4.is_multicast() || v4.is_broadcast()
        }
        IpAddr::V6(v6) => {
            v6.is_unspecified() || v6.is_multicast() || (v6.segments()[0] & 0xffc0) == 0xfe80
        }
    }
}

/// Parses `path` as an http(s) URL a remote gguf fetch may use.
pub(crate) fn check_remote_url(path: &str) -> Result<reqwest::Url, String> {
    let url = reqwest::Url::parse(path).map_err(|e| format!("Invalid model URL: {e}"))?;
    if !matches!(url.scheme(), "http" | "https") {
        return Err("Only http and https model URLs can be read".to_string());
    }
    if !url.username().is_empty() || url.password().is_some() {
        return Err("A model URL cannot carry credentials".to_string());
    }
    if is_forbidden_remote_host(&url) {
        return Err("That model URL points at an address that is not a model server".to_string());
    }
    Ok(url)
}

/// The same check on every redirect hop, so a public URL cannot bounce the
/// fetch onto an address the first check refused.
pub(crate) fn remote_redirect_policy() -> reqwest::redirect::Policy {
    reqwest::redirect::Policy::custom(|attempt| {
        if attempt.previous().len() >= 5 {
            attempt.error("too many redirects")
        } else if is_forbidden_remote_host(attempt.url()) {
            attempt.error("redirected to an address that is not a model server")
        } else {
            attempt.follow()
        }
    })
}

/// Runs a parse over a gguf, local or remote.
///
/// A remote file is fetched in range chunks and the parse retried after each
/// one, since neither the KV section nor the tensor-info block has a length
/// known up front. `what` names the parse in the error, which is all that
/// differs between callers -- the fetch loop is shared so the chunking rules
/// cannot drift apart.
async fn parse_gguf<T, F>(path: &str, what: &str, parse: F) -> Result<T, String>
where
    F: Fn(&mut (dyn ReadSeek + '_)) -> std::io::Result<T>,
{
    if is_remote(path) {
        check_remote_url(path)?;
        // Remote: read in growing chunks until successful
        let mut builder = reqwest::Client::builder()
            .redirect(remote_redirect_policy())
            .connect_timeout(std::time::Duration::from_secs(15))
            .timeout(std::time::Duration::from_secs(120));
        // A loopback server is never behind the user's proxy. Honouring an
        // HTTP_PROXY here made fetches from a local server fail whenever a
        // proxy env var was set (including by a parallel test in this process).
        if is_loopback_url(path) {
            builder = builder.no_proxy();
        }
        let client = builder
            .build()
            .map_err(|e| format!("Failed to build HTTP client: {e}"))?;
        // The first chunk is 2 MiB (the KV section of nearly every model fits)
        // and each retry asks for twice the last, so a header that needs more
        // is re-parsed a handful of times, not once per 2 MiB up to the cap.
        const FIRST_CHUNK: usize = 2 * 1024 * 1024;
        const LARGEST_CHUNK: usize = 32 * 1024 * 1024;
        let mut chunk_size = FIRST_CHUNK;
        let max_total_size = 120 * 1024 * 1024; // Don't exceed 120MB total
        let mut total_downloaded = 0;
        let mut accumulated_data = Vec::new();

        while total_downloaded < max_total_size {
            let start = total_downloaded;
            let end = std::cmp::min(start + chunk_size - 1, max_total_size - 1);

            let mut resp = client
                .get(path)
                .header("Range", format!("bytes={}-{}", start, end))
                .send()
                .await
                .map_err(|e| format!("Failed to fetch chunk {}-{}: {}", start, end, e))?;

            let status = resp.status();
            if status == reqwest::StatusCode::OK {
                // The server ignored Range and is sending the whole file from
                // byte 0. Appending it as "the next chunk" would duplicate the
                // file, and reading it with bytes() would pull down every byte
                // of a multi-GB model. Stream it once, up to the cap, instead.
                let mut data = Vec::new();
                let mut parsed_at = 0;
                loop {
                    let next = resp
                        .chunk()
                        .await
                        .map_err(|e| format!("Failed to read response: {}", e))?;
                    let done = match next {
                        Some(bytes) => {
                            data.extend_from_slice(&bytes);
                            data.len() >= max_total_size
                        }
                        None => true,
                    };
                    if done || data.len() - parsed_at >= FIRST_CHUNK {
                        parsed_at = data.len();
                        let mut cursor = std::io::Cursor::new(data.as_slice());
                        if let Ok(parsed) = parse(&mut cursor) {
                            return Ok(parsed);
                        }
                    }
                    if done {
                        break;
                    }
                }
                return Err(format!("Could not read {} from downloaded data", what));
            }
            if status != reqwest::StatusCode::PARTIAL_CONTENT {
                return Err(format!(
                    "Failed to fetch {} from {}: HTTP {}",
                    what, path, status
                ));
            }

            let chunk_data = resp
                .bytes()
                .await
                .map_err(|e| format!("Failed to read chunk response: {}", e))?;

            accumulated_data.extend_from_slice(&chunk_data);
            total_downloaded += chunk_data.len();

            // Try parsing after each chunk
            let mut cursor = std::io::Cursor::new(accumulated_data.as_slice());
            if let Ok(parsed) = parse(&mut cursor) {
                return Ok(parsed);
            }

            // If we got less data than expected, we've reached EOF
            if chunk_data.len() < chunk_size {
                break;
            }
            chunk_size = (chunk_size * 2).min(LARGEST_CHUNK);
        }
        Err(format!("Could not read {} from downloaded data", what))
    } else {
        // Local: use streaming file reader
        let file =
            File::open(path).map_err(|e| format!("Failed to open local file {}: {}", path, e))?;
        let mut reader = BufReader::new(file);

        parse(&mut reader).map_err(|e| format!("Failed to parse {}: {}", what, e))
    }
}

/// One trait object for the two readers `parse_gguf` hands out, so the parse
/// closure does not have to be generic over both.
pub trait ReadSeek: std::io::Read + std::io::Seek {}
impl<T: std::io::Read + std::io::Seek> ReadSeek for T {}

// read gguf metadata
pub async fn read_gguf_metadata_internal(path: String) -> Result<GgufMetadata, String> {
    parse_gguf(&path, "GGUF metadata", |r: &mut (dyn ReadSeek + '_)| {
        helpers::read_gguf_metadata(r)
    })
    .await
}

/// Which of `names` exist as tensors in the gguf. See `find_gguf_tensors` for
/// why this is an exact-name question rather than a listing.
pub async fn find_gguf_tensors_internal(
    path: String,
    names: Vec<String>,
) -> Result<Vec<String>, String> {
    parse_gguf(&path, "GGUF tensor names", |r: &mut (dyn ReadSeek + '_)| {
        helpers::find_gguf_tensors(r, &names)
    })
    .await
}

/// Size of one KV cache element in 1/32 bytes, so block-quantized types stay
/// integral (q8_0 is 34 bytes per 32 elements). Unknown names fall back to f16.
fn kv_cache_units_per_element(cache_type: Option<&str>) -> u64 {
    match cache_type.map(|t| t.trim().to_ascii_lowercase()).as_deref() {
        Some("f32") => 128,
        Some("q8_0") => 34,
        Some("q5_1") => 24,
        Some("q5_0") => 22,
        Some("q4_1") => 20,
        Some("q4_0") | Some("iq4_nl") => 18,
        _ => 64, // f16, bf16 and anything unrecognised
    }
}

/// Estimate KVCache size from a given metadata
pub async fn estimate_kv_cache_internal(
    meta: HashMap<String, String>,
    ctx_size: Option<u64>,
    cache_type_k: Option<&str>,
    cache_type_v: Option<&str>,
) -> Result<KVCacheEstimate, KVCacheError> {
    log::info!("Received ctx_size parameter: {:?}", ctx_size);
    let arch = meta
        .get("general.architecture")
        .ok_or(KVCacheError::ArchitectureNotFound)?;

    // Number of layers
    let n_layer_key = format!("{}.block_count", arch);
    let n_layer = meta
        .get(&n_layer_key)
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&n| n > 0)
        .ok_or(KVCacheError::BlockCountInvalid)?;

    // Attention heads (use kv heads if present, else full heads)
    let n_head_key = format!("{}.attention.head_count", arch);
    let n_head_kv_key = format!("{}.attention.head_count_kv", arch);
    let n_head = meta
        .get(&n_head_kv_key)
        .and_then(|s| parse_head_count(s))
        .filter(|&n| n > 0)
        .unwrap_or_else(|| {
            meta.get(&n_head_key)
                .and_then(|s| parse_head_count(s))
                .unwrap_or(0)
        });
    if n_head == 0 {
        return Err(KVCacheError::HeadCountInvalid);
    }
    // Hybrid models (LFM2/LFM3) give head_count_kv one entry per layer, with
    // 0 on the conv/recurrent layers that hold no KV cache. Summing that array
    // counts only the attention layers; n_layer * the averaged head count
    // charges the conv layers too.
    let layer_kv_heads = meta
        .get(&n_head_kv_key)
        .and_then(|s| parse_u64_array(s))
        .filter(|v| v.len() as u64 == n_layer && v.iter().any(|&n| n > 0));

    // Key/value dimensions
    let key_len_key = format!("{}.attention.key_length", arch);
    let val_len_key = format!("{}.attention.value_length", arch);

    let mut key_len = meta
        .get(&key_len_key)
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);
    let mut val_len = meta
        .get(&val_len_key)
        .and_then(|s| s.parse::<u64>().ok())
        .unwrap_or(0);

    // Fallback: calculate from embedding_length if key/val lengths not found
    if key_len == 0 || val_len == 0 {
        let emb_len_key = format!("{}.embedding_length", arch);
        let emb_len = meta
            .get(&emb_len_key)
            .and_then(|s| s.parse::<u64>().ok())
            .unwrap_or(0);

        if emb_len > 0 && n_head > 0 {
            // For most transformers: head_dim = embedding_length / total_heads
            let total_heads = meta
                .get(&n_head_key)
                .and_then(|s| s.parse::<u64>().ok())
                .filter(|&n| n > 0)
                .unwrap_or(n_head);

            // Only fill in the length that is missing: a key or value length
            // the file does declare is authoritative, and architectures with
            // asymmetric attention have key_length != value_length.
            let head_dim = emb_len / total_heads;
            if key_len == 0 {
                key_len = head_dim;
            }
            if val_len == 0 {
                val_len = head_dim;
            }

            log::info!(
                "Calculated key_len and val_len from embedding_length: {} / {} heads = {} per head",
                emb_len,
                total_heads,
                head_dim
            );
        }
    }

    if key_len == 0 || val_len == 0 {
        return Err(KVCacheError::EmbeddingLengthInvalid);
    }

    // Context length
    let max_ctx_key = format!("{}.context_length", arch);
    let max_ctx = meta
        .get(&max_ctx_key)
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&n| n > 0)
        .ok_or(KVCacheError::ContextLengthInvalid)?;
    let ctx_len = ctx_size.map(|size| size.min(max_ctx)).unwrap_or(max_ctx);

    // Sliding window if present
    let sliding_key = format!("{}.attention.sliding_window", arch);
    let sliding_window = meta
        .get(&sliding_key)
        .and_then(|s| s.parse::<u64>().ok())
        .filter(|&n| n > 0);
    // Which layers use the sliding window, one bool per layer (LFM3, some
    // Gemma conversions). Without it only the average estimate below works.
    let sliding_pattern_key = format!("{}.attention.sliding_window_pattern", arch);
    let sliding_pattern = meta
        .get(&sliding_pattern_key)
        .and_then(|s| parse_bool_array(s))
        .filter(|v| v.len() as u64 == n_layer);

    let units_k = kv_cache_units_per_element(cache_type_k);
    let units_v = kv_cache_units_per_element(cache_type_v);

    // Every factor below comes from the file's own metadata. Release builds
    // disable overflow checks, so plain arithmetic on a crafted or corrupt
    // value would wrap to a small, plausible-looking estimate. Checked
    // arithmetic turns that into an error instead.
    let overflow = || KVCacheError::SizeOverflow;

    // KV heads summed over every layer
    let total_kv_heads = match &layer_kv_heads {
        Some(heads) => heads.iter().try_fold(0u64, |acc, &n| acc.checked_add(n)),
        None => n_layer.checked_mul(n_head),
    }
    .ok_or_else(overflow)?;

    // KV units (32 per byte) one head holds for one token
    let units_per_head = key_len
        .checked_mul(units_k)
        .and_then(|k| val_len.checked_mul(units_v).and_then(|v| k.checked_add(v)))
        .ok_or_else(overflow)?;

    // Per-token KV size
    let kv_per_token = units_per_head
        .checked_mul(total_kv_heads)
        .map(|v| v / 32)
        .ok_or_else(overflow)?;

    // Pure full-attention cost
    let full_cost = ctx_len.checked_mul(kv_per_token).ok_or_else(overflow)?;

    // Pure sliding-window cost (tiny, only keeps last W tokens)
    let sliding_cost = match sliding_window {
        Some(w) => Some(
            ctx_len
                .min(w)
                .checked_mul(kv_per_token)
                .ok_or_else(overflow)?,
        ),
        None => None,
    };

    let chosen_size = if let (Some(w), Some(pattern)) = (sliding_window, &sliding_pattern) {
        // The file says which layers slide, so size each layer exactly: a
        // sliding layer keeps at most W tokens, the rest keep the context.
        let swa_heads = pattern
            .iter()
            .enumerate()
            .filter(|(_, &slides)| slides)
            .map(|(i, _)| layer_kv_heads.as_ref().map_or(n_head, |h| h[i]))
            .try_fold(0u64, |acc, n| acc.checked_add(n))
            .ok_or_else(overflow)?;
        let full_heads = total_kv_heads - swa_heads;
        let exact = ctx_len
            .checked_mul(full_heads)
            .and_then(|f| {
                ctx_len
                    .min(w)
                    .checked_mul(swa_heads)
                    .and_then(|s| f.checked_add(s))
            })
            .and_then(|t| t.checked_mul(units_per_head))
            .map(|v| v / 32)
            .ok_or_else(overflow)?;
        log::info!(
            "KV estimate (per-layer SWA pattern, window {}) -> {} bytes (~{:.2} MB)",
            ctx_len.min(w),
            exact,
            exact as f64 / (1024.0 * 1024.0)
        );
        exact
    } else if let Some(slide) = sliding_cost {
        // Middle estimate: average of sliding + full when only a window is declared
        let middle = full_cost / 2 + slide / 2 + (full_cost % 2 + slide % 2) / 2;
        log::info!(
            "KV estimates -> sliding: {} bytes (~{:.2} MB), full: {} bytes (~{:.2} MB), middle: {} bytes (~{:.2} MB)",
            slide,
            slide as f64 / (1024.0 * 1024.0),
            full_cost,
            full_cost as f64 / (1024.0 * 1024.0),
            middle,
            middle as f64 / (1024.0 * 1024.0)
        );
        middle
    } else {
        log::info!(
            "KV estimate (no SWA detected) -> full: {} bytes (~{:.2} MB)",
            full_cost,
            full_cost as f64 / (1024.0 * 1024.0)
        );
        full_cost
    };

    Ok(KVCacheEstimate {
        size: chosen_size,
        per_token_size: kv_per_token,
    })
}

#[cfg(test)]
mod remote_fetch_status_tests {
    use super::*;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    /// Serves every request with the same status line and body.
    async fn serve(status: &'static str, body: Vec<u8>) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move {
            while let Ok((mut sock, _)) = listener.accept().await {
                let body = body.clone();
                tokio::spawn(async move {
                    let mut req = Vec::new();
                    let mut buf = [0u8; 1024];
                    while !req.windows(4).any(|w| w == b"\r\n\r\n") {
                        match sock.read(&mut buf).await {
                            Ok(0) | Err(_) => return,
                            Ok(n) => req.extend_from_slice(&buf[..n]),
                        }
                    }
                    let head = format!(
                        "HTTP/1.1 {}\r\nContent-Length: {}\r\nConnection: close\r\n\r\n",
                        status,
                        body.len()
                    );
                    let _ = sock.write_all(head.as_bytes()).await;
                    let _ = sock.write_all(&body).await;
                    let _ = sock.shutdown().await;
                });
            }
        });
        format!("http://{}/model.gguf", addr)
    }

    fn read_all(r: &mut (dyn ReadSeek + '_)) -> std::io::Result<Vec<u8>> {
        let mut out = Vec::new();
        r.read_to_end(&mut out)?;
        if out.starts_with(b"GGUF") {
            Ok(out)
        } else {
            Err(std::io::Error::new(std::io::ErrorKind::InvalidData, "not gguf"))
        }
    }

    // Regression for #161: an HTTP error must be reported, not parsed as bytes.
    #[tokio::test]
    async fn an_http_error_is_reported_with_its_status() {
        let url = serve("404 Not Found", b"GGUF-looking error page".to_vec()).await;
        let err = parse_gguf(&url, "GGUF metadata", read_all).await.unwrap_err();
        assert!(err.contains("404"), "status missing from error: {err}");
    }

    #[tokio::test]
    async fn a_server_ignoring_range_yields_the_file_once() {
        let body = b"GGUF-whole-file".to_vec();
        let url = serve("200 OK", body.clone()).await;
        let data = parse_gguf(&url, "GGUF metadata", read_all).await.unwrap();
        assert_eq!(data, body);
    }

    #[tokio::test]
    async fn a_partial_content_response_is_parsed() {
        let body = b"GGUF-range".to_vec();
        let url = serve("206 Partial Content", body.clone()).await;
        let data = parse_gguf(&url, "GGUF metadata", read_all).await.unwrap();
        assert_eq!(data, body);
    }
}

#[cfg(test)]
mod kv_estimate_fallback_tests {
    use super::*;

    fn meta(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    // Regression for #66: a declared key_length must survive when only
    // value_length is missing (and vice versa).
    #[tokio::test]
    async fn declared_key_length_is_kept_when_value_length_is_missing() {
        let m = meta(&[
            ("general.architecture", "llama"),
            ("llama.block_count", "2"),
            ("llama.attention.head_count", "4"),
            ("llama.attention.key_length", "192"),
            ("llama.embedding_length", "512"),
            ("llama.context_length", "100"),
        ]);
        let est = estimate_kv_cache_internal(m, None, None, None).await.unwrap();
        // key 192 (declared) + value 512/4 = 128 (derived)
        assert_eq!(est.per_token_size, 2 * 4 * (192 + 128) * 2);
    }

    #[tokio::test]
    async fn quantized_cache_types_shrink_the_estimate() {
        let m = meta(&[
            ("general.architecture", "llama"),
            ("llama.block_count", "2"),
            ("llama.attention.head_count", "4"),
            ("llama.attention.key_length", "128"),
            ("llama.attention.value_length", "128"),
            ("llama.embedding_length", "512"),
            ("llama.context_length", "100"),
        ]);
        let f16 = estimate_kv_cache_internal(m.clone(), None, None, None).await.unwrap();
        assert_eq!(f16.per_token_size, 2 * 4 * (128 + 128) * 2);
        let q8 = estimate_kv_cache_internal(m.clone(), None, Some("q8_0"), Some("q8_0"))
            .await
            .unwrap();
        assert_eq!(q8.per_token_size, 2 * 4 * (128 + 128) * 34 / 32);
        let mixed = estimate_kv_cache_internal(m, None, Some("f16"), Some("q4_0"))
            .await
            .unwrap();
        assert_eq!(mixed.per_token_size, 2 * 4 * (128 * 64 + 128 * 18) / 32);
    }

    #[tokio::test]
    async fn declared_value_length_is_kept_when_key_length_is_missing() {
        let m = meta(&[
            ("general.architecture", "llama"),
            ("llama.block_count", "2"),
            ("llama.attention.head_count", "4"),
            ("llama.attention.value_length", "64"),
            ("llama.embedding_length", "512"),
            ("llama.context_length", "100"),
        ]);
        let est = estimate_kv_cache_internal(m, None, None, None).await.unwrap();
        assert_eq!(est.per_token_size, 2 * 4 * (128 + 64) * 2);
    }

    #[tokio::test]
    async fn both_lengths_missing_still_derive_from_embedding_length() {
        let m = meta(&[
            ("general.architecture", "llama"),
            ("llama.block_count", "2"),
            ("llama.attention.head_count", "4"),
            ("llama.embedding_length", "512"),
            ("llama.context_length", "100"),
        ]);
        let est = estimate_kv_cache_internal(m, None, None, None).await.unwrap();
        assert_eq!(est.per_token_size, 2 * 4 * (128 + 128) * 2);
    }
}

#[cfg(test)]
mod kv_estimate_overflow_tests {
    use super::*;

    fn meta(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    // Regression for #154: implausible metadata must be rejected, not wrapped.
    #[tokio::test]
    async fn implausible_metadata_is_an_error_not_a_wrapped_estimate() {
        let m = meta(&[
            ("general.architecture", "llama"),
            ("llama.block_count", "18446744073709551615"),
            ("llama.attention.head_count", "4294967296"),
            ("llama.attention.key_length", "4294967296"),
            ("llama.attention.value_length", "4294967296"),
            ("llama.context_length", "4096"),
        ]);
        let err = estimate_kv_cache_internal(m, None, None, None).await.unwrap_err();
        assert!(matches!(err, KVCacheError::SizeOverflow));
    }

    #[tokio::test]
    async fn context_multiplication_overflow_is_an_error() {
        let m = meta(&[
            ("general.architecture", "llama"),
            ("llama.block_count", "32"),
            ("llama.attention.head_count", "32"),
            ("llama.attention.key_length", "128"),
            ("llama.attention.value_length", "128"),
            ("llama.context_length", "18446744073709551615"),
        ]);
        let err = estimate_kv_cache_internal(m, None, None, None).await.unwrap_err();
        assert!(matches!(err, KVCacheError::SizeOverflow));
    }

    #[tokio::test]
    async fn ordinary_metadata_still_estimates() {
        let m = meta(&[
            ("general.architecture", "llama"),
            ("llama.block_count", "32"),
            ("llama.attention.head_count", "32"),
            ("llama.attention.key_length", "128"),
            ("llama.attention.value_length", "128"),
            ("llama.context_length", "4096"),
        ]);
        let est = estimate_kv_cache_internal(m, None, None, None).await.unwrap();
        assert_eq!(est.per_token_size, 32 * 32 * 256 * 2);
        assert_eq!(est.size, 4096 * 32 * 32 * 256 * 2);
    }
}

/// A head count as the metadata map renders it: a scalar, or a short array
/// (`[8, 8, 0, 8]`) for hybrid and per-layer-varying architectures. An array
/// is averaged over its non-zero entries, which are the layers that hold a KV
/// cache.
fn parse_head_count(s: &str) -> Option<u64> {
    let s = s.trim();
    if let Ok(n) = s.parse::<u64>() {
        return Some(n);
    }
    let inner = s.strip_prefix('[')?.strip_suffix(']')?;
    let vals: Vec<u64> = inner
        .split(',')
        .filter_map(|v| v.trim().parse::<u64>().ok())
        .filter(|&n| n > 0)
        .collect();
    if vals.is_empty() {
        return None;
    }
    Some(vals.iter().sum::<u64>().div_ceil(vals.len() as u64))
}

/// A per-layer integer array as the metadata map renders it (`[0, 0, 4]`),
/// zeros included. `None` for a scalar, a skipped array or any bad entry.
fn parse_u64_array(s: &str) -> Option<Vec<u64>> {
    let inner = s.trim().strip_prefix('[')?.strip_suffix(']')?;
    inner.split(',').map(|v| v.trim().parse::<u64>().ok()).collect()
}

/// A per-layer bool array as the metadata map renders it (`[false, true]`).
fn parse_bool_array(s: &str) -> Option<Vec<bool>> {
    let inner = s.trim().strip_prefix('[')?.strip_suffix(']')?;
    inner
        .split(',')
        .map(|v| match v.trim() {
            "true" | "1" => Some(true),
            "false" | "0" => Some(false),
            _ => None,
        })
        .collect()
}

#[cfg(test)]
mod remote_scheme_tests {
    use super::{check_remote_url, is_remote};

    #[test]
    fn link_local_and_other_non_server_addresses_are_refused() {
        for bad in [
            "http://169.254.169.254/latest/meta-data/",
            "https://169.254.1.1/x.gguf",
            "http://[fe80::1]/x.gguf",
            "http://[::ffff:169.254.169.254]/x.gguf",
            "http://0.0.0.0/x.gguf",
            "http://224.0.0.1/x.gguf",
            "http://user:pw@huggingface.co/x.gguf",
            "ftp://huggingface.co/x.gguf",
        ] {
            assert!(check_remote_url(bad).is_err(), "{bad} should be refused");
        }
    }

    #[test]
    fn public_loopback_and_lan_model_servers_stay_allowed() {
        for ok in [
            "https://huggingface.co/x/resolve/main/y.gguf",
            "http://127.0.0.1:8080/y.gguf",
            "http://localhost:8080/y.gguf",
            "http://[::1]:8080/y.gguf",
            "http://192.168.1.20:8000/y.gguf",
        ] {
            assert!(check_remote_url(ok).is_ok(), "{ok} should be allowed");
        }
    }

    #[test]
    fn both_http_schemes_are_remote_and_paths_are_not() {
        assert!(is_remote("https://huggingface.co/x/y.gguf"));
        assert!(is_remote("http://127.0.0.1:8080/y.gguf"));
        assert!(!is_remote("C:\\models\\y.gguf"));
        assert!(!is_remote("/models/httpfoo.gguf"));
    }
}

#[cfg(test)]
mod hybrid_kv_estimate_tests {
    use super::*;

    fn meta(pairs: &[(&str, &str)]) -> HashMap<String, String> {
        pairs
            .iter()
            .map(|(k, v)| (k.to_string(), v.to_string()))
            .collect()
    }

    /// LiquidAI/LFM3-1.7B-Q4_K_M.gguf: 13 shortconv layers (0 KV heads),
    /// 6 full-attention and 5 sliding-attention layers (4 KV heads each).
    fn lfm3_1_7b() -> HashMap<String, String> {
        meta(&[
            ("general.architecture", "lfm3"),
            ("lfm3.block_count", "24"),
            ("lfm3.context_length", "262144"),
            ("lfm3.embedding_length", "2048"),
            ("lfm3.attention.head_count", "16"),
            (
                "lfm3.attention.head_count_kv",
                "[0, 0, 4, 0, 4, 0, 4, 0, 4, 0, 4, 0, 4, 0, 4, 0, 4, 0, 4, 0, 4, 0, 4, 0]",
            ),
            ("lfm3.attention.key_length", "128"),
            ("lfm3.attention.value_length", "128"),
            ("lfm3.attention.sliding_window", "256"),
            (
                "lfm3.attention.sliding_window_pattern",
                "[false, false, false, false, true, false, false, false, true, false, false, false, \
                 true, false, false, false, true, false, false, false, true, false, false, false]",
            ),
        ])
    }

    #[tokio::test]
    async fn lfm3_counts_only_attention_layers_and_caps_sliding_ones() {
        let per_head = (128 + 128) * 2;
        let est = estimate_kv_cache_internal(lfm3_1_7b(), Some(32_768), None, None)
            .await
            .unwrap();
        assert_eq!(est.per_token_size, 11 * 4 * per_head);
        assert_eq!(est.size, (6 * 4 * 32_768 + 5 * 4 * 256) * per_head);

        // ~3 GiB at the native context, not the ~24 GiB the averaged head
        // count over all 24 layers gave.
        let full = estimate_kv_cache_internal(lfm3_1_7b(), None, None, None)
            .await
            .unwrap();
        assert_eq!(full.size, (6 * 4 * 262_144 + 5 * 4 * 256) * per_head);
    }

    #[tokio::test]
    async fn a_hybrid_model_without_a_window_skips_its_conv_layers() {
        let m = meta(&[
            ("general.architecture", "lfm2"),
            ("lfm2.block_count", "6"),
            ("lfm2.context_length", "32768"),
            ("lfm2.embedding_length", "2048"),
            ("lfm2.attention.head_count", "32"),
            ("lfm2.attention.head_count_kv", "[0, 0, 8, 0, 0, 8]"),
        ]);
        let est = estimate_kv_cache_internal(m, Some(8_192), None, None)
            .await
            .unwrap();
        // head_dim 2048 / 32 = 64; 2 attention layers x 8 KV heads
        assert_eq!(est.per_token_size, 2 * 8 * (64 + 64) * 2);
        assert_eq!(est.size, 8_192 * est.per_token_size);
    }

    #[tokio::test]
    async fn a_window_wider_than_the_context_is_clamped() {
        let m = meta(&[
            ("general.architecture", "mistral"),
            ("mistral.block_count", "4"),
            ("mistral.context_length", "32768"),
            ("mistral.attention.head_count", "8"),
            ("mistral.attention.head_count_kv", "4"),
            ("mistral.attention.key_length", "64"),
            ("mistral.attention.value_length", "64"),
            ("mistral.attention.sliding_window", "4096"),
        ]);
        let est = estimate_kv_cache_internal(m, Some(1_024), None, None)
            .await
            .unwrap();
        assert_eq!(est.size, 1_024 * 4 * 4 * (64 + 64) * 2);
    }

    #[test]
    fn per_layer_arrays_parse_or_refuse() {
        assert_eq!(parse_u64_array("[0, 4, 0]"), Some(vec![0, 4, 0]));
        assert_eq!(parse_u64_array("4"), None);
        assert_eq!(parse_u64_array("[4, x]"), None);
        assert_eq!(parse_bool_array("[false, true]"), Some(vec![false, true]));
        assert_eq!(parse_bool_array("[maybe]"), None);
    }
}

#[cfg(test)]
mod head_count_tests {
    use super::parse_head_count;

    #[test]
    fn scalar_and_array_head_counts() {
        assert_eq!(parse_head_count("8"), Some(8));
        assert_eq!(parse_head_count("[8, 8, 0, 8]"), Some(8));
        assert_eq!(parse_head_count("[0, 0]"), None);
        assert_eq!(parse_head_count("<Array of type Int32 with 40 elements, data skipped>"), None);
    }
}
