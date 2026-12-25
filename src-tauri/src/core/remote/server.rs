//! The HTTP(S) and WebSocket listener phones talk to.
//!
//! Routes (all JSON unless noted):
//! - `POST   /remote/v1/pair`         `{code, deviceName}` -> `{pollId, confirmNumber}`
//! - `GET    /remote/v1/pair/status`  header `X-Flint-Pairing: <pollId>`
//! - `GET    /remote/v1/me`           the calling device
//! - `DELETE /remote/v1/me`           unpair the calling device
//! - `POST   /remote/v1/rpc`          `{id, method, params}` -> `{id, result}|{id, error}`
//! - `GET    /remote/v1/events`       WebSocket of desktop events
//! - `POST   /remote/v1/upload`       chunked attachment upload (see `upload`)
//! - `GET    /remote/v1/preview/...`  the session's live preview, proxied
//! - `GET    /m/...`                  the phone app's static files
//!
//! `push.*` RPCs (VAPID key, subscribe, switches, test) are answered here, not
//! by the window; see `push.rs`.
//!
//! Everything but the two pairing routes and `/m/` needs
//! `Authorization: Bearer <token>`. The WebSocket takes the token in
//! `Sec-WebSocket-Protocol` (`flint-auth.<token>`) or as its first message,
//! never in the URL, where it would end up in logs and history.
//!
//! The live preview (`preview.rs`) is the one exception to the origin rule:
//! its sandboxed pages send `Origin: null`, accepted on preview requests only.
//!
//! Browser defences: the `Host` header must name this listener (so a DNS
//! rebinding page cannot reach it under its own name), and a request that
//! carries an `Origin` must come from this listener's own origin. Nothing is
//! served cross-origin, so no CORS headers are ever sent.

use std::collections::HashSet;
use std::convert::Infallible;
use std::net::{IpAddr, SocketAddr};
use std::sync::Arc;
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use http_body_util::{BodyExt, Full, Limited};
use hyper::body::{Bytes, Incoming};
use hyper::header::{self, HeaderMap, HeaderValue};
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Method, Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use serde::Deserialize;
use serde_json::{json, Value};
use tokio::io::{AsyncRead, AsyncWrite};
use tokio::net::TcpListener;
use tokio::sync::watch;
use tokio_rustls::TlsAcceptor;
use tokio_tungstenite::tungstenite::handshake::derive_accept_key;
use tokio_tungstenite::tungstenite::protocol::{frame::coding::CloseCode, CloseFrame, Role, WebSocketConfig};
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::WebSocketStream;

use super::auth::Device;
use super::hub::{computer_name, event_matches, ClaimError, RemoteHub, RpcReject};
use super::preview;
use super::static_files;
use super::uploads::{UploadError, CHUNK_SIZE};

pub const API_PREFIX: &str = "/remote/v1";
pub const WS_PROTOCOL: &str = "flint-remote.v1";
const WS_AUTH_PREFIX: &str = "flint-auth.";
const MAX_RPC_BODY: usize = 256 * 1024;
const MAX_PAIR_BODY: usize = 4 * 1024;
/// `voice.transcribe` carries a recording (base64 WAV, about 2.5 minutes).
const MAX_VOICE_BODY: usize = 6 * 1024 * 1024;
const VOICE_METHOD: &str = "voice.transcribe";
/// A socket that has not authenticated by then is closed.
const WS_AUTH_TIMEOUT: Duration = Duration::from_secs(10);
/// Largest message or frame a socket accepts. A phone sends JSON commands,
/// and a chat prompt can be long (pasted logs, code), so this is generous;
/// attachments go through the chunked HTTP upload instead. Before a socket
/// has authenticated nobody can make the app buffer more than this, and
/// `WS_MAX_UNAUTHENTICATED_PER_IP` bounds how many of them one address holds.
const WS_MAX_MESSAGE: usize = 1024 * 1024;
/// Sockets one address may hold open without having authenticated.
const WS_MAX_UNAUTHENTICATED_PER_IP: usize = 32;

/// Counts the sockets of one address that have not authenticated yet; the
/// slot is given back when the guard is dropped.
struct UnauthSlot {
    ip: IpAddr,
}

fn unauth_counts() -> &'static std::sync::Mutex<std::collections::HashMap<IpAddr, usize>> {
    static COUNTS: std::sync::OnceLock<std::sync::Mutex<std::collections::HashMap<IpAddr, usize>>> =
        std::sync::OnceLock::new();
    COUNTS.get_or_init(Default::default)
}

impl UnauthSlot {
    fn acquire(ip: IpAddr, cap: usize) -> Option<UnauthSlot> {
        let mut counts = unauth_counts().lock().unwrap_or_else(|e| e.into_inner());
        let n = counts.entry(ip).or_insert(0);
        if *n >= cap {
            return None;
        }
        *n += 1;
        Some(UnauthSlot { ip })
    }
}

impl Drop for UnauthSlot {
    fn drop(&mut self) {
        let mut counts = unauth_counts().lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = counts.get_mut(&self.ip) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                counts.remove(&self.ip);
            }
        }
    }
}

/// Total sockets the listener serves at once, and how many one address may hold.
const MAX_CONNECTIONS: usize = 128;
const MAX_CONNECTIONS_PER_IP: usize = 16;
/// A write that makes no progress this long means the phone is gone.
const WS_SEND_TIMEOUT: Duration = Duration::from_secs(10);

type IpCounts = Arc<std::sync::Mutex<std::collections::HashMap<IpAddr, usize>>>;

/// Caps concurrent connections, overall and per address. A permit is held for
/// the life of a connection and given back on drop.
struct ConnLimiter {
    total: Arc<tokio::sync::Semaphore>,
    per_ip: IpCounts,
    per_ip_cap: usize,
}

struct ConnPermit {
    _total: tokio::sync::OwnedSemaphorePermit,
    per_ip: IpCounts,
    ip: IpAddr,
}

impl ConnLimiter {
    fn new(total: usize, per_ip_cap: usize) -> Self {
        Self {
            total: Arc::new(tokio::sync::Semaphore::new(total)),
            per_ip: Default::default(),
            per_ip_cap,
        }
    }

    fn try_acquire(&self, ip: IpAddr) -> Option<ConnPermit> {
        let total = self.total.clone().try_acquire_owned().ok()?;
        let mut counts = self.per_ip.lock().unwrap_or_else(|e| e.into_inner());
        let n = counts.entry(ip).or_insert(0);
        // A proxy on this computer (Tailscale Serve, Caddy) brings every device
        // here from the same address; only the limit for all holds for it.
        if *n >= self.per_ip_cap && !ip.to_canonical().is_loopback() {
            return None;
        }
        *n += 1;
        Some(ConnPermit { _total: total, per_ip: self.per_ip.clone(), ip })
    }
}

impl Drop for ConnPermit {
    fn drop(&mut self) {
        let mut counts = self.per_ip.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(n) = counts.get_mut(&self.ip) {
            *n = n.saturating_sub(1);
            if *n == 0 {
                counts.remove(&self.ip);
            }
        }
    }
}

/// Sends one text frame, giving up after `limit`. False means the socket is
/// unusable (error or timeout); the caller drops it whole, since a send that
/// was cancelled part way leaves the frame stream in an unknown state.
async fn send_text<W>(ws: &mut W, text: String, limit: Duration) -> bool
where
    W: futures_util::Sink<Message> + Unpin,
{
    matches!(tokio::time::timeout(limit, ws.send(Message::Text(text.into()))).await, Ok(Ok(())))
}

type Resp = Response<Full<Bytes>>;

/// What the router needs to know about the listener it serves.
#[derive(Debug, Clone)]
pub struct Listener {
    pub https: bool,
    /// Every `host[:port]` a request may name: the bound IP, the certificate's
    /// DNS name, the custom host name, and `localhost` when bound to loopback.
    pub hosts: HashSet<String>,
}

impl Listener {
    pub fn new(https: bool, addr: SocketAddr, hostnames: &[String]) -> Self {
        let port = addr.port();
        let mut hosts = HashSet::new();
        hosts.insert(format!("{}:{port}", addr.ip()));
        for h in hostnames {
            hosts.insert(format!("{}:{port}", h.to_ascii_lowercase()));
        }
        if addr.ip().is_loopback() {
            hosts.insert(format!("localhost:{port}"));
        }
        Self { https, hosts }
    }

    fn host_allowed(&self, host: &str) -> bool {
        self.hosts.contains(&host.to_ascii_lowercase())
    }

    /// `Origin` absent (a native client) or exactly one of our own origins.
    fn origin_allowed(&self, origin: Option<&str>) -> bool {
        let Some(origin) = origin else { return true };
        let scheme = if self.https { "https://" } else { "http://" };
        origin
            .strip_prefix(scheme)
            .is_some_and(|host| self.host_allowed(host))
    }
}

fn with_security_headers(mut resp: Resp) -> Resp {
    let h = resp.headers_mut();
    h.insert(
        "x-content-type-options",
        HeaderValue::from_static("nosniff"),
    );
    h.entry("referrer-policy")
        .or_insert(HeaderValue::from_static("no-referrer"));
    h.entry("x-frame-options")
        .or_insert(HeaderValue::from_static("DENY"));
    h.entry(header::CACHE_CONTROL)
        .or_insert(HeaderValue::from_static("no-store"));
    resp
}

fn json_resp(status: StatusCode, body: Value) -> Resp {
    Response::builder()
        .status(status)
        .header(header::CONTENT_TYPE, "application/json")
        .body(Full::new(Bytes::from(body.to_string())))
        .expect("static response parts are valid")
}

fn error(status: StatusCode, code: &str, message: &str) -> Resp {
    json_resp(
        status,
        json!({ "error": { "code": code, "message": message } }),
    )
}

pub fn bearer(headers: &HeaderMap) -> Option<&str> {
    let value = headers.get(header::AUTHORIZATION)?.to_str().ok()?;
    let (scheme, token) = value.split_once(' ')?;
    scheme
        .eq_ignore_ascii_case("bearer")
        .then_some(token.trim())
}

/// The token a WebSocket offered as a subprotocol, and whether it offered
/// ours.
pub fn ws_protocols(headers: &HeaderMap) -> (Option<String>, bool) {
    let mut token = None;
    let mut ours = false;
    for value in headers.get_all(header::SEC_WEBSOCKET_PROTOCOL) {
        let Ok(value) = value.to_str() else { continue };
        for p in value.split(',').map(str::trim) {
            if p == WS_PROTOCOL {
                ours = true;
            } else if let Some(t) = p.strip_prefix(WS_AUTH_PREFIX) {
                token = Some(t.to_string());
            }
        }
    }
    (token, ours)
}

fn too_large() -> Resp {
    error(
        StatusCode::PAYLOAD_TOO_LARGE,
        "too_large",
        "Request body too large",
    )
}

/// A request body of up to `limit` bytes, within [`BODY_DEADLINE`]. A client
/// that trickles a byte a second would otherwise hold its task for ever.
#[allow(clippy::result_large_err)]
async fn read_bytes(body: Incoming, limit: usize) -> Result<Bytes, Resp> {
    match tokio::time::timeout(BODY_DEADLINE, Limited::new(body, limit).collect()).await {
        Ok(Ok(collected)) => Ok(collected.to_bytes()),
        // Only the limit is "too large"; a connection that dropped or sent a
        // broken body mid-read is the client's malformed request.
        Ok(Err(e)) if e.downcast_ref::<http_body_util::LengthLimitError>().is_some() => {
            Err(too_large())
        }
        Ok(Err(_)) => Err(error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "The request body could not be read",
        )),
        Err(_) => Err(error(
            StatusCode::REQUEST_TIMEOUT,
            "request_timeout",
            "The request body took too long to arrive",
        )),
    }
}

/// How long a phone's socket may stay silent before it is dropped.
const SOCKET_IDLE_LIMIT: Duration = Duration::from_secs(70);

/// How long a request body may take to arrive in full.
const BODY_DEADLINE: Duration = Duration::from_secs(30);

#[allow(clippy::result_large_err)]
fn parse_json<T: for<'de> Deserialize<'de>>(bytes: &[u8]) -> Result<T, Resp> {
    serde_json::from_slice(bytes)
        .map_err(|_| error(StatusCode::BAD_REQUEST, "bad_request", "Malformed JSON"))
}

#[allow(clippy::result_large_err)]
async fn read_json<T: for<'de> Deserialize<'de>>(body: Incoming, limit: usize) -> Result<T, Resp> {
    parse_json(&read_bytes(body, limit).await?)
}

/// Whether a body prefix names `voice.transcribe` as its method. A cheap gate
/// so only that call keeps reading past [`MAX_RPC_BODY`]; [`body_fits`] still
/// checks the whole body once it is in.
fn names_voice_method(prefix: &[u8]) -> bool {
    let key = br#""method""#;
    let want = format!("\"{VOICE_METHOD}\"");
    let mut at = 0;
    while let Some(i) = prefix[at..].windows(key.len()).position(|w| w == key) {
        let rest = &prefix[at + i + key.len()..];
        let rest = rest.trim_ascii_start();
        if let Some(rest) = rest.strip_prefix(b":") {
            if rest.trim_ascii_start().starts_with(want.as_bytes()) {
                return true;
            }
        }
        at += i + key.len();
    }
    false
}

/// An RPC body: up to [`MAX_RPC_BODY`] for every method, and up to
/// [`MAX_VOICE_BODY`] only once the prefix read so far names
/// `voice.transcribe`, so other calls are refused before megabytes arrive.
#[allow(clippy::result_large_err)]
async fn read_rpc_bytes<B>(body: B) -> Result<Bytes, Resp>
where
    B: hyper::body::Body<Data = Bytes> + Unpin,
    B::Error: Into<Box<dyn std::error::Error + Send + Sync>>,
{
    let read = async move {
        let mut body = Limited::new(body, MAX_VOICE_BODY);
        let mut buf: Vec<u8> = Vec::new();
        while let Some(frame) = body.frame().await {
            let frame = match frame {
                Ok(f) => f,
                Err(e) if e.downcast_ref::<http_body_util::LengthLimitError>().is_some() => {
                    return Err(too_large());
                }
                Err(_) => {
                    return Err(error(
                        StatusCode::BAD_REQUEST,
                        "bad_request",
                        "The request body could not be read",
                    ))
                }
            };
            if let Ok(data) = frame.into_data() {
                let was_small = buf.len() <= MAX_RPC_BODY;
                buf.extend_from_slice(&data);
                if was_small && buf.len() > MAX_RPC_BODY && !names_voice_method(&buf) {
                    return Err(too_large());
                }
            }
        }
        Ok(Bytes::from(buf))
    };
    match tokio::time::timeout(BODY_DEADLINE, read).await {
        Ok(r) => r,
        Err(_) => Err(error(
            StatusCode::REQUEST_TIMEOUT,
            "request_timeout",
            "The request body took too long to arrive",
        )),
    }
}

/// Only `voice.transcribe` may use the larger cap; every other call keeps
/// the usual one.
fn body_fits(bytes: &[u8]) -> bool {
    if bytes.len() <= MAX_RPC_BODY {
        return true;
    }
    #[derive(Deserialize)]
    struct MethodOnly {
        method: String,
    }
    serde_json::from_slice::<MethodOnly>(bytes).is_ok_and(|m| m.method == VOICE_METHOD)
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PairBody {
    code: String,
    #[serde(default)]
    device_name: String,
}

#[derive(Deserialize)]
struct RpcBody {
    #[serde(default)]
    id: Value,
    method: String,
    #[serde(default)]
    params: Value,
}

/// Routes one request. Public for tests.
pub async fn handle(
    hub: Arc<RemoteHub>,
    listener: Arc<Listener>,
    peer: IpAddr,
    req: Request<Incoming>,
) -> Resp {
    with_security_headers(route(hub, listener, peer, req).await)
}

async fn route(
    hub: Arc<RemoteHub>,
    listener: Arc<Listener>,
    peer: IpAddr,
    req: Request<Incoming>,
) -> Resp {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .unwrap_or("");
    if !listener.host_allowed(host) {
        return error(StatusCode::MISDIRECTED_REQUEST, "bad_host", "Unknown host");
    }
    let origin = req
        .headers()
        .get(header::ORIGIN)
        .and_then(|v| v.to_str().ok());
    // The live preview runs sandboxed (an opaque origin), so its own requests
    // say `Origin: null`. Only preview requests may.
    let preview_req = preview_request(&req);
    let null_ok = preview_req.is_some() && origin == Some("null");
    if !null_ok && !listener.origin_allowed(origin) {
        return error(
            StatusCode::FORBIDDEN,
            "cross_origin",
            "Cross-origin requests are not allowed",
        );
    }
    if hub.is_blocked(peer) {
        return error(
            StatusCode::TOO_MANY_REQUESTS,
            "rate_limited",
            "Too many attempts; try again later",
        );
    }

    let path = req.uri().path().to_string();
    let method = req.method().clone();

    if let Some((ticket, upstream, outside)) = preview_req {
        if method != Method::GET && method != Method::HEAD {
            return error(StatusCode::METHOD_NOT_ALLOWED, "method", "Method not allowed");
        }
        // The cookie only has to be (re)set when the phone does not already
        // hold this ticket's; every asset response repeating it is noise.
        let has_cookie = req
            .headers()
            .get(header::COOKIE)
            .and_then(|v| v.to_str().ok())
            .and_then(preview::ticket_from_cookie)
            .is_some_and(|t| t == ticket);
        return proxy_preview(&hub, &ticket, &upstream, method == Method::HEAD, outside, listener.https, has_cookie).await;
    }

    if path == "/" || path == "/m" {
        return Response::builder()
            .status(StatusCode::FOUND)
            .header(header::LOCATION, "/m/")
            .body(Full::new(Bytes::new()))
            .expect("static response parts are valid");
    }
    if let Some(rel) = path.strip_prefix("/m/") {
        if method != Method::GET && method != Method::HEAD {
            return error(
                StatusCode::METHOD_NOT_ALLOWED,
                "method",
                "Method not allowed",
            );
        }
        let gzip = req
            .headers()
            .get(header::ACCEPT_ENCODING)
            .and_then(|v| v.to_str().ok())
            .is_some_and(static_files::accepts_gzip);
        return serve_static(&hub, rel, gzip).await;
    }
    let Some(api) = path.strip_prefix(API_PREFIX) else {
        return error(StatusCode::NOT_FOUND, "not_found", "Not found");
    };

    match (method, api) {
        (Method::POST, "/pair") => {
            let body: PairBody = match read_json(req.into_body(), MAX_PAIR_BODY).await {
                Ok(b) => b,
                Err(r) => return r,
            };
            match hub.claim_pairing(peer, &body.code, &body.device_name) {
                Ok(c) => json_resp(
                    StatusCode::OK,
                    json!({
                        "status": "pending",
                        "pollId": c.poll_id,
                        "confirmNumber": c.confirm_number,
                        // Only the link carries it; a typed code learns it here.
                        "computerName": computer_name(),
                    }),
                ),
                Err(ClaimError::RateLimited) => error(
                    StatusCode::TOO_MANY_REQUESTS,
                    "rate_limited",
                    "Too many attempts; try again later",
                ),
                Err(ClaimError::CodeLocked) => error(
                    StatusCode::UNAUTHORIZED,
                    "code_locked",
                    "Too many wrong codes were typed; show a new one on the computer",
                ),
                Err(ClaimError::InvalidCode) => error(
                    StatusCode::UNAUTHORIZED,
                    "invalid_code",
                    "This pairing code is wrong, expired or already used",
                ),
            }
        }
        (Method::GET, "/pair/status") => {
            let poll = req
                .headers()
                .get("x-flint-pairing")
                .and_then(|v| v.to_str().ok())
                .unwrap_or("");
            let r = hub.poll_pairing(peer, poll);
            json_resp(
                StatusCode::OK,
                serde_json::to_value(&r).unwrap_or(Value::Null),
            )
        }
        (_, "/pair") | (_, "/pair/status") => error(
            StatusCode::METHOD_NOT_ALLOWED,
            "method",
            "Method not allowed",
        ),
        (method, api) => {
            let is_ws = api == "/events" && method == Method::GET && is_upgrade(req.headers());
            if is_ws {
                return upgrade(hub, req);
            }
            let Some(device) = hub.authenticate(bearer(req.headers()), peer) else {
                return error(StatusCode::UNAUTHORIZED, "unauthorized", "Not paired");
            };
            match (method, api) {
                (Method::GET, "/me") => json_resp(
                    StatusCode::OK,
                    json!({ "id": device.id, "name": device.name, "pairedAt": device.paired_at }),
                ),
                (Method::DELETE, "/me") => {
                    hub.revoke(&device.id);
                    json_resp(StatusCode::OK, json!({ "ok": true }))
                }
                (Method::POST, "/rpc") => rpc(&hub, &device, req.into_body()).await,
                (Method::POST, "/upload") => upload_start(&hub, &device, req.into_body()).await,
                (method, a) if a.starts_with("/upload/") => {
                    let rest = &a["/upload/".len()..];
                    let offset = req
                        .uri()
                        .query()
                        .and_then(|q| q.split('&').find_map(|kv| kv.strip_prefix("offset=")))
                        .and_then(|v| v.parse::<u64>().ok());
                    match (method, rest.split_once('/')) {
                        (Method::PUT, None) => upload_chunk(&hub, &device, rest, offset, req.into_body()).await,
                        (Method::POST, Some((id, "finish"))) => upload_finish(&hub, &device, id).await,
                        (Method::DELETE, None) => {
                            let ok = hub.upload_remove(&device.id, rest);
                            json_resp(StatusCode::OK, json!({ "ok": ok }))
                        }
                        _ => error(StatusCode::NOT_FOUND, "not_found", "Not found"),
                    }
                }
                (_, "/events") => error(
                    StatusCode::UPGRADE_REQUIRED,
                    "upgrade",
                    "WebSocket required",
                ),
                _ => error(StatusCode::NOT_FOUND, "not_found", "Not found"),
            }
        }
    }
}

async fn rpc(hub: &Arc<RemoteHub>, device: &Device, body: Incoming) -> Resp {
    let bytes = match read_rpc_bytes(body).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    if !body_fits(&bytes) {
        return too_large();
    }
    let body: RpcBody = match parse_json(&bytes) {
        Ok(b) => b,
        Err(r) => return r,
    };
    let id = body.id;
    if let Some((outcome, targets)) = hub.push_rpc(device, &body.method, &body.params) {
        if !targets.is_empty() {
            let h = hub.clone();
            tokio::spawn(async move {
                h.deliver(targets).await;
            });
        }
        return match outcome {
            Ok(result) => json_resp(StatusCode::OK, json!({ "id": id, "result": result })),
            Err(e) => json_resp(StatusCode::OK, json!({ "id": id, "error": e })),
        };
    }
    match hub.rpc(device, &body.method, body.params).await {
        Ok(Ok(result)) => json_resp(StatusCode::OK, json!({ "id": id, "result": result })),
        Ok(Err(e)) => json_resp(StatusCode::OK, json!({ "id": id, "error": e })),
        Err(RpcReject::BadMethod) => {
            error(StatusCode::BAD_REQUEST, "bad_method", "Invalid method name")
        }
        Err(RpcReject::Forbidden(why)) => error(StatusCode::FORBIDDEN, "forbidden", why),
        Err(RpcReject::Unavailable) => error(
            StatusCode::SERVICE_UNAVAILABLE,
            "unavailable",
            "Flint's window is not available",
        ),
        Err(RpcReject::Timeout) => error(
            StatusCode::GATEWAY_TIMEOUT,
            "timeout",
            "Flint did not answer in time",
        ),
    }
}

// ---------------------------------------------------------------------------
// Uploads (see uploads.rs)
// ---------------------------------------------------------------------------

fn upload_error(e: UploadError) -> Resp {
    let status = match e {
        UploadError::TooLarge(_) | UploadError::Overflow => StatusCode::PAYLOAD_TOO_LARGE,
        UploadError::NotFound => StatusCode::NOT_FOUND,
        UploadError::BadOffset(_) | UploadError::Incomplete => StatusCode::CONFLICT,
        UploadError::Rejected(_) | UploadError::Empty => StatusCode::UNPROCESSABLE_ENTITY,
        UploadError::TooMany => StatusCode::TOO_MANY_REQUESTS,
        UploadError::Io(_) => StatusCode::INTERNAL_SERVER_ERROR,
    };
    let mut body = json!({ "error": { "code": e.code(), "message": e.message() } });
    if let UploadError::BadOffset(at) = e {
        body["received"] = json!(at);
    }
    json_resp(status, body)
}

#[derive(Deserialize)]
struct UploadStart {
    name: String,
    size: u64,
    #[serde(default)]
    mime: String,
}

async fn upload_start(hub: &RemoteHub, device: &Device, body: Incoming) -> Resp {
    let b: UploadStart = match read_json(body, MAX_PAIR_BODY).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    match hub.upload_start(&device.id, &b.name, b.size, &b.mime) {
        Ok(u) => {
            log::info!("remote: phone '{}' is uploading a file ({} bytes)", device.name, u.size);
            json_resp(
                StatusCode::OK,
                json!({ "uploadId": u.id, "name": u.name, "chunkSize": CHUNK_SIZE }),
            )
        }
        Err(e) => upload_error(e),
    }
}

/// Writes `bytes` at `offset`, first cutting the file back to it. A failed or
/// repeated write of the same chunk (disk full, a retry after a dropped
/// connection) then replaces what it wrote instead of adding to it, which an
/// append would have left as a longer, corrupt file.
fn write_chunk_private(path: &std::path::Path, offset: u64, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::{Seek, SeekFrom, Write};
    if let Some(dir) = path.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let mut opts = std::fs::OpenOptions::new();
    opts.create(true).write(true).truncate(false);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;
    file.set_len(offset)?;
    file.seek(SeekFrom::Start(offset))?;
    file.write_all(bytes)
}

/// The claim on an upload's next chunk, given back when the request ends any
/// way but a finished write (an error, or the client hanging up mid-request).
struct ChunkClaim<'a> {
    hub: &'a RemoteHub,
    id: &'a str,
    armed: bool,
}

impl Drop for ChunkClaim<'_> {
    fn drop(&mut self) {
        if self.armed {
            self.hub.upload_release(self.id);
        }
    }
}

async fn upload_chunk(hub: &RemoteHub, device: &Device, id: &str, offset: Option<u64>, body: Incoming) -> Resp {
    let bytes = match read_bytes(body, CHUNK_SIZE).await {
        Ok(b) => b,
        Err(r) => return r,
    };
    let Some(offset) = offset else {
        return error(StatusCode::BAD_REQUEST, "bad_request", "offset is required");
    };
    let up = match hub.upload_check(&device.id, id, offset, bytes.len()) {
        Ok(u) => u,
        Err(e) => return upload_error(e),
    };
    let mut claim = ChunkClaim { hub, id, armed: true };
    let path = up.path.clone();
    let len = bytes.len();
    let wrote = tokio::task::spawn_blocking(move || write_chunk_private(&path, offset, &bytes)).await;
    match wrote {
        Ok(Ok(())) => {
            claim.armed = false;
            json_resp(StatusCode::OK, json!({ "received": hub.upload_wrote(id, len) }))
        }
        Ok(Err(e)) => upload_error(UploadError::Io(e.to_string())),
        Err(e) => upload_error(UploadError::Io(e.to_string())),
    }
}

async fn upload_finish(hub: &RemoteHub, device: &Device, id: &str) -> Resp {
    let Some(up) = hub.upload_get(&device.id, id) else {
        return upload_error(UploadError::NotFound);
    };
    let path = up.path.clone();
    let head = tokio::task::spawn_blocking(move || {
        use std::io::Read;
        let mut buf = vec![0u8; 512];
        let n = std::fs::File::open(path).and_then(|mut f| f.read(&mut buf)).unwrap_or(0);
        buf.truncate(n);
        buf
    })
    .await
    .unwrap_or_default();
    match hub.upload_finish(&device.id, id, &head) {
        Ok(info) => json_resp(StatusCode::OK, serde_json::to_value(info).unwrap_or(Value::Null)),
        Err(e) => upload_error(e),
    }
}

// ---------------------------------------------------------------------------
// Live preview (see preview.rs)
// ---------------------------------------------------------------------------

/// `(ticket, upstream path and query, outside the ticketed path)` when
/// `req` is for the live preview: under `/remote/v1/preview/<ticket>/`, or
/// any other path outside the app and the API that a preview page asked for
/// (a dev server's absolute paths, `/src/main.tsx`), known by its `Referer`
/// (the ticketed page) or, failing that, the preview cookie.
fn preview_request<B>(req: &Request<B>) -> Option<(String, String, bool)> {
    let path = req.uri().path();
    let query = req.uri().query().map(|q| format!("?{q}")).unwrap_or_default();
    if let Some(api) = path.strip_prefix(API_PREFIX) {
        let (ticket, rest) = preview::split_preview_path(api)?;
        return Some((ticket.to_string(), format!("{rest}{query}"), false));
    }
    if path == "/" || path == "/m" || path.starts_with("/m/") {
        return None;
    }
    let from_referer = req
        .headers()
        .get(header::REFERER)
        .and_then(|v| v.to_str().ok())
        .and_then(|r| url::Url::parse(r).ok())
        .and_then(|u| {
            let api = u.path().strip_prefix(API_PREFIX)?.to_string();
            preview::split_preview_path(&api).map(|(t, _)| t.to_string())
        });
    let ticket = from_referer.or_else(|| {
        req.headers()
            .get(header::COOKIE)
            .and_then(|v| v.to_str().ok())
            .and_then(preview::ticket_from_cookie)
            .map(str::to_string)
    })?;
    Some((ticket, format!("{path}{query}"), true))
}

/// Headers every preview response carries: sandboxed (an opaque origin),
/// framed only by the phone app, readable by that opaque origin (module
/// scripts are CORS requests), and sending its full URL as `Referer` to this
/// listener so absolute paths find their ticket.
fn preview_headers(b: hyper::http::response::Builder) -> hyper::http::response::Builder {
    b.header("content-security-policy", preview::SANDBOX_CSP)
        .header("x-frame-options", "SAMEORIGIN")
        .header("referrer-policy", "same-origin")
        .header("access-control-allow-origin", "null")
        .header(header::CACHE_CONTROL, "no-store")
}

async fn proxy_preview(hub: &RemoteHub, ticket: &str, upstream: &str, head: bool, outside: bool, https: bool, has_cookie: bool) -> Resp {
    let Some(origin) = hub.preview_origin_for(ticket) else {
        return error(StatusCode::NOT_FOUND, "not_found", "This preview has ended");
    };
    // An absolute path a preview page asked for: send it under its ticket,
    // so what it loads in turn names the ticket too.
    if outside {
        return preview_headers(Response::builder().status(StatusCode::TEMPORARY_REDIRECT))
            .header(header::LOCATION, format!("{API_PREFIX}{}{ticket}{upstream}", preview::PREVIEW_PREFIX))
            .body(Full::new(Bytes::new()))
            .expect("static response parts are valid");
    }
    let set_cookie = !has_cookie;
    let Some(url) = preview::upstream_url(&origin, upstream) else {
        return error(StatusCode::FORBIDDEN, "forbidden", "Forbidden");
    };
    let req = if head { hub.http().head(&url) } else { hub.http().get(&url) };
    let resp = match req
        .timeout(Duration::from_secs(30))
        .header("accept-encoding", "identity")
        .send()
        .await
    {
        Ok(r) => r,
        Err(_) => return error(StatusCode::BAD_GATEWAY, "unreachable", "The preview's app is not answering on the computer"),
    };
    let status = StatusCode::from_u16(resp.status().as_u16()).unwrap_or(StatusCode::BAD_GATEWAY);
    let mut out = Response::builder().status(status);
    for name in preview::PASS_HEADERS {
        if let Some(v) = resp.headers().get(*name).and_then(|v| v.to_str().ok()) {
            out = out.header(*name, v);
        }
    }
    if status.is_redirection() {
        if let Some(loc) = resp
            .headers()
            .get("location")
            .and_then(|v| v.to_str().ok())
            .and_then(|l| preview::rewrite_location(&origin, l, ticket))
        {
            out = out.header(header::LOCATION, loc);
        }
    }
    out = preview_headers(out);
    if set_cookie {
        out = out.header(
            header::SET_COOKIE,
            format!(
                "{}={ticket}; Path=/; HttpOnly; SameSite={}; Max-Age={}",
                preview::COOKIE,
                if https { "None; Secure" } else { "Lax" },
                preview::TICKET_TTL.as_secs()
            ),
        );
    }
    if resp.content_length().is_some_and(|n| n as usize > preview::MAX_PREVIEW_BODY) {
        return error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "Too large to preview on a phone");
    }
    let body = if head {
        Bytes::new()
    } else {
        let mut buf = Vec::new();
        let mut stream = resp.bytes_stream();
        while let Some(chunk) = stream.next().await {
            match chunk {
                Ok(c) if buf.len() + c.len() <= preview::MAX_PREVIEW_BODY => buf.extend_from_slice(&c),
                Ok(_) => return error(StatusCode::PAYLOAD_TOO_LARGE, "too_large", "Too large to preview on a phone"),
                Err(_) => return error(StatusCode::BAD_GATEWAY, "unreachable", "The preview's app stopped answering"),
            }
        }
        Bytes::from(buf)
    };
    out.body(Full::new(body)).unwrap_or_else(|_| error(StatusCode::BAD_GATEWAY, "bad_gateway", "Bad response"))
}

async fn serve_static(hub: &RemoteHub, rel: &str, gzip: bool) -> Resp {
    let placeholder = || {
        Response::builder()
            .status(StatusCode::OK)
            .header(header::CONTENT_TYPE, "text/html; charset=utf-8")
            .header(
                "content-security-policy",
                "default-src 'none'; style-src 'unsafe-inline'",
            )
            .body(Full::new(Bytes::from_static(
                static_files::PLACEHOLDER_HTML.as_bytes(),
            )))
            .expect("static response parts are valid")
    };
    let Some(root) = hub.phone_app_root() else {
        return match static_files::sanitize(rel) {
            Ok(_) => placeholder(),
            Err(_) => error(StatusCode::FORBIDDEN, "forbidden", "Forbidden"),
        };
    };
    match static_files::resolve(root, rel) {
        Ok(path) => match tokio::fs::read(&path).await {
            Ok(bytes) => {
                let content_type = static_files::content_type(&path);
                let mut out = Response::builder()
                    .status(StatusCode::OK)
                    .header(header::CONTENT_TYPE, content_type)
                    .header(
                        header::CACHE_CONTROL,
                        static_files::cache_control(rel, &path),
                    );
                let mut body = Bytes::from(bytes);
                if static_files::worth_packing(content_type, body.len()) {
                    out = out.header(header::VARY, "accept-encoding");
                    if gzip {
                        let plain = body.clone();
                        let packed =
                            tokio::task::spawn_blocking(move || static_files::gzip(&plain)).await;
                        if let Ok(Ok(packed)) = packed {
                            out = out.header(header::CONTENT_ENCODING, "gzip");
                            body = Bytes::from(packed);
                        }
                    }
                }
                out.body(Full::new(body))
                    .expect("static response parts are valid")
            }
            Err(_) => error(StatusCode::NOT_FOUND, "not_found", "Not found"),
        },
        Err(static_files::StaticError::Forbidden) => {
            error(StatusCode::FORBIDDEN, "forbidden", "Forbidden")
        }
        Err(static_files::StaticError::NotFound) => {
            error(StatusCode::NOT_FOUND, "not_found", "Not found")
        }
    }
}

// ---------------------------------------------------------------------------
// WebSocket
// ---------------------------------------------------------------------------

fn is_upgrade(headers: &HeaderMap) -> bool {
    headers
        .get(header::UPGRADE)
        .and_then(|v| v.to_str().ok())
        .is_some_and(|v| v.eq_ignore_ascii_case("websocket"))
}

fn upgrade(hub: Arc<RemoteHub>, mut req: Request<Incoming>) -> Resp {
    let Some(key) = req.headers().get(header::SEC_WEBSOCKET_KEY).cloned() else {
        return error(
            StatusCode::BAD_REQUEST,
            "bad_request",
            "Missing WebSocket key",
        );
    };
    let (proto_token, offered_ours) = ws_protocols(req.headers());
    // Header auth is checked before upgrading, so a bad token never gets a
    // socket. Without one, the first message must authenticate.
    let pre_auth = match proto_token {
        Some(t) => {
            let peer = req
                .extensions()
                .get::<PeerIp>()
                .map(|p| p.0)
                .unwrap_or(IpAddr::from([0, 0, 0, 0]));
            match hub.authenticate(Some(&t), peer) {
                Some(d) => Some(d),
                None => return error(StatusCode::UNAUTHORIZED, "unauthorized", "Not paired"),
            }
        }
        None => None,
    };
    let peer = req.extensions().get::<PeerIp>().map(|p| p.0);
    let stop = req.extensions().get::<StopSignal>().map(|s| s.0.clone());
    // A socket that has not authenticated holds a slot until it does.
    let slot = if pre_auth.is_none() {
        match UnauthSlot::acquire(peer.unwrap_or(IpAddr::from([0, 0, 0, 0])), WS_MAX_UNAUTHENTICATED_PER_IP) {
            Some(slot) => Some(slot),
            None => {
                return error(
                    StatusCode::TOO_MANY_REQUESTS,
                    "too_many",
                    "Too many connections waiting to sign in",
                )
            }
        }
    } else {
        None
    };
    let upgrade = hyper::upgrade::on(&mut req);
    tokio::spawn(async move {
        match upgrade.await {
            Ok(upgraded) => {
                let config = WebSocketConfig::default()
                    .max_message_size(Some(WS_MAX_MESSAGE))
                    .max_frame_size(Some(WS_MAX_MESSAGE));
                let ws = WebSocketStream::from_raw_socket(
                    TokioIo::new(upgraded),
                    Role::Server,
                    Some(config),
                )
                .await;
                run_socket(hub, ws, pre_auth, peer, stop, slot).await;
            }
            Err(e) => log::debug!("remote: websocket upgrade failed: {e}"),
        }
    });
    let mut resp = Response::builder()
        .status(StatusCode::SWITCHING_PROTOCOLS)
        .header(header::CONNECTION, "Upgrade")
        .header(header::UPGRADE, "websocket")
        .header(
            header::SEC_WEBSOCKET_ACCEPT,
            derive_accept_key(key.as_bytes()),
        );
    if offered_ours {
        resp = resp.header(header::SEC_WEBSOCKET_PROTOCOL, WS_PROTOCOL);
    }
    resp.body(Full::new(Bytes::new()))
        .expect("static response parts are valid")
}

#[derive(Clone, Copy)]
struct PeerIp(IpAddr);

/// The listener's stop signal, so sockets end with it.
#[derive(Clone)]
struct StopSignal(watch::Receiver<bool>);

async fn stopped(stop: &mut Option<watch::Receiver<bool>>) {
    match stop {
        Some(rx) => {
            if rx.changed().await.is_err() {
                std::future::pending::<()>().await
            }
        }
        None => std::future::pending::<()>().await,
    }
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
enum ClientMessage {
    Auth { token: String },
    Subscribe { topics: Vec<String> },
    Unsubscribe { topics: Vec<String> },
    /// The page was hidden or shown (`document.visibilityState`).
    Visibility { hidden: bool },
    Ping,
}

const MAX_TOPICS_PER_SOCKET: usize = 256;
const MAX_TOPIC_LEN: usize = 128;

/// Adds subscribe topics, dropping over-long ones and anything past the per-socket cap.
fn add_topics(set: &mut HashSet<String>, wanted: Vec<String>) {
    for topic in wanted.into_iter().take(64) {
        if topic.len() > MAX_TOPIC_LEN {
            continue;
        }
        if set.len() >= MAX_TOPICS_PER_SOCKET && !set.contains(&topic) {
            break;
        }
        set.insert(topic);
    }
}

async fn run_socket<S>(
    hub: Arc<RemoteHub>,
    mut ws: WebSocketStream<S>,
    pre_auth: Option<Device>,
    peer: Option<IpAddr>,
    mut stop: Option<watch::Receiver<bool>>,
    slot: Option<UnauthSlot>,
) where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let peer = peer.unwrap_or(IpAddr::from([0, 0, 0, 0]));
    let device = match pre_auth {
        Some(d) => d,
        None => {
            let first = tokio::time::timeout(WS_AUTH_TIMEOUT, ws.next()).await;
            let token = match first {
                Ok(Some(Ok(Message::Text(t)))) => match serde_json::from_str::<ClientMessage>(&t) {
                    Ok(ClientMessage::Auth { token }) => Some(token),
                    _ => None,
                },
                _ => None,
            };
            match token.and_then(|t| hub.authenticate(Some(&t), peer)) {
                Some(d) => d,
                None => {
                    let _ = ws
                        .close(Some(CloseFrame {
                            code: CloseCode::Policy,
                            reason: "unauthorized".into(),
                        }))
                        .await;
                    return;
                }
            }
        }
    };

    drop(slot);
    hub.socket_opened(&device.id);
    hub.socket_visible(&device.id, true);
    let mut shown = true;
    let mut events = hub.subscribe_events();
    let mut revoked = hub.subscribe_revocations();
    let mut topics: HashSet<String> = HashSet::new();
    let ready = json!({ "type": "ready", "deviceId": device.id }).to_string();
    let mut alive = send_text(&mut ws, ready, WS_SEND_TIMEOUT).await;
    // The phone pings every 25 s. A socket that has said nothing for much longer
    // is half open (it left the network without closing): drop it, so its
    // "visible" flag stops suppressing push for a phone that is not there.
    let mut last_heard = tokio::time::Instant::now();
    let mut idle_check = tokio::time::interval(Duration::from_secs(15));

    while alive {
        tokio::select! {
            _ = idle_check.tick() => {
                if last_heard.elapsed() > SOCKET_IDLE_LIMIT {
                    let _ = ws.close(Some(CloseFrame { code: CloseCode::Away, reason: "idle".into() })).await;
                    alive = false;
                }
            },
            ev = events.recv() => match ev {
                Ok(ev) if event_matches(&ev, &topics) => {
                    let msg = json!({ "type": "event", "topic": ev.topic, "event": ev.event }).to_string();
                    alive = send_text(&mut ws, msg, WS_SEND_TIMEOUT).await;
                }
                Ok(_) => {}
                // A slow phone missed events: say so, so it can refetch.
                Err(tokio::sync::broadcast::error::RecvError::Lagged(n)) => {
                    let msg = json!({ "type": "lagged", "missed": n }).to_string();
                    alive = send_text(&mut ws, msg, WS_SEND_TIMEOUT).await;
                }
                Err(_) => alive = false,
            },
            _ = stopped(&mut stop) => {
                let _ = ws.close(Some(CloseFrame { code: CloseCode::Away, reason: "stopped".into() })).await;
                alive = false;
            },
            id = revoked.recv() => {
                if matches!(&id, Ok(id) if *id == device.id) {
                    let _ = ws.close(Some(CloseFrame { code: CloseCode::Policy, reason: "unpaired".into() })).await;
                    alive = false;
                }
            },
            msg = ws.next() => {
                if matches!(msg, Some(Ok(_))) {
                    last_heard = tokio::time::Instant::now();
                }
                match msg {
                Some(Ok(Message::Text(t))) => match serde_json::from_str::<ClientMessage>(&t) {
                    Ok(ClientMessage::Subscribe { topics: t }) => add_topics(&mut topics, t),
                    Ok(ClientMessage::Unsubscribe { topics: t }) => t.iter().for_each(|x| { topics.remove(x); }),
                    Ok(ClientMessage::Visibility { hidden }) => {
                        if hidden == shown {
                            shown = !hidden;
                            hub.socket_visible(&device.id, shown);
                        }
                    }
                    Ok(ClientMessage::Ping) => {
                        alive = send_text(&mut ws, json!({ "type": "pong" }).to_string(), WS_SEND_TIMEOUT).await;
                    }
                    _ => {}
                },
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => alive = false,
                Some(Ok(_)) => {}
                }
            },
        }
    }
    if shown {
        hub.socket_visible(&device.id, false);
    }
    hub.socket_closed(&device.id);
}

// ---------------------------------------------------------------------------
// Listener
// ---------------------------------------------------------------------------

pub struct RunningServer {
    pub addr: SocketAddr,
    shutdown: watch::Sender<bool>,
}

impl RunningServer {
    pub fn stop(self) {
        let _ = self.shutdown.send(true);
    }
}

async fn serve_conn<S>(
    stream: S,
    hub: Arc<RemoteHub>,
    listener: Arc<Listener>,
    peer: IpAddr,
    mut stop: watch::Receiver<bool>,
) where
    S: AsyncRead + AsyncWrite + Unpin + Send + 'static,
{
    let signal = StopSignal(stop.clone());
    let service = service_fn(move |mut req: Request<Incoming>| {
        let hub = hub.clone();
        let listener = listener.clone();
        req.extensions_mut().insert(PeerIp(peer));
        req.extensions_mut().insert(signal.clone());
        async move { Ok::<_, Infallible>(handle(hub, listener, peer, req).await) }
    });
    let conn = http1::Builder::new()
        // The header timeout needs a timer; without one hyper panics on the
        // first connection. It keeps a stalled client from holding a socket.
        .timer(hyper_util::rt::TokioTimer::new())
        .header_read_timeout(Duration::from_secs(15))
        .serve_connection(TokioIo::new(stream), service)
        .with_upgrades();
    tokio::pin!(conn);
    tokio::select! {
        _ = conn.as_mut() => {}
        _ = stop.changed() => conn.as_mut().graceful_shutdown(),
    }
}

/// Binds `addr` and serves until stopped. Binding happens here, so a port in
/// use is reported to the caller rather than lost in a task.
pub async fn start(
    hub: Arc<RemoteHub>,
    addr: SocketAddr,
    tls: Option<Arc<rustls::ServerConfig>>,
    hostnames: Vec<String>,
) -> std::io::Result<RunningServer> {
    let tcp = TcpListener::bind(addr).await?;
    let bound = tcp.local_addr()?;
    let listener = Arc::new(Listener::new(tls.is_some(), bound, &hostnames));
    let https = tls.is_some();
    let acceptor = tls.map(TlsAcceptor::from);
    let (tx, rx) = watch::channel(false);
    let mut stop = rx.clone();
    let limiter = ConnLimiter::new(MAX_CONNECTIONS, MAX_CONNECTIONS_PER_IP);
    // Write-behind for `last_seen`: every minute, and once more on stop.
    let flush_hub = hub.clone();
    let mut flush_stop = rx.clone();
    tokio::spawn(async move {
        let mut tick = tokio::time::interval(Duration::from_secs(60));
        loop {
            let stopping = tokio::select! {
                _ = tick.tick() => false,
                _ = flush_stop.changed() => true,
            };
            let h = flush_hub.clone();
            let _ = tokio::task::spawn_blocking(move || h.flush_devices()).await;
            if stopping {
                break;
            }
        }
    });
    tokio::spawn(async move {
        loop {
            let accepted = tokio::select! {
                a = tcp.accept() => a,
                _ = stop.changed() => break,
            };
            let Ok((stream, peer)) = accepted else {
                // A persistent failure (out of file descriptors) must not spin.
                tokio::time::sleep(Duration::from_millis(50)).await;
                continue;
            };
            let peer_ip = peer.ip();
            if hub.is_blocked(peer_ip) {
                continue; // dropped: this IP failed authentication too often
            }
            let Some(permit) = limiter.try_acquire(peer_ip) else {
                log::debug!("remote: connection from {peer_ip} refused: over the connection cap");
                continue; // dropped: the stream closes
            };
            let hub = hub.clone();
            let listener = listener.clone();
            let acceptor = acceptor.clone();
            let conn_stop = rx.clone();
            tokio::spawn(async move {
                let _permit = permit;
                match acceptor {
                    Some(acceptor) => {
                        match tokio::time::timeout(Duration::from_secs(10), acceptor.accept(stream))
                            .await
                        {
                            Ok(Ok(tls)) => serve_conn(tls, hub, listener, peer_ip, conn_stop).await,
                            _ => log::debug!("remote: TLS handshake from {peer_ip} failed"),
                        }
                    }
                    None => serve_conn(stream, hub, listener, peer_ip, conn_stop).await,
                }
            });
        }
        log::info!("remote: listener on {bound} stopped");
    });
    log::info!(
        "remote: listening on {bound} ({})",
        if https { "https" } else { "http" }
    );
    Ok(RunningServer {
        addr: bound,
        shutdown: tx,
    })
}

#[cfg(test)]
mod body_cap_tests {
    use super::*;

    #[test]
    fn only_voice_transcribe_may_exceed_the_usual_cap() {
        let pad = "a".repeat(MAX_RPC_BODY);
        let voice = format!(r#"{{"id":"1","method":"voice.transcribe","params":{{"audio":"{pad}"}}}}"#);
        let other = format!(r#"{{"id":"1","method":"chat.send","params":{{"text":"{pad}"}}}}"#);
        assert!(body_fits(voice.as_bytes()));
        assert!(!body_fits(other.as_bytes()));
        assert!(body_fits(br#"{"id":"1","method":"chat.send","params":{}}"#));
    }

    #[tokio::test]
    async fn non_voice_rpc_is_refused_once_past_the_usual_cap() {
        let pad = "a".repeat(MAX_RPC_BODY);
        let voice = format!(r#"{{"id":"1", "method" : "voice.transcribe","params":{{"audio":"{pad}"}}}}"#);
        let other = format!(r#"{{"id":"1","method":"chat.send","params":{{"text":"{pad}"}}}}"#);
        let small = r#"{"id":"1","method":"chat.send","params":{}}"#;
        assert!(read_rpc_bytes(Full::new(Bytes::from(voice))).await.is_ok());
        let refused = read_rpc_bytes(Full::new(Bytes::from(other))).await.unwrap_err();
        assert_eq!(refused.status(), StatusCode::PAYLOAD_TOO_LARGE);
        assert!(read_rpc_bytes(Full::new(Bytes::from(small))).await.is_ok());
        let huge = format!(r#"{{"method":"voice.transcribe","params":{{"audio":"{}"}}}}"#, "a".repeat(MAX_VOICE_BODY));
        assert!(read_rpc_bytes(Full::new(Bytes::from(huge))).await.is_err());
    }
}

#[cfg(test)]
mod unauth_slot_tests {
    use super::*;

    #[test]
    fn an_address_gets_a_fixed_number_of_unauthenticated_sockets() {
        let ip: IpAddr = "203.0.113.77".parse().unwrap();
        let held: Vec<_> = (0..3).map(|_| UnauthSlot::acquire(ip, 3).unwrap()).collect();
        assert!(UnauthSlot::acquire(ip, 3).is_none());
        // Another address is unaffected, and a released slot is reusable.
        assert!(UnauthSlot::acquire("203.0.113.78".parse().unwrap(), 3).is_some());
        drop(held);
        assert!(UnauthSlot::acquire(ip, 3).is_some());
    }
}

#[cfg(test)]
mod conn_cap_tests {
    use super::*;

    #[test]
    fn remote_accept_cap_rejects_over_limit() {
        let limiter = ConnLimiter::new(4, 2);
        let a: IpAddr = "203.0.113.1".parse().unwrap();
        let b: IpAddr = "203.0.113.2".parse().unwrap();
        let c: IpAddr = "203.0.113.3".parse().unwrap();
        let a1 = limiter.try_acquire(a).unwrap();
        let _a2 = limiter.try_acquire(a).unwrap();
        // Per-address cap.
        assert!(limiter.try_acquire(a).is_none());
        let _b1 = limiter.try_acquire(b).unwrap();
        let _b2 = limiter.try_acquire(b).unwrap();
        // Global cap: four held, a fresh address is refused.
        assert!(limiter.try_acquire(c).is_none());
        // A released permit frees both budgets.
        drop(a1);
        assert!(limiter.try_acquire(c).is_some());
        assert!(limiter.try_acquire(a).is_some());
    }

    #[test]
    fn devices_behind_a_proxy_on_this_computer_do_not_share_one_devices_limit() {
        let limiter = ConnLimiter::new(8, 2);
        for proxy in ["127.0.0.1", "::1", "::ffff:127.0.0.1"] {
            let ip: IpAddr = proxy.parse().unwrap();
            let open: Vec<_> = (0..8).map_while(|_| limiter.try_acquire(ip)).collect();
            assert_eq!(open.len(), 8, "{proxy}");
            assert!(limiter.try_acquire(ip).is_none(), "the limit for all holds");
        }
    }

    #[tokio::test]
    async fn remote_ws_send_timeout_closes() {
        let (server_io, _client_io) = tokio::io::duplex(1024);
        let mut ws = WebSocketStream::from_raw_socket(server_io, Role::Server, None).await;
        // The peer never reads: a frame larger than the pipe cannot drain.
        let big = "x".repeat(64 * 1024);
        let started = tokio::time::Instant::now();
        let ok = send_text(&mut ws, big, Duration::from_millis(100)).await;
        assert!(!ok);
        assert!(started.elapsed() < Duration::from_secs(5));
        // A healthy socket still sends.
        let (a, mut b) = tokio::io::duplex(64 * 1024);
        let mut ws2 = WebSocketStream::from_raw_socket(a, Role::Server, None).await;
        assert!(send_text(&mut ws2, "hi".into(), Duration::from_secs(5)).await);
        drop(ws2);
        let mut buf = Vec::new();
        tokio::io::AsyncReadExt::read_to_end(&mut b, &mut buf).await.unwrap();
        assert!(!buf.is_empty());
    }
}

#[cfg(test)]
mod topic_cap_tests {
    use super::*;

    #[test]
    fn topics_are_capped_per_socket_and_by_length() {
        let mut set = HashSet::new();
        for batch in 0..5 {
            add_topics(&mut set, (0..64).map(|i| format!("t{batch}-{i}")).collect());
        }
        assert_eq!(set.len(), MAX_TOPICS_PER_SOCKET);
        add_topics(&mut set, vec!["one-more".into()]);
        assert!(!set.contains("one-more"));
        let mut fresh = HashSet::new();
        add_topics(&mut fresh, vec!["x".repeat(MAX_TOPIC_LEN + 1), "ok".into()]);
        assert_eq!(fresh.len(), 1);
        assert!(fresh.contains("ok"));
    }
}
