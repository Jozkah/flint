use rmcp::{
    model::{
        ClientCapabilities, ClientConfig, ElicitationCapability, FormElicitationCapability,
        Implementation, ProtocolVersion, UrlElicitationCapability,
    },
    transport::{
        streamable_http_client::StreamableHttpClient,
        streamable_http_client::StreamableHttpClientTransportConfig,
        StreamableHttpClientTransport,
    },
    ServiceExt,
};
use serde_json::Value;
use std::{collections::HashMap, env, process::Stdio, sync::Arc, time::Duration};
use tauri::{AppHandle, Emitter, Manager, Runtime, State};
use tokio::{
    io::AsyncReadExt,
    process::Command,
    sync::{Mutex, Notify},
    time::{sleep, timeout},
};

use crate::core::{
    app::commands::get_jan_data_folder_path,
    mcp::models::{extract_active_status, extract_command_args, McpServerConfig, McpSettings},
    mcp::oauth,
    mcp::progress::JanClientHandler,
    state::{AppState, RunningMcpService, SharedMcpServers},
};
use jan_utils::{can_override_npx, can_override_uvx};

#[derive(Debug, Clone, Copy)]
pub enum ShutdownContext {
    AppExit,       // User closing app - be fast
    ManualRestart, // User restarting servers - be thorough
    FactoryReset,  // Deleting data - be very thorough
}

impl ShutdownContext {
    pub fn per_server_timeout(&self) -> Duration {
        match self {
            Self::AppExit => Duration::from_millis(500),
            Self::ManualRestart => Duration::from_secs(2),
            Self::FactoryReset => Duration::from_secs(5),
        }
    }

    pub fn overall_timeout(&self) -> Duration {
        match self {
            Self::AppExit => Duration::from_millis(1500),
            Self::ManualRestart => Duration::from_secs(5),
            Self::FactoryReset => Duration::from_secs(10),
        }
    }
}

/// Runs MCP commands by reading configuration from a JSON file and initializing servers
///
/// # Arguments
/// * `app_path` - Path to the application directory containing mcp_config.json
/// * `servers_state` - Shared state containing running MCP services
///
/// # Returns
/// * `Ok(())` if servers were initialized successfully
/// * `Err(String)` if there was an error reading config or starting servers
pub async fn run_mcp_commands<R: Runtime>(
    app: &AppHandle<R>,
    servers_state: SharedMcpServers,
) -> Result<(), String> {
    let app_path = get_jan_data_folder_path(app.clone());
    let app_path_str = app_path.to_string_lossy().into_owned();
    log::trace!(
        "Load MCP configs from {}",
        app_path_str.clone() + "/mcp_config.json"
    );
    let config_content = std::fs::read_to_string(app_path_str + "/mcp_config.json")
        .map_err(|e| format!("Failed to read config file: {e}"))?;

    let mcp_servers: serde_json::Value = serde_json::from_str(&config_content)
        .map_err(|e| format!("Failed to parse config: {e}"))?;

    // Update runtime MCP settings from config
    {
        let settings = mcp_servers
            .get("mcpSettings")
            .and_then(|value| serde_json::from_value::<McpSettings>(value.clone()).ok())
            .unwrap_or_default();

        let app_state = app.state::<AppState>();
        let mut guard = app_state.mcp_settings.lock().await;
        *guard = settings;
    }

    let server_map = mcp_servers
        .get("mcpServers")
        .and_then(Value::as_object)
        .ok_or("No mcpServers found in config")?;

    log::trace!("MCP Servers: {server_map:#?}");

    // Lazy start: every enabled server is registered (so it counts as enabled
    // and its cached tools show), but only servers marked "Start with Flint"
    // are started now. The rest start the first time something needs them.
    let mut startup_handles = Vec::new();
    let app_state = app.state::<AppState>();
    for (name, config) in server_map {
        if extract_active_status(config) == Some(false) {
            log::trace!("Server {name} is not active, skipping.");
            continue;
        }
        store_active_server_config(&app_state.mcp_active_servers, name, config).await;
    }
    load_persisted_tool_cache(app).await;

    for (name, config) in server_map {
        // A template starts per session, once a session gives it values.
        if extract_active_status(config) == Some(false)
            || !super::lazy::starts_with_flint(config)
            || super::session_vars::is_templated(config)
        {
            continue;
        }

        let app_clone = app.clone();
        let name_clone = name.clone();

        let handle = tauri::async_runtime::spawn(async move {
            let result = ensure_mcp_server_started(&app_clone, &name_clone).await;
            if let Err(e) = &result {
                log::error!("Initial startup failed for MCP server {name_clone}: {e}");
            }
            (name_clone, result)
        });

        startup_handles.push(handle);
    }
    let _ = &servers_state;

    // Wait for all initial startup attempts to complete
    let mut successful_count = 0;
    let mut failed_count = 0;

    for handle in startup_handles {
        match handle.await {
            Ok((name, result)) => match result {
                Ok(_) => {
                    log::info!("MCP server {name} initialized successfully");
                    successful_count += 1;
                }
                Err(e) => {
                    log::error!("MCP server {name} failed to initialize: {e}");
                    failed_count += 1;
                }
            },
            Err(e) => {
                log::error!("Failed to join startup task: {e}");
                failed_count += 1;
            }
        }
    }

    log::info!(
        "MCP server initialization complete: {successful_count} successful, {failed_count} failed"
    );

    Ok(())
}

/// What a liveness probe found (AH-139).
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Liveness {
    /// The server answered the protocol `ping`. Any answer counts, a JSON-RPC
    /// error included: an error is a live server replying.
    Alive,
    /// The server ignored `ping` but answered `tools/list`: alive, and not
    /// following the protocol's liveness request. Kept distinct so the log
    /// says so instead of hiding it.
    AliveWithoutPing,
    /// No answer to either request in time.
    Unresponsive(String),
    /// The connection is gone: closed, or the request could not be sent.
    Gone(String),
}

impl Liveness {
    pub(crate) fn is_alive(&self) -> bool {
        matches!(self, Liveness::Alive | Liveness::AliveWithoutPing)
    }
}

/// Probe a server with the MCP protocol `ping` (AH-139), not a tool call: a
/// tool that happens to be named `ping` is the server's business, and a
/// `tools/list` makes some servers echo their whole catalogue to stderr every
/// probe. A server that does not answer `ping` within `ping_wait` gets one
/// `tools/list` before it is called unresponsive, so a server that skips the
/// liveness request is not restarted every probe for it.
pub(crate) async fn probe_liveness(
    peer: &rmcp::Peer<rmcp::RoleClient>,
    ping_wait: Duration,
    list_wait: Duration,
) -> Liveness {
    use rmcp::model::{ClientRequest, PingRequest};
    match timeout(
        ping_wait,
        peer.send_request(ClientRequest::PingRequest(PingRequest::default())),
    )
    .await
    {
        Ok(Ok(_)) => return Liveness::Alive,
        Ok(Err(rmcp::ServiceError::McpError(e))) => {
            log::debug!("MCP ping answered with an error, so the server is up: {e}");
            return Liveness::Alive;
        }
        Ok(Err(e)) => return Liveness::Gone(e.to_string()),
        Err(_) => {}
    }
    match timeout(list_wait, peer.list_all_tools()).await {
        Ok(Ok(_)) => Liveness::AliveWithoutPing,
        Ok(Err(rmcp::ServiceError::McpError(_))) => Liveness::AliveWithoutPing,
        Ok(Err(e)) => Liveness::Gone(e.to_string()),
        Err(_) => Liveness::Unresponsive(format!(
            "no answer to ping in {}s or tools/list in {}s",
            ping_wait.as_secs(),
            list_wait.as_secs()
        )),
    }
}

/// Monitor MCP server health and auto-reconnect on failure with exponential backoff
pub async fn monitor_mcp_server_handle<R: Runtime>(
    app: AppHandle<R>,
    servers_state: SharedMcpServers,
    name: String,
    config: Value,
    shutdown_flag: Arc<Mutex<bool>>,
    reconnect_notify: Arc<Notify>,
) {
    log::info!("Monitoring MCP server {name} health");
    let mut consecutive_failures: u32 = 0;

    loop {
        // Every 30s: the probe is the protocol ping (a tools/list only for a
        // server that ignores ping), so it is cheap, but a probe is still a
        // request the server has to answer.
        tokio::select! {
            _ = sleep(Duration::from_secs(30)) => {}
            _ = reconnect_notify.notified() => {
                log::info!("MCP server {name} monitor received reconnect signal");
            }
        }

        {
            let shutdown = shutdown_flag.lock().await;
            if *shutdown {
                log::info!("MCP server {name} monitor shutting down (shutdown flag)");
                return;
            }
        }

        // Clone the peer in a short scope so the servers lock is not held
        // across the probe (a stalled server must not block every other MCP
        // command for the probe timeout).
        let peer = {
            let servers = servers_state.lock().await;
            servers.get(&name).map(|service| service.peer().clone())
        };

        let health_check_result = {
            if let Some(peer) = peer {
                let live =
                    probe_liveness(&peer, Duration::from_secs(5), Duration::from_secs(2)).await;
                match &live {
                    Liveness::Alive => {}
                    Liveness::AliveWithoutPing => {
                        log::info!("MCP server {name} does not answer ping; it answered tools/list")
                    }
                    Liveness::Unresponsive(why) => {
                        log::warn!("MCP server {name} health check timed out: {why}")
                    }
                    Liveness::Gone(why) => log::warn!("MCP server {name} health check failed: {why}"),
                }
                // The server may have been stopped while it was probed: only
                // count a failure if it is still registered.
                live.is_alive() || !servers_state.lock().await.contains_key(&name)
            } else {
                // Entry was removed (e.g., by get_tools cleanup or deactivate).
                // Only stop monitoring if the server was deliberately deactivated.
                let still_active = {
                    let app_state = app.state::<AppState>();
                    let active_servers = app_state.mcp_active_servers.lock().await;
                    active_servers.contains_key(&name)
                };
                if still_active {
                    log::info!("MCP server {name} entry missing but still active, will reconnect");
                    false
                } else {
                    log::info!("MCP server {name} removed and deactivated, stopping monitor");
                    return;
                }
            }
        };

        if health_check_result {
            // Reset failure count on success
            consecutive_failures = 0;
            continue;
        }

        // Server failed health check — remove the dead entry and try to reconnect
        log::error!("MCP server {name} failed health check, attempting auto-reconnect");

        // Clean up the dead server entry (if still present) and its tracked PID
        {
            let mut servers = servers_state.lock().await;
            if let Some(service) = servers.remove(&name) {
                let _ = service.cancel().await;
            }
        }
        {
            let app_state = app.state::<AppState>();
            let pid = app_state.mcp_server_pids.lock().await.remove(&name);
            // The reconnect below grants the folder again on its spawn; the
            // dead instance's grant must go first or each reconnect adds a
            // holder that is never withdrawn. Its process tree goes first of
            // all, in case the server ignored the closed transport.
            finish_stopped_instance(Some(&config), pid).await;
        }

        // Emit event so frontend shows accurate disconnected status
        emit_mcp_update_event(&app, &name);

        consecutive_failures += 1;

        // Calculate backoff delay
        let settings = {
            let app_state = app.state::<AppState>();
            let guard = app_state.mcp_settings.lock().await;
            guard.clone()
        };
        let base_delay_ms = settings.base_restart_delay_ms;
        let max_delay_ms = settings.max_restart_delay_ms;
        let multiplier = settings.backoff_multiplier;
        let delay_ms =
            (base_delay_ms as f64 * multiplier.powi((consecutive_failures - 1) as i32)) as u64;
        let capped_delay_ms = delay_ms.min(max_delay_ms);

        log::info!(
            "MCP server {name} reconnect attempt {} in {}ms",
            consecutive_failures,
            capped_delay_ms
        );
        sleep(Duration::from_millis(capped_delay_ms)).await;

        // Check shutdown flag before reconnect attempt
        {
            let shutdown = shutdown_flag.lock().await;
            if *shutdown {
                log::info!("MCP server {name} monitor shutting down before reconnect");
                return;
            }
        }

        // Check that server is still in active configs (user hasn't deactivated it)
        let still_active = {
            let app_state = app.state::<AppState>();
            let active_servers = app_state.mcp_active_servers.lock().await;
            active_servers.contains_key(&name)
        };

        if !still_active {
            log::info!("MCP server {name} was deactivated, stopping monitor");
            return;
        }

        // Attempt reconnect
        match schedule_mcp_start_task(
            app.clone(),
            servers_state.clone(),
            name.clone(),
            config.clone(),
        )
        .await
        {
            Ok(_) => {
                log::info!("MCP server {name} reconnected successfully");
                consecutive_failures = 0;
                // Emit event so frontend shows accurate connected status
                emit_mcp_update_event(&app, &name);
            }
            Err(e) => {
                log::error!(
                    "MCP server {name} reconnect attempt {consecutive_failures} failed: {e}"
                );
                // Loop continues — will retry with increased backoff
            }
        }
    }
}

/// Starts an MCP server
/// Returns the result of the first start attempt
pub async fn start_mcp_server<R: Runtime>(
    app: AppHandle<R>,
    servers_state: SharedMcpServers,
    name: String,
    config: Value,
) -> Result<(), String> {
    // Never launch with the redaction placeholder as a token.
    if let Some((field, key)) = super::redact::find_mask(&config) {
        return Err(format!(
            "{name}: {field} \"{key}\" holds a hidden placeholder, not the secret; re-enter it in the server settings"
        ));
    }
    // A template (a config with `{{var}}` placeholders) never starts as
    // written: each session starts its own instance with its values.
    let unset = super::session_vars::placeholders(&config);
    if !unset.is_empty() {
        return Err(super::session_vars::missing_message(&name, &unset));
    }
    let app_state = app.state::<AppState>();
    let active_servers_state = app_state.mcp_active_servers.clone();

    // Idempotency guard: never serve() the same server twice. Two serve() calls
    // spin up two independent clients that each send an `initialize` (both with
    // request id 0); the second is rejected by streamable-http servers with a
    // 400, tearing down the connection (issue #8411). This can happen when boot
    // startup and a frontend activation fire for the same server.
    // Name alone is not identity. A definition edited under the same name is
    // a different program, and skipping it would leave the user looking at
    // their edit while the old one keeps running.
    let running = servers_state.lock().await.contains_key(&name);
    let registered = active_servers_state.lock().await.get(&name).cloned();
    match crate::core::mcp::models::registration_decision(running, registered.as_ref(), &config) {
        crate::core::mcp::models::RegistrationDecision::Start => {}
        crate::core::mcp::models::RegistrationDecision::AlreadyRunning => {
            log::debug!("MCP server {name} already running; skipping duplicate start");
            return Ok(());
        }
        crate::core::mcp::models::RegistrationDecision::Conflict { reason } => {
            log::warn!("MCP server {name} not started: {reason}");
            return Err(format!("{name}: {reason}"));
        }
    }
    if !app_state.mcp_starting.lock().await.insert(name.clone()) {
        log::debug!("MCP server {name} start already in progress; skipping duplicate start");
        return Ok(());
    }

    // The number this attempt runs under. If the name is stopped and started
    // again while this one is still in flight, the number moves and this
    // attempt's completion stops counting.
    let generation = {
        let mut generations = app_state.mcp_generation.lock().await;
        let next = generations.get(&name).copied().unwrap_or(0) + 1;
        generations.insert(name.clone(), next);
        next
    };

    // Store active server config for restart purposes
    store_active_server_config(&active_servers_state, &name, &config).await;

    // Try the first start attempt and return its result
    log::info!("Starting MCP server {name} (Initial attempt)");
    let first_start_result = schedule_mcp_start_task(
        app.clone(),
        servers_state.clone(),
        name.clone(),
        config.clone(),
    )
    .await;

    // Start attempt finished (success or failure) — clear the in-flight marker so
    // future (re)activations aren't blocked.
    app_state.mcp_starting.lock().await.remove(&name);

    // Superseded while we were starting: this service belongs to a name that
    // now means something else. Installing a monitor for it would keep
    // reconnecting the wrong program.
    let superseded = {
        let generations = app_state.mcp_generation.lock().await;
        generations.get(&name).copied().unwrap_or(0) != generation
    };
    if superseded {
        log::info!("MCP server {name} was replaced while starting; discarding this attempt");
        let discarded = servers_state.lock().await.remove(&name);
        if let Some(service) = discarded {
            let _ = service.cancel().await;
            // F3a-013: cancelling closes the transport but not a server that
            // ignores it, nor a sandbox helper's grandchildren; take the
            // tree down by pid as the health-check path does.
            let pid = app_state.mcp_server_pids.lock().await.remove(&name);
            finish_stopped_instance(Some(&config), pid).await;
        }
        return Ok(());
    }

    match first_start_result {
        Ok(_) => {
            log::info!("MCP server {name} started successfully");

            // Spawn health monitoring with auto-reconnect
            let monitor_app = app.clone();
            let monitor_servers = servers_state.clone();
            let monitor_name = name.clone();
            let monitor_config = config.clone();
            let shutdown_flag = app_state.mcp_shutdown_in_progress.clone();
            let reconnect_notify = app_state.mcp_reconnect_notify.clone();

            let monitor_handle = tauri::async_runtime::spawn(async move {
                monitor_mcp_server_handle(
                    monitor_app,
                    monitor_servers,
                    monitor_name,
                    monitor_config,
                    shutdown_flag,
                    reconnect_notify,
                )
                .await;
            });

            // Store the monitoring task handle so it can be aborted on shutdown.
            // A monitor already stored under this name watches an earlier
            // definition; dropping its handle would only detach it, so it is
            // aborted instead of left to reconnect the old config (#112).
            {
                let mut monitoring_tasks = app_state.mcp_monitoring_tasks.lock().await;
                if let Some(previous) = monitoring_tasks.insert(name.clone(), monitor_handle) {
                    previous.abort();
                }
            }

            Ok(())
        }
        Err(e) => {
            log::error!("Failed to start MCP server {name} on first attempt: {e}");
            Err(e)
        }
    }
}

async fn schedule_mcp_start_task<R: Runtime>(
    app: tauri::AppHandle<R>,
    servers: SharedMcpServers,
    name: String,
    config: Value,
) -> Result<(), String> {
    // `${VAR}` placeholders are resolved here, on a launch-time copy: the stored
    // config and its trust fingerprint keep the placeholder, so a resolved
    // secret is never persisted or part of the server's identity.
    // A repository-imported server may only expand the variables approved in
    // its confinement `allowedEnv`; user servers keep full expansion.
    let allowlist = super::envexpand::expansion_allowlist(&config);
    let config = super::envexpand::expand_config_for(&name, &config, allowlist.as_deref())?;
    let app_path = get_jan_data_folder_path(app.clone());
    let exe_path = env::current_exe()
        .map_err(|e| format!("Failed to get current exe path: {e}"))?;
    let exe_parent_path = exe_path
        .parent()
        .ok_or_else(|| "Executable must have a parent directory".to_string())?;
    let bin_path = exe_parent_path.to_path_buf();

    let config_params = extract_command_args(&config)
        .ok_or_else(|| format!("Failed to extract command args from config for {name}"))?;

    if let (Some(transport @ ("http" | "sse")), Some(url)) = (
        config_params.transport_type.as_deref(),
        config_params.url.clone(),
    ) {
        return connect_remote(
            &app,
            &servers,
            &name,
            &config,
            &config_params,
            &app_path,
            transport,
            &url,
        )
        .await;
    }

    let bridge_port = browser_bridge_port(&name, &config_params);
    if let Some(port) = bridge_port {
        if !jan_utils::network::is_port_available(port) {
            log::warn!("Port {} occupied, attempting cleanup", port);
            match kill_orphaned_mcp_process_with_app(&app, port).await {
                Ok(true) => {
                    log::info!("Cleaned up orphaned process on port {}", port);
                }
                Ok(false) => {
                    return Err(format!(
                        "Port {} is already in use. Please close the application using this port or restart Flint.",
                        port
                    ));
                }
                Err(e) => return Err(e),
            }
        }
    }

    let bun_x_path = if cfg!(windows) {
        bin_path.join("bun.exe")
    } else {
        bin_path.join("bun")
    };
    let uv_path = if cfg!(windows) {
        bin_path.join("uv.exe")
    } else {
        bin_path.join("uv")
    };

    let (server, stderr) = spawn_with_handshake(
        &app,
        &name,
        &config_params,
        &app_path,
        &bun_x_path,
        &uv_path,
    )
    .await?;

    // Keep the stderr pipe alive to prevent the child process from
    // receiving SIGPIPE and to capture diagnostic output.
    if let Some(stderr_stream) = stderr {
        pump_stderr(name.clone(), stderr_stream);
    }
    log::trace!("Connected to server: {:#?}", server.peer_info());
    servers.lock().await.insert(name.clone(), server);
    log::info!("Server {name} started successfully.");

    // Wait a short time to verify the server is stable before marking as connected
    // This prevents race conditions where the server quits immediately
    let verification_delay = Duration::from_millis(500);
    sleep(verification_delay).await;

    // Check if server is still running after the verification delay
    let server_still_running = {
        let servers_map = servers.lock().await;
        servers_map.contains_key(&name)
    };

    if !server_still_running {
        return Err(format!("MCP server {name} quit immediately after starting"));
    }

    if !verify_tools_reachable(&servers, &name).await {
        // Server was removed from state (e.g., user toggled it off).
        // Skip emitting the event entirely -- this is intentional.
        return Ok(());
    }

    if let Some(port) = bridge_port {
        use crate::core::mcp::lockfile::create_lock_file;
        let child_pid = app
            .state::<AppState>()
            .mcp_server_pids
            .lock()
            .await
            .get(&name)
            .copied();
        if let Some(pid) = child_pid {
            if let Err(e) = create_lock_file(&app, port, &name, pid) {
                log::warn!("Failed to create lock file for port {}: {}", port, e);
            }
        }
    }

    emit_mcp_update_event(&app, &name);
    Ok(())
}

/// The bridge port of the bundled browser MCP, the only server whose port
/// Flint cleans up and records in a lock file.
fn browser_bridge_port(name: &str, params: &McpServerConfig) -> Option<u16> {
    if name != "Jan Browser MCP" {
        return None;
    }
    params
        .envs
        .get("BRIDGE_PORT")?
        .as_str()?
        .parse::<u16>()
        .ok()
}

/// Connects to a remote (`http` / `sse`) server and stores the live client.
#[allow(clippy::too_many_arguments)]
async fn connect_remote<R: Runtime>(
    app: &tauri::AppHandle<R>,
    servers: &SharedMcpServers,
    name: &str,
    config: &Value,
    config_params: &McpServerConfig,
    app_path: &std::path::Path,
    transport: &str,
    url: &str,
) -> Result<(), String> {
    // One client for both transports, and one place the configured headers
    // are turned into a `HeaderMap` -- the http and sse arms used to carry
    // identical copies of that loop.
    // reqwest13 because rmcp 3.x's StreamableHttpClient is implemented for
    // reqwest 0.13; apply13 keeps Flint's custom-CA TLS trust (AH-190) on it.
    // `[mcp] allow_hosts`: refuse a URL outside the list before connecting.
    super::netguard::enforce_url(url)?;
    // A configured proxy resolves the host itself, past the guard's resolver:
    // run the same DNS checks here first so a proxied server is not exempt.
    // The checked answer is pinned, and a private host skips the proxy.
    let pin = super::netguard::preflight_url(url).await?;
    let base = super::netguard::mcp_client13(
        reqwest13::Client::builder()
            .default_headers(header_map(name, &config_params.headers)?)
            .connect_timeout(config_params.timeout.unwrap_or(Duration::from_secs(15)))
            // Per-read inactivity, so a long-lived stream stays up as long
            // as the server keeps sending (keepalives) but a dead peer ends.
            .read_timeout(Duration::from_secs(300)),
        &pin,
    )
    .build()
        .map_err(|e| format!("Failed to build HTTP client for {name}: {e}"))?;

    // Stored OAuth credentials (refreshed if stale) are wrapped around the
    // base client so every request carries the bearer token. `None` means
    // there is no OAuth here -- nothing stored, or the user configured their
    // own `Authorization` header, which the base client already sends.
    let authorized = oauth::authorized_client(app_path, name, url, config, base.clone())
        .await
        .map_err(|detail| oauth::NEEDS_AUTH_PREFIX.to_string() + detail.to_string().as_str())?;
    let had_credentials = authorized.is_some();

    // rmcp 3.x dropped the SSE client transport (MCP deprecated HTTP+SSE for
    // Streamable HTTP), so a legacy `sse` config is served over the
    // streamable-http client instead of a dedicated SSE one.
    if transport == "sse" {
        log::warn!(
            "MCP server '{name}' is configured with the deprecated 'sse' transport; \
             connecting over Streamable HTTP instead"
        );
    }
    let handler = JanClientHandler::new(flint_client_info(), name.to_string(), app.clone());

    let client = match authorized {
        Some(c) => serve_http(c, url, handler).await,
        None => serve_http(base, url, handler).await,
    };

    match client {
        Ok(client) => {
            log::info!("Connected to server: {:?}", client.peer_info());
            servers.lock().await.insert(name.to_string(), client);

            emit_mcp_update_event(app, name);
            Ok(())
        }
        Err(e) => {
            log::error!("Failed to connect to server: {e}");
            // Only probe when no token was sent: a failure *with* credentials
            // is either a real outage or tokens the provider revoked, and
            // discovery cannot tell those apart. Re-authenticating is offered
            // from the settings screen regardless.
            if !had_credentials && oauth::advertises_oauth(url).await {
                return Err(format!(
                    "{}no credentials are stored ({e})",
                    oauth::NEEDS_AUTH_PREFIX
                ));
            }
            Err(format!("Failed to connect to server: {e}"))
        }
    }
}

/// Builds the command for a local server as the caller would otherwise have
/// spawned it. What confines it is `ConfinedMcpLaunch::prepare`, which is the
/// only way to reach the process builder for a local server.
fn build_local_command(
    params: &McpServerConfig,
    app_path: &std::path::Path,
    bun_x_path: &std::path::Path,
    uv_path: &std::path::Path,
    use_override: bool,
) -> Command {
    let mut cmd = Command::new(super::launch::launchable_program(&params.command));
    if use_override
        && params.command == "npx"
        && can_override_npx(bun_x_path.display().to_string())
    {
        let mut cache_dir = app_path.to_path_buf();
        cache_dir.push(".npx");
        cmd = Command::new(bun_x_path.display().to_string());
        cmd.arg("x");
        cmd.env("BUN_INSTALL", &cache_dir);
    }
    if use_override
        && params.command == "uvx"
        && can_override_uvx(uv_path.display().to_string())
    {
        let mut cache_dir = app_path.to_path_buf();
        cache_dir.push(".uvx");
        cmd = Command::new(uv_path.to_path_buf());
        cmd.arg("tool");
        cmd.arg("run");
        cmd.env("UV_CACHE_DIR", &cache_dir);
    }
    {
        // No console window on Windows; `npx`, `uvx` and whatever they
        // start inherit the hidden console.
        use jan_process::CommandConsole;
        cmd.background();
    }
    // Make the child a process-group leader (pgid == pid) so teardown can
    // signal the whole tree; MCP bridges fork grandchildren that hold the
    // port and outlive a single-PID kill. A new session, not just a new
    // group, so the server can never take over a terminal Flint runs in.
    #[cfg(unix)]
    tauri_plugin_agent_tools::tools::proc::detach_from_terminal(&mut cmd);
    cmd.kill_on_drop(true);
    params
        .args
        .iter()
        .filter_map(Value::as_str)
        // An empty arg is a directory to the filesystem server and an
        // error there; older versions never forwarded one (#274).
        .filter(|arg| !arg.is_empty())
        .for_each(|arg| {
            cmd.arg(arg);
        });
    // Scrub the AppImage runtime's library/path variables so host tools
    // (node, git, python) do not load the bundle's older libs (#015, #136, #375).
    jan_process::HostProcessEnv::host_env(&mut cmd);
    // Flint's own gateway/worker keys are not the server's to read; the
    // server's `env` below is applied last and still wins.
    jan_process::WithoutAppSecrets::without_app_secrets(&mut cmd);
    // A PYTHONHOME inherited from the host points uv's Python at a tree
    // without a stdlib ("No module named 'encodings'", #376). A value in
    // the server's own config is applied below and still wins.
    if matches!(params.command.as_str(), "uvx" | "uv") {
        cmd.env_remove("PYTHONHOME");
    }
    params.envs.iter().for_each(|(k, v)| {
        if let Some(v_str) = v.as_str() {
            cmd.env(k, v_str);
        }
    });
    // The user's own working directory for the server. An imported
    // server never gets one: it runs in its session workspace.
    if !params.imported {
        if let Some(dir) = params.cwd.as_deref() {
            cmd.current_dir(dir);
        }
    }
    cmd
}

/// Spawns a local server and completes the MCP `initialize` handshake. When the
/// bundled `bun x` / `uv tool run` override fails the handshake, it retries once
/// with the system `npx` / `uvx`, whose stdio plumbing differs and is what most
/// published MCP servers are tested against.
async fn spawn_with_handshake<R: Runtime>(
    app: &tauri::AppHandle<R>,
    name: &str,
    config_params: &McpServerConfig,
    app_path: &std::path::Path,
    bun_x_path: &std::path::Path,
    uv_path: &std::path::Path,
) -> Result<(RunningMcpService, Option<tokio::process::ChildStderr>), String> {
    // Whether the configured command would be rewritten to the bundled
    // `bun x` / `uv tool run`.
    let override_available = (config_params.command == "npx"
        && can_override_npx(bun_x_path.display().to_string()))
        || (config_params.command == "uvx" && can_override_uvx(uv_path.display().to_string()));

    let mut use_override = true;
    loop {
        // An imported server is a program the repository chose, so it
        // runs under the session's own sandbox or it does not run.
        // Confinement failing is the server not starting, and `prepare`
        // is the only constructor of a launchable command, so there is no
        // unconfined path to fall back to.
        let launch = crate::core::mcp::launch::ConfinedMcpLaunch::prepare(config_params, || {
            build_local_command(config_params, app_path, bun_x_path, uv_path, use_override)
        })?;
        let (process, stderr) = launch.spawn(Stdio::piped()).map_err(|e| {
            log::error!("Failed to run command {name}: {e}");
            format!("Failed to run command {name}: {e}")
        })?;

        if let Some(pid) = process.id() {
            log::info!("MCP server {name} spawned with PID {pid}");
            let app_state = app.state::<AppState>();
            let mut pids = app_state.mcp_server_pids.lock().await;
            pids.insert(name.to_string(), pid);
        }

        let handler = JanClientHandler::new(flint_client_info(), name.to_string(), app.clone());
        let served = match timeout(MCP_INIT_TIMEOUT, handler.serve(process)).await {
            Ok(served) => served.map_err(|e| e.to_string()),
            Err(_) => Err(format!(
                "no initialize reply within {} seconds",
                MCP_INIT_TIMEOUT.as_secs()
            )),
        };
        match served {
            Ok(server) => return Ok((server, stderr)),
            Err(e) => {
                // The child often crashes here with a write EPIPE while
                // replying to `initialize` once its pipes are torn down;
                // capture its stderr so we report that instead of an opaque
                // serve() error.
                let mut buffer = String::new();
                if let Some(mut stderr_stream) = stderr {
                    // Bounded: a hung child that never closes stderr must
                    // not turn the init timeout back into a hang.
                    let _ = timeout(
                        Duration::from_secs(2),
                        stderr_stream.read_to_string(&mut buffer),
                    )
                    .await;
                }
                // The same scrub the running-server stderr pump applies: a
                // server that prints a credential and then crashes must
                // not put it in app.log or the error shown in the UI (#119).
                let buffer = scrub_handshake_stderr(&buffer);

                if use_override && override_available {
                    log::warn!(
                        "MCP server {name} failed to start via bundled bun/uv override ({e}); retrying with system {}. stderr: {buffer}",
                        config_params.command
                    );
                    use_override = false;
                    continue;
                }

                let error = if buffer.trim().is_empty() {
                    format!("Failed to start MCP server {name}: {e}")
                } else {
                    format!("Failed to start MCP server {name}: {buffer}")
                };
                log::error!("{error}");
                return Err(error);
            }
        }
    }
}

/// Reads a server's stderr to its end on a task, logging each line and
/// appending it to the server's own log.
fn pump_stderr(name: String, mut stderr_stream: tokio::process::ChildStderr) {
    let log_folder = crate::core::app::commands::resolve_jan_data_folder();
    tokio::spawn(async move {
        let mut buf = [0u8; 1024];
        // #187: bytes of a UTF-8 character split across two reads.
        let mut carry: Vec<u8> = Vec::new();
        while let Ok(n) = stderr_stream.read(&mut buf).await {
            if n == 0 {
                break;
            }
            let text = decode_stderr_chunk(&mut carry, &buf[..n]);
            {
                for line in text.lines() {
                    if !line.trim().is_empty() {
                        log_mcp_stderr_line(&name, line);
                        // AH-140: and into the server's own log.
                        crate::core::mcp::server_log::append(&log_folder, &name, line);
                    }
                }
            }
        }
    });
}

/// Verifies `tools/list` is reachable before the ready event is emitted.
/// Stdio servers (especially via npx mcp-remote) may need extra time after
/// serve() completes before the transport is ready for JSON-RPC. Returns false
/// when the server was removed from `servers` meanwhile (the user toggled it
/// off), in which case the caller skips the event; true otherwise, even when
/// every attempt failed -- the health monitor handles ongoing reconnection.
async fn verify_tools_reachable(servers: &SharedMcpServers, name: &str) -> bool {
    const MAX_TOOL_VERIFY_ATTEMPTS: u32 = 3;
    const TOOL_VERIFY_TIMEOUT_SECS: u64 = 2;
    const TOOL_VERIFY_BACKOFF_MS: u64 = 1000;

    for attempt in 1..=MAX_TOOL_VERIFY_ATTEMPTS {
        // Clone the peer under a short lock; the list call runs unlocked.
        let verify_peer = {
            let servers_map = servers.lock().await;
            servers_map.get(name).map(|service| service.peer().clone())
        };
        let verify_result = {
            if let Some(peer) = verify_peer {
                Some(
                    timeout(
                        Duration::from_secs(TOOL_VERIFY_TIMEOUT_SECS),
                        peer.list_all_tools(),
                    )
                    .await,
                )
            } else {
                log::info!(
                    "MCP server {name} was removed during tools/list verification; skipping"
                );
                None
            }
        };

        match verify_result {
            None => return false,
            Some(Ok(Ok(_tools))) => {
                log::info!("MCP server {name} tools/list verified on attempt {attempt}");
                break;
            }
            Some(Ok(Err(e))) => {
                log::warn!(
                    "MCP server {name} tools/list failed on attempt {attempt}/{MAX_TOOL_VERIFY_ATTEMPTS}: {e}"
                );
                if attempt < MAX_TOOL_VERIFY_ATTEMPTS {
                    sleep(Duration::from_millis(TOOL_VERIFY_BACKOFF_MS)).await;
                }
            }
            Some(Err(_)) => {
                log::warn!(
                    "MCP server {name} tools/list timed out on attempt {attempt}/{MAX_TOOL_VERIFY_ATTEMPTS}"
                );
                if attempt < MAX_TOOL_VERIFY_ATTEMPTS {
                    sleep(Duration::from_millis(TOOL_VERIFY_BACKOFF_MS)).await;
                }
            }
        }
    }
    true
}

/// Route an MCP server's stderr line through Flint's logger at the level the
/// server itself reported, defaulting to info when no level tag is present.
fn log_mcp_stderr_line(server_name: &str, line: &str) {
    let (level, text) = stderr_log_record(server_name, line);
    log::log!(level, "{text}");
}

/// Stderr captured from a server that died during the handshake, scrubbed of
/// credential-shaped text before it is logged or returned to the UI.
fn scrub_handshake_stderr(stderr: &str) -> String {
    tauri_plugin_agent_tools::harness_error::scrub(stderr)
}

/// The level and text an MCP server's stderr line is logged with.
///
/// A server's stderr is third-party text, and servers print credentials in
/// their banners: it is scrubbed before the application log keeps a copy.
/// Found by the AH-140 scenario, which saw a fixture's key land verbatim in
/// the app log while the server's own log was clean.
fn stderr_log_record(server_name: &str, line: &str) -> (log::Level, String) {
    let scrubbed = tauri_plugin_agent_tools::harness_error::scrub(line);
    let level_token = scrubbed.split_whitespace().next().map(|t| {
        t.trim_matches(|c: char| !c.is_ascii_alphabetic())
            .to_ascii_uppercase()
    });
    let level = match level_token.as_deref() {
        Some("ERROR" | "CRITICAL" | "FATAL") => log::Level::Error,
        Some("WARN" | "WARNING") => log::Level::Warn,
        Some("DEBUG") => log::Level::Debug,
        Some("TRACE") => log::Level::Trace,
        _ => log::Level::Info,
    };
    (level, format!("[mcp-stderr:{server_name}] {scrubbed}"))
}

/// Uses `reqwest13` because rmcp's streamable-http transport is implemented for
/// reqwest 0.13.
///
/// An invalid name or value (or a non-string value) is an error naming the
/// header and server, never the value, which may be a secret.
fn header_map(
    server: &str,
    headers: &serde_json::Map<String, Value>,
) -> Result<reqwest13::header::HeaderMap, String> {
    let mut map = reqwest13::header::HeaderMap::new();
    for (key, value) in headers.iter() {
        let invalid = || format!("header '{key}' for server '{server}' is not a valid HTTP header");
        let v = value.as_str().ok_or_else(invalid)?;
        let name = reqwest13::header::HeaderName::from_bytes(key.as_bytes())
            .map_err(|_| invalid())?;
        let val = reqwest13::header::HeaderValue::from_str(v).map_err(|_| invalid())?;
        map.insert(name, val);
    }
    Ok(map)
}

/// Identity sent on `initialize` for every transport, so servers see one
/// consistent "Flint" client with the real app version. The protocol version is
/// named because rmcp would offer its newest, which begins without a handshake:
/// the servers that people have do not speak that yet.
pub(super) fn flint_client_info() -> ClientConfig {
    // The desktop app can put an elicitation in front of the user (form and URL
    // modes); a headless run declines. The CLI connects through its own client
    // and does not declare the capability.
    let mut capabilities = ClientCapabilities::default();
    capabilities.elicitation = Some(
        ElicitationCapability::new()
            .with_form(FormElicitationCapability::new())
            .with_url(UrlElicitationCapability::new()),
    );
    ClientConfig::new(
        capabilities,
        Implementation::new("Flint", env!("CARGO_PKG_VERSION")),
    )
    .with_protocol_version(ProtocolVersion::LATEST_WITH_INITIALIZE)
}

/// Serve the streamable-http transport over any client that implements it, so
/// the plain and OAuth-wrapped clients share one transport construction.
pub(super) async fn serve_http<C>(
    client: C,
    url: &str,
    handler: JanClientHandler,
) -> Result<RunningMcpService, String>
where
    C: StreamableHttpClient + Send + Sync + 'static,
{
    let transport = StreamableHttpClientTransport::with_client(
        client,
        StreamableHttpClientTransportConfig::with_uri(url.to_string()),
    );
    match timeout(MCP_INIT_TIMEOUT, handler.serve(transport)).await {
        Ok(served) => served.map_err(|e| super::oauth::redact_url(&e.to_string(), url)),
        Err(_) => Err(format!(
            "MCP server did not finish initializing within {} seconds",
            MCP_INIT_TIMEOUT.as_secs()
        )),
    }
}

/// How long the `initialize` handshake may take. Without a limit a server that
/// never answers keeps its name in `mcp_starting` and every lazy start waiting
/// on it hangs forever. Generous, since `npx`/`uvx` may download on first run.
pub(super) const MCP_INIT_TIMEOUT: Duration = Duration::from_secs(120);

pub(crate) fn emit_mcp_update_event<R: Runtime>(app: &AppHandle<R>, name: &str) {
    if let Err(e) = app.emit(
        "mcp-update",
        serde_json::json!({
            "server": name
        }),
    ) {
        log::error!("Failed to emit mcp-update event: {e}");
    }
}

/// Restart only servers that were previously active (like cortex restart behavior)
///
/// Lazy start: only servers that were running before the restart (`was_running`)
/// or are marked "Start with Flint" start again; the rest stay stopped until
/// needed.
pub async fn restart_active_mcp_servers<R: Runtime>(
    app: &AppHandle<R>,
    servers_state: SharedMcpServers,
    was_running: &std::collections::HashSet<String>,
) -> Result<(), String> {
    let app_state = app.state::<AppState>();
    let active_servers: HashMap<String, Value> = app_state
        .mcp_active_servers
        .lock()
        .await
        .iter()
        .filter(|(name, config)| {
            was_running.contains(*name) || super::lazy::starts_with_flint(config)
        })
        .map(|(n, c)| (n.clone(), c.clone()))
        .collect();

    log::info!(
        "Restarting {} previously active MCP servers",
        active_servers.len()
    );

    for (name, config) in active_servers.iter() {
        log::info!("Restarting MCP server: {name}");

        // Start server with restart monitoring - spawn async task
        let app_clone = app.clone();
        let servers_clone = servers_state.clone();
        let name_clone = name.clone();
        let config_clone = config.clone();

        tauri::async_runtime::spawn(async move {
            let _ = start_mcp_server(app_clone, servers_clone, name_clone, config_clone).await;
        });
    }

    Ok(())
}

pub async fn kill_orphaned_mcp_process_with_app<R: Runtime>(
    app: &AppHandle<R>,
    port: u16,
) -> Result<bool, String> {
    use crate::core::mcp::lockfile::{
        check_and_cleanup_stale_lock, is_process_alive, read_lock_file,
    };

    // Check lock file first (fast path)
    if let Some(lock) = read_lock_file(app, port) {
        log::debug!("Found lock file for port {}: PID={}", port, lock.pid);

        if !is_process_alive(lock.pid) {
            log::info!("Lock file stale, process {} is dead", lock.pid);
            check_and_cleanup_stale_lock(app, port).await?;
            // Fall through — port may still be held by a grandchild that outlived this PID.
        } else {
            // Process from lock file is alive - verify it's still the MCP process
            if let Some(process_info) = jan_utils::network::get_process_info_by_pid(lock.pid) {
                if jan_utils::network::is_orphaned_mcp_process(&process_info) {
                    log::info!(
                        "Lock file PID {} verified as MCP process, attempting kill",
                        lock.pid
                    );
                    kill_process_by_pid(lock.pid).await?;

                    use crate::core::mcp::lockfile::delete_lock_file;
                    delete_lock_file(app, port)?;

                    tokio::time::sleep(tokio::time::Duration::from_millis(500)).await;

                    if jan_utils::network::is_port_available(port) {
                        log::info!("Cleaned up orphaned process via lock file");
                        return Ok(true);
                    }
                } else {
                    // Name only: this is another application's process, and
                    // its command line can carry its own secrets (Jozkah/jan#257).
                    log::warn!(
                        "Lock file PID {} is alive but NOT an MCP process (name: {}). Lock file is stale.",
                        lock.pid,
                        process_info.name,
                    );
                    // PID reused by another process, clean up stale lock file
                    check_and_cleanup_stale_lock(app, port).await?;
                }
            } else {
                log::debug!(
                    "Could not get process info for PID {}, cleaning up lock file",
                    lock.pid
                );
                check_and_cleanup_stale_lock(app, port).await?;
            }
        }
    }

    // Fallback: Use lsof/netstat to find process on port
    let process_info = match jan_utils::network::find_process_using_port(port) {
        Some(info) => info,
        None => return Ok(false),
    };

    // Not the command line: until the check below, this may be any other
    // application, and its arguments can carry its secrets (Jozkah/jan#257).
    log::info!(
        "Found process on port {}: PID={}, name={}",
        port,
        process_info.pid,
        process_info.name,
    );

    if !jan_utils::network::is_orphaned_mcp_process(&process_info) {
        log::warn!(
            "Port {} occupied by non-Flint process '{}' (PID {})",
            port,
            process_info.name,
            process_info.pid
        );
        return Err(format!(
            "Port {} is in use by another application '{}' (PID {}). Please close that application or use a different port.",
            port, process_info.name, process_info.pid
        ));
    }

    log::info!("Killing orphaned MCP process: PID {}", process_info.pid);
    kill_process_by_pid(process_info.pid).await?;

    if jan_utils::network::wait_for_port_free(
        port,
        Duration::from_millis(2000),
        Duration::from_millis(50),
    )
    .await
    {
        log::info!("Cleaned up orphaned process on port {}", port);
        Ok(true)
    } else {
        Err(format!("Port {} still in use after killing process", port))
    }
}

/// What to signal for a pid on Unix.
#[cfg(unix)]
#[derive(Debug, PartialEq, Eq)]
enum KillTarget {
    /// The whole process group, whose id is given.
    Group(i32),
    /// Only the one pid.
    Single,
}

/// Signal the group only when `pid` leads its own group and that group is not
/// Flint's own (or init's); anything else gets the single pid, so a process
/// that merely shares a group with something else never takes it along.
#[cfg(unix)]
fn kill_target(pid: i32, pgid: Option<i32>, own_pgid: i32) -> KillTarget {
    match pgid {
        Some(g) if g == pid && g > 1 && g != own_pgid => KillTarget::Group(g),
        _ => KillTarget::Single,
    }
}

/// May a process found holding the Browser MCP port be killed? Only when it
/// looks like Flint's own bridge: the port may belong to another application.
fn straggler_may_be_killed(info: &jan_utils::network::ProcessUsingPort) -> bool {
    jan_utils::network::is_orphaned_mcp_process(info)
}

#[cfg(unix)]
async fn kill_process_by_pid(pid: u32) -> Result<(), String> {
    use nix::sys::signal::{kill, killpg, Signal};
    use nix::unistd::{getpgid, getpgrp, Pid};

    let nix_pid = Pid::from_raw(pid as i32);

    // Signal the whole process group so forked grandchildren (which may hold the
    // port) die with the parent. We spawn MCP children as group leaders, so this
    // targets only our subtree. A pid that is not its own group leader, or whose
    // group is Flint's, is signalled alone.
    let pgid = getpgid(Some(nix_pid)).ok().map(|g| g.as_raw());
    let target = kill_target(pid as i32, pgid, getpgrp().as_raw());
    let send = |sig: Signal| match target {
        KillTarget::Group(g) => killpg(Pid::from_raw(g), sig),
        KillTarget::Single => kill(nix_pid, sig),
    };

    send(Signal::SIGTERM).map_err(|e| format!("Failed to send SIGTERM to PID {}: {}", pid, e))?;

    for _ in 0..30 {
        tokio::time::sleep(tokio::time::Duration::from_millis(100)).await;
        // Liveness of the leader PID is sufficient; the group dies with it.
        if kill(nix_pid, None).is_err() {
            return Ok(());
        }
    }

    log::warn!("Process group {} unresponsive, sending SIGKILL", pid);
    send(Signal::SIGKILL).map_err(|e| format!("Failed to send SIGKILL to PID {}: {}", pid, e))?;

    Ok(())
}

#[cfg(windows)]
async fn kill_process_by_pid(pid: u32) -> Result<(), String> {
    use std::process::Command;

    #[cfg(windows)]
    use jan_process::CommandConsole;

    let mut cmd = Command::new("taskkill");
    cmd.args(["/F", "/T", "/PID", &pid.to_string()]);
    cmd.background();

    // taskkill can take seconds; keep it off the async worker.
    let output = tokio::task::spawn_blocking(move || cmd.output())
        .await
        .map_err(|e| format!("taskkill task failed: {e}"))?
        .map_err(|e| format!("Failed to run taskkill: {}", e))?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!("taskkill failed: {}", stderr));
    }

    Ok(())
}

/// Tear down a Flint Browser MCP child and confirm its `port` is released.
/// Kills the recorded child's process group (Phase 1 makes children group
/// leaders, so this reaps forked grandchildren that hold the port), then polls;
/// if some straggler still binds the port it is found and group-killed too.
pub async fn terminate_browser_mcp(pid: Option<u32>, port: u16) {
    use crate::core::mcp::constants::{MCP_PORT_FREE_TIMEOUT, MCP_PORT_POLL_INTERVAL};

    if let Some(pid) = pid {
        if let Err(e) = kill_process_by_pid(pid).await {
            log::warn!("Failed to kill Browser MCP group (PID {}): {}", pid, e);
        }
    }

    if jan_utils::network::wait_for_port_free(port, MCP_PORT_FREE_TIMEOUT, MCP_PORT_POLL_INTERVAL)
        .await
    {
        return;
    }

    if let Some(info) = jan_utils::network::find_process_using_port(port) {
        if !straggler_may_be_killed(&info) {
            log::warn!(
                "Port {} is held by '{}' (PID {}), which is not a Flint Browser MCP process; leaving it alone",
                port,
                info.name,
                info.pid
            );
            return;
        }
        log::info!(
            "Port {} still held after teardown; killing straggler PID {}",
            port,
            info.pid
        );
        if let Err(e) = kill_process_by_pid(info.pid).await {
            log::warn!(
                "Failed to kill straggler PID {} on port {}: {}",
                info.pid,
                port,
                e
            );
        }
        let _ = jan_utils::network::wait_for_port_free(
            port,
            MCP_PORT_FREE_TIMEOUT,
            MCP_PORT_POLL_INTERVAL,
        )
        .await;
    }
}

pub async fn background_cleanup_mcp_servers<R: Runtime>(
    app: &AppHandle<R>,
    state: &State<'_, AppState>,
) {
    let _ = stop_mcp_servers_with_context(app, state, ShutdownContext::AppExit).await;

    // Clear active servers and restart counts
    {
        let mut active_servers = state.mcp_active_servers.lock().await;
        active_servers.clear();
    }

    // Clean up all lock files created by this process
    use crate::core::mcp::lockfile::cleanup_own_locks;
    let _ = cleanup_own_locks(app);
}

struct ShutdownGuard {
    flag: Arc<Mutex<bool>>,
}

impl Drop for ShutdownGuard {
    fn drop(&mut self) {
        if let Ok(mut guard) = self.flag.try_lock() {
            *guard = false;
        } else {
            let flag = self.flag.clone();
            tauri::async_runtime::spawn(async move {
                let mut guard = flag.lock().await;
                *guard = false;
            });
        }
    }
}

/// How long a stdio server gets to exit once its stdin is closed.
pub(crate) const STDIO_EXIT_GRACE: Duration = Duration::from_millis(300);

/// How a stdio server's process ended up stopped.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum StdioStop {
    /// It exited within the grace period; nothing was signalled.
    Exited,
    /// It was still running when the grace period ended, so its tree was killed.
    Killed,
}

/// After a stdio server's stdin has been closed, wait up to `grace` for the
/// process to exit, then kill its process tree only if it is still running.
/// A server that exits on stdin EOF -- the common case -- is never signalled.
pub(crate) async fn stop_stdio_child(pid: u32, grace: Duration) -> StdioStop {
    use crate::core::migration::lock::pid_alive;
    let deadline = tokio::time::Instant::now() + grace;
    loop {
        if !pid_alive(pid) {
            return StdioStop::Exited;
        }
        if tokio::time::Instant::now() >= deadline {
            break;
        }
        sleep(Duration::from_millis(25)).await;
    }
    let _ = tokio::task::spawn_blocking(move || {
        tauri_plugin_agent_tools::tools::proc::kill_tree(pid)
    })
    .await;
    StdioStop::Killed
}

/// What is left of a server instance whose service was just cancelled outside
/// the normal stop path (a failed health check, a failed tools listing): give
/// its child the grace period to leave on its own closed stdin, kill its tree
/// if it did not, then withdraw its folder grant. Cancelling the service closes
/// the transport but does not reach a server that ignores that, nor the
/// grandchildren a sandbox helper started.
pub(crate) async fn finish_stopped_instance(
    config: Option<&Value>,
    pid: Option<u32>,
) -> Option<StdioStop> {
    let stop = match pid {
        Some(pid) => Some(stop_stdio_child(pid, STDIO_EXIT_GRACE).await),
        None => None,
    };
    super::launch::release_folder_grants(config, pid);
    stop
}

/// Workspaces whose sandbox holds a folder grant for a server stopping now,
/// withdrawn once they are down (restart re-grants on the next spawn).
async fn collect_grant_holders(
    state: &AppState,
    pids_snapshot: &std::collections::HashMap<String, u32>,
) -> Vec<(serde_json::Value, Option<u32>)> {
    let active_servers = state.mcp_active_servers.lock().await;
    active_servers
        .iter()
        .filter(|(_, config)| super::launch::folder_grant_workspace(config).is_some())
        .map(|(name, config)| (config.clone(), pids_snapshot.get(name).copied()))
        .collect()
}

/// Takes every running service out of the shared map, with the bridge port of
/// the Browser MCP (the one server whose port is freed on stop).
async fn take_servers_to_stop(state: &AppState) -> Vec<(String, RunningMcpService, Option<u16>)> {
    let mut servers_map = state.mcp_servers.lock().await;
    let keys: Vec<String> = servers_map.keys().cloned().collect();

    let mut result = Vec::new();
    for key in keys {
        if let Some(service) = servers_map.remove(&key) {
            let port = if key == "Jan Browser MCP" {
                let active_servers = state.mcp_active_servers.lock().await;
                active_servers.get(&key).and_then(|config| {
                    config
                        .get("env")
                        .and_then(|e| e.get("BRIDGE_PORT"))
                        .and_then(|p| p.as_str())
                        .and_then(|s| s.parse::<u16>().ok())
                })
            } else {
                None
            };

            result.push((key, service, port));
        }
    }
    result
}

/// Stops one server: cancel its transport, give the child a grace period, then
/// kill its tree. Returns the name and whether the cancel went through cleanly.
async fn stop_one_server<R: Runtime>(
    app: AppHandle<R>,
    name: String,
    service: RunningMcpService,
    port: Option<u16>,
    child_pid: Option<u32>,
    per_server_timeout: Duration,
) -> (String, bool) {
    let cancel_future = service.cancel();

    // `cancel` closes the transport, and with it the child's stdin:
    // the polite way to ask a stdio server to exit.
    let success = tokio::time::timeout(per_server_timeout, cancel_future)
        .await
        .map(|r| r.is_ok())
        .unwrap_or(false);

    // Then give the process a moment to leave on its own before
    // its tree is killed. The Browser MCP has its own teardown
    // below, which also frees its port.
    if name != "Jan Browser MCP" {
        if let Some(pid) = child_pid {
            if stop_stdio_child(pid, STDIO_EXIT_GRACE).await == StdioStop::Killed {
                log::info!(
                    "MCP server {name} (PID {pid}) did not exit after its stdin closed; killed its process tree"
                );
            }
        }
    }

    if name == "Jan Browser MCP" {
        if let Some(port) = port {
            use crate::core::mcp::lockfile::delete_lock_file;
            terminate_browser_mcp(child_pid, port).await;
            let _ = delete_lock_file(&app, port);
        }
    }

    (name, success)
}

/// Force-kills the servers that did not stop gracefully.
async fn force_kill_failed(
    failed_servers: &[String],
    pids_snapshot: &std::collections::HashMap<String, u32>,
) {
    for server_name in failed_servers {
        if let Some(&pid) = pids_snapshot.get(server_name) {
            // Already gone (it left within its grace period): nothing to kill,
            // and a recycled pid is not ours to signal.
            if !crate::core::migration::lock::pid_alive(pid) {
                continue;
            }
            log::warn!("Force-killing MCP server {} (PID {})", server_name, pid);
            if let Err(e) = kill_process_by_pid(pid).await {
                log::error!("Failed to force-kill PID {}: {}", pid, e);
            }
        }
    }
}

pub async fn stop_mcp_servers_with_context<R: Runtime>(
    app: &AppHandle<R>,
    state: &State<'_, AppState>,
    context: ShutdownContext,
) -> Result<(), String> {
    {
        let mut shutdown_in_progress = state.mcp_shutdown_in_progress.lock().await;
        if *shutdown_in_progress {
            return Ok(());
        }
        *shutdown_in_progress = true;
    }

    let _guard = ShutdownGuard {
        flag: state.mcp_shutdown_in_progress.clone(),
    };

    {
        let mut monitoring_tasks = state.mcp_monitoring_tasks.lock().await;
        for (_name, handle) in monitoring_tasks.drain() {
            handle.abort();
        }
    }

    tokio::time::sleep(Duration::from_millis(50)).await;

    let pids_snapshot: std::collections::HashMap<String, u32> = {
        let pids = state.mcp_server_pids.lock().await;
        pids.clone()
    };
    let grant_holders = collect_grant_holders(state, &pids_snapshot).await;
    let servers_to_stop = take_servers_to_stop(state).await;

    if servers_to_stop.is_empty() {
        return Ok(());
    }

    let server_names: Vec<String> = servers_to_stop
        .iter()
        .map(|(name, _, _)| name.clone())
        .collect();
    let per_server_timeout = context.per_server_timeout();
    let stop_handles: Vec<_> = servers_to_stop
        .into_iter()
        .map(|(name, service, port)| {
            let app_clone = app.clone();
            let child_pid = pids_snapshot.get(&name).copied();

            tauri::async_runtime::spawn(stop_one_server(
                app_clone,
                name,
                service,
                port,
                child_pid,
                per_server_timeout,
            ))
        })
        .collect();

    let overall_timeout = context.overall_timeout();
    let results = tokio::time::timeout(
        overall_timeout,
        futures_util::future::join_all(stop_handles),
    )
    .await;
    for (config, pid) in &grant_holders {
        super::launch::release_folder_grants(Some(config), *pid);
    }

    let failed_servers: Vec<String> = match results {
        Ok(results) => {
            results
                .into_iter()
                .filter_map(|r| match r {
                    Ok((name, success)) if !success => Some(name),
                    Err(_) => None, // Task was cancelled/panicked
                    _ => None,
                })
                .collect()
        }
        Err(_) => {
            // Overall timeout - assume all servers need force-kill
            log::warn!("MCP shutdown timed out, will force-kill remaining processes");
            server_names.clone()
        }
    };

    force_kill_failed(&failed_servers, &pids_snapshot).await;

    // Clean up PIDs from tracking
    {
        let mut pids = state.mcp_server_pids.lock().await;
        for name in &server_names {
            pids.remove(name);
        }
    }

    tokio::time::sleep(Duration::from_millis(200)).await;

    Ok(())
}

/// Stop the health monitor watching `name`, if one is running.
///
/// The monitor holds the definition it was started with and exits only on
/// shutdown or when the name leaves the active list. A same-name edit puts the
/// name straight back, so without this the old monitor would keep running and
/// could relaunch the pre-edit config on the next disconnect (#112).
pub async fn abort_mcp_monitor(
    monitoring_tasks: &Mutex<HashMap<String, tauri::async_runtime::JoinHandle<()>>>,
    name: &str,
) {
    if let Some(handle) = monitoring_tasks.lock().await.remove(name) {
        handle.abort();
    }
}

/// Store active server configuration for restart purposes
pub async fn store_active_server_config(
    active_servers_state: &Arc<Mutex<HashMap<String, Value>>>,
    name: &str,
    config: &Value,
) {
    let mut active_servers = active_servers_state.lock().await;
    active_servers.insert(name.to_string(), config.clone());
}

// Add a new server configuration to the MCP config file
pub fn add_server_config<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
    server_key: String,
    server_value: Value,
) -> Result<(), String> {
    add_server_config_with_path(app_handle, server_key, server_value, None)
}

// Add a new server configuration to the MCP config file with custom path support
pub fn add_server_config_with_path<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
    server_key: String,
    server_value: Value,
    config_filename: Option<&str>,
) -> Result<(), String> {
    let config_filename = config_filename.unwrap_or("mcp_config.json");
    let config_path = get_jan_data_folder_path(app_handle).join(config_filename);

    let mut config: Value = serde_json::from_str(
        &std::fs::read_to_string(&config_path)
            .map_err(|e| format!("Failed to read config file: {e}"))?,
    )
    .map_err(|e| format!("Failed to parse config: {e}"))?;

    config
        .as_object_mut()
        .ok_or("Config root is not an object")?
        .entry("mcpServers")
        .or_insert_with(|| Value::Object(serde_json::Map::new()))
        .as_object_mut()
        .ok_or("mcpServers is not an object")?
        .insert(server_key, server_value);

    let serialized = serde_json::to_string_pretty(&config)
        .map_err(|e| format!("Failed to serialize config: {e}"))?;
    // Atomic: a torn mcp_config.json is what the loader used to answer by
    // discarding the user's servers (janhq/jan#8519).
    crate::core::threads::helpers::write_file_atomically(&config_path, serialized.as_bytes())
        .map_err(|e| format!("Failed to write config file: {e}"))?;

    Ok(())
}

/// Decodes one raw stderr read, carrying a trailing incomplete UTF-8
/// sequence over to the next call instead of dropping the whole chunk
/// (#187). Genuinely invalid bytes are replaced lossily.
fn decode_stderr_chunk(carry: &mut Vec<u8>, chunk: &[u8]) -> String {
    carry.extend_from_slice(chunk);
    let mut out = String::new();
    let mut rest: &[u8] = carry;
    loop {
        match std::str::from_utf8(rest) {
            Ok(s) => {
                out.push_str(s);
                rest = &[];
                break;
            }
            Err(e) => {
                let valid = e.valid_up_to();
                // Safe: from_utf8 validated this prefix.
                out.push_str(std::str::from_utf8(&rest[..valid]).unwrap_or_default());
                match e.error_len() {
                    // Truncated sequence at the end: keep it for the next read.
                    None => {
                        rest = &rest[valid..];
                        break;
                    }
                    Some(bad) => {
                        out.push('\u{FFFD}');
                        rest = &rest[valid + bad..];
                    }
                }
            }
        }
    }
    *carry = rest.to_vec();
    out
}

#[cfg(test)]
mod stderr_log_tests {
    #[test]
    fn a_utf8_character_split_across_reads_loses_no_lines() {
        let mut carry = Vec::new();
        let full = "boot ok\n\u{65E5}\u{672C} ready\n".as_bytes();
        // Split inside the 3-byte first CJK character.
        let split = "boot ok\n".len() + 2;
        let first = super::decode_stderr_chunk(&mut carry, &full[..split]);
        assert_eq!(first, "boot ok\n");
        assert_eq!(carry.len(), 2);
        let second = super::decode_stderr_chunk(&mut carry, &full[split..]);
        assert_eq!(second, "\u{65E5}\u{672C} ready\n");
        assert!(carry.is_empty());
    }

    #[test]
    fn invalid_stderr_bytes_are_replaced_not_dropped() {
        let mut carry = Vec::new();
        let text = super::decode_stderr_chunk(&mut carry, b"a\xFFb\n");
        assert_eq!(text, "a\u{FFFD}b\n");
        assert!(carry.is_empty());
    }

    #[test]
    fn a_servers_stderr_reaches_the_app_log_scrubbed_and_levelled() {
        let (level, text) =
            super::stderr_log_record("s", "ERROR boot failed api_key=sk-live-AAAABBBBCCCCDDDDEEEE");
        assert_eq!(level, log::Level::Error);
        assert!(!text.contains("AAAABBBB"), "{text}");
        assert!(text.starts_with("[mcp-stderr:s] ERROR boot failed"), "{text}");
        assert_eq!(super::stderr_log_record("s", "plain line").0, log::Level::Info);
        assert_eq!(super::stderr_log_record("s", "[warn] slow").0, log::Level::Warn);
    }

    /// #119: the handshake-failure path logged and returned stderr unscrubbed.
    #[test]
    fn handshake_failure_stderr_is_scrubbed() {
        let text = super::scrub_handshake_stderr(
            "ERROR boot failed api_key=sk-live-AAAABBBBCCCCDDDDEEEE\nexiting\n",
        );
        assert!(!text.contains("AAAABBBB"), "{text}");
        assert!(text.contains("ERROR boot failed"), "{text}");
        assert!(text.contains("exiting"), "{text}");
    }
}

// ---- On-demand (lazy) start ------------------------------------------------

fn tool_cache_path<R: Runtime>(app: &AppHandle<R>) -> std::path::PathBuf {
    get_jan_data_folder_path(app.clone()).join(super::lazy::TOOL_CACHE_FILE)
}

/// Load persisted tool schemas for the enabled servers into
/// `mcp_last_known_tools`, so tool names show without starting anything.
pub async fn load_persisted_tool_cache<R: Runtime>(app: &AppHandle<R>) {
    let app_state = app.state::<AppState>();
    let cache = super::lazy::read_tool_cache(&tool_cache_path(app));
    let configs = app_state.mcp_active_servers.lock().await.clone();
    let usable = super::lazy::usable_cached_tools(&cache, &configs);
    let mut last_known = app_state.mcp_last_known_tools.lock().await;
    let mut instructions = app_state.mcp_last_known_instructions.lock().await;
    for (name, cached) in usable {
        if last_known.contains_key(&name) {
            continue;
        }
        if let Some(text) = cached.instructions {
            instructions.insert(name.clone(), text);
        }
        last_known.insert(name, cached.tools);
    }
}

/// Remember what a running server just listed, and persist it when it changed.
/// A session instance's tools are kept under its template's name: every
/// instance of it serves the same ones. What it says about using them is not
/// kept, because that may name this session's project and the template's name
/// is shared by every session.
pub async fn remember_server_tools<R: Runtime>(
    app: &AppHandle<R>,
    name: &str,
    peer: &rmcp::Peer<rmcp::RoleClient>,
    tools: &[crate::core::mcp::models::ToolWithServer],
) {
    let app_state = app.state::<AppState>();
    let instructions = peer
        .peer_info()
        .filter(|_| !super::session_vars::is_instance(name))
        .and_then(|info| super::truncate::server_instructions(&info));
    let name = super::session_vars::base_name(name).to_string();
    let instructions_changed = {
        let mut known = app_state.mcp_last_known_instructions.lock().await;
        let before = match &instructions {
            Some(text) => known.insert(name.clone(), text.clone()),
            None => known.remove(&name),
        };
        before != instructions
    };
    let before = app_state.mcp_last_known_tools.lock().await.insert(name.clone(), tools.to_vec());
    if instructions_changed || before.as_deref() != Some(tools) {
        persist_server_tools(app, &name, tools, instructions).await;
    }
}

/// Persist the freshly listed tools of `name` (only when they changed), under
/// its identity.
async fn persist_server_tools<R: Runtime>(
    app: &AppHandle<R>,
    name: &str,
    tools: &[crate::core::mcp::models::ToolWithServer],
    instructions: Option<String>,
) {
    let app_state = app.state::<AppState>();
    let Some(config) = app_state.mcp_active_servers.lock().await.get(name).cloned() else {
        return;
    };
    // Servers finish starting concurrently; without this one read-modify-write
    // of the shared cache file drops another's entry.
    static CACHE_WRITE: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
    let _guard = CACHE_WRITE.lock().await;
    let path = tool_cache_path(app);
    let mut cache = super::lazy::read_tool_cache(&path);
    let entry = super::lazy::CachedServerTools {
        identity: crate::core::mcp::models::definition_identity(&config),
        tools: tools.to_vec(),
        instructions,
    };
    if cache.get(name) == Some(&entry) {
        return;
    }
    cache.insert(name.to_string(), entry);
    if let Err(e) = super::lazy::write_tool_cache(&path, &cache) {
        log::warn!("Failed to persist MCP tool cache: {e}");
    }
}

/// List a running server's tools, remember them and persist them.
pub async fn refresh_server_tools<R: Runtime>(app: &AppHandle<R>, name: &str) {
    let app_state = app.state::<AppState>();
    let peer = {
        let servers = app_state.mcp_servers.lock().await;
        servers.get(name).map(|s| s.peer().clone())
    };
    let Some(peer) = peer else { return };
    if let Ok(Ok(tools)) = timeout(Duration::from_secs(8), peer.list_all_tools()).await {
        let mapped: Vec<crate::core::mcp::models::ToolWithServer> = tools
            .into_iter()
            .map(|tool| crate::core::mcp::models::ToolWithServer {
                name: tool.name.to_string(),
                description: tool.description.as_ref().map(|d| d.to_string()),
                input_schema: Value::Object((*tool.input_schema).clone()),
                server: super::session_vars::base_name(name).to_string(),
            })
            .collect();
        remember_server_tools(app, name, &peer, &mapped).await;
    }
}

/// Start an enabled server if it is not running: once, shared by concurrent
/// callers. Remote (http/sse) servers connect here too; no process is spawned
/// for them. Emits `mcp-update` so the UI status follows.
pub async fn ensure_mcp_server_started<R: Runtime>(
    app: &AppHandle<R>,
    name: &str,
) -> Result<(), String> {
    let app_state = app.state::<AppState>();
    let config = app_state
        .mcp_active_servers
        .lock()
        .await
        .get(name)
        .cloned()
        .ok_or_else(|| format!("MCP server '{name}' is not enabled"))?;
    let unset = super::session_vars::placeholders(&config);
    if !unset.is_empty() {
        return Err(super::session_vars::missing_message(name, &unset));
    }
    let servers = app_state.mcp_servers.clone();
    if servers.lock().await.contains_key(name) {
        app_state.mcp_lazy.touch(name);
        return Ok(());
    }
    let lazy = app_state.mcp_lazy.clone();
    let mut started_here = false;
    let result = lazy
        .ensure(
            name,
            || {
                let servers = servers.clone();
                let name = name.to_string();
                async move { servers.lock().await.contains_key(&name) }
            },
            || {
                started_here = true;
                emit_mcp_update_event(app, name);
                let (app, servers, name) = (app.clone(), servers.clone(), name.to_string());
                async move {
                    log::info!("Starting MCP server {name} on demand");
                    start_mcp_server(app.clone(), servers.clone(), name.clone(), config).await?;
                    // A start already in flight elsewhere (boot, a toggle)
                    // returns at once; wait for it to finish.
                    let app_state = app.state::<AppState>();
                    for _ in 0..240 {
                        if servers.lock().await.contains_key(&name) {
                            return Ok(());
                        }
                        if !app_state.mcp_starting.lock().await.contains(&name) {
                            break;
                        }
                        sleep(Duration::from_millis(250)).await;
                    }
                    if servers.lock().await.contains_key(&name) {
                        Ok(())
                    } else {
                        Err(format!("MCP server '{name}' did not start"))
                    }
                }
            },
        )
        .await;
    if started_here {
        if result.is_ok() {
            refresh_server_tools(app, name).await;
        }
        emit_mcp_update_event(app, name);
    }
    result.map_err(|e| format!("MCP server '{name}' failed to start: {e}"))
}

/// The name `server` runs under for a session with `vars`.
///
/// An ordinary server is its own name. A template (a config with `{{var}}`
/// placeholders) gets the instance for these values, registered as enabled
/// with the values substituted so the usual lazy start, idle stop and health
/// monitor apply to it. `Err` when `server` is not enabled or `vars` leaves a
/// placeholder unset; nothing is started here.
pub async fn session_instance(
    state: &AppState,
    server: &str,
    vars: &HashMap<String, String>,
) -> Result<String, String> {
    let mut active = state.mcp_active_servers.lock().await;
    let config = active
        .get(server)
        .cloned()
        .ok_or_else(|| format!("MCP server '{server}' is not enabled"))?;
    if !super::session_vars::is_templated(&config) {
        return Ok(server.to_string());
    }
    let mut resolved = super::session_vars::resolve(&config, vars)
        .map_err(|unset| super::session_vars::missing_message(server, &unset))?;
    // An instance starts when a session needs it and stops when idle, even
    // when its template is marked to start with Flint.
    if let Some(map) = resolved.as_object_mut() {
        map.remove("startWithFlint");
    }
    let instance = super::session_vars::instance_name(server, &config, vars);
    active.entry(instance.clone()).or_insert(resolved);
    Ok(instance)
}

/// The enabled session instances of template `server`.
pub async fn instances_of(state: &AppState, server: &str) -> Vec<String> {
    state
        .mcp_active_servers
        .lock()
        .await
        .keys()
        .filter(|name| super::session_vars::template_of(name) == Some(server))
        .cloned()
        .collect()
}

/// Start every enabled server that is not running, concurrently.
pub async fn ensure_all_enabled_started<R: Runtime>(app: &AppHandle<R>) {
    ensure_all_enabled_started_within(app, None).await;
}

/// [`ensure_all_enabled_started`], waiting at most `cap` when one is given.
/// Servers still starting then are left to finish in the background (the
/// start runs on its own task, so giving up the wait does not cancel it) and
/// returned by name.
pub async fn ensure_all_enabled_started_within<R: Runtime>(
    app: &AppHandle<R>,
    cap: Option<Duration>,
) -> Vec<String> {
    let names: Vec<String> = {
        let app_state = app.state::<AppState>();
        let active = app_state.mcp_active_servers.lock().await;
        active
            .iter()
            .filter(|(name, config)| {
                !super::session_vars::is_instance(name) && !super::session_vars::is_templated(config)
            })
            .map(|(name, _)| name.clone())
            .collect()
    };
    let Some(cap) = cap else {
        futures_util::future::join_all(names.iter().map(|name| async move {
            if let Err(e) = ensure_mcp_server_started(app, name).await {
                log::warn!("{e}");
            }
        }))
        .await;
        return Vec::new();
    };
    let starts = names
        .into_iter()
        .map(|name| {
            let app = app.clone();
            let label = name.clone();
            (label, async move {
                if let Err(e) = ensure_mcp_server_started(&app, &name).await {
                    log::warn!("{e}");
                }
            })
        })
        .collect();
    super::lazy::wait_for_starts(starts, cap).await
}

/// Stop a running server but keep it enabled (idle stop, manual Stop).
/// Its last-known tools stay, so it keeps showing and restarts when needed.
pub async fn stop_running_mcp_server<R: Runtime>(
    app: &AppHandle<R>,
    name: &str,
    config: Option<&Value>,
) -> Result<bool, String> {
    stop_running_mcp_server_if(app, name, config, || true).await
}

/// [`stop_running_mcp_server`], but only when `still_wanted` holds at the
/// moment the service is taken out of the running set (checked under that
/// lock, so a call that has begun by then keeps its server).
async fn stop_running_mcp_server_if<R: Runtime>(
    app: &AppHandle<R>,
    name: &str,
    config: Option<&Value>,
    still_wanted: impl FnOnce() -> bool,
) -> Result<bool, String> {
    let app_state = app.state::<AppState>();
    let service = {
        let mut servers = app_state.mcp_servers.lock().await;
        if !servers.contains_key(name) || !still_wanted() {
            return Ok(false);
        }
        servers.remove(name)
    };
    {
        let mut generations = app_state.mcp_generation.lock().await;
        let next = generations.get(name).copied().unwrap_or(0) + 1;
        generations.insert(name.to_string(), next);
    }
    abort_mcp_monitor(&app_state.mcp_monitoring_tasks, name).await;
    app_state.mcp_lazy.forget(name);
    let Some(service) = service else {
        return Ok(false);
    };
    log::info!("Stopping MCP server {name}...");
    let cancelled = service.cancel().await.map_err(|e| e.to_string());
    let child_pid = app_state.mcp_server_pids.lock().await.remove(name);
    super::launch::release_folder_grants(config, child_pid);
    if name == "Jan Browser MCP" {
        let port = config
            .and_then(|c| c.get("env"))
            .and_then(|envs| envs.get("BRIDGE_PORT"))
            .and_then(|port| port.as_str())
            .and_then(|port_str| port_str.parse::<u16>().ok());
        if let Some(port) = port {
            terminate_browser_mcp(child_pid, port).await;
            if let Err(e) = crate::core::mcp::lockfile::delete_lock_file(app, port) {
                log::warn!("Failed to delete lock file for port {port}: {e}");
            }
        }
    }
    cancelled?;
    Ok(true)
}

/// Stop servers that have had no calls for the configured idle time.
/// Servers marked "Start with Flint" are kept warm.
pub fn spawn_idle_shutdown_loop<R: Runtime>(app: AppHandle<R>) {
    tauri::async_runtime::spawn(async move {
        loop {
            sleep(Duration::from_secs(60)).await;
            let app_state = app.state::<AppState>();
            let minutes = app_state.mcp_settings.lock().await.idle_shutdown_minutes;
            if minutes == 0 {
                continue;
            }
            let running: Vec<String> = app_state.mcp_servers.lock().await.keys().cloned().collect();
            let active = app_state.mcp_active_servers.lock().await.clone();
            let candidates: Vec<String> = running
                .into_iter()
                .filter(|n| !active.get(n).is_some_and(super::lazy::starts_with_flint))
                .collect();
            let idle = app_state.mcp_lazy.idle_servers(
                &candidates,
                Duration::from_secs(minutes * 60),
                std::time::Instant::now(),
            );
            let idle_after = Duration::from_secs(minutes * 60);
            for name in idle {
                // Checked again as the server is removed: a call may have
                // begun since the list above was taken.
                let lazy = &app_state.mcp_lazy;
                let stopped = stop_running_mcp_server_if(&app, &name, active.get(&name), || {
                    lazy.is_idle(&name, idle_after, std::time::Instant::now())
                })
                .await;
                if matches!(stopped, Ok(true)) {
                    log::info!("MCP server {name} idle for {minutes} min; stopped until needed");
                }
                emit_mcp_update_event(&app, &name);
            }
        }
    });
}

#[cfg(test)]
mod stdio_stop_tests {
    use super::*;

    /// A command that reads stdin until EOF and then exits.
    fn reader() -> std::process::Command {
        #[cfg(windows)]
        {
            let mut c = std::process::Command::new("findstr");
            c.arg("x");
            c
        }
        #[cfg(not(windows))]
        {
            std::process::Command::new("cat")
        }
    }

    /// A command that outlives any grace period.
    fn sleeper() -> std::process::Command {
        #[cfg(windows)]
        {
            let mut c = std::process::Command::new("ping");
            c.args(["-n", "30", "127.0.0.1"]);
            c
        }
        #[cfg(not(windows))]
        {
            let mut c = std::process::Command::new("sleep");
            c.arg("30");
            c
        }
    }

    #[tokio::test]
    async fn a_server_that_exits_on_stdin_eof_is_not_killed() {
        let mut child = reader()
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a stdin reader");
        let pid = child.id();
        // Closing stdin is what the transport's cancel does.
        drop(child.stdin.take());
        // Reap it so the pid disappears, as it does for the real child.
        let reaper = std::thread::spawn(move || child.wait());
        let outcome = stop_stdio_child(pid, Duration::from_secs(5)).await;
        let _ = reaper.join();
        assert_eq!(outcome, StdioStop::Exited);
    }

    #[tokio::test]
    async fn a_server_that_ignores_stdin_eof_is_killed_after_the_grace() {
        let mut child = sleeper()
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a long-running process");
        let pid = child.id();
        drop(child.stdin.take());
        let reaper = std::thread::spawn(move || child.wait());
        let started = std::time::Instant::now();
        let outcome = stop_stdio_child(pid, Duration::from_millis(200)).await;
        let _ = reaper.join();
        assert_eq!(outcome, StdioStop::Killed);
        assert!(started.elapsed() >= Duration::from_millis(200));
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    // F3a-013: a dead instance's child is stopped, not just its service.
    #[tokio::test]
    async fn a_stopped_instance_whose_child_ignores_the_transport_is_killed() {
        let mut child = sleeper()
            .stdin(Stdio::piped())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("spawn a long-running process");
        let pid = child.id();
        drop(child.stdin.take());
        let reaper = std::thread::spawn(move || child.wait());
        let outcome = finish_stopped_instance(None, Some(pid)).await;
        let _ = reaper.join();
        assert_eq!(outcome, Some(StdioStop::Killed));
        // A remote server has no child: nothing to stop.
        assert_eq!(finish_stopped_instance(None, None).await, None);
    }

    #[test]
    fn the_grace_period_is_300_ms() {
        assert_eq!(STDIO_EXIT_GRACE, Duration::from_millis(300));
    }
}

#[cfg(test)]
mod header_map_tests {
    use super::header_map;
    use serde_json::{json, Map, Value};

    fn headers(v: Value) -> Map<String, Value> {
        v.as_object().cloned().unwrap()
    }

    #[test]
    fn header_map_rejects_newline_value() {
        let h = headers(json!({"X-Token": "abc\ndef"}));
        assert!(header_map("srv", &h).is_err());
    }

    #[test]
    fn header_map_rejects_space_in_name() {
        let h = headers(json!({"Bad Name": "v"}));
        assert!(header_map("srv", &h).is_err());
    }

    #[test]
    fn header_map_rejects_non_string_value() {
        let h = headers(json!({"X-N": 5}));
        assert!(header_map("srv", &h).is_err());
    }

    #[test]
    fn header_map_error_does_not_leak_value() {
        let h = headers(json!({"X-Token": "sekret\nvalue"}));
        let err = header_map("srv", &h).unwrap_err();
        assert!(err.contains("X-Token") && err.contains("srv"));
        assert!(!err.contains("sekret"));
    }

    #[test]
    fn header_map_valid_roundtrip() {
        let h = headers(json!({"X-Token": "abc", "Authorization": "Bearer t"}));
        let map = header_map("srv", &h).unwrap();
        assert_eq!(map.len(), 2);
        assert_eq!(map.get("x-token").unwrap(), "abc");
    }
}

#[cfg(test)]
mod kill_guard_tests {
    use super::*;

    fn holder(name: &str, cmd: &[&str]) -> jan_utils::network::ProcessUsingPort {
        jan_utils::network::ProcessUsingPort {
            pid: 4242,
            name: name.to_string(),
            cmd: cmd.iter().map(|s| s.to_string()).collect(),
        }
    }

    #[test]
    fn terminate_browser_mcp_refuses_foreign_port_holder() {
        assert!(!straggler_may_be_killed(&holder("postgres", &["postgres", "-p", "5432"])));
        assert!(!straggler_may_be_killed(&holder("bun", &["bun", "run", "dev"])));
        assert!(straggler_may_be_killed(&holder("node", &["node", "search-mcp-server.js"])));
    }

    #[cfg(unix)]
    #[test]
    fn kill_target_uses_single_pid_when_not_group_leader() {
        assert_eq!(kill_target(500, Some(500), 100), KillTarget::Group(500));
        // Member of someone else's group: do not take the group down.
        assert_eq!(kill_target(500, Some(400), 100), KillTarget::Single);
        // Flint's own group, init's group, or an unresolved group.
        assert_eq!(kill_target(100, Some(100), 100), KillTarget::Single);
        assert_eq!(kill_target(1, Some(1), 100), KillTarget::Single);
        assert_eq!(kill_target(500, None, 100), KillTarget::Single);
    }
}

#[cfg(test)]
mod start_split_tests {
    use super::*;
    use serde_json::json;

    fn params(v: Value) -> McpServerConfig {
        extract_command_args(&v).expect("a valid server entry")
    }

    fn env_of(cmd: &Command, key: &str) -> Option<Option<String>> {
        cmd.as_std()
            .get_envs()
            .find(|(k, _)| *k == std::ffi::OsStr::new(key))
            .map(|(_, v)| v.map(|v| v.to_string_lossy().into_owned()))
    }

    #[test]
    fn build_local_command_drops_empty_args_and_applies_env() {
        let p = params(json!({
            "command": "somecli",
            "args": ["a", "", "b"],
            "env": { "TOKEN": "x", "NOT_A_STRING": 3 }
        }));
        let dir = std::path::Path::new("data");
        let cmd = build_local_command(&p, dir, dir, dir, false);
        let args: Vec<_> = cmd.as_std().get_args().map(|a| a.to_string_lossy().into_owned()).collect();
        assert_eq!(args, vec!["a", "b"]);
        assert_eq!(env_of(&cmd, "TOKEN"), Some(Some("x".to_string())));
        assert_eq!(env_of(&cmd, "NOT_A_STRING"), None);
    }

    #[test]
    fn uv_commands_clear_pythonhome_but_the_server_env_wins() {
        let dir = std::path::Path::new("data");
        let cleared = build_local_command(
            &params(json!({ "command": "uvx", "args": [] })),
            dir,
            dir,
            dir,
            false,
        );
        assert_eq!(env_of(&cleared, "PYTHONHOME"), Some(None));
        let own = build_local_command(
            &params(json!({ "command": "uvx", "args": [], "env": { "PYTHONHOME": "/mine" } })),
            dir,
            dir,
            dir,
            false,
        );
        assert_eq!(env_of(&own, "PYTHONHOME"), Some(Some("/mine".to_string())));
    }

    #[test]
    fn an_imported_server_never_gets_the_users_cwd() {
        let dir = std::path::Path::new("data");
        let user = build_local_command(
            &params(json!({ "command": "c", "args": [], "cwd": "/work" })),
            dir,
            dir,
            dir,
            false,
        );
        assert_eq!(user.as_std().get_current_dir(), Some(std::path::Path::new("/work")));
        let imported = build_local_command(
            &params(json!({ "command": "c", "args": [], "cwd": "/work", "janImported": true })),
            dir,
            dir,
            dir,
            false,
        );
        assert_eq!(imported.as_std().get_current_dir(), None);
    }

    #[test]
    fn browser_bridge_port_applies_only_to_the_browser_server() {
        let p = params(json!({ "command": "c", "args": [], "env": { "BRIDGE_PORT": "9223" } }));
        assert_eq!(browser_bridge_port("Jan Browser MCP", &p), Some(9223));
        assert_eq!(browser_bridge_port("other", &p), None);
        let bad = params(json!({ "command": "c", "args": [], "env": { "BRIDGE_PORT": "nope" } }));
        assert_eq!(browser_bridge_port("Jan Browser MCP", &bad), None);
        let none = params(json!({ "command": "c", "args": [] }));
        assert_eq!(browser_bridge_port("Jan Browser MCP", &none), None);
    }
}
