//! The MCP servers Flint passes to an agent's `session/new`: the servers that
//! are switched on in Flint, with this chat's `{{var}}` values filled in and
//! `${VAR}` expanded, in ACP's shape.

use std::collections::HashMap;

use serde_json::{Map, Value};

use super::protocol::{acp_mcp_server, McpCapabilities};
use crate::core::mcp::{envexpand, session_vars};

/// The `mcpServers` list and a note for each server that was left out.
pub fn servers_for_agent(
    saved: &Map<String, Value>,
    vars: &HashMap<String, String>,
    caps: McpCapabilities,
) -> (Vec<Value>, Vec<String>) {
    let mut servers = Vec::new();
    let mut skipped = Vec::new();
    let mut names: Vec<&String> = saved.keys().collect();
    names.sort();
    for name in names {
        let config = &saved[name];
        if config.get("active").and_then(Value::as_bool) == Some(false) || session_vars::is_instance(name) {
            continue;
        }
        // A server a repository brought in runs only under Flint's own trust
        // gate; handing its command to another program would skip it.
        if config.get("janImported").and_then(Value::as_bool) == Some(true) {
            skipped.push(format!("MCP server '{name}' was imported from a repository and stays in Flint."));
            continue;
        }
        let resolved = match session_vars::resolve(config, vars) {
            Ok(c) => c,
            Err(missing) => {
                skipped.push(session_vars::missing_message(name, &missing));
                continue;
            }
        };
        let expanded = match envexpand::expand_config_for(name, &resolved, None) {
            Ok(c) => c,
            Err(e) => {
                skipped.push(e);
                continue;
            }
        };
        let mut expanded = expanded;
        if let Some(command) = expanded.get("command").and_then(Value::as_str) {
            let program = absolute_program(command);
            expanded["command"] = Value::String(program);
        }
        match acp_mcp_server(name, &expanded, caps) {
            Ok(server) => servers.push(server),
            Err(why) => skipped.push(format!("MCP server '{name}' was not passed to the agent: {why}.")),
        }
    }
    (servers, skipped)
}

/// ACP wants an absolute `command`; a bare name (`npx`, `uvx`) is looked up
/// on PATH (with PATHEXT on Windows). Unresolved names are passed as written.
pub fn absolute_program(command: &str) -> String {
    let path = std::path::Path::new(command);
    if path.is_absolute() {
        return command.to_owned();
    }
    if cfg!(windows) {
        let resolved = crate::core::mcp::launch::launchable_program(command);
        return resolved.to_string_lossy().into_owned();
    }
    if command.contains('/') {
        return command.to_owned();
    }
    std::env::var_os("PATH")
        .and_then(|p| std::env::split_paths(&p).map(|dir| dir.join(command)).find(|c| c.is_file()))
        .map(|p| p.to_string_lossy().into_owned())
        .unwrap_or_else(|| command.to_owned())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn saved(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn passes_active_servers_and_skips_switched_off_ones() {
        let s = saved(json!({
            "on": {"command": "/x/node", "args": ["srv"], "active": true},
            "off": {"command": "/x/node", "active": false},
            "on#vars-0123456789": {"command": "/x/node", "active": true},
        }));
        let (servers, skipped) = servers_for_agent(&s, &HashMap::new(), McpCapabilities::default());
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0]["name"], "on");
        assert!(skipped.is_empty());
    }

    #[test]
    fn fills_session_variables_and_skips_a_template_missing_one() {
        let s = saved(json!({
            "db": {"command": "/x/db", "args": ["--name", "{{project}}"], "active": true},
            "other": {"command": "/x/o", "env": {"K": "{{token}}"}, "active": true},
        }));
        let vars = HashMap::from([("project".to_owned(), "alpha".to_owned())]);
        let (servers, skipped) = servers_for_agent(&s, &vars, McpCapabilities::default());
        assert_eq!(servers.len(), 1);
        assert_eq!(servers[0]["args"], json!(["--name", "alpha"]));
        assert_eq!(skipped.len(), 1);
        assert!(skipped[0].contains("token"));
    }

    #[test]
    fn imported_and_unsupported_servers_are_reported() {
        let s = saved(json!({
            "repo": {"command": "/x/r", "janImported": true},
            "remote": {"type": "sse", "url": "https://h/sse"},
        }));
        let (servers, skipped) = servers_for_agent(&s, &HashMap::new(), McpCapabilities::default());
        assert!(servers.is_empty());
        assert_eq!(skipped.len(), 2);
    }

    #[test]
    fn absolute_commands_stay_as_written() {
        let abs = if cfg!(windows) { "C:\\tools\\x.exe" } else { "/usr/bin/x" };
        assert_eq!(absolute_program(abs), abs);
    }
}
