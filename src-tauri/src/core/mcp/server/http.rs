//! The Streamable HTTP transport for [`JanToolServer`], bound to loopback
//! behind a bearer token.
//!
//! This is the same transport `core::mcp::helpers` connects *out* to, so a peer
//! that can talk to a remote MCP server can talk to this one. rmcp 3.x dropped
//! the HTTP+SSE client transport, so there is deliberately no SSE server here
//! either.
//!
//! Loopback plus a token, not one or the other: loopback keeps the listener off
//! the network, and the token keeps any other local process -- including a web
//! page's fetch from the user's browser -- from driving the agent's tools.

use std::convert::Infallible;
use std::net::SocketAddr;
use std::sync::Arc;
use std::time::Duration;

use http_body_util::{BodyExt, Full};
use hyper::body::Bytes;
use hyper::server::conn::http1;
use hyper::service::service_fn;
use hyper::{Request, Response, StatusCode};
use hyper_util::rt::TokioIo;
use rmcp::transport::streamable_http_server::session::local::LocalSessionManager;
use rmcp::transport::{StreamableHttpServerConfig, StreamableHttpService};
use tokio::sync::Semaphore;

use super::{JanToolServer, ServeOptions};

/// Most connections served at once. Past it a new connection is closed at once:
/// auth is checked after the headers, so idle sockets would otherwise pile up.
const MAX_CONNECTIONS: usize = 64;
/// How long a client gets to send a full request head before the socket closes.
const HEADER_READ_TIMEOUT: Duration = Duration::from_secs(15);

/// A bound Streamable HTTP server: where it listens, and the token a caller
/// must present.
#[derive(Debug, Clone)]
pub struct BoundServer {
    pub addr: SocketAddr,
    pub token: String,
}

impl BoundServer {
    /// The URL an MCP client should be pointed at.
    pub fn url(&self) -> String {
        format!("http://{}/mcp", self.addr)
    }
}

/// A fresh random bearer token, hex-encoded 256 bits.
pub fn generate_token() -> String {
    use rand::Rng;
    let bytes: [u8; 32] = rand::thread_rng().gen();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

/// Whether the request presents `token` as an RFC 6750 bearer credential.
///
/// Compared in constant time over the whole candidate: a short-circuiting
/// compare on a token a local attacker can retry at will is a timing oracle.
pub fn authorized(headers: &hyper::HeaderMap, token: &str) -> bool {
    let Some(value) = headers.get(hyper::header::AUTHORIZATION) else {
        return false;
    };
    let Ok(value) = value.to_str() else {
        return false;
    };
    // RFC 7235: the auth-scheme is case-insensitive. Only the scheme -- the
    // credential keeps its constant-time byte compare below.
    let (scheme, presented) = match value.split_once(' ') {
        Some(parts) => parts,
        None => return false,
    };
    if !scheme.eq_ignore_ascii_case("bearer") {
        return false;
    }
    constant_time_eq(presented.as_bytes(), token.as_bytes())
}

/// Whether the request is addressed to this listener and, if it comes from a
/// web page, from this listener's own origin.
///
/// `Host` must name the bound loopback address (`127.0.0.1:<port>` or
/// `localhost:<port>`), which stops DNS-rebinding pages. An `Origin` header is
/// sent by browsers, never required of native MCP clients: absent is fine,
/// anything other than our own `http://` origin is refused. The bearer token is
/// still required on top of this.
pub fn host_and_origin_allowed(headers: &hyper::HeaderMap, addr: SocketAddr) -> bool {
    let port = addr.port();
    let own = |host: &str| {
        let host = host.to_ascii_lowercase();
        host == format!("{}:{port}", addr.ip()) || host == format!("localhost:{port}")
    };
    let host_ok = headers
        .get(hyper::header::HOST)
        .and_then(|h| h.to_str().ok())
        .is_some_and(own);
    if !host_ok {
        return false;
    }
    match headers.get(hyper::header::ORIGIN) {
        None => true,
        Some(origin) => origin
            .to_str()
            .ok()
            .and_then(|o| o.strip_prefix("http://"))
            .is_some_and(own),
    }
}

fn forbidden() -> Response<http_body_util::combinators::BoxBody<Bytes, Infallible>> {
    let mut response = Response::new(
        Full::new(Bytes::from_static(b"forbidden origin or host"))
            .map_err(|e: Infallible| match e {})
            .boxed(),
    );
    *response.status_mut() = StatusCode::FORBIDDEN;
    response
}

fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

fn unauthorized() -> Response<http_body_util::combinators::BoxBody<Bytes, Infallible>> {
    let mut response = Response::new(
        Full::new(Bytes::from_static(b"unauthorized"))
            .map_err(|e: Infallible| match e {})
            .boxed(),
    );
    *response.status_mut() = StatusCode::UNAUTHORIZED;
    response.headers_mut().insert(
        hyper::header::WWW_AUTHENTICATE,
        hyper::header::HeaderValue::from_static("Bearer"),
    );
    response
}

/// Bind a loopback Streamable HTTP server and serve the built-in toolset on it
/// until the process ends.
///
/// `port` 0 picks a free one; the chosen address comes back in [`BoundServer`].
/// The returned future must be polled (spawn it, or await it) for the server to
/// accept anything -- binding is done eagerly so the caller can print the URL
/// and the token before a single connection arrives.
pub async fn bind(
    opts: ServeOptions,
    port: u16,
    token: Option<String>,
) -> Result<(BoundServer, impl std::future::Future<Output = ()>), String> {
    bind_with_limits(JanToolServer::new(opts), port, token, MAX_CONNECTIONS, HEADER_READ_TIMEOUT).await
}

/// [`bind`] for any MCP server handler, behind the same loopback, origin and
/// bearer-token checks.
pub async fn bind_handler<S>(
    server: S,
    port: u16,
    token: Option<String>,
) -> Result<(BoundServer, impl std::future::Future<Output = ()>), String>
where
    S: rmcp::ServerHandler + Clone + Send + Sync + 'static,
{
    bind_with_limits(server, port, token, MAX_CONNECTIONS, HEADER_READ_TIMEOUT).await
}

async fn bind_with_limits<S>(
    server: S,
    port: u16,
    token: Option<String>,
    max_connections: usize,
    header_timeout: Duration,
) -> Result<(BoundServer, impl std::future::Future<Output = ()>), String>
where
    S: rmcp::ServerHandler + Clone + Send + Sync + 'static,
{
    let addr = SocketAddr::from(([127, 0, 0, 1], port));
    let listener = tokio::net::TcpListener::bind(addr)
        .await
        .map_err(|e| format!("failed to bind {addr}: {e}"))?;
    let addr = listener
        .local_addr()
        .map_err(|e| format!("failed to read the bound address: {e}"))?;
    let token = token.unwrap_or_else(generate_token);
    let bound = BoundServer {
        addr,
        token: token.clone(),
    };

    // One handler per session; the factory is a clone rather than a rebuild.
    let service = Arc::new(StreamableHttpService::new(
        move || Ok(server.clone()),
        Arc::new(LocalSessionManager::default()),
        StreamableHttpServerConfig::default(),
    ));
    let token = Arc::new(token);
    let connections = Arc::new(Semaphore::new(max_connections));

    let serve = async move {
        let mut backoff = Duration::from_millis(100);
        loop {
            let (stream, _) = match listener.accept().await {
                Ok(c) => {
                    backoff = Duration::from_millis(100);
                    c
                }
                Err(e) => {
                    // EMFILE and friends repeat at once; back off to 5 s and
                    // log only while the delay is still short, then once a cycle.
                    if backoff <= Duration::from_millis(400) || backoff >= Duration::from_secs(5) {
                        log::error!("MCP server accept error: {e}");
                    }
                    tokio::time::sleep(backoff).await;
                    backoff = (backoff * 2).min(Duration::from_secs(5));
                    continue;
                }
            };
            let Ok(permit) = connections.clone().try_acquire_owned() else {
                continue; // dropped: the server is at its connection limit
            };
            let io = TokioIo::new(stream);
            let service = service.clone();
            let token = token.clone();
            tokio::spawn(async move {
                let _permit = permit;
                let handler = service_fn(move |req: Request<hyper::body::Incoming>| {
                    let service = service.clone();
                    let token = token.clone();
                    async move {
                        if !host_and_origin_allowed(req.headers(), addr) {
                            return Ok::<_, Infallible>(forbidden());
                        }
                        if !authorized(req.headers(), &token) {
                            return Ok::<_, Infallible>(unauthorized());
                        }
                        Ok(service.handle(req).await)
                    }
                });
                if let Err(e) = http1::Builder::new()
                    .timer(hyper_util::rt::TokioTimer::new())
                    .header_read_timeout(header_timeout)
                    .serve_connection(io, handler)
                    .await
                {
                    log::debug!("MCP server connection error: {e}");
                }
            });
        }
    };
    Ok((bound, serve))
}

#[cfg(test)]
mod tests {
    use super::*;
    use tokio::io::AsyncReadExt;
    use tokio::net::TcpStream;

    async fn start(
        max: usize,
        header_timeout: Duration,
    ) -> (BoundServer, tempfile::TempDir) {
        let dir = tempfile::tempdir().unwrap();
        let opts = ServeOptions::new(dir.path().to_path_buf());
        let (bound, serve) = bind_with_limits(JanToolServer::new(opts), 0, None, max, header_timeout)
            .await
            .unwrap();
        tokio::spawn(serve);
        (bound, dir)
    }

    #[test]
    fn host_and_origin_must_be_this_listener() {
        let addr = SocketAddr::from(([127, 0, 0, 1], 4567));
        let h = |pairs: &[(&'static str, &str)]| {
            let mut m = hyper::HeaderMap::new();
            for (k, v) in pairs {
                m.insert(*k, v.parse().unwrap());
            }
            m
        };
        assert!(host_and_origin_allowed(&h(&[("host", "127.0.0.1:4567")]), addr));
        assert!(host_and_origin_allowed(&h(&[("host", "LOCALHOST:4567")]), addr));
        assert!(host_and_origin_allowed(
            &h(&[("host", "127.0.0.1:4567"), ("origin", "http://127.0.0.1:4567")]),
            addr
        ));
        // No Host, a rebinding name, or another port.
        assert!(!host_and_origin_allowed(&h(&[]), addr));
        assert!(!host_and_origin_allowed(&h(&[("host", "evil.example:4567")]), addr));
        assert!(!host_and_origin_allowed(&h(&[("host", "127.0.0.1:80")]), addr));
        // A web page anywhere else, or an opaque origin.
        for origin in ["https://evil.example", "null", "http://127.0.0.1:9999"] {
            assert!(
                !host_and_origin_allowed(&h(&[("host", "127.0.0.1:4567"), ("origin", origin)]), addr),
                "{origin}"
            );
        }
    }

    #[tokio::test]
    async fn mcp_http_caps_connections() {
        let (bound, _dir) = start(1, Duration::from_secs(30)).await;
        // First connection is served and held idle.
        let _held = TcpStream::connect(bound.addr).await.unwrap();
        tokio::time::sleep(Duration::from_millis(100)).await;
        // The second is accepted by the kernel, then closed by the server.
        let mut over = TcpStream::connect(bound.addr).await.unwrap();
        let mut buf = Vec::new();
        let read = tokio::time::timeout(Duration::from_secs(5), over.read_to_end(&mut buf))
            .await
            .expect("over-limit connection was not closed");
        assert!(read.is_ok() || buf.is_empty());
        assert!(buf.is_empty());
    }

    #[tokio::test]
    async fn mcp_http_header_timeout_closes() {
        let (bound, _dir) = start(8, Duration::from_millis(200)).await;
        let mut idle = TcpStream::connect(bound.addr).await.unwrap();
        let mut buf = Vec::new();
        // Never sends a request head: the server must hang up on its own.
        tokio::time::timeout(Duration::from_secs(5), idle.read_to_end(&mut buf))
            .await
            .expect("idle connection was not closed by the header timeout")
            .ok();
    }
}
