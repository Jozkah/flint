//! Long-term agent memory: flat `<name>.md` notes under `<store_root>/memory/`.
//!
//! Every function takes a store root rather than a project root, so the same
//! implementation serves the desktop's permanent store in the Jan data folder and
//! a project's co-located `<project>/.jan/agent` store. Memory deliberately
//! outlives the ephemeral per-thread sandbox the filesystem tools run in.
//!
//! This is the store the `memory_*` built-in tools read and write, and the same
//! one the management commands expose, so both share one implementation. It is
//! unrelated to the vector-db recall index, which is keyed by project and
//! populated by a separate indexing path.
//!
//! Error strings carry the `ERROR:` prefix the tool protocol expects; the
//! command layer strips it for display.

#[cfg(feature = "tauri")]
pub mod commands;
pub mod audit;
pub mod create;
pub mod identity;
/// The decision an inferred proposal gets, shared by the command the
/// renderer calls and the tool the model calls. Free of `tauri` so the
/// headless CLI is bound by the same gates.
pub mod inferred;
pub mod migrate;
pub mod record;
pub mod precedence;
pub mod ranking;
pub mod retrieve;
pub mod service;
pub mod settings;
pub mod store;
pub mod transfer;

use std::path::{Path, PathBuf};

use crate::workspace::{store_dir, workspace_filename};

const KIND: &str = "memory";

/// `<store_root>/memory`.
pub fn memory_dir(store_root: &Path) -> PathBuf {
    store_dir(store_root, KIND)
}

fn target(store_root: &Path, name: &str) -> Result<PathBuf, String> {
    Ok(memory_dir(store_root).join(workspace_filename(name)?))
}

/// Note names (file stems), sorted. A missing directory yields an empty list
/// rather than an error: a store with no memory yet is not a failure.
pub async fn list(store: &Path) -> Vec<String> {
    let Ok(mut entries) = tokio::fs::read_dir(memory_dir(store)).await else {
        return Vec::new();
    };
    let mut names: Vec<String> = Vec::new();
    while let Ok(Some(e)) = entries.next_entry().await {
        let path = e.path();
        if path.extension().and_then(|x| x.to_str()) == Some("md") {
            if let Some(stem) = path.file_stem().and_then(|s| s.to_str()) {
                names.push(stem.to_string());
            }
        }
    }
    names.sort();
    names
}

pub async fn read(store: &Path, name: &str) -> Result<String, String> {
    let target = target(store, name)?;
    tokio::fs::read_to_string(&target).await.map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            format!(
                "ERROR: no memory note named '{name}'. Call memory_list for the saved notes; a memory you proposed is not readable until the user approves it."
            )
        } else {
            format!("ERROR: {e}")
        }
    })
}

/// A memory note's summary line: the first non-empty, non-heading body line,
/// capped. Mirrors skills' catalog: models see one line per note at session
/// start and load the rest on demand with `memory_read`.
fn describe(content: &str) -> String {
    content
        .lines()
        .map(str::trim)
        .find(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| {
            if l.chars().count() > 120 {
                l.chars().take(120).collect::<String>()
            } else {
                l.to_string()
            }
        })
        .unwrap_or_default()
}

/// Memory notes worth advertising in the system prompt: name + summary line, in
/// sorted order, skipping notes with neither a name nor a summary. This is the
/// progressive-disclosure catalog - the model calls `memory_read` to load a
/// note on demand. Sync (std::fs) so the sync `context::load_memory_catalog`
/// can call it directly; the async `memory_*` tools share the same store.
pub fn catalog(store: &Path) -> Vec<(String, String)> {
    let dir = memory_dir(store);
    let Ok(rd) = std::fs::read_dir(&dir) else {
        return Vec::new();
    };
    let mut notes: Vec<(String, String)> = rd
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let path = e.path();
            if path.extension().and_then(|x| x.to_str()) != Some("md") {
                return None;
            }
            let name = path.file_stem().and_then(|s| s.to_str());
            let body = std::fs::read_to_string(&path).ok();
            match (name, body) {
                (Some(name), Some(body)) => {
                    let description = describe(&body);
                    if name.is_empty() && description.is_empty() {
                        None
                    } else {
                        Some((name.to_string(), description))
                    }
                }
                _ => None,
            }
        })
        .collect();
    notes.sort_by(|a, b| a.0.cmp(&b.0));
    notes
}

/// [`catalog`] ordered by recency: most recently written note first, ties by
/// name. What a capped index keeps when the store outgrows its budget.
pub fn catalog_by_recency(store: &Path) -> Vec<(String, String)> {
    let dir = memory_dir(store);
    let modified = |name: &str| {
        std::fs::metadata(dir.join(format!("{name}.md")))
            .and_then(|m| m.modified())
            .ok()
    };
    let mut notes: Vec<_> = catalog(store)
        .into_iter()
        .map(|(name, description)| (modified(&name), name, description))
        .collect();
    notes.sort_by(|a, b| b.0.cmp(&a.0).then_with(|| a.1.cmp(&b.1)));
    notes.into_iter().map(|(_, name, description)| (name, description)).collect()
}

/// Content hash per note, keyed by name: what a session-start snapshot is
/// compared against to report notes added, changed or deleted since.
pub fn fingerprint(store: &Path) -> std::collections::BTreeMap<String, u64> {
    use std::hash::{Hash, Hasher};
    let Ok(rd) = std::fs::read_dir(memory_dir(store)) else {
        return Default::default();
    };
    rd.filter_map(|e| e.ok())
        .filter_map(|e| {
            let path = e.path();
            if path.extension().and_then(|x| x.to_str()) != Some("md") {
                return None;
            }
            let name = path.file_stem()?.to_str()?.to_string();
            let body = std::fs::read(&path).ok()?;
            let mut h = std::collections::hash_map::DefaultHasher::new();
            body.hash(&mut h);
            Some((name, h.finish()))
        })
        .collect()
}

/// Create or overwrite a note. Returns the filename written, so callers can
/// phrase their own result message. Parent directories are created as needed.
pub async fn write(store: &Path, name: &str, content: &str) -> Result<String, String> {
    let file = workspace_filename(name)?;
    let dir = memory_dir(store);
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| format!("ERROR: {e}"))?;
    let path = dir.join(&file);
    let bytes = content.as_bytes().to_vec();
    tokio::task::spawn_blocking(move || crate::workspace::write_atomic(&path, &bytes))
        .await
        .map_err(|e| format!("ERROR: {e}"))?
        .map_err(|e| format!("ERROR: {e}"))?;
    Ok(file)
}

/// Delete a note. Idempotent: a missing note is Ok.
pub async fn delete(store: &Path, name: &str) -> Result<(), String> {
    let target = target(store, name)?;
    match tokio::fs::remove_file(&target).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("ERROR: {e}")),
    }
}

/// The project whose notes a tool call may see, in a store that holds those of
/// all projects (the desktop's).
///
/// Without it each project was offered the notes of every other as "your
/// project memory": attached to one folder, a run read what an earlier session
/// had written about another and did the work those notes described, there.
#[derive(Debug, Clone)]
pub struct NoteProject {
    /// Ends the file name of this project's notes: `<note>@<folder>-<8 hex>`.
    /// In the name, so that the settings say whose note it is.
    mark: String,
    /// The folder as it was attached and as it really is, in [`plain_path`]'s
    /// spelling: a link or a short Windows name makes the two differ.
    folders: [String; 2],
    /// The folder as a person reads it.
    shown: String,
}

/// Above the notes that say nothing of where they belong.
const UNPLACED: &str = "Saved without a project. Each may be about a different one: use it only if it is clearly about this folder.";

impl NoteProject {
    /// A worktree has the notes of its repository.
    pub fn of(folder: &Path) -> Self {
        let root = crate::folder_trust::project_root(folder);
        let id = identity::project_id_read_only(&root);
        let name: String = root
            .file_name()
            .map(|n| n.to_string_lossy().into_owned())
            .unwrap_or_default()
            .chars()
            .map(|c| if c.is_alphanumeric() { c } else { '-' })
            .take(40)
            .collect();
        let digest = id.bytes().fold(0x811c_9dc5_u32, |h, b| (h ^ u32::from(b)).wrapping_mul(0x0100_0193));
        let shown = crate::access::display_path(&root);
        Self {
            mark: format!("{}-{digest:08x}", name.trim_matches('-')),
            folders: [
                plain_path(&shown),
                plain_path(&crate::access::display_path(&root.canonicalize().unwrap_or(root))),
            ],
            shown,
        }
    }

    /// Before a note that names no folder. Said in the list alone, a model went
    /// through the disk for what such a note spoke of, and worked there.
    fn unplaced(&self, content: &str) -> String {
        format!(
            "[This note was saved without a project. The folder attached here is {}. If what the note speaks of is not in it, the note is about other work: leave it aside, and do not look for it elsewhere.]\n\n{content}",
            self.shown
        )
    }

    fn file(&self, name: &str) -> String {
        format!("{}@{}", name.strip_suffix(".md").unwrap_or(name), self.mark)
    }
}

/// `(note, mark)` of a note that carries a project's mark.
fn split_mark(name: &str) -> Option<(&str, &str)> {
    let (note, mark) = name.rsplit_once('@')?;
    let digest = mark.rsplit('-').next()?;
    (digest.len() == 8 && digest.bytes().all(|b| b.is_ascii_hexdigit())).then_some((note, mark))
}

fn plain_path(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.to_lowercase().chars() {
        let c = if c == '\\' { '/' } else { c };
        if c != '/' || !out.ends_with('/') {
            out.push(c);
        }
    }
    out
}

/// What a note without a mark says of where it belongs.
#[derive(PartialEq)]
enum Place {
    Here,
    Elsewhere,
    Unsaid,
}

fn place_of(content: &str, folders: &[String]) -> Place {
    let text = plain_path(content);
    let in_name = |c: char| c.is_alphanumeric() || c == '-' || c == '_';
    let here = folders.iter().any(|folder| {
        text.match_indices(folder.as_str())
            .any(|(at, _)| !text[at + folder.len()..].starts_with(in_name))
    });
    if here {
        return Place::Here;
    }
    // A full path: `c:/x`, or `/x/y` at the start of a word. An address is none,
    // because a letter stands before its colon and a colon before its slashes.
    let mut before = ' ';
    for (at, c) in text.char_indices() {
        let rest = &text[at..];
        let starts = !before.is_alphanumeric() && !matches!(before, '/' | ':' | '.' | '~' | '-' | '_');
        let drive = c.is_ascii_lowercase() && rest[1..].starts_with(":/");
        let root = c == '/'
            && rest[1..].starts_with(in_name)
            && rest[1..].split(|c: char| c.is_whitespace()).next().is_some_and(|word| word.contains('/'));
        if starts && (drive || root) {
            return Place::Elsewhere;
        }
        before = c;
    }
    Place::Unsaid
}

/// The notes `project` may see, as [`list`]. Without one, those that belong to
/// no project.
pub async fn list_for(store: &Path, project: Option<&NoteProject>) -> Vec<String> {
    let names = list(store).await;
    let Some(project) = project else {
        return names.into_iter().filter(|n| split_mark(n).is_none()).collect();
    };
    let (mut own, mut unplaced) = (Vec::new(), Vec::new());
    for name in names {
        match split_mark(&name) {
            Some((note, mark)) if mark == project.mark => own.push(note.to_string()),
            Some(_) => {}
            None => match read(store, &name).await.map(|c| place_of(&c, &project.folders)) {
                Ok(Place::Here) => own.push(name),
                Ok(Place::Unsaid) => unplaced.push(name),
                _ => {}
            },
        }
    }
    own.sort();
    own.dedup();
    unplaced.retain(|n| !own.contains(n));
    if !unplaced.is_empty() {
        own.push(UNPLACED.to_string());
        own.append(&mut unplaced);
    }
    own
}

/// A note by the name [`list_for`] gave it.
pub async fn read_for(store: &Path, project: Option<&NoteProject>, name: &str) -> Result<String, String> {
    let Some(project) = project else {
        return read(store, name).await;
    };
    if let Ok(content) = read(store, &project.file(name)).await {
        return Ok(content);
    }
    let missing = format!("ERROR: no memory note named '{name}' in this project. Call memory_list for the saved notes.");
    let content = read(store, name).await?;
    if split_mark(name.strip_suffix(".md").unwrap_or(name)).is_some() {
        return Err(missing);
    }
    match place_of(&content, &project.folders) {
        Place::Here => Ok(content),
        Place::Unsaid => Ok(project.unplaced(&content)),
        Place::Elsewhere => Err(missing),
    }
}

/// Create or overwrite a note of `project`. Returns the name to tell the model.
pub async fn write_for(store: &Path, project: Option<&NoteProject>, name: &str, content: &str) -> Result<String, String> {
    let Some(project) = project else {
        return write(store, name, content).await;
    };
    let told = workspace_filename(name)?;
    write(store, &project.file(name.trim()), content).await?;
    Ok(told)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A project sees its own notes and not those of another, though one folder
    /// holds them all.
    #[tokio::test]
    async fn notes_stay_with_the_project_they_were_written_in() {
        let (store, a, b) = (unique_root(), unique_root().join("feed client"), unique_root().join("feed client"));
        for dir in [&a, &b] {
            std::fs::create_dir_all(dir).unwrap();
        }
        let (in_a, in_b) = (NoteProject::of(&a), NoteProject::of(&b));
        assert_eq!(write_for(&store, Some(&in_a), "protocol", "of a").await.unwrap(), "protocol.md");
        write_for(&store, Some(&in_b), "protocol.md", "of b").await.unwrap();

        assert_eq!(list_for(&store, Some(&in_a)).await, ["protocol"]);
        assert_eq!(read_for(&store, Some(&in_a), "protocol").await.unwrap(), "of a");
        assert_eq!(read_for(&store, Some(&in_b), "protocol").await.unwrap(), "of b");
        assert!(list_for(&store, None).await.is_empty(), "nor in a session without a folder");
        // Both are in the settings, and the name says whose each is.
        let all = list(&store).await;
        assert_eq!(all.len(), 2);
        assert!(all.iter().all(|n| n.starts_with("protocol@feed-client-")), "{all:?}");
        assert!(read_for(&store, Some(&in_b), &in_a.file("protocol")).await.is_err());
        for dir in [&store, a.parent().unwrap(), b.parent().unwrap()] {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// Notes from before have no mark. One that names another folder is not
    /// offered, one that names this folder is, and one that names none is told apart.
    #[tokio::test]
    async fn an_older_note_is_offered_by_what_it_says_of_its_place() {
        let (store, a) = (unique_root(), unique_root().join("app"));
        std::fs::create_dir_all(&a).unwrap();
        let project = NoteProject::of(&a);
        write(&store, "here", &format!("Build in {}/web first.", a.canonicalize().unwrap().display())).await.unwrap();
        write(&store, "sample", "The client is in G:\\Samples\\udriq\\mimic.").await.unwrap();
        write(&store, "style", "Short answers, see https://example.com/a/b.").await.unwrap();

        assert_eq!(list_for(&store, Some(&project)).await, ["here", UNPLACED, "style"]);
        assert!(read_for(&store, Some(&project), "sample").await.is_err());
        let style = read_for(&store, Some(&project), "style").await.unwrap();
        assert!(style.starts_with("[This note was saved without a project.") && style.contains("Short answers"), "{style}");
        assert!(read_for(&store, Some(&project), "here").await.unwrap().starts_with("Build in"));
        assert_eq!(list_for(&store, None).await, ["here", "sample", "style"]);
        // Written again, it is this project's.
        write_for(&store, Some(&project), "here", "new").await.unwrap();
        assert_eq!(list_for(&store, Some(&project)).await, ["here", UNPLACED, "style"]);
        assert_eq!(read_for(&store, Some(&project), "here").await.unwrap(), "new");
        for dir in [&store, a.parent().unwrap()] {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    /// Attached through a link, a folder is still the one its notes name.
    #[cfg(unix)]
    #[tokio::test]
    async fn a_note_may_name_the_folder_behind_a_link() {
        let (store, real, link) = (unique_root(), unique_root().join("app"), unique_root());
        std::fs::create_dir_all(&real).unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        write(&store, "real", &format!("Build in {}.", real.canonicalize().unwrap().display())).await.unwrap();
        write(&store, "linked", &format!("Build in {}.", link.display())).await.unwrap();
        assert_eq!(list_for(&store, Some(&NoteProject::of(&link))).await, ["linked", "real"]);
        let _ = std::fs::remove_file(&link);
        for dir in [&store, real.parent().unwrap()] {
            let _ = std::fs::remove_dir_all(dir);
        }
    }

    #[test]
    fn a_place_is_a_full_path_and_no_address() {
        for (text, elsewhere) in [
            ("in /home/me/other", true),
            ("`/srv/x/y`", true),
            ("c:/work/b", true),
            ("see https://a.b/c/d and src/lib/x.ts", false),
            ("either/or, 1/2, ~/x, ./a/b", false),
            ("run /help", false),
            // The neighbour whose name begins like this folder's.
            ("/work/app-old/src", true),
        ] {
            let place = place_of(text, &["/work/app".to_string()]);
            assert!(place == if elsewhere { Place::Elsewhere } else { Place::Unsaid }, "{text}");
        }
        assert!(place_of("in /work/app.", &["/work/app".to_string()]) == Place::Here);
    }
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    fn unique_root() -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!("jan_memory_test_{}_{}", std::process::id(), n))
    }

    #[tokio::test]
    async fn write_read_list_delete_roundtrip() {
        let root = unique_root();
        assert!(list(&root).await.is_empty(), "fresh project has no notes");

        assert_eq!(write(&root, "prefs", "body").await.unwrap(), "prefs.md");
        assert_eq!(read(&root, "prefs").await.unwrap(), "body");
        assert_eq!(list(&root).await, vec!["prefs"]);

        delete(&root, "prefs").await.unwrap();
        assert!(list(&root).await.is_empty());
        delete(&root, "prefs").await.unwrap(); // idempotent
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn list_is_sorted_and_ignores_non_markdown() {
        let root = unique_root();
        write(&root, "b", "b").await.unwrap();
        write(&root, "a", "a").await.unwrap();
        std::fs::write(memory_dir(&root).join("notes.txt"), "ignored").unwrap();

        assert_eq!(list(&root).await, vec!["a", "b"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn catalog_by_recency_lists_the_newest_note_first() {
        let root = unique_root();
        for name in ["a", "b", "c"] {
            write(&root, name, &format!("{name} body")).await.unwrap();
        }
        let base = std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_secs(1_700_000_000);
        for (name, age) in [("a", 10), ("b", 30), ("c", 20)] {
            let file = std::fs::File::options().write(true).open(memory_dir(&root).join(format!("{name}.md"))).unwrap();
            file.set_modified(base - std::time::Duration::from_secs(age)).unwrap();
        }
        let names: Vec<String> = catalog_by_recency(&root).into_iter().map(|(n, _)| n).collect();
        assert_eq!(names, ["a", "c", "b"]);

        let before = fingerprint(&root);
        assert_eq!(before.len(), 3);
        write(&root, "b", "changed").await.unwrap();
        let after = fingerprint(&root);
        assert_ne!(before["b"], after["b"]);
        assert_eq!(before["a"], after["a"]);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Jozkah/jan#238: a rewrite replaces the note whole and leaves no temp
    /// file behind in the store.
    #[tokio::test]
    async fn a_rewrite_replaces_the_note_atomically() {
        let root = unique_root();
        write(&root, "prefs", "first").await.unwrap();
        write(&root, "prefs", "second").await.unwrap();
        assert_eq!(read(&root, "prefs").await.unwrap(), "second");
        let names: Vec<String> = std::fs::read_dir(memory_dir(&root))
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .collect();
        assert_eq!(names, vec!["prefs.md".to_string()], "left behind: {names:?}");
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn traversal_names_are_rejected() {
        let root = unique_root();
        for bad in ["../escape", "sub/x", "..", "", ".", "C:x", "c:probe"] {
            assert!(write(&root, bad, "x").await.is_err(), "write {bad:?}");
            assert!(read(&root, bad).await.is_err(), "read {bad:?}");
            assert!(delete(&root, bad).await.is_err(), "delete {bad:?}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    #[tokio::test]
    async fn read_missing_note_errors() {
        let root = unique_root();
        assert!(read(&root, "nope").await.is_err());
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn catalog_lists_sorted_notes_with_summaries() {
        let root = unique_root();
        std::fs::create_dir_all(memory_dir(&root)).unwrap();
        std::fs::write(
            memory_dir(&root).join("decisions.md"),
            "# Decisions\nWe use Yarn not npm.",
        )
        .unwrap();
        std::fs::write(memory_dir(&root).join("prefs.md"), "Keep it minimal.").unwrap();
        std::fs::write(memory_dir(&root).join("notes.txt"), "ignored").unwrap();

        let notes = catalog(&root);
        assert_eq!(
            notes,
            vec![
                ("decisions".to_string(), "We use Yarn not npm.".to_string()),
                ("prefs".to_string(), "Keep it minimal.".to_string()),
            ]
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn catalog_lists_notes_even_without_a_summary_line() {
        let root = unique_root();
        std::fs::create_dir_all(memory_dir(&root)).unwrap();
        std::fs::write(memory_dir(&root).join("empty.md"), "   \n# Only headings\n").unwrap();

        // A curated note is worth advertising by name even if it has no prose.
        assert_eq!(catalog(&root), vec![("empty".to_string(), String::new())]);
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn catalog_missing_dir_is_empty() {
        let root = unique_root();
        assert!(catalog(&root).is_empty());
        let _ = std::fs::remove_dir_all(&root);
    }
}
