//! `git_read`: the local reads of the `git` tool, and nothing else.
//!
//! The read-only subagent roles hold this instead of `git`. They cannot be
//! asked for approval in any useful way (the CLI approves everything), so the
//! limit is here, in the handler both the desktop and the CLI run: a call is
//! first classified as `git` classifies it, must come out as a local read, and
//! must then match a shorter list of its own. That second list is there
//! because `git`'s classification decides when to ask the user, and errs on
//! the side of not asking: `git branch --color x` lists nothing and creates a
//! branch.
//!
//! Nothing here widens what `git` accepts. The folders, the check of the
//! repository's own configuration and the hardened environment are the same
//! code.
//!
//! What it shows is what the parent's `git` would: the whole repository, its
//! history and what is uncommitted, also when the project is one folder of it.
//! Only a path that is named has to be in the run's folders.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::git_tool::{self, GitClass, GitPlan, Program, Roots};

/// Subcommands that change nothing once [`DENIED_OPTIONS`] are out.
const READS: &[&str] = &[
    "status", "log", "diff", "show", "blame", "rev-parse", "ls-files", "ls-tree", "describe",
    "cat-file", "grep", "rev-list", "merge-base", "name-rev", "show-ref", "for-each-ref", "version",
];

/// Options of those subcommands that run another program (gpg, a converter or
/// `core.alternateRefsCommand`, a browser for `--help`), write temporary
/// objects or the index, look into a submodule (whose own configuration nobody
/// checked), or read files Git does not track. Refused by any prefix, as Git
/// accepts them.
const DENIED_OPTIONS: &[&str] = &[
    "--show-signature", "--textconv", "--filters", "--remerge-diff", "--diff-merges", "--help",
    "--dirty", "--broken", "--submodule", "--ignore-submodules", "--recurse-submodules",
    "--untracked", "--no-exclude-standard", "--exclude-per-directory", "--alternate-refs",
];

/// Settings a repository (or the user) can have that make one of those
/// subcommands run a program, open a file or write the index by itself.
const SETTINGS: &[&str] = &[
    "log.showSignature=false",
    "gpg.program=false",
    "gpg.openpgp.program=false",
    "gpg.x509.program=false",
    "gpg.ssh.program=false",
    "diff.autoRefreshIndex=false",
    "diff.submodule=short",
    "status.submoduleSummary=false",
    "submodule.recurse=false",
    "grep.fallbackToNoIndex=false",
];

/// `branch` and `tag` options that only list. Matched whole: a prefix such as
/// `--del` is not one of them, so it is refused.
const LIST_FLAGS: &[&str] = &[
    "--list", "-l", "--all", "--remotes", "--verbose", "--show-current", "--ignore-case", "-i",
    "--omit-empty", "--no-color", "--no-column", "--no-abbrev",
];
/// Listing options whose value is the next argument, whatever it looks like,
/// or follows `=`.
const LIST_VALUES: &[&str] = &[
    "--contains", "--no-contains", "--merged", "--no-merged", "--points-at", "--sort", "--format",
];
/// Listing options whose value can only follow `=`; the next argument is a
/// name.
const LIST_OPTIONAL: &[&str] = &["--color", "--column", "--abbrev"];

const ONLY_READS: &str = "you can only look at local Git state here (status, diff, log, show, blame, ...). \
Do not look for another way to do it: say in your answer what should be changed or fetched";

/// Classify a call, refusing everything but a local read.
fn plan(args: &Value) -> Result<GitPlan, String> {
    let mut plan = git_tool::plan_from_args(args)?;
    let read = plan.program == Program::Git
        && plan.class == GitClass::Read
        && !plan.reaches_remote
        && plan.destructive.is_none();
    if !read {
        return Err(format!("`{}` was not run: {ONLY_READS}", plan.display()));
    }
    check_reads_only(&mut plan)
        .map_err(|why| format!("`{}` was not run: {why}; {ONLY_READS}", plan.display()))?;
    Ok(plan)
}

/// The part `git`'s classification leaves open.
fn check_reads_only(plan: &mut GitPlan) -> Result<(), String> {
    let (sub, rest) = plan.args.split_first().ok_or("no subcommand was given")?;
    for a in rest {
        let name = a.split('=').next().unwrap_or("").to_ascii_lowercase();
        // Two options that are spelled like the start of a denied one.
        let own = matches!(name.as_str(), "--text" | "--filter") && sub != "cat-file";
        // `status --untracked-files` lists names; only `grep` reads them.
        let lists = sub == "status" && name.starts_with("--untracked");
        if name.len() >= 3 && !own && !lists && DENIED_OPTIONS.iter().any(|o| o.starts_with(&name)) {
            return Err(format!("the option `{a}` is not available here"));
        }
        if let Some(letters) = a.strip_prefix('-').filter(|l| !l.starts_with('-')) {
            // `-O<file>` and `-X<file>` read a file, also behind other letters;
            // after S, G or L comes a value. `status -v` shows a diff with no
            // switch to keep diff programs out of it.
            let letters = letters.split(['S', 'G', 'L']).next().unwrap_or("");
            if (letters.contains('O') && sub != "ls-files")
                || (letters.contains('X') && sub == "ls-files")
                || (letters.contains('v') && sub == "status")
            {
                return Err(format!("the option `{a}` is not available here"));
            }
        }
        if sub == "status" && name.len() >= 4 && "--verbose".starts_with(&name) {
            return Err("use `diff` to see the changes themselves".into());
        }
        // Printing a signature's status runs gpg.
        let signature = a.split('%').skip(1).any(|p| p.trim_start_matches(['+', '-', ' ']).starts_with('G'));
        if signature
            || (matches!(sub.as_str(), "branch" | "tag" | "for-each-ref") && a.contains("signature"))
        {
            return Err(format!("`{a}` runs gpg"));
        }
    }
    let first = rest.first().map(String::as_str);
    match sub.as_str() {
        sub if READS.contains(&sub) => Ok(()),
        "branch" | "tag" => check_listing(sub, rest),
        "stash" if matches!(first, Some("list" | "show")) => Ok(()),
        "worktree" if first == Some("list") => Ok(()),
        // `-v` is followed by a subcommand just as well as by nothing.
        "remote" if rest.is_empty() || first == Some("get-url") => Ok(()),
        "remote" if rest.len() == 1 && matches!(first, Some("-v" | "--verbose")) => Ok(()),
        "reflog" => match first {
            Some("show") => Ok(()),
            Some("expire" | "delete" | "drop" | "write" | "exists" | "list") => {
                Err("only `git reflog show` is available".into())
            }
            // Named, so that no later Git can read the next word as a new
            // subcommand.
            _ => {
                plan.args.insert(1, "show".into());
                Ok(())
            }
        },
        _ => Err("this form is not one of the reads available here".into()),
    }
}

/// `git branch` and `git tag` create what they are given a name for, unless
/// told to list. Every option must be a known listing one, and a name is only
/// accepted together with an explicit `--list`.
fn check_listing(sub: &str, rest: &[String]) -> Result<(), String> {
    let mut lists = false;
    let mut names = false;
    let mut args = rest.iter();
    while let Some(a) = args.next() {
        if !a.starts_with('-') {
            names = true;
            continue;
        }
        if LIST_VALUES.contains(&a.as_str()) {
            args.next();
            continue;
        }
        // `-l` with a name created a branch before Git 2.20.
        lists |= a == "--list" || (a == "-l" && sub == "tag");
        let known = match a.split_once('=') {
            Some((name, _)) => LIST_VALUES.contains(&name) || LIST_OPTIONAL.contains(&name),
            None => {
                LIST_FLAGS.contains(&a.as_str())
                    || LIST_OPTIONAL.contains(&a.as_str())
                    || is_listing_cluster(sub, &a[1..])
            }
        };
        if !known {
            return Err(format!("`{a}` is not an option that only lists"));
        }
    }
    if names && !lists {
        return Err(format!("a name after `git {sub}` creates it; add `--list` to list the ones that match"));
    }
    Ok(())
}

/// Bundled short options: `-avv` for a branch, `-n5` for a tag.
fn is_listing_cluster(sub: &str, letters: &str) -> bool {
    match sub {
        "branch" => !letters.is_empty() && letters.chars().all(|c| "arvi".contains(c)),
        _ => letters
            .strip_prefix('n')
            .is_some_and(|lines| lines.chars().all(|c| c.is_ascii_digit())),
    }
}

/// Path arguments stay inside the folders this run may read and off the files
/// the `read` tool refuses for holding credentials. Git itself only checks
/// that a path is in the repository, which can be larger than the project.
fn check_paths(plan: &GitPlan, cwd: &Path, readable: &[PathBuf]) -> Result<(), String> {
    let (sub, rest) = plan.args.split_first().ok_or("no subcommand was given")?;
    // The first plain argument of `grep` is its pattern, unless `-e` gave one.
    let short_e = |a: &String| a.starts_with('-') && !a.starts_with("--") && a.contains('e');
    let mut pattern = sub == "grep" && !rest.iter().any(short_e);
    let mut only_paths = false;
    let mut args = rest.iter();
    while let Some(a) = args.next() {
        if a == "--" && !only_paths {
            only_paths = true;
            continue;
        }
        let option = a.starts_with('-') && !only_paths;
        if !option && std::mem::take(&mut pattern) {
            continue;
        }
        let file = a.rsplit(['/', '\\', ':']).next().unwrap_or("");
        if crate::project_browse::is_sensitive_name(file) {
            return Err(format!("`{file}` holds credentials, so it is not read"));
        }
        if option {
            // The searched text of these is not a path.
            let text = match sub.as_str() {
                "log" | "show" => matches!(a.as_str(), "-S" | "-G" | "--grep" | "--author" | "--committer"),
                "diff" => matches!(a.as_str(), "-S" | "-G"),
                _ => false,
            };
            if text {
                args.next();
            }
            continue;
        }
        // Elsewhere a plain argument may be a revision (`:/fix`, `:0:a.txt`).
        let path_only = only_paths || matches!(sub.as_str(), "ls-files" | "grep");
        if path_only && (a.contains('*') || a.starts_with(':')) {
            return Err(format!(
                "`{a}` would be taken as the name of one file: patterns do not work here. Name the file or its folder"
            ));
        }
        // `C:x` is relative to a folder of its own on that drive.
        let drive = a.as_bytes().get(1) == Some(&b':') && a.as_bytes()[0].is_ascii_alphabetic();
        let path = super::sandbox::lexical_normalize(&cwd.join(a));
        let real = git_tool::canon(&path).unwrap_or(path);
        if (drive && !Path::new(a).is_absolute()) || !git_tool::inside(&real, readable) {
            return Err(format!("`{a}` is outside the folders this run may read"));
        }
    }
    Ok(())
}

/// `core.worktree` can put the files Git reads somewhere else entirely.
pub(super) async fn check_work_tree(cwd: &Path, readable: &[PathBuf]) -> Result<(), String> {
    let Some(git) = super::git_native::discover_git() else {
        return Ok(());
    };
    // No answer: not a repository, or a bare one, which has no files to read.
    let Some(out) = git_tool::quiet_output(&git, &["rev-parse", "--show-toplevel"], cwd).await else {
        return Ok(());
    };
    let top = git_tool::canon(Path::new(out.lines().next().unwrap_or("").trim()))
        .ok_or("the repository's work tree could not be found")?;
    if cwd.starts_with(&top) || git_tool::inside(&top, readable) {
        return Ok(());
    }
    Err("the work tree of this repository is a folder this run may not read".into())
}

/// The arguments Git is started with. Switches go straight after the
/// subcommand: later, an option of the call that takes a value could swallow
/// one.
fn argv(plan: &GitPlan) -> Vec<String> {
    let no_programs = &["--no-ext-diff", "--no-textconv"][..];
    let (at, switches) = match plan.args[0].as_str() {
        // Only whether a submodule is at another commit, not what is in it.
        "status" => (1, &["--ignore-submodules=dirty"][..]),
        "diff" => (1, &["--ignore-submodules=dirty", "--no-ext-diff", "--no-textconv"][..]),
        "log" | "show" => (1, no_programs),
        "stash" | "reflog" => (2, no_programs),
        // Also drops a `blame.ignoreRevsFile`, whose lines Git quotes in an error.
        "blame" => (1, &["--no-textconv", "--no-ignore-revs-file"][..]),
        _ => (0, &[][..]),
    };
    let (sub, rest) = plan.args.split_at(at);
    SETTINGS
        .iter()
        .flat_map(|s| ["-c", s])
        .chain(sub.iter().map(String::as_str))
        .chain(switches.iter().copied())
        .chain(rest.iter().map(String::as_str))
        .map(String::from)
        .collect()
}

/// The `git_read` tool handler.
pub async fn run(args: &Value, ctx: &crate::tools::ToolContext<'_>) -> String {
    match read(args, ctx).await {
        Ok(out) => out,
        Err(e) => format!("ERROR: git_read: {e}"),
    }
}

async fn read(args: &Value, ctx: &crate::tools::ToolContext<'_>) -> Result<String, String> {
    let plan = plan(args)?;
    let roots = Roots::from_ctx(ctx);
    let cwd = git_tool::resolve_cwd(args.get("cwd").and_then(Value::as_str), &plan, &roots)?;
    let readable: Vec<PathBuf> = roots.write().into_iter().chain(roots.read).collect();
    check_paths(&plan, &cwd, &readable)?;
    git_tool::check_repo_config(&cwd).await?;
    git_tool::check_jan_pathspecs(&plan, &cwd)?;
    git_tool::check_diff_in_work_tree(&plan, &cwd).await?;
    check_work_tree(&cwd, &readable).await?;
    Ok(git_tool::execute_offline(&plan, argv(&plan), &cwd).await)
}

#[cfg(test)]
#[path = "git_read_tests.rs"]
mod tests;
