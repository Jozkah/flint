//! Tools the conversation's own surface runs for the agent, served over MCP.
//!
//! Some of Flint's tools live in the app's frontend, not here: the campaign
//! tools (`campaign_plan` and the rest) need the Cowork session they are
//! called from, its approval cards and its campaign runner. A Flint model
//! gets them through the Cowork run loop; an external agent runs its own
//! loop and only reaches tools over MCP.
//!
//! So a prompt can bring "host tools": their schemas come with `acp_prompt`,
//! this module serves them to the agent on a loopback MCP server of the
//! conversation's own (behind a bearer token), and a call is handed to the
//! frontend as an `AcpEvent::HostTool` on the running prompt's channel. The
//! frontend runs it and answers with `acp_host_tool_reply`. A call outside a
//! running prompt is refused: nothing is there to run it.

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, LazyLock, RwLock};
use std::time::Duration;

use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
    ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData as McpError, ServerHandler};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::sync::{oneshot, Mutex};

use super::protocol::{AcpEvent, McpCapabilities};
use super::session;
use crate::core::mcp::server::http::{bind_handler, BoundServer};

/// The MCP server name the agent sees.
pub const SERVER_NAME: &str = "flint_session";

/// How often a waiting call checks that its prompt is still running.
const TURN_CHECK: Duration = Duration::from_secs(1);

/// One tool as the frontend declares it.
#[derive(Clone, Debug, Default, Deserialize, Serialize, PartialEq)]
pub struct HostToolSpec {
    pub name: String,
    #[serde(default)]
    pub description: String,
    #[serde(default)]
    pub parameters: Value,
}

type Specs = Arc<RwLock<Vec<HostToolSpec>>>;

/// The handler of one conversation's server.
#[derive(Clone)]
pub struct HostTools {
    key: String,
    specs: Specs,
}

/// Each conversation's server and the tools it currently offers. A server is
/// kept once started, so the agent's MCP entry (and with it the agent's
/// fingerprint) stays the same from one message to the next.
static SERVERS: LazyLock<Mutex<HashMap<String, (BoundServer, Specs)>>> =
    LazyLock::new(|| Mutex::new(HashMap::new()));

/// Calls handed to the frontend, by call id.
type Waiting = std::sync::Mutex<HashMap<String, oneshot::Sender<(bool, String)>>>;

static PENDING: LazyLock<Waiting> = LazyLock::new(|| std::sync::Mutex::new(HashMap::new()));

static NEXT_CALL: AtomicU64 = AtomicU64::new(1);

fn to_tool(spec: &HostToolSpec) -> Tool {
    let schema = match &spec.parameters {
        Value::Object(map) if !map.is_empty() => map.clone(),
        _ => {
            let mut map = Map::new();
            map.insert("type".into(), json!("object"));
            map
        }
    };
    Tool::new_with_raw(
        spec.name.clone(),
        Some(spec.description.clone().into()),
        schema,
    )
}

impl HostTools {
    fn specs(&self) -> Vec<HostToolSpec> {
        self.specs.read().unwrap_or_else(|e| e.into_inner()).clone()
    }

    /// Hand one call to the frontend and wait for its answer.
    pub async fn call(&self, name: &str, args: Map<String, Value>) -> (bool, String) {
        if !self.specs().iter().any(|s| s.name == name) {
            return (
                false,
                format!("ERROR: this conversation has no tool named {name}."),
            );
        }
        let Some(agent) = session::get(&self.key).await else {
            return (
                false,
                "ERROR: the conversation this tool belongs to is not running.".into(),
            );
        };
        if !agent.conn.has_turn().await {
            return (
                false,
                "ERROR: this tool only runs while a message of its conversation is being answered."
                    .into(),
            );
        }
        let call_id = format!("host-{}", NEXT_CALL.fetch_add(1, Ordering::SeqCst));
        let (tx, mut rx) = oneshot::channel();
        PENDING
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .insert(call_id.clone(), tx);
        agent
            .conn
            .emit(AcpEvent::HostTool {
                call_id: call_id.clone(),
                name: name.to_owned(),
                input: Value::Object(args),
            })
            .await;
        // The frontend may take as long as a person takes to approve; give up
        // only when the prompt it was asked in has ended.
        loop {
            tokio::select! {
                answer = &mut rx => {
                    return answer.unwrap_or_else(|_| (false, "ERROR: the tool call was dropped.".into()));
                }
                _ = tokio::time::sleep(TURN_CHECK) => {
                    if !agent.conn.has_turn().await {
                        PENDING.lock().unwrap_or_else(|e| e.into_inner()).remove(&call_id);
                        return (false, "ERROR: the message ended before the tool finished.".into());
                    }
                }
            }
        }
    }
}

/// The frontend's answer to call `call_id`; false when nothing waits for it.
pub fn reply(call_id: &str, ok: bool, output: String) -> bool {
    match PENDING
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .remove(call_id)
    {
        Some(tx) => tx.send((ok, output)).is_ok(),
        None => false,
    }
}

impl ServerHandler for HostTools {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new(SERVER_NAME, env!("CARGO_PKG_VERSION")))
            .with_instructions("Tools of the Flint session you are working in, such as planning and running campaigns.")
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult::with_all_items(
            self.specs().iter().map(to_tool).collect(),
        ))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let (ok, text) = self
            .call(&request.name, request.arguments.unwrap_or_default())
            .await;
        let blocks = vec![ContentBlock::text(text)];
        let result = if ok {
            CallToolResult::success(blocks)
        } else {
            CallToolResult::error(blocks)
        };
        Ok(result.into())
    }

    fn get_tool(&self, name: &str) -> Option<Tool> {
        self.specs().iter().find(|s| s.name == name).map(to_tool)
    }
}

/// Conversation `key`'s server, started on first use, now offering `tools`.
pub async fn ensure_server(key: &str, tools: Vec<HostToolSpec>) -> Result<BoundServer, String> {
    let mut servers = SERVERS.lock().await;
    if let Some((bound, specs)) = servers.get(key) {
        *specs.write().unwrap_or_else(|e| e.into_inner()) = tools;
        return Ok(bound.clone());
    }
    let specs: Specs = Arc::new(RwLock::new(tools));
    let handler = HostTools {
        key: key.to_owned(),
        specs: specs.clone(),
    };
    let (bound, serve) = bind_handler(handler, 0, None).await?;
    tauri::async_runtime::spawn(serve);
    servers.insert(key.to_owned(), (bound.clone(), specs));
    Ok(bound)
}

/// Stop offering conversation `key`'s tools (its agent was closed).
pub async fn clear(key: &str) {
    if let Some((_, specs)) = SERVERS.lock().await.get(key) {
        specs.write().unwrap_or_else(|e| e.into_inner()).clear();
    }
}

/// The `mcpServers` entry that points an agent at `server`.
pub fn acp_entry(server: &BoundServer) -> Value {
    json!({
        "type": "http",
        "name": SERVER_NAME,
        "url": server.url(),
        "headers": [{ "name": "Authorization", "value": format!("Bearer {}", server.token) }],
    })
}

/// Add the conversation's server to what the agent is given, or say why not.
pub fn add_to(
    servers: &mut Vec<Value>,
    notes: &mut Vec<String>,
    server: Result<&BoundServer, &str>,
    caps: McpCapabilities,
) {
    match server {
        Err(e) => notes.push(format!("This session's own tools could not be started for the agent: {e}")),
        Ok(_) if !caps.http => notes.push(
            "The agent does not accept http MCP servers, so it cannot use this session's own tools (such as campaign_plan)."
                .to_owned(),
        ),
        Ok(server) => servers.push(acp_entry(server)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spec(name: &str) -> HostToolSpec {
        HostToolSpec {
            name: name.into(),
            description: "d".into(),
            parameters: json!({"type": "object", "properties": {"x": {"type": "string"}}}),
        }
    }

    #[test]
    fn a_spec_becomes_a_tool_with_its_schema() {
        let tool = to_tool(&spec("campaign_plan"));
        assert_eq!(tool.name, "campaign_plan");
        assert_eq!(tool.input_schema["properties"]["x"]["type"], "string");
        let bare = to_tool(&HostToolSpec {
            name: "t".into(),
            ..Default::default()
        });
        assert_eq!(bare.input_schema["type"], "object");
    }

    #[tokio::test]
    async fn a_call_is_refused_without_its_tool_or_a_running_message() {
        let tools = HostTools {
            key: "no-such-conversation".into(),
            specs: Arc::new(RwLock::new(vec![spec("a")])),
        };
        let (ok, text) = tools.call("b", Map::new()).await;
        assert!(!ok);
        assert!(text.contains("no tool named b"));
        let (ok, text) = tools.call("a", Map::new()).await;
        assert!(!ok);
        assert!(text.contains("not running"), "{text}");
    }

    #[test]
    fn a_reply_reaches_only_a_waiting_call() {
        let (tx, mut rx) = oneshot::channel();
        PENDING.lock().unwrap().insert("host-test".into(), tx);
        assert!(reply("host-test", true, "done".into()));
        assert_eq!(rx.try_recv().unwrap(), (true, "done".to_string()));
        assert!(!reply("host-test", true, "again".into()));
    }

    #[tokio::test]
    async fn a_conversation_keeps_its_server_and_takes_the_new_tools() {
        let a = ensure_server("host-tools-test", vec![spec("a")])
            .await
            .unwrap();
        let b = ensure_server("host-tools-test", vec![spec("b")])
            .await
            .unwrap();
        assert_eq!(a.url(), b.url());
        let servers = SERVERS.lock().await;
        let names: Vec<String> = servers["host-tools-test"]
            .1
            .read()
            .unwrap()
            .iter()
            .map(|s| s.name.clone())
            .collect();
        assert_eq!(names, ["b"]);
    }

    #[test]
    fn is_added_only_for_an_agent_that_takes_http_servers() {
        let server = BoundServer {
            addr: "127.0.0.1:4567".parse().unwrap(),
            token: "t".into(),
        };
        let http = McpCapabilities {
            http: true,
            sse: false,
        };
        let none = McpCapabilities {
            http: false,
            sse: false,
        };
        let (mut servers, mut notes) = (Vec::new(), Vec::new());
        add_to(&mut servers, &mut notes, Ok(&server), http);
        assert_eq!(servers[0]["name"], SERVER_NAME);
        add_to(&mut servers, &mut notes, Ok(&server), none);
        assert_eq!(servers.len(), 1);
        assert!(notes[0].contains("campaign_plan"));
    }
}
