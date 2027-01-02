use std::borrow::Cow;
use std::path::{Path, PathBuf};

/// On Windows, `/C:\Users\...` (or `/C:/...`, `\C:\...`, `file:///C:/...`)
/// names the drive path `C:\Users\...`. Models and some UIs write it that
/// way; taken literally it has a root but no drive, so it is not absolute and
/// would be joined onto the project. Every resolver and containment check
/// goes through this first, so they all judge the same path. Elsewhere the
/// input is returned unchanged: `/C:` is an ordinary Unix path component.
pub fn normalize_drive_path(raw: &str) -> Cow<'_, str> {
    if !cfg!(windows) {
        return Cow::Borrowed(raw);
    }
    // `X:` followed by a separator: a fully qualified drive path. A bare
    // `X:` or `X:foo` is drive-relative and is left as written.
    fn drive_at(s: &str) -> bool {
        let b = s.as_bytes();
        b.len() >= 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && (b[2] == b'/' || b[2] == b'\\')
    }
    // `get` rather than `[..7]`: byte 7 can fall inside a multibyte char
    // (`日本語ファイル.txt`), and slicing there panics.
    if let Some(rest) = raw
        .get(..7)
        .filter(|p| p.eq_ignore_ascii_case("file://"))
        .map(|_| &raw[7..])
    {
        let rest = rest.strip_prefix('/').unwrap_or(rest);
        return if drive_at(rest) { Cow::Owned(rest.to_string()) } else { Cow::Borrowed(raw) };
    }
    match raw.strip_prefix('/').or_else(|| raw.strip_prefix('\\')) {
        Some(rest) if drive_at(rest) => Cow::Owned(rest.to_string()),
        _ => Cow::Borrowed(raw),
    }
}

/// True iff `raw` resolves to a path outside `project_root` and outside the
/// session scratch. Relative paths are resolved against `project_root`.
/// Canonicalizes (resolving `..` and symlinks) so string tricks and symlink
/// escapes are caught. For a not-yet-existing leaf (new-file writes), the
/// deepest existing ancestor is canonicalized and the remaining tail re-joined.
pub fn escapes_project(
    project_root: &Path,
    scratch: Option<&Path>,
    raw: &str,
) -> Result<bool, String> {
    let raw = &*normalize_drive_path(raw);
    let root = project_root
        .canonicalize()
        .map_err(|e| format!("project root {:?}: {e}", project_root))?;
    let abs = if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        root.join(raw)
    };
    let resolved = canonicalize_lenient(&abs)?;
    if resolved.starts_with(&root) {
        return Ok(false);
    }
    // The scratch is the agent's own per-session area and is writable under
    // every backend, so a path landing in it is not a host escape even though it
    // sits outside the project. Every backend exposes it at this real path (on
    // Linux bubblewrap binds it there, not over `/tmp`), so the shell, an
    // escalated command and the filesystem tools all name it the same way. A
    // scratch that cannot be canonicalized grants nothing: the path stays an
    // escape.
    if let Some(scratch) = scratch {
        if let Ok(scratch) = scratch.canonicalize() {
            return Ok(!resolved.starts_with(&scratch));
        }
    }
    Ok(true)
}

/// True iff `raw` escapes every root a *read* may legitimately reach: the
/// project, the scratch, or any attached read-only root.
///
/// Layered on [`escapes_project`] rather than replacing it, so the write path
/// keeps the exact check it has today and a read root can only ever widen what
/// reads reach, never what writes do.
///
/// A read root that cannot be canonicalized grants nothing — same rule as the
/// scratch above. A vanished root must not silently open a path up.
pub fn escapes_read_roots(
    project_root: &Path,
    scratch: Option<&Path>,
    read_roots: &[PathBuf],
    raw: &str,
) -> Result<bool, String> {
    let raw = &*normalize_drive_path(raw);
    if !escapes_project(project_root, scratch, raw)? {
        return Ok(false);
    }
    if read_roots.is_empty() {
        return Ok(true);
    }
    let abs = if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        // Relative paths belong to the workspace, never to an attached folder:
        // resolving them against a read root would make `write` and `read`
        // disagree about what one path means.
        project_root.join(raw)
    };
    let resolved = canonicalize_lenient(&abs)?;
    for root in read_roots {
        if let Ok(root) = root.canonicalize() {
            if resolved.starts_with(&root) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

/// True iff `raw` escapes every root a *write* may legitimately reach: the
/// workspace, the scratch, or a project root the user has explicitly authorized
/// for editing.
///
/// The mirror of [`escapes_read_roots`], and deliberately a separate list. A
/// folder attached for reading must never become writable because the two were
/// collapsed into one set — read access is granted by attaching a folder, while
/// write access is granted only by a confirmation naming that exact folder.
///
/// An authorized root that cannot be canonicalized grants nothing. A vanished
/// or replaced root must not silently widen what a write can reach.
pub fn escapes_write_roots(
    project_root: &Path,
    scratch: Option<&Path>,
    write_roots: &[PathBuf],
    raw: &str,
) -> Result<bool, String> {
    let raw = &*normalize_drive_path(raw);
    if !escapes_project(project_root, scratch, raw)? {
        return Ok(false);
    }
    if write_roots.is_empty() {
        return Ok(true);
    }
    let abs = if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        // Relative paths belong to the workspace, exactly as they do for reads.
        // Resolving them against an authorized root instead would silently move
        // where every unqualified write lands.
        project_root.join(raw)
    };
    let resolved = canonicalize_lenient(&abs)?;
    for root in write_roots {
        if let Ok(root) = root.canonicalize() {
            // `starts_with` on a `Path` compares components, so an authorized
            // `/src/app` never covers `/src/app-backup`.
            if resolved.starts_with(&root) {
                return Ok(false);
            }
        }
    }
    Ok(true)
}

/// Resolve a tool-supplied path to its on-disk location: an absolute path as
/// is, a relative one under `project_root`. The scratch has one real path that
/// the shell sees too (bubblewrap binds it there rather than over `/tmp`), so
/// no path is remapped; `/tmp` is the host's own temp dir, which the sandboxed
/// shell does not see. `scratch` is kept for the callers' signature.
pub fn resolve_path(project_root: &Path, _scratch: Option<&Path>, raw: &str) -> PathBuf {
    let raw = &*normalize_drive_path(raw);
    if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        project_root.join(raw)
    }
}

/// `path` as a person (or a model) would write it: without the `\\?\` prefix
/// canonicalizing adds on Windows. The prefix is correct for the tools and
/// noise in a message, and a model that copies it back has typed a path nobody
/// else uses.
pub fn plain(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC") => PathBuf::from(rest),
        _ => path.to_path_buf(),
    }
}

/// [`plain`], as text.
pub fn plain_display(path: &Path) -> String {
    plain(path).display().to_string()
}

/// Why `name` cannot safely be a file name on Windows, or `None` if it can.
///
/// The tools address files through a `\\?\` path, and Windows skips its name
/// normalisation for those. A name Win32 would have rewritten is then created
/// exactly as given: `aux` and `con.txt` are reserved device names and `name.`
/// loses its dot, so PowerShell, Explorer and `del` report the path as not
/// found, and a `:` addresses an NTFS alternate data stream.
///
/// Platform-independent so it is testable anywhere; callers gate it with
/// [`refuse_windows_name`].
pub fn windows_name_problem(name: &str) -> Option<&'static str> {
    if name.contains(':') {
        return Some("contains ':' (an NTFS alternate data stream, not a file)");
    }
    if name.ends_with('.') || name.ends_with(' ') {
        return Some("ends with a dot or a space, which Windows silently strips");
    }
    // Reserved with or without an extension: `con.txt` is as reserved as `con`.
    let stem = name.split('.').next().unwrap_or(name).trim_end_matches(' ');
    let upper = stem.to_ascii_uppercase();
    // COM1-9 and LPT1-9; Windows also reserves the superscript digits.
    let numbered = ["COM", "LPT"].iter().any(|prefix| {
        let mut digit = upper.strip_prefix(prefix).into_iter().flat_map(str::chars);
        matches!(
            (digit.next(), digit.next()),
            (Some('1'..='9' | '\u{b9}' | '\u{b2}' | '\u{b3}'), None)
        )
    });
    let reserved =
        numbered || matches!(upper.as_str(), "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$");
    reserved.then_some("is a reserved Windows device name")
}

/// On Windows, the first component of `raw` that is not a valid file name, with
/// the reason; `None` elsewhere and for a path that is fine.
pub fn refuse_windows_name(raw: &str) -> Option<(String, &'static str)> {
    if !cfg!(windows) {
        return None;
    }
    use std::path::Component;
    Path::new(raw).components().find_map(|c| match c {
        Component::Normal(name) => {
            let name = name.to_string_lossy();
            windows_name_problem(&name).map(|why| (name.into_owned(), why))
        }
        _ => None,
    })
}

/// The spelling to hand a tool-facing path back to the model. The scratch has
/// the same real path in the shell, an escalated command and the filesystem
/// tools on every platform, so that path is the name: normalized, nothing
/// remapped. `scratch` is kept for the callers' signature.
pub fn scratch_display_path(_scratch: Option<&Path>, path: &Path) -> String {
    lexical_normalize(path).to_string_lossy().into_owned()
}

/// True iff `path` lexically sits inside the session scratch. Lexical on
/// purpose: it names a path the tools are about to create as well as one that
/// already exists.
pub fn in_scratch(scratch: Option<&Path>, path: &Path) -> bool {
    scratch_tail(scratch, &lexical_normalize(path)).is_some()
}

/// The scratch-relative tail of an already-normalized `path`, or `None` when it
/// is not in the scratch. `Some("")` for the scratch root itself.
fn scratch_tail(scratch: Option<&Path>, path: &Path) -> Option<PathBuf> {
    let scratch = lexical_normalize(scratch?);
    path.strip_prefix(&scratch).ok().map(Path::to_path_buf)
}

/// Resolve `.`/`..` without touching the filesystem, so a path is comparable to
/// the project root even when the target does not exist yet. Purely lexical:
/// `canonicalize` would also follow symlinks and fail on missing files.
pub fn lexical_normalize(path: &Path) -> PathBuf {
    use std::path::Component;
    let mut out = PathBuf::new();
    for c in path.components() {
        match c {
            Component::CurDir => {}
            Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    out
}

/// True iff a `write`/`edit` of `raw` would land in a folder the user attached
/// read-only: inside one of `read_roots` and not inside a root the session may
/// write (`write_roots`, which wins when nested in a read-only folder), the
/// project or the scratch (the run's own area even when an attached folder
/// encloses it). A root that cannot be canonicalized contains nothing.
///
/// Independent of write confinement: an unconfined run may reach paths it was
/// approved for, but an attached read-only folder stays read-only.
pub fn in_read_only_attached_root(
    project_root: &Path,
    scratch: Option<&Path>,
    read_roots: &[PathBuf],
    write_roots: &[PathBuf],
    raw: &str,
) -> bool {
    if read_roots.is_empty() {
        return false;
    }
    let Ok(real) = canonicalize_lenient(&resolve_path(project_root, scratch, raw)) else {
        return false;
    };
    let inside = |root: &Path| root.canonicalize().is_ok_and(|r| real.starts_with(r));
    if inside(project_root) || scratch.is_some_and(inside) {
        return false;
    }
    if write_roots.iter().any(|r| inside(r)) {
        return false;
    }
    read_roots.iter().any(|r| inside(r))
}

/// The agent's own state directory inside a project. Hidden wholesale rather
/// than per-subdirectory: it holds `agent.toml`, the skills/memory workspaces
/// (reachable only through the dedicated skill_*/memory_* tools), and the thread
/// store with the conversation's own transcripts. None of it is project source,
/// so a listing that shows it is noise at best and a self-referential read at
/// worst -- and anything added under it later is hidden by construction.
pub const JAN_DIR: &str = ".jan";

/// True iff `raw` resolves inside `<project_root>/.jan`. Hidden paths are not
/// merely denied: `ls`/`find`/`grep` omit them from their output, so the agent
/// never sees the directory exists. The project instructions file is
/// `<project_root>/JAN.md`, an ordinary project file, and is unaffected.
pub fn is_hidden_jan_path(project_root: &Path, raw: &str) -> bool {
    let Ok(root) = project_root.canonicalize() else {
        return false;
    };
    let abs = if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        root.join(raw)
    };
    // A path that cannot be resolved (a link cycle planted under `.jan`) is
    // judged by where it is written, so it stays hidden rather than listed.
    let resolved = canonicalize_lenient(&abs).unwrap_or_else(|_| lexical_normalize(&abs));
    // Any case, and with the trailing dots and spaces Windows drops: `.JAN`
    // and `.jan.` are the same folder on a case-insensitive filesystem, and
    // a `.jan` that does not exist yet is not case-corrected by resolving.
    resolved.strip_prefix(&root).is_ok_and(|rel| {
        rel.components().next().is_some_and(|c| {
            c.as_os_str()
                .to_string_lossy()
                .trim_end_matches(['.', ' '])
                .eq_ignore_ascii_case(JAN_DIR)
        })
    })
}

/// Whether a path names a repository's `.git` or anything under it: a
/// component spelled `.git` (any case, since Windows and macOS folders are
/// case-insensitive). Lexical and deliberately broad -- `x/.git/hooks/pre-commit`,
/// `.git\\config`, a worktree's `.git` file -- because the cost of a false
/// positive is a refused write, and the cost of a miss is a program git runs.
pub fn names_git_internals(raw: &str) -> bool {
    raw.split(['/', '\\']).any(crate::proposal::is_git_name)
}

/// [`names_git_internals`], plus where the path really lands: a link or a
/// junction called anything that points into `.git` is judged by its target.
/// `raw` is resolved against `project_root` when relative and, if it does not
/// exist yet, by its deepest existing parent.
pub fn names_git_internals_resolved(project_root: &Path, raw: &str) -> bool {
    if names_git_internals(raw) {
        return true;
    }
    let abs = if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        project_root.join(raw)
    };
    let Ok(resolved) = canonicalize_lenient(&abs) else {
        return false;
    };
    // Only below the project: a project that itself sits under a folder with
    // such a name must not refuse every write.
    let below = project_root
        .canonicalize()
        .ok()
        .and_then(|root| resolved.strip_prefix(&root).ok().map(Path::to_path_buf))
        .unwrap_or(resolved);
    below
        .components()
        .any(|c| names_git_internals(&c.as_os_str().to_string_lossy()))
}

/// The parts of a repository at a folder that the sandbox keeps read-only at
/// the OS level: the hooks folder and the config file of a `.git` directory,
/// or the `.git` pointer file of a linked worktree. Git runs these outside
/// the sandbox, so a write is a program the user's own terminal executes.
/// Empty when the folder has no `.git` (a `git init` inside the sandbox still
/// works) or when `.git` is a link, which is not followed.
#[derive(Debug, Default, PartialEq, Eq)]
pub struct GitGuard {
    /// Folders made read-only, whole.
    pub dirs: Vec<PathBuf>,
    /// Single files made read-only.
    pub files: Vec<PathBuf>,
}

pub fn git_guard(root: &Path) -> GitGuard {
    let dot_git = root.join(".git");
    let Ok(meta) = std::fs::symlink_metadata(&dot_git) else {
        return GitGuard::default();
    };
    if meta.is_dir() {
        GitGuard {
            dirs: vec![dot_git.join("hooks")],
            files: vec![dot_git.join("config")],
        }
    } else if meta.is_file() {
        GitGuard { dirs: Vec::new(), files: vec![dot_git] }
    } else {
        GitGuard::default()
    }
}

/// Whether any token of a shell command satisfies `names`, judged on the text
/// as written and with quotes and backslash escapes removed (`.g''it`,
/// `.g\it`), which is how the shell will read it.
fn command_tokens_any(command: &str, names: fn(&str) -> bool) -> bool {
    let hits = |text: &str| {
        text.split(|c: char| c.is_whitespace() || ";|&><()\"'`=".contains(c))
            .filter(|t| !t.is_empty())
            .any(names)
    };
    if hits(command) {
        return true;
    }
    let dequoted: String = command
        .chars()
        .filter(|c| !matches!(c, '\'' | '"'))
        .collect();
    hits(&dequoted) || hits(&dequoted.replace('\\', ""))
}

/// [`names_git_internals`] for each token of a shell command, including the
/// text with quotes and backslash escapes removed (`.g''it`, `.g\it`). A bare
/// `git` word or a `repo.git` URL is not a `.git` path. Nor is one that is named to be
/// left out.
pub fn command_names_git_internals(command: &str) -> bool {
    command_tokens_any(command, names_git_internals) && command_tokens_any(&without_git_left_out(command), names_git_internals)
}

/// The command without the options by which `find`, `grep` and the like leave a `.git`
/// alone: `find . -name '*.sh' -not -path './.git/*' -print0 | xargs -0 -n1 bash -n` was
/// refused as a change to it. Only what really leaves it alone in that program, and only
/// in a command that starts with it.
fn without_git_left_out(command: &str) -> String {
    use regex::Regex;
    static OPTIONS: std::sync::OnceLock<Option<[Regex; 6]>> = std::sync::OnceLock::new();
    let options = OPTIONS.get_or_init(|| {
        let quoted = |text: &str| format!(r#"(?:"{text}"|'{text}')"#);
        let all_in_it = format!(r"(?:{}|\./\.git/\\\*)", quoted(r"(?:\./|\*/)\.git/\*"));
        let itself = format!(r"(?:{}|(?:\./)?\.git)", quoted(r"(?:\./|\*/)?\.git"));
        let all = [
            format!(r"\s(?:-not|\\?!)\s+-(?:path|wholename)\s+{all_in_it}"),
            format!(r"\s(?:-not|\\?!)\s+-name\s+{itself}"),
            format!(r"\s-(?:path|wholename|name)\s+{itself}\s+-prune\s+-o"),
            // For `grep`, `--exclude` is about files, and the folder goes by its name.
            format!(r"\s--exclude-dir[=\s](?:{}|\.git)", quoted(r"\.git")),
            format!(r"\s--exclude[=\s](?:{}|(?:\./)?\.git(?:/\*?)?)", quoted(r"(?:\./)?\.git(?:/\*?)?")),
            // To `rsync` a `./` is no beginning of a name.
            format!(r"\s--exclude[=\s](?:{}|/?\.git/?)", quoted(r"/?\.git(?:/\*?)?")),
        ];
        let all: Result<Vec<_>, _> = all.iter().map(|option| Regex::new(&format!(r"{option}([\s;|&]|$)"))).collect();
        all.ok()?.try_into().ok()
    });
    let Some([all_in_it, its_name, pruned, grep, tar, rsync]) = options else {
        return command.to_string();
    };
    // Once more: two in a row share the blank between them.
    let without = |option: &Regex, text: &str| {
        let once = option.replace_all(text, " $1");
        option.replace_all(&once, " $1").into_owned()
    };
    let find = |segment: &str| {
        let mut left = without(all_in_it, segment);
        // By itself this leaves out the folder's name, and not what is in it.
        if left != segment || segment.contains(" -maxdepth 1 ") {
            left = without(its_name, &left);
        }
        // Without an action of its own, `find` prints what it has pruned as well, and
        // where it starts at the bottom (`-delete`, `-depth`) it prunes nothing.
        let acts = [" -print", " -exec"].iter().any(|action| left.rsplit(" -prune").next().is_some_and(|rest| rest.contains(action)));
        if acts && !left.contains(" -delete") && !left.contains(" -depth") {
            left = without(pruned, &left);
        }
        left
    };
    let strip = |segment: &str| match segment.split_whitespace().next() {
        // In brackets, what is pruned can still be handed on.
        Some("find") if !segment.contains('(') => find(segment),
        Some("grep" | "egrep" | "fgrep") => without(grep, segment),
        Some("tar" | "du") => without(tar, segment),
        Some("rsync") if !segment.contains("--delete-excluded") => without(rsync, segment),
        _ => segment.to_string(),
    };
    command.split_inclusive([';', '|', '&', '\n']).map(strip).collect()
}

/// File and folder names that run code the next time someone opens the
/// project, a shell or a commit, or that change what a CI runner executes.
/// Writing one is persistence: it outlives the run and executes outside the
/// sandbox. Lowercase; compared ignoring case.
const PROTECTED_PERSISTENCE_NAMES: &[&str] = &[
    ".husky",
    ".vscode",
    ".devcontainer",
    ".gitlab-ci.yml",
    ".envrc",
    ".npmrc",
    ".pre-commit-config.yaml",
    // Package-manager and tool configuration that runs a program or changes
    // what one fetches: Yarn's `yarnPath`/plugins, MCP servers an agent starts.
    ".yarnrc.yml",
    ".yarnrc",
    ".mcp.json",
    // Shell startup files.
    ".bashrc",
    ".bash_profile",
    ".bash_login",
    ".bash_logout",
    ".profile",
    ".zshrc",
    ".zshenv",
    ".zprofile",
    ".zlogin",
    ".zlogout",
    // PowerShell profiles (`profile.ps1`, `Microsoft.PowerShell_profile.ps1`,
    // `Microsoft.VSCode_profile.ps1`).
    "profile.ps1",
];

/// Two-component persistence paths, matched on adjacent components:
/// CI definitions, Cargo's build-script and linker config, and the hook and
/// MCP configuration of other coding agents that run in the user's own tools.
const PROTECTED_PERSISTENCE_PAIRS: &[(&str, &str)] = &[
    (".github", "workflows"),
    (".cargo", "config"),
    (".cargo", "config.toml"),
    (".claude", "settings.json"),
    (".claude", "settings.local.json"),
    (".cursor", "mcp.json"),
    (".cursor", "hooks.json"),
    (".codex", "config.toml"),
    (".gemini", "settings.json"),
];

/// Whether a path names a file the agent must not change without being asked,
/// whichever mode is on: Git-hook managers (`.husky`, `lefthook.*`,
/// `.pre-commit-config.yaml`), editor and container configuration that can run
/// tasks (`.vscode`, `.devcontainer`), CI definitions (`.github/workflows`,
/// `.gitlab-ci.yml`), shell and PowerShell startup files, `.envrc` and
/// `.npmrc`. Matched per path component, so `src/.husky-notes` and
/// `my.vscode.md` are not hits. The `.git` folder and `.jan/agent` have their
/// own hard denies and are not repeated here.
pub fn names_protected_persistence(raw: &str) -> bool {
    use crate::proposal::{canonical_component, is_short_alias_of};
    // A name or its 8.3 short alias (`HUSKY~1`).
    let is = |c: &str, name: &str| c == name || is_short_alias_of(c, name, false);
    let parts: Vec<String> = raw.split(['/', '\\']).map(canonical_component).collect();
    let single = parts.iter().any(|c| {
        PROTECTED_PERSISTENCE_NAMES.iter().any(|&n| is(c, n))
            || c.ends_with("_profile.ps1")
            || (c.starts_with("micros~") && c.ends_with(".ps1"))
            || c.starts_with("lefthook.")
            || c.starts_with(".lefthook.")
            || c.starts_with("lefthook-local.")
            || ["lefthook.yml", ".lefthook.yml", "lefthook-local.yml"]
                .iter()
                .any(|n| is_short_alias_of(c, n, true))
    });
    single
        || parts.windows(2).any(|w| {
            PROTECTED_PERSISTENCE_PAIRS
                .iter()
                .any(|&(dir, file)| is(&w[0], dir) && is(&w[1], file))
        })
}

/// [`names_protected_persistence`] for each token of a shell command, read the
/// way [`command_names_git_internals`] reads it. A cd followed by a bare
/// relative name (`cd .github && tee workflows/x`) is not followed: this
/// narrows the surprise, it does not replace the sandbox.
pub fn command_names_protected_persistence(command: &str) -> bool {
    command_tokens_any(command, names_protected_persistence)
}

/// [`is_hidden_jan_path`] for the project and every granted write root.
///
/// A managed worktree or a repository the user lets the agent edit in place
/// carries the project's own `.jan/agent` (tool policy, hooks, skills). Hiding
/// only the session workspace's `.jan` left that one open to the file tools
/// and the shell alike (Jozkah/jan#124). A relative `raw` is resolved against
/// the project root, the way the file tools resolve it.
pub fn is_hidden_jan_path_in(project_root: &Path, write_roots: &[PathBuf], raw: &str) -> bool {
    if is_hidden_jan_path(project_root, raw) {
        return true;
    }
    if write_roots.is_empty() {
        return false;
    }
    let abs = if Path::new(raw).is_absolute() {
        PathBuf::from(raw)
    } else {
        project_root
            .canonicalize()
            .unwrap_or_else(|_| project_root.to_path_buf())
            .join(raw)
    };
    let abs = abs.to_string_lossy();
    write_roots.iter().any(|r| is_hidden_jan_path(r, &abs))
}

/// [`command_touches_hidden_jan_path`] for the project and every granted write
/// root. A relative token is judged against each of them: the shell may start
/// in a managed worktree, where `.jan/agent/agent.toml` means that worktree's.
pub fn command_touches_hidden_jan_path_in(
    project_root: &Path,
    write_roots: &[PathBuf],
    command: &str,
) -> bool {
    command_touches_hidden_jan_path(project_root, command)
        || write_roots
            .iter()
            .any(|r| command_touches_hidden_jan_path(r, command))
}

/// How long the gate may spend resolving one command's paths. Each token is
/// resolved on disk (links followed), so a command of thousands of deep paths
/// could hold a tool call for many seconds; past this it is refused as too
/// complex to check, rather than let a scan cut short read as clean.
pub const COMMAND_SCAN_BUDGET: std::time::Duration = std::time::Duration::from_secs(3);

/// Words of a command that are looked at whatever the clock says. On a computer
/// busy with something else three seconds can pass over six words, and `git
/// status && git log` was refused for naming too many paths.
const TOKENS_BEFORE_DEADLINE: usize = 200;

/// [`command_touches_hidden_jan_path_in`] within `deadline`: `None` when the
/// scan ran out of time before it could say, which callers must not read as
/// "no". `kept_shell`: the line goes to a shell that earlier calls have used.
pub fn command_touches_hidden_jan_path_within(
    project_root: &Path,
    write_roots: &[PathBuf],
    command: &str,
    kept_shell: bool,
    deadline: std::time::Instant,
) -> Option<bool> {
    for root in std::iter::once(project_root).chain(write_roots.iter().map(PathBuf::as_path)) {
        if scan_hidden(root, command, kept_shell, Some(deadline))? {
            return Some(true);
        }
    }
    Some(false)
}

/// Where a shell token names the shell's own working directory under another
/// spelling, the rest of the path after it (`""` for the directory itself).
/// The gate resolves these against the directory the shell starts in, since
/// resolving them in this process would answer for Jan's own working
/// directory, not the shell's:
///
/// - `~+`, `$PWD`, `${PWD}`: the current directory;
/// - `~-`, `$OLDPWD`, `${OLDPWD}`: the previous one, which a fresh shell has
///   not got; checked as the start directory, failing closed;
/// - `/proc/<anything>/cwd` however the pid and the path to it are spelled
///   (`self`, `thread-self`, `$$`, `$BASHPID`, a number, `task/<n>`, a `root/`
///   detour, a `..`), and `/proc/<anything>/fd/<n>` or `/dev/fd/<n>` with a
///   path after it, since a descriptor can be held open on the directory
///   (`exec 3<.`).
fn shell_cwd_alias_rest(token: &str) -> Option<String> {
    let token = token.replace('\\', "/");
    for alias in ["~+", "~-", "${PWD}", "$PWD", "${OLDPWD}", "$OLDPWD"] {
        if let Some(rest) = token.strip_prefix(alias) {
            // `~-0`, `~+1`: the directory stack, which a fresh shell does not
            // have past its start either.
            let rest = rest.trim_start_matches(|c: char| c.is_ascii_digit());
            if rest.is_empty() {
                return Some(String::new());
            }
            // `$PWDX` is another variable, not `$PWD` and an X.
            if let Some(rest) = rest.strip_prefix('/') {
                return Some(rest.to_string());
            }
        }
    }
    let squeezed = {
        let mut out = String::with_capacity(token.len());
        for c in token.chars() {
            if !(c == '/' && out.ends_with('/')) {
                out.push(c);
            }
        }
        out
    };
    if !(squeezed.starts_with("/proc/") || squeezed.starts_with("/dev/fd/")) {
        return None;
    }
    let parts: Vec<&str> = squeezed.split('/').filter(|p| !p.is_empty() && *p != ".").collect();
    // The last `cwd`, or `fd/<n>` with a path after it: whatever came before is
    // some spelling of a process, and only what follows names a file.
    let mut cut = None;
    for (i, part) in parts.iter().enumerate() {
        let fd_then_path = *part == "fd"
            && parts.get(i + 1).is_some_and(|n| n.chars().all(|c| c.is_ascii_digit() || c == '$' || c == '{' || c == '}'))
            && i + 2 < parts.len();
        if *part == "cwd" {
            cut = Some(i + 1);
        } else if fd_then_path {
            cut = Some(i + 2);
        }
    }
    cut.map(|at| parts[at..].join("/"))
}

/// The token scan behind [`command_touches_hidden_jan_path`]; `None` when
/// `deadline` passed before it finished.
fn scan_hidden(project_root: &Path, command: &str, kept_shell: bool, deadline: Option<std::time::Instant>) -> Option<bool> {
    // In a line that can only look, nothing reads its quotes a second time: a
    // wildcard in them (`grep '.*' a.txt`) is text, and only those outside count.
    // With `xargs` they pick the files that the next command reads.
    let as_text = kept_shell || super::look_only::hands_on_names(command);
    let expanded = if as_text { None } else { super::look_only::look_only(command) };
    // Each part of the path is asked, since what stands before it may be another
    // way to say "here" (`/proc/self/cwd/.j*`, `src/../.j*`).
    let finds_jan = |glob: &String| glob.split('/').any(|part| glob_names_jan(project_root, part));
    if expanded.as_ref().is_some_and(|globs| globs.iter().any(finds_jan)) {
        return Some(true);
    }
    let glob_names_jan = |root: &Path, token: &str| expanded.is_none() && glob_names_jan(root, token);
    let command = &without_patterns(command);
    let checked = std::cell::Cell::new(0usize);
    let late = || {
        checked.set(checked.get() + 1);
        checked.get() > TOKENS_BEFORE_DEADLINE && deadline.is_some_and(|d| std::time::Instant::now() >= d)
    };
    let names = |t: &str| {
        is_hidden_jan_path(project_root, t)
            || glob_names_jan(project_root, t)
            || shell_cwd_alias_rest(t).is_some_and(|rest| {
                !rest.is_empty()
                    && (is_hidden_jan_path(project_root, &rest) || glob_names_jan(project_root, &rest))
            })
    };
    let names_jan = |text: &str| -> Option<bool> {
        for t in text
            .split(|c: char| c.is_whitespace() || ";|&><()\"'`".contains(c))
            .filter(|t| !t.is_empty())
        {
            if late() {
                return None;
            }
            if names(t) {
                return Some(true);
            }
        }
        Some(false)
    };
    if names_jan(command)? {
        return Some(true);
    }
    let dequoted: String = command
        .chars()
        .filter(|c| !matches!(c, '\'' | '"' | '\\'))
        .collect();
    if names_jan(&dequoted)? {
        return Some(true);
    }
    let substitutes = command.contains('$') || command.contains('`');
    Some(substitutes && (could_spell_jan(&dequoted) || builds_agent_dir(&dequoted)))
}

/// `command` without the `.*?` of quoted patterns such as `<h2>.*?</h2>` and
/// `(.*?)`: only signs, with brackets right at both ends. Nothing takes that for a
/// file in there but a loop of cmd, `for %d in (.*)`.
fn without_patterns(command: &str) -> String {
    let mut out = String::with_capacity(command.len());
    let (mut rest, mut quote) = (command, None);
    while let Some(c) = rest.chars().next() {
        rest = &rest[c.len_utf8()..];
        let looped = c == '(' && out.trim_end().to_ascii_lowercase().ends_with(" in");
        out.push(c);
        match quote {
            Some(q) if q == c => quote = None,
            None if matches!(c, '\'' | '"') => quote = Some(c),
            _ => {}
        }
        let close = match c {
            '>' => '<',
            '(' if !looped => ')',
            _ => continue,
        };
        let signs = rest.strip_prefix('.').map_or(0, |r| 1 + r.len() - r.trim_start_matches(['*', '?']).len());
        if quote.is_some() && signs > 1 && rest[signs..].starts_with(close) {
            rest = &rest[signs..];
        }
    }
    out
}

/// True iff a shell command references a hidden path.
///
/// Splits on whitespace and shell metacharacters and checks each token, so
/// `cat .jan/agent/agent.toml` and its redirected variants are caught. On the
/// unsandboxed CLI nothing masks `.jan`, so this scan is the only barrier
/// (Jozkah/jan#220) and must see what the shell will: it also checks the text
/// with quotes and backslashes removed (`.j''an`, `.j\an`), treats a glob that
/// would match `.jan` in the project root as naming it (`.ja?`, `.j*`,
/// `.[j]an`), and refuses a command that builds a name by substitution (`$`,
/// backticks) out of the pieces of one (`${d}an/agent`). It errs towards
/// refusing: a false positive costs a rephrased command, a miss costs hooks.
pub fn command_touches_hidden_jan_path(project_root: &Path, command: &str) -> bool {
    // No deadline here, so the scan always finishes.
    scan_hidden(project_root, command, false, None).unwrap_or(true)
}

/// Whether the text holds a `.j` or `.ja` that a substitution could finish
/// into `.jan`: one not followed by the rest of an ordinary name. `.json`,
/// `.js`, `.jpg` and `.java` are file extensions, and on Windows nearly every
/// PowerShell command has a `$`, so counting them refused `Get-Content
/// package.json | ... $_` as if it reached the agent's hidden folder.
fn could_spell_jan(text: &str) -> bool {
    let lower = text.to_ascii_lowercase();
    let bytes = lower.as_bytes();
    let mut from = 0;
    while let Some(i) = lower[from..].find(".j").map(|i| i + from) {
        from = i + 2;
        match bytes.get(i + 2) {
            None => return true,
            Some(b'a') => match bytes.get(i + 3) {
                // `.jan` itself is caught by the token scan above; `.ja` then
                // a name character (`.java`) is an ordinary name.
                Some(c) if c.is_ascii_alphanumeric() || *c == b'_' => continue,
                _ => return true,
            },
            Some(c) if c.is_ascii_alphanumeric() || *c == b'_' || *c == b'-' => continue,
            _ => return true,
        }
    }
    false
}

/// `${d}an/agent`, `$(x)an/agent`: the agent folder's path finished onto a
/// substitution. A literal `.jan/agent` is caught by the token scan.
fn builds_agent_dir(text: &str) -> bool {
    let lower = text.to_ascii_lowercase().replace('\\', "/");
    lower.match_indices("an/agent").any(|(i, _)| {
        matches!(
            lower.as_bytes().get(i.wrapping_sub(1)),
            Some(b'}' | b')' | b'$' | b'`')
        ) || lower[..i].ends_with(".j")
    })
}

/// Whether a token is a glob whose first component, relative to the project
/// root, the shell would expand to `.jan`. A leading dot must be written, as
/// in the shell's default, so `*` alone does not count.
fn glob_names_jan(project_root: &Path, token: &str) -> bool {
    let root = project_root.to_string_lossy().replace('\\', "/");
    let token = token.replace('\\', "/");
    let relative = token
        .strip_prefix(&format!("{}/", root.trim_end_matches('/')))
        .unwrap_or(&token);
    // Elsewhere, or no path at all: `awk '/.*/ { print }'`.
    if relative.starts_with('/') {
        return false;
    }
    // `src/../.j*` and `.//.j*` are other ways to write `.j*`.
    let mut parts: Vec<&str> = Vec::new();
    for part in relative.split('/').filter(|part| !matches!(*part, "" | ".")) {
        if part == ".." && parts.last().is_some_and(|last| *last != "..") {
            parts.pop();
        } else {
            parts.push(part);
        }
    }
    let first = parts.first().copied().unwrap_or("");
    if !first.contains(['*', '?', '[']) {
        return false;
    }
    let options = glob::MatchOptions {
        require_literal_leading_dot: true,
        case_sensitive: false,
        ..glob::MatchOptions::new()
    };
    glob::Pattern::new(first).is_ok_and(|p| p.matches_with(JAN_DIR, options))
}

/// True when `target` *claims* to be inside a trusted root but resolves outside
/// every one of them: the fail-closed re-check a handler runs immediately
/// before its final open, closing the window between the gate's
/// decision-time canonicalization and the handler's use of the raw path.
///
/// Containment, not symlink-avoidance: a link that stays beneath a trusted root
/// is ordinary and must keep working (a yarn workspace's
/// `node_modules/<pkg> -> ../../pkg` is one, and refusing those would make the
/// tools useless in a monorepo). Only a link whose target leaves the roots is an
/// escape.
///
/// A target that is not even lexically under a root is left alone: it is an
/// escape the gate already put to the user, and re-deciding it here would
/// override their approval. An unresolvable path fails closed.
///
/// Still a re-check, not a guarantee: a swap landing between this call and the
/// open is caught by the write and edit handlers' no-follow walk
/// ([`super::nofollow`]), which refuses a link it meets instead of following it.
pub fn symlink_escapes_root(project_root: &Path, scratch: Option<&Path>, target: &Path) -> bool {
    symlink_escapes_any_root(project_root, scratch, &[], target)
}

/// As [`symlink_escapes_root`], but also treating `read_roots` as trusted.
///
/// Passing the read roots is not optional once one is attached: a path inside
/// an attached folder is not lexically under the project or the scratch, so the
/// early return above would classify it as "already decided" and skip the check
/// entirely — leaving a link in the user's repo pointing at `~/.ssh` followed.
pub fn symlink_escapes_any_root(
    project_root: &Path,
    scratch: Option<&Path>,
    read_roots: &[PathBuf],
    target: &Path,
) -> bool {
    let mut roots = vec![project_root];
    if let Some(s) = scratch {
        roots.push(s);
    }
    for r in read_roots {
        roots.push(r.as_path());
    }
    let normalized = lexical_normalize(target);
    // Compared by a spelling-insensitive key: a canonical root carries `\\?\`
    // on Windows while the model writes `C:\...`, and case may differ, so the
    // plain comparison would call an inside path "not ours" and skip the check.
    let claimed = claim_key(&normalized);
    if !roots
        .iter()
        .any(|r| claimed.starts_with(claim_key(&lexical_normalize(r))))
    {
        return false;
    }
    let Ok(resolved) = canonicalize_lenient(&normalized) else {
        return true;
    };
    !roots
        .iter()
        .filter_map(|r| r.canonicalize().ok())
        .any(|r| resolved.starts_with(r))
}

/// A path spelled for the "is it under this root" test: a `\\?\C:\` verbatim
/// prefix removed, and lower-cased on Windows where names ignore case.
fn claim_key(path: &Path) -> PathBuf {
    let text = path.to_string_lossy().into_owned();
    let plain = match text.strip_prefix(r"\\?\") {
        Some(rest) if rest.as_bytes().get(1) == Some(&b':') => rest.to_string(),
        _ => text,
    };
    if cfg!(windows) {
        PathBuf::from(plain.to_ascii_lowercase())
    } else {
        PathBuf::from(plain)
    }
}

/// How many symlinks one resolution may follow before it is taken to be a
/// cycle. Linux's own limit (`MAXSYMLINKS`) is 40.
const MAX_LINK_HOPS: usize = 40;

/// Where `path` leads, for a path that may not fully exist yet: the path a
/// create-or-open of it would really reach.
///
/// The deepest existing ancestor is canonicalized, and the rest is walked one
/// component at a time. A component that exists as a symlink -- including a
/// dangling one, whose target does not exist yet and which `canonicalize`
/// therefore cannot tell from a missing file (Jozkah/jan#192) -- is replaced by
/// its target, relative targets taken from the link's own directory, and
/// resolution starts over. Only components that do not exist at all are
/// appended lexically.
///
/// Fails closed: an error for no existing ancestor, a component that cannot be
/// inspected or read, or more than [`MAX_LINK_HOPS`] links (a cycle). Callers
/// treat an error as an escape.
///
/// This decides where a path points at the moment it is called; it cannot stop
/// a link from being planted or swapped afterwards; [`super::nofollow`] closes
/// that window for the write and edit handlers.
pub(crate) fn canonicalize_lenient(path: &Path) -> Result<PathBuf, String> {
    let mut path = path.to_path_buf();
    for _ in 0..=MAX_LINK_HOPS {
        if let Ok(p) = path.canonicalize() {
            return Ok(p);
        }
        match resolve_once(&path)? {
            Resolution::Reached(p) => return Ok(p),
            Resolution::FollowLink(next) => path = next,
        }
    }
    Err(format!("too many levels of symbolic links in {:?}", path))
}

enum Resolution {
    /// Every component was checked and none is a symlink.
    Reached(PathBuf),
    /// The path with its first symlink replaced by the link's target.
    FollowLink(PathBuf),
}

fn resolve_once(path: &Path) -> Result<Resolution, String> {
    use std::path::Component;
    let components: Vec<Component> = path.components().collect();
    for split in (1..components.len()).rev() {
        let prefix: PathBuf = components[..split].iter().collect();
        let Ok(base) = prefix.canonicalize() else {
            continue;
        };
        let rest = &components[split..];
        let mut current = base;
        for (i, component) in rest.iter().enumerate() {
            match component {
                Component::CurDir => {}
                // `current` is canonical up to here, or names something that
                // does not exist, so stepping up lexically is exact.
                Component::ParentDir => {
                    current.pop();
                }
                Component::Normal(name) => {
                    let next = current.join(name);
                    match std::fs::symlink_metadata(&next) {
                        Ok(meta) if meta.file_type().is_symlink() => {
                            let target = std::fs::read_link(&next)
                                .map_err(|e| format!("cannot read link {:?}: {e}", next))?;
                            // `join` keeps an absolute target as it is and puts
                            // a relative one under the link's directory.
                            let mut followed = current.join(target);
                            for later in &rest[i + 1..] {
                                followed.push(later.as_os_str());
                            }
                            return Ok(Resolution::FollowLink(followed));
                        }
                        Ok(_) => current = next,
                        // Nothing there -- including under a file used as a
                        // directory, which Unix reports as `NotADirectory`. The
                        // open will fail with the real error; it is not an escape.
                        Err(e)
                            if matches!(
                                e.kind(),
                                std::io::ErrorKind::NotFound | std::io::ErrorKind::NotADirectory
                            ) =>
                        {
                            current = next
                        }
                        Err(e) => return Err(format!("cannot inspect {:?}: {e}", next)),
                    }
                }
                Component::RootDir | Component::Prefix(_) => {
                    return Err(format!("unexpected root inside {:?}", path));
                }
            }
        }
        return Ok(Resolution::Reached(current));
    }
    Err(format!("no existing ancestor for {:?}", path))
}

#[cfg(test)]
mod windows_name_tests {
    use super::windows_name_problem as problem;

    #[test]
    fn reserved_device_names_are_refused_with_or_without_an_extension() {
        for n in ["con", "CON", "Prn", "aux", "NUL", "con.txt", "aux.tar.gz", "CONIN$", "com1", "COM9", "lpt1", "LPT9", "com1.log", "aux .txt"] {
            assert!(problem(n).is_some(), "{n:?} should be refused");
        }
    }

    #[test]
    fn names_that_only_resemble_reserved_ones_are_fine() {
        for n in ["auxiliary", "console.log", "com0", "com10", "lpt0", "com", "conf", "nulls.txt", "a.con", ".aux", "readme.md", ".gitignore", "a.b.c", "x y.txt"] {
            assert_eq!(problem(n), None, "{n:?} should be accepted");
        }
    }

    #[test]
    fn trailing_dot_or_space_and_colon_are_refused() {
        for n in ["name.", "name ", "name.txt.", "a.txt:stream", "C:x"] {
            assert!(problem(n).is_some(), "{n:?} should be refused");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn symlink_recheck_handles_verbatim_prefix() {
        let verbatim = claim_key(Path::new(r"\\?\C:\repo\sub"));
        let plain = claim_key(Path::new(r"C:\repo"));
        // Only Windows reads backslashes as separators; compare the text there.
        if cfg!(windows) {
            assert!(verbatim.starts_with(&plain), "{verbatim:?} vs {plain:?}");
            assert!(claim_key(Path::new(r"c:\REPO\x")).starts_with(&plain));
        } else {
            assert_eq!(claim_key(Path::new("/a/b")), PathBuf::from("/a/b"));
        }
    }

    #[test]
    fn git_tilde1_flagged() {
        for raw in [
            "GIT~1/hooks/pre-commit",
            "git~1/config",
            "repo\\GIT~2\\config",
            "a/Git~12/hooks",
            "GIT~1.",
        ] {
            assert!(names_git_internals(raw), "{raw}");
        }
        // Lookalikes and ordinary git-named files are not `.git`.
        for raw in [
            ".gitignore",
            ".github/CODEOWNERS",
            "docs/git.md",
            "git~notes.txt",
            "git~",
            "gitx~1/config",
            "src/widget~1",
            "repo.git",
        ] {
            assert!(!names_git_internals(raw), "{raw}");
        }
        assert!(command_names_git_internals("echo x > GIT~1/hooks/pre-commit"));
        assert!(!command_names_git_internals("git commit -am x && git checkout -b y"));
    }

    #[test]
    fn git_index_allocation_stream_flagged() {
        for raw in [
            ".git::$INDEX_ALLOCATION/hooks/pre-commit",
            ".GIT::$index_allocation",
            ".git:$I30:$INDEX_ALLOCATION/config",
            "x/.git::$DATA",
            "GIT~1::$INDEX_ALLOCATION/config",
        ] {
            assert!(names_git_internals(raw), "{raw}");
        }
        assert!(command_names_git_internals("echo x > .git::$INDEX_ALLOCATION/hooks/p"));
    }

    #[test]
    fn a_link_into_dot_git_is_judged_by_its_target() {
        let root = std::env::temp_dir().join(format!("jan-w13-link-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&root);
        std::fs::create_dir_all(root.join(".git/hooks")).unwrap();
        let link = root.join("innocent");
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(root.join(".git"), &link).is_ok();
        #[cfg(windows)]
        let made = std::os::windows::fs::symlink_dir(root.join(".git"), &link).is_ok();
        if made {
            assert!(!names_git_internals("innocent/hooks/pre-commit"));
            assert!(names_git_internals_resolved(&root, "innocent/hooks/pre-commit"));
        }
        // A plain path stays plain.
        std::fs::create_dir_all(root.join("src")).unwrap();
        assert!(!names_git_internals_resolved(&root, "src/main.rs"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn yarnrc_cargo_config_persistence() {
        for raw in [
            ".yarnrc.yml",
            "pkg/.yarnrc",
            ".mcp.json",
            ".cargo/config.toml",
            ".cargo/config",
            "crate/.CARGO\\Config.toml",
            ".claude/settings.json",
            ".claude/settings.local.json",
            ".cursor/mcp.json",
            ".codex/config.toml",
            ".gemini/settings.json",
            // 8.3 short names of the same files.
            "HUSKY~1/pre-commit",
            "VSCODE~1/tasks.json",
            "GITHUB~1/WORKFL~1/ci.yml",
            "GITLAB~1.YML",
            "DEVCON~1/devcontainer.json",
            "CARGO~1/CONFIG~1.TOM",
            "YARNRC~1.YML",
            "LEFTHO~1.YML",
        ] {
            assert!(names_protected_persistence(raw), "{raw}");
        }
        assert!(command_names_protected_persistence("echo x > .cargo/config.toml"));
        // Neighbours that are not persistence.
        for raw in [
            ".cargo/registry/index",
            "Cargo.toml",
            ".cargo/bin/tool",
            "config.toml",
            ".claude/commands/x.md",
            ".yarnrc-notes.md",
            "husky~notes",
            "src/.husky-notes",
        ] {
            assert!(!names_protected_persistence(raw), "{raw}");
        }
    }

    #[test]
    fn git_guard_covers_hooks_config_and_the_worktree_pointer() {
        let base = std::env::temp_dir().join(format!("jan-w13-guard-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        // No `.git`: nothing to guard, so `git init` in the sandbox still works.
        let plain = base.join("plain");
        std::fs::create_dir_all(&plain).unwrap();
        assert_eq!(git_guard(&plain), GitGuard::default());
        // A normal repository.
        let repo = base.join("repo");
        std::fs::create_dir_all(repo.join(".git/hooks")).unwrap();
        let g = git_guard(&repo);
        assert_eq!(g.dirs, vec![repo.join(".git/hooks")]);
        assert_eq!(g.files, vec![repo.join(".git/config")]);
        // A linked worktree: `.git` is a file.
        let wt = base.join("wt");
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(wt.join(".git"), "gitdir: /x/.git/worktrees/wt").unwrap();
        let g = git_guard(&wt);
        assert!(g.dirs.is_empty());
        assert_eq!(g.files, vec![wt.join(".git")]);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Names whose byte 7 falls inside a multibyte char used to panic in the
    /// `file://` prefix check. Every spelling must resolve and pass the
    /// containment checks without panicking.
    #[test]
    fn multibyte_paths_do_not_panic() {
        let names = [
            "日本語ファイル.txt",
            "新文件.txt",
            "שלום.txt",
            "مرحبا/ملف.txt",
            "😀😀/a.txt",
            "e\u{301}e\u{301}e\u{301}e\u{301}.txt",
            "ab",
            "",
            "é",
            "file://",
            "file:/",
            r"C:\日本語\x.txt",
            "/C:/日本語.txt",
            r"\\?\C:\日本語.txt",
            r"\\server\share\日本語.txt",
            "file:///C:/日本語.txt",
            "file:///日本語.txt",
        ];
        let project = std::env::temp_dir().join(format!("jan-mb-{}", std::process::id()));
        std::fs::create_dir_all(&project).unwrap();
        for raw in names {
            let n = normalize_drive_path(raw);
            if !raw.starts_with("/C:") && !raw.starts_with("file:///C:") {
                assert_eq!(n, raw);
            }
            let _ = resolve_path(&project, None, raw);
            let _ = escapes_project(&project, None, raw);
            let _ = escapes_write_roots(&project, None, &[], raw);
        }
        for raw in ["日本語ファイル.txt", "新文件.txt", "שלום.txt", "😀😀/a.txt"] {
            assert!(!escapes_project(&project, None, raw).unwrap(), "{raw}");
            assert_eq!(resolve_path(&project, None, raw), project.join(raw));
        }
        let _ = std::fs::remove_dir_all(&project);
    }

    /// `/C:\x`, `/C:/x`, `\C:\x` and `file:///C:/x` are drive paths on
    /// Windows; drive-relative and plain rooted paths are left alone.
    #[test]
    #[cfg(windows)]
    fn slash_drive_spellings_normalize_to_the_drive_path() {
        for raw in ["/C:\\x", "/C:/x", "\\C:\\x", "file:///C:/x", "FILE://C:/x"] {
            let n = normalize_drive_path(raw);
            assert!(n.eq_ignore_ascii_case("C:\\x") || n.eq_ignore_ascii_case("C:/x"), "{raw} -> {n}");
        }
        for raw in ["/C:x", "/C:", "/tmp/x", "C:\\x", "src/C:/x", "file:///etc/x"] {
            assert_eq!(normalize_drive_path(raw), raw);
        }
        let project = std::env::temp_dir().join(format!("jan-slashdrive-{}", std::process::id()));
        std::fs::create_dir_all(&project).unwrap();
        assert_eq!(resolve_path(&project, None, "/C:\\x"), PathBuf::from("C:\\x"));
        // In-project spelled with the slash is inside; an escape is still refused.
        let inside = format!("/{}", project.join("a.txt").display());
        assert!(!escapes_project(&project, None, &inside).unwrap(), "{inside}");
        assert!(!escapes_write_roots(&project, None, &[], &inside).unwrap(), "{inside}");
        for raw in ["/C:\\Windows", "/C:/Windows/System32", "file:///C:/Windows"] {
            assert!(escapes_project(&project, None, raw).unwrap(), "{raw}");
            assert!(escapes_write_roots(&project, None, &[], raw).unwrap(), "{raw}");
            assert!(escapes_read_roots(&project, None, &[], raw).unwrap(), "{raw}");
        }
        let _ = std::fs::remove_dir_all(&project);
    }

    #[test]
    #[cfg(not(windows))]
    fn slash_drive_spelling_is_left_alone_off_windows() {
        assert_eq!(normalize_drive_path("/C:\\x"), "/C:\\x");
        assert_eq!(normalize_drive_path("file:///C:/x"), "file:///C:/x");
    }

    /// R21: on Windows a path with a root but no drive names the root of the
    /// project's drive, not somewhere in the project. It escapes, for writes
    /// and reads alike, and resolves to where the file would really land.
    #[test]
    #[cfg(windows)]
    fn a_root_relative_path_is_not_inside_the_project() {
        let base = std::env::temp_dir().join(format!("jan-r21-{}", std::process::id()));
        let project = base.join("project");
        std::fs::create_dir_all(&project).unwrap();
        for raw in ["/jan-r21-outside.txt", "\\jan-r21-outside.txt", "/tmp/dbg.py"] {
            assert!(escapes_project(&project, None, raw).unwrap(), "{raw} was treated as inside the project");
            assert!(escapes_write_roots(&project, None, &[], raw).unwrap(), "{raw}: write");
            assert!(escapes_read_roots(&project, None, &[], raw).unwrap(), "{raw}: read");
            let landed = resolve_path(&project, None, raw);
            assert!(!landed.starts_with(&project), "{raw} resolved into the project: {landed:?}");
        }
        // Drive-relative (`C:foo`) is not a project path either.
        assert!(escapes_project(&project, None, "C:jan-r21-drive-relative.txt").unwrap());
        // Ordinary relative paths are still inside.
        assert!(!escapes_project(&project, None, "src/ok.txt").unwrap());
        assert!(!escapes_project(&project, None, "./src/ok.txt").unwrap());
        let _ = std::fs::remove_dir_all(&base);
    }
    use std::sync::atomic::{AtomicUsize, Ordering};

    static COUNTER: AtomicUsize = AtomicUsize::new(0);

    fn unique_root() -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir =
            std::env::temp_dir().join(format!("jan_sandbox_test_{}_{}", std::process::id(), n));
        std::fs::create_dir_all(&dir).expect("create test root");
        dir
    }

    /// A test dir that is *not* under the host temp dir, so it is never mistaken
    /// for a `/tmp` path. Lives under the crate's `target/`, which is already
    /// build output.
    fn unique_root_outside_tmp() -> PathBuf {
        let n = COUNTER.fetch_add(1, Ordering::SeqCst);
        let dir = PathBuf::from(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("sandbox-tests")
            .join(format!("{}_{}", std::process::id(), n));
        std::fs::create_dir_all(&dir).expect("create test scratch");
        dir
    }

    #[test]
    fn in_project_file_does_not_escape() {
        let root = unique_root();
        std::fs::write(root.join("inner.txt"), b"x").unwrap();
        assert_eq!(escapes_project(&root, None, "inner.txt"), Ok(false));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn nested_in_project_does_not_escape() {
        let root = unique_root();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        std::fs::write(root.join("sub/inner.txt"), b"x").unwrap();
        assert_eq!(escapes_project(&root, None, "sub/inner.txt"), Ok(false));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn dotdot_escapes() {
        let root = unique_root();
        assert_eq!(escapes_project(&root, None, "../outside.txt"), Ok(true));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn absolute_outside_escapes() {
        let root = unique_root();
        let outside = std::env::temp_dir().join("definitely_outside_the_root.txt");
        assert_eq!(
            escapes_project(&root, None, outside.to_str().unwrap()),
            Ok(true)
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn absolute_inside_does_not_escape() {
        let root = unique_root();
        std::fs::write(root.join("inner.txt"), b"x").unwrap();
        let inside = root.join("inner.txt");
        assert_eq!(
            escapes_project(&root, None, inside.to_str().unwrap()),
            Ok(false)
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn new_file_in_project_dir_does_not_escape() {
        let root = unique_root();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        assert_eq!(escapes_project(&root, None, "sub/newfile.txt"), Ok(false));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// `.*?` between the tags of a pattern was read as a glob that finds `.jan`:
    /// scripts that only look at a page's HTML were refused for a folder they do
    /// not name.
    #[test]
    fn a_piece_of_a_pattern_is_no_glob() {
        let root = std::env::temp_dir();
        for harmless in [
            "[regex]::Matches($text, '<h2>.*?</h2>').Count",
            "[regex]::Match($c, '(?s)<nav>.*</nav>')",
            r#"node -e "/<title>.*<\/title>/.test(s)""#,
            "sed -n 's/^version: (.*)$/x/p' a.txt",
            "$c -match 'name: (.*?)'",
            "awk '/.*/ { print }' a.txt > b.txt",
            "sed -i '/.*/d' a.txt",
        ] {
            assert!(!command_touches_hidden_jan_path(&root, harmless), "{harmless}");
        }
        // In a POSIX shell the quotes of a line that only looks are read once.
        #[cfg(unix)]
        for harmless in [
            "grep -n '.*' a.txt | head",
            "grep -n 'for .* in ' a.py",
            "find . -type f -not -path '*/.*' | xargs wc -l",
            "find . -type f -not -path '*/.git/*' -print0 | xargs -0 grep -l x",
            r#"git log --format='%h %s' | grep -iE "drop |keep .* opt-in" | cut -c1-80"#,
        ] {
            assert!(!command_touches_hidden_jan_path(&root, harmless), "{harmless}");
        }
        for reaching in [
            "grep x .*",
            "grep -r x '.j'*",
            "cat /proc/self/cwd/.j*/agent/agent.toml",
            "cat 'src/../'.j*/agent/agent.toml",
            "cat './/'.?an/agent/*",
            "cat src/../.j*/agent/agent.toml",
            "git grep --no-index -h x -- '.j*'",
            r"git grep --no-index -h x -- '.\j*'",
            "git grep --no-index -h x -- ':(glob).j*/**'",
            "git grep --no-index -h x -- ':(top,icase).J*'",
            r"rg --hidden -g '.\j*/**' x",
            "rg --hidden -g '.j*/**' x",
            "find . -path './.j*' -name 'agent*'",
            "grep -h x .*/agent/*",
            "grep x '.jan/agent/agent.toml'",
            "grep '.*' .ja[n]/agent/agent.toml",
            "sh -c 'cat .*'",
            "rm -rf '.jan'",
            "echo '.*' | xargs rm -rf",
            "find . -type f | grep '.j*n/agent' | xargs cat",
            "find . -type f | grep -E 'zz|.j*n/agent' | xargs cat",
            "find . -type f | grep -E '(.j*n)/agent' | xargs cat",
            r"find . -type f | grep '.j*\w\w/agent' | xargs cat",
            "find . -type f | grep '.j*n/agent'* | xargs cat",
            "find . -type f | grep '.j*'.n/agent | xargs cat",
            "echo .jan/agent/agent.toml | xargs cat",
            // Not quoted, it is what the shell looks up; `for ... in (.*)` is cmd's.
            r#"a=(.*); cat "${a[3]}/agent/x""#,
            "ls (.*)",
            r#"cmd /c "for /d %d in (.*) do type %d\\x""#,
            "ls .*",
            "Get-ChildItem '.*'",
            "(ls .*)",
            "echo x >.* ; ls",
            "cat <.*/agent/agent.toml>x",
            "cat (.*/agent)",
            "ls .ja?",
        ] {
            assert!(command_touches_hidden_jan_path(&root, reaching), "{reaching}");
            // As on Windows, and in a shell that is kept: without `look_only`.
            assert_eq!(scan_hidden(&root, reaching, true, None), Some(true), "{reaching}");
        }
    }

    #[test]
    fn hidden_path_covers_the_whole_jan_dir() {
        let root = unique_root();
        std::fs::create_dir_all(root.join(".jan/agent/skills")).unwrap();
        std::fs::create_dir_all(root.join(".jan/agent/memory")).unwrap();
        std::fs::create_dir_all(root.join(".jan/agent/threads/t1")).unwrap();
        std::fs::write(root.join(".jan/agent/agent.toml"), b"x").unwrap();
        // Config, the agent dir listing, unknown config files.
        assert!(is_hidden_jan_path(&root, ".jan/agent/agent.toml"));
        assert!(is_hidden_jan_path(&root, "./.jan/agent/agent.toml"));
        // Case and trailing dots: the same folder on Windows and macOS.
        assert!(is_hidden_jan_path(&root, ".JAN/agent/agent.toml"));
        assert!(is_hidden_jan_path(&root, ".Jan/agent/hooks.toml"));
        assert!(is_hidden_jan_path(&root, ".jan./agent/agent.toml"));
        assert!(!is_hidden_jan_path(&root, ".janet/x"));
        assert!(command_touches_hidden_jan_path(&root, "mkdir .JAN/agent"));
        assert!(is_hidden_jan_path(
            &root,
            root.join(".jan/agent/agent.toml").to_str().unwrap()
        ));
        assert!(is_hidden_jan_path(&root, ".jan/agent"));
        assert!(is_hidden_jan_path(&root, ".jan/agent/secrets.env"));
        // skills/ and memory/ are reachable only via the dedicated tools, so they
        // are hidden from the general filesystem tools too.
        assert!(is_hidden_jan_path(&root, ".jan/agent/skills/deploy.md"));
        assert!(is_hidden_jan_path(&root, ".jan/agent/memory/notes.md"));
        assert!(is_hidden_jan_path(&root, ".jan/agent/AGENT.md"));
        // The whole `.jan` dir is hidden, not just `agent/`: the thread store
        // holds the running conversation's own transcripts, and future state
        // added beside it is covered without another carve-out.
        assert!(is_hidden_jan_path(&root, ".jan"));
        assert!(is_hidden_jan_path(&root, ".jan/agent/threads/t1"));
        // Ordinary project files, including the instructions file, are untouched.
        assert!(!is_hidden_jan_path(&root, "JAN.md"));
        assert!(!is_hidden_jan_path(&root, "src/main.rs"));
        // A sibling whose name merely starts with `.jan` is not inside it.
        assert!(!is_hidden_jan_path(&root, ".janitor"));
        let _ = std::fs::remove_dir_all(&root);
    }

    #[test]
    fn a_write_roots_jan_is_hidden_too() {
        let base = std::env::temp_dir().join(format!("jan-hide-wr-{}", std::process::id()));
        let project = base.join("ws");
        let wt = base.join("wt");
        std::fs::create_dir_all(project.join(".jan")).unwrap();
        std::fs::create_dir_all(wt.join(".jan/agent")).unwrap();
        std::fs::create_dir_all(wt.join("src")).unwrap();
        let roots = vec![wt.clone()];
        let wt_policy = wt.join(".jan/agent/agent.toml");
        let wt_policy = wt_policy.to_string_lossy();

        // Only the project's own .jan without the write roots.
        assert!(!is_hidden_jan_path_in(&project, &[], &wt_policy));
        assert!(is_hidden_jan_path_in(&project, &roots, &wt_policy));
        assert!(is_hidden_jan_path_in(&project, &roots, &wt.join(".jan").to_string_lossy()));
        assert!(is_hidden_jan_path_in(&project, &roots, ".jan/agent"));
        assert!(!is_hidden_jan_path_in(&project, &roots, &wt.join("src").to_string_lossy()));
        assert!(!is_hidden_jan_path_in(&project, &roots, "src/main.rs"));

        // The shell starts in the worktree, so a relative spelling counts too.
        assert!(command_touches_hidden_jan_path_in(&project, &roots, &format!("cat {wt_policy}")));
        assert!(command_touches_hidden_jan_path_in(&project, &roots, "cat .jan/agent/hooks.toml"));
        assert!(command_touches_hidden_jan_path_in(
            &project,
            &roots,
            "echo x > .jan/agent/agent.toml"
        ));
        assert!(!command_touches_hidden_jan_path_in(&project, &roots, "cargo test"));
        assert!(!command_touches_hidden_jan_path(&project, &format!("cat {wt_policy}")));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn command_scan_flags_hidden_paths() {
        let root = unique_root();
        std::fs::create_dir_all(root.join(".jan/agent")).unwrap();
        std::fs::write(root.join(".jan/agent/agent.toml"), b"x").unwrap();
        assert!(command_touches_hidden_jan_path(
            &root,
            "cat .jan/agent/agent.toml"
        ));
        assert!(command_touches_hidden_jan_path(
            &root,
            "grep foo < .jan/agent/agent.toml"
        ));
        assert!(command_touches_hidden_jan_path(
            &root,
            "cat .jan/agent/AGENT.md"
        ));
        assert!(command_touches_hidden_jan_path(&root, "ls -la .jan"));
        assert!(!command_touches_hidden_jan_path(&root, "cat JAN.md"));
        assert!(!command_touches_hidden_jan_path(&root, "ls -la src"));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// janhq/jan#9625: the shell's own directory spelled another way. Resolved
    /// in this process, `/proc/self/cwd` would name Jan's working directory,
    /// not the shell's, so `cat /proc/self/cwd/.jan/...` read as harmless.
    /// Every spelling is checked against the directory the shell starts in.
    #[test]
    fn command_scan_resolves_the_shells_cwd_spellings() {
        let root = unique_root();
        std::fs::create_dir_all(root.join(".jan/agent")).unwrap();
        for command in [
            "/bin/cat /proc/self/cwd/.jan/agent/agent.toml",
            "/bin/cat /proc/thread-self/cwd/.jan/agent/agent.toml",
            "/bin/cat //proc/./self/cwd/.jan/agent/agent.toml",
            "/bin/tar cf /dev/null /proc/self/cwd/.jan",
            "/bin/cat /proc/$$/cwd/.jan/agent/agent.toml",
            "/bin/cat /proc/$BASHPID/cwd/.jan/agent/agent.toml",
            "/bin/cat /proc/1/cwd/.jan/agent/agent.toml",
            "/bin/cat /proc/self/../self/cwd/.jan/agent/agent.toml",
            "/bin/cat /proc/self/root/proc/self/cwd/.jan/agent/agent.toml",
            "/bin/cat /proc/self/task/1/cwd/.jan/agent/agent.toml",
            "/bin/cat ~+/.jan/agent/agent.toml",
            "/bin/cat ~-/.jan/agent/agent.toml",
            "/bin/cat ~-0/.jan/agent/agent.toml",
            "/bin/cat $OLDPWD/.jan/agent/agent.toml",
            "/bin/cat ${OLDPWD}/.jan/agent/agent.toml",
            "/bin/cat $PWD/.jan/agent/agent.toml",
            "exec 3<.; /bin/cat /proc/self/fd/3/.jan/agent/agent.toml",
            "/bin/cat /dev/fd/3/.jan/agent/agent.toml",
            "/bin/cat /proc/self/cwd/.j*/agent/agent.toml",
        ] {
            assert!(command_touches_hidden_jan_path(&root, command), "{command}");
        }
        for command in [
            "ls /proc/self/fd",
            "cat /proc/self/cwd/README.md",
            "cat /proc/cpuinfo",
            "echo $PWDX/x",
        ] {
            assert!(!command_touches_hidden_jan_path(&root, command), "{command}");
        }
        assert_eq!(shell_cwd_alias_rest("/proc/self/cwd").as_deref(), Some(""));
        assert_eq!(shell_cwd_alias_rest("~+").as_deref(), Some(""));
        assert_eq!(shell_cwd_alias_rest("/proc/self/fd/3"), None, "no path after it");
        assert_eq!(shell_cwd_alias_rest("/usr/bin/cwd"), None);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A scan that runs out of time answers "cannot say", never "clean".
    #[test]
    fn a_scan_past_its_deadline_cannot_say() {
        let root = unique_root();
        let command = &format!("cat{}", " a".repeat(2 * TOKENS_BEFORE_DEADLINE));
        let past = std::time::Instant::now() - std::time::Duration::from_millis(1);
        assert_eq!(command_touches_hidden_jan_path_within(&root, &[], command, false, past), None);
        // A few words are read to the end, however slow the computer is just now.
        let short = "git status --short && git log -5 --oneline";
        assert_eq!(command_touches_hidden_jan_path_within(&root, &[], short, false, past), Some(false));
        assert_eq!(command_touches_hidden_jan_path_within(&root, &[], "cat .jan/x", false, past), Some(true));
        // Far more time than a run gives it, so that a busy computer does not fail this.
        let later = std::time::Instant::now() + std::time::Duration::from_secs(600);
        assert_eq!(command_touches_hidden_jan_path_within(&root, &[], command, false, later), Some(false));
        assert_eq!(
            command_touches_hidden_jan_path_within(&root, &[], "cat .jan/agent/hooks.toml", false, later),
            Some(true)
        );
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Jozkah/jan#220: the shell unquotes, unescapes, expands globs and
    /// substitutes variables before it opens anything, so the scan must see
    /// through the same spellings -- on the unsandboxed CLI it is the only
    /// thing between the model and `.jan/agent/hooks.toml`.
    #[test]
    fn command_scan_sees_through_shell_spellings_of_jan() {
        let root = unique_root();
        std::fs::create_dir_all(root.join(".jan/agent")).unwrap();
        for command in [
            "mkdir -p .j''an/agent && printf x > .j''an/agent/hooks.toml",
            r#"echo x > ".j"an/agent/hooks.toml"#,
            r"echo x > .j\an/agent/hooks.toml",
            "cp evil.toml .ja?/agent/agent.toml",
            "cp evil.toml .j*/agent/agent.toml",
            "cp evil.toml .[j]an/agent/agent.toml",
            "cp evil.toml ./.ja?/agent/agent.toml",
            "d=.j; echo x > ${d}an/agent/hooks.toml",
            "echo x > $(printf .j)an/agent/hooks.toml",
            "echo x > `echo .ja`n/agent/hooks.toml",
        ] {
            assert!(command_touches_hidden_jan_path(&root, command), "{command}");
        }
        // Ordinary commands with the same characters stay usable.
        for command in [
            "ls src/*.rs",
            "echo $HOME",
            "grep -r 'jan' src",
            "cat JAN.md",
            "cp a.txt 'my file.txt'",
            // PowerShell: `$` everywhere, and `.json`/`.js` are extensions.
            "Get-Content package.json | ConvertFrom-Json | % { $_.name }",
            "$files = Get-ChildItem *.js; $files.Count",
            "Copy-Item $src\\logo.jpg $dst",
            "java -jar $HOME/app.jar",
        ] {
            assert!(!command_touches_hidden_jan_path(&root, command), "{command}");
        }
        let _ = std::fs::remove_dir_all(&root);
    }

    /// `/tmp` is the host's own temp dir now, not an alias for the scratch:
    /// the sandboxed shell has a throwaway tmpfs there and the scratch at its
    /// real path, so a `/tmp/...` path is checked like any other host path and
    /// resolves to itself, never into the scratch.
    #[test]
    #[cfg(unix)]
    fn tmp_is_not_an_alias_for_the_scratch() {
        let root = unique_root();
        let scratch = unique_root_outside_tmp();
        let raw = "/tmp/jan-not-the-scratch/out.txt";
        assert_eq!(resolve_path(&root, Some(&scratch), raw), PathBuf::from(raw));
        assert_eq!(escapes_project(&root, Some(&scratch), raw), Ok(true));
        let inside = scratch.join("out.txt");
        assert_eq!(resolve_path(&root, Some(&scratch), inside.to_str().unwrap()), inside);
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&scratch);
    }

    /// A scratch reached by its real path is the agent's own area on every
    /// platform, so it must not read as an escape.
    #[test]
    fn real_scratch_path_is_not_an_escape() {
        let root = unique_root();
        let scratch = unique_root_outside_tmp();
        let inside = scratch.join("notes.txt");
        assert_eq!(
            escapes_project(&root, Some(&scratch), inside.to_str().unwrap()),
            Ok(false),
            "a write into the session scratch is not a host escape"
        );
        assert_eq!(
            escapes_project(&root, Some(&scratch), scratch.to_str().unwrap()),
            Ok(false),
            "the scratch root itself is addressable"
        );
        // The allowance is the scratch, not its parent.
        let sibling = scratch.parent().unwrap().join("not_the_scratch.txt");
        assert_eq!(
            escapes_project(&root, Some(&scratch), sibling.to_str().unwrap()),
            Ok(true)
        );
        // And nothing changes for a caller with no scratch at all.
        assert_eq!(
            escapes_project(&root, None, inside.to_str().unwrap()),
            Ok(true)
        );
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&scratch);
    }

    /// The scratch check resolves symlinks: the shell can plant one inside the
    /// scratch.
    #[cfg(unix)]
    #[test]
    fn real_scratch_path_symlink_cannot_escape() {
        let root = unique_root();
        let scratch = unique_root_outside_tmp();
        let outside = unique_root();
        std::os::unix::fs::symlink(&outside, scratch.join("esc")).unwrap();
        let via_link = scratch.join("esc").join("pwned.txt");
        assert_eq!(
            escapes_project(&root, Some(&scratch), via_link.to_str().unwrap()),
            Ok(true),
            "a symlink out of the scratch is an escape"
        );
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&scratch);
        let _ = std::fs::remove_dir_all(&outside);
    }

    /// The name handed back to the model is the scratch's real path on every
    /// platform, the one the shell, an escalated command and the tools share.
    #[test]
    fn scratch_is_displayed_under_the_name_the_shell_can_use() {
        let scratch = PathBuf::from(if cfg!(windows) {
            r"C:\Temp\jan-agent-s1"
        } else {
            "/var/scratch/jan-agent-s1"
        });
        // A path outside the scratch, written in the host's own grammar. A
        // POSIX-looking string is not a path Windows can answer questions
        // about, and comparing one against a normalised result compares
        // separators rather than behaviour.
        let other = PathBuf::from(if cfg!(windows) {
            r"C:\elsewhere\out.txt"
        } else {
            "/elsewhere/out.txt"
        });
        let file = scratch.join("out.txt");
        assert!(in_scratch(Some(&scratch), &file));
        assert!(!in_scratch(Some(&scratch), &other));
        assert!(!in_scratch(None, &file));
        assert_eq!(
            scratch_display_path(Some(&scratch), &file),
            file.to_string_lossy()
        );
        assert_eq!(
            scratch_display_path(Some(&scratch), &scratch),
            scratch.to_string_lossy()
        );
        // Outside the scratch the path is untouched either way.
        assert_eq!(
            scratch_display_path(Some(&scratch), &other),
            other.to_string_lossy()
        );
    }

    #[cfg(unix)]
    #[test]
    fn symlink_escape_is_caught() {
        let root = unique_root();
        let outside = unique_root();
        std::fs::write(outside.join("secret.txt"), b"x").unwrap();
        let link = root.join("link");
        std::os::unix::fs::symlink(&outside, &link).unwrap();
        assert_eq!(escapes_project(&root, None, "link/secret.txt"), Ok(true));
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    /// The re-check flags only symlinks that *leave* the trusted roots. An
    /// in-root link (the shape every yarn workspace has) resolves back inside
    /// and must stay usable; a link out of the root is an escape; a path that
    /// was never under a root at all is the gate's business, not this check's.
    #[cfg(unix)]
    #[test]
    fn symlink_escape_recheck_allows_in_root_links() {
        let root = unique_root();
        let outside = unique_root();
        std::fs::create_dir_all(root.join("pkg")).unwrap();
        std::fs::write(root.join("pkg/index.js"), b"x").unwrap();
        std::fs::write(outside.join("secret.txt"), b"s").unwrap();

        let inward = root.join("linked");
        std::os::unix::fs::symlink(root.join("pkg"), &inward).unwrap();
        let outward = root.join("escape");
        std::os::unix::fs::symlink(&outside, &outward).unwrap();

        assert!(!symlink_escapes_root(&root, None, &inward.join("index.js")));
        assert!(symlink_escapes_root(
            &root,
            None,
            &outward.join("secret.txt")
        ));
        // A not-yet-existing leaf under a real directory is not an escape.
        assert!(!symlink_escapes_root(
            &root,
            None,
            &root.join("pkg/new.txt")
        ));
        // Outside both roots: the gate already decided, so this check abstains.
        assert!(!symlink_escapes_root(
            &root,
            None,
            &outside.join("secret.txt")
        ));
        // The scratch counts as a trusted root, so a link between the two is in.
        let scratch = unique_root();
        let cross = scratch.join("into-project");
        std::os::unix::fs::symlink(root.join("pkg"), &cross).unwrap();
        assert!(!symlink_escapes_root(
            &root,
            Some(&scratch),
            &cross.join("index.js")
        ));

        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
        let _ = std::fs::remove_dir_all(&scratch);
    }

    // ---- read-only attached roots -------------------------------------------

    #[test]
    fn a_path_in_a_read_root_is_not_a_read_escape() {
        let ws = unique_root_outside_tmp();
        let repo = unique_root_outside_tmp();
        std::fs::write(repo.join("main.rs"), b"fn main() {}").unwrap();
        let roots = vec![repo.clone()];
        let target = repo.join("main.rs").to_string_lossy().into_owned();

        // Without the root it is an escape; with it, a legitimate read.
        assert!(escapes_project(&ws, None, &target).unwrap());
        assert!(!escapes_read_roots(&ws, None, &roots, &target).unwrap());

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&repo);
    }

    // The whole point of the mount: reads widen, writes do not. `escapes_project`
    // is what the write path keeps using, so it must still call this an escape.
    #[test]
    fn a_write_into_a_read_root_is_still_an_escape() {
        let ws = unique_root_outside_tmp();
        let repo = unique_root_outside_tmp();
        let target = repo.join("new.txt").to_string_lossy().into_owned();
        assert!(escapes_project(&ws, None, &target).unwrap());
        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn a_path_outside_every_root_is_still_an_escape() {
        let ws = unique_root_outside_tmp();
        let repo = unique_root_outside_tmp();
        let other = unique_root_outside_tmp();
        let roots = vec![repo.clone()];
        let target = other.join("secret").to_string_lossy().into_owned();
        assert!(escapes_read_roots(&ws, None, &roots, &target).unwrap());
        for d in [&ws, &repo, &other] {
            let _ = std::fs::remove_dir_all(d);
        }
    }

    // A read root that vanished must grant nothing, matching the scratch rule.
    #[test]
    fn a_missing_read_root_grants_nothing() {
        let ws = unique_root_outside_tmp();
        let gone = unique_root_outside_tmp();
        let target = gone.join("x").to_string_lossy().into_owned();
        std::fs::remove_dir_all(&gone).unwrap();
        let roots = vec![gone];
        assert!(escapes_read_roots(&ws, None, &roots, &target).unwrap());
        let _ = std::fs::remove_dir_all(&ws);
    }

    // Relative paths belong to the workspace. Resolving them against an attached
    // folder would make `read` and `write` disagree about what one path means.
    #[test]
    fn a_relative_path_still_resolves_against_the_workspace() {
        let ws = unique_root_outside_tmp();
        let repo = unique_root_outside_tmp();
        std::fs::write(repo.join("only-in-repo.txt"), b"x").unwrap();
        let roots = vec![repo.clone()];
        assert!(escapes_read_roots(&ws, None, &roots, "only-in-repo.txt").is_ok());
        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&repo);
    }

    // The hole this mount opens if the read roots are not passed: a link inside
    // the attached folder is not lexically under the workspace, so the plain
    // check returns "already decided" and never looks at where it points.
    #[cfg(unix)]
    #[test]
    fn a_symlink_out_of_a_read_root_is_caught() {
        let ws = unique_root_outside_tmp();
        let repo = unique_root_outside_tmp();
        let secret_dir = unique_root_outside_tmp();
        let secret = secret_dir.join("id_rsa");
        std::fs::write(&secret, b"key").unwrap();
        let link = repo.join("innocent.txt");
        std::os::unix::fs::symlink(&secret, &link).unwrap();
        let roots = vec![repo.clone()];

        assert!(
            symlink_escapes_any_root(&ws, None, &roots, &link),
            "a link leaving the attached folder must be refused"
        );
        assert!(
            !symlink_escapes_root(&ws, None, &link),
            "and the plain check is exactly why the roots must be passed"
        );
        for d in [&ws, &repo, &secret_dir] {
            let _ = std::fs::remove_dir_all(d);
        }
    }

    // A link that stays inside the attached folder is ordinary and must work --
    // every monorepo has them.
    #[cfg(unix)]
    #[test]
    fn a_symlink_inside_a_read_root_is_allowed() {
        let repo = unique_root_outside_tmp();
        let ws = unique_root_outside_tmp();
        let real = repo.join("real.txt");
        std::fs::write(&real, b"x").unwrap();
        let link = repo.join("link.txt");
        std::os::unix::fs::symlink(&real, &link).unwrap();
        let roots = vec![repo.clone()];
        assert!(!symlink_escapes_any_root(&ws, None, &roots, &link));
        let _ = std::fs::remove_dir_all(&repo);
        let _ = std::fs::remove_dir_all(&ws);
    }

    /// A parent directory holding two checkouts, which is the shape of the
    /// reported failure: the user selected `obs-forwarder` and Jan read
    /// `note-py` sitting beside it.
    ///
    /// Built with real directories because this is the validator, not a
    /// helper: it canonicalizes, so a path that does not exist proves nothing.
    fn sibling_repos() -> (PathBuf, PathBuf, PathBuf) {
        let parent = unique_root_outside_tmp();
        let selected = parent.join("obs-forwarder");
        let sibling = parent.join("note-py");
        std::fs::create_dir_all(&selected).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();
        std::fs::write(selected.join("README.md"), b"selected").unwrap();
        std::fs::write(sibling.join("main.py"), b"sibling").unwrap();
        (parent, selected, sibling)
    }

    // The reported failure, pinned at the boundary that decides it.
    #[test]
    fn a_sibling_repository_is_a_read_escape() {
        let ws = unique_root_outside_tmp();
        let (parent, selected, sibling) = sibling_repos();
        let roots = vec![selected.clone()];
        let read =
            |raw: &Path| escapes_read_roots(&ws, None, &roots, &raw.to_string_lossy()).unwrap();

        // The sibling, addressed absolutely -- what the model would emit after
        // being told the wrong repository's name.
        assert!(read(&sibling.join("main.py")));
        // The parent, which is how a sibling would be discovered at all.
        assert!(read(&parent));
        // Climbing out of the selected root and back down into the sibling.
        assert!(read(&selected.join("../note-py/main.py")));
        // And the repository the user actually selected still reads.
        assert!(!read(&selected.join("README.md")));

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&parent);
    }

    // `starts_with` on a `Path` compares components, not characters. This is
    // the test that fails if anyone reimplements it as a string prefix.
    #[test]
    fn a_sibling_whose_name_extends_the_selected_root_is_still_an_escape() {
        let ws = unique_root_outside_tmp();
        let (parent, selected, _) = sibling_repos();
        let lookalike = parent.join("obs-forwarder-backup");
        std::fs::create_dir_all(&lookalike).unwrap();
        std::fs::write(lookalike.join("main.py"), b"not ours").unwrap();
        let roots = vec![selected.clone()];

        assert!(escapes_read_roots(
            &ws,
            None,
            &roots,
            &lookalike.join("main.py").to_string_lossy()
        )
        .unwrap());

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&parent);
    }

    /// Windows separators and case, on Windows only.
    ///
    /// The reported paths were `D:\Code\obs-forwarder` and `D:\Code\note-py`.
    /// On a Unix host a backslash is an ordinary filename character, so writing
    /// those literals here would assert nothing about separators — the test
    /// would pass for the wrong reason. Real temp directories are used instead,
    /// addressed with backslashes, and the case behaviour asserted is whatever
    /// `canonicalize` already gives on the platform.
    #[cfg(windows)]
    #[test]
    fn windows_sibling_is_an_escape_by_either_separator_or_case() {
        let ws = unique_root_outside_tmp();
        let (parent, selected, sibling) = sibling_repos();
        let roots = vec![selected.clone()];
        let read = |raw: String| escapes_read_roots(&ws, None, &roots, &raw).unwrap();

        let backslashed = sibling.join("main.py").to_string_lossy().replace('/', "\\");
        assert!(read(backslashed));
        // Windows paths are case-insensitive, so a differently-cased spelling of
        // the selected root is the same root -- not a way around it, and not a
        // way in either.
        assert!(!read(
            selected.join("README.md").to_string_lossy().to_uppercase()
        ));
        assert!(read(
            sibling.join("main.py").to_string_lossy().to_uppercase()
        ));

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&parent);
    }

    /// Writes authorized against one checkout, with a sibling beside it.
    ///
    /// The same shape as the read tests, asked of the write boundary: this is
    /// the door "Edit this folder" opens, so it is the one worth pushing on.
    #[test]
    fn an_authorized_write_root_reaches_only_itself() {
        let ws = unique_root_outside_tmp();
        let (parent, selected, sibling) = sibling_repos();
        let lookalike = parent.join("obs-forwarder-backup");
        std::fs::create_dir_all(&lookalike).unwrap();
        let roots = vec![selected.clone()];
        let writes =
            |raw: &Path| escapes_write_roots(&ws, None, &roots, &raw.to_string_lossy()).unwrap();

        // Inside the authorized checkout, including a file that does not exist
        // yet -- which is most writes.
        assert!(!writes(&selected.join("README.md")));
        assert!(!writes(&selected.join("src/new-file.rs")));

        // Everything around it stays shut.
        assert!(writes(&sibling.join("main.py")));
        assert!(writes(&parent.join("anything.txt")));
        assert!(writes(&selected.join("../note-py/main.py")));
        // Component matching, not string prefix: `obs-forwarder` must not
        // authorize `obs-forwarder-backup`.
        assert!(writes(&lookalike.join("main.py")));

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&parent);
    }

    // The two lists are separate for exactly this reason: attaching a folder
    // to read it must never be what makes it writable.
    #[test]
    fn a_read_root_does_not_authorize_writing_to_it() {
        let ws = unique_root_outside_tmp();
        let repo = unique_root_outside_tmp();
        std::fs::write(repo.join("main.rs"), b"fn main() {}").unwrap();
        let target = repo.join("main.rs").to_string_lossy().into_owned();
        let attached = vec![repo.clone()];

        // Readable, because it was attached.
        assert!(!escapes_read_roots(&ws, None, &attached, &target).unwrap());
        // Not writable, because nothing authorized writing to it.
        assert!(escapes_write_roots(&ws, None, &[], &target).unwrap());

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&repo);
    }

    #[test]
    fn no_authorized_root_keeps_writes_in_the_workspace() {
        let ws = unique_root_outside_tmp();
        let outside = unique_root_outside_tmp();

        assert!(!escapes_write_roots(&ws, None, &[], "inside.txt").unwrap());
        assert!(
            escapes_write_roots(&ws, None, &[], &outside.join("x.txt").to_string_lossy()).unwrap()
        );

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&outside);
    }

    // A relative path is the workspace's, always. Resolving it against an
    // authorized root would silently move where every unqualified write lands.
    #[test]
    fn a_relative_write_still_belongs_to_the_workspace() {
        let ws = unique_root_outside_tmp();
        let (parent, selected, _) = sibling_repos();
        let roots = vec![selected.clone()];

        assert!(!escapes_write_roots(&ws, None, &roots, "notes.txt").unwrap());

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&parent);
    }

    // A root that vanished grants nothing: an authorization must not widen
    // because the thing it named is no longer there to check.
    #[test]
    fn a_missing_authorized_root_grants_nothing() {
        let ws = unique_root_outside_tmp();
        let gone = unique_root_outside_tmp();
        let target = gone.join("x.txt").to_string_lossy().into_owned();
        let roots = vec![gone.clone()];
        let _ = std::fs::remove_dir_all(&gone);

        assert!(escapes_write_roots(&ws, None, &roots, &target).unwrap());

        let _ = std::fs::remove_dir_all(&ws);
    }

    #[cfg(unix)]
    #[test]
    fn a_symlink_out_of_an_authorized_root_is_caught() {
        let ws = unique_root_outside_tmp();
        let (parent, selected, sibling) = sibling_repos();
        let link = selected.join("escape");
        std::os::unix::fs::symlink(&sibling, &link).unwrap();
        let roots = vec![selected.clone()];

        assert!(
            escapes_write_roots(&ws, None, &roots, &link.join("main.py").to_string_lossy())
                .unwrap()
        );

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&parent);
    }

    // -- dangling symlinks (Jozkah/jan#192) -----------------------------------
    //
    // A symlink whose target does not exist yet makes `canonicalize` fail just
    // as a missing file does, but opening it for writing creates the target.
    // Containment must follow the link, wherever it points.

    /// A symlink at `at` naming `target`, which need not exist. `None` where
    /// the platform refuses to make one (Windows without Developer Mode), so
    /// the test has nothing to check there rather than failing.
    fn link(target: &Path, at: &Path, dir: bool) -> Option<()> {
        #[cfg(unix)]
        let made = {
            let _ = dir;
            std::os::unix::fs::symlink(target, at)
        };
        #[cfg(windows)]
        let made = if dir {
            std::os::windows::fs::symlink_dir(target, at)
        } else {
            std::os::windows::fs::symlink_file(target, at)
        };
        match made {
            Ok(()) => Some(()),
            Err(e) => {
                eprintln!("skipped: cannot create a symlink here: {e}");
                None
            }
        }
    }

    fn all_escape(root: &Path, raw: &str) {
        assert_eq!(escapes_project(root, None, raw), Ok(true), "escapes_project {raw}");
        assert_eq!(
            escapes_write_roots(root, None, &[], raw),
            Ok(true),
            "escapes_write_roots {raw}"
        );
        assert!(symlink_escapes_root(root, None, &root.join(raw)), "symlink_escapes_root {raw}");
    }

    fn none_escape(root: &Path, raw: &str) {
        assert_eq!(escapes_project(root, None, raw), Ok(false), "escapes_project {raw}");
        assert_eq!(
            escapes_write_roots(root, None, &[], raw),
            Ok(false),
            "escapes_write_roots {raw}"
        );
        assert!(!symlink_escapes_root(root, None, &root.join(raw)), "symlink_escapes_root {raw}");
    }

    #[test]
    fn a_dangling_link_out_of_the_root_is_an_escape() {
        let root = unique_root();
        let outside = unique_root();
        if link(&outside.join("created.txt"), &root.join("dangling"), false).is_none() {
            return;
        }
        all_escape(&root, "dangling");
        assert!(!outside.join("created.txt").exists());
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn a_relative_dangling_link_out_of_the_root_is_an_escape() {
        let root = unique_root();
        let outside = unique_root();
        let name = outside.file_name().unwrap().to_string_lossy().into_owned();
        let target = PathBuf::from("..").join(name).join("created.txt");
        std::fs::create_dir_all(root.join("notes")).unwrap();
        // Relative to the link's own directory: `notes/../..` is the temp dir.
        if link(&PathBuf::from("..").join(&target), &root.join("notes").join("todo.md"), false)
            .is_none()
        {
            return;
        }
        all_escape(&root, "notes/todo.md");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn a_dangling_directory_link_in_the_middle_is_an_escape() {
        let root = unique_root();
        let outside = unique_root();
        if link(&outside.join("missing"), &root.join("d"), true).is_none() {
            return;
        }
        all_escape(&root, "d/new.txt");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    #[test]
    fn a_chain_of_links_ending_outside_is_an_escape() {
        let root = unique_root();
        let outside = unique_root();
        if link(&root.join("b"), &root.join("a"), false).is_none()
            || link(&outside.join("x.txt"), &root.join("b"), false).is_none()
        {
            return;
        }
        all_escape(&root, "a");
        let _ = std::fs::remove_dir_all(&root);
        let _ = std::fs::remove_dir_all(&outside);
    }

    /// A cycle has no destination to judge, so it cannot be shown to stay in.
    #[test]
    fn a_link_cycle_fails_closed() {
        let root = unique_root();
        if link(&root.join("c2"), &root.join("c1"), false).is_none()
            || link(&root.join("c1"), &root.join("c2"), false).is_none()
        {
            return;
        }
        assert_ne!(escapes_project(&root, None, "c1"), Ok(false));
        assert_ne!(escapes_write_roots(&root, None, &[], "c1"), Ok(false));
        assert!(symlink_escapes_root(&root, None, &root.join("c1")));
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Following links must not cost legitimate in-root cases: a dangling link
    /// whose target stays inside, absolute or relative, and a plain new file.
    #[test]
    fn dangling_links_that_stay_inside_are_not_escapes() {
        let root = unique_root();
        std::fs::create_dir_all(root.join("sub")).unwrap();
        if link(&root.join("sub").join("new.txt"), &root.join("abs"), false).is_none()
            || link(Path::new("sub/other.txt"), &root.join("rel"), false).is_none()
        {
            return;
        }
        none_escape(&root, "abs");
        none_escape(&root, "rel");
        none_escape(&root, "sub/plain-new.txt");
        none_escape(&root, "sub/deeper/still-new.txt");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// A file used as a directory has nothing beneath it: not an escape, so
    /// the write fails with the real error instead of a containment refusal.
    #[test]
    fn a_path_under_a_file_is_not_an_escape() {
        let root = unique_root();
        std::fs::write(root.join("main.rs"), b"x").unwrap();
        none_escape(&root, "main.rs/x");
        let _ = std::fs::remove_dir_all(&root);
    }

    /// Unresolvable names under `.jan` stay hidden.
    #[test]
    fn a_link_cycle_under_jan_stays_hidden() {
        let root = unique_root();
        std::fs::create_dir_all(root.join(JAN_DIR)).unwrap();
        let (a, b) = (root.join(JAN_DIR).join("c1"), root.join(JAN_DIR).join("c2"));
        if link(&b, &a, false).is_none() || link(&a, &b, false).is_none() {
            return;
        }
        assert!(is_hidden_jan_path(&root, &format!("{JAN_DIR}/c1")));
        let _ = std::fs::remove_dir_all(&root);
    }
}
