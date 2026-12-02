//! Tauri commands that run an ACP agent in place of a model.

use std::collections::{HashMap, HashSet};
use std::sync::LazyLock;

use serde_json::{json, Value};
use tauri::ipc::Channel;
use tauri::{AppHandle, Runtime};
use tokio::sync::mpsc;

use super::mcp_servers::servers_for_agent;
use super::protocol::{self, AcpEvent, AgentConfig};
use super::session;
use crate::core::app::commands::get_jan_data_folder_path;
use crate::core::mcp::commands::saved_server_configs;

/// Conversations whose Stop came while their agent was still starting: the
/// prompt ends as cancelled once the agent is up instead of being sent.
static STOPPED_WHILE_STARTING: LazyLock<std::sync::Mutex<HashSet<String>>> =
    LazyLock::new(|| std::sync::Mutex::new(HashSet::new()));

fn mark_stopped(key: &str) {
    STOPPED_WHILE_STARTING.lock().unwrap_or_else(|e| e.into_inner()).insert(key.to_owned());
}

/// Whether a Stop is pending for `key`; clears it.
fn take_stopped(key: &str) -> bool {
    STOPPED_WHILE_STARTING.lock().unwrap_or_else(|e| e.into_inner()).remove(key)
}

/// The folder the agent works in: the one set for it, else a folder of its
/// own under Flint's data folder.
fn working_folder<R: Runtime>(app: &AppHandle<R>, cwd: Option<String>) -> Result<String, String> {
    let folder = match cwd.map(|c| c.trim().to_owned()).filter(|c| !c.is_empty()) {
        Some(c) => std::path::PathBuf::from(c),
        None => get_jan_data_folder_path(app.clone()).join("acp-workspace"),
    };
    std::fs::create_dir_all(&folder).map_err(|e| format!("Could not create the agent's folder {}: {e}", folder.display()))?;
    if !folder.is_absolute() {
        return Err(format!("The agent's folder must be an absolute path: {}", folder.display()));
    }
    Ok(folder.to_string_lossy().into_owned())
}

/// Send one message to conversation `key`'s agent and stream what it does to
/// `on_event`. Resolves with the turn's `stopReason` once the agent is done.
#[tauri::command]
#[allow(clippy::too_many_arguments)]
pub async fn acp_prompt<R: Runtime>(
    app: AppHandle<R>,
    key: String,
    agent: AgentConfig,
    cwd: Option<String>,
    text: String,
    history: Option<String>,
    session_vars: Option<HashMap<String, String>>,
    auto_allow: bool,
    flint_tools: Option<bool>,
    host_tools: Option<Vec<super::host_tools::HostToolSpec>>,
    on_event: Channel<AcpEvent>,
) -> Result<Value, String> {
    // A Stop from an earlier message does not carry over to this one.
    take_stopped(&key);
    let cwd = working_folder(&app, cwd)?;
    let data = get_jan_data_folder_path(app.clone());
    let vars = session_vars.unwrap_or_default();
    let saved = saved_server_configs(&data);
    let notices = std::sync::Mutex::new(Vec::new());
    // Flint's own tools, for an agent set to get them.
    let flint = match flint_tools {
        Some(true) => Some(super::flint_tools::ensure_server().await),
        _ => None,
    };
    // The tools the conversation's surface runs itself (a Cowork session's
    // campaign tools). Once a conversation has had them its server stays, so
    // a message without them only empties its list.
    let host = match host_tools.filter(|t| !t.is_empty()) {
        Some(tools) => Some(super::host_tools::ensure_server(&key, tools).await),
        None => {
            super::host_tools::clear(&key).await;
            None
        }
    };
    let servers_for = |caps| {
        let (mut servers, mut skipped) = servers_for_agent(&saved, &vars, caps);
        if let Some(flint) = &flint {
            let server = flint.as_ref().map(|s| *s).map_err(String::as_str);
            super::flint_tools::add_to(&mut servers, &mut skipped, server, caps);
        }
        if let Some(host) = &host {
            super::host_tools::add_to(&mut servers, &mut skipped, host.as_ref().map_err(String::as_str), caps);
        }
        *notices.lock().unwrap_or_else(|e| e.into_inner()) = skipped;
        servers
    };
    let version = app.package_info().version.to_string();
    let (agent_session, fresh) = session::ensure(&key, &agent, &cwd, servers_for, &version).await?;

    let send = |event: AcpEvent| {
        let _ = on_event.send(event);
    };
    send(AcpEvent::Session {
        session_id: agent_session.session_id.clone(),
        fresh,
        agent_name: agent_session.agent_name.clone(),
        model: agent_session.model.model.clone(),
        effort: agent_session.model.effort.clone(),
    });
    if fresh {
        if let Some(message) = agent_session.model_notice.clone() {
            send(AcpEvent::Notice { message });
        }
        for message in notices.into_inner().unwrap_or_default() {
            send(AcpEvent::Notice { message });
        }
    }

    if take_stopped(&key) {
        let _ = on_event.send(AcpEvent::Done { stop_reason: "cancelled".to_owned() });
        return Ok(json!({ "stopReason": "cancelled" }));
    }

    let (tx, mut rx) = mpsc::unbounded_channel();
    let conn = agent_session.conn.clone();
    agent_session.touch();
    conn.begin_turn(tx, auto_allow).await;
    let forward = {
        let on_event = on_event.clone();
        tokio::spawn(async move {
            while let Some(event) = rx.recv().await {
                let _ = on_event.send(event);
            }
        })
    };
    let prompt = protocol::prompt_blocks(&text, history.as_deref(), fresh);
    let result = conn
        .call(
            "session/prompt",
            json!({"sessionId": agent_session.session_id, "prompt": prompt}),
            None,
        )
        .await;
    conn.end_turn().await;
    agent_session.touch();
    // The turn's sender is gone; the forwarder drains what is left and ends.
    let _ = forward.await;
    let result = result?;
    let stop_reason = result["stopReason"].as_str().unwrap_or("end_turn").to_owned();
    // Sent on the channel too: its messages and this command's answer travel
    // separately, and the chat must not end the reply before the last chunk.
    let _ = on_event.send(AcpEvent::Done { stop_reason: stop_reason.clone() });
    Ok(json!({ "stopReason": stop_reason }))
}

/// Ask conversation `key`'s agent to stop the running turn.
#[tauri::command]
pub async fn acp_cancel(key: String) -> Result<(), String> {
    mark_stopped(&key);
    let Some(s) = session::get(&key).await else { return Ok(()) };
    s.conn.cancel_permissions().await;
    s.conn.notify("session/cancel", json!({"sessionId": s.session_id})).await
}

/// Answer a permission question the agent asked; `option_id` = `None` declines.
#[tauri::command]
pub async fn acp_permission_reply(key: String, request_id: String, option_id: Option<String>) -> Result<bool, String> {
    match session::get(&key).await {
        Some(s) => Ok(s.conn.answer_permission(&request_id, option_id).await),
        None => Ok(false),
    }
}

/// The frontend's answer to a tool call it was handed (`AcpEvent::HostTool`).
#[tauri::command]
pub async fn acp_host_tool_reply(call_id: String, output: String, is_error: Option<bool>) -> Result<bool, String> {
    Ok(super::host_tools::reply(&call_id, !is_error.unwrap_or(false), output))
}

/// Stop conversation `key`'s agent (the conversation was deleted, or its
/// agent was changed).
#[tauri::command]
pub async fn acp_close(key: String) -> Result<(), String> {
    session::close(&key).await;
    super::host_tools::clear(&key).await;
    Ok(())
}

/// Start an agent, open a session, report what it says about itself, and stop
/// it: the settings page's "Test" button.
#[tauri::command]
pub async fn acp_probe<R: Runtime>(app: AppHandle<R>, agent: AgentConfig, cwd: Option<String>) -> Result<Value, String> {
    let cwd = working_folder(&app, cwd)?;
    let version = app.package_info().version.to_string();
    let (conn, init, pid, _child) = session::spawn(&agent, &cwd, &version).await?;
    let result = conn
        .call("session/new", json!({"cwd": cwd, "mcpServers": []}), Some(std::time::Duration::from_secs(180)))
        .await;
    // The set model is tried too, so a model the agent refuses shows up here.
    let selected = match &result {
        Ok(r) => match r["sessionId"].as_str() {
            Some(id) => Some(session::select_model(&conn, id, r, agent.model.as_deref()).await),
            None => None,
        },
        Err(_) => None,
    };
    if let Some(pid) = pid {
        let _ = tokio::task::spawn_blocking(move || tauri_plugin_agent_tools::tools::proc::kill_tree(pid)).await;
    }
    let result = result?;
    let (model, notice) = selected.unwrap_or_else(|| (protocol::session_model(&result), None));
    Ok(json!({
        "agentName": protocol::agent_name(&init),
        "model": model.model,
        "effort": model.effort,
        "models": protocol::model_choices(&result),
        "modelNotice": notice,
        "protocolVersion": init["protocolVersion"],
    }))
}
