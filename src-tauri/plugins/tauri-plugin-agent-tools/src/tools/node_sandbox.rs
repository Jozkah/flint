//! Node inside the Windows AppContainer.
//!
//! The container refuses three things Node cannot do without; which, and how they
//! are answered instead, is in `node_sandbox/addon.rs`, the add-on that `build.rs`
//! compiles. Every Node program in the container loads it first, by way of
//! `NODE_OPTIONS`, also the ones a package script or another program starts.

use std::hash::{Hash, Hasher};
use std::path::Path;

/// Empty when it could not be compiled: Node then does what it can without it.
const ADDON: &[u8] = include_bytes!(concat!(env!("OUT_DIR"), "/node-sandbox.node"));
const PRELOAD: &str = include_str!("node_sandbox/preload.cjs");

/// Lay the add-on into the container's own folder. Returns the option that has
/// Node load it, or `None` when it is not to be had.
pub(crate) fn option(home: &Path) -> Option<String> {
    if ADDON.is_empty() {
        return None;
    }
    // A folder for each version: a Node that still runs holds its copy open.
    let mut version = std::collections::hash_map::DefaultHasher::new();
    (ADDON, PRELOAD).hash(&mut version);
    let dir = home.join(".flint-node").join(format!("{:016x}", version.finish()));
    std::fs::create_dir_all(&dir).ok()?;
    let preload = dir.join("preload.cjs");
    for (file, content) in [(dir.join("node-sandbox.node"), ADDON), (preload.clone(), PRELOAD.as_bytes())] {
        // What runs in the container may write here, so it is looked at each time.
        if std::fs::read(&file).ok().as_deref() != Some(content) {
            std::fs::write(&file, content).ok()?;
        }
    }
    // In quotes a backslash is an escape to Node, so the slashes go the other way.
    Some(format!("--require \"{}\"", preload.to_string_lossy().replace('\\', "/")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_add_on_is_built_and_laid_out_anew_when_it_was_changed() {
        assert!(ADDON.starts_with(b"MZ"), "build.rs could not compile node_sandbox/addon.rs");
        let home = tempfile::tempdir().unwrap();
        let home = home.path().join("John Smith");
        let load = option(&home).unwrap();
        let file = load.strip_prefix("--require \"").and_then(|l| l.strip_suffix('"')).unwrap();
        assert!(!file.contains('\\') && file.contains("John Smith/"), "{load}");
        assert_eq!(std::fs::read_to_string(file).unwrap(), PRELOAD);
        std::fs::write(file, "process.exit(7)").unwrap();
        assert_eq!(option(&home).unwrap(), load);
        assert_eq!(std::fs::read_to_string(file).unwrap(), PRELOAD);
    }
}
