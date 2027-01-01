//! Semantic code search (AH-071).
//!
//! Finds code by meaning rather than by spelling: the project's text files are
//! cut into overlapping line ranges, each range is turned into a vector by an
//! embedding model, and a query is answered with the ranges whose vectors are
//! closest to the query's. "try again later" finds a function called
//! `with_backoff` although the two share no word.
//!
//! ## Only with a real embedding model
//!
//! Semantic search needs an embedding model, and nothing here pretends
//! otherwise. The model is named by the user -- `embeddings_model =
//! "<provider>/<model>"` in `~/.jan/config.toml` (the provider's base URL and
//! key come from its entry there), or `JAN_EMBEDDINGS_MODEL`, with
//! `JAN_EMBEDDINGS_URL` and `JAN_EMBEDDINGS_KEY` for a provider that is not
//! configured. Without one, or when the provider does not serve embeddings (a
//! llama.cpp server started without `--embeddings` answers 501), the tool
//! fails with `tool_unavailable` and says so. It never falls back to a text
//! search and never calls a text search semantic: `grep` and `symbol_find` are
//! the text searches, and they are named as such.
//!
//! ## What is sent, and what is kept
//!
//! File ranges are sent to the embedding provider the user named, and nowhere
//! else. Anything that looks like a credential is scrubbed from a range before
//! it is sent, and files that exist to hold secrets (`.env*`, keys,
//! certificates) are never read. Vectors are kept under the data folder, keyed
//! by the project path and the model: a different model starts afresh, and a
//! file whose content hash is unchanged is not sent again.
//!
//! ## Cancellation
//!
//! Embedding happens in batches, and cancellation is checked before each one
//! and raced during it. The store is written once, atomically, after every
//! batch has been answered: an abandoned build leaves the previous store as it
//! was, with no partial file and no lock.

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::AtomicBool;
use std::time::Duration;

use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri_plugin_agent_tools::harness_error::{scrub, ErrorKind, HarnessError};

pub const STORE_VERSION: u32 = 1;
pub const CHUNK_LINES: usize = 40;
pub const CHUNK_OVERLAP: usize = 10;
pub const MAX_CHUNK_CHARS: usize = 4_000;
pub const MAX_CHUNKS: usize = 5_000;
pub const BATCH: usize = 32;
pub const DEFAULT_RESULTS: usize = 8;
pub const MAX_RESULTS: usize = 20;
/// How much of a hit's score comes from the query's exact words appearing in
/// the range. Meaning decides; exact words only break near-ties.
pub const LEXICAL_WEIGHT: f32 = 0.15;
pub const MODEL_ENV: &str = "JAN_EMBEDDINGS_MODEL";
pub const URL_ENV: &str = "JAN_EMBEDDINGS_URL";
pub const KEY_ENV: &str = "JAN_EMBEDDINGS_KEY";
const REQUEST_TIMEOUT: Duration = Duration::from_secs(120);
/// What is embedded first, before any project content: it learns whether the
/// provider serves embeddings, and at what length, from a text that is not the
/// user's.
pub const PROBE: &str = "jan semantic search probe";

fn refuse(kind: ErrorKind, message: impl Into<String>) -> HarnessError {
    HarnessError::new(kind, message.into())
}

// ---- which model -----------------------------------------------------------

/// Where embeddings come from.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Embedder {
    /// `provider/model`, as named; also what the store is keyed by.
    pub id: String,
    pub model: String,
    /// The full embeddings endpoint.
    pub url: String,
    pub key: Option<String>,
}

pub const NOT_CONFIGURED: &str = "semantic search needs an embedding model, and none is configured: set embeddings_model = \"<provider>/<model>\" in ~/.jan/config.toml (or JAN_EMBEDDINGS_MODEL). Nothing was searched. grep and symbol_find search text, not meaning.";

/// Answers a provider name with its base URL and key.
pub type ProviderLookup = dyn Fn(&str) -> Option<(Option<String>, Option<String>)>;

/// The model the user has named, if any.
fn model_named(env: &dyn Fn(&str) -> Option<String>, setting: Option<String>) -> Option<String> {
    [env(MODEL_ENV), setting].into_iter().flatten().map(|v| v.trim().to_string()).find(|v| !v.is_empty())
}

/// Resolve the embedding model from what the user named. `provider` answers a
/// provider name with its base URL and key.
pub fn resolve(
    env: &dyn Fn(&str) -> Option<String>,
    setting: Option<String>,
    provider: &ProviderLookup,
) -> Result<Embedder, HarnessError> {
    let get = |name: &str| env(name).map(|v| v.trim().to_string()).filter(|v| !v.is_empty());
    let named = model_named(env, setting).ok_or_else(|| refuse(ErrorKind::ToolUnavailable, NOT_CONFIGURED))?;
    let (provider_name, model) = named
        .split_once('/')
        .filter(|(p, m)| !p.is_empty() && !m.is_empty())
        .ok_or_else(|| refuse(ErrorKind::InvalidInput, format!("the embedding model {named:?} must be written <provider>/<model>")))?;
    let (base, key) = match get(URL_ENV) {
        Some(url) => (Some(url), get(KEY_ENV)),
        None => provider(provider_name).ok_or_else(|| {
            refuse(ErrorKind::NotFound, format!("the embedding model names provider {provider_name:?}, which is not configured"))
        })?,
    };
    let base = base.ok_or_else(|| refuse(ErrorKind::InvalidInput, format!("provider {provider_name:?} has no base_url")))?;
    let parsed = reqwest::Url::parse(base.trim())
        .map_err(|e| refuse(ErrorKind::InvalidInput, format!("the embeddings URL {base:?} is not a URL: {e}")))?;
    if !matches!(parsed.scheme(), "http" | "https") || !parsed.username().is_empty() || parsed.password().is_some() {
        return Err(refuse(ErrorKind::InvalidInput, format!("the embeddings URL {base:?} must be a plain http(s) URL")));
    }
    // A key sent over plain http to another machine is readable on the wire.
    let loopback = match parsed.host() {
        Some(url::Host::Domain(d)) => d.eq_ignore_ascii_case("localhost"),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    };
    if parsed.scheme() == "http" && !loopback && key.as_deref().is_some_and(|k| !k.trim().is_empty()) {
        return Err(refuse(
            ErrorKind::InvalidInput,
            format!("the embeddings URL {base:?} is plain http and would send the API key in cleartext; use https (http is allowed only for localhost)"),
        ));
    }
    let url = if base.trim_end_matches('/').ends_with("/embeddings") {
        base.trim_end_matches('/').to_string()
    } else {
        format!("{}/embeddings", base.trim_end_matches('/'))
    };
    Ok(Embedder { id: named.clone(), model: model.to_string(), url, key: key.filter(|k| !k.trim().is_empty()) })
}

/// Whether the user has named an embedding model at all. Without one the search can
/// only say so; one that is named wrongly is for [`configured`] to explain.
pub fn is_named() -> bool {
    model_named(&|name| std::env::var(name).ok(), user_setting()).is_some()
}

/// The embedding model for this process, from the user's settings.
pub fn configured() -> Result<Embedder, HarnessError> {
    resolve(&|name| std::env::var(name).ok(), user_setting(), &user_provider)
}

#[cfg(feature = "cli")]
fn user_setting() -> Option<String> {
    crate::core::agent::global_config::embeddings_model().ok().flatten()
}

#[cfg(not(feature = "cli"))]
fn user_setting() -> Option<String> {
    None
}

#[cfg(feature = "cli")]
fn user_provider(name: &str) -> Option<(Option<String>, Option<String>)> {
    let providers = crate::core::agent::global_config::load_global_config().ok()?;
    let entry = providers.get(name)?;
    Some((entry.base_url.clone(), entry.api_keys.first().cloned().or_else(|| entry.api_key.clone())))
}

#[cfg(not(feature = "cli"))]
fn user_provider(_name: &str) -> Option<(Option<String>, Option<String>)> {
    None
}

// ---- asking the model ------------------------------------------------------

/// Something that turns texts into vectors, one per text, in order.
pub trait Embed {
    fn embed(&self, inputs: &[String]) -> impl std::future::Future<Output = Result<Vec<Vec<f32>>, HarnessError>> + Send;
}

pub struct HttpEmbedder {
    pub embedder: Embedder,
    pub cancel: Option<tauri_plugin_agent_tools::lifecycle::Token>,
}

async fn until_stopped(token: Option<tauri_plugin_agent_tools::lifecycle::Token>) {
    match token {
        Some(token) => {
            token.stopped_signal().await;
        }
        None => std::future::pending::<()>().await,
    }
}

/// An error and every cause under it, so "error sending request" says why.
fn cause_chain(error: &dyn std::error::Error) -> String {
    let mut out = error.to_string();
    let mut source = error.source();
    while let Some(cause) = source {
        let text = cause.to_string();
        if !out.contains(&text) {
            out.push_str(": ");
            out.push_str(&text);
        }
        source = cause.source();
    }
    out
}

/// One HTTP client for every batch, so connections are reused.
fn shared_client() -> Result<reqwest::Client, HarnessError> {
    static CLIENT: std::sync::OnceLock<reqwest::Client> = std::sync::OnceLock::new();
    if let Some(client) = CLIENT.get() {
        return Ok(client.clone());
    }
    let built = crate::core::net::tls::apply12(reqwest::Client::builder())
        .timeout(REQUEST_TIMEOUT)
        .build()
        .map_err(|e| refuse(ErrorKind::Transport, format!("no HTTP client: {e}")))?;
    Ok(CLIENT.get_or_init(|| built).clone())
}

impl Embed for HttpEmbedder {
    fn embed(&self, inputs: &[String]) -> impl std::future::Future<Output = Result<Vec<Vec<f32>>, HarnessError>> + Send {
        let inputs = inputs.to_vec();
        let embedder = self.embedder.clone();
        let cancel = self.cancel.clone();
        async move {
            let client = shared_client()?;
            let mut request = client
                .post(&embedder.url)
                .json(&serde_json::json!({ "model": embedder.model, "input": inputs }));
            if let Some(key) = &embedder.key {
                request = request.bearer_auth(key);
            }
            let response = tokio::select! {
                response = request.send() => response,
                _ = until_stopped(cancel) => {
                    return Err(refuse(ErrorKind::Cancelled, "the run was cancelled while embeddings were being made; nothing was saved"));
                }
            };
            let response = response.map_err(|e| {
                refuse(ErrorKind::Transport, format!("the embedding provider could not be reached: {}", scrub(&cause_chain(&e))))
            })?;
            let status = response.status().as_u16();
            let text = response.text().await.unwrap_or_default();
            let message = serde_json::from_str::<serde_json::Value>(&text)
                .ok()
                .and_then(|v| {
                    v.pointer("/error/message")
                        .or_else(|| v.get("detail"))
                        .or_else(|| v.get("error"))
                        .and_then(|m| m.as_str().map(str::to_string))
                })
                .unwrap_or_default();
            let message = scrub(&message);
            match status {
                200..=299 => {}
                404 | 405 | 501 => {
                    return Err(refuse(
                        ErrorKind::ToolUnavailable,
                        format!(
                            "{} does not serve embeddings (HTTP {status}{}), so semantic search is unavailable with it. Nothing was searched; grep and symbol_find search text, not meaning.",
                            embedder.id,
                            if message.is_empty() { String::new() } else { format!(": {message}") }
                        ),
                    ))
                }
                401 | 403 => return Err(refuse(ErrorKind::Authentication, format!("the embedding provider refused the key (HTTP {status}): {message}"))),
                429 => return Err(refuse(ErrorKind::RateLimited, format!("the embedding provider is rate limiting: {message}"))),
                _ => return Err(refuse(ErrorKind::Upstream, format!("the embedding provider answered HTTP {status}: {message}"))),
            }
            let value: serde_json::Value = serde_json::from_str(&text)
                .map_err(|e| refuse(ErrorKind::InvalidResponse, format!("the embedding provider's answer is not JSON: {e}")))?;
            let mut items: Vec<(usize, Vec<f32>)> = value
                .get("data")
                .and_then(|d| d.as_array())
                .map(|items| {
                    items
                        .iter()
                        .enumerate()
                        .filter_map(|(i, item)| {
                            let index = item.get("index").and_then(|x| x.as_u64()).map(|x| x as usize).unwrap_or(i);
                            let vector = item.get("embedding")?.as_array()?.iter().map(|x| x.as_f64().map(|f| f as f32)).collect::<Option<Vec<f32>>>()?;
                            Some((index, vector))
                        })
                        .collect()
                })
                .unwrap_or_default();
            items.sort_by_key(|(i, _)| *i);
            Ok(items.into_iter().map(|(_, v)| v).collect())
        }
    }
}

// ---- the store -------------------------------------------------------------

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Chunk {
    pub path: String,
    /// 1-based, inclusive.
    pub start: usize,
    pub end: usize,
    /// The content hash of the file the range was cut from.
    pub file_hash: String,
    pub vector: Vec<f32>,
}

#[derive(Serialize, Deserialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Store {
    pub version: u32,
    pub project: String,
    /// The embedding model, `provider/model`.
    pub model: String,
    pub dim: usize,
    pub chunks: Vec<Chunk>,
    /// Set when a bound stopped the build: not every file is searchable.
    pub truncated: bool,
    /// How many ranges each stored file has. A store only ever holds whole
    /// files; a store written before this field existed (empty here) may hold
    /// half a file, so none of its ranges are reused and it is embedded once
    /// more.
    #[serde(default)]
    pub file_chunks: BTreeMap<String, usize>,
}

/// What a refresh did, so "incremental" is checkable.
#[derive(Serialize, Clone, Debug, Default, PartialEq, Eq)]
#[serde(rename_all = "camelCase")]
pub struct Update {
    pub embedded: usize,
    pub reused: usize,
    /// Ranges reused for a file that moved or was renamed: same content, new path.
    pub moved: usize,
    pub files: usize,
}

pub fn store_path(data_folder: &Path, project: &Path) -> PathBuf {
    let digest = hex::encode(Sha256::digest(project.to_string_lossy().as_bytes()));
    data_folder.join("semantic").join(format!("{}.json", &digest[..24]))
}

pub fn load(data_folder: &Path, project: &Path) -> Option<Store> {
    let raw = std::fs::read_to_string(store_path(data_folder, project)).ok()?;
    serde_json::from_str::<Store>(&raw).ok().filter(|s| s.version == STORE_VERSION)
}

fn save(data_folder: &Path, project: &Path, store: &Store) -> Result<(), HarnessError> {
    let path = store_path(data_folder, project);
    let io = |e: std::io::Error| refuse(ErrorKind::Io, format!("the semantic index could not be written: {e}"));
    std::fs::create_dir_all(path.parent().unwrap_or(Path::new("."))).map_err(io)?;
    let body = serde_json::to_vec(store).map_err(|e| refuse(ErrorKind::Internal, e.to_string()))?;
    // Each writer gets its own temp file, so two refreshes of one project
    // cannot interleave writes or lose each other's rename. A rename that
    // loses a race on Windows is retried briefly: either complete store is a
    // correct result (same approach as index.rs).
    let mut attempt = 0;
    loop {
        match tauri_plugin_agent_tools::workspace::write_atomic(&path, &body) {
            Ok(()) => return Ok(()),
            Err(e) if attempt < 5 && e.kind() == std::io::ErrorKind::PermissionDenied => {
                attempt += 1;
                std::thread::sleep(Duration::from_millis(20 * attempt));
            }
            Err(e) => return Err(io(e)),
        }
    }
}

/// Files that exist to hold secrets are never read, let alone sent.
pub fn holds_secrets(path: &str) -> bool {
    let name = path.rsplit('/').next().unwrap_or(path).to_ascii_lowercase();
    name.starts_with(".env")
        || name.starts_with("id_rsa")
        || name.starts_with("id_ed25519")
        || [".pem", ".key", ".p12", ".pfx", ".keystore", ".jks"].iter().any(|ext| name.ends_with(ext))
        || name.starts_with("id_ecdsa")
        || name.starts_with("id_dsa")
        || name.starts_with("secrets.")
        || name.starts_with("service-account")
        || [".p8", ".tfvars", ".kdbx"].iter().any(|ext| name.ends_with(ext))
        || matches!(
            name.as_str(),
            ".netrc" | "credentials" | ".npmrc" | ".pypirc" | ".git-credentials" | "terraform.tfstate" | "kubeconfig"
        )
}

/// Overlapping line ranges of a text: `(start, end, text)`, 1-based inclusive.
pub fn chunks_of(text: &str) -> Vec<(usize, usize, String)> {
    let lines: Vec<&str> = text.lines().collect();
    let step = CHUNK_LINES - CHUNK_OVERLAP;
    let mut out = Vec::new();
    let mut start = 0;
    while start < lines.len() {
        let end = (start + CHUNK_LINES).min(lines.len());
        let body: String = lines[start..end].join("\n").chars().take(MAX_CHUNK_CHARS).collect();
        if !body.trim().is_empty() {
            out.push((start + 1, end, body));
        }
        if end == lines.len() {
            break;
        }
        start += step;
    }
    out
}

/// Ranges cut at the file's own definitions: each function, type or constant
/// the project index found starts a range, so a range is "this definition"
/// rather than whichever 40 lines happened to fall together. A definition
/// longer than a range is cut into overlapping ranges within itself; text
/// before the first definition is a range of its own. With no definitions
/// found this is [`chunks_of`].
pub fn chunks_at_symbols(text: &str, symbol_lines: &[usize]) -> Vec<(usize, usize, String)> {
    let lines: Vec<&str> = text.lines().collect();
    let mut starts: Vec<usize> = symbol_lines.iter().copied().filter(|l| *l >= 1 && *l <= lines.len()).collect();
    starts.sort_unstable();
    starts.dedup();
    if starts.is_empty() {
        return chunks_of(text);
    }
    if starts[0] > 1 {
        starts.insert(0, 1);
    }
    let mut out = Vec::new();
    for (i, start) in starts.iter().enumerate() {
        let end = starts.get(i + 1).map(|next| next - 1).unwrap_or(lines.len());
        if end < *start {
            continue;
        }
        let segment = lines[start - 1..end].join("\n");
        for (s, e, body) in chunks_of(&segment) {
            out.push((start + s - 1, start + e - 1, body));
        }
    }
    out
}

fn normalized(mut v: Vec<f32>) -> Vec<f32> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm > 0.0 {
        v.iter_mut().for_each(|x| *x /= norm);
    }
    v
}

/// One file whose ranges still need embedding.
struct PendingFile {
    path: String,
    hash: String,
    modified_ms: u64,
    chunks: Vec<(usize, usize, String)>,
}

type PendingRange = (String, String, usize, usize, String);

/// What to reuse and what to embed. Only whole files are ever reused, and only
/// whole files are ever queued: when the budget cannot hold a file it waits
/// for a later refresh instead of being stored in part.
fn build_plan(
    index: &crate::core::agent::index::Index,
    project: &Path,
    previous: Option<&Store>,
    cap: usize,
) -> (Vec<Chunk>, Vec<PendingRange>, Update, bool) {
    let mut reusable: BTreeMap<(String, String), Vec<Chunk>> = BTreeMap::new();
    // The same content under another path: a moved or renamed file keeps its
    // vectors, re-labelled with where it is now.
    let mut by_content: BTreeMap<String, Vec<Chunk>> = BTreeMap::new();
    if let Some(previous) = previous {
        let mut counts: BTreeMap<(String, String), usize> = BTreeMap::new();
        for chunk in &previous.chunks {
            *counts.entry((chunk.path.clone(), chunk.file_hash.clone())).or_default() += 1;
        }
        for chunk in &previous.chunks {
            let whole = previous.file_chunks.get(&chunk.path).is_some_and(|n| {
                counts.get(&(chunk.path.clone(), chunk.file_hash.clone())) == Some(n)
            });
            if !whole {
                continue;
            }
            reusable.entry((chunk.path.clone(), chunk.file_hash.clone())).or_default().push(chunk.clone());
            by_content.entry(chunk.file_hash.clone()).or_default().push(chunk.clone());
        }
    }
    let mut kept: Vec<Chunk> = Vec::new();
    let mut files: Vec<PendingFile> = Vec::new();
    let mut update = Update::default();
    let mut truncated = index.truncated;
    for (path, entry) in &index.files {
        if holds_secrets(path) {
            continue;
        }
        update.files += 1;
        if let Some(chunks) = reusable.remove(&(path.clone(), entry.hash.clone())) {
            update.reused += chunks.len();
            kept.extend(chunks);
            continue;
        }
        if let Some(chunks) = by_content.get(&entry.hash) {
            // Only whole-file copies of what was embedded: the ranges of one
            // earlier path, relabelled.
            let first_path = chunks[0].path.clone();
            let moved: Vec<Chunk> = chunks
                .iter()
                .filter(|c| c.path == first_path)
                .map(|c| Chunk { path: path.clone(), ..c.clone() })
                .collect();
            update.reused += moved.len();
            update.moved += moved.len();
            kept.extend(moved);
            continue;
        }
        let Ok(text) = std::fs::read_to_string(project.join(path)) else { continue };
        let symbol_lines: Vec<usize> = entry.symbols.iter().map(|s| s.line).collect();
        let chunks: Vec<(usize, usize, String)> = chunks_at_symbols(&text, &symbol_lines)
            .into_iter()
            .map(|(start, end, body)| (start, end, scrub(&body)))
            .collect();
        if !chunks.is_empty() {
            files.push(PendingFile { path: path.clone(), hash: entry.hash.clone(), modified_ms: entry.modified_ms, chunks });
        }
    }
    // Most recently changed files first, then by path, and each file whole or
    // not at all.
    files.sort_by(|a, b| b.modified_ms.cmp(&a.modified_ms).then_with(|| a.path.cmp(&b.path)));
    let budget = cap.saturating_sub(kept.len());
    let mut used = 0;
    let mut pending: Vec<PendingRange> = Vec::new();
    for file in files {
        if used + file.chunks.len() > budget {
            truncated = true;
            break;
        }
        used += file.chunks.len();
        for (start, end, body) in file.chunks {
            pending.push((file.path.clone(), file.hash.clone(), start, end, body));
        }
    }
    (kept, pending, update, truncated)
}

/// Bring the store up to date with the project: embed what changed, reuse the
/// rest, and write it once everything is answered.
pub async fn refresh<E: Embed>(
    data_folder: &Path,
    project: &Path,
    embedder_id: &str,
    embedder: &E,
    cancelled: &(dyn Fn() -> bool + Sync),
) -> Result<(Store, Update), HarnessError> {
    refresh_with_cap(data_folder, project, embedder_id, embedder, cancelled, MAX_CHUNKS).await
}

async fn refresh_with_cap<E: Embed>(
    data_folder: &Path,
    project: &Path,
    embedder_id: &str,
    embedder: &E,
    cancelled: &(dyn Fn() -> bool + Sync),
    cap: usize,
) -> Result<(Store, Update), HarnessError> {
    let stop = AtomicBool::new(false);
    let (index, _) = crate::core::agent::index::refresh(data_folder, project, &stop).map_err(|e| HarnessError::from(&e))?;
    let previous = load(data_folder, project).filter(|s| s.model == embedder_id);
    let (mut kept, mut pending, mut update, mut truncated) = build_plan(&index, project, previous.as_ref(), cap);
    let mut dim = previous.as_ref().filter(|_| !kept.is_empty()).map(|s| s.dim).unwrap_or(0);
    if !pending.is_empty() {
        if cancelled() {
            return Err(refuse(ErrorKind::Cancelled, "semantic indexing was cancelled; the previous index was left as it was"));
        }
        let probe = embedder.embed(&[PROBE.to_string()]).await?;
        let length = probe.first().map(Vec::len).unwrap_or(0);
        if probe.len() != 1 || length == 0 {
            return Err(refuse(ErrorKind::InvalidResponse, "the embedding model did not return one vector for one text"));
        }
        if dim != 0 && dim != length {
            // The model behind the name changed length: nothing old is
            // comparable, so the old vectors are dropped and every file is
            // embedded afresh.
            (kept, pending, update, truncated) = build_plan(&index, project, None, cap);
        }
        dim = length;
    }
    for batch in pending.chunks(BATCH) {
        if cancelled() {
            return Err(refuse(ErrorKind::Cancelled, "semantic indexing was cancelled; the previous index was left as it was"));
        }
        let texts: Vec<String> = batch.iter().map(|(path, _, _, _, body)| format!("{path}\n{body}")).collect();
        let vectors = embedder.embed(&texts).await?;
        if vectors.len() != batch.len() {
            return Err(refuse(
                ErrorKind::InvalidResponse,
                format!("the embedding model returned {} vectors for {} texts", vectors.len(), batch.len()),
            ));
        }
        for ((path, hash, start, end, _), vector) in batch.iter().zip(vectors) {
            if vector.is_empty() {
                return Err(refuse(ErrorKind::InvalidResponse, "the embedding model returned an empty vector"));
            }
            if dim == 0 {
                dim = vector.len();
            } else if vector.len() != dim {
                return Err(refuse(
                    ErrorKind::InvalidResponse,
                    format!("the embedding model returned vectors of {} and {} dimensions; they cannot be compared, so nothing was saved", dim, vector.len()),
                ));
            }
            kept.push(Chunk { path: path.clone(), start: *start, end: *end, file_hash: hash.clone(), vector: normalized(vector) });
            update.embedded += 1;
        }
    }
    if cancelled() {
        return Err(refuse(ErrorKind::Cancelled, "semantic indexing was cancelled; the previous index was left as it was"));
    }
    kept.sort_by(|a, b| (&a.path, a.start).cmp(&(&b.path, b.start)));
    let mut file_chunks: BTreeMap<String, usize> = BTreeMap::new();
    for chunk in &kept {
        *file_chunks.entry(chunk.path.clone()).or_default() += 1;
    }
    let store = Store {
        version: STORE_VERSION,
        project: project.to_string_lossy().to_string(),
        model: embedder_id.to_string(),
        dim,
        chunks: kept,
        truncated,
        file_chunks,
    };
    save(data_folder, project, &store)?;
    Ok((store, update))
}

// ---- searching -------------------------------------------------------------

#[derive(Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct Hit {
    pub path: String,
    pub start: usize,
    pub end: usize,
    /// What the ranking used: mostly `semantic`, with `lexical` as a bounded
    /// tie-breaker.
    pub score: f32,
    /// Cosine similarity between the query and the range, from the model.
    pub semantic: f32,
    /// The share of the query's words that appear in the range as written.
    pub lexical: f32,
    /// The content hash of the file the range was embedded from.
    pub file_hash: String,
}

/// The query's words worth matching exactly: lower-cased, three letters or more.
fn query_words(query: &str) -> Vec<String> {
    let mut words: Vec<String> = query
        .to_lowercase()
        .split(|c: char| !c.is_alphanumeric() && c != '_')
        .filter(|w| w.chars().count() >= 3)
        .map(str::to_string)
        .collect();
    words.sort();
    words.dedup();
    words
}

fn lexical_share(words: &[String], text: &str) -> f32 {
    if words.is_empty() {
        return 0.0;
    }
    let text = text.to_lowercase();
    words.iter().filter(|w| text.contains(w.as_str())).count() as f32 / words.len() as f32
}

pub async fn search<E: Embed>(project: &Path, store: &Store, query: &str, limit: usize, embedder: &E) -> Result<Vec<Hit>, HarnessError> {
    let query = query.trim();
    if query.is_empty() {
        return Err(refuse(ErrorKind::InvalidInput, "a semantic search needs a query"));
    }
    if store.chunks.is_empty() {
        return Ok(Vec::new());
    }
    let mut vectors = embedder.embed(&[scrub(query)]).await?;
    let q = normalized(vectors.pop().unwrap_or_default());
    if q.len() != store.dim {
        return Err(refuse(
            ErrorKind::InvalidResponse,
            format!("the query's vector has {} dimensions and the index's have {}; the embedding model changed", q.len(), store.dim),
        ));
    }
    let words = query_words(query);
    let mut texts: BTreeMap<String, Vec<String>> = BTreeMap::new();
    let mut hits: Vec<Hit> = store
        .chunks
        .iter()
        .map(|c| {
            let semantic: f32 = c.vector.iter().zip(&q).map(|(a, b)| a * b).sum();
            let lines = texts.entry(c.path.clone()).or_insert_with(|| {
                std::fs::read_to_string(project.join(&c.path))
                    .map(|t| t.lines().map(str::to_string).collect())
                    .unwrap_or_default()
            });
            let range = lines
                .get(c.start.saturating_sub(1)..c.end.min(lines.len()))
                .map(|l| l.join("\n"))
                .unwrap_or_default();
            let lexical = lexical_share(&words, &format!("{}\n{range}", c.path));
            Hit {
                path: c.path.clone(),
                start: c.start,
                end: c.end,
                score: (1.0 - LEXICAL_WEIGHT) * semantic + LEXICAL_WEIGHT * lexical,
                semantic,
                lexical,
                file_hash: c.file_hash.clone(),
            }
        })
        .collect();
    hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    hits.truncate(limit.clamp(1, MAX_RESULTS));
    Ok(hits)
}

pub fn render(project: &Path, store: &Store, update: &Update, hits: &[Hit]) -> String {
    let mut out = format!(
        "Semantic matches by meaning (embedding model {}; ranked by meaning, with the query's exact words only breaking near-ties; {} ranges from {} files, {} embedded now, {} reused, {} of them moved){}:\n",
        store.model,
        store.chunks.len(),
        update.files,
        update.embedded,
        update.reused,
        update.moved,
        if store.truncated { "; the index is cut, so not every file was searched" } else { "" }
    );
    if hits.is_empty() {
        out.push_str("no ranges to search.");
        return out;
    }
    for hit in hits {
        let first = std::fs::read_to_string(project.join(&hit.path))
            .ok()
            .and_then(|text| text.lines().skip(hit.start - 1).find(|l| !l.trim().is_empty()).map(|l| scrub(l.trim())))
            .unwrap_or_default();
        let first: String = first.chars().take(160).collect();
        out.push_str(&format!(
            "- {}:{}-{} (similarity {:.2}: meaning {:.2}, exact words {:.2}; file {})\n  {}\n",
            hit.path,
            hit.start,
            hit.end,
            hit.score,
            hit.semantic,
            hit.lexical,
            &hit.file_hash[..hit.file_hash.len().min(12)],
            first
        ));
    }
    out.trim_end().to_string()
}


#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::Mutex;

    const GROUPS: &[&[&str]] = &[
        &["retry", "retries", "backoff", "again", "attempt", "exponential", "later"],
        &["password", "credential", "login", "authenticate", "secret"],
        &["sort", "sorted", "order", "ranking"],
    ];

    /// Concept vectors, as the exercise's fixture builds them: words of one
    /// group share a dimension, so meaning matches without shared spelling.
    struct Fake {
        dim: usize,
        sent: Mutex<Vec<String>>,
        calls: AtomicUsize,
        wrong_dim_after: Option<usize>,
        refuse: bool,
    }

    impl Fake {
        fn new() -> Self {
            Fake { dim: 16, sent: Mutex::new(Vec::new()), calls: AtomicUsize::new(0), wrong_dim_after: None, refuse: false }
        }
        fn vector(&self, text: &str, dim: usize) -> Vec<f32> {
            let mut v = vec![0.0f32; dim];
            for word in text.to_lowercase().split(|c: char| !c.is_ascii_alphabetic()).filter(|w| !w.is_empty()) {
                match GROUPS.iter().position(|g| g.contains(&word)) {
                    Some(i) => v[i] += 1.0,
                    None => v[GROUPS.len() + (word.len() * 7 + word.as_bytes()[0] as usize) % (dim - GROUPS.len())] += 0.25,
                }
            }
            v
        }
    }

    impl Embed for Fake {
        fn embed(&self, inputs: &[String]) -> impl std::future::Future<Output = Result<Vec<Vec<f32>>, HarnessError>> + Send {
            let call = self.calls.fetch_add(1, Ordering::SeqCst) + 1;
            self.sent.lock().unwrap().extend(inputs.iter().cloned());
            let dim = match self.wrong_dim_after {
                Some(n) if call > n => self.dim + 3,
                _ => self.dim,
            };
            let out: Result<Vec<Vec<f32>>, HarnessError> = if self.refuse {
                Err(refuse(ErrorKind::ToolUnavailable, "fake/model does not serve embeddings (HTTP 501)"))
            } else {
                Ok(inputs.iter().map(|t| self.vector(t, dim)).collect())
            };
            async move { out }
        }
    }

    fn project(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!("jan-semantic-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let root = base.join("project");
        let data = base.join("data");
        std::fs::create_dir_all(root.join("net")).unwrap();
        std::fs::create_dir_all(root.join("auth")).unwrap();
        std::fs::create_dir_all(&data).unwrap();
        std::fs::write(root.join("net/client.py"), "def with_backoff(call):\n    # exponential backoff between attempts\n    return call()\n").unwrap();
        std::fs::write(root.join("auth/login.py"), "def check(user, password):\n    return authenticate(user, password)\n").unwrap();
        std::fs::write(root.join("rank.py"), "def top(items):\n    return sorted(items)\n").unwrap();
        std::fs::write(root.join(".env"), "API_TOKEN=sk-live-should-never-leave-this-machine\n").unwrap();
        (base, root, data)
    }

    #[test]
    fn a_model_is_named_by_the_variable_or_else_the_setting() {
        let env = |value: &'static str| move |name: &str| (name == MODEL_ENV && !value.is_empty()).then(|| value.to_string());
        let named = |variable: &'static str, setting: Option<&str>| model_named(&env(variable), setting.map(str::to_string));
        assert_eq!(named("", None), None);
        assert_eq!(named(" ", Some("  ")), None);
        assert_eq!(named("", Some(" local/embed ")).as_deref(), Some("local/embed"));
        assert_eq!(named("a/b", Some("c/d")).as_deref(), Some("a/b"));
    }

    #[test]
    fn only_a_model_the_user_named_is_used() {
        let none = |_: &str| None;
        let providers = |name: &str| match name {
            "emb" => Some((Some("http://127.0.0.1:9/v1".to_string()), Some("k".to_string()))),
            "nobase" => Some((None, None)),
            _ => None,
        };
        let unset = resolve(&none, None, &providers).unwrap_err();
        assert_eq!(unset.kind(), ErrorKind::ToolUnavailable);
        assert!(unset.message().contains("none is configured") && unset.message().contains("not meaning"), "{}", unset.message());
        let e = resolve(&none, Some("emb/e".into()), &providers).unwrap();
        assert_eq!((e.id.as_str(), e.model.as_str(), e.url.as_str(), e.key.as_deref()), ("emb/e", "e", "http://127.0.0.1:9/v1/embeddings", Some("k")));
        assert_eq!(resolve(&none, Some("no-slash".into()), &providers).unwrap_err().kind(), ErrorKind::InvalidInput);
        assert_eq!(resolve(&none, Some("ghost/e".into()), &providers).unwrap_err().kind(), ErrorKind::NotFound);
        assert_eq!(resolve(&none, Some("nobase/e".into()), &providers).unwrap_err().kind(), ErrorKind::InvalidInput);
        let env = |name: &str| match name {
            MODEL_ENV => Some("local/nomic".to_string()),
            URL_ENV => Some("http://127.0.0.1:7/v1/embeddings".to_string()),
            _ => None,
        };
        let e = resolve(&env, Some("emb/e".into()), &providers).unwrap();
        assert_eq!((e.id.as_str(), e.url.as_str(), e.key), ("local/nomic", "http://127.0.0.1:7/v1/embeddings", None));
        let bad = |name: &str| match name {
            MODEL_ENV => Some("x/y".to_string()),
            URL_ENV => Some("file:///etc/passwd".to_string()),
            _ => None,
        };
        assert_eq!(resolve(&bad, None, &providers).unwrap_err().kind(), ErrorKind::InvalidInput);
        // CAGC-014: a key is never sent in cleartext to another machine.
        let remote = |name: &str| match name {
            MODEL_ENV => Some("x/y".to_string()),
            URL_ENV => Some("http://embeddings.example.com/v1".to_string()),
            KEY_ENV => Some("secret".to_string()),
            _ => None,
        };
        assert_eq!(resolve(&remote, None, &providers).unwrap_err().kind(), ErrorKind::InvalidInput);
        let remote_https = |name: &str| match name {
            MODEL_ENV => Some("x/y".to_string()),
            URL_ENV => Some("https://embeddings.example.com/v1".to_string()),
            KEY_ENV => Some("secret".to_string()),
            _ => None,
        };
        assert!(resolve(&remote_https, None, &providers).is_ok());
    }

    /// Ranges start at definitions, and a long definition is cut within itself.
    #[test]
    fn ranges_start_at_the_files_own_definitions() {
        let mut text = String::from("import os\n\n");
        text.push_str("def short():\n    return 1\n\n");
        text.push_str("def long():\n");
        for i in 0..60 {
            text.push_str(&format!("    step_{i}()\n"));
        }
        let ranges: Vec<(usize, usize)> = chunks_at_symbols(&text, &[3, 6]).iter().map(|(s, e, _)| (*s, *e)).collect();
        // A range ends at its last non-empty line, since `lines()` keeps no trailing blank.
        assert!(ranges[0].0 == 1 && ranges[0].1 < 3, "the text before the first definition is its own range: {ranges:?}");
        assert!(ranges[1].0 == 3 && ranges[1].1 <= 5, "a short definition is one range: {ranges:?}");
        assert_eq!(ranges[2].0, 6, "the next definition starts its own range");
        assert!(ranges[2..].iter().all(|(s, e)| *s >= 6 && *e <= 66), "a long definition is cut within itself: {ranges:?}");
        assert_eq!(chunks_at_symbols("a\nb\n", &[]).len(), chunks_of("a\nb\n").len());
        assert_eq!(chunks_at_symbols("a\nb\n", &[99]).len(), 1, "a definition line past the end is ignored");
    }

    #[tokio::test]
    async fn a_moved_file_keeps_its_vectors_and_exact_words_only_break_ties() {
        let (base, root, data) = project("moved");
        let fake = Fake::new();
        let (_, first) = refresh(&data, &root, "emb/e", &fake, &|| false).await.unwrap();
        let sent_before = fake.sent.lock().unwrap().len();
        std::fs::create_dir_all(root.join("http")).unwrap();
        std::fs::rename(root.join("net/client.py"), root.join("http/client.py")).unwrap();
        let (store, moved) = refresh(&data, &root, "emb/e", &fake, &|| false).await.unwrap();
        assert_eq!(moved.embedded, 0, "a renamed file was embedded again: {moved:?}");
        assert!(moved.moved >= 1, "{moved:?}");
        assert_eq!(fake.sent.lock().unwrap().len(), sent_before, "the moved file's content was sent again");
        assert!(store.chunks.iter().any(|c| c.path == "http/client.py") && !store.chunks.iter().any(|c| c.path == "net/client.py"));
        assert!(first.embedded >= 3);

        // Two ranges equally close in meaning: the one holding the query's
        // exact word ranks first, and meaning still dominates the score.
        std::fs::write(root.join("a_retry.py"), "def attempt_again():\n    pass\n").unwrap();
        std::fs::write(root.join("b_retry.py"), "def attempt_again_backoff_helper():\n    pass\n").unwrap();
        let (store, _) = refresh(&data, &root, "emb/e", &fake, &|| false).await.unwrap();
        let hits = search(&root, &store, "backoff helper", 20, &fake).await.unwrap();
        let helper = hits.iter().position(|h| h.path == "b_retry.py").unwrap();
        let plain = hits.iter().position(|h| h.path == "a_retry.py").unwrap();
        assert!(hits[helper].lexical > hits[plain].lexical);
        assert!(helper < plain, "{hits:?}");
        for h in &hits {
            assert!((h.score - ((1.0 - LEXICAL_WEIGHT) * h.semantic + LEXICAL_WEIGHT * h.lexical)).abs() < 1e-4);
            assert!(!h.file_hash.is_empty(), "a hit without provenance");
        }
        let rendered = render(&root, &store, &Update::default(), &hits);
        assert!(rendered.contains("meaning") && rendered.contains("exact words") && rendered.contains("file "), "{rendered}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_file_is_cut_into_overlapping_ranges_and_secret_files_are_never_read() {
        let text: String = (1..=100).map(|i| format!("line {i}\n")).collect();
        let ranges: Vec<(usize, usize)> = chunks_of(&text).iter().map(|(s, e, _)| (*s, *e)).collect();
        assert_eq!(ranges, vec![(1, 40), (31, 70), (61, 100)]);
        assert!(chunks_of("\n\n   \n").is_empty());
        assert_eq!(chunks_of("one line").len(), 1);
        for secret in [".env", "config/.env.local", "id_rsa", "certs/server.pem", "deploy.key", ".netrc"] {
            assert!(holds_secrets(secret), "{secret}");
        }
        assert!(!holds_secrets("src/environment.rs"));
    }

    #[tokio::test]
    async fn code_is_found_by_meaning_and_only_changed_files_are_embedded_again() {
        let (base, root, data) = project("meaning");
        let fake = Fake::new();
        let (store, update) = refresh(&data, &root, "emb/e", &fake, &|| false).await.unwrap();
        assert_eq!(update.embedded, 3, "{update:?}");
        let hits = search(&root, &store, "try again later", 3, &fake).await.unwrap();
        assert_eq!(hits[0].path, "net/client.py", "{hits:?}");
        let text = std::fs::read_to_string(root.join("net/client.py")).unwrap();
        assert!(!["try", "later"].iter().any(|w| text.contains(w)), "the match must not be lexical");
        let hits = search(&root, &store, "who may sign in with their credential", 1, &fake).await.unwrap();
        assert_eq!(hits[0].path, "auth/login.py");
        let rendered = render(&root, &store, &update, &hits);
        assert!(rendered.starts_with("Semantic matches by meaning (embedding model emb/e"), "{rendered}");

        let sent = fake.sent.lock().unwrap().join("\n");
        assert!(!sent.contains("sk-live-should-never-leave-this-machine"), "a secret file was sent");

        let (_, again) = refresh(&data, &root, "emb/e", &fake, &|| false).await.unwrap();
        assert_eq!((again.embedded, again.reused), (0, 3), "an unchanged project was embedded again");
        std::fs::write(root.join("rank.py"), "def top(items):\n    return sorted(items, reverse=True)\n").unwrap();
        let (_, changed) = refresh(&data, &root, "emb/e", &fake, &|| false).await.unwrap();
        assert_eq!((changed.embedded, changed.reused), (1, 2));
        let (_, other_model) = refresh(&data, &root, "emb/other", &fake, &|| false).await.unwrap();
        assert_eq!(other_model.embedded, 3, "another model's vectors were reused");
        assert!(search(&root, &store, "  ", 3, &fake).await.unwrap_err().kind() == ErrorKind::InvalidInput);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn a_credential_inside_a_file_is_scrubbed_before_it_is_sent() {
        let (base, root, data) = project("scrub");
        std::fs::write(root.join("settings.py"), "OPENAI_KEY = \"sk-proj-abcdefghijklmnopqrstuvwxyz0123456789ABCD\"\n").unwrap();
        let fake = Fake::new();
        refresh(&data, &root, "emb/e", &fake, &|| false).await.unwrap();
        let sent = fake.sent.lock().unwrap().join("\n");
        assert!(sent.contains("settings.py") && !sent.contains("abcdefghijklmnopqrstuvwxyz0123456789ABCD"), "{sent}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn vectors_that_cannot_be_compared_or_a_cancelled_build_leave_the_index_as_it_was() {
        let (base, root, data) = project("refuse");
        for i in 0..40 {
            std::fs::write(root.join(format!("f{i}.py")), format!("def f{i}():\n    return {i}\n")).unwrap();
        }
        let fake = Fake::new();
        let (first, _) = refresh(&data, &root, "emb/e", &fake, &|| false).await.unwrap();
        let before = std::fs::read(store_path(&data, &root)).unwrap();

        let mut wrong = Fake::new();
        wrong.wrong_dim_after = Some(2);
        let refused = refresh(&data, &root, "emb/new", &wrong, &|| false).await.unwrap_err();
        assert_eq!(refused.kind(), ErrorKind::InvalidResponse, "{}", refused.message());
        assert_eq!(std::fs::read(store_path(&data, &root)).unwrap(), before, "a refused build changed the index");

        let slow = Fake::new();
        let calls = &slow.calls;
        // The probe is call 1 and the first batch call 2; cancel after that batch.
        let cancelled = || calls.load(Ordering::SeqCst) >= 2;
        let stopped = refresh(&data, &root, "emb/new", &slow, &cancelled).await.unwrap_err();
        assert_eq!(stopped.kind(), ErrorKind::Cancelled);
        assert_eq!(slow.calls.load(Ordering::SeqCst), 2, "it kept embedding after cancellation");
        assert_eq!(std::fs::read(store_path(&data, &root)).unwrap(), before, "a cancelled build changed the index");
        let leftovers: Vec<_> = std::fs::read_dir(data.join("semantic")).unwrap().filter_map(|e| e.ok()).filter(|e| e.path().extension().is_some_and(|x| x == "tmp")).collect();
        assert!(leftovers.is_empty(), "a temporary file was left");
        assert_eq!(first.chunks.len(), 43);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// R17: an unsupported provider is found out by the probe, before any of
    /// the project's content is sent to it.
    #[tokio::test]
    async fn an_unsupported_provider_receives_no_project_content() {
        let (base, root, data) = project("probe");
        let mut refusing = Fake::new();
        refusing.refuse = true;
        let err = refresh(&data, &root, "fake/model", &refusing, &|| false).await.unwrap_err();
        assert_eq!(err.kind(), ErrorKind::ToolUnavailable);
        assert_eq!(*refusing.sent.lock().unwrap(), vec![PROBE.to_string()], "project content reached a provider that does not embed");
        assert!(!store_path(&data, &root).exists());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A provider that does not serve embeddings is named as unavailable, not
    /// replaced with something else.
    #[tokio::test]
    async fn a_provider_without_embeddings_makes_the_search_unavailable() {
        use std::io::{Read, Write};
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        std::thread::spawn(move || {
            if let Ok((mut stream, _)) = listener.accept() {
                let mut buffer = [0u8; 65536];
                let _ = stream.read(&mut buffer);
                let body = r#"{"error":{"code":501,"message":"This server does not support embeddings. Start it with `--embeddings`","type":"not_supported_error"}}"#;
                let _ = write!(stream, "HTTP/1.1 501 Not Implemented\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}", body.len(), body);
            }
        });
        let http = HttpEmbedder {
            embedder: Embedder { id: "local/qwen".into(), model: "qwen".into(), url: format!("http://127.0.0.1:{port}/v1/embeddings"), key: None },
            cancel: None,
        };
        let err = http.embed(&["x".to_string()]).await.unwrap_err();
        assert_eq!(err.kind(), ErrorKind::ToolUnavailable);
        assert!(err.message().contains("does not serve embeddings") && err.message().contains("--embeddings"), "{}", err.message());
    }

    /// Many refreshes of one project saving at once all succeed, and what is
    /// left on disk is one whole store.
    #[test]
    fn concurrent_semantic_saves_do_not_corrupt() {
        let data = std::env::temp_dir().join(format!("jan_semantic_race_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&data);
        let project = data.join("proj");
        std::fs::create_dir_all(&project).unwrap();
        let store = Store {
            version: STORE_VERSION,
            project: project.to_string_lossy().into_owned(),
            model: "emb/e".into(),
            dim: 2,
            chunks: vec![Chunk { path: "a.py".into(), start: 1, end: 1, file_hash: "h".into(), vector: vec![1.0, 0.0] }],
            truncated: false,
            file_chunks: BTreeMap::from([("a.py".to_string(), 1)]),
        };
        let handles: Vec<_> = (0..8)
            .map(|_| {
                let (data, project, store) = (data.clone(), project.clone(), store.clone());
                std::thread::spawn(move || (0..25).map(|_| save(&data, &project, &store)).collect::<Vec<_>>())
            })
            .collect();
        for h in handles {
            for r in h.join().unwrap() {
                assert!(r.is_ok(), "{:?}", r.err().map(|e| e.message().to_string()));
            }
        }
        assert_eq!(load(&data, &project), Some(store));
        let _ = std::fs::remove_dir_all(&data);
    }

    fn two_big_files(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
        let (base, root, data) = project(tag);
        for small in ["net/client.py", "auth/login.py", "rank.py"] {
            std::fs::remove_file(root.join(small)).unwrap();
        }
        // 100 plain lines cut into three ranges each.
        let text: String = (1..=100).map(|i| format!("line {i}\n")).collect();
        std::fs::write(root.join("one.py"), &text).unwrap();
        std::fs::write(root.join("two.py"), text.replace("line", "row")).unwrap();
        (base, root, data)
    }

    #[tokio::test]
    async fn chunk_cap_never_stores_a_partial_file() {
        let (base, root, data) = two_big_files("cap");
        let fake = Fake::new();
        // Room for one file of three ranges but not two, and not one and a half.
        let (store, _) = refresh_with_cap(&data, &root, "emb/e", &fake, &|| false, 4).await.unwrap();
        assert!(store.truncated);
        let paths: std::collections::BTreeSet<&str> = store.chunks.iter().map(|c| c.path.as_str()).collect();
        assert_eq!(paths.len(), 1, "{paths:?}");
        assert_eq!(store.chunks.len(), 3, "a file was stored in part");
        assert_eq!(store.file_chunks.values().copied().collect::<Vec<_>>(), vec![3]);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn files_after_cap_are_indexed_on_next_refresh_after_budget_frees() {
        let (base, root, data) = two_big_files("cap-frees");
        let fake = Fake::new();
        let (first, _) = refresh_with_cap(&data, &root, "emb/e", &fake, &|| false, 4).await.unwrap();
        let indexed = first.chunks[0].path.clone();
        let deferred = if indexed == "one.py" { "two.py" } else { "one.py" };
        std::fs::remove_file(root.join(&indexed)).unwrap();
        let (second, update) = refresh_with_cap(&data, &root, "emb/e", &fake, &|| false, 4).await.unwrap();
        assert!(!second.truncated, "{update:?}");
        assert_eq!(second.chunks.len(), 3);
        assert!(second.chunks.iter().all(|c| c.path == deferred), "the deferred file was not indexed");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn dimension_change_rebuilds_instead_of_failing() {
        let (base, root, data) = project("dim");
        let first = Fake::new();
        let (before, _) = refresh(&data, &root, "emb/e", &first, &|| false).await.unwrap();
        assert_eq!(before.dim, 16);
        std::fs::write(root.join("extra.py"), "def extra():\n    return 1\n").unwrap();
        let mut longer = Fake::new();
        longer.dim = 20;
        let (after, update) = refresh(&data, &root, "emb/e", &longer, &|| false).await.unwrap();
        assert_eq!(after.dim, 20);
        assert!(after.chunks.iter().all(|c| c.vector.len() == 20), "old vectors survived the model change");
        assert_eq!(update.reused, 0, "{update:?}");
        assert_eq!(update.embedded, after.chunks.len());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[tokio::test]
    async fn a_store_without_chunk_counts_is_embedded_once_more() {
        let (base, root, data) = project("legacy");
        let fake = Fake::new();
        let (mut store, _) = refresh(&data, &root, "emb/e", &fake, &|| false).await.unwrap();
        store.file_chunks.clear();
        save(&data, &root, &store).unwrap();
        let (_, update) = refresh(&data, &root, "emb/e", &fake, &|| false).await.unwrap();
        assert_eq!((update.embedded, update.reused), (3, 0), "{update:?}");
        let (_, again) = refresh(&data, &root, "emb/e", &fake, &|| false).await.unwrap();
        assert_eq!((again.embedded, again.reused), (0, 3), "{again:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Opt-in end-to-end check against a real embedding model, through the
    /// same HTTP path a run uses. Point it at any OpenAI-compatible server:
    ///
    /// ```text
    /// llama-server --embeddings --port 8098 -m <small embedding GGUF, e.g. all-MiniLM-L6-v2 or nomic-embed-text>
    /// FLINT_E2E_EMBEDDINGS_URL=http://127.0.0.1:8098/v1 FLINT_E2E_EMBEDDINGS_MODEL=<model id> \
    ///   cargo test --lib --no-default-features --features cli real_embedding_model -- --nocapture
    /// ```
    ///
    /// Skipped (passes without doing anything) when the variables are unset.
    /// The queries share no distinctive word with the file they must find, so
    /// only the model's sense of meaning can rank them; the lexical
    /// tie-breaker cannot.
    #[tokio::test]
    async fn real_embedding_model_finds_files_by_meaning() {
        let (Ok(url), Ok(model)) = (std::env::var("FLINT_E2E_EMBEDDINGS_URL"), std::env::var("FLINT_E2E_EMBEDDINGS_MODEL")) else {
            eprintln!("skipped: set FLINT_E2E_EMBEDDINGS_URL and FLINT_E2E_EMBEDDINGS_MODEL to run against a real model");
            return;
        };
        let key = std::env::var("FLINT_E2E_EMBEDDINGS_KEY").ok();
        let env = |name: &str| match name {
            MODEL_ENV => Some(format!("e2e/{model}")),
            URL_ENV => Some(url.clone()),
            KEY_ENV => key.clone(),
            _ => None,
        };
        let embedder = resolve(&env, None, &|_| None).expect("the e2e embedder resolves");
        let http = HttpEmbedder { embedder: embedder.clone(), cancel: None };

        let base = std::env::temp_dir().join(format!("jan-semantic-e2e-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let (root, data) = (base.join("project"), base.join("data"));
        let files: &[(&str, &str)] = &[
            ("net/backoff.rs", "/// Retry a flaky network call, doubling the delay after each failure.\npub fn with_retry<T>(mut call: impl FnMut() -> Result<T, ()>) -> Result<T, ()> {\n    let mut delay_ms = 100;\n    for _ in 0..5 {\n        if let Ok(v) = call() { return Ok(v); }\n        std::thread::sleep(std::time::Duration::from_millis(delay_ms));\n        delay_ms *= 2;\n    }\n    call()\n}\n"),
            ("auth/login.rs", "/// Compare the supplied password with the stored hash and open a session.\npub fn sign_in(user: &str, password: &str, stored_hash: &str) -> Option<String> {\n    if hash(password) == stored_hash { Some(format!(\"session-{user}\")) } else { None }\n}\nfn hash(p: &str) -> String { format!(\"{:x}\", p.len()) }\n"),
            ("math/stats.rs", "/// Arithmetic mean of a slice of samples.\npub fn mean(xs: &[f64]) -> f64 {\n    xs.iter().sum::<f64>() / xs.len() as f64\n}\n/// Sample variance.\npub fn variance(xs: &[f64]) -> f64 {\n    let m = mean(xs);\n    xs.iter().map(|x| (x - m).powi(2)).sum::<f64>() / (xs.len() - 1) as f64\n}\n"),
            ("ui/theme.rs", "/// Colours for the dark appearance.\npub const BACKGROUND: &str = \"#111318\";\npub const FOREGROUND: &str = \"#e6e6e6\";\npub const ACCENT: &str = \"#7aa2f7\";\n"),
            ("export/csv.rs", "/// Write the rows to a comma-separated file with a header line.\npub fn write_csv(path: &std::path::Path, header: &[&str], rows: &[Vec<String>]) -> std::io::Result<()> {\n    let mut out = header.join(\",\");\n    for r in rows { out.push('\\n'); out.push_str(&r.join(\",\")); }\n    std::fs::write(path, out)\n}\n"),
        ];
        for (path, text) in files {
            let full = root.join(path);
            std::fs::create_dir_all(full.parent().unwrap()).unwrap();
            std::fs::write(full, text).unwrap();
        }
        std::fs::create_dir_all(&data).unwrap();

        let started = std::time::Instant::now();
        let (store, update) = refresh(&data, &root, &embedder.id, &http, &|| false).await.expect("indexing with the real model");
        let indexed = started.elapsed();
        let store_bytes = std::fs::metadata(store_path(&data, &root)).map(|m| m.len()).unwrap_or(0);
        eprintln!(
            "indexed {} files / {} ranges, dim {}, in {indexed:?}; store {store_bytes} bytes",
            update.files,
            store.chunks.len(),
            store.dim
        );
        assert!(store.dim > 0 && store.chunks.len() >= files.len(), "{update:?}");

        for (query, expected) in [
            ("wait longer between attempts when a request keeps failing", "net/backoff.rs"),
            ("check whether someone's credentials are correct", "auth/login.rs"),
            ("average of a list of numbers", "math/stats.rs"),
        ] {
            let started = std::time::Instant::now();
            let hits = search(&root, &store, query, 3, &http).await.expect("search with the real model");
            eprintln!(
                "{query:?} -> {:?} in {:?}",
                hits.iter().map(|h| (h.path.as_str(), h.semantic)).collect::<Vec<_>>(),
                started.elapsed()
            );
            assert_eq!(hits.first().map(|h| h.path.as_str()), Some(expected), "{query:?}: {hits:?}");
        }
        let _ = std::fs::remove_dir_all(&base);
    }
}
