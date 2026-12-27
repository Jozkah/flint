//! Jan as an MCP *server*: the built-in agent toolset offered to any other
//! agent that speaks MCP (Claude Code, Codex CLI, a custom orchestrator).
//!
//! This is the mirror of `core::mcp::helpers`, which consumes other people's
//! servers. Nothing here duplicates the tool layer: the advertised schemas come
//! from `tools::schema::builtin_tool_schemas()`, dispatch goes through
//! `tools::handlers::execute_builtin`, and the decision to run a call is made by
//! `tools::gate::resolve_decision` -- the same three functions the agent loop
//! uses. `tools::lookup()` stays the authority on capability and `path_args`.
//!
//! Tauri-free on purpose, so it compiles in the `cli` feature config and the
//! desktop one alike.
//!
//! An external caller is not a user standing at a permission prompt, so the two
//! answers the agent loop gets from a human are decided statically here:
//! anything the gate would prompt about is either pre-approved by an explicit
//! opt-in ([`ServedTools`]) or refused outright. Nothing ever blocks waiting for
//! an approval that cannot arrive.

use std::path::PathBuf;
use std::sync::Arc;

use rmcp::model::{
    CallToolRequestParams, CallToolResponse, CallToolResult, ContentBlock, Implementation,
    ListToolsResult, PaginatedRequestParams, ServerCapabilities, ServerConfig, Tool,
};
use rmcp::service::{RequestContext, RoleServer};
use rmcp::{ErrorData as McpError, ServerHandler};
use tauri_plugin_agent_tools::tools::gate::{
    resolve_decision, Decision, DenyReason, NetworkPolicy, PromptKind, SessionGrants,
};
use tauri_plugin_agent_tools::tools::handlers::{bash_result_failed, execute_builtin};
use tauri_plugin_agent_tools::tools::schema::{builtin_tool_schemas, name_confined_shell, search_tool_schemas};
use tauri_plugin_agent_tools::subject::Subject;
use tauri_plugin_agent_tools::tools::{lookup, ToolContext};

pub mod http;
pub mod stdio;

#[cfg(test)]
mod tests;

/// The longest foreground wait the tool contract advertises for `bash`.
///
/// MCP clients are external programs and are not guaranteed to validate calls
/// against the JSON Schema before sending them, so dispatch enforces the same
/// ceiling the desktop adapter and advertised schema use.
const MAX_BASH_TIMEOUT_SECS: u64 = 120;

fn invalid_tool_input(name: &str, args: &serde_json::Value) -> Option<String> {
    if name != "bash" {
        return None;
    }
    let timeout = args.get("timeout")?.as_u64()?;
    if timeout <= MAX_BASH_TIMEOUT_SECS {
        return None;
    }
    Some(format!(
        "bash timeout {timeout}s exceeds the {MAX_BASH_TIMEOUT_SECS}s foreground limit. \
         Use timeout <= {MAX_BASH_TIMEOUT_SECS}, or set background: true and omit timeout \
         for longer work. Do not retry with a larger timeout."
    ))
}

/// Which built-in tools this server offers.
///
/// The default is the read/search/memory/skill/web set. The two classes that can
/// change the machine -- `bash` and the mutating filesystem tools (`write`,
/// `edit`) -- are opt-in, because the caller is another program rather than a
/// user who can be asked. Opting one in *is* the approval: the gate's prompt for
/// it is then treated as granted, but only for a target inside the served root
/// (an escaping path still prompts, and a prompt is always a refusal here).
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ServedTools {
    /// Offer `write` and `edit`, confined to the served project root.
    pub allow_write: bool,
    /// Offer `bash`. Runs under the same OS confinement the agent's shell does.
    pub allow_exec: bool,
    /// Restrict the offering further to these names. Empty means "everything the
    /// two flags above permit"; a name the flags exclude is not re-admitted by
    /// listing it here.
    pub only: Vec<String>,
}

/// Tools a peer gets with no opt-in. Each one only reads, or writes into the
/// agent's own memory/skill store by sanitized name (never a project file).
///
/// This is an allowlist on purpose. Deciding by argument shape ("a `Write` tool
/// with no path argument is a workspace tool") let `apply_patch`, whose paths
/// sit inside the patch text, and `git`, whose effect sits in its arguments,
/// change project files with no opt-in. A built-in not named in one of these
/// lists is never served, so a new tool stays refused until someone decides it
/// is safe for a caller that cannot be asked. Host actions, `docker`, the
/// clipboard, the browser, messaging and the like are deliberately absent.
pub(crate) const READ_ONLY_SERVED: &[&str] = &[
    "read",
    "ls",
    "find",
    "grep",
    "memory_list",
    "memory_read",
    "memory_write",
    "skill_list",
    "skill_read",
    "skill_write",
    "web_search",
    "web_fetch",
    "git_inspect",
];

/// Added by `--allow-write`: everything that can change a project file or the
/// repository. The gate still confines each call to the served root.
pub(crate) const WRITE_SERVED: &[&str] = &["write", "edit", "apply_patch", "git"];

/// Added by `--allow-exec`.
pub(crate) const EXEC_SERVED: &[&str] = &["bash"];

impl ServedTools {
    /// Whether `name` is offered: by capability, from the fixed lists above.
    /// Unknown and unlisted names are refused.
    pub fn is_served(&self, name: &str) -> bool {
        if lookup(name).is_none() {
            return false;
        }
        if !self.only.is_empty() && !self.only.iter().any(|n| n == name) {
            return false;
        }
        READ_ONLY_SERVED.contains(&name)
            || (self.allow_write && WRITE_SERVED.contains(&name))
            || (self.allow_exec && EXEC_SERVED.contains(&name))
    }
}

/// Everything the served tools run against. One project root per server, fixed
/// at start: the containment an external caller gets is the containment the
/// agent gets, and it cannot be renegotiated mid-session.
#[derive(Debug, Clone)]
pub struct ServeOptions {
    /// The one project root the served tools are confined to.
    pub project_root: PathBuf,
    /// Where `memory/` and `skills/` live; normally
    /// `workspace::project_store(project_root)`.
    pub store_root: PathBuf,
    /// The `[skills].enabled` whitelist; empty means every skill.
    pub enabled_skills: Vec<String>,
    /// Let the sandboxed shell reach the network.
    pub allow_network: bool,
    /// `[tools].allow_domains`, as the agent loop's gate reads it.
    pub allow_domains: Vec<String>,
    /// `[tools].deny_domains`, as the agent loop's gate reads it.
    pub deny_domains: Vec<String>,
    /// Run `bash` under OS confinement. Left on unless the operator turns it off.
    pub sandbox: bool,
    /// Session scratch shared by the shell and the filesystem tools.
    pub scratch_root: Option<PathBuf>,
    /// Which tools are offered. See [`ServedTools`].
    pub served: ServedTools,
}

impl ServeOptions {
    /// Defaults for a project root: its co-located store, the read-only served
    /// set, sandbox on.
    pub fn new(project_root: PathBuf) -> Self {
        let store_root = tauri_plugin_agent_tools::workspace::project_store(&project_root);
        Self {
            project_root,
            store_root,
            enabled_skills: Vec::new(),
            allow_network: false,
            allow_domains: Vec::new(),
            deny_domains: Vec::new(),
            sandbox: true,
            scratch_root: None,
            served: ServedTools::default(),
        }
    }
}

/// The MCP server: Jan's built-in toolset behind a `ServerHandler`.
///
/// Cheap to clone (one `Arc`), which is what the Streamable HTTP transport needs
/// -- it builds a fresh handler per session from a factory.
#[derive(Debug, Clone)]
pub struct JanToolServer {
    opts: Arc<ServeOptions>,
}

impl JanToolServer {
    pub fn new(opts: ServeOptions) -> Self {
        Self {
            opts: Arc::new(opts),
        }
    }

    pub fn options(&self) -> &ServeOptions {
        &self.opts
    }

    /// The tools this server advertises, derived from the toolset's own schemas
    /// and filtered by [`ServedTools`]. There is no second copy of any schema:
    /// the OpenAI function entry's `parameters` object *is* the MCP
    /// `inputSchema`.
    ///
    /// `ls`/`find`/`grep` come from [`search_tool_schemas`] and are served even
    /// though a model is not offered them. The reason they are withheld from a
    /// model is that `bash` covers listing and searching, and `bash` is opt-in
    /// here -- so on the default read-only set, withholding them too would leave
    /// a peer able to read a file only if it already knew its name.
    pub fn tools(&self) -> Vec<Tool> {
        let mut builtins = builtin_tool_schemas();
        if self.opts.sandbox {
            name_confined_shell(&mut builtins);
        }
        builtins
            .into_iter()
            .chain(search_tool_schemas())
            .filter_map(|schema| {
                let function = schema.get("function")?;
                let name = function.get("name")?.as_str()?.to_string();
                if !self.opts.served.is_served(&name) {
                    return None;
                }
                let description = function
                    .get("description")
                    .and_then(|d| d.as_str())
                    .map(|d| d.to_string());
                let input_schema = function
                    .get("parameters")
                    .and_then(|p| p.as_object())
                    .cloned()
                    .unwrap_or_default();
                Some(Tool::new_with_raw(
                    name,
                    description.map(Into::into),
                    input_schema,
                ))
            })
            .collect()
    }

    /// The tool context a served call runs against.
    ///
    /// `confine_writes` is on and no read/write root is attached: unlike the CLI,
    /// which works *in* a project the user is sitting in, this caller only ever
    /// gets the one root it was started with.
    fn tool_context(&self) -> ToolContext<'_> {
        let mut ctx = ToolContext::new(
            &self.opts.project_root,
            &self.opts.store_root,
            &self.opts.enabled_skills,
        )
        .with_network(self.opts.allow_network)
        .with_sandbox(self.opts.sandbox)
        .with_confined_writes(true);
        if let Some(scratch) = self.opts.scratch_root.as_deref() {
            ctx = ctx.with_scratch_root(scratch);
        }
        ctx
    }

    /// Run one tool call, or explain why it was refused. The returned string is
    /// the tool result in the toolset's own convention: a failure starts with
    /// `ERROR`.
    ///
    /// Split out from [`ServerHandler::call_tool`] so the decision table is
    /// testable without a transport.
    pub async fn dispatch(
        &self,
        name: &str,
        args: &serde_json::Value,
    ) -> (String, Vec<ContentBlock>) {
        let Some(tool) = lookup(name) else {
            return (format!("ERROR: unknown tool '{name}'"), Vec::new());
        };
        if !self.opts.served.is_served(name) {
            return (
                format!(
                    "ERROR: tool '{name}' is not served by this Flint MCP server. \
                     Mutating filesystem tools and bash are opt-in."
                ),
                Vec::new(),
            );
        }
        if let Some(error) = invalid_tool_input(name, args) {
            return (format!("ERROR [invalid_input]: {error}"), Vec::new());
        }
        let decision = resolve_decision(
            tool,
            args,
            &self.opts.project_root,
            self.opts.scratch_root.as_deref(),
            // One served root; no separate read-only root is attached.
            &[],
            &Default::default(),
            &SessionGrants::default(),
            // The agent's own `.jan` state is never reachable as a path;
            // memory and skills are served through their own tools.
            true,
            &NetworkPolicy {
                allowed: self.opts.allow_network,
                allow_domains: self.opts.allow_domains.clone(),
                deny_domains: self.opts.deny_domains.clone(),
            },
            // An external MCP peer is the caller; it is judged as the main
            // agent, the subject an unqualified project rule already binds.
            &Subject::MainAgent,
        );
        match decision {
            Decision::Allow => {}
            Decision::HardDeny(DenyReason::Policy) => {
                return (format!("ERROR: tool '{name}' is denied by policy"), Vec::new())
            }
            // Every other refusal worded exactly as the agent loop words it.
            Decision::HardDeny(
                reason @ (DenyReason::Resource
                | DenyReason::DestructiveGit(_)
                | DenyReason::NetworkOff
                | DenyReason::Domain(_)
                | DenyReason::SecretFile(_)
                | DenyReason::GitInternals
                | DenyReason::ReadOnlyRoot
                | DenyReason::TooComplex),
            ) => {
                return (
                    crate::core::agent::r#loop::hard_deny_msg(
                        name,
                        reason,
                        &self.opts.project_root,
                    ),
                    Vec::new(),
                )
            }
            Decision::HardDeny(DenyReason::Hidden) => {
                return (
                    format!(
                        "ERROR: tool '{name}' was refused: the path is inside the agent's \
                         hidden .jan state. Use the memory_* and skill_* tools instead."
                    ),
                    Vec::new(),
                )
            }
            // An in-project write or a shell command: the opt-in that made the
            // tool servable is the approval, so run it. `is_served` already
            // refused the tool when the opt-in was absent.
            Decision::Prompt(PromptKind::Write) | Decision::Prompt(PromptKind::Exec) => {}
            // Escapes the served root. There is no one to ask, and the whole
            // point of a served root is that it holds, so refuse.
            // An `ask` rule wants a human every time; there is none here.
            Decision::Prompt(PromptKind::Ask | PromptKind::Secret) => {
                return (
                    format!(
                        "ERROR: tool '{name}' was refused: a project rule requires confirming \
                         this call, and an external caller cannot be asked."
                    ),
                    Vec::new(),
                );
            }
            Decision::Prompt(kind @ (PromptKind::ReadEscape | PromptKind::WriteEscape)) => {
                let what = match kind {
                    PromptKind::ReadEscape => "read",
                    _ => "write",
                };
                return (
                    format!(
                        "ERROR: tool '{name}' was refused: the path escapes the served project \
                         root, and an external caller cannot be asked to approve a {what} \
                         outside it."
                    ),
                    Vec::new(),
                );
            }
        }
        let ctx = self.tool_context();
        let (content, images) = execute_builtin(tool, args, &ctx).await;
        let blocks = images
            .unwrap_or_default()
            .iter()
            .filter_map(|part| image_block(&part.data_url))
            .collect();
        (content, blocks)
    }
}

#[cfg(test)]
#[tokio::test]
async fn oversized_bash_timeout_is_refused_before_execution() {
    let dir = tempfile::tempdir().expect("tempdir");
    let mut opts = ServeOptions::new(dir.path().to_path_buf());
    opts.sandbox = false;
    opts.served.allow_exec = true;
    let server = JanToolServer::new(opts);
    let (content, _) = server
        .dispatch(
            "bash",
            &serde_json::json!({
                "command": "this-command-must-never-run",
                "timeout": MAX_BASH_TIMEOUT_SECS + 1,
            }),
        )
        .await;
    assert!(content.starts_with("ERROR [invalid_input]"), "{content}");
    assert!(content.contains("120s foreground limit"), "{content}");
    assert!(content.contains("background: true"), "{content}");
}

/// Split a `data:<mime>;base64,<payload>` URL into an MCP image block. Returns
/// `None` for anything that is not one, so a malformed part is dropped rather
/// than sent as a broken block.
fn image_block(data_url: &str) -> Option<ContentBlock> {
    let rest = data_url.strip_prefix("data:")?;
    let (mime, payload) = rest.split_once(";base64,")?;
    Some(ContentBlock::image(payload.to_string(), mime.to_string()))
}

impl ServerHandler for JanToolServer {
    fn get_info(&self) -> ServerConfig {
        ServerConfig::new(ServerCapabilities::builder().enable_tools().build())
            .with_server_info(Implementation::new("jan", env!("CARGO_PKG_VERSION")))
            .with_instructions(
                "Flint's built-in agent tools, confined to one project root. Filesystem paths \
                 are resolved against that root and a path escaping it is refused. Tools that \
                 would need an interactive approval return an error instead of blocking.",
            )
    }

    async fn list_tools(
        &self,
        _request: Option<PaginatedRequestParams>,
        _context: RequestContext<RoleServer>,
    ) -> Result<ListToolsResult, McpError> {
        Ok(ListToolsResult::with_all_items(self.tools()))
    }

    async fn call_tool(
        &self,
        request: CallToolRequestParams,
        _context: RequestContext<RoleServer>,
    ) -> Result<CallToolResponse, McpError> {
        let args = serde_json::Value::Object(request.arguments.unwrap_or_default());
        let (content, mut blocks) = self.dispatch(&request.name, &args).await;
        // Same two clauses the agent loop uses. `bash` reports a non-zero exit
        // as an `[exit N]` trailer rather than an `ERROR` prefix, so the prefix
        // alone would tell a peer that a command which exited 3 succeeded.
        let is_error = content.starts_with("ERROR")
            || (request.name == "bash" && bash_result_failed(&content));
        blocks.insert(0, ContentBlock::text(content));
        let result = if is_error {
            CallToolResult::error(blocks)
        } else {
            CallToolResult::success(blocks)
        };
        Ok(result.into())
    }

    fn get_tool(&self, name: &str) -> Option<Tool> {
        self.tools().into_iter().find(|t| t.name == name)
    }
}
