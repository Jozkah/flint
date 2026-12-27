//! Flint's own tools for an external agent, served over MCP.
//!
//! An agent that has its own tools still cannot reach what only Flint has, such
//! as Studio's image engine. When an agent is set to get Flint's tools, its
//! `session/new` carries one more MCP server: this one, on loopback behind a
//! bearer token (`core::mcp::server::http`), started the first time it is
//! needed and kept for the rest of the run.
//!
//! The tools reuse the code paths Flint's own API uses (`generate_image` is
//! `/v1/images/generations`), so an agent can do no more than a local API
//! client: it uses the image model that is already loaded and never loads one.

use base64::Engine as _;
use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
    ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData as McpError, ServerHandler};
use serde_json::{json, Map, Value};
use tokio::sync::OnceCell;

use super::protocol::McpCapabilities;
use crate::core::mcp::server::http::{bind_handler, BoundServer};
use crate::core::server::images_route;

/// The MCP server name the agent sees.
pub const SERVER_NAME: &str = "flint";

const GENERATE_IMAGE: &str = "generate_image";

#[derive(Debug, Clone, Default)]
pub struct FlintAgentTools;

impl FlintAgentTools {
    pub fn tools() -> Vec<Tool> {
        let schema = json!({
            "type": "object",
            "properties": {
                "prompt": { "type": "string", "description": "What the image should show." },
                "negative_prompt": { "type": "string", "description": "What the image should not show." },
                "size": { "type": "string", "description": "WIDTHxHEIGHT, such as 1024x1024, or auto for the model's own size." },
                "n": { "type": "integer", "minimum": 1, "maximum": 4, "description": "How many images, 1 to 4." },
                "seed": { "type": "integer", "minimum": 0, "description": "A seed, to make the same image again." }
            },
            "required": ["prompt"],
            "additionalProperties": false
        });
        let Value::Object(schema) = schema else { unreachable!() };
        vec![Tool::new_with_raw(
            GENERATE_IMAGE,
            Some(
                "Make images with the image model loaded in Flint Studio. The images are saved to \
                 Flint's gallery; the result gives each file's path, so you can copy one into the \
                 project. Fails if no image model is loaded: ask the user to load one in Studio."
                    .into(),
            ),
            schema,
        )]
    }

    /// Run one call: its text, then any images.
    pub async fn call(name: &str, args: Map<String, Value>) -> (bool, Vec<ContentBlock>) {
        if name != GENERATE_IMAGE {
            return (false, vec![ContentBlock::text(format!("ERROR: Flint has no tool named {name}."))]);
        }
        let parsed = match images_route::parse_request(&Value::Object(args)) {
            Ok(parsed) => parsed,
            Err(e) => return (false, vec![ContentBlock::text(format!("ERROR: {}", e.message))]),
        };
        match images_route::generate_parsed(parsed).await {
            Ok(generated) => {
                let mut blocks = vec![ContentBlock::text(generated_text(&generated.paths, generated.seed))];
                for path in &generated.paths {
                    if let Ok(bytes) = tokio::fs::read(path).await {
                        blocks.push(ContentBlock::image(
                            base64::engine::general_purpose::STANDARD.encode(bytes),
                            mime_of(path).to_string(),
                        ));
                    }
                }
                (true, blocks)
            }
            Err(e) => (false, vec![ContentBlock::text(format!("ERROR: {}", e.message))]),
        }
    }
}

/// What a finished call says: where each image was saved and the seed used.
pub fn generated_text(paths: &[String], seed: u32) -> String {
    let mut text = format!(
        "Made {} image{} (seed {seed}), saved to Flint's gallery:",
        paths.len(),
        if paths.len() == 1 { "" } else { "s" }
    );
    for path in paths {
        text.push_str("\n- ");
        text.push_str(path);
    }
    text
}

pub fn mime_of(path: &str) -> &'static str {
    let lower = path.to_ascii_lowercase();
    if lower.ends_with(".jpg") || lower.ends_with(".jpeg") {
        "image/jpeg"
    } else if lower.ends_with(".webp") {
        "image/webp"
    } else {
        "image/png"
    }
}

impl ServerHandler for FlintAgentTools {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("flint", env!("CARGO_PKG_VERSION")))
            .with_instructions("Tools that only Flint has, such as making images with Flint Studio's image model.")
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult::with_all_items(Self::tools()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let (ok, blocks) = Self::call(&request.name, request.arguments.unwrap_or_default()).await;
        let result = if ok { CallToolResult::success(blocks) } else { CallToolResult::error(blocks) };
        Ok(result.into())
    }

    fn get_tool(&self, name: &str) -> Option<Tool> {
        Self::tools().into_iter().find(|t| t.name == name)
    }
}

static SERVER: OnceCell<BoundServer> = OnceCell::const_new();

/// The running server, started on first use.
pub async fn ensure_server() -> Result<&'static BoundServer, String> {
    SERVER
        .get_or_try_init(|| async {
            let (bound, serve) = bind_handler(FlintAgentTools, 0, None).await?;
            tauri::async_runtime::spawn(serve);
            Ok::<_, String>(bound)
        })
        .await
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

/// Add Flint's server to what the agent is given, or say why it was left out.
pub fn add_to(
    servers: &mut Vec<Value>,
    notes: &mut Vec<String>,
    server: Result<&BoundServer, &str>,
    caps: McpCapabilities,
) {
    match server {
        Err(e) => notes.push(format!("Flint's own tools could not be started for the agent: {e}")),
        Ok(_) if !caps.http => notes.push(
            "The agent does not accept http MCP servers, so it cannot use Flint's own tools.".to_owned(),
        ),
        Ok(server) => servers.push(acp_entry(server)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn offers_generate_image_with_a_required_prompt() {
        let tools = FlintAgentTools::tools();
        assert_eq!(tools.len(), 1);
        assert_eq!(tools[0].name, GENERATE_IMAGE);
        assert_eq!(tools[0].input_schema["required"], json!(["prompt"]));
    }

    #[tokio::test]
    async fn refuses_an_unknown_tool_and_a_bad_request_without_generating() {
        let (ok, blocks) = FlintAgentTools::call("delete_everything", Map::new()).await;
        assert!(!ok);
        assert!(format!("{blocks:?}").contains("no tool named delete_everything"));
        let (ok, blocks) = FlintAgentTools::call(GENERATE_IMAGE, Map::new()).await;
        assert!(!ok);
        assert!(format!("{blocks:?}").contains("prompt is required"));
    }

    #[test]
    fn says_where_each_image_went() {
        assert_eq!(
            generated_text(&["/g/a.png".into(), "/g/b.png".into()], 7),
            "Made 2 images (seed 7), saved to Flint's gallery:\n- /g/a.png\n- /g/b.png"
        );
        assert_eq!(mime_of("/g/A.JPG"), "image/jpeg");
        assert_eq!(mime_of("/g/a.png"), "image/png");
    }

    #[test]
    fn points_the_agent_at_the_server_with_its_token() {
        let server = BoundServer { addr: "127.0.0.1:4567".parse().unwrap(), token: "t0k".into() };
        let entry = acp_entry(&server);
        assert_eq!(entry["type"], "http");
        assert_eq!(entry["name"], SERVER_NAME);
        assert_eq!(entry["url"], server.url());
        assert_eq!(entry["headers"], json!([{ "name": "Authorization", "value": "Bearer t0k" }]));
    }

    #[test]
    fn is_added_only_for_an_agent_that_takes_http_servers() {
        let server = BoundServer { addr: "127.0.0.1:4567".parse().unwrap(), token: "t".into() };
        let http = McpCapabilities { http: true, sse: false };
        let none = McpCapabilities { http: false, sse: false };
        let (mut servers, mut notes) = (vec![json!({"name": "other"})], Vec::new());
        add_to(&mut servers, &mut notes, Ok(&server), http);
        assert_eq!(servers.len(), 2);
        assert_eq!(servers[1]["name"], SERVER_NAME);
        assert!(notes.is_empty());
        let (mut servers, mut notes) = (Vec::new(), Vec::new());
        add_to(&mut servers, &mut notes, Ok(&server), none);
        assert!(servers.is_empty());
        assert!(notes[0].contains("does not accept http"));
        add_to(&mut servers, &mut notes, Err("port in use"), http);
        assert!(servers.is_empty());
        assert!(notes[1].contains("port in use"));
    }

    #[tokio::test]
    async fn the_server_lists_its_tools_behind_the_token() {
        let (bound, serve) = bind_handler(FlintAgentTools, 0, None).await.unwrap();
        tokio::spawn(serve);
        let client = reqwest::Client::new();
        let body = json!({"jsonrpc":"2.0","id":1,"method":"initialize","params":{
            "protocolVersion":"2025-03-26","capabilities":{},"clientInfo":{"name":"t","version":"1"}}});
        let refused = client.post(bound.url()).json(&body).send().await.unwrap();
        assert_eq!(refused.status(), 401);
        let ok = client
            .post(bound.url())
            .bearer_auth(&bound.token)
            .header("accept", "application/json, text/event-stream")
            .json(&body)
            .send()
            .await
            .unwrap();
        assert!(ok.status().is_success(), "{}", ok.status());
    }
}
