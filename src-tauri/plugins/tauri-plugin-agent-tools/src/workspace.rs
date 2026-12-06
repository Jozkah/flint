//! Path helpers for the two roots the agent works against.
//!
//! **Store root** -- holds `memory/` and `skills/`. Long-term: memories and
//! skills outlive any single conversation, so on the desktop this is a permanent
//! directory in the Jan data folder. A project (dev's layout, and the CLI agent)
//! co-locates its store at `<project>/.jan/agent` instead; both are just a store
//! root to everything downstream.
//!
//! **Project root** -- the sandbox the filesystem tools (read/ls/find/grep, and
//! later write/edit/bash) are confined to. On the desktop this is ephemeral and
//! per-thread, so one conversation's scratch files are invisible to the next.
//!
//! The two are deliberately disjoint: the store is not reachable from the
//! project root, so `escapes_project` alone keeps the general filesystem tools
//! out of memory and skills, which are reachable only through the dedicated
//! `memory_*`/`skill_*` tools.
//!
//! These live here rather than in `tools::handlers` because `skills` needs the
//! name guard too; keeping them in `handlers` made `handlers` and `skills`
//! mutually dependent.

use std::path::{Path, PathBuf};

const THREADS: &str = "threads";

/// Where Cowork session sandboxes live, a sibling of `threads/`.
///
/// Separate from `threads/` because a Cowork session is not a chat thread and
/// the two id spaces are independent. The separation is also what makes the
/// thread sweep safe: it reads only `threads_dir`, so it structurally cannot see
/// a session workspace, whatever `keep` list it is handed.
const SESSIONS: &str = "sessions";

/// Where Jan-owned Git worktrees live, a sibling of `sessions/`.
///
/// A sibling rather than a child on purpose. A worktree placed inside a
/// session's sandbox would overlap it, and `validate_read_root` refuses an
/// overlapping root — correctly, since the sandbox is swept when the session
/// goes and the worktree holds work that must outlive it. Keeping the two
/// disjoint is what lets a worktree be authorized as a write root at all.
const WORKTREES: &str = "worktrees";

/// `<store_root>/<kind>`, for `kind` in `{memory, skills}`.
pub fn store_dir(store_root: &Path, kind: &str) -> PathBuf {
    store_root.join(kind)
}

/// A project's co-located store root: `<project_root>/.jan/agent`.
///
/// This is dev's per-project layout and what the CLI agent uses, where memory
/// and skills live inside the project being worked on.
pub fn project_store(project_root: &Path) -> PathBuf {
    project_root.join(".jan").join("agent")
}

/// The desktop's permanent store root: `<jan_data_folder>/agent-workspace`.
///
/// Never cleaned up -- this is what makes memories long-term. Resolving the Jan
/// data folder itself stays with the app (it owns the `JAN_DATA_FOLDER` override
/// and the configured `data_folder`); this crate only decides where inside it
/// the agent's directories live.
pub fn permanent_store(jan_data_folder: &Path) -> PathBuf {
    jan_data_folder.join("agent-workspace")
}

/// Where per-thread sandboxes live: `<permanent_store>/threads`.
///
/// A sibling of `memory/` and `skills/`, not a parent, so a thread's sandbox
/// root cannot contain the store and `escapes_project` refuses any path that
/// climbs out toward it.
pub fn threads_dir(jan_data_folder: &Path) -> PathBuf {
    permanent_store(jan_data_folder).join(THREADS)
}

/// Where per-session sandboxes live: `<permanent_store>/sessions`.
pub fn sessions_dir(jan_data_folder: &Path) -> PathBuf {
    permanent_store(jan_data_folder).join(SESSIONS)
}

/// Where Jan-owned worktrees live: `<permanent_store>/worktrees`.
pub fn worktrees_dir(jan_data_folder: &Path) -> PathBuf {
    permanent_store(jan_data_folder).join(WORKTREES)
}

/// A Cowork session's sandbox root:
/// `<jan_data_folder>/agent-workspace/sessions/<session_id>`.
pub fn session_workspace(jan_data_folder: &Path, session_id: &str) -> Result<PathBuf, String> {
    Ok(sessions_dir(jan_data_folder).join(thread_segment(session_id)?))
}

/// A thread's ephemeral sandbox root:
/// `<jan_data_folder>/agent-workspace/threads/<thread_id>`.
pub fn thread_workspace(jan_data_folder: &Path, thread_id: &str) -> Result<PathBuf, String> {
    Ok(threads_dir(jan_data_folder).join(thread_segment(thread_id)?))
}

/// Case-folded on Windows, where two spellings of one path are the same path
/// and a raw `starts_with` would let a rename past the check.
fn containment_key(path: &Path) -> String {
    // `canonicalize` spells Windows paths `\\?\C:\...`; a path that could
    // not be canonicalised does not. Compared without it, or a workspace not
    // created yet would never overlap anything.
    let raw = crate::shared_folder::path_key::strip_verbatim(&path.to_string_lossy()).replace('\\', "/");
    if cfg!(windows) {
        raw.to_lowercase()
    } else {
        raw
    }
}

/// `path` canonicalised through its deepest existing ancestor, with the
/// missing rest appended: a link or short name above a folder that does not
/// exist yet still resolves.
fn canonical_via_ancestor(path: &Path) -> PathBuf {
    let mut rest = Vec::new();
    let mut current = path.to_path_buf();
    loop {
        if let Ok(real) = current.canonicalize() {
            return rest.iter().rev().fold(real, |acc: PathBuf, part| acc.join(part));
        }
        match (current.file_name().map(|n| n.to_os_string()), current.parent()) {
            (Some(name), Some(parent)) => {
                rest.push(name);
                current = parent.to_path_buf();
            }
            _ => return path.to_path_buf(),
        }
    }
}

fn is_within(inner: &Path, outer: &Path) -> bool {
    let (inner, outer) = (containment_key(inner), containment_key(outer));
    inner == outer || inner.starts_with(&format!("{}/", outer.trim_end_matches('/')))
}

/// Validate a folder the user asked to attach read-only, returning its
/// canonical form.
///
/// Refused rather than silently degraded, because every rejection here is a
/// case where the mount would not mean what the UI says it means:
///
/// - a root that does not exist would have the sandbox fail later, at a point
///   the user cannot connect to their choice;
/// - a root containing the workspace would shadow it, and would also make
///   `escapes_project` start returning false for the whole tree;
/// - a root inside the workspace is already writable, so calling it read-only
///   would be a lie;
/// - a root containing the Jan data folder would re-expose `settings.json` and
///   the provider keys the mask exists to hide;
/// - the filesystem root has no meaningful "outside" left to protect.
pub fn validate_read_root(
    root: &Path,
    workspace: &Path,
    mask_root: Option<&Path>,
) -> Result<PathBuf, String> {
    let canonical = root
        .canonicalize()
        .map_err(|e| format!("attached folder {} is unreadable: {e}", root.display()))?;
    if !canonical.is_dir() {
        return Err(format!("{} is not a folder", canonical.display()));
    }
    if canonical.parent().is_none() {
        return Err("the filesystem root cannot be attached".to_string());
    }
    // The workspace may not exist yet on the first call; compare lexically
    // against whatever form we have rather than failing the attach for it.
    let workspace_key = canonical_via_ancestor(workspace);
    if is_within(&workspace_key, &canonical) || is_within(&canonical, &workspace_key) {
        return Err(format!(
            "{} overlaps the agent workspace and cannot be mounted read-only",
            canonical.display()
        ));
    }
    if let Some(mask) = mask_root {
        let mask = mask.canonicalize().unwrap_or_else(|_| mask.to_path_buf());
        if is_within(&mask, &canonical) {
            return Err(format!(
                "{} contains the Flint data folder and cannot be attached",
                canonical.display()
            ));
        }
    }
    Ok(canonical)
}

/// Validate a folder the Code panel asked to browse, returning its canonical
/// form.
///
/// A session's git worktree lives under `<permanent_store>/worktrees`, inside
/// the agent workspace, so [`validate_read_root`] refuses it as overlapping
/// the workspace. That refusal is about mounting a folder into the sandbox;
/// browsing only reads files for display, and a worktree Jan created is the
/// session's own project. So a folder strictly inside the worktrees directory
/// is accepted here; anything else goes through [`validate_read_root`].
pub fn validate_browse_root(root: &Path, jan_data_folder: &Path) -> Result<PathBuf, String> {
    let worktrees = worktrees_dir(jan_data_folder);
    if let (Ok(canonical), Ok(worktrees)) = (root.canonicalize(), worktrees.canonicalize()) {
        if canonical.is_dir() && canonical != worktrees && is_within(&canonical, &worktrees) {
            return Ok(canonical);
        }
    }
    validate_read_root(
        root,
        &permanent_store(jan_data_folder),
        Some(jan_data_folder),
    )
}

/// The session-scoped scratch directory: a subdirectory of the host temp dir
/// (e.g. `/tmp/jan-agent-<session>` on Linux), where `bash` scratch files
/// persist across calls for one session and the filesystem tools may write.
///
/// Every backend exposes it at this real path, so the shell, an escalated
/// (unsandboxed) command and the filesystem tools all name it the same way.
/// Bubblewrap binds only this session subdir at its own path, over a throwaway
/// `/tmp` tmpfs, so the shell sees its own scratch and none of the machine's
/// other temp files; Seatbelt and AppContainer have no mount and make it
/// writable by a policy rule and an ACE respectively. `TMPDIR`/`TMP`/`TEMP`
/// point at it (see `tools::jail::scratch_env_path`) and it is cleaned up with
/// the session.
pub fn scratch_dir(session: &str) -> PathBuf {
    // One component whatever the id holds: the result is later removed
    // recursively, so a separator must not lead it out of the temp dir.
    let safe: String = session
        .chars()
        .map(|c| if matches!(c, '/' | '\\' | ':') || c.is_control() { '_' } else { c })
        .collect();
    // Two ids that sanitise alike (`a/b`, `a:b`) must not share a scratch
    // that one session's cleanup deletes under the other. An id that needed
    // no change keeps its plain name.
    if safe != session {
        use sha2::Digest as _;
        let digest = sha2::Sha256::digest(session.as_bytes());
        let tag: String = digest.iter().take(4).map(|b| format!("{b:02x}")).collect();
        return scratch_base().join(format!("jan-agent-{safe}-{tag}"));
    }
    scratch_base().join(format!("jan-agent-{safe}"))
}

/// The folder a sandboxed shell keeps package-manager caches in for the
/// project at `project` on Linux and macOS (`tools::jail::Policy::pkg_cache`),
/// under the user's cache folder: `$XDG_CACHE_HOME` or `~/.cache` on Linux,
/// `~/Library/Caches` on macOS, then `flint/pkg/<name>-<hash>`. One per
/// project, so one project's downloads never feed another's build, and kept
/// across sessions. `None` on Windows (the synthetic home holds them there)
/// and without a home.
pub fn pkg_cache_dir(project: &Path) -> Option<PathBuf> {
    if !cfg!(unix) {
        return None;
    }
    use sha2::Digest as _;
    let digest = sha2::Sha256::digest(project.to_string_lossy().as_bytes());
    let tag: String = digest.iter().take(6).map(|b| format!("{b:02x}")).collect();
    let name: String = project
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .take(40)
        .collect();
    let leaf = if name.is_empty() { tag } else { format!("{name}-{tag}") };
    Some(pkg_cache_base()?.join(leaf))
}

#[cfg(not(test))]
fn pkg_cache_base() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").map(PathBuf::from).filter(|h| h.parent().is_some());
    let base = if cfg!(target_os = "macos") {
        home?.join("Library").join("Caches")
    } else {
        match std::env::var_os("XDG_CACHE_HOME").map(PathBuf::from) {
            Some(xdg) if xdg.is_absolute() => xdg,
            _ => home?.join(".cache"),
        }
    };
    Some(base.join("flint").join("pkg"))
}

/// Under test, inside this test process's own temp folder: tests never write
/// into the user's real cache folder.
#[cfg(test)]
fn pkg_cache_base() -> Option<PathBuf> {
    Some(scratch_base().join("pkg-cache"))
}

/// The directory session scratches are created in: the host temp dir.
#[cfg(not(test))]
pub fn scratch_base() -> PathBuf {
    std::env::temp_dir()
}

/// Under test, a directory owned by this test process inside the host temp
/// dir. Tests never create, sweep or delete scratches in the shared temp root,
/// where a developer's running Jan keeps its own -- the sweep test used to
/// collect every `jan-agent-*` it could see there.
#[cfg(test)]
pub fn scratch_base() -> PathBuf {
    std::env::temp_dir().join(format!("jan-agent-tests-{}", std::process::id()))
}

/// Held for reading while a scratch is created under test, and for writing
/// only while [`TestSession`] removes the emptied per-process base. Creators
/// never wait on each other; the write side exists so the base cannot be
/// removed between a creator making it and making its own directory inside.
#[cfg(test)]
static SCRATCH_BASE_LOCK: tokio::sync::RwLock<()> = tokio::sync::RwLock::const_new(());

/// A session id owned by one test, whose scratch is removed when the test ends
/// -- passed or panicked. Each test process keeps its scratches under its own
/// [`scratch_base`], and the last session to go removes that too, so a run
/// leaves nothing behind in the host temp dir.
#[cfg(test)]
pub(crate) struct TestSession(String);

#[cfg(test)]
impl TestSession {
    pub(crate) fn new(id: impl Into<String>) -> Self {
        Self(id.into())
    }
}

#[cfg(test)]
impl std::ops::Deref for TestSession {
    type Target = str;

    fn deref(&self) -> &str {
        &self.0
    }
}

#[cfg(test)]
impl Drop for TestSession {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(scratch_dir(&self.0));
        // `remove_dir` only succeeds on an empty base, so a live scratch keeps
        // it. A creator holding the read side is mid-way through using it;
        // that creator's own session removes the base when it ends.
        if let Ok(_exclusive) = SCRATCH_BASE_LOCK.try_write() {
            let _ = std::fs::remove_dir(scratch_base());
        }
    }
}

/// Create the session-scoped scratch directory (idempotent) and return it.
/// Must exist before the Linux sandbox binds it over `/tmp`. The caller owns
/// its teardown: thread deletion on the desktop, run end on the CLI, and
/// session end in the TUI.
pub async fn ensure_scratch_dir(session: &str) -> Result<PathBuf, String> {
    ensure_scratch_dir_path(&scratch_dir(session)).await
}

/// Create a scratch directory at an explicit path, hardening it against a
/// pre-planted symlink: the sandbox must never bind or trust an
/// attacker-selected directory as its sanctioned scratch. Refuses (fail
/// closed) when the target already exists as a symlink or is not a real
/// directory, and applies restrictive 0700 permissions on Unix so no other
/// local user can read the session's scratch files. `create_dir` (not
/// `create_dir_all`) is used so the final component is created directly and a
/// parent symlink cannot redirect it.
pub async fn ensure_scratch_dir_path(dir: &Path) -> Result<PathBuf, String> {
    #[cfg(test)]
    let _base_in_use = SCRATCH_BASE_LOCK.read().await;
    match tokio::fs::symlink_metadata(dir).await {
        Ok(meta) => {
            if !meta.file_type().is_symlink() && meta.is_dir() {
                // Already a real directory; keep it.
            } else {
                return Err(format!(
                    "ERROR: scratch path {:?} is not a real directory",
                    dir
                ));
            }
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
            if let Some(parent) = dir.parent() {
                tokio::fs::create_dir_all(parent)
                    .await
                    .map_err(|e| format!("ERROR: {e}"))?;
            }
            // `create_dir` (not `create_dir_all`) so the final component is made
            // directly and a parent symlink cannot redirect it. A concurrent
            // creator is fine: re-verify the existing node is a real directory.
            if let Err(e) = tokio::fs::create_dir(dir).await {
                if e.kind() != std::io::ErrorKind::AlreadyExists {
                    return Err(format!("ERROR: {e}"));
                }
            }
            // Re-verify after creation: a concurrent swap could have replaced
            // the freshly made directory with a symlink.
            match tokio::fs::symlink_metadata(dir).await {
                Ok(meta) if !meta.file_type().is_symlink() && meta.is_dir() => {}
                _ => {
                    return Err(format!(
                        "ERROR: scratch path {:?} is not a real directory",
                        dir
                    ))
                }
            }
        }
        Err(e) => return Err(format!("ERROR: {e}")),
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = tokio::fs::set_permissions(dir, std::fs::Permissions::from_mode(0o700)).await;
    }
    Ok(dir.to_path_buf())
}

/// How long a scratch directory may sit untouched before the startup sweep
/// treats it as abandoned. Age-based rather than "remove every scratch at
/// startup" so a second Jan instance cannot wipe the first one's live scratch.
const SCRATCH_STALE_AFTER: std::time::Duration = std::time::Duration::from_secs(24 * 60 * 60);

/// Delete abandoned scratch directories in the host temp dir, returning how many
/// were removed.
///
/// Every scratch has an owner that removes it (run end, thread deletion, session
/// end), but a kill -9 or a power loss leaves one behind with nobody left to
/// claim it: the id it is keyed to lives in the caller's state, not on disk, so
/// no `keep` list can be reconstructed the way [`sweep_thread_workspaces`] does
/// it. Age is the only signal available, so anything untouched for
/// [`SCRATCH_STALE_AFTER`] is collected. Called once at startup.
///
/// Failures are silent per entry: another user's `jan-agent-*` in a shared
/// `/tmp` is not ours to delete and simply fails the unlink.
pub async fn sweep_stale_scratch_dirs() -> usize {
    sweep_scratch_older_than(&scratch_base(), SCRATCH_STALE_AFTER).await
}

/// [`sweep_stale_scratch_dirs`] over an explicit directory and age, so a test
/// can collect a scratch it just created, in a directory only it owns, instead
/// of waiting a day or sweeping everyone else's.
async fn sweep_scratch_older_than(root: &Path, max_age: std::time::Duration) -> usize {
    let Ok(mut entries) = tokio::fs::read_dir(root).await else {
        return 0;
    };
    let mut removed = 0;
    while let Ok(Some(entry)) = entries.next_entry().await {
        let name = entry.file_name();
        let Some(name) = name.to_str() else { continue };
        if !name.starts_with("jan-agent-") {
            continue;
        }
        // `symlink_metadata`: a symlink named like a scratch is not one, and
        // following it would delete whatever it points at.
        let Ok(meta) = tokio::fs::symlink_metadata(entry.path()).await else {
            continue;
        };
        if meta.file_type().is_symlink() || !meta.is_dir() {
            continue;
        }
        // Aged by the newest thing inside: a long session writing into an
        // existing file never moves the folder's own time.
        let path = entry.path();
        let newest = tokio::task::spawn_blocking(move || newest_modified(&path, meta.modified().ok()))
            .await
            .ok()
            .flatten();
        let stale = newest.and_then(|m| m.elapsed().ok()).is_some_and(|age| age >= max_age);
        if stale && tokio::fs::remove_dir_all(entry.path()).await.is_ok() {
            removed += 1;
        }
    }
    removed
}

/// The newest modification time under `dir`, starting from `own`. Bounded in
/// depth and entries; an unreadable entry is skipped.
fn newest_modified(dir: &Path, own: Option<std::time::SystemTime>) -> Option<std::time::SystemTime> {
    let mut newest = own;
    let mut stack = vec![(dir.to_path_buf(), 0usize)];
    let mut seen = 0usize;
    while let Some((d, depth)) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&d) else { continue };
        for entry in entries.flatten() {
            seen += 1;
            if seen > 20_000 {
                return newest;
            }
            let Ok(meta) = entry.metadata() else { continue };
            if let Ok(t) = meta.modified() {
                if newest.is_none_or(|n| t > n) {
                    newest = Some(t);
                }
            }
            if meta.is_dir() && !meta.file_type().is_symlink() && depth < 8 {
                stack.push((entry.path(), depth + 1));
            }
        }
    }
    newest
}

/// Delete a session's scratch directory. Idempotent: a missing scratch is Ok.
pub async fn remove_scratch_dir(session: &str) -> Result<(), String> {
    let dir = scratch_dir(session);
    match tokio::fs::remove_dir_all(&dir).await {
        Ok(()) => Ok(()),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(e) => Err(format!("ERROR: {e}")),
    }
}

/// Create the permanent store and its `memory/`/`skills/` subdirectories,
/// returning the store root. Idempotent.
pub async fn ensure_permanent_store(jan_data_folder: &Path) -> Result<PathBuf, String> {
    let root = permanent_store(jan_data_folder);
    for kind in ["memory", "skills"] {
        tokio::fs::create_dir_all(store_dir(&root, kind))
            .await
            .map_err(|e| format!("ERROR: {e}"))?;
    }
    Ok(root)
}

/// Create a thread's sandbox root and return it. Idempotent.
///
/// The directory must exist before any tool runs: `escapes_project`
/// canonicalizes the root, and a missing root is treated as an escape, so every
/// call would otherwise be refused.
pub async fn ensure_thread_workspace(
    jan_data_folder: &Path,
    thread_id: &str,
) -> Result<PathBuf, String> {
    ensure_workspace_at(thread_workspace(jan_data_folder, thread_id)?).await
}

/// Create a Cowork session's sandbox (idempotent) and return it.
pub async fn ensure_session_workspace(
    jan_data_folder: &Path,
    session_id: &str,
) -> Result<PathBuf, String> {
    ensure_workspace_at(session_workspace(jan_data_folder, session_id)?).await
}

async fn ensure_workspace_at(dir: PathBuf) -> Result<PathBuf, String> {
    tokio::fs::create_dir_all(&dir)
        .await
        .map_err(|e| format!("ERROR: {e}"))?;
    Ok(dir)
}

/// Delete a thread's sandbox. Idempotent: a missing sandbox is Ok.
pub async fn remove_thread_workspace(
    jan_data_folder: &Path,
    thread_id: &str,
) -> Result<(), String> {
    remove_workspace_at(thread_workspace(jan_data_folder, thread_id)?, thread_id).await
}

/// Delete a Cowork session's sandbox. Idempotent: a missing sandbox is Ok.
pub async fn remove_session_workspace(
    jan_data_folder: &Path,
    session_id: &str,
) -> Result<(), String> {
    remove_workspace_at(session_workspace(jan_data_folder, session_id)?, session_id).await
}

async fn remove_workspace_at(dir: PathBuf, id: &str) -> Result<(), String> {
    crate::tools::appcontainer::release(&dir);
    match tokio::fs::remove_dir_all(&dir).await {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => return Err(format!("ERROR: {e}")),
    }
    // Wipe the host-temp scratch keyed to the same id.
    let _ = remove_scratch_dir(id).await;
    Ok(())
}

/// Delete every thread sandbox whose id is not in `keep`, returning how many
/// were removed.
///
/// Sandboxes are ephemeral, but a crash or a thread deleted while the app was
/// closed leaves one behind. Called at startup with the surviving thread ids so
/// leftovers cannot accumulate. An unreadable threads directory is not an error:
/// nothing has been created yet.
pub async fn sweep_thread_workspaces(
    jan_data_folder: &Path,
    keep: &[String],
) -> Result<usize, String> {
    sweep_workspaces_in(threads_dir(jan_data_folder), keep).await
}

/// Delete every Cowork session sandbox whose id is not in `keep`.
///
/// Reads only `sessions_dir`, so it can never reach a chat thread's sandbox, and
/// the thread sweep can never reach a session's.
pub async fn sweep_session_workspaces(
    jan_data_folder: &Path,
    keep: &[String],
) -> Result<usize, String> {
    sweep_workspaces_in(sessions_dir(jan_data_folder), keep).await
}

async fn sweep_workspaces_in(dir: PathBuf, keep: &[String]) -> Result<usize, String> {
    // An empty keep list means "delete everything here", which is never what a
    // caller wants and is exactly what a failed load or a first-run race
    // produces. The sandbox may hold the only copy of the agent's work, so this
    // fails safe: callers that genuinely want a full wipe remove ids one by one.
    if keep.is_empty() {
        return Ok(0);
    }
    let Ok(mut entries) = tokio::fs::read_dir(&dir).await else {
        return Ok(0);
    };
    // Compare against sanitized ids: the directory name is the sanitized form,
    // so a raw id would fail to match its own sandbox and delete a live one.
    let keep: std::collections::HashSet<String> = keep
        .iter()
        .filter_map(|id| thread_segment(id).ok())
        .collect();
    let mut removed = 0;
    while let Ok(Some(entry)) = entries.next_entry().await {
        let Some(name) = entry.file_name().to_str().map(str::to_string) else {
            continue;
        };
        if keep.contains(&name) {
            continue;
        }
        crate::tools::appcontainer::release(&entry.path());
        if tokio::fs::remove_dir_all(entry.path()).await.is_ok() {
            removed += 1;
            // Wipe the host-temp scratch keyed to this id.
            let _ = remove_scratch_dir(&name).await;
        }
    }
    Ok(removed)
}

/// Sanitize a caller-supplied thread id into one safe path segment.
///
/// Stricter than [`workspace_filename`] on purpose: a thread id is generated,
/// never typed, so anything outside `[A-Za-z0-9._-]` is a bug or an attack. Dots
/// are allowed inside the id but a dot-only segment is not, which is what would
/// resolve to the threads directory itself or its parent.
pub fn thread_segment(thread_id: &str) -> Result<String, String> {
    let id = thread_id.trim();
    let ok = !id.is_empty()
        && id.len() <= 128
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-'))
        && !id.chars().all(|c| c == '.');
    if !ok {
        return Err(format!("ERROR: invalid thread id '{thread_id}'"));
    }
    Ok(id.to_string())
}

/// Replace `path` with `bytes` so that a failure part-way leaves the old file
/// whole (Jozkah/jan#238): the new contents go to a uniquely named sibling,
/// which is then renamed over the target. A plain write truncates first, and
/// a full disk or a crash then leaves a user's skill or memory empty.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::sync::atomic::{AtomicU64, Ordering};
    static N: AtomicU64 = AtomicU64::new(0);
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_default();
    let temp = path.with_file_name(format!(
        ".{name}.tmp-{}-{}",
        std::process::id(),
        N.fetch_add(1, Ordering::SeqCst)
    ));
    {
        use std::io::Write as _;
        // `create_new` fails rather than write through a link planted here.
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&temp)?;
        if let Err(e) = file.write_all(bytes) {
            drop(file);
            let _ = std::fs::remove_file(&temp);
            return Err(e);
        }
    }
    std::fs::rename(&temp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&temp);
    })
}

/// Sanitize a caller-supplied entry name into a safe `<stem>.md` filename.
/// Rejects path separators and `..` so the result can never escape the
/// store directory. `.md` is appended if absent.
pub fn workspace_filename(name: &str) -> Result<String, String> {
    let trimmed = name.trim();
    let stem = trimmed.strip_suffix(".md").unwrap_or(trimmed);
    // Checked on the stem, not the input: otherwise a bare "." passes and the
    // guard emits "..md", a name it would itself reject as input.
    // `:` makes a drive-relative name on Windows (`C:x`), which `Path::join`
    // lets replace the base directory entirely (Jozkah/jan#254). The component
    // check covers anything else that is not one plain name, on any platform.
    if stem.is_empty()
        || stem.contains('/')
        || stem.contains('\\')
        || stem.contains(':')
        || stem.contains("..")
        || stem.chars().all(|c| c == '.')
        // Windows drops a trailing dot, so `name.` would alias `name`.
        || stem.ends_with('.')
        || !matches!(
            std::path::Path::new(stem)
                .components()
                .collect::<Vec<_>>()
                .as_slice(),
            [std::path::Component::Normal(_)]
        )
    {
        return Err(format!("ERROR: invalid name '{name}'"));
    }
    Ok(format!("{stem}.md"))
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One package-cache folder per project, stable across calls, named after
    /// the folder; none on Windows, which keeps caches in the synthetic home.
    #[test]
    fn each_project_gets_its_own_stable_package_cache() {
        let a = pkg_cache_dir(Path::new("/home/u/proj"));
        if cfg!(windows) {
            assert_eq!(a, None);
            return;
        }
        let a = a.expect("a cache folder");
        assert_eq!(Some(a.clone()), pkg_cache_dir(Path::new("/home/u/proj")));
        let b = pkg_cache_dir(Path::new("/home/v/proj")).unwrap();
        assert_ne!(a, b, "same name, different project");
        let leaf = a.file_name().unwrap().to_string_lossy().into_owned();
        assert!(leaf.starts_with("proj-"), "{leaf}");
        let odd = pkg_cache_dir(Path::new("/home/u/my proj; rm")).unwrap();
        let leaf = odd.file_name().unwrap().to_string_lossy().into_owned();
        assert!(leaf.chars().all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'), "{leaf}");
    }
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    fn tmp_root(tag: &str) -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!("jan_{tag}_{}_{}", std::process::id(), n))
    }

    fn unique_data_folder() -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        std::env::temp_dir().join(format!("jan_ws_test_{}_{}", std::process::id(), n))
    }

    #[test]
    fn scratch_names_stay_apart_and_plain_ids_keep_theirs() {
        assert_ne!(scratch_dir("a/b"), scratch_dir("a:b"));
        assert_eq!(scratch_dir("s1"), scratch_base().join("jan-agent-s1"));
    }

    #[test]
    fn an_uncreated_workspace_still_overlaps_its_parent() {
        let base = std::env::temp_dir().join(format!("jan-ws-overlap-{}", std::process::id()));
        std::fs::create_dir_all(&base).unwrap();
        let workspace = base.join("not-yet").join("ws");
        assert!(validate_read_root(&base, &workspace, None).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn permanent_store_holds_memory_and_skills() {
        let store = permanent_store(Path::new("/data"));
        assert_eq!(store, Path::new("/data/agent-workspace"));
        assert_eq!(
            store_dir(&store, "memory"),
            Path::new("/data/agent-workspace/memory")
        );
    }

    /// dev's layout: a project keeps its store inside itself.
    #[test]
    fn project_store_is_under_jan_agent() {
        assert_eq!(
            store_dir(&project_store(Path::new("/p")), "memory"),
            Path::new("/p/.jan/agent/memory")
        );
    }

    /// The whole point of the split: a thread sandbox is a sibling of the store,
    /// so no relative path from inside it stays within the sandbox and reaches
    /// memory. `escapes_project` refuses the climb.
    #[test]
    fn thread_workspace_does_not_contain_the_store() {
        let data = Path::new("/data");
        let thread = thread_workspace(data, "abc-123").unwrap();
        assert_eq!(thread, Path::new("/data/agent-workspace/threads/abc-123"));
        assert!(!store_dir(&permanent_store(data), "memory").starts_with(&thread));
    }

    #[tokio::test]
    async fn scratch_dir_lifecycle_is_session_keyed_and_removable() {
        let session: &str = &TestSession::new(format!(
            "lifecycle-{}",
            COUNTER.fetch_add(1, Ordering::SeqCst)
        ));
        let scratch = scratch_dir(session);
        assert!(!scratch.exists());

        let created = ensure_scratch_dir(session).await.unwrap();
        assert_eq!(created, scratch);
        assert!(scratch.is_dir());

        std::fs::write(scratch.join("f"), b"x").unwrap();
        remove_scratch_dir(session).await.unwrap();
        assert!(!scratch.exists());
        // Idempotent.
        remove_scratch_dir(session).await.unwrap();
    }

    /// A scratch whose owner died (kill -9, power loss) has nobody left to
    /// remove it and no `keep` list to rebuild, so the startup sweep collects it
    /// by age. Nothing else in the temp dir is touched, and a fresh scratch
    /// survives the real 24h threshold.
    #[tokio::test]
    async fn stale_scratch_dirs_are_swept_and_fresh_ones_are_not() {
        // A root only this test owns: the sweep deletes by name and age, and
        // pointed at a shared directory it would collect other tests' live
        // scratches -- or a running Jan's.
        let root = unique_data_folder();
        std::fs::create_dir_all(&root).unwrap();
        let orphan = root.join("jan-agent-orphan");
        std::fs::create_dir_all(&orphan).unwrap();
        std::fs::write(orphan.join("spill.txt"), b"leaked").unwrap();
        let bystander = root.join("not-a-scratch");
        std::fs::create_dir_all(&bystander).unwrap();

        assert_eq!(
            sweep_scratch_older_than(&root, SCRATCH_STALE_AFTER).await,
            0,
            "a fresh scratch is live"
        );
        assert!(orphan.is_dir());

        assert_eq!(
            sweep_scratch_older_than(&root, std::time::Duration::ZERO).await,
            1
        );
        assert!(!orphan.exists(), "an abandoned scratch must be collected");
        assert!(
            bystander.is_dir(),
            "swept a directory that is not a scratch"
        );

        let _ = std::fs::remove_dir_all(&root);
    }

    /// The scratch root must never be a pre-planted symlink to another
    /// directory: the sandbox binds it as `/tmp`, so trusting a redirect would
    /// sanction an attacker-selected directory as the session's scratch.
    #[cfg(unix)]
    #[tokio::test]
    async fn scratch_root_refuses_a_pre_planted_symlink() {
        let dir = unique_data_folder();
        let outside = unique_data_folder();
        std::os::unix::fs::symlink(&outside, &dir).unwrap();
        let r = ensure_scratch_dir_path(&dir).await;
        assert!(r.is_err(), "symlinked scratch root accepted: {:?}", r);
        let _ = std::fs::remove_dir_all(&dir);
        let _ = std::fs::remove_dir_all(&outside);
    }

    /// A freshly created scratch root is a real, restrictive directory.
    #[cfg(unix)]
    #[tokio::test]
    async fn scratch_root_creation_is_a_real_private_dir() {
        use std::os::unix::fs::PermissionsExt;
        let dir = unique_data_folder();
        let r = ensure_scratch_dir_path(&dir).await;
        assert_eq!(r.unwrap(), dir);
        let meta = std::fs::symlink_metadata(&dir).unwrap();
        assert!(!meta.file_type().is_symlink());
        assert!(meta.is_dir());
        assert_eq!(meta.permissions().mode() & 0o777, 0o700);
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn thread_segment_rejects_traversal_and_separators() {
        for bad in [
            "", "  ", ".", "..", "...", "../x", "a/b", "a\\b", "a b", "a;b", "a$b", "évil",
        ] {
            assert!(
                thread_segment(bad).is_err(),
                "expected {bad:?} to be rejected"
            );
        }
        assert!(thread_segment(&"a".repeat(129)).is_err(), "over-long id");
    }

    #[test]
    fn thread_segment_accepts_generated_ids() {
        for ok in [
            "01H8XGJWBWBAQ",
            "3f2a9c1e-1234-4c9a-9b7e-000000000000",
            "thread_42",
            "v1.2",
        ] {
            assert_eq!(thread_segment(ok).unwrap(), ok);
        }
        assert_eq!(thread_segment("  padded  ").unwrap(), "padded");
    }

    #[tokio::test]
    async fn ensure_permanent_store_creates_both_kinds() {
        let data = unique_data_folder();
        let root = ensure_permanent_store(&data).await.unwrap();
        assert!(store_dir(&root, "memory").is_dir());
        assert!(store_dir(&root, "skills").is_dir());
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn thread_workspace_lifecycle_is_idempotent() {
        let data = unique_data_folder();
        let dir = ensure_thread_workspace(&data, "t1").await.unwrap();
        assert!(dir.is_dir());
        ensure_thread_workspace(&data, "t1").await.unwrap();

        remove_thread_workspace(&data, "t1").await.unwrap();
        assert!(!dir.exists());
        remove_thread_workspace(&data, "t1").await.unwrap();
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn sweep_removes_only_unknown_threads() {
        let data = unique_data_folder();
        for id in ["live", "dead", "also-dead"] {
            ensure_thread_workspace(&data, id).await.unwrap();
        }
        let removed = sweep_thread_workspaces(&data, &["live".to_string()])
            .await
            .unwrap();
        assert_eq!(removed, 2);
        assert!(thread_workspace(&data, "live").unwrap().is_dir());
        assert!(!thread_workspace(&data, "dead").unwrap().exists());
        let _ = std::fs::remove_dir_all(&data);
    }

    /// The store sits beside `threads/`, so a sweep must never touch it.
    #[tokio::test]
    async fn sweep_leaves_memory_and_skills_alone() {
        let data = unique_data_folder();
        let store = ensure_permanent_store(&data).await.unwrap();
        ensure_thread_workspace(&data, "dead").await.unwrap();

        sweep_thread_workspaces(&data, &[]).await.unwrap();
        assert!(store_dir(&store, "memory").is_dir());
        assert!(store_dir(&store, "skills").is_dir());
        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn sweep_on_a_fresh_install_is_not_an_error() {
        let data = unique_data_folder();
        assert_eq!(sweep_thread_workspaces(&data, &[]).await.unwrap(), 0);
    }

    #[test]
    fn filename_appends_md_once() {
        assert_eq!(workspace_filename("notes").unwrap(), "notes.md");
        assert_eq!(workspace_filename("notes.md").unwrap(), "notes.md");
        assert_eq!(workspace_filename("  notes  ").unwrap(), "notes.md");
    }

    #[test]
    fn filename_rejects_escapes() {
        // Jozkah/jan#254: a drive prefix makes `Path::join` replace the base on
        // Windows, so `store.join("C:x.md")` lands outside the store.
        for bad in [
            "", "  ", "../x", "a/b", "a\\b", "..", "a/../b", "a..b", "C:x", "c:FLINT", "D:x.md",
            "x:y", "C:", "a:b.md", "notes.", "notes..md",
        ] {
            assert!(
                workspace_filename(bad).is_err(),
                "expected {bad:?} to be rejected"
            );
        }
    }

    /// Dot-only and empty-stem names are rejected rather than turned into a
    /// hidden file. A bare "." used to yield "..md" -- contained, but a name the
    /// guard would reject as input.
    #[test]
    fn filename_rejects_dot_only_and_empty_stem() {
        for bad in [".", "..", "...", ".md", "  .md  "] {
            assert!(
                workspace_filename(bad).is_err(),
                "expected {bad:?} to be rejected"
            );
        }
    }
    // Every rejection here is a case where the mount would not mean what the UI
    // says it means, so each is refused rather than silently degraded.
    #[test]
    fn validate_read_root_accepts_a_plain_sibling_folder() {
        let base = tmp_root("vrr_ok");
        let ws = base.join("agent-workspace/threads/t1");
        let repo = base.join("repo");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&repo).unwrap();
        let out = validate_read_root(&repo, &ws, None).unwrap();
        assert_eq!(out, repo.canonicalize().unwrap());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn validate_read_root_refuses_a_folder_that_does_not_exist() {
        let base = tmp_root("vrr_missing");
        let ws = base.join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        assert!(validate_read_root(&base.join("nope"), &ws, None).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn validate_read_root_refuses_a_file() {
        let base = tmp_root("vrr_file");
        let ws = base.join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let file = base.join("a.txt");
        std::fs::write(&file, b"x").unwrap();
        assert!(validate_read_root(&file, &ws, None).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A root containing the workspace would shadow it and would also make
    /// `escapes_project` start returning false for the whole tree.
    #[test]
    fn validate_read_root_refuses_an_ancestor_of_the_workspace() {
        let base = tmp_root("vrr_ancestor");
        let ws = base.join("agent-workspace/threads/t1");
        std::fs::create_dir_all(&ws).unwrap();
        assert!(validate_read_root(&base, &ws, None).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A "read-only" root inside the writable workspace is a lie: writes there
    /// are already allowed.
    #[test]
    fn validate_read_root_refuses_a_descendant_of_the_workspace() {
        let base = tmp_root("vrr_descendant");
        let ws = base.join("ws");
        let inner = ws.join("inner");
        std::fs::create_dir_all(&inner).unwrap();
        assert!(validate_read_root(&inner, &ws, None).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Attaching a folder that contains the Flint data folder would re-expose
    /// settings.json and the provider keys the mask exists to hide.
    #[test]
    fn validate_read_root_refuses_a_root_containing_the_data_folder() {
        let base = tmp_root("vrr_mask");
        let data = base.join("jan-data");
        let ws = data.join("agent-workspace/threads/t1");
        std::fs::create_dir_all(&ws).unwrap();
        assert!(validate_read_root(&base, &ws, Some(&data)).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn validate_read_root_refuses_the_filesystem_root() {
        let base = tmp_root("vrr_fsroot");
        let ws = base.join("ws");
        std::fs::create_dir_all(&ws).unwrap();
        let root = if cfg!(windows) { "C:\\\\" } else { "/" };
        assert!(validate_read_root(Path::new(root), &ws, None).is_err());
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn browse_root_accepts_an_owned_worktree_only() {
        let base = tmp_root("browse_worktree");
        let data = base.join("data");
        let wt = worktrees_dir(&data).join("c0f3").join("8531");
        std::fs::create_dir_all(&wt).unwrap();
        assert!(validate_browse_root(&wt, &data).is_ok());
        // The worktrees directory itself and the workspace stay refused.
        assert!(validate_browse_root(&worktrees_dir(&data), &data).is_err());
        assert!(validate_browse_root(&permanent_store(&data), &data).is_err());
        let project = base.join("project");
        std::fs::create_dir_all(&project).unwrap();
        assert!(validate_browse_root(&project, &data).is_ok());
    }
    // ---- session sandboxes -------------------------------------------------

    #[tokio::test]
    async fn sessions_live_beside_threads_not_inside_them() {
        let data = unique_data_folder();
        let t = ensure_thread_workspace(&data, "id-1").await.unwrap();
        let s = ensure_session_workspace(&data, "id-1").await.unwrap();
        assert_ne!(t, s, "the same id in each space is two directories");
        assert!(!s.starts_with(&t));
        assert!(!t.starts_with(&s));
        assert_eq!(s.parent().unwrap(), sessions_dir(&data));
        let _ = std::fs::remove_dir_all(&data);
    }

    /// The reason for the separate namespace: the thread sweep is handed the
    /// live *thread* ids, which say nothing about which sessions exist. Sharing
    /// one directory would have it delete every session's work.
    #[tokio::test]
    async fn the_two_sweeps_cannot_reach_each_other() {
        let data = unique_data_folder();
        ensure_thread_workspace(&data, "thread-live").await.unwrap();
        let session = ensure_session_workspace(&data, "session-live")
            .await
            .unwrap();
        std::fs::write(session.join("work.txt"), b"the only copy").unwrap();

        // A thread sweep that knows nothing about sessions.
        sweep_thread_workspaces(&data, &["thread-live".to_string()])
            .await
            .unwrap();
        assert!(session.join("work.txt").exists(), "session work survived");

        // And the reverse.
        sweep_session_workspaces(&data, &["session-live".to_string()])
            .await
            .unwrap();
        assert!(thread_workspace(&data, "thread-live").unwrap().is_dir());

        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn a_session_sweep_collects_only_dead_sessions() {
        let data = unique_data_folder();
        ensure_session_workspace(&data, "live").await.unwrap();
        ensure_session_workspace(&data, "dead").await.unwrap();
        let removed = sweep_session_workspaces(&data, &["live".to_string()])
            .await
            .unwrap();
        assert_eq!(removed, 1);
        assert!(session_workspace(&data, "live").unwrap().is_dir());
        assert!(!session_workspace(&data, "dead").unwrap().exists());
        let _ = std::fs::remove_dir_all(&data);
    }

    /// An empty keep list is what a failed load or a first-run race produces,
    /// and the sandbox may hold the only copy of the agent's work. Deleting
    /// everything is never the intent, so it fails safe.
    #[tokio::test]
    async fn an_empty_keep_list_wipes_nothing() {
        let data = unique_data_folder();
        let t = ensure_thread_workspace(&data, "t").await.unwrap();
        let s = ensure_session_workspace(&data, "s").await.unwrap();

        assert_eq!(sweep_thread_workspaces(&data, &[]).await.unwrap(), 0);
        assert_eq!(sweep_session_workspaces(&data, &[]).await.unwrap(), 0);
        assert!(t.is_dir(), "thread sandbox survived an empty keep list");
        assert!(s.is_dir(), "session sandbox survived an empty keep list");

        let _ = std::fs::remove_dir_all(&data);
    }

    #[tokio::test]
    async fn session_workspace_lifecycle_is_idempotent() {
        let data = unique_data_folder();
        let dir = ensure_session_workspace(&data, "s1").await.unwrap();
        assert!(dir.is_dir());
        ensure_session_workspace(&data, "s1").await.unwrap();
        remove_session_workspace(&data, "s1").await.unwrap();
        assert!(!dir.exists());
        remove_session_workspace(&data, "s1").await.unwrap();
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn session_ids_are_sanitized_like_thread_ids() {
        for bad in ["../escape", "a/b", "..", ""] {
            assert!(
                session_workspace(Path::new("/data"), bad).is_err(),
                "expected {bad:?} to be rejected"
            );
        }
    }
}
