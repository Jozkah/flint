//! What a document is about, for the one who checks it.
//!
//! Whether a text is right cannot be told from its diff. The checker reads what it
//! is given and nothing else, so it answered BLOCKED to every page about the
//! project, and the campaign waited for a person.

use std::collections::BTreeSet;
use std::path::Path;

use super::{safe_rel, DiffEvidence};

const MAX_ALL: usize = 16_000;
const MAX_EACH: usize = 4_000;
const MAX_FILES: usize = 24;

/// The files of the project that `spec` or the change names, as they are, where all
/// that changed are documents, or nothing did: a task that found its work done is
/// judged by what is there. Empty for a change of code: its diff and its checks speak
/// for that. The project is the folder `own` of the copy at `dir`.
pub(super) fn files(dir: &Path, own: &str, spec: &str, evidence: &DiffEvidence) -> String {
    let changed: BTreeSet<&str> = evidence.changed.lines().chain(evidence.fresh.lines()).filter(|p| safe_rel(p)).collect();
    if !changed.iter().all(|p| is_document(p)) {
        return String::new();
    }
    let mut seen = BTreeSet::new();
    let mut shown = String::new();
    for name in names(spec).chain(names(&evidence.diffs)) {
        let in_part = named_files(dir, &format!("{own}{name}"));
        for file in if in_part.is_empty() { named_files(dir, name) } else { in_part } {
            if seen.len() >= MAX_FILES || shown.chars().count() >= MAX_ALL {
                return shown;
            }
            if changed.contains(file.as_str()) || !seen.insert(file.clone()) {
                continue;
            }
            let Ok(text) = std::fs::read_to_string(dir.join(&file)) else { continue };
            let cut = if text.chars().count() > MAX_EACH { "\n[the rest is left out]" } else { "" };
            if shown.is_empty() {
                shown.push_str("\n\n[files of the project that the task or the text names, unchanged]");
            }
            shown.push_str(&format!("\n--- {file} ---\n{}{cut}", text.chars().take(MAX_EACH).collect::<String>()));
        }
    }
    shown
}

fn is_document(path: &str) -> bool {
    let ending = Path::new(path).extension().map(|e| e.to_string_lossy().to_lowercase());
    ending.is_some_and(|e| matches!(e.as_str(), "md" | "mdx" | "markdown" | "txt" | "rst" | "adoc"))
}

/// Everything in a text that could be a path.
fn names(text: &str) -> impl Iterator<Item = &str> {
    text.split(|c: char| c.is_whitespace() || "`'\"()[]{}<>,;|*".contains(c))
        .map(|word| word.trim_end_matches(['.', ':', '!', '?', '/']).trim_start_matches("./"))
        .filter(|word| !word.is_empty())
}

/// `name` when it is a file of the project, and what lies in it when it is a folder.
fn named_files(dir: &Path, name: &str) -> Vec<String> {
    // Git's own folder and one that starts with a dot are no part of the project's text.
    if !safe_rel(name) || name.split('/').any(|part| part.starts_with('.') || part == "node_modules") {
        return Vec::new();
    }
    let at = dir.join(name);
    // A link could lead to a file that the task itself was not allowed to read.
    let own = |real: std::path::PathBuf| dir.canonicalize().is_ok_and(|dir| real.starts_with(dir));
    if !at.canonicalize().is_ok_and(own) {
        return Vec::new();
    }
    if at.is_file() {
        return vec![name.to_string()];
    }
    let Ok(inside) = std::fs::read_dir(&at) else { return Vec::new() };
    let files = inside.flatten().filter(|e| e.file_type().is_ok_and(|t| t.is_file()));
    let mut files: Vec<String> = files.map(|e| format!("{name}/{}", e.file_name().to_string_lossy())).collect();
    files.sort();
    files
}
