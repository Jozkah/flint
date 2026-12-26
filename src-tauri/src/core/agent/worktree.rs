//! Flint-owned Git worktrees: an isolated checkout a run can edit without
//! touching the one the user is working in.
//!
//! The access mode existed before this did, declared and deliberately inert:
//! `BACKEND_ACCESS_CAPABILITY.managedWorktree` was false because there was no
//! lifecycle beneath it, and a mode that says "isolated" while writes still go
//! to a sandbox would be exactly the unkept promise the rework exists to
//! remove. This is that lifecycle.
//!
//! Three rules shape the whole module.
//!
//! **The source checkout is never written.** Not by this module, and not by the
//! run: the worktree path is what the tool layer is given, and the source path
//! is simply never handed to it. Containment here is structural rather than
//! checked, because a check can be forgotten at one call site and a value that
//! was never passed cannot be.
//!
//! **Identity is not a path.** Repositories get moved, renamed and re-cloned. A
//! record is matched on the repository's first commit where it has one, so a
//! worktree cannot be silently reused for a different repository that happens
//! to sit at the same path — and a mismatch refuses rather than rebinding.
//!
//! **A refusal beats a guess.** Every state this can end up in — the worktree
//! deleted underneath us, the branch moved by someone else, a directory that is
//! no longer a worktree — is a named outcome the caller can report. None of
//! them silently recreates anything, because recreating a worktree is how the
//! work someone left in it disappears.

use std::path::{Path, PathBuf};

/// Run a `git` scoped to `repo`, with a fixed identity.
///
/// The identity matters even though this module does not commit: `git worktree
/// add` creates a branch, and on a machine with no `user.email` configured git
/// refuses operations that might need one. Supplying it here means the feature
/// works on a fresh machine rather than failing with a message about
/// configuring an identity the user has no reason to care about.
pub(crate) fn run(repo: &Path, args: &[&str]) -> Result<String, String> {
    let out = crate::core::agent::git_exec::GitCmd::new()
        .dir(repo)
        .args(args)
        .flint_identity()
        .run()
        .map_err(|e| e.with_prefix("failed to launch git: "))?;
    if out.success {
        Ok(out.stdout_lossy().trim().to_string())
    } else {
        let stderr = out.stderr_lossy().trim().to_string();
        Err(if stderr.is_empty() {
            format!("git {} failed", args.first().copied().unwrap_or(""))
        } else {
            stderr
        })
    }
}

/// How a repository is recognised again later.
///
/// `first_commit` is the stable half: it survives moves, renames and re-clones,
/// and differs between unrelated repositories. It is absent for a repository
/// with no commits yet, which is why `path` is kept as well — together they are
/// enough to refuse a stale binding without refusing a legitimate one.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct RepoIdentity {
    /// Canonical top level of the working tree.
    pub root: String,
    /// The repository's first commit, when it has one.
    pub first_commit: Option<String>,
}

impl RepoIdentity {
    /// A directory name that is stable for this repository and safe on every
    /// platform.
    ///
    /// Derived rather than random so the same repository lands in the same
    /// place across restarts, and hashed rather than spelled out so a deep
    /// source path cannot push the worktree path over Windows' limit.
    pub fn key(&self) -> String {
        let basis = self
            .first_commit
            .clone()
            .unwrap_or_else(|| self.root.clone());
        format!("{:016x}", fnv1a(basis.as_bytes()))
    }
}

/// FNV-1a. Not for security — only to turn an identity into a short, stable,
/// filesystem-safe directory name.
fn fnv1a(bytes: &[u8]) -> u64 {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in bytes {
        hash ^= u64::from(*byte);
        hash = hash.wrapping_mul(0x1000_0000_01b3);
    }
    hash
}

/// What a run needs to know about its worktree.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct WorktreeRecord {
    /// The isolated checkout. This, and only this, is what the run may write.
    pub path: String,
    /// The branch created for it.
    pub branch: String,
    /// The commit it was created from, for diffing and for refusing a stale
    /// binding.
    pub base_sha: String,
    /// The repository it came from. Read for review, never written.
    pub source_root: String,
    /// Identity of that repository, so a moved or re-cloned one is noticed.
    pub identity: RepoIdentity,
    /// Paths that were dirty in the source when this was created.
    ///
    /// A worktree is made from committed state, so uncommitted work in the
    /// source is invisible to the run. Recorded here so the confirmation and
    /// the completion summary can say what was left behind rather than letting
    /// the user discover it later.
    pub uncommitted_at_creation: Vec<String>,
    /// The branch the worktree was based on (the source checkout's branch when
    /// it was created, or the one the user picked), and the one "Merge" merges
    /// into. `None` when the source was on a detached HEAD.
    #[serde(default)]
    pub base_branch: Option<String>,
    /// What the source checkout held that the worktree does not carry: a
    /// rebase, merge, cherry-pick or revert in progress. Said, not refused --
    /// the worktree starts from a commit and is unaffected by it.
    #[serde(default)]
    pub notes: Vec<String>,
}

/// Whether a recorded worktree is still usable, and why not when it is not.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "kebab-case")]
pub enum WorktreeState {
    /// Present, on its branch, attached to its repository.
    Ready,
    /// The directory is gone.
    Missing,
    /// The directory exists but is not a Git worktree any more.
    Corrupt,
    /// It is checked out on a different branch than the one recorded.
    BranchMoved,
    /// The repository it belongs to is not the one at the recorded path.
    IdentityChanged,
}

/// Read a repository's identity.
///
/// Fails when `path` is not inside a working tree, which is the honest answer
/// for a folder that is not a repository: a managed worktree cannot be offered
/// for it, and saying so is better than creating something that resembles one.
pub fn identity(path: &Path) -> Result<RepoIdentity, String> {
    let root = run(path, &["rev-parse", "--show-toplevel"])?;
    if root.is_empty() {
        return Err("not a git repository".to_string());
    }
    let root_path = PathBuf::from(&root);
    let canonical = root_path
        .canonicalize()
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or(root);
    // `--max-parents=0` is the root commit. A repository with no commits has
    // none, and that is not an error: it is a repository whose identity has to
    // rest on its path until it has one.
    let first_commit = run(path, &["rev-list", "--max-parents=0", "HEAD"])
        .ok()
        .and_then(|out| out.lines().last().map(str::to_string))
        .filter(|sha| !sha.is_empty());
    Ok(RepoIdentity {
        root: canonical,
        first_commit,
    })
}

/// Paths with uncommitted changes in the source working tree.
///
/// Includes untracked files: a run that cannot see a file the user has just
/// written is surprised by its absence exactly as much as by a modified one.
///
/// Two plain commands rather than one `--porcelain` parse. Porcelain encodes
/// the status in fixed leading columns, which means the parse depends on
/// leading whitespace surviving — and it does not here, because [`run`] trims
/// the output it returns. Rather than make one helper's trimming a hidden
/// requirement of the other, this asks two questions whose answers are already
/// one path per line.
pub fn uncommitted(repo: &Path) -> Vec<String> {
    let mut paths: Vec<String> = Vec::new();
    // Tracked files differing from HEAD, staged or not.
    // NUL-separated: a name may hold a newline, and without `-z` git quotes
    // and escapes unusual names instead of giving them as they are.
    if let Ok(out) = run(repo, &["diff", "--name-only", "-z", "HEAD"]) {
        paths.extend(out.split('\0').map(str::to_string));
    }
    if let Ok(out) = run(repo, &["ls-files", "--others", "--exclude-standard", "-z"]) {
        paths.extend(out.split('\0').map(str::to_string));
    }
    paths.retain(|p| !p.is_empty());
    paths.sort();
    paths.dedup();
    paths
}

/// A history operation stopped in a checkout, with the files it left
/// unresolved.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OperationInProgress {
    /// `merge`, `rebase`, `cherry-pick` or `revert`.
    pub operation: &'static str,
    pub unresolved: Vec<String>,
}

impl OperationInProgress {
    /// What a worktree created while this is stopped says about it.
    pub fn notice(&self) -> String {
        let op = self.operation;
        format!(
            "The checkout has a {op} in progress; this worktree starts from the selected base commit \
             and does not carry the {op}, its conflicts or the checkout's uncommitted changes."
        )
    }
}

/// Which merge, rebase, cherry-pick or revert is stopped in `repo`, read from
/// git's own state files through `--git-path` so a linked worktree resolves
/// them in the right git directory.
pub fn operation_in_progress(repo: &Path) -> Option<OperationInProgress> {
    let exists = |name: &str| {
        run(repo, &["rev-parse", "--git-path", name])
            .map(|p| {
                let p = PathBuf::from(p);
                if p.is_absolute() {
                    p
                } else {
                    repo.join(p)
                }
            })
            .is_ok_and(|p| p.exists())
    };
    let operation = if exists("rebase-merge") || exists("rebase-apply") {
        "rebase"
    } else if exists("CHERRY_PICK_HEAD") {
        "cherry-pick"
    } else if exists("REVERT_HEAD") {
        "revert"
    } else if exists("MERGE_HEAD") {
        "merge"
    } else {
        return None;
    };
    let mut unresolved: Vec<String> = run(repo, &["diff", "--name-only", "--diff-filter=U"])
        .map(|out| {
            out.lines()
                .map(str::to_string)
                .filter(|l| !l.is_empty())
                .collect()
        })
        .unwrap_or_default();
    unresolved.sort();
    unresolved.dedup();
    Some(OperationInProgress {
        operation,
        unresolved,
    })
}

/// A short, stable, filesystem- and ref-safe name for one owner id.
///
/// Readable half plus a hash of the whole id, and the hash is the part that
/// matters. Owners are no longer only session ids: a team gives each isolated
/// child its own destination, and those ids share a long common prefix. A
/// name built by truncating would hand two different children the same branch
/// and the same directory — which is not a cosmetic collision but two agents
/// writing the same checkout while each is told it is alone in it.
fn slug(owner_id: &str) -> String {
    let head: String = owner_id
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .take(12)
        .collect();
    format!(
        "{}-{:016x}",
        if head.is_empty() { "session" } else { &head },
        fnv1a(owner_id.as_bytes())
    )
}

/// The branch a worktree uses.
///
/// Stable across restarts, so reopening a session finds its own work rather
/// than starting a second branch beside it, and namespaced so it is obvious in
/// `git branch` who made it and why.
pub fn branch_name(session_id: &str) -> String {
    format!("{BRANCH_PREFIX}{}", slug(session_id))
}

/// Where a session's worktree lives, under Flint's own data directory.
///
/// Outside the user's checkout on purpose: inside it, the worktree would show
/// up in their editor, their search results and — but for `.git` bookkeeping —
/// their next commit.
pub fn worktree_path(worktrees_root: &Path, identity: &RepoIdentity, session_id: &str) -> PathBuf {
    // Short on purpose: Git for Windows fails once a worktree's `.git` path
    // passes about 218 characters, and the data folder is already deep. Eight
    // hex characters of the repository key and ten of the session's hash keep
    // the pair unique while adding under twenty characters.
    worktrees_root
        .join(&identity.key()[..8])
        .join(short_id(session_id))
}

/// Where builds before the short layout put a session's worktree. Still looked
/// at, so a session made by an older build finds its own work.
pub fn legacy_worktree_path(
    worktrees_root: &Path,
    identity: &RepoIdentity,
    session_id: &str,
) -> PathBuf {
    worktrees_root.join(identity.key()).join(slug(session_id))
}

/// Ten hex characters of the session id's hash: the short, stable part of a
/// session's worktree directory and branch.
pub fn short_id(session_id: &str) -> String {
    format!("{:016x}", fnv1a(session_id.as_bytes()))[..10].to_string()
}

/// Words a request is phrased with that say nothing about the work, left out
/// of branch names: "can you please edit x so that y" becomes `edit-x-y`.
const BRANCH_FILLER: &[&str] = &[
    "a", "an", "the", "and", "or", "but", "so", "that", "this", "these", "those", "to", "of", "in",
    "on", "for", "with", "at", "by", "from", "into", "is", "are", "be", "it", "its", "can",
    "could", "would", "will", "should", "you", "your", "i", "me", "my", "we", "our", "us",
    "please", "pls", "want", "need", "like", "hey", "hi", "just", "also", "then", "some", "do",
    "does", "make", "sure", "let", "lets", "help", "how", "what", "why", "if", "when", "there",
    "all",
];

/// At most this many words of the title go into a branch name.
const BRANCH_MAX_WORDS: usize = 5;
/// And at most this many characters, cut on a word boundary.
const BRANCH_MAX_CHARS: usize = 36;

/// The branch [`ensure_with`] gives a new worktree for this session and title,
/// so a prompt can name it before anything is created.
pub fn planned_branch(session_id: &str, title: Option<&str>) -> String {
    match title.map(str::trim) {
        Some(title) if !title.is_empty() => titled_branch_name(title, session_id),
        _ => branch_name(session_id),
    }
}

/// A branch name made from a session's title, `flint/<words>-<id>`.
///
/// The title makes `git branch` readable: its first few meaningful words, with
/// filler ("can you", "so that", "please") dropped and never a word cut in
/// half. A six-character id keeps two sessions with the same title apart. Only
/// ASCII letters and digits survive, so no title can spell a ref outside the
/// namespace.
pub fn titled_branch_name(title: &str, session_id: &str) -> String {
    let id = &short_id(session_id)[..6];
    let lowered = title.to_ascii_lowercase();
    let all: Vec<&str> = lowered
        .split(|c: char| !c.is_ascii_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    let meaningful: Vec<&str> = all
        .iter()
        .copied()
        .filter(|w| !BRANCH_FILLER.contains(w))
        .collect();
    // A title made only of filler still reads better than `session`.
    let source = if meaningful.is_empty() {
        &all
    } else {
        &meaningful
    };
    let mut words = String::new();
    for w in source.iter().take(BRANCH_MAX_WORDS) {
        let w = &w[..w.len().min(BRANCH_MAX_CHARS)];
        if !words.is_empty() && words.len() + 1 + w.len() > BRANCH_MAX_CHARS {
            break;
        }
        if !words.is_empty() {
            words.push('-');
        }
        words.push_str(w);
    }
    if words.is_empty() {
        format!("{FLINT_BRANCH_PREFIX}session-{id}")
    } else {
        format!("{FLINT_BRANCH_PREFIX}{words}-{id}")
    }
}

/// Whether a branch is in one of the namespaces Flint creates branches in.
pub fn is_flint_branch(branch: &str) -> bool {
    branch.starts_with(BRANCH_PREFIX) || branch.starts_with(FLINT_BRANCH_PREFIX)
}

/// Whether `path` is a Git worktree of `repo`.
fn is_worktree_of(path: &Path, repo: &Path) -> bool {
    if !path.exists() {
        return false;
    }
    let Ok(top) = run(path, &["rev-parse", "--show-toplevel"]) else {
        return false;
    };
    let same = |a: &str, b: &Path| {
        let a = PathBuf::from(a);
        match (a.canonicalize(), b.canonicalize()) {
            (Ok(x), Ok(y)) => x == y,
            _ => a == b,
        }
    };
    if !same(&top, path) {
        return false;
    }
    // A worktree shares the repository's object store; comparing the common
    // git dir is what distinguishes "a worktree of this repo" from "a separate
    // clone that happens to sit here".
    let (Ok(a), Ok(b)) = (
        run(
            path,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        ),
        run(
            repo,
            &["rev-parse", "--path-format=absolute", "--git-common-dir"],
        ),
    ) else {
        return false;
    };
    same(&a, &PathBuf::from(b))
}

/// Whether `path` really sits inside `root`, after both are resolved.
///
/// Resolved rather than compared as strings, because the interesting cases are
/// the ones a string comparison gets wrong: a symlink in Flint's worktrees
/// directory pointing at the user's home, a path with `..` in it, a directory
/// that was replaced between the check and the use. A path that cannot be
/// resolved is not contained — an answer nobody can verify is not a yes.
fn contained(path: &Path, root: &Path) -> bool {
    let (Ok(path), Ok(root)) = (
        // The worktree may not exist yet, so resolve the nearest existing
        // ancestor and re-append the rest: canonicalizing a path that is about
        // to be created would fail for every first-time creation.
        resolve_lexically(path),
        root.canonicalize(),
    ) else {
        return false;
    };
    path.starts_with(&root) && path != root
}

/// Canonicalize as much of `path` as exists, keeping the rest.
fn resolve_lexically(path: &Path) -> Result<PathBuf, ()> {
    let mut existing = path;
    let mut rest: Vec<&std::ffi::OsStr> = Vec::new();
    loop {
        if existing.exists() {
            let base = existing.canonicalize().map_err(|_| ())?;
            return Ok(rest.iter().rev().fold(base, |acc, part| acc.join(part)));
        }
        let Some(parent) = existing.parent() else {
            return Err(());
        };
        let Some(name) = existing.file_name() else {
            return Err(());
        };
        // `..` cannot be re-appended to a resolved base and still mean what it
        // said, so a path that climbs is refused rather than guessed at.
        if name == std::ffi::OsStr::new("..") {
            return Err(());
        }
        rest.push(name);
        existing = parent;
    }
}

/// What a worktree has that is not committed.
///
/// Asked before discarding one. The whole point of a managed worktree is that
/// a run's work lives somewhere; removing it without saying what is in it is
/// how that work disappears without anyone deciding it should.
pub fn pending(record: &WorktreeRecord) -> Vec<String> {
    uncommitted(Path::new(&record.path))
}

/// Check a recorded worktree against what is on disk.
///
/// Every failure is named. The caller decides what to do about it, because the
/// right answer differs: a missing worktree can be recreated, a branch someone
/// else moved should not be silently reset.
pub fn state(record: &WorktreeRecord) -> WorktreeState {
    let path = PathBuf::from(&record.path);
    let source = PathBuf::from(&record.source_root);
    if !path.exists() {
        return WorktreeState::Missing;
    }
    match identity(&source) {
        Ok(current) if current != record.identity => return WorktreeState::IdentityChanged,
        Err(_) => return WorktreeState::IdentityChanged,
        _ => {}
    }
    if !is_worktree_of(&path, &source) {
        return WorktreeState::Corrupt;
    }
    match run(&path, &["rev-parse", "--abbrev-ref", "HEAD"]) {
        Ok(branch) if branch == record.branch => WorktreeState::Ready,
        Ok(_) => WorktreeState::BranchMoved,
        Err(_) => WorktreeState::Corrupt,
    }
}

/// Find a session's existing worktree, if it has a usable one.
///
/// Returns `None` rather than an error when there is nothing to reuse: not
/// having one yet is the ordinary case, not a failure.
pub fn existing(repo: &Path, worktrees_root: &Path, session_id: &str) -> Option<WorktreeRecord> {
    let identity = identity(repo).ok()?;
    let path = [
        worktree_path(worktrees_root, &identity, session_id),
        legacy_worktree_path(worktrees_root, &identity, session_id),
    ]
    .into_iter()
    .find(|p| is_worktree_of(p, repo))?;
    let branch = run(&path, &["rev-parse", "--abbrev-ref", "HEAD"]).ok()?;
    let base_sha = run(&path, &["rev-parse", "HEAD"]).ok()?;
    Some(WorktreeRecord {
        path: path.to_string_lossy().to_string(),
        branch,
        base_sha,
        source_root: identity.root.clone(),
        identity,
        uncommitted_at_creation: Vec::new(),
        base_branch: None,
        notes: Vec::new(),
    })
}

/// Create a worktree for this session, or reuse the one it already has.
///
/// Refuses rather than improvises in the two cases where improvising loses
/// work: a branch of the right name that is not ours, and a directory in our
/// own location that is not a worktree of this repository. Both mean something
/// happened outside Flint, and picking a different name to get past it would
/// leave the user with two branches and no explanation.
pub fn ensure(
    repo: &Path,
    worktrees_root: &Path,
    session_id: &str,
) -> Result<WorktreeRecord, String> {
    ensure_with(repo, worktrees_root, session_id, &EnsureOptions::default())
}

/// Resolve the repository's local default branch without contacting a remote.
/// A remote HEAD points at its branch name; the local branch is the merge
/// target, so it must exist before we choose it. `None` when no default can be
/// found locally (a repository whose only branch is `develop`, or whose
/// `origin/HEAD` names a branch with no local copy).
fn default_branch(repo: &Path) -> Option<String> {
    let remote_default = run(repo, &["symbolic-ref", "--quiet", "--short", "refs/remotes/origin/HEAD"])
        .ok()
        .and_then(|name| name.strip_prefix("origin/").map(str::to_string));
    let configured = run(repo, &["config", "--get", "init.defaultBranch"]).ok();
    remote_default
        .into_iter()
        .chain(configured)
        .chain(["main".to_string(), "master".to_string()])
        .find(|name| run(repo, &["rev-parse", "--verify", &format!("refs/heads/{name}^{{commit}}")]).is_ok())
}

/// `EnsureOptions::base` values that are not a branch name: `HEAD` (the
/// checkout's current commit, carrying unpushed work) and `pr:<n>` or
/// `pr:<owner>/<repo>#<n>` (a GitHub pull request's head, fetched from origin).
fn is_special_base(base: &str) -> bool {
    base == "HEAD" || base.starts_with("pr:")
}

/// Fetch `pull/<n>/head` from origin into `refs/flint/pr/<n>` and return its
/// commit. Never waits for input: no terminal prompt, no credential GUI, and a
/// stalled connection gives up after about 20 seconds. `repo_hint` is an
/// `owner/repo` the caller read from a URL; origin must be that repository.
fn fetch_pull_request(repo: &Path, number: u64, repo_hint: Option<&str>) -> Result<String, String> {
    let origin = run(repo, &["remote", "get-url", "origin"])
        .map_err(|_| "this repository has no origin remote to fetch a pull request from".to_string())?;
    if let Some(hint) = repo_hint {
        // The repository the URL names, not any URL containing the text
        // (`acme/app` must not match `acme/app-fork`).
        let url = origin.trim().trim_end_matches('/').to_lowercase();
        let url = url.strip_suffix(".git").unwrap_or(&url);
        let hint_l = hint.to_lowercase();
        if !(url.ends_with(&format!("/{hint_l}")) || url.ends_with(&format!(":{hint_l}"))) {
            return Err(format!("origin ({origin}) is not {hint}, so pull request #{number} cannot be fetched from it"));
        }
    }
    let refspec = format!("pull/{number}/head:refs/flint/pr/{number}");
    let out = crate::core::agent::git_exec::GitCmd::new()
        .dir(repo)
        .pre(["-c", "http.lowSpeedLimit=1000", "-c", "http.lowSpeedTime=20"])
        .args(["fetch", "--no-tags", "--force", "origin", &refspec])
        .env("GCM_INTERACTIVE", "never")
        .env("GIT_ASKPASS", "")
        .env("SSH_ASKPASS", "")
        .env("GIT_SSH_COMMAND", "ssh -o BatchMode=yes")
        // A network fetch may legitimately outlast the default; the low-speed
        // limits above still end a stalled one sooner.
        .timeout(std::time::Duration::from_secs(300))
        .run()
        .map_err(|e| e.with_prefix("failed to launch git: "))?;
    if !out.success {
        let why = out.stderr_lossy().trim().to_string();
        return Err(format!("could not fetch pull request #{number} from origin: {why}"));
    }
    run(repo, &["rev-parse", "--verify", &format!("refs/flint/pr/{number}^{{commit}}")])
}

/// The commit, branch and notes for a special base (see [`is_special_base`]).
fn resolve_special_base(repo: &Path, base: &str) -> Result<(String, Option<String>, Vec<String>), String> {
    if base == "HEAD" {
        let sha = run(repo, &["rev-parse", "--verify", "HEAD^{commit}"])
            .map_err(|_| "This repository has no commits yet, so a worktree cannot be created.".to_string())?;
        let note = match current_branch(repo) {
            Some(b) => format!("This worktree started from the checked-out branch {b}, including commits not yet pushed."),
            None => "This worktree started from the checked-out commit.".to_string(),
        };
        return Ok((sha, current_branch(repo), vec![note]));
    }
    let spec = base.trim_start_matches("pr:");
    let (hint, digits) = match spec.split_once('#') {
        Some((repo_name, n)) => (Some(repo_name), n),
        None => (None, spec),
    };
    let number: u64 = digits
        .parse()
        .ok()
        .filter(|n| *n > 0)
        .ok_or_else(|| format!("{base} is not a pull request number"))?;
    if let Some(h) = hint {
        let ok = h.split('/').count() == 2
            && h.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '-' | '_' | '.'));
        if !ok {
            return Err(format!("{h} is not an owner/repo"));
        }
    }
    let sha = fetch_pull_request(repo, number, hint)?;
    Ok((sha, None, vec![format!("This worktree holds pull request #{number}, fetched from origin (pull/{number}/head). It has no base branch to merge into.")]))
}

/// How a new worktree is named and what it starts from.
#[derive(Debug, Clone, Default)]
pub struct EnsureOptions {
    /// The session's title: the branch becomes `flint/<title>-<short id>`
    /// instead of the id-derived `jan/cowork/...` name.
    pub title: Option<String>,
    /// A branch (or any commit-ish) to start from instead of the checkout's
    /// HEAD. It also becomes the branch "Merge" targets.
    pub base: Option<String>,
}

/// [`ensure`] with a title for the branch and an optional base to start from.
pub fn ensure_with(
    repo: &Path,
    worktrees_root: &Path,
    session_id: &str,
    options: &EnsureOptions,
) -> Result<WorktreeRecord, String> {
    // A relative root would be resolved twice, differently: by `git -C repo`
    // against the repository -- putting the worktree inside the checkout it
    // exists to protect -- and by everything else against this process's
    // working directory, where it then cannot be found. Flint's configured data
    // folder defaults to the relative `./data`, so this is not hypothetical.
    let worktrees_root = &absolute(worktrees_root)?;
    let identity = identity(repo)?;
    let path = worktree_path(worktrees_root, &identity, session_id);
    let branch = planned_branch(session_id, options.title.as_deref());

    // Where the worktree will actually be, not where the name says. A symlink
    // in Flint's own worktrees directory — or one someone put there — would
    // otherwise make "under the data folder" a statement about the string
    // rather than about the disk, and the run would be editing whatever it
    // points at.
    std::fs::create_dir_all(worktrees_root)
        .map_err(|e| format!("could not create {}: {e}", worktrees_root.display()))?;
    if !contained(&path, worktrees_root) {
        return Err(format!(
            "{} would resolve outside the folder Flint owns",
            path.display()
        ));
    }
    // And never inside the checkout it exists to protect: a worktree there
    // would show up in the user's editor, their search and their next commit.
    if contained(&path, repo) {
        return Err(format!(
            "{} is inside the repository it would be isolated from",
            path.display()
        ));
    }

    if let Some(found) = existing(repo, worktrees_root, session_id) {
        // The directory is derived from the session id, so a worktree there on
        // any Flint branch is this session's own -- named before its title
        // changed, or by an older build.
        if found.branch == branch || is_flint_branch(&found.branch) {
            return Ok(found);
        }
        return Err(format!(
            "the worktree at {} is on branch {}, not {}",
            found.path, found.branch, branch
        ));
    }

    if path.exists() {
        return Err(format!(
            "{} already exists and is not a worktree of this repository",
            path.display()
        ));
    }

    // A worktree is built from a commit, so a merge, rebase, cherry-pick or
    // revert stopped in the checkout does not come along -- and does not need
    // to: the worktree is a separate checkout of the base commit, and the
    // operation stays exactly where it was. That is said on the record rather
    // than refused, so the session can start while the user finishes the
    // operation in their own checkout.
    let mut notes = Vec::new();
    if let Some(stopped) = operation_in_progress(repo) {
        notes.push(stopped.notice());
    }

    let (head, base_branch) = match options.base.as_deref().map(str::trim) {
        Some(base) if is_special_base(base) => {
            let (sha, branch, extra) = resolve_special_base(repo, base)?;
            notes.extend(extra);
            (sha, branch)
        }
        Some(base) if !base.is_empty() => {
            if base.starts_with('-') {
                return Err(format!("{base} is not a branch or commit"));
            }
            let sha = run(
                repo,
                &["rev-parse", "--verify", &format!("{base}^{{commit}}")],
            )
            .map_err(|_| format!("{base} is not a branch or commit in this repository"))?;
            let local = run(
                repo,
                &["rev-parse", "--verify", &format!("refs/heads/{base}")],
            )
            .is_ok();
            (sha, local.then(|| base.to_string()))
        }
        _ => {
            match default_branch(repo) {
                Some(base) => {
                    let sha = run(repo, &["rev-parse", "--verify", &format!("refs/heads/{base}^{{commit}}")])?;
                    (sha, Some(base))
                }
                None => {
                    // No default branch to start from: use what is checked out.
                    let sha = run(repo, &["rev-parse", "--verify", "HEAD^{commit}"])
                        .map_err(|_| "This repository has no commits yet, so a worktree cannot be created.".to_string())?;
                    let branch = current_branch(repo);
                    notes.push(match &branch {
                        Some(b) => format!("No default branch was found, so this worktree started from the checked-out branch {b}."),
                        None => "No default branch was found, so this worktree started from the checked-out commit.".to_string(),
                    });
                    (sha, branch)
                }
            }
        }
    };
    let branch_exists = run(
        repo,
        &["rev-parse", "--verify", &format!("refs/heads/{branch}")],
    )
    .is_ok();
    // A branch that is already there is somebody's and refuses, with one
    // exception: the empty branch an earlier attempt of this process made when
    // `worktree add -b` created it and then failed (a lock held by a concurrent
    // git, say), and could not remove again. Refusing that one would make the
    // retry that follows a lock conflict fail for good. It is taken over only
    // if this process recorded it, and only while it is still empty and
    // checked out nowhere.
    let adopt = branch_exists
        && was_left_by_failed_add(repo, &branch)
        && is_unused_leftover(repo, &branch, &head);
    if branch_exists && !adopt {
        return Err(format!(
            "branch {branch} already exists; remove it or use another session"
        ));
    }

    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("could not create {}: {e}", parent.display()))?;
    }
    let path_str = path.to_string_lossy().to_string();
    crate::core::agent::vcs::refuse_filter_programs(repo)?;
    let added = if adopt {
        run(repo, &["worktree", "add", &path_str, &branch])
    } else {
        run(repo, &["worktree", "add", "-b", &branch, &path_str, &head])
    };
    if let Err(error) = added {
        // `worktree add -b` creates the branch first; a failure after that
        // leaves it behind. Drop it again when nothing is on it, so the next
        // attempt starts clean instead of finding a branch it did not expect.
        if !adopt && is_unused_leftover(repo, &branch, &head) {
            let removed = (0..3).any(|attempt| {
                if attempt > 0 {
                    std::thread::sleep(std::time::Duration::from_millis(25));
                }
                run(repo, &["branch", "-D", &branch]).is_ok()
            });
            if !removed {
                remember_leftover(repo, &branch);
            }
        }
        return Err(error);
    }
    notes.extend(copy_worktreeinclude(repo, &path));

    Ok(WorktreeRecord {
        path: path_str,
        branch,
        base_sha: head,
        source_root: identity.root.clone(),
        identity,
        uncommitted_at_creation: uncommitted(repo),
        base_branch,
        notes,
    })
}

/// Branches this process made and could not take back after a failed
/// `worktree add -b`, keyed by repository and name.
static LEFT_BY_FAILED_ADD: std::sync::Mutex<Vec<(PathBuf, String)>> = std::sync::Mutex::new(Vec::new());

fn remember_leftover(repo: &Path, branch: &str) {
    if let Ok(mut left) = LEFT_BY_FAILED_ADD.lock() {
        left.push((repo.to_path_buf(), branch.to_string()));
    }
}

fn was_left_by_failed_add(repo: &Path, branch: &str) -> bool {
    LEFT_BY_FAILED_ADD
        .lock()
        .map(|left| left.iter().any(|(r, b)| r == repo && b == branch))
        .unwrap_or(false)
}

/// A local branch that points at `head` and is not checked out in any worktree:
/// it holds nothing a session did, so reusing or deleting it loses nothing.
fn is_unused_leftover(repo: &Path, branch: &str, head: &str) -> bool {
    match run(repo, &["rev-parse", "--verify", &format!("refs/heads/{branch}^{{commit}}")]) {
        Ok(tip) if tip.trim() == head.trim() => {}
        _ => return false,
    }
    match run(repo, &["worktree", "list", "--porcelain"]) {
        Ok(listing) => {
            let held = format!("branch refs/heads/{branch}");
            !listing.lines().any(|l| l.trim() == held)
        }
        Err(_) => false,
    }
}

/// Find the worktree a reopened session was working in, and only find it:
/// unlike [`ensure_with`] this never creates one. `Ok(None)` when it is gone.
/// What is found must be a linked worktree of this project (its `.git` is a
/// file, git's own metadata ties it to this repository), under the folder
/// Flint owns once symlinks are resolved, and neither the main checkout nor
/// inside it; anything else is an error that names why, never a quiet reuse.
pub fn resume_existing(
    repo: &Path,
    worktrees_root: &Path,
    session_id: &str,
) -> Result<Option<WorktreeRecord>, String> {
    let root = absolute(worktrees_root)?;
    let identity = identity(repo)?;
    let main = PathBuf::from(&identity.root);
    for path in [
        worktree_path(&root, &identity, session_id),
        legacy_worktree_path(&root, &identity, session_id),
    ] {
        if !path.exists() {
            continue;
        }
        if !contained(&path, &root) {
            return Err(format!("{} resolves outside the folder Flint owns", path.display()));
        }
        let same_as_main = matches!((path.canonicalize(), main.canonicalize()), (Ok(a), Ok(b)) if a == b);
        if same_as_main || contained(&path, repo) {
            return Err(format!("{} is the project checkout itself, not a separate worktree", path.display()));
        }
        if !path.join(".git").is_file() {
            return Err(format!("{} is not a linked git worktree", path.display()));
        }
        if !is_worktree_of(&path, repo) {
            return Err(format!("{} is not a worktree of this project", path.display()));
        }
        return Ok(existing(repo, &root, session_id));
    }
    Ok(None)
}

/// Largest file `.worktreeinclude` will copy into a new worktree.
const WORKTREEINCLUDE_MAX_BYTES: u64 = 10 * 1024 * 1024;

/// Copy files that match the project's `.worktreeinclude` (gitignore syntax)
/// AND are gitignored into a freshly created worktree, so `.env` and similar
/// local files exist there. Tracked files are never copied (the checkout has
/// them), symlinks are skipped, nothing lands in `.git`, and a file above
/// 10 MB is skipped with a note. Returns notes; never fails worktree creation.
pub(crate) fn copy_worktreeinclude(repo: &Path, worktree: &Path) -> Vec<String> {
    let mut notes = Vec::new();
    let include = repo.join(".worktreeinclude");
    if !include.is_file() {
        return notes;
    }
    let mut builder = ignore::gitignore::GitignoreBuilder::new(repo);
    if let Some(err) = builder.add(&include) {
        notes.push(format!(".worktreeinclude was only partly read: {err}"));
    }
    let matcher = match builder.build() {
        Ok(m) => m,
        Err(e) => {
            notes.push(format!(".worktreeinclude could not be read: {e}"));
            return notes;
        }
    };
    let Ok((true, listing)) = run_status(
        repo,
        &["ls-files", "-z", "--others", "--ignored", "--exclude-standard"],
    ) else {
        return notes;
    };
    let (Ok(repo_real), Ok(wt_real)) = (repo.canonicalize(), worktree.canonicalize()) else {
        return notes;
    };
    let mut copied = 0usize;
    for rel in listing.split('\0').filter(|r| !r.is_empty()) {
        if validate_repo_rel(rel).is_err()
            || !matcher.matched_path_or_any_parents(rel, false).is_ignore()
        {
            continue;
        }
        let from = repo.join(rel);
        let Ok(meta) = std::fs::symlink_metadata(&from) else {
            continue;
        };
        if !meta.is_file() {
            continue; // symlinks and directories are never followed
        }
        match from.canonicalize() {
            Ok(real) if real.starts_with(&repo_real) => {}
            _ => continue,
        }
        if meta.len() > WORKTREEINCLUDE_MAX_BYTES {
            notes.push(format!(
                ".worktreeinclude skipped {rel}: larger than {} MB",
                WORKTREEINCLUDE_MAX_BYTES / (1024 * 1024)
            ));
            continue;
        }
        let to = worktree.join(rel);
        if to.exists() {
            continue;
        }
        if let Some(parent) = to.parent() {
            if std::fs::create_dir_all(parent).is_err() {
                continue;
            }
            // The destination directory must still resolve inside the worktree.
            match parent.canonicalize() {
                Ok(real) if real.starts_with(&wt_real) => {}
                _ => continue,
            }
        }
        if std::fs::copy(&from, &to).is_ok() {
            copied += 1;
        }
    }
    if copied > 0 {
        notes.push(format!(".worktreeinclude copied {copied} ignored file(s) into the worktree."));
    }
    notes
}

/// The branch checked out in `repo`, or `None` on a detached HEAD.
pub(crate) fn current_branch(repo: &Path) -> Option<String> {
    run(repo, &["symbolic-ref", "--short", "-q", "HEAD"])
        .ok()
        .filter(|b| !b.is_empty())
}

/// Run `git` in `repo` and hand back the exit status with stdout, for the
/// commands whose non-zero exit carries an answer (`merge-tree`,
/// `merge-base --is-ancestor`).
pub(crate) fn run_status(repo: &Path, args: &[&str]) -> Result<(bool, String), String> {
    let out = crate::core::agent::git_exec::GitCmd::new()
        .dir(repo)
        .args(args)
        .flint_identity()
        .run()
        .map_err(|e| e.with_prefix("failed to launch git: "))?;
    let mut text = out.stdout_lossy().trim().to_string();
    if !out.success && text.is_empty() {
        // A failure that printed nothing to stdout said why on stderr.
        text = out.stderr_lossy().trim().to_string();
    }
    Ok((out.success, text))
}

/// Run `git` as the user: their configured identity when they have one, and
/// Flint's fixed identity only when they do not. A merge commit or a commit of
/// the session's work lands on the user's branch, so it should carry their
/// name wherever git knows it.
fn run_as_user(repo: &Path, args: &[&str]) -> Result<String, String> {
    let configured = run_status(repo, &["config", "user.email"])
        .map(|(ok, out)| ok && !out.is_empty())
        .unwrap_or(false);
    if !configured {
        return run(repo, args);
    }
    let out = crate::core::agent::git_exec::GitCmd::new()
        .dir(repo)
        .args(args)
        .run()
        .map_err(|e| e.with_prefix("failed to launch git: "))?;
    if out.success {
        Ok(out.stdout_lossy().trim().to_string())
    } else {
        Err(out.stderr_lossy().trim().to_string())
    }
}

/// The commits on the worktree's branch that `base` does not have, one line
/// each (`<short sha> <subject>`). Empty when there is no base to compare with.
pub fn unmerged_commits(record: &WorktreeRecord, base: Option<&str>) -> Vec<String> {
    let source = Path::new(&record.source_root);
    let Some(base) = base
        .map(str::to_string)
        .or_else(|| record.base_branch.clone())
        .or_else(|| current_branch(source))
        .filter(|b| b != &record.branch)
    else {
        return Vec::new();
    };
    run(
        source,
        &[
            "log",
            "--format=%h %s",
            &format!("refs/heads/{base}..refs/heads/{}", record.branch),
            "--",
        ],
    )
    .map(|out| {
        out.lines()
            .map(str::to_string)
            .filter(|l| !l.is_empty())
            .collect()
    })
    .unwrap_or_default()
}

/// Files a tool writes as a side effect of running, never as work product.
///
/// Windows PowerShell leaves its module-analysis cache
/// (`Microsoft/Windows/PowerShell/ModuleAnalysisCache`, 84 KB, binary) in the
/// folder it started in when its profile folders do not resolve, and a task
/// commit then carried it into the proposal. Matched on the whole path,
/// case-insensitively, `/` or `\`.
pub fn is_tool_cache_path(path: &str) -> bool {
    let norm = path.replace('\\', "/").to_lowercase();
    let norm = norm.trim_start_matches("./");
    if norm.starts_with("microsoft/windows/powershell/") {
        return true;
    }
    let parts: Vec<&str> = norm.split('/').filter(|p| !p.is_empty()).collect();
    let Some(name) = parts.last() else {
        return false;
    };
    if matches!(*name, ".ds_store" | "thumbs.db") || name.ends_with(".pyc") {
        return true;
    }
    let dirs = &parts[..parts.len() - 1];
    dirs.iter().any(|d| matches!(*d, "__pycache__" | ".cache"))
        || dirs.windows(2).any(|w| w[0] == "node_modules" && w[1] == ".cache")
}

/// Whether `path` is under (or is) one of the paths a plan declared. A bare
/// `.` or an empty entry means "the whole tree", which says nothing about a
/// particular file, so it never rescues a cache file.
fn is_declared(path: &str, declared: &[String]) -> bool {
    let p = path.replace('\\', "/").to_lowercase();
    let p = p.trim_start_matches("./");
    declared.iter().any(|d| {
        let d = d.replace('\\', "/").to_lowercase();
        let d = d.trim_matches('/').trim_start_matches("./");
        !d.is_empty() && d != "." && (p == d || p.starts_with(&format!("{d}/")))
    })
}

/// A tool-cache file, or one whose name says it holds secrets (`.env*`,
/// `*.pem`, `id_*`, `credentials*`), that nobody asked for: not declared by
/// the plan. A path the plan names outright is always kept.
pub fn is_unwanted_cache(path: &str, declared: &[String]) -> bool {
    (is_tool_cache_path(path)
        || tauri_plugin_agent_tools::tools::command_guards::is_secret_looking(path))
        && !is_declared(path, declared)
}

/// Commit everything the session left uncommitted in its worktree.
///
/// Returns `false` when there was nothing to commit.
pub fn commit_pending(record: &WorktreeRecord, message: &str) -> Result<bool, String> {
    commit_pending_declared(record, message, &[])
}

/// [`commit_pending`], leaving tool-cache files out (see
/// [`is_tool_cache_path`]) unless one is under a path in `declared`. A file
/// left out stays on disk, untracked.
pub fn commit_pending_declared(
    record: &WorktreeRecord,
    message: &str,
    declared: &[String],
) -> Result<bool, String> {
    let path = Path::new(&record.path);
    let wanted: Vec<String> = pending(record)
        .into_iter()
        .filter(|p| !is_unwanted_cache(p, declared))
        .collect();
    if wanted.is_empty() {
        return Ok(false);
    }
    let message = if message.trim().is_empty() {
        "Work from a Flint session"
    } else {
        message.trim()
    };
    run(path, &["add", "-A"])?;
    // `add -A` takes the cache files too; take them back out of the index.
    // Only those that would be committed anyway, in batches for long lists.
    let unwanted: Vec<String> = pending(record)
        .into_iter()
        .filter(|p| is_unwanted_cache(p, declared))
        .collect();
    for chunk in unwanted.chunks(100) {
        let mut args: Vec<&str> = vec!["reset", "-q", "--"];
        args.extend(chunk.iter().map(String::as_str));
        // A path that was never in the index is not an error worth stopping for.
        let _ = run(path, &args);
    }
    let (staged_nothing, _) = run_status(path, &["diff", "--cached", "--quiet"])?;
    if staged_nothing {
        return Ok(false);
    }
    run_as_user(path, &["commit", "-q", "--no-verify", "-m", message])?;
    Ok(true)
}

/// Rename a session's branch after its title, keeping the short id.
///
/// Sessions start before they have a title, so their branch is first named
/// `flint/session-<id>`; once the title is known the branch follows it. Only a
/// branch in Flint's namespace is renamed, and the worktree stays checked out
/// on it (git moves the worktree's HEAD with the branch).
pub fn rename_branch(
    record: &WorktreeRecord,
    session_id: &str,
    title: &str,
) -> Result<WorktreeRecord, String> {
    if !is_flint_branch(&record.branch) {
        return Err(format!("{} is not a branch Flint named", record.branch));
    }
    let wanted = titled_branch_name(title, session_id);
    if wanted == record.branch {
        return Ok(record.clone());
    }
    let source = Path::new(&record.source_root);
    if run(
        source,
        &["rev-parse", "--verify", &format!("refs/heads/{wanted}")],
    )
    .is_ok()
    {
        return Err(format!("branch {wanted} already exists"));
    }
    run(source, &["branch", "-m", &record.branch, &wanted])?;
    let mut next = record.clone();
    next.branch = wanted;
    Ok(next)
}

/// What "Merge into <base>" did.
#[derive(serde::Serialize, Clone, Debug, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct MergeOutcome {
    /// The base branch now contains the session's branch.
    pub merged: bool,
    /// Merged by moving the base forward, with no merge commit.
    pub fast_forward: bool,
    /// The base already had everything; nothing changed.
    pub already_merged: bool,
    /// The branch merged into.
    pub target: String,
    /// The base's new tip, when it moved.
    pub new_tip: Option<String>,
    /// Files both sides changed incompatibly. Nothing was changed when this is
    /// non-empty.
    pub conflicts: Vec<String>,
    /// Whether the session's uncommitted work was committed first.
    pub committed_pending: bool,
}

/// The checkout (the user's own, or another worktree) that has `branch`
/// checked out, if any.
fn checkout_of(repo: &Path, branch: &str) -> Option<PathBuf> {
    let out = run(repo, &["worktree", "list", "--porcelain"]).ok()?;
    let mut path: Option<&str> = None;
    let wanted = format!("branch refs/heads/{branch}");
    for line in out.lines() {
        if let Some(rest) = line.strip_prefix("worktree ") {
            path = Some(rest);
        } else if line == wanted {
            return path.map(PathBuf::from);
        }
    }
    None
}

/// Merge a session's branch into its base branch (or `target`).
///
/// Fast-forwards when it can and writes a merge commit when it must. Conflicts
/// are found with `git merge-tree` before anything moves, so a conflicting
/// merge reports its files and leaves every checkout and ref exactly as it
/// was -- nothing is ever left half-merged. Uncommitted work in the session's
/// worktree is committed first only when `commit_message` says so; otherwise
/// it is a refusal that names the files.
///
/// The one case refused rather than handled: the base is checked out somewhere
/// with uncommitted changes or an operation in progress. Moving it there would
/// either overwrite that work or fail halfway, and both are worse than asking.
pub fn merge(
    record: &WorktreeRecord,
    target: Option<&str>,
    commit_message: Option<&str>,
) -> Result<MergeOutcome, String> {
    let source = PathBuf::from(&record.source_root);
    let target = target
        .map(str::to_string)
        .or_else(|| record.base_branch.clone())
        .ok_or_else(|| {
            "this worktree was made from a detached HEAD, so there is no branch to merge into; \
             pick one"
                .to_string()
        })?;
    if target.starts_with('-') || target == record.branch {
        return Err(format!("{target} is not a branch this can be merged into"));
    }
    let base_ref = format!("refs/heads/{target}");
    let base_tip = run(&source, &["rev-parse", "--verify", &base_ref])
        .map_err(|_| format!("branch {target} does not exist"))?;

    let mut committed_pending = false;
    let dirty = pending(record);
    if !dirty.is_empty() {
        match commit_message {
            Some(message) => committed_pending = commit_pending(record, message)?,
            None => {
                return Err(format!(
                    "the session has {} uncommitted change(s) that would not be merged: {}",
                    dirty.len(),
                    dirty.join(", ")
                ))
            }
        }
    }
    let tip = run(
        &source,
        &[
            "rev-parse",
            "--verify",
            &format!("refs/heads/{}", record.branch),
        ],
    )?;

    let is_ancestor = |a: &str, b: &str| {
        run_status(&source, &["merge-base", "--is-ancestor", a, b])
            .map(|(ok, _)| ok)
            .unwrap_or(false)
    };
    let mut outcome = MergeOutcome {
        merged: false,
        fast_forward: false,
        already_merged: false,
        target: target.clone(),
        new_tip: None,
        conflicts: Vec::new(),
        committed_pending,
    };
    if is_ancestor(&tip, &base_tip) {
        outcome.merged = true;
        outcome.already_merged = true;
        return Ok(outcome);
    }

    let new_tip = if is_ancestor(&base_tip, &tip) {
        outcome.fast_forward = true;
        tip.clone()
    } else {
        let (clean, out) = run_status(
            &source,
            &[
                "merge-tree",
                "--write-tree",
                "--name-only",
                "--no-messages",
                &base_tip,
                &tip,
            ],
        )?;
        let mut lines = out.lines();
        let tree = lines.next().unwrap_or_default().trim().to_string();
        if !clean {
            let conflicts: Vec<String> = lines
                .map(str::trim)
                .filter(|l| !l.is_empty())
                .map(str::to_string)
                .collect();
            let is_oid = tree.len() >= 40 && tree.bytes().all(|b| b.is_ascii_hexdigit());
            if !is_oid || conflicts.is_empty() {
                return Err(
                    "git could not test this merge (git 2.38 or newer is needed)".to_string(),
                );
            }
            outcome.conflicts = conflicts;
            return Ok(outcome);
        }
        let message = format!("Merge branch '{}' into {target}", record.branch);
        run_as_user(
            &source,
            &[
                "commit-tree",
                &tree,
                "-p",
                &base_tip,
                "-p",
                &tip,
                "-m",
                &message,
            ],
        )?
    };

    match checkout_of(&source, &target) {
        Some(checkout) => {
            if let Some(stopped) = operation_in_progress(&checkout) {
                return Err(format!(
                    "{target} is checked out at {} with a {} in progress; finish it first",
                    checkout.display(),
                    stopped.operation
                ));
            }
            let dirty = uncommitted(&checkout);
            if !dirty.is_empty() {
                return Err(format!(
                    "{target} is checked out at {} with uncommitted changes ({}); commit or \
                     stash them first so merging cannot overwrite them",
                    checkout.display(),
                    dirty.join(", ")
                ));
            }
            // A fast-forward to the new tip, whichever kind of merge made it:
            // the checkout's files and its branch move together.
            run(&checkout, &["merge", "--ff-only", "-q", &new_tip])?;
        }
        None => {
            // Nobody has it checked out, so only the ref moves -- and only if
            // it is still where it was when the merge was worked out.
            run(&source, &["update-ref", &base_ref, &new_tip, &base_tip])?;
        }
    }
    outcome.merged = true;
    outcome.new_tip = Some(new_tip);
    Ok(outcome)
}

/// `path` made absolute against this process's working directory, with `.`
/// and `..` resolved lexically. Nothing is required to exist yet.
pub fn absolute(path: &Path) -> Result<PathBuf, String> {
    let joined = if path.is_absolute() {
        path.to_path_buf()
    } else {
        std::env::current_dir()
            .map_err(|e| format!("could not resolve {}: {e}", path.display()))?
            .join(path)
    };
    let mut out = PathBuf::new();
    for c in joined.components() {
        match c {
            std::path::Component::CurDir => {}
            std::path::Component::ParentDir => {
                out.pop();
            }
            other => out.push(other.as_os_str()),
        }
    }
    Ok(out)
}

/// Remove a worktree and its branch.
///
/// Deliberately not called anywhere automatically. Discarding is the one
/// operation here that destroys work, so it happens because someone asked for
/// it, never as cleanup on a path that was doing something else.
///
/// A worktree with uncommitted changes refuses unless `force` says otherwise,
/// and the refusal names the files. That is the difference between "the user
/// chose to throw this away" and "the changes are gone and nobody was told":
/// the caller has to have seen the list to pass `force`.
pub fn discard(record: &WorktreeRecord, force: bool) -> Result<(), String> {
    let dirty = pending(record);
    if !force && !dirty.is_empty() {
        return Err(format!(
            "{} has {} uncommitted change(s) that removing it would destroy: {}",
            record.path,
            dirty.len(),
            dirty.join(", ")
        ));
    }
    let unmerged = unmerged_commits(record, None);
    if !force && !unmerged.is_empty() {
        return Err(format!(
            "branch {} has {} commit(s) that are not in {}; removing it would destroy: {}",
            record.branch,
            unmerged.len(),
            record.base_branch.as_deref().unwrap_or("its base"),
            unmerged.join("; ")
        ));
    }
    let source = PathBuf::from(&record.source_root);
    remove_checkout(&source, Path::new(&record.path))?;
    let _ = run(&source, &["branch", "-D", &record.branch]);
    Ok(())
}

/// Remove the folder of a linked worktree of `repo`, and Git's note of it.
///
/// Not with `git worktree remove`: on Windows that goes through a junction and
/// deletes what is inside the folder it points to. An agent whose checkout
/// lacks the installed packages makes one to those of the user. Here a link
/// goes and what it points to stays.
pub(crate) fn remove_checkout(repo: &Path, path: &Path) -> Result<(), String> {
    if path.join(".git").is_dir() {
        return Err(format!("{} is a repository of its own, so it is not removed", path.display()));
    }
    if path.exists() && !is_worktree_of(path, repo) {
        return Err(format!(
            "Git cannot read {} as a worktree of {}, so nobody can say what work it holds and it is not removed. \
             `git worktree repair`, run in the project, may mend it",
            path.display(),
            repo.display()
        ));
    }
    if run(path, &["rev-parse", "--absolute-git-dir"]).is_ok_and(|dir| Path::new(&dir).join("locked").exists()) {
        return Err(format!("{} is locked (`git worktree lock`), so it is not removed", path.display()));
    }
    let removed = std::fs::remove_dir_all(path);
    // Git drops the note of a worktree whose folder is gone, and only then
    // lets its branch be deleted.
    let _ = run(repo, &["worktree", "prune"]);
    match removed {
        Err(e) if path.exists() => Err(format!("{} could not be removed: {e}", path.display())),
        _ => Ok(()),
    }
}

/// [`discard`], but only for a worktree that `record.source_root`'s own Git
/// lists at `record.path` on `record.branch`, under `worktrees_root` and in
/// Flint's branch namespace (Jozkah/jan#57).
///
/// The record arrives over IPC. Checking only that its path sits under the
/// worktrees root let a decoy path (one that need not exist, which also
/// silenced the uncommitted-changes guard) carry any repository and any branch
/// into `git branch -D`. The repository itself is the authority on which
/// worktree holds which branch, so the whole triple is matched against it.
pub fn discard_owned(
    record: &WorktreeRecord,
    worktrees_root: &Path,
    force: bool,
) -> Result<(), String> {
    ensure_owned(record, worktrees_root)?;
    if !force {
        let busy = running_inside(&crate::core::app::commands::resolve_jan_data_folder(), record);
        if !busy.is_empty() {
            return Err(busy_message(&record.path, &busy));
        }
    }
    discard(record, force)
}

/// What may still be running inside a worktree: subagents this process has
/// not settled, and background jobs whose recorded project is the worktree
/// and whose process is still alive. Removing the folder under either one
/// would cut it off mid-write, so a discard that is not explicit refuses.
pub fn running_inside(data_folder: &Path, record: &WorktreeRecord) -> Vec<String> {
    let mut busy: Vec<String> = crate::core::agent::team_children::running_in(data_folder, &record.path)
        .into_iter()
        .map(|id| format!("subagent task {id}"))
        .collect();
    let here = Path::new(&record.path).canonicalize().ok();
    for owner in tauri_plugin_agent_tools::job_record::owners(data_folder) {
        for job in tauri_plugin_agent_tools::job_record::read_owner(data_folder, &owner) {
            if job.state != tauri_plugin_agent_tools::job_record::JobState::Running || job.project.is_empty() {
                continue;
            }
            let inside = match (&here, Path::new(&job.project).canonicalize().ok()) {
                (Some(h), Some(p)) => p.starts_with(h),
                _ => false,
            };
            if inside
                && tauri_plugin_agent_tools::job_record::still_running(&job.identity)
                    == tauri_plugin_agent_tools::job_record::Verdict::Alive
            {
                busy.push(format!("background job {}", job.id));
            }
        }
    }
    busy
}

fn busy_message(path: &str, busy: &[String]) -> String {
    format!(
        "{} may still be in use by {}; stop it first, or discard explicitly (force) to remove the worktree anyway",
        path,
        busy.join(", ")
    )
}

#[cfg(test)]
mod busy_tests {
    use super::*;

    #[test]
    fn the_refusal_names_what_is_running_and_how_to_override() {
        let msg = busy_message("/w/x", &["subagent task t1".into()]);
        assert!(msg.contains("subagent task t1") && msg.contains("force"), "{msg}");
    }

    #[test]
    fn a_folder_with_nothing_recorded_is_not_busy() {
        let data = std::env::temp_dir().join("flint-busy-none");
        assert!(crate::core::agent::team_children::running_in(&data, "/w/none").is_empty());
    }
}

/// Refuse a record that `record.source_root`'s own Git does not list at
/// `record.path` on `record.branch` under `worktrees_root`.
pub fn ensure_owned(record: &WorktreeRecord, worktrees_root: &Path) -> Result<(), String> {
    let normal = |p: &str| {
        resolve_lexically(Path::new(p))
            .map(|resolved| {
                crate::core::app::commands::strip_verbatim_prefix(resolved)
                    .to_string_lossy()
                    .into_owned()
            })
            .unwrap_or_else(|_| p.to_string())
    };
    let wanted = normal(&record.path);
    let known = list(Path::new(&record.source_root), worktrees_root)
        .into_iter()
        .any(|w| w.branch == record.branch && normal(&w.path) == wanted);
    if known {
        return Ok(());
    }
    let (path, branch) = (normal(&record.path), &record.branch);
    // A task that changes branches in its own folder leaves it like this.
    let on = Path::new(&record.path)
        .join(".git")
        .is_file()
        .then(|| run(Path::new(&record.path), &["branch", "--show-current"]).ok())
        .flatten();
    Err(match on {
        Some(on) if on.trim() != branch => {
            let on = if on.trim().is_empty() { "a commit of no branch".to_string() } else { format!("{:?}", on.trim()) };
            format!("the folder {path} is on {on} and not on its branch {branch}. `git switch {branch}` there puts that right")
        }
        _ => format!("{path} is not a worktree Flint manages on branch {branch} of {}", normal(&record.source_root)),
    })
}

/// Every Flint-owned worktree of this repository that is actually on disk.
///
/// Read from Git rather than from anything Flint persisted, and that is the
/// point: the renderer's record of its worktrees dies with the process, so
/// after a crash the only truthful source is the repository itself. What comes
/// back is a list of places work might be sitting — never authority. Nothing
/// here issues a grant, and a recovered worktree is written only after someone
/// authorizes it again, so recovery can restore work without restoring access.
pub fn list(repo: &Path, worktrees_root: &Path) -> Vec<WorktreeRecord> {
    let Ok(identity) = identity(repo) else {
        return Vec::new();
    };
    let Ok(out) = run(repo, &["worktree", "list", "--porcelain"]) else {
        return Vec::new();
    };

    let mut found = Vec::new();
    let mut path: Option<String> = None;
    let mut head: Option<String> = None;
    let mut branch: Option<String> = None;
    let flush = |path: &mut Option<String>,
                 head: &mut Option<String>,
                 branch: &mut Option<String>,
                 found: &mut Vec<WorktreeRecord>| {
        let (Some(p), Some(h), Some(b)) = (path.take(), head.take(), branch.take()) else {
            return;
        };
        // Ours, and where we put them: a worktree the user made themselves is
        // not Flint's to list, offer to delete, or reason about.
        if !is_flint_branch(&b) || !contained(Path::new(&p), worktrees_root) {
            return;
        }
        // `git worktree list --porcelain` reports `C:/Users/...` on Windows,
        // while every record Flint creates holds a native `C:\Users\...`. Left
        // as git printed it, the same worktree compared unequal to itself --
        // so a listed worktree could not be matched to the one that made it.
        // Resolved the same way `contained` resolves, so both sides of any
        // comparison have been through the same normalisation.
        let p = resolve_lexically(Path::new(&p))
            .map(|resolved| {
                crate::core::app::commands::strip_verbatim_prefix(resolved)
                    .to_string_lossy()
                    .into_owned()
            })
            .unwrap_or(p);
        found.push(WorktreeRecord {
            path: p,
            branch: b,
            base_sha: h,
            source_root: identity.root.clone(),
            identity: identity.clone(),
            uncommitted_at_creation: Vec::new(),
            base_branch: None,
            notes: Vec::new(),
        });
    };

    for line in out.lines() {
        if let Some(rest) = line.strip_prefix("worktree ") {
            flush(&mut path, &mut head, &mut branch, &mut found);
            path = Some(rest.to_string());
        } else if let Some(rest) = line.strip_prefix("HEAD ") {
            head = Some(rest.to_string());
        } else if let Some(rest) = line.strip_prefix("branch refs/heads/") {
            branch = Some(rest.to_string());
        }
    }
    flush(&mut path, &mut head, &mut branch, &mut found);
    // Git knows where they are, but not they where it is.
    if found.iter().any(|record| is_cut_off(Path::new(&record.path))) {
        let _ = run(repo, &["worktree", "repair"]);
    }
    found.sort_by(|a, b| a.path.cmp(&b.path));
    found
}

/// Whether the worktree at `path` points to a repository that is not there: the
/// project was moved or renamed since. Git can say nothing of what it holds then.
fn is_cut_off(path: &Path) -> bool {
    let Ok(link) = std::fs::read_to_string(path.join(".git")) else {
        return false;
    };
    link.trim().strip_prefix("gitdir:").is_some_and(|dir| !path.join(dir.trim()).exists())
}

/// The namespace every branch Flint creates lives under.
pub const BRANCH_PREFIX: &str = "jan/cowork/";

/// The namespace of branches named from a session's title.
pub const FLINT_BRANCH_PREFIX: &str = "flint/";

/// Drop the bookkeeping for worktrees whose directories are gone.
///
/// Idempotent, and safe to call at startup: it touches only Git's own record of
/// worktrees that no longer exist, and never a directory.
pub fn prune(repo: &Path) -> Result<(), String> {
    run(repo, &["worktree", "prune"]).map(|_| ())
}

/// Refuse a path that is not a plain entry inside the worktree.
///
/// Both the directories a run wants symlinked and the paths it wants a sparse
/// checkout narrowed to are repository-relative, and both are attacker-reachable
/// through persisted state, so both pass through here. The refusals are the ones
/// that would otherwise let an entry name something outside the worktree or the
/// repository's own bookkeeping:
///
/// - an absolute path (`/etc/...`), a Windows drive (`C:\...`, `C:/...`) or a
///   UNC path (`\\server\share`) — all of which name somewhere other than a
///   place inside the worktree;
/// - a backslash anywhere, which is both the Windows separator and the lead-in
///   for the two cases above — a repository-relative path is written with `/`;
/// - a `..` component, which climbs out of the worktree;
/// - a `.git` component, in any case, which reaches into the repository's own
///   directory rather than its working tree.
///
/// A rejected entry fails the whole call. Silently skipping it would apply an
/// optimization the caller did not get to see refused.
pub fn validate_repo_rel(p: &str) -> Result<(), String> {
    if p.is_empty() {
        return Err("an empty path is not a valid entry".to_string());
    }
    if p.contains('\\') {
        return Err(format!(
            "{p} contains a backslash; a path inside the worktree is written with forward slashes"
        ));
    }
    if p.starts_with('/') {
        return Err(format!(
            "{p} is absolute; only paths inside the worktree are allowed"
        ));
    }
    if p.starts_with('-') {
        return Err(format!(
            "{p} starts with `-`; it would be read as a git option"
        ));
    }
    let bytes = p.as_bytes();
    if bytes.len() >= 2 && bytes[1] == b':' && bytes[0].is_ascii_alphabetic() {
        return Err(format!(
            "{p} names a drive; only paths inside the worktree are allowed"
        ));
    }
    for segment in p.split('/') {
        if segment == ".." {
            return Err(format!("{p} climbs out of the worktree with `..`"));
        }
        if segment.eq_ignore_ascii_case(".git") {
            return Err(format!("{p} reaches into the repository's .git directory"));
        }
    }
    Ok(())
}

/// Create a directory link at `link` that points at `target`.
///
/// A link rather than a copy so a heavy directory — `node_modules`, a build
/// cache — is shared with the source rather than duplicated for every worktree.
#[cfg(unix)]
pub(crate) fn link_dir(target: &Path, link: &Path) -> Result<(), String> {
    std::os::unix::fs::symlink(target, link).map_err(|e| {
        format!(
            "could not link {} -> {}: {e}",
            link.display(),
            target.display()
        )
    })
}

/// As [`link_dir`], on Windows.
///
/// A directory symlink is preferred, but creating one needs a privilege the
/// user may not hold (`SeCreateSymbolicLinkPrivilege`), so a denied symlink
/// falls back to a junction, which needs no privilege and shares the directory
/// just as well.
#[cfg(windows)]
pub(crate) fn link_dir(target: &Path, link: &Path) -> Result<(), String> {
    if std::os::windows::fs::symlink_dir(target, link).is_ok() {
        return Ok(());
    }
    junction(target, link).map_err(|e| {
        format!(
            "could not link {} -> {}: {e}",
            link.display(),
            target.display()
        )
    })
}

/// Make the folder `link` a junction to `target`, as `mklink /J` does. Asked of
/// Windows itself: a project can have a thousand packages to link, and `cmd`
/// takes no path longer than 260 characters.
#[cfg(windows)]
fn junction(target: &Path, link: &Path) -> std::io::Result<()> {
    use std::os::windows::{ffi::OsStrExt as _, fs::OpenOptionsExt as _, io::AsRawHandle as _};
    use windows_sys::Win32::Storage::FileSystem::{FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT};
    use windows_sys::Win32::System::IO::DeviceIoControl;
    const FSCTL_SET_REPARSE_POINT: u32 = 0x0009_00A4;
    const IO_REPARSE_TAG_MOUNT_POINT: u32 = 0xA000_0003;

    let target = crate::core::app::commands::strip_verbatim_prefix(std::path::absolute(target)?);
    let shown: Vec<u16> = target.as_os_str().encode_wide().collect();
    let real: Vec<u16> = r"\??\".encode_utf16().chain(shown.iter().copied()).collect();
    // The two names, each with a zero after it, behind where they start and how
    // long they are, in bytes.
    let (real_len, shown_len) = (real.len() * 2, shown.len() * 2);
    let mut names: Vec<u16> = vec![0, real_len as u16, (real_len + 2) as u16, shown_len as u16];
    names.extend(real.iter().chain(&[0]).chain(&shown).chain(&[0]));
    let mut data: Vec<u8> = IO_REPARSE_TAG_MOUNT_POINT.to_le_bytes().to_vec();
    data.extend(((names.len() * 2) as u16).to_le_bytes());
    data.extend([0, 0]);
    data.extend(names.iter().flat_map(|unit| unit.to_le_bytes()));

    std::fs::create_dir(link)?;
    let made = std::fs::OpenOptions::new()
        .write(true)
        .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
        .open(link)
        .and_then(|folder| {
            let mut returned = 0;
            // SAFETY: the handle is open for the whole call, `data` is a complete
            // REPARSE_DATA_BUFFER of the length given, and nothing is written back.
            let ok = unsafe {
                DeviceIoControl(
                    folder.as_raw_handle(),
                    FSCTL_SET_REPARSE_POINT,
                    data.as_ptr().cast(),
                    data.len() as u32,
                    std::ptr::null_mut(),
                    0,
                    &mut returned,
                    std::ptr::null_mut(),
                )
            };
            if ok == 0 { Err(std::io::Error::last_os_error()) } else { Ok(()) }
        });
    if made.is_err() {
        let _ = std::fs::remove_dir(link);
    }
    made
}

/// Apply opt-in optimizations to an already-created worktree.
///
/// Two independent optimizations, applied in a fixed order:
///
/// 1. **Sparse checkout, first.** When `sparse_paths` is non-empty the worktree
///    is switched to cone-mode sparse checkout and narrowed to those paths. This
///    happens before any link because `sparse-checkout set` rewrites the working
///    tree to match the cone — materialising and pruning tracked paths. A link
///    placed first could sit in a directory that a later checkout then removes or
///    collides with; narrowing the tracked tree first leaves each link in a spot
///    git will not touch again.
///
/// 2. **Directory links, after.** Each entry in `symlink_dirs` becomes a link
///    inside the worktree pointing at the same relative directory in the source
///    working tree, so a heavy directory is shared rather than recopied. An entry
///    whose path already exists in the worktree is an error, never an overwrite:
///    the run may have created it or the sparse checkout just materialised it,
///    and replacing it with a link would discard it.
///
/// Every entry in both lists is validated with [`validate_repo_rel`] up front, so
/// a bad entry fails the call before anything is written.
pub fn apply_optimizations(
    worktree: &Path,
    source_root: &Path,
    symlink_dirs: &[String],
    sparse_paths: &[String],
) -> Result<(), String> {
    for entry in sparse_paths.iter().chain(symlink_dirs.iter()) {
        validate_repo_rel(entry)?;
    }

    if !sparse_paths.is_empty() {
        run(worktree, &["sparse-checkout", "init", "--cone"])?;
        let mut args: Vec<&str> = vec!["sparse-checkout", "set", "--"];
        args.extend(sparse_paths.iter().map(String::as_str));
        run(worktree, &args)?;
    }

    for rel in symlink_dirs {
        let link = worktree.join(rel);
        let target = source_root.join(rel);
        // A link inside the source that leads out of it, or a worktree folder
        // that is itself a link out, would share (or write into) a place that
        // is neither checkout. Refuse by where each one really resolves.
        if let (Ok(real_target), Ok(real_source)) = (target.canonicalize(), source_root.canonicalize()) {
            if !real_target.starts_with(&real_source) {
                return Err(format!(
                    "{rel} in the source checkout is a link that leads outside it; refusing to share it"
                ));
            }
        }
        if let Some(anchor) = link.ancestors().skip(1).find(|a| a.exists()) {
            if let (Ok(real_anchor), Ok(real_wt)) = (anchor.canonicalize(), worktree.canonicalize()) {
                if !real_anchor.starts_with(&real_wt) {
                    return Err(format!(
                        "{rel} would be created outside the worktree (a parent folder is a link out of it)"
                    ));
                }
            }
        }
        // `symlink_metadata` rather than `exists`, so a path that is already a
        // (possibly broken) link is caught too, not just a real directory.
        if link.symlink_metadata().is_ok() {
            return Err(format!(
                "{} already exists in the worktree; refusing to replace it with a link",
                link.display()
            ));
        }
        if let Some(parent) = link.parent() {
            std::fs::create_dir_all(parent)
                .map_err(|e| format!("could not create {}: {e}", parent.display()))?;
        }
        link_dir(&target, &link)?;
    }
    Ok(())
}

/// A link to a folder elsewhere, as a user without the right to make symlinks
/// gets one: a junction on Windows.
#[cfg(test)]
pub(crate) fn link_folder(target: &Path, link: &Path) {
    #[cfg(unix)]
    link_dir(target, link).unwrap();
    #[cfg(windows)]
    junction(target, link).unwrap();
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    #[test]
    fn a_folder_link_works_deep_down_and_with_any_name() {
        let base = tempfile::tempdir().unwrap();
        let target = base.path().join("Größe & 100% (x)");
        std::fs::create_dir_all(&target).unwrap();
        std::fs::write(target.join("a.txt"), "x").unwrap();
        // Past the 260 characters that programs on Windows once stopped at.
        let deep = base.path().join("d".repeat(120)).join("e".repeat(120));
        std::fs::create_dir_all(&deep).unwrap();
        link_folder(&target, &deep.join("link"));
        // The way Windows spells a path it was asked to resolve.
        link_folder(&target.canonicalize().unwrap(), &deep.join("resolved"));
        for link in ["link", "resolved"] {
            assert_eq!(std::fs::read_to_string(deep.join(link).join("a.txt")).unwrap(), "x", "{link}");
        }
        assert!(std::fs::symlink_metadata(deep.join("link")).unwrap().file_type().is_symlink());
        std::fs::remove_dir_all(base.path().join("d".repeat(120))).unwrap();
        assert!(target.join("a.txt").exists());
    }

    /// R20: creating an isolated checkout runs no hook the repository holds.
    #[test]
    fn a_secret_looking_file_is_left_out_unless_the_plan_names_it() {
        assert!(is_unwanted_cache(".env", &[]));
        assert!(is_unwanted_cache("deploy/server.pem", &[".".to_string()]));
        assert!(!is_unwanted_cache(".env", &[".env".to_string()]));
        assert!(!is_unwanted_cache(".env.example", &[]));
        assert!(!is_unwanted_cache("src/main.rs", &[]));
    }

    #[test]
    fn an_isolated_checkout_runs_no_hook() {
        let base = std::env::temp_dir().join(format!("jan-wt-nohook-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let repo = base.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        git_in(&repo, &["init", "-q", "-b", "main"]);
        git_in(&repo, &["config", "user.email", "t@example.invalid"]);
        git_in(&repo, &["config", "user.name", "Test"]);
        std::fs::write(repo.join("f.txt"), "f\n").unwrap();
        git_in(&repo, &["add", "-A"]);
        git_in(&repo, &["commit", "-qm", "first"]);
        let marker = base.join("hook-ran.txt");
        std::fs::write(
            repo.join(".git/hooks/post-checkout"),
            format!(
                "#!/bin/sh\necho ran > '{}'\n",
                marker.to_string_lossy().replace('\\', "/")
            ),
        )
        .unwrap();
        let checkout = base.join("checkout");
        run(
            &repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                "isolated",
                &checkout.to_string_lossy(),
            ],
        )
        .expect("worktree add");
        assert!(checkout.join("f.txt").exists());
        assert!(!marker.exists(), "the repository's post-checkout hook ran");
        let _ = run(
            &repo,
            &["worktree", "remove", "--force", &checkout.to_string_lossy()],
        );
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Reopening a cowork session runs, from a process with no console, the
    /// git helpers a restore needs: status, worktree prune/list/ensure/state,
    /// a checkpoint, the folder identity, and the job reconcile. None of that
    /// may put a console window on screen. Watched on the real desktop from a
    /// console-less copy of this test binary.
    #[cfg(windows)]
    #[test]
    fn restoring_a_session_opens_no_console_window() {
        use jan_process::console_watch::{headless_case, Expect};
        let name = std::thread::current().name().unwrap().to_string();
        headless_case(
            &name,
            || {
                let base =
                    std::env::temp_dir().join(format!("jan-wt-restore {}", std::process::id()));
                let _ = std::fs::remove_dir_all(&base);
                let repo = base.join("repo with space");
                std::fs::create_dir_all(&repo).unwrap();
                git_in(&repo, &["init", "-q", "-b", "main"]);
                git_in(&repo, &["config", "user.email", "t@example.invalid"]);
                git_in(&repo, &["config", "user.name", "Test"]);
                std::fs::write(repo.join("f.txt"), "f\n").unwrap();
                git_in(&repo, &["add", "-A"]);
                git_in(&repo, &["commit", "-qm", "first"]);
                std::fs::write(repo.join("f.txt"), "changed\n").unwrap();
                let roots = base.join("worktrees");
                let data = base.join("data");
                std::fs::create_dir_all(&data).unwrap();
                // A few times over, the way a restore that renders and
                // re-renders does, so a window with a lifetime of milliseconds
                // has many chances to be caught.
                for _ in 0..3 {
                    let status =
                        super::super::git::status(&repo, super::super::git::DiffScope::All)
                            .unwrap();
                    assert_eq!(status.branch.as_deref(), Some("main"));
                    let _ = prune(&repo);
                    let record =
                        ensure(&repo, &roots, "059d197c-c025-57a1-90ec-b71420e584f0").unwrap();
                    assert_eq!(state(&record), WorktreeState::Ready);
                    assert_eq!(list(&repo, &roots).len(), 1);
                    let made = super::super::checkpoint::capture(
                        &repo,
                        "059d197c-c025-57a1-90ec-b71420e584f0",
                        None,
                        "restore",
                        &[PathBuf::from("f.txt")],
                        super::super::checkpoint::Destination::UserCheckout,
                    )
                    .unwrap();
                    assert!(!made.sha.is_empty());
                    let _ = super::super::session_bundle::folder_identity(&repo);
                    let _ = tauri_plugin_agent_tools::worker::reconcile_all(&data);
                }
                let _ = std::fs::remove_dir_all(&base);
            },
            Expect::NoWindow,
        );
    }

    fn git_in(dir: &Path, args: &[&str]) {
        use jan_process::CommandConsole;
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            // Test scaffolding, not the code under test: from a console-less
            // process a plain `git` would open a window of its own and the
            // window test below would blame the wrong thing.
            .background()
            .env("GIT_AUTHOR_NAME", "T")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "T")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .output()
            .expect("git");
        assert!(
            out.status.success(),
            "git {:?} failed: {}",
            args,
            String::from_utf8_lossy(&out.stderr)
        );
    }

    struct Fixture {
        _dir: tempfile::TempDir,
        repo: PathBuf,
        worktrees: PathBuf,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().expect("tempdir");
        let repo = dir.path().join("repo");
        let worktrees = dir.path().join("worktrees");
        std::fs::create_dir_all(&repo).unwrap();
        git_in(&repo, &["init", "-q", "-b", "main"]);
        std::fs::write(repo.join("a.txt"), "one").unwrap();
        git_in(&repo, &["add", "."]);
        git_in(&repo, &["commit", "-q", "-m", "first"]);
        Fixture {
            _dir: dir,
            repo,
            worktrees,
        }
    }

    /// The regression, found on Windows: the app's data folder was the
    /// relative `./data`, git resolved the worktree against the repository and
    /// everything else against the working directory, and authorizing the
    /// worktree then failed with "cannot find the file". A relative root is
    /// now made absolute once, so the record names the worktree where it is.
    #[test]
    fn a_relative_worktrees_root_is_resolved_once_and_never_inside_the_repo() {
        let f = fixture();
        let relative = PathBuf::from(format!("target/jan-wt-relative-{}", std::process::id()));
        let record = ensure(&f.repo, &relative, "session-rel").expect("created");
        let path = PathBuf::from(&record.path);
        assert!(path.is_absolute(), "{}", record.path);
        assert!(path.is_dir(), "the record names where the worktree is");
        assert!(
            !path.starts_with(f.repo.canonicalize().unwrap()) && !path.starts_with(&f.repo),
            "the worktree landed inside the repository: {}",
            record.path
        );
        assert_eq!(state(&record), WorktreeState::Ready);
        let _ = discard(&record, true);
        let _ = std::fs::remove_dir_all(&relative);
    }

    #[test]
    fn absolute_resolves_dots_without_touching_the_disk() {
        let cwd = std::env::current_dir().unwrap();
        assert_eq!(
            absolute(Path::new("./a/./b/../c")).unwrap(),
            cwd.join("a").join("c")
        );
        let abs = cwd.join("x");
        assert_eq!(absolute(&abs).unwrap(), abs);
    }

    #[test]
    fn identifies_a_repository_by_its_first_commit() {
        let f = fixture();
        let id = identity(&f.repo).expect("identity");
        assert!(id.first_commit.is_some());
        // The key is what names the directory, so it has to be stable.
        assert_eq!(id.key(), identity(&f.repo).unwrap().key());
    }

    #[test]
    fn two_repositories_are_not_the_same_repository() {
        let f = fixture();
        let other = f._dir.path().join("other");
        std::fs::create_dir_all(&other).unwrap();
        git_in(&other, &["init", "-q", "-b", "main"]);
        std::fs::write(other.join("b.txt"), "two").unwrap();
        git_in(&other, &["add", "."]);
        git_in(&other, &["commit", "-q", "-m", "first"]);

        assert_ne!(identity(&f.repo).unwrap(), identity(&other).unwrap());
        assert_ne!(
            identity(&f.repo).unwrap().key(),
            identity(&other).unwrap().key()
        );
    }

    #[test]
    fn refuses_a_folder_that_is_not_a_repository() {
        let dir = tempfile::tempdir().unwrap();
        assert!(identity(dir.path()).is_err());
    }

    #[test]
    fn worktreeinclude_copies_only_ignored_matching_files() {
        let f = fixture();
        std::fs::write(f.repo.join(".gitignore"), ".env
big.bin
other.log
").unwrap();
        std::fs::write(f.repo.join(".worktreeinclude"), ".env
big.bin
a.txt
").unwrap();
        git_in(&f.repo, &["add", "."]);
        git_in(&f.repo, &["commit", "-q", "-m", "cfg"]);
        std::fs::write(f.repo.join(".env"), "SECRET=1").unwrap();
        std::fs::write(f.repo.join("other.log"), "x").unwrap();
        std::fs::write(
            f.repo.join("big.bin"),
            vec![0u8; (WORKTREEINCLUDE_MAX_BYTES + 1) as usize],
        )
        .unwrap();
        let record = ensure(&f.repo, &f.worktrees, "s-inc").expect("create");
        let wt = PathBuf::from(&record.path);
        assert_eq!(std::fs::read_to_string(wt.join(".env")).unwrap(), "SECRET=1");
        assert!(!wt.join("other.log").exists(), "not matched by the include file");
        assert!(!wt.join("big.bin").exists(), "over the size cap");
        assert!(record.notes.iter().any(|n| n.contains("big.bin")));
        // a.txt matches but is tracked: the checkout owns it, content unchanged
        assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "one");
    }

    #[test]
    fn worktreeinclude_absent_changes_nothing() {
        let f = fixture();
        std::fs::write(f.repo.join(".gitignore"), ".env
").unwrap();
        std::fs::write(f.repo.join(".env"), "x").unwrap();
        let record = ensure(&f.repo, &f.worktrees, "s-none").expect("create");
        assert!(!PathBuf::from(&record.path).join(".env").exists());
    }

    #[test]
    fn worktreeinclude_never_follows_symlinks_out_of_the_repo() {
        let f = fixture();
        let outside = f._dir.path().join("outside.txt");
        std::fs::write(&outside, "private").unwrap();
        std::fs::write(f.repo.join(".gitignore"), "link.txt
").unwrap();
        std::fs::write(f.repo.join(".worktreeinclude"), "link.txt
").unwrap();
        git_in(&f.repo, &["add", "."]);
        git_in(&f.repo, &["commit", "-q", "-m", "cfg"]);
        #[cfg(unix)]
        std::os::unix::fs::symlink(&outside, f.repo.join("link.txt")).unwrap();
        #[cfg(windows)]
        let _ = std::os::windows::fs::symlink_file(&outside, f.repo.join("link.txt"));
        let record = ensure(&f.repo, &f.worktrees, "s-link").expect("create");
        assert!(!PathBuf::from(&record.path).join("link.txt").exists());
    }

    #[test]
    fn creates_a_worktree_outside_the_source_checkout() {
        let f = fixture();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");

        let path = PathBuf::from(&record.path);
        assert!(path.exists());
        // The property the whole mode rests on: the isolated checkout is not
        // inside the one the user is working in.
        assert!(!path.starts_with(&f.repo));
        assert_eq!(record.branch, branch_name("session-1"));
        assert_eq!(state(&record), WorktreeState::Ready);
    }

    #[test]
    fn the_source_checkout_is_left_alone() {
        let f = fixture();
        let before = std::fs::read_to_string(f.repo.join("a.txt")).unwrap();
        let branch_before = run(&f.repo, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap();

        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        std::fs::write(PathBuf::from(&record.path).join("a.txt"), "changed").unwrap();

        assert_eq!(
            std::fs::read_to_string(f.repo.join("a.txt")).unwrap(),
            before
        );
        assert_eq!(
            run(&f.repo, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap(),
            branch_before
        );
    }

    #[test]
    fn reuses_the_same_worktree_across_restarts() {
        let f = fixture();
        let first = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        // A second call is what happens after a restart: it must find the work
        // that is already there rather than start a second branch beside it.
        let second = ensure(&f.repo, &f.worktrees, "session-1").expect("reuse");

        assert_eq!(first.path, second.path);
        assert_eq!(first.branch, second.branch);
    }

    #[test]
    fn a_head_base_carries_unpushed_commits_and_targets_the_current_branch() {
        let f = fixture();
        git_in(&f.repo, &["checkout", "-q", "-b", "topic"]);
        std::fs::write(f.repo.join("b.txt"), "two").unwrap();
        git_in(&f.repo, &["add", "."]);
        git_in(&f.repo, &["commit", "-q", "-m", "unpushed"]);
        let opts = EnsureOptions { title: None, base: Some("HEAD".into()) };
        let record = ensure_with(&f.repo, &f.worktrees, "s-head", &opts).expect("create");
        assert!(PathBuf::from(&record.path).join("b.txt").exists());
        assert_eq!(record.base_branch.as_deref(), Some("topic"));
        // The default (fresh) base starts from main and does not have it.
        let fresh = ensure(&f.repo, &f.worktrees, "s-fresh").expect("create");
        assert!(!PathBuf::from(&fresh.path).join("b.txt").exists());
        assert_eq!(fresh.base_branch.as_deref(), Some("main"));
    }

    #[test]
    fn a_pull_request_base_fetches_pull_head_from_origin() {
        let f = fixture();
        let origin = f._dir.path().join("origin.git");
        git_in(f._dir.path(), &["init", "-q", "--bare", "-b", "main", "origin.git"]);
        git_in(&f.repo, &["remote", "add", "origin", &origin.to_string_lossy()]);
        git_in(&f.repo, &["checkout", "-q", "-b", "pr-work"]);
        std::fs::write(f.repo.join("pr.txt"), "from the pr").unwrap();
        git_in(&f.repo, &["add", "."]);
        git_in(&f.repo, &["commit", "-q", "-m", "pr"]);
        git_in(&f.repo, &["push", "-q", "origin", "HEAD:refs/pull/7/head"]);
        git_in(&f.repo, &["checkout", "-q", "main"]);
        git_in(&f.repo, &["branch", "-q", "-D", "pr-work"]);

        let opts = EnsureOptions { title: Some("pr-7".into()), base: Some("pr:7".into()) };
        let record = ensure_with(&f.repo, &f.worktrees, "s-pr", &opts).expect("create");
        assert!(PathBuf::from(&record.path).join("pr.txt").exists());
        assert_eq!(record.base_branch, None);
        assert!(record.notes.iter().any(|n| n.contains("pull request #7")));

        let missing = EnsureOptions { title: None, base: Some("pr:99".into()) };
        let err = ensure_with(&f.repo, &f.worktrees, "s-pr2", &missing).unwrap_err();
        assert!(err.contains("could not fetch pull request #99"), "{err}");
        let wrong = EnsureOptions { title: None, base: Some("pr:other/thing#7".into()) };
        assert!(ensure_with(&f.repo, &f.worktrees, "s-pr3", &wrong).unwrap_err().contains("is not other/thing"));
        let junk = EnsureOptions { title: None, base: Some("pr:-1".into()) };
        assert!(ensure_with(&f.repo, &f.worktrees, "s-pr4", &junk).is_err());
    }

    #[test]
    fn resuming_finds_its_worktree_and_never_makes_one() {
        let f = fixture();
        assert_eq!(resume_existing(&f.repo, &f.worktrees, "s-r").unwrap(), None);
        assert!(!f.worktrees.exists() || std::fs::read_dir(&f.worktrees).map(|d| d.count() == 0).unwrap_or(true));
        let made = ensure(&f.repo, &f.worktrees, "s-r").expect("create");
        let found = resume_existing(&f.repo, &f.worktrees, "s-r").unwrap().expect("found");
        assert_eq!(found.path, made.path);
        // Removed behind its back: gone, not recreated.
        run(&f.repo, &["worktree", "remove", "--force", &made.path]).unwrap();
        assert_eq!(resume_existing(&f.repo, &f.worktrees, "s-r").unwrap(), None);
        assert!(!PathBuf::from(&made.path).exists());
    }

    #[test]
    fn resuming_refuses_a_directory_that_is_not_a_linked_worktree() {
        let f = fixture();
        let made = ensure(&f.repo, &f.worktrees, "s-x").expect("create");
        run(&f.repo, &["worktree", "remove", "--force", &made.path]).unwrap();
        // A separate clone-like repository in its place.
        std::fs::create_dir_all(&made.path).unwrap();
        git_in(&PathBuf::from(&made.path), &["init", "-q"]);
        let err = resume_existing(&f.repo, &f.worktrees, "s-x").unwrap_err();
        assert!(err.contains("not a linked git worktree"), "{err}");
    }

    #[test]
    fn different_sessions_get_different_worktrees() {
        let f = fixture();
        let a = ensure(&f.repo, &f.worktrees, "session-1").expect("a");
        let b = ensure(&f.repo, &f.worktrees, "session-2").expect("b");

        assert_ne!(a.path, b.path);
        assert_ne!(a.branch, b.branch);
    }

    #[test]
    fn refuses_a_branch_that_is_already_someone_elses() {
        let f = fixture();
        // Picking another name here would leave the user with two branches and
        // no explanation of why.
        git_in(&f.repo, &["branch", &branch_name("session-1")]);

        let err = ensure(&f.repo, &f.worktrees, "session-1").expect_err("refuse");
        assert!(err.contains("already exists"), "{err}");
    }

    #[test]
    fn refuses_a_directory_in_its_place_that_is_not_a_worktree() {
        let f = fixture();
        let id = identity(&f.repo).unwrap();
        let path = worktree_path(&f.worktrees, &id, "session-1");
        std::fs::create_dir_all(&path).unwrap();
        std::fs::write(path.join("stray.txt"), "not ours").unwrap();

        let err = ensure(&f.repo, &f.worktrees, "session-1").expect_err("refuse");
        assert!(err.contains("not a worktree"), "{err}");
    }

    #[test]
    fn records_what_the_worktree_could_not_see() {
        let f = fixture();
        // A worktree is made from committed state, so this edit is invisible to
        // the run. Recording it is what lets the UI say so.
        std::fs::write(f.repo.join("a.txt"), "uncommitted change").unwrap();
        std::fs::write(f.repo.join("new.txt"), "untracked").unwrap();

        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        assert!(record.uncommitted_at_creation.iter().any(|p| p == "a.txt"));
        assert!(record
            .uncommitted_at_creation
            .iter()
            .any(|p| p == "new.txt"));
    }

    /// Run git expecting failure: a conflicting merge, rebase, cherry-pick or
    /// revert exits non-zero and leaves its state behind, which is the point.
    fn git_conflicting(dir: &Path, args: &[&str]) {
        use jan_process::CommandConsole;
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .background()
            .env("GIT_AUTHOR_NAME", "T")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "T")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .env("GIT_EDITOR", "true")
            .output()
            .expect("git");
        assert!(
            !out.status.success(),
            "git {args:?} was expected to stop on a conflict"
        );
    }

    /// `main` and `topic` both edit a.txt; returns the fixture on `main` with
    /// `topic`'s commit available to conflict with.
    fn diverged() -> Fixture {
        let f = fixture();
        git_in(&f.repo, &["checkout", "-q", "-b", "topic"]);
        std::fs::write(f.repo.join("a.txt"), "topic").unwrap();
        git_in(&f.repo, &["commit", "-q", "-am", "topic edit"]);
        git_in(&f.repo, &["checkout", "-q", "main"]);
        std::fs::write(f.repo.join("a.txt"), "main").unwrap();
        git_in(&f.repo, &["commit", "-q", "-am", "main edit"]);
        f
    }

    /// A stopped operation in the checkout no longer blocks a worktree: it is
    /// built from the default branch's commit (HEAD is detached mid-rebase and
    /// is not the base), clean, and the record says what it did not
    /// carry. The operation in the checkout is left exactly where it was.
    fn assert_created_despite(f: &Fixture, op: &str, session: &str) {
        let stopped = operation_in_progress(&f.repo).expect("operation detected");
        assert_eq!(stopped.operation, op);
        assert_eq!(stopped.unresolved, vec!["a.txt".to_string()]);
        let base = run(&f.repo, &["rev-parse", "refs/heads/main"]).unwrap();
        let record = ensure(&f.repo, &f.worktrees, session).expect("created from main");
        assert_eq!(record.base_sha, base);
        assert!(
            record
                .notes
                .iter()
                .any(|n| n.contains(&format!("has a {op} in progress"))),
            "{:?}",
            record.notes
        );
        let wt = PathBuf::from(&record.path);
        assert!(pending(&record).is_empty(), "the worktree starts clean");
        assert!(!std::fs::read_to_string(wt.join("a.txt"))
            .unwrap()
            .contains("<<<<<<<"));
        assert_eq!(operation_in_progress(&wt), None);
        // The checkout still has its operation.
        assert_eq!(
            operation_in_progress(&f.repo).map(|o| o.operation),
            Some(stopped.operation)
        );
    }

    /// #314: a worktree built from HEAD silently dropped a stopped merge.
    #[test]
    fn creates_a_worktree_despite_a_merge_in_progress() {
        let f = diverged();
        git_conflicting(&f.repo, &["merge", "topic"]);
        assert_created_despite(&f, "merge", "sess-merge");
    }

    #[test]
    fn creates_a_worktree_despite_a_rebase_in_progress() {
        let f = diverged();
        git_conflicting(&f.repo, &["rebase", "topic"]);
        assert_created_despite(&f, "rebase", "sess-rebase");
    }

    #[test]
    fn creates_a_worktree_despite_a_cherry_pick_in_progress() {
        let f = diverged();
        git_conflicting(&f.repo, &["cherry-pick", "topic"]);
        assert_created_despite(&f, "cherry-pick", "sess-pick");
    }

    #[test]
    fn creates_a_worktree_despite_a_revert_in_progress() {
        let f = fixture();
        std::fs::write(f.repo.join("a.txt"), "two").unwrap();
        git_in(&f.repo, &["commit", "-q", "-am", "second"]);
        std::fs::write(f.repo.join("a.txt"), "three").unwrap();
        git_in(&f.repo, &["commit", "-q", "-am", "third"]);
        git_conflicting(&f.repo, &["revert", "--no-edit", "HEAD~1"]);
        assert_created_despite(&f, "revert", "sess-revert");
    }

    /// What a concurrent git leaves when `worktree add -b` makes the branch and
    /// then fails on a lock: the session's branch, at the base commit, with no
    /// worktree. The retry used to be refused with "already exists" forever.
    #[test]
    fn a_retry_takes_over_the_empty_branch_a_failed_attempt_left() {
        let f = fixture();
        let options = EnsureOptions { title: Some("Fix the parser".to_string()), base: None };
        let branch = planned_branch("s-retry", options.title.as_deref());
        git_in(&f.repo, &["branch", &branch, "main"]);
        remember_leftover(&f.repo, &branch);
        let record = ensure_with(&f.repo, &f.worktrees, "s-retry", &options).expect("adopts the leftover");
        assert_eq!(record.branch, branch);
        assert!(PathBuf::from(&record.path).is_dir());
    }

    #[test]
    fn a_branch_nobody_recorded_is_refused_even_when_empty() {
        let f = fixture();
        let options = EnsureOptions { title: Some("Fix the parser".to_string()), base: None };
        let branch = planned_branch("s-user", options.title.as_deref());
        git_in(&f.repo, &["branch", &branch, "main"]);
        let error = ensure_with(&f.repo, &f.worktrees, "s-user", &options).unwrap_err();
        assert!(error.contains("already exists"), "{error}");
    }

    #[test]
    fn a_branch_with_work_on_it_is_still_refused() {
        let f = fixture();
        let options = EnsureOptions { title: Some("Fix the parser".to_string()), base: None };
        let branch = planned_branch("s-work", options.title.as_deref());
        git_in(&f.repo, &["checkout", "-q", "-b", &branch]);
        std::fs::write(f.repo.join("b.txt"), "mine").unwrap();
        git_in(&f.repo, &["add", "."]);
        git_in(&f.repo, &["commit", "-q", "-m", "work"]);
        git_in(&f.repo, &["checkout", "-q", "main"]);
        remember_leftover(&f.repo, &branch);
        let error = ensure_with(&f.repo, &f.worktrees, "s-work", &options).unwrap_err();
        assert!(error.contains("already exists"), "{error}");
    }

    #[test]
    fn a_branch_checked_out_elsewhere_is_still_refused() {
        let f = fixture();
        let options = EnsureOptions { title: Some("Fix the parser".to_string()), base: None };
        let branch = planned_branch("s-held", options.title.as_deref());
        let other = f.worktrees.join("elsewhere");
        git_in(&f.repo, &["worktree", "add", "-q", "-b", &branch, other.to_str().unwrap(), "main"]);
        remember_leftover(&f.repo, &branch);
        let error = ensure_with(&f.repo, &f.worktrees, "s-held", &options).unwrap_err();
        assert!(error.contains("already exists"), "{error}");
    }

    #[test]
    fn many_sessions_on_one_repository_get_their_own_worktrees_and_branches() {
        let f = fixture();
        let sessions = ["s-one", "s-two", "s-three", "s-four"];
        let records: Vec<WorktreeRecord> = std::thread::scope(|scope| {
            let handles: Vec<_> = sessions
                .iter()
                .map(|id| {
                    let (repo, roots) = (&f.repo, &f.worktrees);
                    scope.spawn(move || {
                        let options = EnsureOptions {
                            title: Some("Fix the parser".to_string()),
                            base: None,
                        };
                        // Git serialises its own ref/worktree writes with lock
                        // files; a concurrent loser retries like a user would.
                        let mut last = String::new();
                        for _ in 0..20 {
                            match ensure_with(repo, roots, id, &options) {
                                Ok(r) => return r,
                                Err(e) => last = e,
                            }
                            std::thread::sleep(std::time::Duration::from_millis(50));
                        }
                        panic!("{id}: {last}")
                    })
                })
                .collect();
            handles.into_iter().map(|h| h.join().unwrap()).collect()
        });
        let mut paths: Vec<&str> = records.iter().map(|r| r.path.as_str()).collect();
        let mut branches: Vec<&str> = records.iter().map(|r| r.branch.as_str()).collect();
        paths.sort();
        paths.dedup();
        branches.sort();
        branches.dedup();
        assert_eq!(paths.len(), sessions.len());
        assert_eq!(branches.len(), sessions.len());
        for r in &records {
            assert!(r.branch.starts_with("flint/fix-parser-"), "{}", r.branch);
            assert_eq!(r.base_branch.as_deref(), Some("main"));
        }
        // Each writes its own file without seeing the others'.
        for (i, r) in records.iter().enumerate() {
            std::fs::write(PathBuf::from(&r.path).join(format!("f{i}.txt")), "x").unwrap();
        }
        for (i, r) in records.iter().enumerate() {
            assert_eq!(pending(r), vec![format!("f{i}.txt")]);
        }
        assert_eq!(list(&f.repo, &f.worktrees).len(), sessions.len());
        // And the user's checkout saw none of it.
        assert!(uncommitted(&f.repo).is_empty());
    }

    #[test]
    fn a_titled_branch_is_readable_and_confined_to_its_namespace() {
        let b = titled_branch_name("Fix: the ../../main Parser!", "id-1");
        assert!(b.starts_with("flint/fix-main-parser-"), "{b}");
        assert!(!b.contains(".."));
        assert!(titled_branch_name("***", "id-1").starts_with("flint/session-"));
        assert_ne!(titled_branch_name("x", "a"), titled_branch_name("x", "b"));
    }

    #[test]
    fn a_titled_branch_drops_filler_and_keeps_whole_words() {
        let b = titled_branch_name(
            "can you edit bodycam.as so that the drone camera keeps its FOV",
            "id-1",
        );
        let id = &short_id("id-1")[..6];
        assert_eq!(b, format!("flint/edit-bodycam-as-drone-camera-{id}"));
        let only_filler = titled_branch_name("can you do that", "id-1");
        assert_eq!(only_filler, format!("flint/can-you-do-that-{id}"));
        let long = titled_branch_name("refactorthewholeenormousrenderingpipelinenow", "id-1");
        assert!(
            long.len() <= "flint/".len() + BRANCH_MAX_CHARS + 7,
            "{long}"
        );
    }

    #[test]
    fn a_session_keeps_its_worktree_when_its_title_changes() {
        let f = fixture();
        let first = ensure_with(
            &f.repo,
            &f.worktrees,
            "s1",
            &EnsureOptions {
                title: Some("First".into()),
                base: None,
            },
        )
        .unwrap();
        let again = ensure_with(
            &f.repo,
            &f.worktrees,
            "s1",
            &EnsureOptions {
                title: Some("Renamed".into()),
                base: None,
            },
        )
        .unwrap();
        assert_eq!(first.path, again.path);
        assert_eq!(first.branch, again.branch);
    }

    #[test]
    fn a_worktree_can_start_from_a_branch_the_user_picks() {
        let f = fixture();
        git_in(&f.repo, &["branch", "develop"]);
        git_in(&f.repo, &["checkout", "-q", "develop"]);
        std::fs::write(f.repo.join("d.txt"), "d").unwrap();
        git_in(&f.repo, &["add", "."]);
        git_in(&f.repo, &["commit", "-q", "-m", "dev"]);
        git_in(&f.repo, &["checkout", "-q", "main"]);
        let r = ensure_with(
            &f.repo,
            &f.worktrees,
            "s1",
            &EnsureOptions {
                title: None,
                base: Some("develop".into()),
            },
        )
        .unwrap();
        assert_eq!(r.base_branch.as_deref(), Some("develop"));
        assert!(PathBuf::from(&r.path).join("d.txt").exists());
        assert!(ensure_with(
            &f.repo,
            &f.worktrees,
            "s2",
            &EnsureOptions {
                title: None,
                base: Some("--upload-pack=x".into())
            },
        )
        .is_err());
    }

    #[test]
    fn a_new_worktree_starts_from_default_branch_even_when_checkout_is_on_old_topic() {
        let f = fixture();
        let main = run(&f.repo, &["rev-parse", "main"]).unwrap();
        git_in(&f.repo, &["checkout", "-q", "-b", "old-topic"]);
        std::fs::write(f.repo.join("old-topic.txt"), "old").unwrap();
        git_in(&f.repo, &["add", "."]);
        git_in(&f.repo, &["commit", "-q", "-m", "old topic"]);

        let record = ensure(&f.repo, &f.worktrees, "fresh-session").unwrap();
        assert_eq!(record.base_branch.as_deref(), Some("main"));
        assert_eq!(record.base_sha, main);
        assert!(!PathBuf::from(&record.path).join("old-topic.txt").exists());
        assert_eq!(current_branch(&f.repo).as_deref(), Some("old-topic"));
    }

    #[test]
    fn a_repository_with_only_a_develop_branch_still_gets_a_worktree() {
        let f = fixture();
        git_in(&f.repo, &["checkout", "-q", "-b", "develop"]);
        git_in(&f.repo, &["branch", "-q", "-D", "main"]);
        let develop = run(&f.repo, &["rev-parse", "develop"]).unwrap();
        let record = ensure(&f.repo, &f.worktrees, "s-develop").unwrap();
        assert_eq!(record.base_branch.as_deref(), Some("develop"));
        assert_eq!(record.base_sha, develop);
        assert!(record.notes.iter().any(|n| n.contains("No default branch")), "{:?}", record.notes);
    }

    #[test]
    fn a_worktree_is_created_beside_uncommitted_changes_and_says_so() {
        let f = fixture();
        std::fs::write(f.repo.join("a.txt"), "edited").unwrap();
        let r = ensure(&f.repo, &f.worktrees, "s1").unwrap();
        assert_eq!(r.uncommitted_at_creation, vec!["a.txt".to_string()]);
        assert_eq!(
            std::fs::read_to_string(PathBuf::from(&r.path).join("a.txt")).unwrap(),
            "one"
        );
    }

    #[test]
    fn a_worktree_made_by_an_older_build_is_still_found() {
        let f = fixture();
        let id = identity(&f.repo).unwrap();
        let old = legacy_worktree_path(&f.worktrees, &id, "s-old");
        std::fs::create_dir_all(old.parent().unwrap()).unwrap();
        git_in(
            &f.repo,
            &[
                "worktree",
                "add",
                "-q",
                "-b",
                &branch_name("s-old"),
                &old.to_string_lossy(),
            ],
        );
        let r = ensure(&f.repo, &f.worktrees, "s-old").expect("reused");
        assert_eq!(
            PathBuf::from(&r.path).canonicalize().unwrap(),
            old.canonicalize().unwrap()
        );
    }

    fn commit_in(dir: &Path, file: &str, body: &str) {
        std::fs::write(dir.join(file), body).unwrap();
        git_in(dir, &["add", "."]);
        git_in(dir, &["commit", "-q", "-m", file]);
    }

    #[test]
    fn merging_fast_forwards_the_checked_out_base() {
        let f = fixture();
        let r = ensure(&f.repo, &f.worktrees, "s1").unwrap();
        commit_in(Path::new(&r.path), "b.txt", "b");
        let out = merge(&r, None, None).unwrap();
        assert!(out.merged && out.fast_forward, "{out:?}");
        assert_eq!(out.target, "main");
        // The user's checkout moved with its branch.
        assert!(f.repo.join("b.txt").exists());
        assert!(uncommitted(&f.repo).is_empty());
        assert!(unmerged_commits(&r, None).is_empty());
        // Merging again changes nothing.
        assert!(merge(&r, None, None).unwrap().already_merged);
    }

    #[test]
    fn merging_writes_a_merge_commit_when_the_base_moved() {
        let f = fixture();
        let r = ensure(&f.repo, &f.worktrees, "s1").unwrap();
        commit_in(Path::new(&r.path), "b.txt", "b");
        commit_in(&f.repo, "c.txt", "c");
        let out = merge(&r, None, None).unwrap();
        assert!(out.merged && !out.fast_forward, "{out:?}");
        assert!(f.repo.join("b.txt").exists() && f.repo.join("c.txt").exists());
        let parents = run(&f.repo, &["rev-list", "--parents", "-n", "1", "HEAD"]).unwrap();
        assert_eq!(parents.split_whitespace().count(), 3, "{parents}");
    }

    #[test]
    fn commit_pending_commits_dirty_work_once_and_is_a_no_op_when_clean() {
        let f = fixture();
        let r = ensure(&f.repo, &f.worktrees, "s1").unwrap();
        assert!(!commit_pending(&r, "nothing").unwrap());
        std::fs::write(PathBuf::from(&r.path).join("n.txt"), "n").unwrap();
        assert!(commit_pending(&r, "Add n").unwrap());
        assert!(pending(&r).is_empty());
        assert_eq!(unmerged_commits(&r, None).len(), 1);
        assert!(!commit_pending(&r, "again").unwrap());
    }

    #[test]
    fn tool_cache_paths_are_recognised_and_work_is_not() {
        for p in [
            "Microsoft/Windows/PowerShell/ModuleAnalysisCache",
            "microsoft\\windows\\powershell\\ModuleAnalysisCache",
            ".cache/x",
            "web/node_modules/.cache/babel/a.json",
            "src/__pycache__/m.cpython-311.pyc",
            "m.pyc",
            "docs/.DS_Store",
            "Thumbs.db",
        ] {
            assert!(is_tool_cache_path(p), "{p}");
        }
        for p in ["src/cache.js", "node_modules/left-pad/index.js", "cache/data.json", "src/app.py", "Microsoft/readme.md"] {
            assert!(!is_tool_cache_path(p), "{p}");
        }
    }

    #[test]
    fn a_declared_path_keeps_its_cache_file() {
        let declared = vec![".cache".to_string()];
        assert!(!is_unwanted_cache(".cache/keep.txt", &declared));
        assert!(is_unwanted_cache("other/.cache/x", &declared));
        // The whole tree is not a declaration about a file.
        assert!(is_unwanted_cache(".cache/x", &[".".to_string(), String::new()]));
    }

    #[test]
    fn commit_pending_leaves_tool_cache_files_out_of_the_commit() {
        let f = fixture();
        let r = ensure(&f.repo, &f.worktrees, "s1").unwrap();
        let wt = PathBuf::from(&r.path);
        std::fs::write(wt.join("work.txt"), "w").unwrap();
        let cache = wt.join("Microsoft").join("Windows").join("PowerShell");
        std::fs::create_dir_all(&cache).unwrap();
        std::fs::write(cache.join("ModuleAnalysisCache"), [0u8, 1, 2]).unwrap();
        std::fs::write(wt.join(".DS_Store"), "x").unwrap();
        assert!(commit_pending(&r, "work").unwrap());
        let tree = run(&wt, &["ls-tree", "-r", "--name-only", "HEAD"]).unwrap();
        assert!(tree.contains("work.txt"), "{tree}");
        assert!(!tree.contains("ModuleAnalysisCache") && !tree.contains(".DS_Store"), "{tree}");
        // Still on disk, and a second pass with only cache left commits nothing.
        assert!(cache.join("ModuleAnalysisCache").exists());
        assert!(!commit_pending(&r, "again").unwrap());
        assert_eq!(unmerged_commits(&r, None).len(), 1);
    }

    #[test]
    fn commit_pending_keeps_a_cache_file_the_plan_declared() {
        let f = fixture();
        let r = ensure(&f.repo, &f.worktrees, "s1").unwrap();
        let wt = PathBuf::from(&r.path);
        std::fs::create_dir_all(wt.join(".cache")).unwrap();
        std::fs::write(wt.join(".cache").join("seed.json"), "{}").unwrap();
        assert!(commit_pending_declared(&r, "seed", &[".cache".to_string()]).unwrap());
        let tree = run(&wt, &["ls-tree", "-r", "--name-only", "HEAD"]).unwrap();
        assert!(tree.contains(".cache/seed.json"), "{tree}");
    }

    #[test]
    fn merging_commits_pending_work_only_when_asked() {
        let f = fixture();
        let r = ensure(&f.repo, &f.worktrees, "s1").unwrap();
        std::fs::write(PathBuf::from(&r.path).join("n.txt"), "n").unwrap();
        let err = merge(&r, None, None).expect_err("pending work named");
        assert!(err.contains("n.txt"), "{err}");
        let out = merge(&r, None, Some("Add n")).unwrap();
        assert!(out.merged && out.committed_pending);
        assert!(f.repo.join("n.txt").exists());
    }

    #[test]
    fn a_conflicting_merge_reports_its_files_and_changes_nothing() {
        let f = fixture();
        let r = ensure(&f.repo, &f.worktrees, "s1").unwrap();
        commit_in(Path::new(&r.path), "a.txt", "session");
        commit_in(&f.repo, "a.txt", "user");
        let before = run(&f.repo, &["rev-parse", "HEAD"]).unwrap();
        let out = merge(&r, None, None).unwrap();
        assert!(!out.merged);
        assert_eq!(out.conflicts, vec!["a.txt".to_string()]);
        assert_eq!(run(&f.repo, &["rev-parse", "HEAD"]).unwrap(), before);
        assert_eq!(operation_in_progress(&f.repo), None);
        assert_eq!(
            std::fs::read_to_string(f.repo.join("a.txt")).unwrap(),
            "user"
        );
    }

    #[test]
    fn merging_into_a_dirty_checkout_is_refused() {
        let f = fixture();
        let r = ensure(&f.repo, &f.worktrees, "s1").unwrap();
        commit_in(Path::new(&r.path), "b.txt", "b");
        std::fs::write(f.repo.join("a.txt"), "user work").unwrap();
        let err = merge(&r, None, None).expect_err("refused");
        assert!(err.contains("uncommitted"), "{err}");
        assert_eq!(
            std::fs::read_to_string(f.repo.join("a.txt")).unwrap(),
            "user work"
        );
        assert!(!f.repo.join("b.txt").exists());
    }

    #[test]
    fn merging_a_base_nobody_has_checked_out_moves_only_the_ref() {
        let f = fixture();
        git_in(&f.repo, &["branch", "release"]);
        let r = ensure_with(
            &f.repo,
            &f.worktrees,
            "s1",
            &EnsureOptions {
                title: None,
                base: Some("release".into()),
            },
        )
        .unwrap();
        commit_in(Path::new(&r.path), "b.txt", "b");
        std::fs::write(f.repo.join("a.txt"), "dirty main is irrelevant").unwrap();
        let out = merge(&r, None, None).unwrap();
        assert!(out.merged, "{out:?}");
        let tip = run(&f.repo, &["rev-parse", "refs/heads/release"]).unwrap();
        assert_eq!(Some(tip), out.new_tip);
    }

    #[test]
    fn discarding_refuses_commits_that_were_never_merged() {
        let f = fixture();
        let r = ensure(&f.repo, &f.worktrees, "s1").unwrap();
        commit_in(Path::new(&r.path), "b.txt", "b");
        let err = discard(&r, false).expect_err("unmerged work kept");
        assert!(err.contains("not in main"), "{err}");
        assert!(PathBuf::from(&r.path).exists());
        merge(&r, None, None).unwrap();
        discard(&r, false).expect("merged work can go");
    }

    #[test]
    fn a_branch_follows_the_session_title() {
        let f = fixture();
        let r = ensure_with(
            &f.repo,
            &f.worktrees,
            "s1",
            &EnsureOptions {
                title: Some("New session".into()),
                base: None,
            },
        )
        .unwrap();
        let renamed = rename_branch(&r, "s1", "Add dark mode").unwrap();
        assert!(
            renamed.branch.starts_with("flint/add-dark-mode-"),
            "{}",
            renamed.branch
        );
        assert_eq!(state(&renamed), WorktreeState::Ready);
        assert_eq!(
            ensure(&f.repo, &f.worktrees, "s1").unwrap().branch,
            renamed.branch
        );
    }

    #[test]
    fn a_finished_merge_no_longer_blocks_a_worktree() {
        let f = diverged();
        git_conflicting(&f.repo, &["merge", "topic"]);
        git_in(&f.repo, &["merge", "--abort"]);
        assert_eq!(operation_in_progress(&f.repo), None);
        ensure(&f.repo, &f.worktrees, "sess-after").expect("created once the merge is gone");
    }

    /// A worktree made before the merge started is still the session's own;
    /// resuming it is not refused.
    #[test]
    fn an_existing_worktree_is_reused_despite_a_later_merge() {
        let f = diverged();
        let first = ensure(&f.repo, &f.worktrees, "sess-early").unwrap();
        git_conflicting(&f.repo, &["merge", "topic"]);
        let again = ensure(&f.repo, &f.worktrees, "sess-early").expect("reused");
        assert_eq!(first.path, again.path);
    }

    #[test]
    fn notices_a_worktree_that_was_deleted_underneath_it() {
        let f = fixture();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        std::fs::remove_dir_all(&record.path).unwrap();

        assert_eq!(state(&record), WorktreeState::Missing);
    }

    #[test]
    fn notices_a_branch_someone_else_moved() {
        let f = fixture();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        git_in(
            &PathBuf::from(&record.path),
            &["checkout", "-q", "-b", "somebody-elses"],
        );

        // Not silently reset: the caller is told, and decides.
        assert_eq!(state(&record), WorktreeState::BranchMoved);
    }

    #[test]
    fn notices_a_directory_that_stopped_being_a_worktree() {
        let f = fixture();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        std::fs::remove_dir_all(PathBuf::from(&record.path).join(".git"))
            .or_else(|_| std::fs::remove_file(PathBuf::from(&record.path).join(".git")))
            .unwrap();

        assert_eq!(state(&record), WorktreeState::Corrupt);
    }

    #[test]
    fn notices_a_different_repository_at_the_same_path() {
        let f = fixture();
        let mut record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        // A re-clone at the same path is a different repository, and reusing a
        // worktree for it would put one project's work in another's branch.
        record.identity.first_commit = Some("0".repeat(40));

        assert_eq!(state(&record), WorktreeState::IdentityChanged);
    }

    #[test]
    fn discarding_removes_the_worktree_and_its_branch() {
        let f = fixture();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        std::fs::write(PathBuf::from(&record.path).join("a.txt"), "dirty").unwrap();

        discard(&record, true).expect("discard");

        assert!(!PathBuf::from(&record.path).exists());
        assert!(run(
            &f.repo,
            &[
                "rev-parse",
                "--verify",
                &format!("refs/heads/{}", branch_name("session-1"))
            ]
        )
        .is_err());
        // And the repository it came from is still intact.
        assert!(f.repo.join("a.txt").exists());
    }

    /// An agent whose checkout lacks the installed packages links the ones of
    /// the user. Git goes through a junction and empties the folder behind it.
    #[test]
    fn discarding_takes_a_link_away_and_not_what_it_points_to() {
        let f = fixture();
        let packages = f.repo.join("node_modules");
        std::fs::create_dir_all(packages.join("left-pad")).unwrap();
        std::fs::write(packages.join("left-pad").join("index.js"), "x").unwrap();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        let worktree = PathBuf::from(&record.path);
        std::fs::create_dir_all(worktree.join("web")).unwrap();
        link_folder(&packages, &worktree.join("node_modules"));
        link_folder(&packages, &worktree.join("web").join("node_modules"));

        discard(&record, true).expect("discard");

        assert!(!worktree.exists());
        assert!(packages.join("left-pad").join("index.js").exists(), "the user's own packages are gone");
        assert!(run(&f.repo, &["rev-parse", "--verify", &format!("refs/heads/{}", record.branch)]).is_err());
    }

    /// The project folder was renamed: its worktrees still point to where it was,
    /// and Git could not say what is in them.
    #[test]
    fn a_worktree_of_a_project_that_was_moved_keeps_its_work() {
        let f = fixture();
        let made = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        std::fs::write(Path::new(&made.path).join("a.txt"), "not committed").unwrap();
        let moved = f._dir.path().join("renamed");
        std::fs::rename(&f.repo, &moved).unwrap();

        let found = list(&moved, &f.worktrees);
        let [record] = &found[..] else { panic!("{found:?}") };
        ensure_owned(record, &f.worktrees).expect("listed");
        assert_eq!(pending(record), ["a.txt"]);
        let error = discard(record, false).expect_err("it holds work");
        assert!(error.contains("a.txt"), "{error}");
        assert!(Path::new(&record.path).join("a.txt").exists());

        discard(record, true).expect("said so");
        assert!(!Path::new(&record.path).exists());
        assert!(moved.join("a.txt").exists());
    }

    #[test]
    fn a_folder_that_is_no_worktree_of_the_project_is_not_removed() {
        let f = fixture();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        let path = Path::new(&record.path);
        std::fs::write(path.join("a.txt"), "not committed").unwrap();
        std::fs::write(path.join(".git"), "gitdir: /nowhere/.git/worktrees/x").unwrap();
        let error = discard(&record, true).expect_err("Git cannot read it");
        assert!(error.contains("git worktree repair"), "{error}");
        assert!(path.join("a.txt").exists());

        std::fs::remove_file(path.join(".git")).unwrap();
        assert!(discard(&record, true).is_err());
        assert!(path.join("a.txt").exists());
    }

    #[test]
    fn a_locked_worktree_and_the_checkout_itself_are_never_removed() {
        let f = fixture();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        git_in(&f.repo, &["worktree", "lock", &record.path]);
        assert!(discard(&record, true).is_err());
        assert!(Path::new(&record.path).join("a.txt").exists());

        let checkout = WorktreeRecord { path: f.repo.to_string_lossy().into_owned(), ..record };
        assert!(discard(&checkout, true).is_err());
        assert!(f.repo.join("a.txt").exists());
    }

    #[test]
    fn pruning_is_safe_to_repeat() {
        let f = fixture();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        std::fs::remove_dir_all(&record.path).unwrap();

        assert!(prune(&f.repo).is_ok());
        assert!(prune(&f.repo).is_ok());
    }

    #[test]
    fn a_worktree_path_stays_inside_its_root() {
        let f = fixture();
        let id = identity(&f.repo).unwrap();
        // Session ids reach this from persisted state; a crafted one must not
        // be able to climb out of the directory Flint owns.
        let path = worktree_path(&f.worktrees, &id, "../../etc/passwd");
        assert!(path.starts_with(&f.worktrees), "{}", path.display());
    }

    #[test]
    fn a_branch_name_cannot_be_forged_from_a_session_id() {
        // Same concern, on the ref namespace: everything Flint creates is under
        // `jan/cowork/`, whatever the id contains.
        assert!(branch_name("../../main").starts_with("jan/cowork/"));
        assert!(branch_name("").starts_with("jan/cowork/"));
        assert!(!branch_name("a/b").contains("a/b"));
    }

    #[test]
    fn lists_only_the_worktrees_jan_made_here() {
        let f = fixture();
        let mine = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        // One the user made themselves, in a place of their own.
        let theirs = f._dir.path().join("their-worktree");
        git_in(
            &f.repo,
            &[
                "worktree",
                "add",
                "-b",
                "their-branch",
                &theirs.to_string_lossy(),
            ],
        );

        let found = list(&f.repo, &f.worktrees);

        assert_eq!(found.len(), 1, "{found:?}");
        // The same folder under whichever spelling git and the temp dir use: a
        // macOS /var -> /private/var link, or a Windows 8.3 short name.
        let same_folder = |a: &str, b: &str| {
            std::fs::canonicalize(a).unwrap() == std::fs::canonicalize(b).unwrap()
        };
        assert!(same_folder(&found[0].path, &mine.path), "{} vs {}", found[0].path, mine.path);
        assert_eq!(found[0].branch, mine.branch);
        assert_eq!(found[0].base_sha, mine.base_sha);
        // A worktree Flint did not make is not Flint's to list, offer to delete, or
        // reason about.
        assert!(!found.iter().any(|one| one.branch == "their-branch"));
    }

    #[test]
    fn a_listed_worktree_carries_no_authority() {
        // Recovery finds work; it does not restore access to it. The record is
        // a place and a branch — there is nowhere in it for a grant to be, so
        // a recovered worktree cannot be written until someone authorizes it
        // again.
        let f = fixture();
        ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        let found = list(&f.repo, &f.worktrees);
        let json = serde_json::to_string(&found[0]).expect("serialize");
        assert!(!json.contains("grant"), "{json}");
    }

    #[test]
    fn refuses_to_discard_work_nobody_has_seen() {
        let f = fixture();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        std::fs::write(PathBuf::from(&record.path).join("new.txt"), "work").unwrap();

        let err = discard(&record, false).expect_err("must refuse");
        assert!(err.contains("new.txt"), "{err}");
        assert!(
            PathBuf::from(&record.path).exists(),
            "the worktree must still be there"
        );
        assert_eq!(pending(&record), vec!["new.txt".to_string()]);

        // Forced is the same operation, chosen: the caller had to have been
        // told what it holds to get here.
        discard(&record, true).expect("forced discard");
        assert!(!PathBuf::from(&record.path).exists());
    }

    /// Jozkah/jan#57: a record whose path is a decoy under the worktrees root
    /// cannot carry another repository's branch into `git branch -D`; a real
    /// Flint worktree is still discarded.
    #[test]
    fn discard_owned_refuses_a_record_git_does_not_list() {
        let f = fixture();
        git_in(&f.repo, &["branch", "precious"]);
        let decoy = WorktreeRecord {
            path: f.worktrees.join("decoy").to_string_lossy().into_owned(),
            branch: "precious".to_string(),
            base_sha: String::new(),
            source_root: f.repo.to_string_lossy().into_owned(),
            identity: identity(&f.repo).expect("identity"),
            uncommitted_at_creation: Vec::new(),
            base_branch: None,
            notes: Vec::new(),
        };
        assert!(discard_owned(&decoy, &f.worktrees, false).is_err());
        let still = std::process::Command::new("git")
            .args([
                "-C",
                &decoy.source_root,
                "rev-parse",
                "--verify",
                "refs/heads/precious",
            ])
            .output()
            .expect("git");
        assert!(still.status.success(), "the unrelated branch was deleted");

        // A real worktree's own record, but pointed at another branch.
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        let mut swapped = record.clone();
        swapped.branch = "precious".to_string();
        assert!(discard_owned(&swapped, &f.worktrees, true).is_err());

        discard_owned(&record, &f.worktrees, false).expect("a real worktree is discarded");
        assert!(!PathBuf::from(&record.path).exists());
    }

    #[test]
    fn a_clean_worktree_needs_no_forcing() {
        let f = fixture();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        assert!(pending(&record).is_empty());
        discard(&record, false).expect("nothing to lose");
    }

    #[cfg(unix)]
    #[test]
    fn refuses_a_worktrees_root_that_leads_somewhere_else() {
        // The check has to be on the disk, not the string: a symlink where Flint
        // keeps its worktrees would otherwise make "under the data folder"
        // true of the name and false of the place.
        let f = fixture();
        let elsewhere = f._dir.path().join("elsewhere");
        std::fs::create_dir_all(&elsewhere).unwrap();
        let linked = f._dir.path().join("linked");
        std::os::unix::fs::symlink(&elsewhere, &linked).unwrap();

        // The root itself resolving elsewhere is fine — it is still one place
        // Flint owns. What must not happen is a *child* escaping it.
        let inside = linked.join("sub");
        assert!(contained(&inside, &linked));
        assert!(!contained(&elsewhere.join(".."), &linked));
        assert!(
            !contained(&linked, &linked),
            "the root is not inside itself"
        );
    }

    #[test]
    fn refuses_a_worktree_inside_the_checkout_it_protects() {
        let f = fixture();
        let inside = f.repo.join(".jan-worktrees");
        let err = ensure(&f.repo, &inside, "session-1").expect_err("must refuse");
        assert!(err.contains("inside the repository"), "{err}");
    }

    #[test]
    fn ids_sharing_a_long_prefix_get_different_destinations() {
        // A team's isolated children are named after the session and the run
        // that dispatched them, so they differ only in the last few
        // characters. Two of them sharing a branch or a directory would put
        // two agents in one checkout while each is told it has its own.
        let f = fixture();
        let id = identity(&f.repo).unwrap();
        let a = "3f2a9c1e-1234-4c9a-9b7e-000000000000--child-parser";
        let b = "3f2a9c1e-1234-4c9a-9b7e-000000000000--child-docs";

        assert_ne!(branch_name(a), branch_name(b));
        assert_ne!(
            worktree_path(&f.worktrees, &id, a),
            worktree_path(&f.worktrees, &id, b)
        );
        // And still stable: the same id names the same place next time.
        assert_eq!(branch_name(a), branch_name(a));
        assert_eq!(
            worktree_path(&f.worktrees, &id, a),
            worktree_path(&f.worktrees, &id, a)
        );
    }

    #[test]
    fn validate_repo_rel_accepts_ordinary_entries() {
        assert!(validate_repo_rel("node_modules").is_ok());
        assert!(validate_repo_rel("src").is_ok());
        assert!(validate_repo_rel("packages/app/dist").is_ok());
    }

    #[test]
    fn validate_repo_rel_refuses_absolute_drive_and_unc() {
        assert!(validate_repo_rel("/etc/passwd").is_err());
        assert!(validate_repo_rel("C:\\Windows").is_err());
        assert!(validate_repo_rel("C:/Windows").is_err());
        assert!(validate_repo_rel("\\\\server\\share").is_err());
    }

    #[test]
    fn validate_repo_rel_refuses_traversal_and_dot_git() {
        assert!(validate_repo_rel("..").is_err());
        assert!(validate_repo_rel("../secret").is_err());
        assert!(validate_repo_rel("a/../../b").is_err());
        assert!(validate_repo_rel(".git").is_err());
        assert!(validate_repo_rel(".git/config").is_err());
        // Case-insensitive: a Windows filesystem would still reach .git.
        assert!(validate_repo_rel(".GIT/hooks").is_err());
    }

    #[test]
    fn sparse_path_starting_with_dash_is_rejected() {
        assert!(validate_repo_rel("-rf").is_err());
        assert!(validate_repo_rel("--help").is_err());
        assert!(validate_repo_rel("src/-ok").is_ok());
    }

    #[test]
    fn optimize_refuses_an_entry_that_climbs_or_touches_git() {
        let f = fixture();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        let wt = PathBuf::from(&record.path);
        let src = PathBuf::from(&record.source_root);
        // A rejected entry fails the call rather than being skipped.
        assert!(apply_optimizations(&wt, &src, &["../escape".to_string()], &[]).is_err());
        assert!(apply_optimizations(&wt, &src, &[], &[".git".to_string()]).is_err());
    }

    #[test]
    fn optimize_will_not_clobber_an_existing_path() {
        let f = fixture();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        let wt = PathBuf::from(&record.path);
        let src = PathBuf::from(&record.source_root);
        // a.txt is a committed file already present in the worktree.
        let err = apply_optimizations(&wt, &src, &["a.txt".to_string()], &[])
            .expect_err("must refuse to overwrite");
        assert!(err.contains("already exists"), "{err}");
        // And it was left exactly as it was.
        assert_eq!(std::fs::read_to_string(wt.join("a.txt")).unwrap(), "one");
    }

    #[test]
    fn optimize_shares_a_directory_by_linking_it() {
        let f = fixture();
        // A heavy directory that lives only in the source, untracked, as
        // node_modules would be.
        std::fs::create_dir_all(f.repo.join("node_modules")).unwrap();
        std::fs::write(f.repo.join("node_modules/lib.txt"), "shared").unwrap();
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        let wt = PathBuf::from(&record.path);
        let src = PathBuf::from(&record.source_root);
        apply_optimizations(&wt, &src, &["node_modules".to_string()], &[]).expect("link");
        // The worktree reaches the source's directory through the link, with no
        // second copy of it.
        assert_eq!(
            std::fs::read_to_string(wt.join("node_modules/lib.txt")).unwrap(),
            "shared"
        );
    }

    #[test]
    fn optimize_narrows_the_tree_with_sparse_checkout_first() {
        let f = fixture();
        // Two tracked directories; the cone keeps one and drops the other.
        std::fs::create_dir_all(f.repo.join("keep")).unwrap();
        std::fs::create_dir_all(f.repo.join("drop")).unwrap();
        std::fs::write(f.repo.join("keep/k.txt"), "k").unwrap();
        std::fs::write(f.repo.join("drop/d.txt"), "d").unwrap();
        git_in(&f.repo, &["add", "."]);
        git_in(&f.repo, &["commit", "-q", "-m", "dirs"]);
        let record = ensure(&f.repo, &f.worktrees, "session-1").expect("create");
        let wt = PathBuf::from(&record.path);
        let src = PathBuf::from(&record.source_root);
        // Sparse first, then a link into the narrowed tree, in one call.
        std::fs::create_dir_all(f.repo.join("cache")).unwrap();
        std::fs::write(f.repo.join("cache/c.txt"), "c").unwrap();
        apply_optimizations(&wt, &src, &["cache".to_string()], &["keep".to_string()])
            .expect("optimize");
        assert!(
            wt.join("keep/k.txt").exists(),
            "kept path should be present"
        );
        assert!(
            !wt.join("drop/d.txt").exists(),
            "dropped path should be outside the cone"
        );
        // The link was placed after the narrowing, and reaches the source.
        assert_eq!(
            std::fs::read_to_string(wt.join("cache/c.txt")).unwrap(),
            "c"
        );
    }
}
