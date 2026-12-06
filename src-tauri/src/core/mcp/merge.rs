//! Three-way merge of MCP server lists (#118), Tauri-free so both the desktop
//! save and the web server's save use it.

use serde_json::{Map, Value};

/// Three-way merge of the server list. `base` is what the desktop last saw,
/// `ours` is what it wants to save, `disk` is the file as it is now.
/// A server the desktop did not touch (same in `ours` and `base`) takes the
/// disk version, including being absent because another writer removed it;
/// a server the desktop added, edited or removed takes the desktop's version;
/// a server only on disk (added elsewhere) is kept.
pub fn merge_mcp_servers(
    base: &Map<String, Value>,
    ours: &Map<String, Value>,
    disk: &Map<String, Value>,
) -> Map<String, Value> {
    let mut merged = Map::new();
    for (name, value) in ours {
        if base.get(name) == Some(value) {
            if let Some(on_disk) = disk.get(name) {
                merged.insert(name.clone(), on_disk.clone());
            }
        } else {
            merged.insert(name.clone(), value.clone());
        }
    }
    for (name, value) in disk {
        if merged.contains_key(name) || ours.contains_key(name) {
            continue;
        }
        if let Some(seen) = base.get(name) {
            // The desktop removed it: only honour that if the disk copy is the
            // one the desktop saw, otherwise another writer changed it since.
            // The renderer only ever saw it with its secrets masked.
            if seen == value || *seen == super::redact::redact_server(value) {
                continue;
            }
        }
        merged.insert(name.clone(), value.clone());
    }
    merged
}

#[cfg(test)]
mod tests {
    use super::merge_mcp_servers;
    use serde_json::{json, Map, Value};

    fn map(v: Value) -> Map<String, Value> {
        v.as_object().unwrap().clone()
    }

    #[test]
    fn a_stale_list_keeps_a_server_added_since_it_was_loaded() {
        // The renderer loaded {a}; Rival was added elsewhere since. Its next
        // save, with its own base, must not read Rival as deleted.
        let base = map(json!({"a": {"command": "x"}}));
        let ours = map(json!({"a": {"command": "x", "active": false}}));
        let disk = map(json!({
            "a": {"command": "x"},
            "RivalSearchMCP": {"type": "http", "url": "https://r.example/mcp"}
        }));
        let merged = merge_mcp_servers(&base, &ours, &disk);
        assert!(
            merged.contains_key("RivalSearchMCP"),
            "added server was dropped"
        );
        assert_eq!(merged["a"]["active"], json!(false));
    }

    #[test]
    fn deleting_a_server_with_a_secret_applies() {
        // The renderer saw the masked copy; the disk has the real secret.
        let disk = map(json!({"s": {"command": "x", "env": {"API_KEY": "real"}}}));
        let base = crate::core::mcp::redact::redact_mcp_servers(&disk);
        let ours = map(json!({}));
        let merged = merge_mcp_servers(&base, &ours, &disk);
        assert!(!merged.contains_key("s"), "deleted server came back");
    }
}
