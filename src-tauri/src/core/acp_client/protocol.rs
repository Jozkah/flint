//! The pure half of the ACP client: JSON in, JSON out, no processes.
//!
//! Flint is the *client* here: it launches an external agent (Claude Code,
//! OpenCode, ...) over stdio and drives it with `initialize`, `session/new`
//! and `session/prompt`. The agent's `session/update` notifications become
//! [`AcpEvent`]s the chat turns into message parts. (The opposite direction,
//! Flint as an ACP agent for an editor, lives in `core::cli::acp`.)

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

/// The ACP version this client speaks.
pub const PROTOCOL_VERSION: u32 = 1;

/// One registered agent, as the settings page saves it.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct AgentConfig {
    pub command: String,
    #[serde(default)]
    pub args: Vec<String>,
    #[serde(default)]
    pub env: Vec<EnvVar>,
    /// The model the agent should use, by the value it advertises. Missing =
    /// whatever the agent picks itself.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub model: Option<String>,
}

#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct EnvVar {
    pub name: String,
    pub value: String,
}

/// What the chat is told while a prompt runs.
#[derive(Clone, Debug, Serialize, PartialEq)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum AcpEvent {
    /// The session the prompt runs in, and what the agent reports about it.
    Session {
        #[serde(rename = "sessionId")]
        session_id: String,
        /// True when the session was created for this prompt.
        fresh: bool,
        #[serde(rename = "agentName", skip_serializing_if = "Option::is_none")]
        agent_name: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        model: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        effort: Option<String>,
    },
    Text { text: String },
    Thought { text: String },
    ToolCall {
        id: String,
        title: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        kind: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        status: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        input: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        output: Option<String>,
    },
    ToolCallUpdate {
        id: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        title: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        status: Option<String>,
        #[serde(skip_serializing_if = "Option::is_none")]
        input: Option<Value>,
        #[serde(skip_serializing_if = "Option::is_none")]
        output: Option<String>,
    },
    Plan { entries: Vec<PlanEntry> },
    /// The agent asks before running a tool; answered with
    /// `acp_permission_reply`.
    Permission {
        #[serde(rename = "requestId")]
        request_id: String,
        /// The tool call the question is about, when the agent names one.
        #[serde(rename = "toolCallId", skip_serializing_if = "Option::is_none")]
        tool_call_id: Option<String>,
        title: String,
        #[serde(skip_serializing_if = "Option::is_none")]
        input: Option<Value>,
        options: Vec<PermissionOption>,
    },
    /// Something the person should know that is not part of the reply, such as
    /// an MCP server that could not be passed on.
    Notice { message: String },
    /// The agent called one of the tools the prompt brought
    /// (`host_tools`); the frontend runs it and answers with
    /// `acp_host_tool_reply`.
    HostTool {
        #[serde(rename = "callId")]
        call_id: String,
        name: String,
        input: Value,
    },
    /// The turn ended; always the last event of a prompt that got an answer.
    Done {
        #[serde(rename = "stopReason")]
        stop_reason: String,
    },
}

#[derive(Clone, Debug, Serialize, PartialEq)]
pub struct PlanEntry {
    pub content: String,
    pub status: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PermissionOption {
    pub option_id: String,
    pub name: String,
    pub kind: String,
}

/// What the agent reports about the session's model and reasoning effort.
#[derive(Clone, Debug, Default, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct SessionModel {
    pub model: Option<String>,
    pub effort: Option<String>,
}

pub fn request(id: u64, method: &str, params: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "method": method, "params": params})
}

pub fn notification(method: &str, params: Value) -> Value {
    json!({"jsonrpc": "2.0", "method": method, "params": params})
}

pub fn response(id: &Value, result: Value) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "result": result})
}

pub fn error_response(id: &Value, code: i32, message: &str) -> Value {
    json!({"jsonrpc": "2.0", "id": id, "error": {"code": code, "message": message}})
}

/// `initialize` params. Flint offers no `fs` or `terminal` methods: the agent
/// works on the folder with its own tools, under its own permission prompts.
pub fn initialize_params(version: &str) -> Value {
    json!({
        "protocolVersion": PROTOCOL_VERSION,
        "clientCapabilities": {
            "fs": {"readTextFile": false, "writeTextFile": false},
            "terminal": false,
        },
        "clientInfo": {"name": "flint", "title": "Flint", "version": version},
    })
}

/// Whether the agent accepts `http` / `sse` MCP servers, from its
/// `initialize` result.
#[derive(Clone, Copy, Debug, Default, PartialEq)]
pub struct McpCapabilities {
    pub http: bool,
    pub sse: bool,
}

pub fn mcp_capabilities(init: &Value) -> McpCapabilities {
    let caps = &init["agentCapabilities"]["mcpCapabilities"];
    McpCapabilities {
        http: caps["http"].as_bool().unwrap_or(false),
        sse: caps["sse"].as_bool().unwrap_or(false),
    }
}

pub fn agent_name(init: &Value) -> Option<String> {
    let info = &init["agentInfo"];
    info["title"]
        .as_str()
        .or_else(|| info["name"].as_str())
        .filter(|s| !s.trim().is_empty())
        .map(str::to_owned)
}

/// The display name of a select option's current value.
fn current_option_name(option: &Value) -> Option<String> {
    let current = option["currentValue"].as_str()?;
    let mut flat: Vec<&Value> = Vec::new();
    for item in option["options"].as_array().map(Vec::as_slice).unwrap_or_default() {
        match item["options"].as_array() {
            Some(group) => flat.extend(group.iter()),
            None => flat.push(item),
        }
    }
    let name = flat
        .iter()
        .find(|o| o["value"].as_str() == Some(current))
        .and_then(|o| o["name"].as_str())
        .unwrap_or(current);
    Some(name.to_owned())
}

/// The model and effort a session reports, from a `session/new` result, a
/// `config_option_update`, or a `session/set_config_option` result.
///
/// Config options (`category: "model"` / `"thought_level"`) win; the older
/// `models: {currentModelId, availableModels}` shape some agents still send
/// fills the model when there is no such option.
pub fn session_model(result: &Value) -> SessionModel {
    let mut out = SessionModel::default();
    for option in result["configOptions"].as_array().map(Vec::as_slice).unwrap_or_default() {
        match option["category"].as_str() {
            Some("model") if out.model.is_none() => out.model = current_option_name(option),
            Some("thought_level") if out.effort.is_none() => out.effort = current_option_name(option),
            _ => {}
        }
    }
    if out.model.is_none() {
        let models = &result["models"];
        if let Some(current) = models["currentModelId"].as_str() {
            let name = models["availableModels"]
                .as_array()
                .and_then(|list| list.iter().find(|m| m["modelId"].as_str() == Some(current)))
                .and_then(|m| m["name"].as_str())
                .unwrap_or(current);
            out.model = Some(name.to_owned());
        }
    }
    out
}

/// A model the agent offers: the value to ask for and its display name.
#[derive(Clone, Debug, PartialEq, Serialize)]
pub struct ModelChoice {
    pub value: String,
    pub name: String,
}

/// The `category: "model"` config option of a session result, if any.
fn model_option(result: &Value) -> Option<&Value> {
    result["configOptions"]
        .as_array()?
        .iter()
        .find(|o| o["category"].as_str() == Some("model"))
}

/// The models a session offers, from its model config option, else from the
/// older `models.availableModels` list.
pub fn model_choices(result: &Value) -> Vec<ModelChoice> {
    if let Some(option) = model_option(result) {
        let mut out = Vec::new();
        for item in option["options"].as_array().map(Vec::as_slice).unwrap_or_default() {
            let group = item["options"].as_array().map(|g| g.iter().collect::<Vec<_>>()).unwrap_or_else(|| vec![item]);
            for o in group {
                if let Some(value) = o["value"].as_str() {
                    let name = o["name"].as_str().unwrap_or(value).to_owned();
                    out.push(ModelChoice { value: value.to_owned(), name });
                }
            }
        }
        return out;
    }
    result["models"]["availableModels"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter_map(|m| {
            let value = m["modelId"].as_str()?;
            Some(ModelChoice { value: value.to_owned(), name: m["name"].as_str().unwrap_or(value).to_owned() })
        })
        .collect()
}

/// The model id the session runs now (the advertised value, not its name).
pub fn current_model_value(result: &Value) -> Option<String> {
    match model_option(result) {
        Some(option) => option["currentValue"].as_str().map(str::to_owned),
        None => result["models"]["currentModelId"].as_str().map(str::to_owned),
    }
}

/// The request that switches session `session_id` to model `wanted`: the
/// model config option when the agent has one, else the older
/// `session/set_model`. `None` when the session already runs `wanted` or the
/// agent offers no way to choose.
pub fn set_model_request(result: &Value, session_id: &str, wanted: &str) -> Option<(&'static str, Value)> {
    if current_model_value(result).as_deref() == Some(wanted) {
        return None;
    }
    if let Some(option) = model_option(result) {
        let config_id = option["id"].as_str()?;
        return Some((
            "session/set_config_option",
            json!({"sessionId": session_id, "configId": config_id, "value": wanted}),
        ));
    }
    result["models"].is_object().then(|| {
        ("session/set_model", json!({"sessionId": session_id, "modelId": wanted}))
    })
}

/// The text of a content block, or of a tool call's `content` list. Diffs
/// become a short `path` line; terminals and other kinds are skipped.
pub fn content_text(content: &Value) -> Option<String> {
    if let Some(list) = content.as_array() {
        let parts: Vec<String> = list.iter().filter_map(content_text).collect();
        return (!parts.is_empty()).then(|| parts.join("\n"));
    }
    match content["type"].as_str()? {
        "text" => content["text"].as_str().map(str::to_owned),
        "content" => content_text(&content["content"]),
        "diff" => content["path"].as_str().map(|p| format!("Edited {p}")),
        "resource_link" => content["uri"].as_str().map(str::to_owned),
        "resource" => content["resource"]["text"]
            .as_str()
            .or_else(|| content["resource"]["uri"].as_str())
            .map(str::to_owned),
        _ => None,
    }
}

fn string_field(value: &Value, key: &str) -> Option<String> {
    value[key].as_str().map(str::to_owned)
}

fn present(value: &Value, key: &str) -> Option<Value> {
    value.get(key).filter(|v| !v.is_null()).cloned()
}

/// A tool call's output: its `content` text, else its `rawOutput`.
fn tool_output(update: &Value) -> Option<String> {
    content_text(&update["content"]).or_else(|| {
        present(update, "rawOutput").map(|raw| match raw {
            Value::String(s) => s,
            other => other.to_string(),
        })
    })
}

/// One `session/update` notification's `update` as chat events. Updates the
/// chat does not show (commands list, mode changes, usage) map to nothing.
pub fn map_update(update: &Value) -> Vec<AcpEvent> {
    let kind = update["sessionUpdate"].as_str().unwrap_or_default();
    match kind {
        "agent_message_chunk" => content_text(&update["content"])
            .map(|text| vec![AcpEvent::Text { text }])
            .unwrap_or_default(),
        "agent_thought_chunk" => content_text(&update["content"])
            .map(|text| vec![AcpEvent::Thought { text }])
            .unwrap_or_default(),
        "tool_call" => {
            let Some(id) = string_field(update, "toolCallId") else { return Vec::new() };
            vec![AcpEvent::ToolCall {
                id,
                title: string_field(update, "title").unwrap_or_else(|| "Tool".to_owned()),
                kind: string_field(update, "kind"),
                status: string_field(update, "status"),
                input: present(update, "rawInput"),
                output: tool_output(update),
            }]
        }
        "tool_call_update" => {
            let Some(id) = string_field(update, "toolCallId") else { return Vec::new() };
            vec![AcpEvent::ToolCallUpdate {
                id,
                title: string_field(update, "title"),
                status: string_field(update, "status"),
                input: present(update, "rawInput"),
                output: tool_output(update),
            }]
        }
        "plan" => {
            let entries = update["entries"]
                .as_array()
                .map(Vec::as_slice)
                .unwrap_or_default()
                .iter()
                .filter_map(|e| {
                    Some(PlanEntry {
                        content: e["content"].as_str()?.to_owned(),
                        status: e["status"].as_str().unwrap_or("pending").to_owned(),
                    })
                })
                .collect();
            vec![AcpEvent::Plan { entries }]
        }
        _ => Vec::new(),
    }
}

/// The options of a `session/request_permission` request.
pub fn permission_options(params: &Value) -> Vec<PermissionOption> {
    params["options"]
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter_map(|o| serde_json::from_value(o.clone()).ok())
        .collect()
}

/// The option to pick without asking: the first `allow_once`, else the first
/// `allow_always`. `None` when the agent offered no allowing option.
pub fn auto_allow(options: &[PermissionOption]) -> Option<String> {
    options
        .iter()
        .find(|o| o.kind == "allow_once")
        .or_else(|| options.iter().find(|o| o.kind == "allow_always"))
        .map(|o| o.option_id.clone())
}

/// The `session/request_permission` result for a choice; `None` = cancelled.
pub fn permission_outcome(option_id: Option<&str>) -> Value {
    match option_id {
        Some(id) => json!({"outcome": {"outcome": "selected", "optionId": id}}),
        None => json!({"outcome": {"outcome": "cancelled"}}),
    }
}

/// The prompt's content blocks: the earlier conversation, when the session is
/// new and the chat already had one, then the person's message.
pub fn prompt_blocks(text: &str, history: Option<&str>, fresh: bool) -> Vec<Value> {
    let mut blocks = Vec::new();
    if fresh {
        if let Some(h) = history.map(str::trim).filter(|h| !h.is_empty()) {
            blocks.push(json!({
                "type": "text",
                "text": format!("<conversation_so_far>\n{h}\n</conversation_so_far>\n\nContinue this conversation. The new message follows."),
            }));
        }
    }
    blocks.push(json!({"type": "text", "text": text}));
    blocks
}

/// One Flint MCP server config (already resolved and expanded) in ACP's
/// `mcpServers` shape. `Err` says why it cannot be passed on.
pub fn acp_mcp_server(name: &str, config: &Value, caps: McpCapabilities) -> Result<Value, String> {
    fn pairs(map: &Value) -> Vec<Value> {
        map.as_object()
            .map(|m| {
                m.iter()
                    .filter_map(|(k, v)| v.as_str().map(|v| json!({"name": k, "value": v})))
                    .collect()
            })
            .unwrap_or_default()
    }
    let transport = config["type"].as_str().unwrap_or("stdio");
    match transport {
        "http" | "sse" => {
            let url = config["url"].as_str().ok_or("it has no url")?;
            let allowed = if transport == "http" { caps.http } else { caps.sse };
            if !allowed {
                return Err(format!("the agent does not accept {transport} MCP servers"));
            }
            Ok(json!({"type": transport, "name": name, "url": url, "headers": pairs(&config["headers"])}))
        }
        _ => {
            let command = config["command"].as_str().filter(|c| !c.trim().is_empty()).ok_or("it has no command")?;
            let args: Vec<&str> = config["args"]
                .as_array()
                .map(|a| a.iter().filter_map(Value::as_str).filter(|s| !s.is_empty()).collect())
                .unwrap_or_default();
            Ok(json!({"name": name, "command": command, "args": args, "env": pairs(&config["env"])}))
        }
    }
}

/// The agent's `-32000` (auth_required) error, or another, as text.
pub fn rpc_error_text(error: &Value) -> String {
    let message = error["message"].as_str().unwrap_or("unknown error");
    match error["code"].as_i64() {
        Some(-32000) => format!(
            "The agent needs you to sign in first ({message}). Run the agent once in a terminal and log in."
        ),
        Some(code) => format!("{message} (code {code})"),
        None => message.to_owned(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn initialize_offers_no_client_methods() {
        let p = initialize_params("1.0.0");
        assert_eq!(p["protocolVersion"], 1);
        assert_eq!(p["clientCapabilities"]["terminal"], false);
        assert_eq!(p["clientCapabilities"]["fs"]["readTextFile"], false);
        assert_eq!(p["clientInfo"]["name"], "flint");
    }

    #[test]
    fn reads_agent_name_and_mcp_caps() {
        let init = json!({"agentInfo": {"name": "claude-code-acp", "title": "Claude Code"},
            "agentCapabilities": {"mcpCapabilities": {"http": true}}});
        assert_eq!(agent_name(&init).as_deref(), Some("Claude Code"));
        assert_eq!(mcp_capabilities(&init), McpCapabilities { http: true, sse: false });
        assert_eq!(mcp_capabilities(&json!({})), McpCapabilities::default());
    }

    #[test]
    fn model_and_effort_come_from_config_options() {
        let result = json!({"sessionId": "s", "configOptions": [
            {"id": "model", "category": "model", "type": "select", "currentValue": "sonnet",
             "options": [{"value": "opus", "name": "Opus"}, {"value": "sonnet", "name": "Sonnet"}]},
            {"id": "effort", "category": "thought_level", "type": "select", "currentValue": "high",
             "options": [{"group": "g", "name": "G", "options": [{"value": "high", "name": "high"}]}]}
        ]});
        assert_eq!(
            session_model(&result),
            SessionModel { model: Some("Sonnet".into()), effort: Some("high".into()) }
        );
    }

    #[test]
    fn model_falls_back_to_the_models_field() {
        let result = json!({"models": {"currentModelId": "default",
            "availableModels": [{"modelId": "default", "name": "Default (Sonnet)"}]}});
        assert_eq!(session_model(&result).model.as_deref(), Some("Default (Sonnet)"));
        assert_eq!(session_model(&json!({})), SessionModel::default());
    }

    #[test]
    fn model_choices_and_switch_request_use_the_config_option() {
        let result = json!({"configOptions": [
            {"id": "model", "category": "model", "type": "select", "currentValue": "a/one",
             "options": [{"value": "a/one", "name": "A / One"},
                         {"group": "g", "name": "G", "options": [{"value": "b/two", "name": "B / Two"}]}]}
        ]});
        let values: Vec<_> = model_choices(&result).into_iter().map(|c| c.value).collect();
        assert_eq!(values, vec!["a/one", "b/two"]);
        assert_eq!(current_model_value(&result).as_deref(), Some("a/one"));
        assert_eq!(set_model_request(&result, "s", "a/one"), None);
        assert_eq!(
            set_model_request(&result, "s", "b/two"),
            Some(("session/set_config_option", json!({"sessionId": "s", "configId": "model", "value": "b/two"})))
        );
    }

    #[test]
    fn switch_request_falls_back_to_set_model() {
        let result = json!({"models": {"currentModelId": "default",
            "availableModels": [{"modelId": "default", "name": "Default"}, {"modelId": "opus"}]}});
        assert_eq!(model_choices(&result)[1], ModelChoice { value: "opus".into(), name: "opus".into() });
        assert_eq!(
            set_model_request(&result, "s", "opus"),
            Some(("session/set_model", json!({"sessionId": "s", "modelId": "opus"})))
        );
        assert_eq!(set_model_request(&json!({}), "s", "opus"), None);
    }

    #[test]
    fn message_and_thought_chunks_map_to_text() {
        let text = json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hi"}});
        assert_eq!(map_update(&text), vec![AcpEvent::Text { text: "hi".into() }]);
        let thought = json!({"sessionUpdate": "agent_thought_chunk", "content": {"type": "text", "text": "hm"}});
        assert_eq!(map_update(&thought), vec![AcpEvent::Thought { text: "hm".into() }]);
        let image = json!({"sessionUpdate": "agent_message_chunk", "content": {"type": "image", "data": ""}});
        assert!(map_update(&image).is_empty());
    }

    #[test]
    fn tool_calls_and_updates_map() {
        let call = json!({"sessionUpdate": "tool_call", "toolCallId": "t1", "title": "Read file",
            "kind": "read", "status": "pending", "rawInput": {"path": "/a"}});
        assert_eq!(
            map_update(&call),
            vec![AcpEvent::ToolCall {
                id: "t1".into(),
                title: "Read file".into(),
                kind: Some("read".into()),
                status: Some("pending".into()),
                input: Some(json!({"path": "/a"})),
                output: None,
            }]
        );
        let update = json!({"sessionUpdate": "tool_call_update", "toolCallId": "t1", "status": "completed",
            "content": [{"type": "content", "content": {"type": "text", "text": "body"}},
                        {"type": "diff", "path": "/a", "newText": "x"}]});
        assert_eq!(
            map_update(&update),
            vec![AcpEvent::ToolCallUpdate {
                id: "t1".into(),
                title: None,
                status: Some("completed".into()),
                input: None,
                output: Some("body\nEdited /a".into()),
            }]
        );
        let raw = json!({"sessionUpdate": "tool_call_update", "toolCallId": "t1", "rawOutput": {"ok": true}});
        assert!(matches!(&map_update(&raw)[0], AcpEvent::ToolCallUpdate { output: Some(o), .. } if o == "{\"ok\":true}"));
    }

    #[test]
    fn plan_maps_and_unknown_updates_are_ignored() {
        let plan = json!({"sessionUpdate": "plan", "entries": [
            {"content": "a", "priority": "high", "status": "in_progress"}]});
        assert_eq!(
            map_update(&plan),
            vec![AcpEvent::Plan { entries: vec![PlanEntry { content: "a".into(), status: "in_progress".into() }] }]
        );
        assert!(map_update(&json!({"sessionUpdate": "available_commands_update"})).is_empty());
    }

    #[test]
    fn auto_allow_prefers_allow_once() {
        let options = permission_options(&json!({"options": [
            {"optionId": "r", "name": "Reject", "kind": "reject_once"},
            {"optionId": "always", "name": "Always", "kind": "allow_always"},
            {"optionId": "once", "name": "Once", "kind": "allow_once"}]}));
        assert_eq!(options.len(), 3);
        assert_eq!(auto_allow(&options).as_deref(), Some("once"));
        assert_eq!(auto_allow(&options[..2]).as_deref(), Some("always"));
        assert_eq!(auto_allow(&options[..1]), None);
        assert_eq!(permission_outcome(Some("once"))["outcome"]["optionId"], "once");
        assert_eq!(permission_outcome(None)["outcome"]["outcome"], "cancelled");
    }

    #[test]
    fn history_goes_first_only_in_a_fresh_session() {
        assert_eq!(prompt_blocks("hi", Some("user: a"), false).len(), 1);
        let blocks = prompt_blocks("hi", Some("user: a"), true);
        assert_eq!(blocks.len(), 2);
        assert!(blocks[0]["text"].as_str().unwrap().contains("user: a"));
        assert_eq!(blocks[1]["text"], "hi");
        assert_eq!(prompt_blocks("hi", Some("  "), true).len(), 1);
    }

    #[test]
    fn mcp_servers_map_to_acp_shapes() {
        let caps = McpCapabilities { http: true, sse: false };
        let stdio = json!({"command": "/bin/node", "args": ["a", ""], "env": {"K": "v"}});
        assert_eq!(
            acp_mcp_server("fs", &stdio, caps).unwrap(),
            json!({"name": "fs", "command": "/bin/node", "args": ["a"], "env": [{"name": "K", "value": "v"}]})
        );
        let http = json!({"type": "http", "url": "https://x/mcp", "headers": {"A": "b"}});
        assert_eq!(
            acp_mcp_server("web", &http, caps).unwrap(),
            json!({"type": "http", "name": "web", "url": "https://x/mcp", "headers": [{"name": "A", "value": "b"}]})
        );
        let sse = json!({"type": "sse", "url": "https://x/sse"});
        assert!(acp_mcp_server("old", &sse, caps).unwrap_err().contains("sse"));
        assert!(acp_mcp_server("bad", &json!({}), caps).is_err());
    }

    #[test]
    fn auth_required_error_says_to_sign_in() {
        assert!(rpc_error_text(&json!({"code": -32000, "message": "Authentication required"})).contains("sign in"));
        assert_eq!(rpc_error_text(&json!({"code": -32603, "message": "boom"})), "boom (code -32603)");
    }
}
