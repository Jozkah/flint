//! Running agents, one per conversation.
//!
//! A conversation keeps its agent process and ACP session between messages,
//! so the agent remembers the conversation itself. The process is started
//! again when it exited, or when the agent's command or the MCP servers
//! passed to it changed.

use std::collections::HashMap;
use std::process::Stdio;
use std::sync::{Arc, LazyLock};
use std::time::Duration;

use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use tokio::io::BufReader;
use tokio::sync::Mutex;

use super::connection::Connection;
use super::mcp_servers::absolute_program;
use super::protocol::{self, AgentConfig, McpCapabilities, SessionModel};

/// Added when the agent exits before answering `initialize`.
const NOT_ACP_HINT: &str =
    "Check that its command and arguments start it in ACP mode (for OpenCode: `opencode acp`).";
/// How long the agent may take to start and answer `initialize` /
/// `session/new` (an `npx` agent may download itself first).
const START_TIMEOUT: Duration = Duration::from_secs(180);
/// An agent nobody sent a message to for this long is stopped; the next
/// message starts it again (with the conversation so far as context).
const IDLE_LIMIT: Duration = Duration::from_secs(30 * 60);

pub struct AgentSession {
    pub conn: Arc<Connection>,
    pub session_id: String,
    pub agent_name: Option<String>,
    pub model: SessionModel,
    pub caps: McpCapabilities,
    /// Why the model set for the agent could not be selected, for the chat.
    pub model_notice: Option<String>,
    fingerprint: String,
    pid: Option<u32>,
    _child: Option<tokio::process::Child>,
    last_used: std::sync::Mutex<std::time::Instant>,
}

impl AgentSession {
    /// Mark the session as used now (a prompt started or ended).
    pub fn touch(&self) {
        *self.last_used.lock().unwrap_or_else(|e| e.into_inner()) = std::time::Instant::now();
    }

    async fn idle(&self) -> bool {
        let since = self.last_used.lock().unwrap_or_else(|e| e.into_inner()).elapsed();
        since >= IDLE_LIMIT && !self.conn.has_turn().await
    }

    /// Stop the agent and everything it started.
    pub async fn stop(&self) {
        if let Some(pid) = self.pid {
            let _ = tokio::task::spawn_blocking(move || tauri_plugin_agent_tools::tools::proc::kill_tree(pid)).await;
        }
    }
}

type Registry = Mutex<HashMap<String, Arc<AgentSession>>>;

static SESSIONS: LazyLock<Registry> = LazyLock::new(|| Mutex::new(HashMap::new()));

/// What decides whether a running agent can keep serving a conversation.
pub fn fingerprint(agent: &AgentConfig, cwd: &str, servers: &[Value]) -> String {
    let body = json!({"agent": agent, "cwd": cwd, "servers": servers});
    hex::encode(Sha256::digest(body.to_string().as_bytes()))
}

/// Start the agent's process and speak `initialize` with it.
pub async fn spawn(agent: &AgentConfig, cwd: &str, version: &str) -> Result<(Arc<Connection>, Value, Option<u32>, tokio::process::Child), String> {
    if agent.command.trim().is_empty() {
        return Err("The agent has no command.".to_owned());
    }
    let mut cmd = tokio::process::Command::new(absolute_program(agent.command.trim()));
    cmd.args(&agent.args)
        .current_dir(cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    {
        use jan_process::CommandConsole;
        cmd.background();
    }
    #[cfg(unix)]
    tauri_plugin_agent_tools::tools::proc::detach_from_terminal(&mut cmd);
    jan_process::HostProcessEnv::host_env(&mut cmd);
    jan_process::WithoutAppSecrets::without_app_secrets(&mut cmd);
    for var in &agent.env {
        if !var.name.trim().is_empty() {
            cmd.env(var.name.trim(), &var.value);
        }
    }
    let mut child = cmd
        .spawn()
        .map_err(|e| format!("Could not start the agent '{}': {e}", agent.command))?;
    let pid = child.id();
    let stdout = child.stdout.take().ok_or("The agent has no stdout")?;
    let stdin = child.stdin.take().ok_or("The agent has no stdin")?;
    let stderr = child.stderr.take();
    let conn = Connection::start(BufReader::new(stdout), stdin);
    if let Some(stderr) = stderr {
        conn.watch_stderr(BufReader::new(stderr));
    }
    let init = conn
        .call("initialize", protocol::initialize_params(version), Some(START_TIMEOUT))
        .await;
    let init = match init {
        Ok(v) => v,
        Err(e) => {
            if let Some(pid) = pid {
                let _ = tokio::task::spawn_blocking(move || tauri_plugin_agent_tools::tools::proc::kill_tree(pid)).await;
            }
            // Exiting before `initialize` is almost always a command that
            // does not start ACP mode, e.g. `opencode mcp` for `opencode acp`.
            if conn.is_closed() {
                return Err(format!("{e} {NOT_ACP_HINT}"));
            }
            return Err(e);
        }
    };
    if init["protocolVersion"].as_u64().is_some_and(|v| v != u64::from(protocol::PROTOCOL_VERSION)) {
        log::warn!("acp agent speaks protocol version {}", init["protocolVersion"]);
    }
    Ok((conn, init, pid, child))
}

/// The running session of conversation `key`, started (or restarted) when
/// needed. The bool is true when the session is new.
pub async fn ensure(
    key: &str,
    agent: &AgentConfig,
    cwd: &str,
    servers_for: impl Fn(McpCapabilities) -> Vec<Value>,
    version: &str,
) -> Result<(Arc<AgentSession>, bool), String> {
    // Held for the whole start so two sends of one conversation never start
    // two agents.
    let mut sessions = SESSIONS.lock().await;
    // Stop other conversations' agents that sat unused for a while.
    let mut idle = Vec::new();
    for (k, s) in sessions.iter() {
        if k != key && s.idle().await {
            idle.push(k.clone());
        }
    }
    for k in idle {
        if let Some(s) = sessions.remove(&k) {
            s.stop().await;
        }
    }
    if let Some(s) = sessions.get(key).cloned() {
        // What the servers look like depends on what the agent accepts, known
        // from its `initialize`; a running agent's answer is reused.
        if !s.conn.is_closed() && s.fingerprint == fingerprint(agent, cwd, &servers_for(s.caps)) {
            return Ok((s, false));
        }
        s.stop().await;
        sessions.remove(key);
    }
    let (conn, init, pid, child) = spawn(agent, cwd, version).await?;
    let caps = protocol::mcp_capabilities(&init);
    let servers = servers_for(caps);
    let result = match conn
        .call("session/new", json!({"cwd": cwd, "mcpServers": servers}), Some(START_TIMEOUT))
        .await
    {
        Ok(r) => r,
        Err(e) => {
            if let Some(pid) = pid {
                let _ = tokio::task::spawn_blocking(move || tauri_plugin_agent_tools::tools::proc::kill_tree(pid)).await;
            }
            return Err(e);
        }
    };
    let session_id = result["sessionId"]
        .as_str()
        .ok_or("The agent did not return a session id.")?
        .to_owned();
    let (model, model_notice) = select_model(&conn, &session_id, &result, agent.model.as_deref()).await;
    let session = Arc::new(AgentSession {
        conn,
        session_id,
        agent_name: protocol::agent_name(&init),
        model,
        caps,
        model_notice,
        fingerprint: fingerprint(agent, cwd, &servers),
        pid,
        _child: Some(child),
        last_used: std::sync::Mutex::new(std::time::Instant::now()),
    });
    sessions.insert(key.to_owned(), session.clone());
    Ok((session, true))
}

/// Switch a new session to the model set for the agent, if one is set and
/// the agent is not already on it. Returns the model the session runs now,
/// and a notice when the switch was not possible.
pub async fn select_model(
    conn: &Connection,
    session_id: &str,
    result: &Value,
    wanted: Option<&str>,
) -> (SessionModel, Option<String>) {
    let reported = protocol::session_model(result);
    let Some(wanted) = wanted.map(str::trim).filter(|w| !w.is_empty()) else {
        return (reported, None);
    };
    let Some((method, params)) = protocol::set_model_request(result, session_id, wanted) else {
        if protocol::current_model_value(result).as_deref() == Some(wanted) {
            return (reported, None);
        }
        return (reported, Some(format!("The agent does not let Flint choose its model, so it kept its own instead of {wanted}.")));
    };
    match conn.call(method, params, Some(START_TIMEOUT)).await {
        Ok(answer) => {
            // `set_config_option` answers with the options as they are now;
            // `set_model` answers with nothing, so the name comes from the list.
            let mut model = protocol::session_model(&answer);
            if model.model.is_none() {
                let name = protocol::model_choices(result)
                    .into_iter()
                    .find(|c| c.value == wanted)
                    .map_or_else(|| wanted.to_owned(), |c| c.name);
                model = SessionModel { model: Some(name), effort: reported.effort };
            }
            (model, None)
        }
        Err(e) => (reported, Some(format!("Could not switch the agent to {wanted}: {e}"))),
    }
}

pub async fn get(key: &str) -> Option<Arc<AgentSession>> {
    SESSIONS.lock().await.get(key).cloned()
}

/// Every running session, for answering a permission question by its id.
pub async fn all() -> Vec<Arc<AgentSession>> {
    SESSIONS.lock().await.values().cloned().collect()
}

/// Stop and forget conversation `key`'s agent.
pub async fn close(key: &str) {
    let removed = SESSIONS.lock().await.remove(key);
    if let Some(s) = removed {
        s.stop().await;
    }
}

/// Stop every agent (the app is quitting).
pub async fn close_all() {
    let all: Vec<_> = SESSIONS.lock().await.drain().map(|(_, s)| s).collect();
    for s in all {
        s.stop().await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn fingerprint_changes_with_the_command_and_the_servers() {
        let a = AgentConfig { command: "a".into(), ..Default::default() };
        let b = AgentConfig { command: "b".into(), ..Default::default() };
        let none: Vec<Value> = Vec::new();
        let one = vec![json!({"name": "x"})];
        assert_eq!(fingerprint(&a, "/w", &none), fingerprint(&a, "/w", &none));
        assert_ne!(fingerprint(&a, "/w", &none), fingerprint(&b, "/w", &none));
        assert_ne!(fingerprint(&a, "/w", &none), fingerprint(&a, "/w", &one));
        assert_ne!(fingerprint(&a, "/w", &none), fingerprint(&a, "/v", &none));
    }
}
