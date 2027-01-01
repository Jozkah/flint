//! The agent's upstream chat client, built on `genai`.
//!
//! Every provider the agent talks to routes through here: cloud providers, a Flint
//! desktop API server, a local llama.cpp router, an MLX session. The wire format
//! stays OpenAI `/chat/completions` -- `genai` is used for its provider handling
//! (field-name variance, SSE correctness, tool-call merging), not to change the
//! protocol.
//!
//! The boundary is deliberately JSON in / JSON out, matching what
//! [`super::upstream`] and `core::agent::loop` already pass around: a request
//! body as `serde_json::Value` and a reconstructed non-streaming completion back.
//! Threads persist messages in that shape, so converting the agent loop to
//! `genai`'s types would change an on-disk format for no gain.
//!
//! The API server proxy (`core::server::proxy`) does NOT come through here: it
//! forwards upstream bytes verbatim to external SDK clients, and re-serializing
//! through typed structs would corrupt that passthrough.

use std::borrow::Cow;
use std::sync::LazyLock;
use std::time::{Duration, Instant};

use genai::adapter::AdapterKind;
use genai::chat::{
    ChatMessage, ChatOptions, ChatRequest, ChatRole, ChatStreamEvent, ContentPart, MessageContent,
    ReasoningEffort, Tool, ToolCall, ToolChoice, ToolResponse,
};
use genai::resolver::{AuthData, Endpoint, ServiceTargetResolver};
use genai::{Client, ClientBuilder, ModelIden, ServiceTarget};
use regex::Regex;
use tokio::sync::mpsc;
use tokio_stream::StreamExt;

use crate::core::agent::events::StreamEvent;
use crate::core::agent::patience::{see_through, MAX_DROPS};
use crate::core::agent::refusals::{self, Refused};
use crate::core::agent::{missing_model, unreadable};
use crate::core::agent::upstream::{
    converter_http_client, log_safe_upstream_url, plan_native, NativeCall,
};
use crate::core::server::converters::OpenAIResponsesConverter;

/// How long a pooled connection may sit idle. Deliberately shorter than any
/// plausible upstream idle timeout: a turn spends minutes running tools with no
/// bytes flowing, and reusing a connection the peer already reclaimed is the
/// `Connection reset by peer` a long session otherwise hits.
const POOL_IDLE_TIMEOUT: Duration = Duration::from_secs(15);
const TCP_KEEPALIVE: Duration = Duration::from_secs(30);
const CONNECT_TIMEOUT: Duration = Duration::from_secs(30);

/// The pool-tuned client every agent turn goes through. `genai` is on reqwest
/// 0.13 while the rest of the app is on 0.12, so this is the aliased crate --
/// the two `Client` types are not interchangeable.
///
/// No overall request timeout: a streamed answer legitimately runs for minutes.
pub(crate) fn shared_http_client() -> reqwest13::Client {
    // One pool for the process. `reqwest::Client` is an `Arc` internally, so the
    // clone is cheap and every caller shares the same connections -- building one
    // per turn (or per API-server request) would discard the pool each time,
    // which is the opposite of what the idle-timeout tuning above is for.
    //
    // Keyed on the CA bundle in force (AH-190): a bundle set or changed while
    // the app runs replaces the pool instead of being ignored until a restart.
    static SHARED: std::sync::Mutex<Option<(u64, reqwest13::Client)>> = std::sync::Mutex::new(None);
    let key = crate::core::net::tls::fingerprint();
    let mut shared = SHARED.lock().unwrap_or_else(|p| p.into_inner());
    match shared.as_ref() {
        Some((built_for, client)) if *built_for == key => client.clone(),
        _ => {
            let client = build_http_client();
            *shared = Some((key, client.clone()));
            client
        }
    }
}

/// The client for one request URL: the shared one, or -- only when the user
/// switched "allow invalid certificates" on for this exact endpoint -- a
/// sibling that skips certificate verification. Kept apart from the shared
/// pool so nothing else can ride on the relaxed trust.
pub(crate) fn http_client_for_url(shared: &reqwest13::Client, url: &str) -> reqwest13::Client {
    if !crate::core::net::tls::allows_invalid_certs_for_url(url) {
        return shared.clone();
    }
    static LOOSE: std::sync::Mutex<Option<(u64, reqwest13::Client)>> = std::sync::Mutex::new(None);
    let key = crate::core::net::tls::fingerprint();
    let mut loose = LOOSE.lock().unwrap_or_else(|p| p.into_inner());
    match loose.as_ref() {
        Some((built_for, client)) if *built_for == key => client.clone(),
        _ => {
            let client = build_http_client_with(true);
            *loose = Some((key, client.clone()));
            client
        }
    }
}

fn build_http_client() -> reqwest13::Client {
    build_http_client_with(false)
}

fn build_http_client_with(accept_invalid_certs: bool) -> reqwest13::Client {
    crate::core::net::tls::apply13(
        reqwest13::Client::builder()
            .pool_idle_timeout(POOL_IDLE_TIMEOUT)
            .tcp_keepalive(TCP_KEEPALIVE)
            .connect_timeout(CONNECT_TIMEOUT)
            .danger_accept_invalid_certs(accept_invalid_certs),
    )
    .build()
    // A client that cannot be built with the bundle's roots must not quietly
    // become one without them: the fallback trusts nothing.
    .unwrap_or_else(|e| {
        log::error!("the outbound HTTP client could not be built ({e}); HTTPS trusts nothing until this is fixed");
        reqwest13::Client::builder().tls_certs_only(Vec::new()).build().unwrap_or_default()
    })
}

/// Turn the full chat-completions URL the resolver produces into the endpoint
/// base `genai` expects.
///
/// `genai` appends the service suffix with `Url::join("chat/completions")`, and
/// `join` *replaces* the last path segment unless the base ends in `/`. Without
/// the trailing slash `https://host/v1` would resolve to `https://host/chat/completions`,
/// silently dropping `/v1` -- so the slash is not cosmetic.
pub(crate) fn endpoint_base_from_chat_url(upstream_url: &str) -> String {
    let trimmed = upstream_url.trim_end_matches('/');
    let base = trimmed.strip_suffix("/chat/completions").unwrap_or(trimmed);
    format!("{base}/")
}

/// Map a provider's configured `api_type` to a `genai` adapter. Everything
/// unrecognized stays on the OpenAI-compatible path, which is what the agent has
/// always spoken and what every provider in `~/.jan/config.toml` serves today.
pub(crate) fn adapter_kind_for(api_type: Option<&str>) -> AdapterKind {
    match api_type {
        Some("anthropic") => AdapterKind::Anthropic,
        Some("google") => AdapterKind::Gemini,
        Some("openai-responses") => AdapterKind::OpenAIResp,
        _ => AdapterKind::OpenAI,
    }
}

/// The auth headers a native adapter expects. genai drops its own when a
/// `RequestOverride` is set, so Anthropic and Gemini would otherwise be sent
/// `Authorization: Bearer`, which their native endpoints reject.
fn auth_headers_for(adapter: AdapterKind, api_key: Option<&str>) -> Vec<(String, String)> {
    let key = api_key.filter(|k| !k.is_empty());
    match adapter {
        AdapterKind::Anthropic => {
            let mut h = Vec::new();
            if let Some(key) = key {
                h.push(("x-api-key".to_string(), key.to_string()));
            }
            h.push(("anthropic-version".to_string(), "2023-06-01".to_string()));
            h
        }
        AdapterKind::Gemini => key
            .map(|k| vec![("x-goog-api-key".to_string(), k.to_string())])
            .unwrap_or_default(),
        _ => key
            .map(|k| vec![("Authorization".to_string(), format!("Bearer {k}"))])
            .unwrap_or_default(),
    }
}

/// Build a client pinned to one endpoint, key, and adapter. The resolver is
/// fixed rather than model-derived: the agent has already resolved which
/// upstream this model lives on, and letting `genai` re-derive it from the model
/// name would route a local llama.cpp model to api.openai.com.
fn client_for(
    http: &reqwest13::Client,
    endpoint_base: &str,
    request_url: &str,
    api_key: Option<&str>,
    adapter: AdapterKind,
    client_request_id: Option<&str>,
) -> Client {
    let endpoint = Endpoint::from_owned(endpoint_base.to_string());

    // `RequestOverride` rather than `AuthData::Key`, for three reasons:
    //
    //  * Keyless local endpoints (llama.cpp, LM Studio) have no key to send.
    //    `AuthData::None` is rejected for `AdapterKind::OpenAI` -- only the MLX
    //    adapter sets `allow_no_api_key` -- and an empty `Bearer` is worse than
    //    no header at all, since some servers reject it outright.
    //  * The override supplies the request URL verbatim, so the resolved
    //    upstream URL is used exactly as the agent computed it instead of being
    //    rebuilt by `Url::join`.
    //  * `Accept-Encoding: identity` has to reach the upstream: a compressed SSE
    //    body defeats incremental delivery, which is the whole point of a stream.
    let mut headers: Vec<(String, String)> = vec![
        ("Content-Type".to_string(), "application/json".to_string()),
        ("Accept".to_string(), "text/event-stream".to_string()),
        ("Accept-Encoding".to_string(), "identity".to_string()),
    ];
    // `RequestOverride` replaces genai's own header map wholesale, so the
    // adapter's auth headers have to be supplied here.
    headers.extend(auth_headers_for(adapter, api_key));
    // The correlation id has to go in here rather than through
    // `ChatOptions::with_extra_headers`: genai overwrites the whole header map
    // with this override's when `RequestOverride` is set, which it always is on
    // this path, so extra headers set anywhere else are silently dropped.
    if let Some(id) = client_request_id.filter(|id| !id.is_empty()) {
        headers.push((
            super::correlation::CLIENT_REQUEST_ID_HEADER.to_string(),
            id.to_string(),
        ));
    }
    let auth = AuthData::RequestOverride {
        url: request_url.to_string(),
        headers: genai::Headers::from(headers),
    };
    let resolver = ServiceTargetResolver::from_resolver_fn(
        move |target: ServiceTarget| -> Result<ServiceTarget, genai::resolver::Error> {
            let ServiceTarget { model, .. } = target;
            Ok(ServiceTarget {
                endpoint: endpoint.clone(),
                auth: auth.clone(),
                model: ModelIden::new(adapter, model.model_name),
            })
        },
    );

    ClientBuilder::default()
        .with_reqwest(http.clone())
        .with_service_target_resolver(resolver)
        .build()
}

/// Everything the agent sends that `genai`'s typed options do not model. `top_k`
/// and `min_p` are not OpenAI-standard but reach llama.cpp and vLLM, so they
/// ride through `extra_body` verbatim rather than being dropped. Only keys the
/// body actually set are forwarded. `tool_choice` is NOT here: it has a typed
/// home (`ChatOptions::tool_choice`, see [`tool_choice_from_body`]).
const EXTRA_BODY_KEYS: &[&str] = &[
    "top_k",
    "frequency_penalty",
    "presence_penalty",
    "min_p",
    "repeat_penalty",
    "parallel_tool_calls",
    "response_format",
    "max_completion_tokens",
    "thinking_budget",
];

/// The OpenAI `tool_choice` as genai's typed choice: `"auto"`, `"none"`,
/// `"required"`, or `{"type":"function","function":{"name":..}}`.
fn tool_choice_from_body(body: &serde_json::Value) -> Option<ToolChoice> {
    match body.get("tool_choice")? {
        serde_json::Value::String(s) => match s.as_str() {
            "auto" => Some(ToolChoice::Auto),
            "none" => Some(ToolChoice::None),
            "required" => Some(ToolChoice::Required),
            _ => None,
        },
        v => v
            .pointer("/function/name")
            .or_else(|| v.get("name"))
            .and_then(|n| n.as_str())
            .map(ToolChoice::tool),
    }
}

/// Whether the server is known to take no `stream_options`, which is how the
/// usage is asked for.
fn refuses_stream_options(body: &serde_json::Value) -> bool {
    body.get("stream_options").is_some_and(serde_json::Value::is_null)
}

/// Split an OpenAI request body into the pieces `genai` takes. Unknown keys are
/// preserved via `extra_body`, so a provider-specific parameter the agent grows
/// later does not silently vanish.
fn options_from_body(body: &serde_json::Value) -> ChatOptions {
    // `stop` (OpenAI) and `stop_sequences` (Anthropic-ish) both appear in bodies
    // the agent builds; either spelling can be a bare string or an array.
    let stop_sequences = match body.get("stop").or_else(|| body.get("stop_sequences")) {
        Some(serde_json::Value::String(s)) => vec![s.clone()],
        Some(serde_json::Value::Array(items)) => items
            .iter()
            .filter_map(|v| v.as_str().map(String::from))
            .collect(),
        _ => Vec::new(),
    };

    let extra: serde_json::Map<String, serde_json::Value> = EXTRA_BODY_KEYS
        .iter()
        .filter_map(|k| body.get(*k).map(|v| ((*k).to_string(), v.clone())))
        .collect();

    ChatOptions {
        temperature: body.get("temperature").and_then(|v| v.as_f64()),
        top_p: body.get("top_p").and_then(|v| v.as_f64()),
        max_tokens: body
            .get("max_tokens")
            .and_then(|v| v.as_u64())
            .and_then(|v| u32::try_from(v).ok()),
        seed: body.get("seed").and_then(|v| v.as_u64()),
        stop_sequences,
        reasoning_effort: body
            .get("reasoning_effort")
            .and_then(|v| v.as_str())
            .and_then(|s| ReasoningEffort::from_keyword(&s.to_ascii_lowercase())),
        extra_body: (!extra.is_empty()).then(|| serde_json::Value::Object(extra)),
        tool_choice: tool_choice_from_body(body),
        // The reconstructed completion needs usage, the final content, and the
        // merged tool calls; reasoning is carried back on the assistant message
        // so a follow-up turn can resend it.
        capture_usage: Some(!refuses_stream_options(body)),
        capture_content: Some(true),
        capture_tool_calls: Some(true),
        capture_reasoning_content: Some(true),
        // Providers that inline `<think>` tags in `content` instead of exposing a
        // reasoning field get normalized into reasoning events too, so consumers
        // see one shape regardless of provider.
        normalize_reasoning_content: Some(true),
        ..Default::default()
    }
}

/// Convert the agent's OpenAI `messages` array into `genai` messages.
///
/// `system` is lifted out of the array: `genai` carries it on the request rather
/// than as a message, and adapters place it where each provider wants it.
fn messages_from_body(
    body: &serde_json::Value,
) -> Result<(Option<String>, Vec<ChatMessage>), String> {
    let raw = body
        .get("messages")
        .and_then(|v| v.as_array())
        .ok_or("Request body must include 'messages' as an array")?;

    let mut system: Option<String> = None;
    let mut out: Vec<ChatMessage> = Vec::with_capacity(raw.len());
    // Images from the current run of tool messages, waiting for the run to end.
    let mut tool_images: Vec<ContentPart> = Vec::new();

    for msg in raw {
        let role = msg
            .get("role")
            .and_then(|v| v.as_str())
            .ok_or("Each message must include a string 'role'")?;
        let content = msg.get("content");
        // A user turn right after the run takes the images itself (see the
        // user arm); any other role closes the run with its own carrier.
        if !matches!(role, "tool" | "user") {
            flush_tool_images(&mut out, &mut tool_images);
        }

        match role {
            "system" | "developer" => {
                let text = content_text(content);
                // Several system turns concatenate rather than the last winning,
                // which would silently drop an earlier instruction.
                system = Some(match system.take() {
                    Some(prev) if !prev.is_empty() => format!("{prev}\n\n{text}"),
                    _ => text,
                });
            }
            "tool" => {
                let call_id = msg
                    .get("tool_call_id")
                    .and_then(|v| v.as_str())
                    .unwrap_or_default()
                    .to_string();
                let images = content_images(content);
                if !images.is_empty() {
                    tool_images.push(ContentPart::Text(format!(
                        "[image output of tool call {call_id}]"
                    )));
                    tool_images.extend(images);
                }
                out.push(ChatMessage::new(
                    ChatRole::Tool,
                    ToolResponse::new(call_id, content_text(content)),
                ));
            }
            "assistant" => {
                let mut parts: Vec<ContentPart> = Vec::new();
                // Reasoning first: adapters hoist it back into the provider's
                // sibling field, and its position relative to text is not
                // meaningful.
                if let Some(r) = msg
                    .get("reasoning_content")
                    .or_else(|| msg.get("reasoning"))
                    .and_then(|v| v.as_str())
                    .filter(|r| !r.is_empty())
                {
                    parts.push(ContentPart::ReasoningContent(r.to_string()));
                }
                let text = content_text(content);
                if !text.is_empty() {
                    parts.push(ContentPart::Text(text));
                }
                for tc in msg
                    .get("tool_calls")
                    .and_then(|v| v.as_array())
                    .map(|a| a.as_slice())
                    .unwrap_or_default()
                {
                    // Gemini 3 needs the signature back; ahead of its call, the
                    // adapter attaches it to that call.
                    if let Some(signature) = refusals::signature_of(tc) {
                        parts.push(ContentPart::ThoughtSignature(signature.to_string()));
                    }
                    parts.push(ContentPart::ToolCall(tool_call_from_json(tc)));
                }
                // A turn with no text, no reasoning and no calls would serialize
                // to an empty assistant message, which some providers reject.
                if parts.is_empty() {
                    continue;
                }
                out.push(ChatMessage::new(
                    ChatRole::Assistant,
                    parts.into_iter().collect::<MessageContent>(),
                ));
            }
            // Everything else is a user turn. A content-part array keeps its
            // images in place; a text-only one stays a plain string, which is
            // what the adapters serialize it as anyway.
            _ => {
                let mut parts = content_parts(content);
                // Pending tool images lead this turn rather than forming one
                // of their own, so two user turns never sit back to back.
                if role == "user" && !tool_images.is_empty() {
                    let mut carried = std::mem::take(&mut tool_images);
                    carried.append(&mut parts);
                    parts = carried;
                }
                let message = if parts.iter().all(ContentPart::is_text) {
                    MessageContent::from(content_text(content))
                } else {
                    MessageContent::from(parts)
                };
                out.push(ChatMessage::new(ChatRole::User, message));
            }
        }
    }
    flush_tool_images(&mut out, &mut tool_images);

    Ok((system, out))
}

/// Emit the images a run of tool messages produced as one user message.
///
/// `genai`'s `ToolResponse` carries only a string, so an image a tool returned
/// (a `read` of a PNG, a host camera frame) cannot ride in its tool message.
/// It goes in a user turn right after the run instead: after, not between, the
/// tool messages, because OpenAI rejects any message interleaved with the
/// replies to one assistant turn's calls. Each image is labeled with the call
/// it answers so a batch of several stays attributable.
///
/// The carrier is only ever followed by an assistant turn or the end of the
/// request: a user turn that follows the run absorbs the images instead
/// (see the user arm of [`messages_from_body`]). That matters to adapters
/// that demand alternating roles, like genai's Anthropic one, which, unlike
/// `server::converters`, does not merge adjacent user turns. The agent
/// sends `api_type: None` down this path today, but nothing here relies on
/// it.
fn flush_tool_images(out: &mut Vec<ChatMessage>, pending: &mut Vec<ContentPart>) {
    if pending.is_empty() {
        return;
    }
    let parts = std::mem::take(pending);
    out.push(ChatMessage::new(ChatRole::User, MessageContent::from(parts)));
}

/// The parts of an OpenAI `content` field in order: text and images. Anything
/// else (audio, a malformed image) is skipped rather than failing the request,
/// matching how the text-only path always treated unknown parts.
fn content_parts(content: Option<&serde_json::Value>) -> Vec<ContentPart> {
    match content {
        Some(serde_json::Value::String(s)) => vec![ContentPart::Text(s.clone())],
        Some(serde_json::Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| match p.get("type").and_then(|t| t.as_str()) {
                Some("text") => p
                    .get("text")
                    .and_then(|t| t.as_str())
                    .map(|t| ContentPart::Text(t.to_string())),
                Some("image_url") => image_part(p),
                _ => None,
            })
            .collect(),
        _ => Vec::new(),
    }
}

/// Only the image parts of a `content` field.
fn content_images(content: Option<&serde_json::Value>) -> Vec<ContentPart> {
    content_parts(content)
        .into_iter()
        .filter(ContentPart::is_binary)
        .collect()
}

/// One OpenAI `image_url` part as a `genai` binary. A `data:` URL becomes inline
/// base64 so every adapter can re-encode it natively (Anthropic and Gemini do
/// not accept data URLs); any other URL is passed through as a URL.
fn image_part(part: &serde_json::Value) -> Option<ContentPart> {
    let url = part.get("image_url")?.get("url")?.as_str()?;
    match url.strip_prefix("data:") {
        Some(rest) => {
            let (mime, data) = rest.split_once(";base64,")?;
            (!mime.is_empty() && !data.is_empty())
                .then(|| ContentPart::from_binary_base64(mime, data, None))
        }
        None => Some(ContentPart::from_binary_url("image/*", url, None)),
    }
}

/// Text of an OpenAI `content` field: a bare string, or the concatenated `text`
/// parts of a multimodal array. Non-text parts (`image_url`) are skipped.
fn content_text(content: Option<&serde_json::Value>) -> String {
    match content {
        Some(serde_json::Value::String(s)) => s.clone(),
        Some(serde_json::Value::Array(parts)) => parts
            .iter()
            .filter_map(|p| p.get("text").and_then(|t| t.as_str()))
            .collect::<Vec<_>>()
            .join(""),
        _ => String::new(),
    }
}

/// The OpenAI JSON shape the agent persists for a `genai` tool call. The
/// signature Gemini put on it rides along so the next request can replay it.
fn tool_call_to_json(tc: &ToolCall, args: String) -> serde_json::Value {
    let mut out = serde_json::json!({
        "id": tc.call_id,
        "type": "function",
        "function": { "name": tc.fn_name, "arguments": args }
    });
    if let Some(signature) = tc.thought_signatures.iter().flatten().next() {
        refusals::sign(&mut out, signature);
    }
    out
}

/// Rebuild a `genai` tool call from the OpenAI JSON shape the agent persists.
///
/// `arguments` is a JSON *string* on the wire. It is parsed so `genai` can
/// re-serialize it, and left as a string value when it does not parse -- a
/// truncated argument is preserved verbatim rather than being turned into
/// something the model never emitted.
fn tool_call_from_json(tc: &serde_json::Value) -> ToolCall {
    let func = tc.get("function");
    let raw_args = func
        .and_then(|f| f.get("arguments"))
        .and_then(|v| v.as_str())
        .unwrap_or("");
    let fn_arguments = if raw_args.trim().is_empty() {
        serde_json::json!({})
    } else {
        serde_json::from_str(raw_args)
            .unwrap_or_else(|_| serde_json::Value::String(raw_args.to_string()))
    };
    ToolCall {
        call_id: tc
            .get("id")
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        fn_name: func
            .and_then(|f| f.get("name"))
            .and_then(|v| v.as_str())
            .unwrap_or_default()
            .to_string(),
        fn_arguments,
        thought_signatures: None,
    }
}

/// Convert the agent's OpenAI `tools` array into `genai` tools. What not every
/// service takes of them is gone by then (`refusals::fit`).
fn tools_from_body(body: &serde_json::Value) -> Option<Vec<Tool>> {
    let raw = body.get("tools").and_then(|v| v.as_array())?;
    let tools: Vec<Tool> = raw
        .iter()
        .filter_map(|t| {
            let func = t.get("function")?;
            let name = func.get("name").and_then(|v| v.as_str())?;
            let mut tool = Tool::new(name.to_string());
            if let Some(desc) = func.get("description").and_then(|v| v.as_str()) {
                tool = tool.with_description(desc.to_string());
            }
            if let Some(params) = func.get("parameters") {
                tool = tool.with_schema(params.clone());
            }
            Some(tool)
        })
        .collect();
    (!tools.is_empty()).then_some(tools)
}

/// Build the full `genai` request from an OpenAI body.
fn chat_request_from_body(body: &serde_json::Value) -> Result<(String, ChatRequest), String> {
    let model = body
        .get("model")
        .and_then(|v| v.as_str())
        .ok_or("Request body must include 'model'")?
        .to_string();

    let (system, messages) = messages_from_body(body)?;
    let mut req = ChatRequest::new(messages);
    req.system = system;
    req.tools = tools_from_body(body);
    Ok((model, req))
}

/// Attempts per API key, per the "10 retries with increasing backoff" policy.
const MAX_ATTEMPTS: u32 = 10;
/// Attempts, in all, at a provider that is busy or away rather than failing at
/// the request. Backed off to [`MAX_RETRY_DELAY`] that is about
/// [`RETRY_BUDGET`]: long enough for a local engine to load its model again or
/// a rate limit to pass, and as long as the app waits before it ends a run.
const OUTAGE_ATTEMPTS: u32 = 40;
/// First backoff; doubles per attempt up to [`MAX_RETRY_DELAY`].
const BASE_RETRY_DELAY: Duration = Duration::from_millis(250);
/// Backoff ceiling. Unbounded doubling over 10 attempts would idle for ~4
/// minutes, which a user reads as a hang rather than a retry.
const MAX_RETRY_DELAY: Duration = Duration::from_secs(8);
/// Total time that may be spent *waiting* between attempts. Bounds the worst
/// case regardless of attempt count or a hostile `Retry-After`.
const RETRY_BUDGET: Duration = Duration::from_secs(5 * 60);
/// The same when another provider is configured to answer instead: enough for
/// [`MAX_ATTEMPTS`], and short enough that a rate limit is not sat out.
const REPLACEABLE_BUDGET: Duration = Duration::from_secs(45);
/// Wall-clock time after its first failure when a request is not tried again,
/// however many attempts remain. [`RETRY_BUDGET`] counts only the waits: an
/// attempt that hangs until the upstream gives up (a 300 s stream timeout) cost
/// its whole length each time, so ten of them stalled a run for most of an hour.
const RETRY_WALL_BUDGET: Duration = Duration::from_secs(5 * 60);
/// A request that timed out is tried this many times in all. A timeout is
/// seldom transient the way a dropped connection is, and each one is long.
const MAX_TIMEOUT_ATTEMPTS: u32 = 2;
/// Attempts at a host that refuses connections or does not resolve: the first
/// plus one quick retry. Nothing is listening; ten backed-off attempts only
/// make the user wait a minute for the same answer. Not for a server that has
/// answered before (see [`ANSWERED`]).
const MAX_UNREACHABLE_ATTEMPTS: u32 = 2;

/// The endpoints that have answered since this process started. One of them
/// that refuses connections is restarting -- a local engine reloading after a
/// crash, a gateway being updated -- or the network is briefly gone. One that
/// never answered is more likely misspelt, or was never started.
static ANSWERED: std::sync::Mutex<std::collections::BTreeSet<String>> =
    std::sync::Mutex::new(std::collections::BTreeSet::new());

fn note_answer(url: &str) {
    let mut answered = ANSWERED.lock().unwrap_or_else(|p| p.into_inner());
    if !answered.contains(url) {
        answered.insert(url.to_string());
    }
}

fn has_answered(url: &str) -> bool {
    ANSWERED.lock().unwrap_or_else(|p| p.into_inner()).contains(url)
}

/// Operator override for [`MAX_RETRY_DELAY`], in milliseconds.
const RETRY_MAX_DELAY_ENV: &str = "FLINT_RETRY_MAX_DELAY_MS";
/// Operator override for [`RETRY_BUDGET`], in milliseconds.
const RETRY_BUDGET_ENV: &str = "FLINT_RETRY_BUDGET_MS";

/// A positive millisecond count from a raw variable value, else `default`.
/// Zero and anything unparseable fall back: a zero budget would turn retries
/// off silently, which is a different setting than this one.
fn duration_from_env_ms(raw: Option<&str>, default: Duration) -> Duration {
    raw.and_then(|v| v.trim().parse::<u64>().ok())
        .filter(|ms| *ms > 0)
        .map_or(default, Duration::from_millis)
}

/// The backoff ceiling in effect, read from the environment once.
fn max_retry_delay() -> Duration {
    static VALUE: std::sync::OnceLock<Duration> = std::sync::OnceLock::new();
    *VALUE.get_or_init(|| {
        duration_from_env_ms(std::env::var(RETRY_MAX_DELAY_ENV).ok().as_deref(), MAX_RETRY_DELAY)
    })
}

/// The total wait budget in effect, read from the environment once.
fn retry_budget() -> Duration {
    static VALUE: std::sync::OnceLock<Duration> = std::sync::OnceLock::new();
    *VALUE.get_or_init(|| {
        duration_from_env_ms(std::env::var(RETRY_BUDGET_ENV).ok().as_deref(), RETRY_BUDGET)
    })
}

/// Fraction of a backoff that jitter may remove.
///
/// Jitter only ever *shortens*. Lengthening would let a delay quietly exceed
/// the [`MAX_RETRY_DELAY`] and [`RETRY_BUDGET`] that the rest of this module --
/// and anyone reasoning about how long a run can stall -- takes as the ceiling.
const RETRY_JITTER: f64 = 0.2;

/// Only a TLS endpoint can fail on its certificate. A plain-HTTP endpoint is
/// never probed: the probe is a real request, and against a plain server it
/// would only spend one -- in a test, the very response meant for the retry
/// (R14).
fn could_be_a_certificate_failure(url: &str) -> bool {
    url.get(..8).is_some_and(|scheme| scheme.eq_ignore_ascii_case("https://"))
}

/// Whether the endpoint's certificate is why a request failed (R13): one
/// request through the same client, bounded, whose error -- unlike the one
/// `genai` hands back -- still carries its cause.
async fn diagnose_certificate(http: &reqwest13::Client, url: &str) -> Option<String> {
    match http.get(url).timeout(Duration::from_secs(5)).send().await {
        Err(e) => crate::core::net::tls::certificate_failure(&e),
        Ok(_) => None,
    }
}

/// What to do about a failed attempt.
#[derive(Clone, Copy)]
enum Disposition {
    /// Retry the same key after a backoff.
    Retry,
    /// The key was rejected; move to the next key in the chain.
    NextKey,
    /// Nothing will help.
    Fatal,
}

/// HTTP statuses worth another attempt: rate limiting and the transient 5xx
/// family a load balancer emits while a backend recycles. A 4xx other than 429
/// is a request the upstream will reject identically forever.
fn disposition_for_status(status: u16) -> Disposition {
    match status {
        // 402: out of credits on this key; another key may still have balance.
        401..=403 => Disposition::NextKey,
        // 429 can be either: with more keys it's worth rotating, and retrying the
        // same key after a delay is the documented remedy. Rotation is preferred
        // (see the caller) and this is the fallback when the chain is exhausted.
        429 => Disposition::Retry,
        408 | 409 | 425 => Disposition::Retry,
        // The server cannot do this at all.
        501 | 505 => Disposition::Fatal,
        s if (500..600).contains(&s) => Disposition::Retry,
        _ => Disposition::Fatal,
    }
}

/// A provider-requested delay, honored when it is present and sane.
/// `retry-after-ms` wins over `retry-after` (it is more precise); a date-form
/// `Retry-After` is ignored rather than parsed.
pub(super) fn provider_retry_after(headers: &reqwest13::header::HeaderMap) -> Option<Duration> {
    let ms = headers
        .get("retry-after-ms")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.trim().parse::<u64>().ok())
        .map(Duration::from_millis);
    ms.or_else(|| {
        headers
            .get("retry-after")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.trim().parse::<u64>().ok())
            .map(Duration::from_secs)
    })
}

/// Pull the HTTP status, response body, and headers out of whichever error shape
/// `genai` used. Kept in one place because the same failure arrives as
/// `HttpError`, `WebModelCall`, or `WebAdapterCall` depending on the call stage.
fn http_parts(
    err: &genai::Error,
) -> (
    Option<u16>,
    Option<Cow<'_, str>>,
    Option<&reqwest13::header::HeaderMap>,
) {
    use genai::webc::Error as WebcError;
    match err {
        genai::Error::HttpError {
            status,
            body,
            headers,
            ..
        } => (Some(status.as_u16()), Some(body.as_str().into()), Some(headers)),
        // An error sent inside the stream, after a 200. Some gateways put the
        // status it would have been in `code`.
        genai::Error::ChatResponse { body, .. } => (
            body.get("code")
                .and_then(serde_json::Value::as_u64)
                .and_then(|code| u16::try_from(code).ok())
                .filter(|code| (400..600).contains(code)),
            Some(super::upstream::error_words(body).into()),
            None,
        ),
        // The streaming path never returns `HttpError` directly: a non-2xx is
        // boxed inside `WebStream`, so without this unwrap every status looks
        // like a transport failure and a plain 400 would be retried to death.
        genai::Error::WebStream { error, .. } => match error.downcast_ref::<genai::Error>() {
            Some(inner) => http_parts(inner),
            None => (None, None, None),
        },
        genai::Error::WebModelCall { webc_error, .. }
        | genai::Error::WebAdapterCall { webc_error, .. } => match webc_error {
            WebcError::ResponseFailedStatus {
                status,
                body,
                headers,
            } => (Some(status.as_u16()), Some(body.as_str().into()), Some(headers)),
            other => (other.status().map(|s| s.as_u16()), None, None),
        },
        _ => (err.status().map(|s| s.as_u16()), None, None),
    }
}

/// Every message in an error's `source()` chain, outermost cause first, with
/// consecutive duplicates collapsed. A transport failure's real reason (DNS,
/// refused connection, TLS mismatch) is several opaque layers below the message
/// `genai` prints, and is otherwise lost to the user.
fn error_source_chain(err: &dyn std::error::Error) -> Vec<String> {
    let mut chain = Vec::new();
    let mut cur = err.source();
    while let Some(e) = cur {
        let msg = e.to_string();
        if !msg.trim().is_empty() && chain.last() != Some(&msg) {
            chain.push(msg);
        }
        cur = e.source();
    }
    chain
}

/// A failed upstream call described well enough to act on: the `genai` message,
/// its whole cause chain, and the HTTP status when there was a response.
fn describe_error(err: &genai::Error) -> String {
    let mut msg = err.to_string();
    let chain = error_source_chain(err);
    if !chain.is_empty() {
        msg.push_str(&format!(" (caused by: {})", chain.join(" <- ")));
    }
    msg
}

/// Reconstruct the OpenAI non-streaming completion the agent loop expects.
/// `genai`'s typed result is collapsed back to JSON here rather than at every
/// call site, so `core::agent::loop` keeps reading the shape it persists.
fn completion_json(
    content: String,
    reasoning: String,
    tool_calls: Vec<serde_json::Value>,
    finish_reason: Option<&str>,
    usage: Option<&genai::chat::Usage>,
) -> serde_json::Value {
    let mut message = serde_json::Map::new();
    message.insert("role".into(), serde_json::json!("assistant"));
    message.insert(
        "content".into(),
        if content.is_empty() {
            serde_json::Value::Null
        } else {
            serde_json::json!(content)
        },
    );
    // Reasoning stays out of `content` but rides on the message so a caller that
    // resends assistant turns can forward it. Empty is omitted, so a
    // non-reasoning provider produces an unchanged shape.
    if !reasoning.is_empty() {
        message.insert("reasoning_content".into(), serde_json::json!(reasoning));
    }
    if !tool_calls.is_empty() {
        message.insert("tool_calls".into(), serde_json::Value::Array(tool_calls));
    }

    let mut choice = serde_json::Map::new();
    choice.insert("index".into(), serde_json::json!(0));
    choice.insert("message".into(), serde_json::Value::Object(message));
    choice.insert(
        "finish_reason".into(),
        finish_reason
            .map(|s| serde_json::json!(s))
            .unwrap_or(serde_json::Value::Null),
    );

    let mut completion = serde_json::Map::new();
    completion.insert(
        "choices".into(),
        serde_json::Value::Array(vec![serde_json::Value::Object(choice)]),
    );
    if let Some(u) = usage {
        let mut usage_obj = serde_json::Map::new();
        if let Some(v) = u.prompt_tokens {
            usage_obj.insert("prompt_tokens".into(), serde_json::json!(v));
        }
        if let Some(v) = u.completion_tokens {
            usage_obj.insert("completion_tokens".into(), serde_json::json!(v));
        }
        if let Some(v) = u.total_tokens {
            usage_obj.insert("total_tokens".into(), serde_json::json!(v));
        }
        // genai's normalized cache counts, in the chat/completions shape the
        // agent loop reads. genai folds a reported zero into `None`, so an
        // absent count here is "not reported", never a fabricated zero.
        if let Some(details) = u.prompt_tokens_details.as_ref() {
            if let Some(v) = details.cached_tokens {
                usage_obj.insert(
                    "prompt_tokens_details".into(),
                    serde_json::json!({ "cached_tokens": v }),
                );
            }
            if let Some(v) = details.cache_creation_tokens {
                usage_obj.insert("cache_creation_input_tokens".into(), serde_json::json!(v));
            }
        }
        if !usage_obj.is_empty() {
            completion.insert("usage".into(), serde_json::Value::Object(usage_obj));
        }
    }
    serde_json::Value::Object(completion)
}

/// Map `genai`'s normalized stop reason back onto the OpenAI `finish_reason`
/// vocabulary the agent loop branches on (notably `length`, which fails
/// truncated tool calls, and `tool_calls`).
fn finish_reason_str(reason: Option<&genai::chat::StopReason>) -> Option<&'static str> {
    use genai::chat::StopReason;
    reason.map(|r| match r {
        StopReason::Completed(_) => "stop",
        StopReason::MaxTokens(_) => "length",
        StopReason::ToolCall(_) => "tool_calls",
        StopReason::ContentFilter(_) => "content_filter",
        StopReason::StopSequence(_) => "stop",
        StopReason::Other(_) => "stop",
    })
}

/// Why one attempt brought no completion, in the terms a retry is decided on,
/// whichever client made the request.
pub(super) struct Failure {
    pub(super) cause: Cause,
    /// The provider's own words, when it had any.
    pub(super) said: String,
    /// How long it asked to be left alone.
    pub(super) retry_after: Option<Duration>,
    /// The failure and what caused it, for the error that is reported.
    pub(super) described: String,
    /// Why the server's certificate was turned down, when that is the reason.
    pub(super) certificate: Option<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(super) enum Cause {
    /// An HTTP status other than success.
    Status(u16),
    /// An error the provider sent inside the stream, after a 200.
    Reported,
    /// Nobody there: the connection was refused, or the name does not resolve.
    Unreachable,
    /// Nothing arrived in time.
    Silence,
    /// The answer ended before the provider said it was done, or cannot be read.
    CutShort,
    /// Any other break in the connection.
    Connection,
}

impl From<genai::Error> for Failure {
    fn from(err: genai::Error) -> Self {
        let (status, said, headers) = http_parts(&err);
        let described = describe_error(&err);
        let cause = match status {
            Some(status) => Cause::Status(status),
            None if is_timeout_text(&described) => Cause::Silence,
            None if said.is_some() => Cause::Reported,
            None if is_unreachable_text(&described) => Cause::Unreachable,
            None => Cause::Connection,
        };
        Self {
            cause,
            said: said.map(Cow::into_owned).unwrap_or_default(),
            retry_after: headers.and_then(provider_retry_after),
            described,
            certificate: None,
        }
    }
}

impl Failure {
    /// The connection closed before the provider signalled the end of its
    /// response. `partial` is whether any of it had arrived by then.
    pub(super) fn cut_short(partial: bool) -> Self {
        Self {
            cause: Cause::CutShort,
            said: String::new(),
            retry_after: None,
            described: truncated_stream_message(partial).to_string(),
            certificate: None,
        }
    }

    pub(super) fn silent(limit: Duration) -> Self {
        stream_stalled(limit).into()
    }

    /// Whether it came from the provider, as opposed to never having reached it.
    fn is_an_answer(&self) -> bool {
        matches!(self.cause, Cause::Status(_) | Cause::Reported | Cause::CutShort)
    }

    fn status(&self) -> Option<u16> {
        match self.cause {
            Cause::Status(status) => Some(status),
            _ => None,
        }
    }

    /// What the provider says against the request itself, as opposed to the key,
    /// the account, or the load it is under.
    fn objection(&self) -> Option<&str> {
        match self.cause {
            Cause::Status(
                401 | 402 | 403 | 407 | 408 | 409 | 425 | 429 | 503 | 504 | 529,
            ) => None,
            Cause::Status(_) | Cause::Reported => Some(self.words()),
            _ => None,
        }
    }

    fn words(&self) -> &str {
        if self.said.is_empty() { &self.described } else { &self.said }
    }

    /// How long a reply the account can pay for, where that is what a request
    /// was turned down for. OpenRouter sets aside what a reply could cost at
    /// most, and refuses one that would have cost a hundredth of what is left.
    /// `limit` is what the request said itself, if it did.
    fn affordable(&self, limit: Option<u64>) -> Option<u64> {
        /// Below this a reply is no reply.
        const LEAST: u64 = 512;
        /// Tried first where no figure is named.
        const GUESS: u64 = 8_192;
        if self.cause != Cause::Status(402) || self.wait().is_some() {
            return None;
        }
        let limit = limit.unwrap_or(u64::MAX);
        let named = self.said.split_once("can only afford ").map(|(_, figure)| {
            let figure = figure.chars().take_while(|c| c.is_ascii_digit() || *c == ',');
            figure.filter(char::is_ascii_digit).collect::<String>().parse::<u64>().unwrap_or(0)
        });
        let most = match named {
            // With something to spare: other requests are paid from the same credit.
            Some(named) => named.saturating_mul(95) / 100,
            None if self.said.contains("weight_exceeds_budget") => GUESS.min(limit / 2),
            None => return None,
        };
        (most >= LEAST && most < limit).then_some(most)
    }

    /// How long the provider asks to wait, in a header or in its words.
    fn wait(&self) -> Option<Duration> {
        self.retry_after.or_else(|| wait_in_words(&self.said))
    }

    fn disposition(&self) -> Disposition {
        match self.cause {
            // Held for requests that are still running.
            Cause::Status(402) if self.wait().is_some() => Disposition::Retry,
            Cause::Status(401..=403) => Disposition::NextKey,
            Cause::Status(_) | Cause::Reported if missing_model::is_one(self.words()) => {
                Disposition::Fatal
            }
            // A quota that is used up reads as a rate limit, but no wait
            // refills it: like a 402, another key may still have some.
            Cause::Status(429) if self.wait().is_none() && is_out_of_credit(&self.said) => {
                Disposition::NextKey
            }
            Cause::Status(status) => disposition_for_status(status),
            Cause::Reported if turns_down(&self.said) => Disposition::Fatal,
            _ => Disposition::Retry,
        }
    }

    /// Whether the provider is busy or away, which is worth waiting for, where
    /// a plain 500 or a request it does not finish is settled by a few tries.
    /// `known` is whether it has answered before. The app draws the same line
    /// (`isOutage` in `web-app/src/lib/runRetry.ts`).
    fn is_outage(&self, known: bool) -> bool {
        match self.cause {
            Cause::Status(status) => status != 500,
            Cause::Reported => true,
            Cause::Unreachable | Cause::Connection => known,
            Cause::Silence | Cause::CutShort => false,
        }
    }
}

/// "try again in 1m2.5s" and `"retryDelay": "43s"`, as `waitInText` in
/// `web-app/src/lib/runRetry.ts`.
fn wait_in_words(said: &str) -> Option<Duration> {
    static ASKED: LazyLock<Option<Regex>> = LazyLock::new(|| {
        let amounts = r"(?:\d+(?:\.\d+)?\s*[a-z]+\s*)+";
        Regex::new(&format!(
            r#"(?i)(?:(?:try again|retry|wait)(?:ing)? (?:in|after|for) (?:about )?|retry_?delay"?\s*[:=]\s*"?)({amounts})"#
        ))
        .ok()
    });
    static AMOUNT: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r"(?i)(\d+(?:\.\d+)?)\s*([a-z]+)").ok());
    /// Google names a wait for a day's quota as well, which only tomorrow refills.
    static SPENT_FOR_TODAY: LazyLock<Option<Regex>> =
        LazyLock::new(|| Regex::new(r#""quotaId"\s*:\s*"[^"]*PerDay"#).ok());
    if SPENT_FOR_TODAY.as_ref()?.is_match(said) {
        return None;
    }
    let mut seconds = 0.0;
    for amount in AMOUNT.as_ref()?.captures_iter(&ASKED.as_ref()?.captures(said)?[1]) {
        let unit = match amount[2].to_ascii_lowercase().as_str() {
            "ms" | "millisecond" | "milliseconds" => 0.001,
            "s" | "sec" | "secs" | "second" | "seconds" => 1.0,
            "m" | "min" | "mins" | "minute" | "minutes" => 60.0,
            "h" | "hr" | "hrs" | "hour" | "hours" => 3600.0,
            _ => continue,
        };
        seconds += amount[1].parse::<f64>().ok()? * unit;
    }
    Duration::try_from_secs_f64(seconds).ok().filter(|wait| !wait.is_zero())
}

/// Words for an account with nothing left to spend, as `OUT_OF_CREDIT` in
/// `web-app/src/lib/runRetry.ts`.
fn is_out_of_credit(said: &str) -> bool {
    let said = said.to_ascii_lowercase().replace('_', " ");
    [
        "insufficient quota",
        "insufficient credit",
        "insufficient balance",
        "insufficient funds",
        "exceeded your current quota",
        "out of credit",
        "credit balance",
        "payment required",
        "per day",
        "per-day",
        "daily limit",
        "daily quota",
    ]
    .iter()
    .any(|words| said.contains(words))
}

/// Whether an error sent inside a stream turns the request itself down, so
/// asking again would bring the same answer. Whatever else a provider reports
/// part-way -- it is overloaded, a worker died -- is about the moment.
fn turns_down(said: &str) -> bool {
    use tauri_plugin_agent_tools::harness_error::{classify_upstream, ErrorKind};
    let lower = said.to_ascii_lowercase();
    is_out_of_credit(said)
        || matches!(
            classify_upstream(said).kind(),
            ErrorKind::Authentication
                | ErrorKind::PermissionDenied
                | ErrorKind::ContextOverflow
                | ErrorKind::Unsupported
                | ErrorKind::InvalidInput
        )
        || [
            "invalid_",
            "invalid prompt",
            "not_found",
            "not found",
            "does not exist",
            "blocked",
            "flagged",
            "policy",
            "policies",
            "safety",
        ]
        .iter()
        .any(|words| lower.contains(words))
}

/// The failure for a stream that closed early.
fn truncated_stream_message(partial: bool) -> &'static str {
    if partial {
        "the provider closed the stream before it finished its answer, so the response is incomplete"
    } else {
        "the provider closed the stream without sending an answer"
    }
}

/// Whether the endpoint is on this machine. Some local servers close the
/// connection without `[DONE]`, so a bare EOF after plain text is accepted there.
pub(super) fn is_local_endpoint(url: &str) -> bool {
    let Some(host) = reqwest13::Url::parse(url)
        .ok()
        .and_then(|u| u.host_str().map(str::to_ascii_lowercase))
    else {
        return false;
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    host == "localhost"
        || host.ends_with(".localhost")
        || host.parse::<std::net::IpAddr>().is_ok_and(|ip| ip.is_loopback())
}

/// Tracks a streaming tool call so `ToolCallStarted` fires once and
/// `ToolCallArgsDelta` carries only new bytes.
#[derive(Default)]
struct ToolCallProgress {
    started: bool,
    forwarded: usize,
}

/// What a caller says about a request besides its contents.
#[derive(Clone, Copy, Default)]
pub(crate) struct Sending<'a> {
    /// Sent as `X-Client-Request-Id`; `None` sends nothing.
    pub(crate) client_request_id: Option<&'a str>,
    /// Another provider is configured and answers when this one does not, so
    /// this one is not waited for.
    pub(crate) replaceable: bool,
}

/// Stream one chat completion, emitting [`StreamEvent`]s as tokens arrive and
/// returning the reconstructed completion JSON.
///
/// Retries live here rather than at the HTTP layer: only at this level are both
/// the provider's status/`Retry-After` and "has anything been streamed yet"
/// visible. A request is sent again **only before the first event reaches the
/// consumer** -- afterwards a second attempt would duplicate visible output, so
/// [`see_through`] goes on from where the reply broke off instead.
pub(crate) async fn stream_chat_completions(
    http: &reqwest13::Client,
    upstream_url: &str,
    api_keys: &[String],
    api_type: Option<&str>,
    body: &serde_json::Value,
    events: &mpsc::UnboundedSender<StreamEvent>,
    sending: Sending<'_>,
) -> Result<serde_json::Value, String> {
    let responses = OpenAIResponsesConverter::new();
    see_through(upstream_url, body, events, |body| {
        if refusals::goes_over_responses(body) {
            let client = converter_http_client();
            return Ok(plan_native(&client, upstream_url, api_keys, &responses, body, sending));
        }
        plan_chat(http, upstream_url, api_keys, api_type, body, sending)
    })
    .await
}

/// One request, planned from `sent`: every key in turn, each for as long as it
/// is worth it.
pub(super) async fn request(
    plan: &ChatPlan<'_>,
    sent: &serde_json::Value,
    events: &mpsc::UnboundedSender<StreamEvent>,
) -> Result<serde_json::Value, Ended> {
    let mut state = RetryState {
        spent: Duration::ZERO,
        last_err: String::from("Upstream request failed"),
        // R13: diagnosed once per call, the first time a failure has no response.
        diagnosed: false,
        // With another provider to ask, one that takes minutes to fail has had
        // its turn: the whole call counts, not only what follows the failure.
        failing_since: plan.replaceable.then(Instant::now),
    };
    for (key_index, key) in plan.keys.iter().enumerate() {
        match attempt_with_key(plan, sent, events, key_index, *key, &mut state).await {
            KeyOutcome::Done(result) => return result,
            KeyOutcome::NextKey => {}
        }
    }

    Err(Ended::for_good(state.last_err))
}

/// How a request that brought no completion ended.
pub(super) struct Ended {
    pub(super) error: String,
    /// How many times a reply that broke off like this is worth picking up
    /// again. None when asking again would change nothing.
    pub(super) pick_ups: u32,
    /// Refused in words that say what to change: asked again, it goes out
    /// differently.
    pub(super) learned: bool,
    /// What the server says of a reply that it could not read itself.
    pub(super) unreadable: Option<String>,
    /// The longest reply the credit that is left pays for.
    pub(super) affordable: Option<u64>,
    /// Turned down as a request: too long for the window, or not in order.
    pub(super) refused: bool,
}

impl Ended {
    pub(super) fn for_good(error: String) -> Self {
        Self { error, pick_ups: 0, learned: false, unreadable: None, affordable: None, refused: false }
    }
}

/// Everything one request derives from its inputs before the first attempt.
pub(super) struct ChatPlan<'a> {
    pub(super) upstream_url: &'a str,
    /// The keys to try in order; `[None]` when the endpoint takes none.
    pub(super) keys: Vec<Option<&'a str>>,
    /// See [`Sending::replaceable`].
    pub(super) replaceable: bool,
    pub(super) wire: Wire<'a>,
}

/// The format a request goes out in: chat/completions, or the provider's own.
pub(super) enum Wire<'a> {
    Chat(Box<ChatCall<'a>>),
    Native(NativeCall<'a>),
}

impl Wire<'_> {
    /// One attempt. Sets `progressed` as soon as anything has been handed to
    /// the consumer, which makes the request unsafe to send again.
    async fn attempt(
        &self,
        upstream_url: &str,
        key: Option<&str>,
        events: &mpsc::UnboundedSender<StreamEvent>,
        progressed: &mut bool,
    ) -> Result<serde_json::Value, Failure> {
        match self {
            Wire::Chat(call) => {
                let client = client_for(
                    &call.http,
                    &call.endpoint_base,
                    upstream_url,
                    key,
                    call.adapter,
                    call.client_request_id,
                );
                run_once(
                    &client,
                    &call.model,
                    call.chat_req.clone(),
                    &call.options,
                    events,
                    progressed,
                    call.local,
                )
                .await
            }
            Wire::Native(call) => call.attempt(key, events, progressed).await,
        }
    }

    /// The most the reply may run to, if the request says.
    pub(super) fn reply_limit(&self) -> Option<u64> {
        match self {
            Wire::Chat(call) => call.reply_limit,
            Wire::Native(call) => call.reply_limit,
        }
    }
}

pub(super) struct ChatCall<'a> {
    model: String,
    chat_req: ChatRequest,
    options: ChatOptions,
    endpoint_base: String,
    adapter: AdapterKind,
    http: reqwest13::Client,
    local: bool,
    client_request_id: Option<&'a str>,
    reply_limit: Option<u64>,
}

/// The keys to try, in order; one attempt without any when there are none.
pub(super) fn keys_to_try(api_keys: &[String]) -> Vec<Option<&str>> {
    if api_keys.is_empty() {
        vec![None]
    } else {
        api_keys.iter().map(|k| Some(k.as_str())).collect()
    }
}

fn plan_chat<'a>(
    http: &reqwest13::Client,
    upstream_url: &'a str,
    api_keys: &'a [String],
    api_type: Option<&str>,
    body: &serde_json::Value,
    sending: Sending<'a>,
) -> Result<ChatPlan<'a>, String> {
    let (model, chat_req) = chat_request_from_body(body)?;
    Ok(ChatPlan {
        upstream_url,
        keys: keys_to_try(api_keys),
        replaceable: sending.replaceable,
        wire: Wire::Chat(Box::new(ChatCall {
            model,
            chat_req,
            options: options_from_body(body),
            endpoint_base: endpoint_base_from_chat_url(upstream_url),
            adapter: adapter_kind_for(api_type),
            http: http_client_for_url(http, upstream_url),
            local: is_local_endpoint(upstream_url),
            client_request_id: sending.client_request_id,
            reply_limit: reply_limit_in(body),
        })),
    })
}

/// The most a reply may run to, under each name a format has for it.
pub(super) fn reply_limit_in(body: &serde_json::Value) -> Option<u64> {
    [
        "/max_tokens",
        "/max_completion_tokens",
        "/max_output_tokens",
        "/generationConfig/maxOutputTokens",
    ]
    .iter()
    .find_map(|at| body.pointer(at)?.as_u64())
}

/// What changes across the attempts of one call.
struct RetryState {
    spent: Duration,
    last_err: String,
    diagnosed: bool,
    failing_since: Option<Instant>,
}

/// What one key has been tried for. The kinds of failure are counted apart:
/// each has its own limit.
#[derive(Default)]
struct Tried {
    attempts: u32,
    /// Those that failed at the request, not because the provider was away.
    failures: u32,
    timeouts: u32,
    unreachable: u32,
    send_errors: u32,
}

/// How a key's attempts ended.
enum KeyOutcome {
    /// The call is over: a completion, or the error to report.
    Done(Result<serde_json::Value, Ended>),
    /// This key is spent; try the next one.
    NextKey,
}

impl KeyOutcome {
    fn gave_up(error: String) -> Self {
        Self::Done(Err(Ended::for_good(error)))
    }
}

/// Whether a retryable failure should move on to the next key instead of
/// waiting: a 429 with more keys available rotates rather than waiting, since
/// another key usually has its own quota.
fn should_try_next(status: Option<u16>, key_index: usize, key_count: usize) -> bool {
    status == Some(429) && key_index + 1 < key_count
}

/// The attempts (with backoff) for one key.
async fn attempt_with_key(
    plan: &ChatPlan<'_>,
    sent: &serde_json::Value,
    events: &mpsc::UnboundedSender<StreamEvent>,
    key_index: usize,
    key: Option<&str>,
    state: &mut RetryState,
) -> KeyOutcome {
    let url = plan.upstream_url;
    let mut tried = Tried::default();
    loop {
        tried.attempts += 1;
        let mut progressed = false;
        let failure = match plan.wire.attempt(url, key, events, &mut progressed).await {
            Ok(completion) => {
                note_answer(url);
                return KeyOutcome::Done(Ok(completion));
            }
            Err(failure) => failure,
        };
        if progressed || failure.is_an_answer() {
            note_answer(url);
        }
        state.last_err = upstream_failure_message(failure.status(), &failure.described);
        let status = failure.status();
        let words = failure.words();
        if missing_model::is_one(words) {
            state.last_err = missing_model::explained(&state.last_err, refusals::model_of(sent));
        }
        let refused = Refused { url, sent, status, reply_limit: plan.wire.reply_limit() };
        // A context overflow is not a transport problem: the caller
        // compacts and retries the turn itself, so mark it and stop.
        let overflow = status == Some(413) || super::upstream::is_context_overflow_body(words);
        if overflow && (progressed || !refusals::make_room(&refused, words)) {
            let error = format!("[{}] {}", super::upstream::CONTEXT_OVERFLOW_MARKER, state.last_err);
            return KeyOutcome::Done(Err(Ended { refused: !progressed, ..Ended::for_good(error) }));
        }
        let learned = overflow
            || (!progressed && failure.objection().is_some_and(|said| refusals::learn(&refused, said)));
        if learned {
            let error = state.last_err.clone();
            return KeyOutcome::Done(Err(Ended { learned: true, ..Ended::for_good(error) }));
        }
        if failure.is_an_answer() && unreadable::is_one(words, status) {
            let fault = Some(unreadable::in_short(words));
            let error = state.last_err.clone();
            return KeyOutcome::Done(Err(Ended { unreadable: fault, ..Ended::for_good(error) }));
        }
        // Another key may have more to spend, and then the reply need not be short.
        if !progressed && key_index + 1 == plan.keys.len() {
            if let Some(most) = failure.affordable(plan.wire.reply_limit()) {
                log::warn!("agent: {} has credit for a reply of {most} tokens", log_safe_upstream_url(url));
                let error = state.last_err.clone();
                return KeyOutcome::Done(Err(Ended { affordable: Some(most), ..Ended::for_good(error) }));
            }
        }

        let disposition = failure.disposition();
        // Anything already streamed to the consumer makes a retry unsafe -- it
        // would replay tokens the user has seen. What may still help is going
        // on with the reply, unless the provider turned it down.
        if progressed {
            let pick_ups = match (disposition, failure.cause) {
                (Disposition::Retry, Cause::Silence) => MAX_TIMEOUT_ATTEMPTS - 1,
                (Disposition::Retry, _) => MAX_DROPS,
                _ => 0,
            };
            let error = state.last_err.clone();
            return KeyOutcome::Done(Err(Ended { pick_ups, ..Ended::for_good(error) }));
        }

        match disposition {
            Disposition::Fatal => {
                let error = state.last_err.clone();
                return KeyOutcome::Done(Err(Ended { refused: true, ..Ended::for_good(error) }));
            }
            Disposition::NextKey => {
                if key_index + 1 < plan.keys.len() {
                    log::warn!(
                        "genai: HTTP {} with API key index {key_index}, trying next key",
                        failure.status().unwrap_or(0)
                    );
                }
                return KeyOutcome::NextKey;
            }
            Disposition::Retry => {}
        }
        if let Some(outcome) = settled(plan, &failure, state, &mut tried, key_index).await {
            return outcome;
        }
        if let Some(outcome) = back_off(plan, events, &failure, state, &mut tried, key_index).await {
            return outcome;
        }
    }
}

/// The failures another attempt does not change: a certificate that is not
/// trusted, a server that takes too long each time, a host with nobody there.
async fn settled(
    plan: &ChatPlan<'_>,
    failure: &Failure,
    state: &mut RetryState,
    tried: &mut Tried,
    key_index: usize,
) -> Option<KeyOutcome> {
    let url = plan.upstream_url;
    // R13. genai keeps only the text of the transport error, so there the
    // cause is asked of the endpoint itself, once, through the same client.
    let certificate = match &plan.wire {
        Wire::Chat(call)
            if !failure.is_an_answer()
                && !state.diagnosed
                && could_be_a_certificate_failure(url) =>
        {
            state.diagnosed = true;
            diagnose_certificate(&call.http, url).await
        }
        _ => failure.certificate.clone(),
    };
    if let Some(reason) = certificate {
        let reason = if state.last_err.contains(&reason) {
            String::new()
        } else {
            format!("{reason}; ")
        };
        return Some(KeyOutcome::gave_up(format!(
            "{} -- {reason}not retried, because a certificate failure does not change on another attempt",
            state.last_err
        )));
    }

    if failure.cause == Cause::Silence {
        tried.timeouts += 1;
        let timeouts = tried.timeouts;
        if timeouts >= MAX_TIMEOUT_ATTEMPTS {
            // Another key may reach a healthy route; only
            // give up when this was the last one.
            if key_index + 1 < plan.keys.len() {
                log::warn!(
                    "genai: {timeouts} timeouts with API key index {key_index}, trying next key"
                );
                return Some(KeyOutcome::NextKey);
            }
            return Some(KeyOutcome::gave_up(format!(
                "{} (timed out {timeouts} times; not retried again)",
                state.last_err
            )));
        }
    }

    if has_answered(url) && !plan.replaceable {
        return None;
    }
    let mut refused = failure.cause == Cause::Unreachable;
    // genai keeps only "error sending request for url (..)" for a refused
    // connection, so the text alone cannot say so. A send failure that repeats
    // is asked of the endpoint with one quick TCP connect. The first one is not
    // probed: a single dropped connection is the case a retry exists for, and
    // the probe is a connection too.
    if failure.cause == Cause::Connection
        && matches!(plan.wire, Wire::Chat(_))
        && is_send_error_text(&failure.described)
    {
        tried.send_errors += 1;
        if tried.send_errors >= MAX_UNREACHABLE_ATTEMPTS && endpoint_refuses_connections(url).await {
            refused = true;
            // Two failed sends plus a refused connect is the answer; no third
            // attempt to confirm it.
            tried.unreachable = MAX_UNREACHABLE_ATTEMPTS - 1;
        }
    }
    if refused {
        tried.unreachable += 1;
        if tried.unreachable >= MAX_UNREACHABLE_ATTEMPTS {
            return Some(KeyOutcome::gave_up(format!(
                "{} (provider unreachable after {} attempts; not retried again)",
                state.last_err, tried.unreachable
            )));
        }
    }
    None
}

/// Wait out the backoff after a failure that is safe to retry, or give up.
///
/// `None` means the wait is over and the caller should try again; `Some` is the
/// outcome that ends this key (out of attempts, out of budget, a cancelled run,
/// or a key to rotate to).
async fn back_off(
    plan: &ChatPlan<'_>,
    events: &mpsc::UnboundedSender<StreamEvent>,
    failure: &Failure,
    state: &mut RetryState,
    tried: &mut Tried,
    key_index: usize,
) -> Option<KeyOutcome> {
    let (budget, outage) = if plan.replaceable {
        (retry_budget().min(REPLACEABLE_BUDGET), false)
    } else {
        (retry_budget(), failure.is_outage(has_answered(plan.upstream_url)))
    };
    let (count, limit) = if outage {
        (tried.attempts, OUTAGE_ATTEMPTS)
    } else {
        tried.failures += 1;
        (tried.failures, MAX_ATTEMPTS)
    };
    if count >= limit {
        return Some(KeyOutcome::gave_up(format!(
            "{} (after {} attempts)",
            state.last_err, tried.attempts
        )));
    }
    let failing_for = state.failing_since.get_or_insert_with(Instant::now).elapsed();
    if failing_for >= RETRY_WALL_BUDGET {
        return Some(KeyOutcome::gave_up(format!(
            "{} (gave up after {}s of retries)",
            state.last_err,
            failing_for.as_secs()
        )));
    }
    if should_try_next(failure.status(), key_index, plan.keys.len()) {
        return Some(KeyOutcome::NextKey);
    }
    // Independent clients failing against the same
    // provider at the same moment would otherwise
    // wake together and retry in lockstep.
    let provider = failure.wait();
    let delay = next_delay(tried.attempts - 1, provider, rand::random::<f64>());
    // A wait the provider asked for is not cut down to fit:
    // retrying early only earns another 429.
    if provider.is_some_and(|p| p == delay) && exceeds_budget(delay, state.spent, budget) {
        return Some(KeyOutcome::gave_up(format!(
            "{} (the provider asked for a {}s wait, longer than the retry budget)",
            state.last_err,
            delay.as_secs()
        )));
    }
    let Some(delay) = budgeted(delay, state.spent, budget) else {
        return Some(KeyOutcome::gave_up(format!(
            "{} (retry budget exhausted)",
            state.last_err
        )));
    };
    state.spent += delay;
    let (attempt, max_attempts) = (tried.attempts + 1, tried.attempts + (limit - count));
    log::warn!(
        "genai: {} -- retrying in {}ms (attempt {attempt}/{max_attempts})",
        unreadable::for_the_log(&state.last_err),
        delay.as_millis()
    );
    // The TUI mutes the log, so the warning above never
    // reaches the user; the event is what they see.
    let _ = events.send(StreamEvent::Retry {
        attempt,
        max_attempts,
        delay_ms: delay.as_millis() as u64,
        // genai's errors span lines (Cause/Status/Body);
        // a status row has one.
        reason: state.last_err.split_whitespace().collect::<Vec<_>>().join(" "),
    });
    // AH-023. A run cancelled during a two-minute
    // backoff should stop then, not two minutes later.
    if let Some(reason) =
        tauri_plugin_agent_tools::lifecycle::sleep_unless_stopped(delay).await
    {
        return Some(KeyOutcome::gave_up(format!(
            "{} (retry {} while waiting to retry)",
            state.last_err,
            reason.as_str()
        )));
    }
    None
}

/// The error text kept for a failed attempt: the HTTP status when the provider
/// answered, otherwise the transport failure.
fn upstream_failure_message(status: Option<u16>, described: &str) -> String {
    match status {
        Some(s) => format!("Upstream returned HTTP {s}: {described}"),
        None => format!("Upstream request failed: {described}"),
    }
}

/// Whether a transport error is a timeout, as opposed to a refused connection
/// or a dropped stream (those retry without counting toward the timeout cap).
fn is_timeout_text(described: &str) -> bool {
    let d = described.to_ascii_lowercase();
    d.contains(STALL_MESSAGE_START) || d.contains("timed out") || d.contains("timeout")
}

/// Whether a transport error means nothing is reachable at the endpoint: the
/// connection was refused or the host name does not resolve. Neither changes
/// within a backoff window, unlike a 429/5xx or a dropped stream.
fn is_unreachable_text(described: &str) -> bool {
    let d = described.to_ascii_lowercase();
    [
        "connection refused",
        "actively refused",
        "os error 10061",
        "os error 111",
        "dns error",
        "failed to lookup address",
        "name or service not known",
        "no such host",
        "nodename nor servname",
        "no address associated",
        "os error 11001",
    ]
    .iter()
    .any(|needle| d.contains(needle))
}

/// Whether a transport error is the bare send failure `genai` leaves behind
/// once it has dropped the connect error underneath.
fn is_send_error_text(described: &str) -> bool {
    described.to_ascii_lowercase().contains("error sending request")
}

/// Whether a plain TCP connect to the endpoint's host and port fails right
/// now (refused, unroutable, or not resolvable). A bounded probe; any
/// parse problem answers `false`, so the normal backoff still applies.
async fn endpoint_refuses_connections(url: &str) -> bool {
    let Ok(parsed) = url::Url::parse(url) else {
        return false;
    };
    let (Some(host), Some(port)) = (parsed.host_str(), parsed.port_or_known_default()) else {
        return false;
    };
    let host = host.trim_start_matches('[').trim_end_matches(']');
    matches!(
        tokio::time::timeout(Duration::from_secs(3), tokio::net::TcpStream::connect((host, port))).await,
        Ok(Err(_))
    )
}

/// Exponential backoff for `attempt` (0-based), capped, with a provider-supplied
/// delay taking precedence when it is longer than what we'd have waited anyway.
///
/// `jitter` is `0.0` (wait the full backoff) to `1.0` (shave the whole
/// [`RETRY_JITTER`] band off it), and is applied to *our* backoff only. A
/// provider's `Retry-After` is never shortened: a server that asked for a
/// specific wait is not something to second-guess by hammering it early. So the
/// jitter is taken first and the provider's value still wins if it is longer.
pub(super) fn next_delay(attempt: u32, provider: Option<Duration>, jitter: f64) -> Duration {
    let backoff = BASE_RETRY_DELAY
        .saturating_mul(1u32 << attempt.min(15))
        .min(max_retry_delay());
    let backoff = backoff.mul_f64(1.0 - RETRY_JITTER * jitter.clamp(0.0, 1.0));
    match provider {
        Some(p) if p > backoff => p,
        _ => backoff,
    }
}

/// Whether `delay` is longer than what remains of `budget`.
fn exceeds_budget(delay: Duration, spent: Duration, budget: Duration) -> bool {
    budget.checked_sub(spent).is_none_or(|remaining| delay > remaining)
}

/// Clamp a delay to what remains of `budget`; `None` when nothing does.
fn budgeted(delay: Duration, spent: Duration, budget: Duration) -> Option<Duration> {
    let remaining = budget.checked_sub(spent)?;
    if remaining.is_zero() {
        return None;
    }
    Some(delay.min(remaining))
}

/// How long a model stream may go without an event before the step is given up
/// on. Matches the desktop's `flint.operationTimeoutMs` default; the
/// `FLINT_OPERATION_TIMEOUT_MS` variable overrides it and `0` turns it off.
const DEFAULT_STREAM_IDLE_TIMEOUT: Duration = Duration::from_secs(10 * 60);

pub(super) fn stream_idle_timeout() -> Option<Duration> {
    idle_timeout_from(
        crate::core::compat_env::var("OPERATION_TIMEOUT_MS")
            .ok()
            .as_deref(),
    )
}

fn idle_timeout_from(raw: Option<&str>) -> Option<Duration> {
    match raw.map(str::trim).filter(|v| !v.is_empty()) {
        None => Some(DEFAULT_STREAM_IDLE_TIMEOUT),
        Some(v) => match v.parse::<u64>() {
            Ok(0) => None,
            Ok(ms) => Some(Duration::from_millis(ms)),
            Err(_) => Some(DEFAULT_STREAM_IDLE_TIMEOUT),
        },
    }
}

/// How [`stream_stalled`]'s text begins; [`is_timeout_text`] keys on it, so
/// rewording the hint after it cannot turn a stall into a non-timeout.
const STALL_MESSAGE_START: &str = "the model stopped responding";

fn stream_stalled(limit: Duration) -> genai::Error {
    genai::Error::Internal(format!(
        "{STALL_MESSAGE_START}: no data for {}s (set FLINT_OPERATION_TIMEOUT_MS to change the limit, 0 to disable)",
        limit.as_secs()
    ))
}

/// One attempt: drive the stream to completion, emitting events as they arrive.
/// Sets `progressed` as soon as anything has been handed to the consumer, which
/// makes the attempt non-retryable.
async fn run_once(
    client: &Client,
    model: &str,
    chat_req: ChatRequest,
    options: &ChatOptions,
    events: &mpsc::UnboundedSender<StreamEvent>,
    progressed: &mut bool,
    local: bool,
) -> Result<serde_json::Value, Failure> {
    let response = client
        .exec_chat_stream(model, chat_req, Some(options))
        .await?;
    let mut stream = response.stream;

    let mut content = String::new();
    let mut reasoning = String::new();
    let mut calls: std::collections::HashMap<String, ToolCallProgress> = Default::default();
    let mut final_calls: Vec<serde_json::Value> = Vec::new();
    let mut finish: Option<&'static str> = None;
    let mut usage: Option<genai::chat::Usage> = None;
    // Whether the provider sent its own completion signal (`[DONE]`, Anthropic's
    // `message_stop`). A connection that closes without one has been cut off.
    let mut ended = false;

    let idle_limit = stream_idle_timeout();
    loop {
        // Idle, not total: every event restarts the clock, so a slow local model
        // that keeps streaming is never cut off and only a stalled one is.
        let next = match idle_limit {
            Some(limit) => tokio::time::timeout(limit, stream.next())
                .await
                .map_err(|_| stream_stalled(limit))?,
            None => stream.next().await,
        };
        let Some(event) = next else { break };
        match event? {
            ChatStreamEvent::Start | ChatStreamEvent::Heartbeat => {}
            ChatStreamEvent::Chunk(chunk) => {
                if !chunk.content.is_empty() {
                    content.push_str(&chunk.content);
                    *progressed = true;
                    let _ = events.send(StreamEvent::Token {
                        text: chunk.content,
                    });
                }
            }
            ChatStreamEvent::ReasoningChunk(chunk) => {
                if !chunk.content.is_empty() {
                    reasoning.push_str(&chunk.content);
                    *progressed = true;
                    let _ = events.send(StreamEvent::Reasoning {
                        text: chunk.content,
                    });
                }
            }
            // Signals for the in-progress UI only; the authoritative, merged
            // calls come from `StreamEnd` below.
            ChatStreamEvent::ToolCallChunk(chunk) => {
                let tc = chunk.tool_call;
                if tc.call_id.is_empty() {
                    continue;
                }
                let progress = calls.entry(tc.call_id.clone()).or_default();
                if !progress.started && !tc.fn_name.is_empty() {
                    progress.started = true;
                    *progressed = true;
                    let _ = events.send(StreamEvent::ToolCallStarted {
                        id: tc.call_id.clone(),
                        name: tc.fn_name.clone(),
                    });
                }
                // genai emits the *accumulated* arguments each chunk, so forward
                // only the part the consumer has not seen. Deltas, not prefixes:
                // resending the whole buffer is quadratic in a file-sized write.
                if progress.started {
                    if let Some(acc) = tc.fn_arguments.as_str() {
                        // `get`: a buffer that did not grow by appending can
                        // leave the old length mid-character; skip, not panic.
                        if let Some(delta) = acc
                            .get(progress.forwarded..)
                            .filter(|d| !d.is_empty())
                        {
                            let delta = delta.to_string();
                            progress.forwarded = acc.len();
                            let _ = events.send(StreamEvent::ToolCallArgsDelta {
                                id: tc.call_id,
                                delta,
                            });
                        }
                    }
                }
            }
            ChatStreamEvent::ThoughtSignatureChunk(_) => {}
            ChatStreamEvent::End(end) => {
                ended = true;
                finish = finish_reason_str(end.captured_stop_reason.as_ref());
                usage = end.captured_usage.clone();
                if let Some(tool_calls) = end.captured_tool_calls() {
                    final_calls = tool_calls
                        .into_iter()
                        .map(|tc| {
                            // Arguments go back on the wire as a JSON string,
                            // which is what the loop parses and re-sends.
                            let args = match &tc.fn_arguments {
                                serde_json::Value::String(s) => s.clone(),
                                other => other.to_string(),
                            };
                            tool_call_to_json(tc, args)
                        })
                        .collect();
                    super::upstream::uniquify_tool_call_ids(&mut final_calls);
                }
                // A provider that streamed content but reported nothing at the
                // end still needs the text captured above.
                if content.is_empty() {
                    if let Some(text) = end.captured_first_text() {
                        content = text.to_string();
                    }
                }
                if reasoning.is_empty() {
                    if let Some(r) = end.captured_reasoning_content.as_deref() {
                        reasoning = r.to_string();
                    }
                }
            }
        }
    }

    if !ended {
        let partial = !content.is_empty() || !reasoning.is_empty() || !calls.is_empty();
        // A local server that drops `[DONE]` after plain text is not a cut-off
        // provider. Tool calls only come out of the End event, so those still fail.
        let local_text_only = local && calls.is_empty() && !content.is_empty();
        if !local_text_only {
            return Err(Failure::cut_short(partial));
        }
        log::warn!("genai: local stream closed without a completion signal; keeping its text");
    }

    Ok(completion_json(
        content,
        reasoning,
        final_calls,
        finish,
        usage.as_ref(),
    ))
}

#[cfg(test)]
#[path = "faltering_server_tests.rs"]
mod faltering_server_tests;

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn failure_message_names_the_status_or_the_transport() {
        assert_eq!(upstream_failure_message(Some(503), "overloaded"), "Upstream returned HTTP 503: overloaded");
        assert_eq!(upstream_failure_message(None, "connection refused"), "Upstream request failed: connection refused");
    }

    #[test]
    fn should_try_next_rotates_only_on_a_429_with_keys_left() {
        // (status, key_index, key_count, rotates)
        for (status, index, count, want) in [
            (Some(429), 0, 2, true),
            (Some(429), 1, 2, false),
            (Some(429), 0, 1, false),
            (Some(503), 0, 3, false),
            (Some(500), 1, 3, false),
            (None, 0, 3, false),
        ] {
            assert_eq!(should_try_next(status, index, count), want, "{status:?} {index}/{count}");
        }
    }

    #[test]
    fn plan_chat_orders_keys_and_defaults_to_one_keyless_attempt() {
        let http = reqwest13::Client::new();
        let body = serde_json::json!({ "model": "m", "messages": [{ "role": "user", "content": "hi" }] });
        let none: [String; 0] = [];
        let sending = Sending::default();
        let plan = plan_chat(&http, "http://127.0.0.1:1/v1/chat/completions", &none, None, &body, sending).unwrap();
        assert_eq!(plan.keys, vec![None]);
        let Wire::Chat(call) = &plan.wire else { panic!("chat/completions") };
        assert!(call.local);
        assert_eq!(call.model, "m");
        let keys = ["a".to_string(), "b".to_string()];
        let plan = plan_chat(&http, "https://api.example.com/v1/chat/completions", &keys, None, &body, sending).unwrap();
        assert_eq!(plan.keys, vec![Some("a"), Some("b")]);
        let Wire::Chat(call) = &plan.wire else { panic!("chat/completions") };
        assert!(!call.local);
        assert!(plan_chat(&http, "https://x/v1/chat/completions", &keys, None, &serde_json::json!({}), sending).is_err());
    }

    #[test]
    fn only_timeouts_count_as_timeouts() {
        for (text, expected) in [
            ("operation timed out", true),
            ("Request TIMEOUT after 30s", true),
            ("connection refused", false),
            ("stream closed before the first event", false),
            (&stream_stalled(Duration::from_secs(5)).to_string(), true),
        ] {
            assert_eq!(is_timeout_text(text), expected, "{text}");
        }
    }

    #[test]
    fn refused_and_unresolvable_hosts_are_unreachable_not_transient() {
        for text in [
            "error sending request: tcp connect error: Connection refused (os error 111)",
            "No connection could be made because the target machine actively refused it. (os error 10061)",
            "dns error: failed to lookup address information: Name or service not known",
            "dns error: No such host is known. (os error 11001)",
        ] {
            assert!(is_unreachable_text(text), "{text}");
        }
        for text in ["operation timed out", "HTTP 503 Service Unavailable", "stream ended early"] {
            assert!(!is_unreachable_text(text), "{text}");
        }
        assert_eq!(MAX_UNREACHABLE_ATTEMPTS, 2, "one quick retry at most");
    }
    #[tokio::test]
    async fn refused_local_port_is_detected_through_the_real_send_error() {
        // A port nothing listens on: bind, note it, release it.
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        let url = format!("http://127.0.0.1:{port}/v1/chat/completions");
        let err = reqwest13::Client::new().get(&url).send().await.unwrap_err();
        // The shape genai keeps: no connect error text, just the send failure.
        let described = err.to_string();
        assert!(is_send_error_text(&described), "{described}");
        assert!(!is_unreachable_text(&described), "{described}");
        assert!(endpoint_refuses_connections(&url).await);
    }

    #[tokio::test]
    async fn a_dead_local_endpoint_fails_fast_not_after_ten_attempts() {
        let port = std::net::TcpListener::bind("127.0.0.1:0")
            .unwrap()
            .local_addr()
            .unwrap()
            .port();
        // Its own path: a test's server that had this port before has answered.
        let url = format!("http://127.0.0.1:{port}/dead/v1/chat/completions");
        let (tx, _rx) = sink();
        let started = std::time::Instant::now();
        let err = run(&url, &[], &tx).await.expect_err("nothing is listening");
        assert!(err.contains("unreachable after 2 attempts"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(20), "{:?}", started.elapsed());
    }

    #[tokio::test]
    async fn listening_port_and_bad_urls_are_not_refused() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        assert!(!endpoint_refuses_connections(&format!("http://127.0.0.1:{port}/v1")).await);
        assert!(!endpoint_refuses_connections("not a url").await);
        assert!(!is_send_error_text("Upstream returned HTTP 503"));
    }

    use genai::chat::{Binary, BinarySource};
    use serde_json::json;

    #[test]
    fn idle_timeout_defaults_parses_and_zero_disables() {
        assert_eq!(idle_timeout_from(None), Some(DEFAULT_STREAM_IDLE_TIMEOUT));
        assert_eq!(idle_timeout_from(Some("  ")), Some(DEFAULT_STREAM_IDLE_TIMEOUT));
        assert_eq!(idle_timeout_from(Some("abc")), Some(DEFAULT_STREAM_IDLE_TIMEOUT));
        assert_eq!(idle_timeout_from(Some("1500")), Some(Duration::from_millis(1500)));
        assert_eq!(idle_timeout_from(Some("0")), None);
    }

    /// The trailing slash is load-bearing: `Url::join` would otherwise replace
    /// the last segment and drop the API version from the path.
    #[test]
    fn endpoint_base_keeps_the_version_segment_and_trailing_slash() {
        for (input, want) in [
            (
                "https://api.tokamak.sh/v1/chat/completions",
                "https://api.tokamak.sh/v1/",
            ),
            (
                "http://127.0.0.1:1337/v1/chat/completions",
                "http://127.0.0.1:1337/v1/",
            ),
            // Already a base (no suffix to strip).
            ("https://api.example.com/v1", "https://api.example.com/v1/"),
            // Redundant trailing slash must not produce a doubled one.
            (
                "https://api.example.com/v1/chat/completions/",
                "https://api.example.com/v1/",
            ),
        ] {
            assert_eq!(endpoint_base_from_chat_url(input), want, "for {input}");
        }
    }

    #[test]
    fn api_type_selects_the_adapter_and_defaults_to_openai() {
        assert_eq!(adapter_kind_for(None), AdapterKind::OpenAI);
        assert_eq!(adapter_kind_for(Some("openai")), AdapterKind::OpenAI);
        assert_eq!(adapter_kind_for(Some("anthropic")), AdapterKind::Anthropic);
        assert_eq!(adapter_kind_for(Some("google")), AdapterKind::Gemini);
        // An unknown value must not fail the turn -- OpenAI-compatible is the
        // shape every configured provider actually serves.
        assert_eq!(adapter_kind_for(Some("who-knows")), AdapterKind::OpenAI);
    }

    #[test]
    fn system_messages_are_lifted_out_and_concatenated() {
        let body = json!({
            "model": "m",
            "messages": [
                { "role": "system", "content": "be terse" },
                { "role": "user", "content": "hi" },
                { "role": "system", "content": "and precise" },
            ]
        });
        let (_, req) = chat_request_from_body(&body).unwrap();
        assert_eq!(req.system.as_deref(), Some("be terse\n\nand precise"));
        assert_eq!(req.messages.len(), 1, "only the user turn remains");
    }

    #[test]
    fn assistant_reasoning_and_tool_calls_survive_the_round_trip() {
        let body = json!({
            "model": "m",
            "messages": [{
                "role": "assistant",
                "content": "calling",
                "reasoning_content": "i should look it up",
                "tool_calls": [{
                    "id": "call_abc",
                    "type": "function",
                    "function": { "name": "grep", "arguments": "{\"q\":\"x\"}" }
                }]
            }]
        });
        let (_, req) = chat_request_from_body(&body).unwrap();
        let parts: Vec<&ContentPart> = req.messages[0].content.iter().collect();

        assert!(
            parts.iter().any(
                |p| matches!(p, ContentPart::ReasoningContent(r) if r == "i should look it up")
            ),
            "reasoning is carried so the adapter can resend it: {parts:?}"
        );
        let call = parts
            .iter()
            .find_map(|p| match p {
                ContentPart::ToolCall(tc) => Some(tc),
                _ => None,
            })
            .expect("tool call preserved");
        assert_eq!(call.call_id, "call_abc");
        assert_eq!(call.fn_name, "grep");
        // Parsed, not left as a string, so genai re-serializes real JSON.
        assert_eq!(call.fn_arguments, json!({ "q": "x" }));
    }

    /// A truncated argument cannot be parsed. Keeping the raw text beats
    /// inventing an object the model never emitted.
    #[test]
    fn unparsable_tool_arguments_are_kept_verbatim() {
        let tc = json!({
            "id": "c1",
            "function": { "name": "write", "arguments": "{\"path\": \"a.txt" }
        });
        assert_eq!(
            tool_call_from_json(&tc).fn_arguments,
            json!("{\"path\": \"a.txt")
        );
    }

    #[test]
    fn thought_signatures_round_trip_through_the_persisted_tool_call() {
        let mut call = ToolCall {
            call_id: "c1".into(),
            fn_name: "ls".into(),
            fn_arguments: json!({}),
            thought_signatures: Some(vec!["sigA".into()]),
        };
        let wire = tool_call_to_json(&call, "{}".into());
        assert_eq!(refusals::signature_of(&wire), Some("sigA"));
        let history = json!([{ "role": "assistant", "content": null, "tool_calls": [wire] }]);
        let (_, msgs) = messages_from_body(&json!({ "messages": history })).unwrap();
        let parts = msgs[0].content.parts();
        assert!(matches!(parts[0], ContentPart::ThoughtSignature(_)));
        assert!(matches!(parts[1], ContentPart::ToolCall(_)));
        call.thought_signatures = None;
        assert_eq!(refusals::signature_of(&tool_call_to_json(&call, "{}".into())), None);
    }

    #[test]
    fn absent_tool_arguments_become_an_empty_object() {
        let tc = json!({ "id": "c1", "function": { "name": "ls", "arguments": "" } });
        assert_eq!(tool_call_from_json(&tc).fn_arguments, json!({}));
    }

    #[test]
    fn tool_result_messages_become_tool_responses() {
        let body = json!({
            "model": "m",
            "messages": [
                { "role": "tool", "tool_call_id": "call_abc", "content": "42" }
            ]
        });
        let (_, req) = chat_request_from_body(&body).unwrap();
        assert!(matches!(req.messages[0].role, ChatRole::Tool));
        let parts: Vec<&ContentPart> = req.messages[0].content.iter().collect();
        assert!(
            parts.iter().any(|p| matches!(
                p,
                ContentPart::ToolResponse(tr) if tr.call_id == "call_abc" && tr.content == "42"
            )),
            "tool result keyed by call id: {parts:?}"
        );
    }

    /// The image's base64 payload, when `part` is an inline image.
    fn inline_image(part: &ContentPart) -> Option<(&str, &str)> {
        match part {
            ContentPart::Binary(Binary {
                content_type,
                source: BinarySource::Base64(data),
                ..
            }) => Some((content_type.as_str(), data.as_ref())),
            _ => None,
        }
    }

    #[test]
    fn user_content_parts_keep_their_images_in_order() {
        let body = json!({
            "model": "m",
            "messages": [{
                "role": "user",
                "content": [
                    { "type": "text", "text": "look: " },
                    { "type": "image_url", "image_url": { "url": "data:image/png;base64,AAA" } },
                    { "type": "text", "text": "what is it?" }
                ]
            }]
        });
        let (_, req) = chat_request_from_body(&body).unwrap();
        let parts: Vec<&ContentPart> = req.messages[0].content.iter().collect();
        assert_eq!(parts.len(), 3, "{parts:?}");
        assert!(matches!(parts[0], ContentPart::Text(t) if t == "look: "));
        assert_eq!(inline_image(parts[1]), Some(("image/png", "AAA")));
        assert!(matches!(parts[2], ContentPart::Text(t) if t == "what is it?"));
    }

    #[test]
    fn a_remote_image_url_is_forwarded_as_a_url() {
        let body = json!({
            "model": "m",
            "messages": [{
                "role": "user",
                "content": [
                    { "type": "image_url", "image_url": { "url": "https://x.test/a.jpg" } }
                ]
            }]
        });
        let (_, req) = chat_request_from_body(&body).unwrap();
        let parts: Vec<&ContentPart> = req.messages[0].content.iter().collect();
        assert!(
            matches!(parts[0], ContentPart::Binary(Binary { source: BinarySource::Url(u), .. })
                if u == "https://x.test/a.jpg"),
            "{parts:?}"
        );
    }

    /// `ToolResponse.content` is a string, so a tool's image cannot ride in
    /// the tool message. It follows the run of tool messages, never between
    /// them (that would split the replies to one assistant turn's calls, which
    /// OpenAI rejects), and a user turn right after absorbs it, so no two user
    /// turns sit back to back for an adapter that demands alternation.
    #[test]
    fn tool_images_lead_the_next_user_turn() {
        let body = json!({
            "model": "m",
            "messages": [
                { "role": "assistant", "content": "", "tool_calls": [
                    { "id": "c1", "type": "function", "function": { "name": "cam", "arguments": "{}" } },
                    { "id": "c2", "type": "function", "function": { "name": "ls", "arguments": "{}" } }
                ]},
                { "role": "tool", "tool_call_id": "c1", "content": [
                    { "type": "text", "text": "frame" },
                    { "type": "image_url", "image_url": { "url": "data:image/png;base64,QUJD" } }
                ]},
                { "role": "tool", "tool_call_id": "c2", "content": "a.txt" },
                { "role": "user", "content": "next" }
            ]
        });
        let (_, req) = chat_request_from_body(&body).unwrap();
        let roles: Vec<_> = req.messages.iter().map(|m| format!("{:?}", m.role)).collect();
        assert_eq!(roles, ["Assistant", "Tool", "Tool", "User"]);
        let tool: Vec<&ContentPart> = req.messages[1].content.iter().collect();
        assert!(
            matches!(tool[0], ContentPart::ToolResponse(tr) if tr.call_id == "c1" && tr.content == "frame"),
            "the tool message keeps its text: {tool:?}"
        );
        let user: Vec<&ContentPart> = req.messages[3].content.iter().collect();
        assert!(
            matches!(user[0], ContentPart::Text(t) if t.contains("c1")),
            "the image is labeled with the call it answers: {user:?}"
        );
        assert_eq!(inline_image(user[1]), Some(("image/png", "QUJD")));
        assert!(matches!(user[2], ContentPart::Text(t) if t == "next"), "{user:?}");
    }

    /// With no user turn to absorb them, the images get their own carrier,
    /// and the assistant turn after it keeps the roles alternating.
    #[test]
    fn tool_images_without_a_following_user_turn_get_a_carrier() {
        let body = json!({
            "model": "m",
            "messages": [
                { "role": "assistant", "content": "", "tool_calls": [
                    { "id": "c1", "type": "function", "function": { "name": "cam", "arguments": "{}" } }
                ]},
                { "role": "tool", "tool_call_id": "c1", "content": [
                    { "type": "image_url", "image_url": { "url": "data:image/png;base64,QUJD" } }
                ]},
                { "role": "assistant", "content": "a red square" }
            ]
        });
        let (_, req) = chat_request_from_body(&body).unwrap();
        let roles: Vec<_> = req.messages.iter().map(|m| format!("{:?}", m.role)).collect();
        assert_eq!(roles, ["Assistant", "Tool", "User", "Assistant"]);
    }

    #[test]
    fn a_trailing_tool_image_is_still_forwarded() {
        let body = json!({
            "model": "m",
            "messages": [
                { "role": "tool", "tool_call_id": "c1", "content": [
                    { "type": "image_url", "image_url": { "url": "data:image/jpeg;base64,QUJD" } }
                ]}
            ]
        });
        let (_, req) = chat_request_from_body(&body).unwrap();
        assert_eq!(req.messages.len(), 2);
        let carried: Vec<&ContentPart> = req.messages[1].content.iter().collect();
        assert_eq!(inline_image(carried[1]), Some(("image/jpeg", "QUJD")));
    }

    #[test]
    fn a_malformed_image_part_is_dropped_not_fatal() {
        let body = json!({
            "model": "m",
            "messages": [{
                "role": "user",
                "content": [
                    { "type": "text", "text": "hi" },
                    { "type": "image_url", "image_url": { "url": "data:image/png,notbase64" } },
                    { "type": "image_url" }
                ]
            }]
        });
        let (_, req) = chat_request_from_body(&body).unwrap();
        let parts: Vec<&ContentPart> = req.messages[0].content.iter().collect();
        assert_eq!(parts.len(), 1, "{parts:?}");
    }

    #[test]
    fn non_standard_params_ride_through_extra_body() {
        let body = json!({
            "model": "m",
            "messages": [],
            "temperature": 0.4,
            "top_p": 0.9,
            "max_tokens": 256,
            "top_k": 40,
            "stop": ["<end>"],
            "reasoning_effort": "high"
        });
        let options = options_from_body(&body);
        assert_eq!(options.temperature, Some(0.4));
        assert_eq!(options.top_p, Some(0.9));
        assert_eq!(options.max_tokens, Some(256));
        assert_eq!(options.stop_sequences, vec!["<end>".to_string()]);
        assert!(matches!(
            options.reasoning_effort,
            Some(ReasoningEffort::High)
        ));
        // `top_k` has no typed home; it must still reach llama.cpp / vLLM.
        assert_eq!(
            options.extra_body.as_ref().and_then(|b| b.get("top_k")),
            Some(&json!(40))
        );
    }

    #[test]
    fn tool_choice_reaches_the_options() {
        let none = options_from_body(&json!({ "tool_choice": "none" }));
        assert_eq!(none.tool_choice, Some(ToolChoice::None));
        let forced = options_from_body(&json!({
            "tool_choice": { "type": "function", "function": { "name": "bash" } }
        }));
        assert_eq!(forced.tool_choice, Some(ToolChoice::tool("bash")));
        assert_eq!(options_from_body(&json!({})).tool_choice, None);
        let extra = options_from_body(&json!({ "min_p": 0.05, "parallel_tool_calls": false }));
        let extra = extra.extra_body.expect("extra");
        assert_eq!(extra.get("min_p"), Some(&json!(0.05)));
        assert_eq!(extra.get("parallel_tool_calls"), Some(&json!(false)));
    }

    fn header<'a>(h: &'a [(String, String)], name: &str) -> Option<&'a str> {
        h.iter().find(|(k, _)| k == name).map(|(_, v)| v.as_str())
    }

    #[test]
    fn anthropic_override_headers_include_x_api_key() {
        let h = auth_headers_for(AdapterKind::Anthropic, Some("k"));
        assert_eq!(header(&h, "x-api-key"), Some("k"));
        assert_eq!(header(&h, "anthropic-version"), Some("2023-06-01"));
        assert_eq!(header(&h, "Authorization"), None);
    }

    #[test]
    fn gemini_override_headers_include_x_goog_api_key() {
        let h = auth_headers_for(AdapterKind::Gemini, Some("k"));
        assert_eq!(header(&h, "x-goog-api-key"), Some("k"));
        assert_eq!(header(&h, "Authorization"), None);
    }

    #[test]
    fn openai_override_headers_keep_bearer_and_skip_empty_key() {
        let h = auth_headers_for(AdapterKind::OpenAI, Some("k"));
        assert_eq!(header(&h, "Authorization"), Some("Bearer k"));
        assert!(auth_headers_for(AdapterKind::OpenAI, Some("")).is_empty());
    }

    #[test]
    fn a_bare_string_stop_is_accepted_as_well_as_an_array() {
        let body = json!({ "model": "m", "messages": [], "stop": "STOP" });
        assert_eq!(
            options_from_body(&body).stop_sequences,
            vec!["STOP".to_string()]
        );
    }

    #[test]
    fn tools_carry_their_schema_across() {
        let body = json!({
            "model": "m",
            "messages": [],
            "tools": [{
                "type": "function",
                "function": {
                    "name": "grep",
                    "description": "search",
                    "parameters": { "type": "object", "properties": { "q": { "type": "string" } } }
                }
            }]
        });
        let (_, req) = chat_request_from_body(&body).unwrap();
        let tools = req.tools.expect("tools converted");
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name.as_str(), "grep");
        assert_eq!(tools[0].description.as_deref(), Some("search"));
        assert_eq!(
            tools[0].schema.as_ref().and_then(|s| s.get("type")),
            Some(&json!("object"))
        );
    }

    /// llama.cpp turns the schemas into a grammar and refuses the whole request
    /// over one long limit ("number of repetitions exceeds sane defaults"), so
    /// no run got as far as its first reply on such a server.
    #[test]
    fn no_tool_is_sent_with_a_limit_llama_cpp_refuses() {
        let tools = tauri_plugin_agent_tools::tools::schema::builtin_tool_schemas();
        assert!(json!(tools).to_string().contains("\"maxLength\":"), "a tool with such a limit");
        let body = json!({ "model": "m", "messages": [], "tools": tools });
        let (_, req) = chat_request_from_body(&refusals::fit("http://127.0.0.1", body)).unwrap();
        let sent = req.tools.expect("tools converted");
        assert_eq!(sent.len(), tools.len());
        for tool in sent {
            let schema = tool.schema.unwrap_or_default().to_string();
            for limit in ["maxLength", "minLength", "maxItems", "minItems"] {
                assert!(!schema.contains(&format!("\"{limit}\":")), "{}: {limit}", tool.name.as_str());
            }
        }
    }

    #[test]
    fn a_body_without_a_model_or_messages_is_rejected() {
        assert!(chat_request_from_body(&json!({ "messages": [] })).is_err());
        assert!(chat_request_from_body(&json!({ "model": "m" })).is_err());
    }

    // -- End-to-end: a real socket, real SSE bytes, the real genai stack.
    // The conversion tests above prove the mapping; these prove the wire.

    fn sink() -> (
        mpsc::UnboundedSender<StreamEvent>,
        mpsc::UnboundedReceiver<StreamEvent>,
    ) {
        mpsc::unbounded_channel()
    }

    fn sse_response(events: &[&str]) -> String {
        let body: String = events.iter().map(|e| format!("data: {e}\n\n")).collect();
        let body = format!("{body}data: [DONE]\n\n");
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
    }

    fn status_response(status: u16, reason: &str, body: &str) -> String {
        format!(
            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
    }

    /// Serve one canned reply per connection, in order. `None` accepts the
    /// request then hangs up without a byte -- what a reclaimed pooled
    /// connection looks like from the client side.
    async fn serve(replies: Vec<Option<String>>) -> (String, tokio::task::JoinHandle<()>) {
        use tokio::io::{AsyncReadExt, AsyncWriteExt};
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind");
        let addr = listener.local_addr().expect("addr");
        let handle = tokio::spawn(async move {
            let mut open = Vec::new();
            for reply in replies {
                let Ok((mut sock, _)) = listener.accept().await else {
                    return;
                };
                let mut scratch = [0u8; 8192];
                let _ = sock.read(&mut scratch).await;
                match reply {
                    Some(bytes) => {
                        let _ = sock.write_all(bytes.as_bytes()).await;
                        let _ = sock.flush().await;
                        // Graceful FIN, not an abrupt drop: closing the socket
                        // outright can RST away bytes the client has not read.
                        let _ = sock.shutdown().await;
                        open.push(sock);
                    }
                    None => drop(sock),
                }
            }
        });
        (format!("http://{addr}/v1/chat/completions"), handle)
    }

    fn body() -> serde_json::Value {
        json!({ "model": "m", "messages": [{ "role": "user", "content": "hi" }] })
    }

    async fn run(
        url: &str,
        keys: &[String],
        events: &mpsc::UnboundedSender<StreamEvent>,
    ) -> Result<serde_json::Value, String> {
        stream_chat_completions(&build_http_client(), url, keys, None, &body(), events, Sending::default()).await
    }

    /// An SSE reply with no `[DONE]`: the connection just closes.
    fn cut_off_response(events: &[&str]) -> String {
        let body: String = events.iter().map(|e| format!("data: {e}\n\n")).collect();
        format!(
            "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{body}",
            body.len()
        )
    }

    /// O11-006: a 200 whose stream closed before any byte reached the consumer
    /// is as safe to retry as a dropped connection, so the next attempt carries
    /// the turn instead of the empty one ending it.
    #[tokio::test]
    async fn an_empty_successful_stream_is_retried_not_finished() {
        let (url, server) = serve(vec![
            Some(cut_off_response(&[])),
            Some(sse_response(&[
                r#"{"choices":[{"delta":{"content":"hi"}}]}"#,
                r#"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
            ])),
        ])
        .await;
        let (tx, _rx) = sink();
        let completion = run(&url, &[], &tx).await.expect("the retry carries the turn");
        assert_eq!(completion["choices"][0]["message"]["content"], "hi");
        server.await.expect("server");
    }

    #[test]
    fn an_empty_stream_names_what_happened() {
        assert!(truncated_stream_message(false).contains("without sending an answer"));
        assert!(truncated_stream_message(true).contains("before it finished"));
    }

    #[tokio::test]
    async fn a_cut_off_tool_call_fails_even_on_a_local_server() {
        let half = cut_off_response(&[
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"c1","type":"function","function":{"name":"f","arguments":"{\"a\""}}]}}]}"#,
        ]);
        let (url, server) = serve(vec![Some(half); 1 + MAX_DROPS as usize]).await;
        let (tx, _rx) = sink();
        let err = run(&url, &[], &tx)
            .await
            .expect_err("a half-sent tool call is not a completed answer");
        assert!(err.contains("before it finished"), "{err}");
        server.await.expect("server");
    }

    #[tokio::test]
    async fn a_local_server_that_omits_done_keeps_its_text() {
        let (url, server) = serve(vec![Some(cut_off_response(&[
            r#"{"choices":[{"delta":{"content":"hello"}}]}"#,
        ]))])
        .await;
        let (tx, _rx) = sink();
        let completion = run(&url, &[], &tx).await.expect("local text is kept");
        assert_eq!(completion["choices"][0]["message"]["content"], "hello");
        server.await.expect("server");
    }

    #[test]
    fn local_endpoints_are_loopback_only() {
        assert!(is_local_endpoint("http://127.0.0.1:8080/v1/chat/completions"));
        assert!(is_local_endpoint("http://localhost:1337/v1/chat/completions"));
        assert!(is_local_endpoint("http://[::1]:8080/v1/chat/completions"));
        assert!(!is_local_endpoint("https://api.openai.com/v1/chat/completions"));
        assert!(!is_local_endpoint("not a url"));
    }

    #[tokio::test]
    async fn usage_only_tail_is_reconstructed_for_the_tui() {
        let (url, server) = serve(vec![Some(sse_response(&[
            r#"{"choices":[{"delta":{"content":"ok"}}]}"#,
            r#"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
            r#"{"choices":[],"usage":{"prompt_tokens":42,"completion_tokens":3,"total_tokens":45}}"#,
        ]))])
        .await;

        let (tx, _) = sink();
        let completion = run(&url, &[], &tx).await.expect("stream succeeds");
        assert_eq!(completion["usage"]["prompt_tokens"], 42);
        assert_eq!(completion["usage"]["completion_tokens"], 3);
        assert_eq!(completion["usage"]["total_tokens"], 45);
        server.await.expect("server");
    }

    #[tokio::test]
    async fn streams_tokens_and_reconstructs_the_completion() {
        let (url, server) = serve(vec![Some(sse_response(&[
            r#"{"choices":[{"delta":{"content":"He"}}]}"#,
            r#"{"choices":[{"delta":{"content":"llo"}}]}"#,
            r#"{"choices":[{"delta":{"content":" there"}}]}"#,
            r#"{"choices":[{"delta":{},"finish_reason":"stop"}],"usage":{"prompt_tokens":3,"completion_tokens":2,"total_tokens":5}}"#,
        ]))])
        .await;

        let (tx, mut rx) = sink();
        let completion = run(&url, &[], &tx).await.expect("stream succeeds");

        assert_eq!(completion["choices"][0]["message"]["content"], "Hello there");
        assert_eq!(completion["choices"][0]["finish_reason"], "stop");
        assert_eq!(completion["usage"]["prompt_tokens"], 3);
        assert_eq!(completion["usage"]["completion_tokens"], 2);
        assert_eq!(completion["usage"]["total_tokens"], 5);

        drop(tx);
        let mut tokens = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            if let StreamEvent::Token { text } = ev {
                tokens.push(text);
            }
        }
        // A word is passed on once it is whole.
        assert_eq!(tokens, vec!["Hello ", "there"]);
        server.await.expect("server");
    }

    /// The TUI mutes the log facade, so a retry announced only through
    /// `log::warn!` left the user watching a spinner for the whole retry budget.
    /// Each retry has to reach the consumer as an event, before the answer.
    #[tokio::test]
    async fn each_retry_is_announced_before_the_backoff() {
        let (url, server) = serve(vec![
            Some(status_response(503, "Service Unavailable", r#"{"error":"busy"}"#)),
            None,
            Some(sse_response(&[
                r#"{"choices":[{"delta":{"content":"hi"}}]}"#,
                r#"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
            ])),
        ])
        .await;

        let (tx, mut rx) = sink();
        run(&url, &[], &tx).await.expect("the retries carry the turn");
        drop(tx);
        let events: Vec<StreamEvent> = std::iter::from_fn(|| rx.try_recv().ok()).collect();
        let retries: Vec<(u32, u32, String)> = events
            .iter()
            .filter_map(|ev| match ev {
                StreamEvent::Retry { attempt, max_attempts, reason, .. } => {
                    Some((*attempt, *max_attempts, reason.clone()))
                }
                _ => None,
            })
            .collect();
        assert_eq!(retries.len(), 2, "one event per retry: {events:?}");
        assert_eq!((retries[0].0, retries[0].1), (2, OUTAGE_ATTEMPTS));
        assert_eq!((retries[1].0, retries[1].1), (3, OUTAGE_ATTEMPTS));
        assert!(retries[0].2.contains("503"), "{}", retries[0].2);
        assert!(!retries[0].2.contains('\n'), "a one-line reason: {}", retries[0].2);
        let first_token = events.iter().position(|e| matches!(e, StreamEvent::Token { .. }));
        let last_retry = events.iter().rposition(|e| matches!(e, StreamEvent::Retry { .. }));
        assert!(first_token > last_retry, "the retries precede the answer: {events:?}");
        server.await.expect("server");
    }

    /// The whole reason for this migration: vLLM (and so `tokamak-1-preview`)
    /// spells the field `reasoning`, not `reasoning_content`. genai accepts both
    /// and normalizes, so the reasoning pane is no longer empty for Tokamak.
    #[tokio::test]
    async fn bare_reasoning_deltas_surface_as_reasoning_events() {
        let (url, server) = serve(vec![Some(sse_response(&[
            r#"{"choices":[{"delta":{"reasoning":"We"}}]}"#,
            r#"{"choices":[{"delta":{"reasoning":" need 391"}}]}"#,
            r#"{"choices":[{"delta":{"content":"391"}}]}"#,
            r#"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
        ]))])
        .await;

        let (tx, mut rx) = sink();
        let completion = run(&url, &[], &tx).await.expect("stream succeeds");

        assert_eq!(completion["choices"][0]["message"]["content"], "391");
        assert_eq!(
            completion["choices"][0]["message"]["reasoning_content"], "We need 391",
            "normalized onto the canonical spelling: {completion}"
        );

        drop(tx);
        let (mut reasoning, mut tokens) = (Vec::new(), Vec::new());
        while let Ok(ev) = rx.try_recv() {
            match ev {
                StreamEvent::Reasoning { text } => reasoning.push(text),
                StreamEvent::Token { text } => tokens.push(text),
                _ => {}
            }
        }
        assert_eq!(reasoning, vec!["We", " need 391"]);
        assert_eq!(tokens, vec!["391"], "reasoning never leaks into content");
        server.await.expect("server");
    }

    #[tokio::test]
    async fn tool_call_arguments_stream_as_deltas_and_land_in_the_completion() {
        let (url, server) = serve(vec![Some(sse_response(&[
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_1","function":{"name":"grep","arguments":""}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"{\"q\":"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"function":{"arguments":"\"x\"}"}}]}}]}"#,
            r#"{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#,
        ]))])
        .await;

        let (tx, mut rx) = sink();
        let completion = run(&url, &[], &tx).await.expect("stream succeeds");

        assert_eq!(completion["choices"][0]["finish_reason"], "tool_calls");
        let call = &completion["choices"][0]["message"]["tool_calls"][0];
        assert_eq!(call["id"], "call_1");
        assert_eq!(call["function"]["name"], "grep");
        // Arguments go back as a JSON *string*, which is what the loop parses.
        assert_eq!(call["function"]["arguments"], r#"{"q":"x"}"#);

        drop(tx);
        let (mut started, mut args) = (Vec::new(), String::new());
        while let Ok(ev) = rx.try_recv() {
            match ev {
                StreamEvent::ToolCallStarted { id, name } => started.push((id, name)),
                StreamEvent::ToolCallArgsDelta { delta, .. } => args.push_str(&delta),
                _ => {}
            }
        }
        assert_eq!(
            started,
            vec![("call_1".to_string(), "grep".to_string())],
            "announced exactly once"
        );
        // Deltas, not prefixes: concatenating them must rebuild the arguments
        // rather than repeating them.
        assert_eq!(args, r#"{"q":"x"}"#);
        server.await.expect("server");
    }

    /// Gemini's OpenAI-compatible endpoint streams parallel tool calls with no
    /// `index`, one call per chunk. The position fallback gave every one of
    /// them slot 0, merging them into a single call with spliced arguments.
    #[tokio::test]
    async fn unindexed_parallel_tool_calls_stay_apart() {
        let (url, server) = serve(vec![Some(sse_response(&[
            r#"{"choices":[{"delta":{"tool_calls":[{"id":"call_a","function":{"name":"read","arguments":"{\"path\":\"a\"}"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"id":"call_b","function":{"name":"grep","arguments":"{\"q\":"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"function":{"arguments":"\"x\"}"}}]}}]}"#,
            r#"{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#,
        ]))])
        .await;

        let (tx, _rx) = sink();
        let completion = run(&url, &[], &tx).await.expect("stream succeeds");
        let calls = &completion["choices"][0]["message"]["tool_calls"];
        assert_eq!(calls.as_array().map(|c| c.len()), Some(2), "{calls:#}");
        assert_eq!(calls[0]["id"], "call_a");
        assert_eq!(calls[0]["function"]["name"], "read");
        assert_eq!(calls[0]["function"]["arguments"], r#"{"path":"a"}"#);
        assert_eq!(calls[1]["id"], "call_b");
        assert_eq!(calls[1]["function"]["name"], "grep");
        assert_eq!(calls[1]["function"]["arguments"], r#"{"q":"x"}"#);
        server.await.expect("server");
    }

    /// genai 0.7.0-beta.19 read only `delta.tool_calls[0]` of a non-final chunk, so
    /// a provider that batches several calls into one SSE chunk lost all but the
    /// first. The vendored crate (see `src-tauri/vendor/genai/FLINT-PATCH.md`)
    /// handles every entry; this guards the patch from being dropped by a bump.
    #[tokio::test]
    async fn two_tool_calls_in_one_chunk_are_both_delivered() {
        let (url, server) = serve(vec![Some(sse_response(&[
            r#"{"choices":[{"delta":{"role":"assistant","content":null,"tool_calls":[{"index":0,"id":"call_a","type":"function","function":{"name":"grep","arguments":"{\"q\":\"a\"}"}},{"index":1,"id":"call_b","type":"function","function":{"name":"read","arguments":"{\"p\":"}}]}}]}"#,
            r#"{"choices":[{"delta":{"tool_calls":[{"index":1,"function":{"arguments":"\"b\"}"}}]}}]}"#,
            r#"{"choices":[{"delta":{},"finish_reason":"tool_calls"}]}"#,
        ]))])
        .await;

        let (tx, mut rx) = sink();
        let completion = run(&url, &[], &tx).await.expect("stream succeeds");
        let calls = completion["choices"][0]["message"]["tool_calls"]
            .as_array()
            .expect("tool calls");
        assert_eq!(calls.len(), 2, "no call lost: {calls:?}");
        assert_eq!(calls[0]["id"], "call_a");
        assert_eq!(calls[0]["function"]["arguments"], r#"{"q":"a"}"#);
        assert_eq!(calls[1]["id"], "call_b");
        assert_eq!(calls[1]["function"]["name"], "read");
        assert_eq!(calls[1]["function"]["arguments"], r#"{"p":"b"}"#);

        drop(tx);
        let mut started = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            if let StreamEvent::ToolCallStarted { id, .. } = ev {
                started.push(id);
            }
        }
        assert_eq!(started, vec!["call_a".to_string(), "call_b".to_string()]);
        server.await.expect("server");
    }

    /// Same defect on the finish chunk (Ollama-style): calls and finish_reason
    /// arrive together, and only the first call was announced.
    #[tokio::test]
    async fn two_tool_calls_alongside_the_finish_reason_are_both_delivered() {
        let (url, server) = serve(vec![Some(sse_response(&[
            r#"{"choices":[{"delta":{"tool_calls":[{"index":0,"id":"call_a","function":{"name":"grep","arguments":"{}"}},{"index":1,"id":"call_b","function":{"name":"read","arguments":"{}"}}]},"finish_reason":"tool_calls"}]}"#,
        ]))])
        .await;

        let (tx, mut rx) = sink();
        let completion = run(&url, &[], &tx).await.expect("stream succeeds");
        let calls = completion["choices"][0]["message"]["tool_calls"]
            .as_array()
            .expect("tool calls");
        assert_eq!(calls.len(), 2);
        drop(tx);
        let mut started = Vec::new();
        while let Ok(ev) = rx.try_recv() {
            if let StreamEvent::ToolCallStarted { id, .. } = ev {
                started.push(id);
            }
        }
        assert_eq!(started, vec!["call_a".to_string(), "call_b".to_string()]);
        server.await.expect("server");
    }

    /// A connection reclaimed while the agent ran tools is the classic long-turn
    /// failure. Nothing was streamed, so the retry is safe -- and must not
    /// duplicate the answer.
    #[tokio::test]
    async fn a_dropped_first_connection_is_retried_and_streams_once() {
        let (url, server) = serve(vec![
            None,
            Some(sse_response(&[
                r#"{"choices":[{"delta":{"content":"hi"}}]}"#,
                r#"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
            ])),
        ])
        .await;

        let (tx, mut rx) = sink();
        let completion = run(&url, &[], &tx)
            .await
            .expect("the retry carries the turn");
        assert_eq!(completion["choices"][0]["message"]["content"], "hi");

        drop(tx);
        let tokens: Vec<String> = std::iter::from_fn(|| rx.try_recv().ok())
            .filter_map(|ev| match ev {
                StreamEvent::Token { text } => Some(text),
                _ => None,
            })
            .collect();
        assert_eq!(tokens, vec!["hi".to_string()], "streamed once, not twice");
        server.await.expect("server");
    }

    /// 401 rotates to the next key rather than burning retries on a key the
    /// upstream has already rejected.
    #[tokio::test]
    async fn an_unauthorized_key_falls_through_to_the_next_key() {
        let (url, server) = serve(vec![
            Some(status_response(
                401,
                "Unauthorized",
                r#"{"error":"bad key"}"#,
            )),
            Some(sse_response(&[
                r#"{"choices":[{"delta":{"content":"ok"}}]}"#,
                r#"{"choices":[{"delta":{},"finish_reason":"stop"}]}"#,
            ])),
        ])
        .await;

        let (tx, _rx) = sink();
        let completion = run(&url, &["dead".into(), "live".into()], &tx)
            .await
            .expect("second key works");
        assert_eq!(completion["choices"][0]["message"]["content"], "ok");
        server.await.expect("server");
    }

    /// Guard against the whole status-detection path silently regressing: with a
    /// single key and a single 401 reply queued, a spurious retry would hit a
    /// closed listener and report a transport error instead. Asserting the 401
    /// itself surfaces proves the status was read, not that a later attempt
    /// happened to succeed.
    #[tokio::test]
    async fn an_unauthorized_status_is_reported_not_retried_away() {
        let (url, server) = serve(vec![Some(status_response(
            401,
            "Unauthorized",
            r#"{"error":"bad key"}"#,
        ))])
        .await;

        let (tx, _rx) = sink();
        let err = run(&url, &["only".into()], &tx)
            .await
            .expect_err("a rejected key fails the turn");
        assert!(
            err.contains("401"),
            "the status reached the caller rather than being masked by a retry: {err}"
        );
        server.await.expect("server");
    }

    /// A 4xx that is not an auth or rate-limit problem is the same on every
    /// attempt, so it must fail immediately rather than spending the budget.
    /// R14: the R13 probe is for TLS endpoints only.
    #[test]
    fn only_a_tls_endpoint_is_diagnosed_for_its_certificate() {
        assert!(could_be_a_certificate_failure("https://api.example.com/v1/chat/completions"));
        assert!(could_be_a_certificate_failure("HTTPS://api.example.com/v1"));
        assert!(!could_be_a_certificate_failure("http://127.0.0.1:1337/v1/chat/completions"));
        assert!(!could_be_a_certificate_failure("httpx"));
        assert!(!could_be_a_certificate_failure(""));
    }

    /// R13: a server whose certificate is not trusted fails at once, with the
    /// reason, instead of ten silent attempts over most of a minute.
    #[tokio::test]
    async fn a_certificate_failure_is_not_retried_and_names_the_reason() {
        let ca = crate::core::net::tls::tests::make_ca();
        let server = crate::core::net::tls::tests::Server::start(ca.path(), "valid");
        let url = format!("https://127.0.0.1:{}/v1/chat/completions", server.port);
        let (tx, _rx) = sink();
        let client = reqwest13::Client::builder().build().unwrap();
        // The probe on its own first: if it cannot tell, nothing downstream can.
        let probe = client.get(&url).timeout(Duration::from_secs(5)).send().await.unwrap_err();
        assert!(
            crate::core::net::tls::certificate_failure(&probe).is_some(),
            "the probe's error was not read as a certificate failure: {probe:?}"
        );
        assert!(diagnose_certificate(&client, &url).await.is_some(), "diagnose_certificate found nothing for {url}");
        let started = std::time::Instant::now();
        let err = stream_chat_completions(&client, &url, &[], None, &body(), &tx, Sending::default()).await.unwrap_err();
        assert!(err.contains("not trusted"), "{err}");
        assert!(err.contains("not retried"), "{err}");
        assert!(!err.contains("attempts"), "{err}");
        assert!(started.elapsed() < Duration::from_secs(10), "took {:?}", started.elapsed());
        assert_eq!(server.requests(), 0, "a request reached a server whose certificate is not trusted");
    }

    #[tokio::test]
    async fn a_bad_request_is_not_retried() {
        let (url, server) = serve(vec![Some(status_response(
            400,
            "Bad Request",
            r#"{"error":{"message":"nope"}}"#,
        ))])
        .await;

        let (tx, _rx) = sink();
        let err = run(&url, &[], &tx).await.expect_err("400 is fatal");
        assert!(err.contains("400"), "status surfaces to the caller: {err}");
        server.await.expect("server");
    }

    #[test]
    fn backoff_grows_then_holds_at_the_ceiling() {
        assert_eq!(next_delay(0, None, 0.0), BASE_RETRY_DELAY);
        assert_eq!(next_delay(1, None, 0.0), BASE_RETRY_DELAY * 2);
        assert_eq!(
            next_delay(20, None, 0.0),
            max_retry_delay(),
            "capped, not overflowing"
        );
    }

    #[test]
    fn a_provider_retry_after_wins_only_when_it_is_longer() {
        let long = Duration::from_secs(30);
        assert_eq!(next_delay(0, Some(long), 0.0), long);
        // A provider asking for less than our backoff does not get to make us
        // hammer it faster than we would have.
        assert_eq!(
            next_delay(5, Some(Duration::from_millis(1)), 0.0),
            max_retry_delay()
        );
    }

    #[test]
    fn jitter_only_ever_shortens_and_stays_inside_the_band() {
        // Full jitter removes exactly the band, and nothing beyond it.
        assert_eq!(
            next_delay(1, None, 1.0),
            (BASE_RETRY_DELAY * 2).mul_f64(1.0 - RETRY_JITTER)
        );
        // Every factor lands between the shortened floor and the full delay, so
        // a jittered wait can never exceed the ceiling callers reason about.
        let full = next_delay(3, None, 0.0);
        let floor = full.mul_f64(1.0 - RETRY_JITTER);
        for step in 0..=10 {
            let delay = next_delay(3, None, f64::from(step) / 10.0);
            assert!(
                delay <= full && delay >= floor,
                "jittered {delay:?} outside [{floor:?}, {full:?}]"
            );
        }
        // Out-of-range factors are clamped rather than extrapolated.
        assert_eq!(next_delay(3, None, 5.0), floor);
        assert_eq!(next_delay(3, None, -5.0), full);
    }

    #[test]
    fn jitter_never_shortens_a_provider_retry_after() {
        // The server asked for 30s. Jittering our own backoff must not turn
        // that into an early retry against a provider that said to wait.
        let asked = Duration::from_secs(30);
        assert_eq!(next_delay(0, Some(asked), 1.0), asked);
        assert_eq!(next_delay(9, Some(asked), 1.0), asked);
    }

    #[test]
    fn the_retry_budget_clamps_and_then_gives_up() {
        let budget = retry_budget();
        let nearly_all = budget - Duration::from_secs(2);
        assert_eq!(
            budgeted(Duration::from_secs(10), nearly_all, budget),
            Some(Duration::from_secs(2)),
            "clamped to what is left"
        );
        assert_eq!(budgeted(Duration::from_secs(1), budget, budget), None);
        assert!(exceeds_budget(Duration::from_secs(10), nearly_all, budget));
        assert!(!exceeds_budget(Duration::from_secs(1), Duration::ZERO, budget));
        // Most limits are per minute, and the provider asks for all of it.
        assert!(!exceeds_budget(Duration::from_secs(60), Duration::ZERO, budget));
    }

    #[test]
    fn retry_limits_take_a_positive_millisecond_override_and_ignore_the_rest() {
        let d = Duration::from_secs(8);
        assert_eq!(duration_from_env_ms(Some("1500"), d), Duration::from_millis(1500));
        assert_eq!(duration_from_env_ms(Some(" 250 "), d), Duration::from_millis(250));
        for odd in [None, Some(""), Some("0"), Some("-5"), Some("fast"), Some("1.5")] {
            assert_eq!(duration_from_env_ms(odd, d), d, "{odd:?}");
        }
    }

    #[test]
    fn only_transient_statuses_are_retried() {
        assert!(matches!(disposition_for_status(500), Disposition::Retry));
        assert!(matches!(disposition_for_status(503), Disposition::Retry));
        assert!(matches!(disposition_for_status(429), Disposition::Retry));
        assert!(matches!(disposition_for_status(401), Disposition::NextKey));
        assert!(matches!(disposition_for_status(402), Disposition::NextKey));
        assert!(matches!(disposition_for_status(403), Disposition::NextKey));
        assert!(matches!(disposition_for_status(400), Disposition::Fatal));
        assert!(matches!(disposition_for_status(404), Disposition::Fatal));
        assert!(matches!(disposition_for_status(422), Disposition::Fatal));
        // The server cannot do this at all, however often it is asked.
        assert!(matches!(disposition_for_status(501), Disposition::Fatal));
        assert!(matches!(disposition_for_status(505), Disposition::Fatal));
    }

    fn failure(cause: Cause, said: &str) -> Failure {
        Failure { cause, said: said.into(), ..Failure::cut_short(false) }
    }

    /// An error sent inside a stream has no status to go by, only its words.
    #[test]
    fn an_error_inside_a_stream_is_read_for_whether_asking_again_can_help() {
        for said in [
            "overloaded_error: Overloaded",
            "api_error: Internal server error",
            "server_error: The server had an error processing your request. Sorry about that!",
            "Provider returned error",
            "rate_limit_exceeded: Rate limit reached, please try again in 400ms",
        ] {
            let failure = failure(Cause::Reported, said);
            assert!(matches!(failure.disposition(), Disposition::Retry), "{said}");
            assert!(failure.is_outage(true), "{said}");
        }
        for said in [
            "invalid_request_error: messages: text content blocks must be non-empty",
            "authentication_error: invalid x-api-key",
            "not_found_error: model: nope",
            "the prompt was blocked: SAFETY",
            "Your request was flagged by our usage policy",
            "insufficient_quota: You exceeded your current quota",
        ] {
            assert!(matches!(failure(Cause::Reported, said).disposition(), Disposition::Fatal), "{said}");
        }
    }

    #[test]
    fn a_quota_that_is_used_up_is_not_a_rate_limit() {
        let spent = failure(Cause::Status(429), r#"{"error":{"code":"insufficient_quota"}}"#);
        assert!(matches!(spent.disposition(), Disposition::NextKey));
        // A provider that names a wait means it.
        let timed = Failure { retry_after: Some(Duration::from_secs(30)), ..spent };
        assert!(matches!(timed.disposition(), Disposition::Retry));
        let busy = failure(Cause::Status(429), "Rate limit reached for requests per minute");
        assert!(matches!(busy.disposition(), Disposition::Retry));
    }

    /// Google says the same of a minute's requests and of a day's, and names a
    /// wait for both, in the body alone. After a day's no wait helps.
    fn googles(quota: &str, wait: &str) -> String {
        json!({ "error": {
            "code": 429,
            "message": format!("You exceeded your current quota, please check your plan and billing details. Please retry in {wait}."),
            "status": "RESOURCE_EXHAUSTED",
            "details": [
                { "@type": "type.googleapis.com/google.rpc.QuotaFailure", "violations": [{
                    "quotaMetric": "generativelanguage.googleapis.com/generate_content_free_tier_requests",
                    "quotaId": format!("GenerateRequestsPer{quota}PerProjectPerModel-FreeTier"),
                }] },
                { "@type": "type.googleapis.com/google.rpc.RetryInfo", "retryDelay": "17s" },
            ],
        } })
        .to_string()
    }

    #[test]
    fn a_wait_is_read_from_the_words_of_a_refusal() {
        for (said, wait) in [
            (googles("Minute", "17.5963543s"), Some(17_596)),
            (googles("Day", "1s"), None),
            (r#"{"error":{"message":"Resource exhausted","details":[{"retryDelay": "43s"}]}}"#.into(), Some(43_000)),
            ("Rate limit reached. Please try again in 1m2.5s.".into(), Some(62_500)),
            ("Rate limit reached for tokens per day (TPD). Please try again in 820ms.".into(), Some(820)),
            ("retry after 20 seconds, then go on".into(), Some(20_000)),
            ("You can retry in 5 different ways".into(), None),
            ("Please try again later.".into(), None),
        ] {
            let failure = failure(Cause::Status(429), &said);
            assert_eq!(failure.wait().map(|wait| wait.as_millis() as u64), wait, "{said}");
            let spent = matches!(failure.disposition(), Disposition::NextKey);
            assert_eq!(spent, said.contains("PerDay"), "{said}");
        }
        // A header is more precise.
        let both = Failure { retry_after: Some(Duration::from_secs(3)), ..failure(Cause::Status(429), "try again in 9s") };
        assert_eq!(both.wait(), Some(Duration::from_secs(3)));
    }

    #[test]
    fn only_a_server_that_is_away_or_busy_is_waited_for() {
        for (cause, known, want) in [
            (Cause::Status(503), false, true),
            (Cause::Status(429), false, true),
            (Cause::Status(500), true, false),
            (Cause::Unreachable, true, true),
            (Cause::Unreachable, false, false),
            (Cause::Connection, true, true),
            (Cause::Connection, false, false),
            (Cause::Silence, true, false),
            (Cause::CutShort, true, false),
        ] {
            assert_eq!(failure(cause, "").is_outage(known), want, "{cause:?} {known}");
        }
        // Backed off to its ceiling, that is most of the budget and no more.
        let waits: Duration = (0..OUTAGE_ATTEMPTS - 1).map(|n| next_delay(n, None, 0.0)).sum();
        assert!(waits <= RETRY_BUDGET && waits * 10 >= RETRY_BUDGET * 9, "{waits:?}");
    }
}
