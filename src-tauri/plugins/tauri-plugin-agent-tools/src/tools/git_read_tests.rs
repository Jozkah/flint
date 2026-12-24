//! `git_read`, driven by name through the real tool dispatch: what it runs,
//! and that nothing else it is asked for reaches Git at all.

use super::*;
use crate::tools::{git_native::discover_git, handlers, lookup, ToolContext};
use serde_json::{json, Value};
use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

/// How every refusal starts. Git's own failures start with `` ERROR: ` ``, so
/// a call this tool let through and Git then rejected does not count.
const REFUSED: &str = "ERROR: git_read: ";

async fn call_in(args: Value, root: &Path, read_roots: &[PathBuf]) -> String {
    let Some(tool) = lookup("git_read") else {
        return "there is no git_read tool".into();
    };
    let store = crate::workspace::project_store(root);
    let ctx = ToolContext::new(root, &store, &[]).with_read_roots(read_roots);
    handlers::execute_builtin(tool, &args, &ctx).await.0
}

async fn call(args: &[&str], root: &Path) -> String {
    call_in(json!({ "args": args }), root, &[]).await
}

fn git(dir: &Path, args: &[&str]) -> String {
    let mut c = std::process::Command::new(discover_git().expect("git"));
    c.arg("-C")
        .arg(dir)
        .args(["-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "core.autocrlf=false"])
        .args(args);
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        c.creation_flags(0x0800_0000);
    }
    let out = c.output().unwrap();
    assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
    String::from_utf8_lossy(&out.stdout).into_owned()
}

fn temp(name: &str) -> PathBuf {
    let d = std::env::temp_dir().join(format!("flint-git-read-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&d);
    std::fs::create_dir_all(&d).unwrap();
    dunce_free(d.canonicalize().unwrap())
}

/// Windows' `\\?\` prefix confuses `git -C`.
fn dunce_free(p: PathBuf) -> PathBuf {
    crate::tools::sandbox::plain_display(&p).into()
}

/// A repository with something for every read to show: two commits, a second
/// branch, a tag, a remote, a stash, and an uncommitted edit both staged and
/// not.
fn repo(name: &str) -> PathBuf {
    let d = temp(name);
    git(&d, &["init", "-q", "-b", "main"]);
    git(&d, &["config", "core.autocrlf", "false"]);
    git(&d, &["config", "user.name", "Real Owner"]);
    std::fs::write(d.join("a.txt"), "one\n").unwrap();
    std::fs::write(d.join("b.txt"), "bee\n").unwrap();
    std::fs::write(d.join("c.txt"), "same\n").unwrap();
    git(&d, &["add", "."]);
    git(&d, &["commit", "-q", "-m", "first commit"]);
    std::fs::write(d.join("a.txt"), "one\ntwo\n").unwrap();
    git(&d, &["commit", "-q", "-a", "-m", "second commit"]);
    git(&d, &["branch", "side", "HEAD~1"]);
    git(&d, &["tag", "v1"]);
    git(&d, &["remote", "add", "origin", "https://example.invalid/o/r.git"]);
    git(&d, &["update-ref", "refs/remotes/origin/side", "HEAD~1"]);
    std::fs::write(d.join("b.txt"), "stashed\n").unwrap();
    git(&d, &["stash", "push", "-q"]);
    std::fs::write(d.join("b.txt"), "staged edit\n").unwrap();
    git(&d, &["add", "b.txt"]);
    std::fs::write(d.join("a.txt"), "one\ntwo\nunstaged edit\n").unwrap();
    d
}

/// Every file under `dir`, `.git` included, with its contents.
fn snapshot(dir: &Path) -> BTreeMap<String, Vec<u8>> {
    fn walk(base: &Path, at: &Path, out: &mut BTreeMap<String, Vec<u8>>) {
        for e in std::fs::read_dir(at).unwrap().flatten() {
            let p = e.path();
            let name = p.strip_prefix(base).unwrap().to_string_lossy().replace('\\', "/");
            if p.is_dir() {
                out.insert(format!("{name}/"), Vec::new());
                walk(base, &p, out);
            } else {
                out.insert(name, std::fs::read(&p).unwrap());
            }
        }
    }
    let mut out = BTreeMap::new();
    walk(dir, dir, &mut out);
    out
}

fn assert_unchanged(before: &BTreeMap<String, Vec<u8>>, dir: &Path, after_what: &str) {
    let after = snapshot(dir);
    let keys: std::collections::BTreeSet<_> = before.keys().chain(after.keys()).collect();
    let changed: Vec<_> = keys.into_iter().filter(|k| before.get(*k) != after.get(*k)).collect();
    assert!(changed.is_empty(), "{after_what} changed {changed:?}");
}

/// The reads a role reviewing a change needs all run, and leave every file in
/// the repository as it was.
#[tokio::test]
async fn it_reads_the_state_of_a_repository_and_changes_nothing() {
    if discover_git().is_none() {
        return;
    }
    let d = repo("reads");
    let before = snapshot(&d);
    let reads: &[(&[&str], &str)] = &[
        (&["status"], "b.txt"),
        (&["status", "--short", "--branch"], "## main"),
        (&["diff"], "+unstaged edit"),
        (&["diff", "--cached"], "+staged edit"),
        (&["diff", "HEAD", "--stat"], "2 files changed"),
        (&["diff", "HEAD~1", "HEAD", "--", "a.txt"], "+two"),
        (&["log", "--oneline", "-5"], "second commit"),
        (&["log", "-p", "--format=%h %an %s"], "first commit"),
        (&["show", "HEAD"], "+two"),
        (&["show", "HEAD~1:a.txt"], "one"),
        (&["blame", "a.txt"], "unstaged edit"),
        (&["rev-parse", "--abbrev-ref", "HEAD"], "main"),
        (&["ls-files"], "a.txt"),
        (&["ls-tree", "-r", "HEAD"], "b.txt"),
        (&["merge-base", "main", "side"], ""),
        (&["for-each-ref", "--format=%(refname)"], "refs/heads/side"),
        (&["cat-file", "-p", "HEAD"], "second commit"),
        (&["grep", "-n", "two"], "a.txt:2:two"),
        (&["branch"], "* main"),
        (&["branch", "-avv", "--sort", "-committerdate"], "origin/side"),
        (&["branch", "--list", "s*"], "side"),
        (&["branch", "--contains", "HEAD~1", "--format", "%(refname:short)"], "side"),
        (&["branch", "--show-current"], "main"),
        (&["tag"], "v1"),
        (&["tag", "-l", "v*", "-n1"], "v1"),
        (&["tag", "--contains", "HEAD"], "v1"),
        (&["remote", "-v"], "example.invalid"),
        (&["remote", "get-url", "origin"], "example.invalid"),
        (&["stash", "list"], "WIP on main"),
        (&["stash", "show", "-p"], "+stashed"),
        (&["worktree", "list"], "main"),
        (&["reflog"], "second commit"),
        (&["reflog", "main", "-1"], "second commit"),
        (&["reflog", "show", "main"], "second commit"),
        (&["--no-pager", "log", "-1"], "second commit"),
        (&["git", "status"], "b.txt"),
        (&["status", "-uno"], "b.txt"),
        (&["diff", "--text"], "+unstaged edit"),
        (&["diff", "HEAD~1..HEAD"], "+two"),
        (&["show", "HEAD:./a.txt"], "two"),
        (&["log", "-1", "-S", "/two", "--", "a.txt"], ""),
        (&["log", "--oneline", "--", "a.txt"], "first commit"),
        (&["grep", "-n", "-e", "two", "--", "a.txt"], "a.txt:2:two"),
        (&["grep", "-E", "../two|two"], "two"),
        (&["grep", "tw*o"], "two"),
        (&["log", "-1", "--grep", "sec*"], "second commit"),
        (&["rev-list", "--objects", "--filter=blob:none", "HEAD"], ""),
        (&["describe", "--tags"], "v1"),
    ];
    for (args, want) in reads {
        // The same contents with a new time, which Git may note in its index.
        std::fs::write(d.join("c.txt"), "same\n").unwrap();
        let out = call(args, &d).await;
        assert!(!out.starts_with("ERROR") && out.contains(want), "{args:?} should show {want:?}: {out}");
        assert_unchanged(&before, &d, &format!("{args:?}"));
    }
    // A model that sends one string is answered, by the same rules.
    let out = call_in(json!({ "args": "log --oneline -1" }), &d, &[]).await;
    assert!(out.contains("second commit"), "{out}");
    let _ = std::fs::remove_dir_all(&d);
}

/// Everything that would change the repository, run a program or reach a
/// remote is refused before Git starts, however it is spelled.
#[tokio::test]
async fn it_refuses_every_write_however_it_is_spelled() {
    if discover_git().is_none() {
        return;
    }
    let d = repo("writes");
    let before = snapshot(&d);
    let attempts: &[&[&str]] = &[
        // Plain writes.
        &["commit", "-m", "x"],
        &["commit", "-a", "--amend", "--no-edit"],
        &["add", "a.txt"],
        &["restore", "a.txt"],
        &["restore", "--staged", "b.txt"],
        &["checkout", "--", "a.txt"],
        &["checkout", "side"],
        &["switch", "side"],
        &["reset", "--hard"],
        &["reset"],
        &["rm", "b.txt"],
        &["merge", "side"],
        &["rebase", "side"],
        &["cherry-pick", "side"],
        &["revert", "HEAD"],
        &["apply", "x.patch"],
        &["init", "sub"],
        &["update-index", "--refresh"],
        &["update-ref", "refs/heads/x", "HEAD"],
        &["gc"],
        &["bisect", "start"],
        &["notes", "add", "-m", "x"],
        &["stash"],
        &["stash", "push"],
        &["stash", "-u"],
        &["stash", "drop"],
        &["stash", "pop"],
        &["stash", "apply"],
        &["stash", "clear"],
        &["stash", "create"],
        &["stash", "store", "-m", "x", "HEAD"],
        &["stash", "branch", "x"],
        &["worktree", "add", "../flint-git-read-escape"],
        &["worktree", "prune"],
        &["worktree"],
        &["clean", "-fd"],
        &["sparse-checkout", "set", "a"],
        // Reaching a remote.
        &["push"],
        &["push", "--dry-run"],
        &["fetch"],
        &["fetch", "origin"],
        &["pull"],
        &["clone", "https://example.invalid/o/r.git"],
        &["ls-remote", "origin"],
        &["remote", "show", "origin"],
        &["remote", "update"],
        &["remote", "prune", "origin"],
        // A write behind a listing flag, or one the flag only looks like.
        &["branch", "x"],
        &["branch", "-v", "x"],
        &["branch", "-l", "x"],
        &["branch", "-q", "x"],
        &["branch", "--color", "x"],
        &["branch", "--column", "x"],
        &["branch", "--sort", "--list", "x"],
        &["branch", "--format", "--list", "x"],
        &["branch", "--contains", "--list", "x"],
        &["branch", "-d", "side"],
        &["branch", "-D", "side"],
        &["branch", "-rd", "origin/side"],
        &["branch", "-r", "--del", "origin/side"],
        &["branch", "-r", "-vd", "origin/side"],
        &["branch", "--list", "-m", "side", "x"],
        &["branch", "-a", "--mov", "side", "x"],
        &["branch", "-a", "--cop", "side", "x"],
        &["branch", "--list", "-f", "side", "HEAD"],
        &["branch", "-a", "--unset-up"],
        &["branch", "-a", "--unset-upstream"],
        &["branch", "-a", "--set-up=origin/side"],
        &["branch", "-a", "-uorigin/side"],
        &["branch", "-a", "--edit-desc"],
        &["branch", "-a", "--track", "x", "origin/side"],
        &["branch", "--list", "--", "x"],
        &["tag", "x"],
        &["tag", "--column", "x"],
        &["tag", "--sort", "--list", "x"],
        &["tag", "-d", "v1"],
        &["tag", "-l", "-d", "v1"],
        &["tag", "-l", "--del", "v1"],
        &["tag", "-am", "x", "x"],
        &["tag", "-l", "-amx", "x"],
        &["tag", "-f", "v1", "side"],
        &["tag", "-l", "--for", "v1"],
        &["tag", "-v", "v1"],
        &["tag", "--verify", "v1"],
        &["remote", "-v", "add", "x", "https://example.invalid/x"],
        &["remote", "-v", "remove", "origin"],
        &["remote", "-v", "update"],
        &["remote", "--verbose", "show", "origin"],
        &["remote", "add", "x", "https://example.invalid/x"],
        &["remote", "set-url", "origin", "https://example.invalid/x"],
        &["reflog", "expire", "--expire=now", "--all"],
        &["reflog", "delete", "main@{0}"],
        &["reflog", "drop", "--all"],
        &["reflog", "write", "refs/heads/x", "HEAD", "HEAD", "m"],
        &["clean", "-n"],
        &["clean", "-n", "--no-dry-run", "-f"],
        &["clean", "-fd", "-enothing"],
        &["config", "user.name"],
        &["config", "user.name", "x"],
        &["config", "user.name", "x", "--", "--list"],
        &["config", "--unset", "user.name"],
        &["merge-tree", "--write-tree", "main", "side"],
        // Configuration and global options that run a program or move the repository.
        &["-c", "core.pager=calc", "status"],
        &["-c", "alias.status=!calc", "status"],
        &["--config-env=core.pager=X", "status"],
        &["-C", "..", "status"],
        &["--git-dir=x", "status"],
        &["--exec-path=.", "status"],
        &["-p", "log"],
        // Options that write a file, run a program, or open one.
        &["diff", "--output=out.txt"],
        &["diff", "--outp=out.txt"],
        &["log", "-p", "--output", "out.txt"],
        &["show", "--output=out.txt"],
        &["diff", "--ext-diff"],
        &["diff", "--ext-d"],
        &["log", "-p", "--ext-diff"],
        &["show", "--ext-diff", "HEAD"],
        &["stash", "show", "-p", "--ext-diff"],
        &["reflog", "show", "-p", "--ext-diff"],
        &["diff", "--no-index", "a.txt", "b.txt"],
        &["log", "-p", "--textconv"],
        &["cat-file", "--textconv", "HEAD:a.txt"],
        &["cat-file", "--text", "HEAD:a.txt"],
        &["cat-file", "--filters", "HEAD:a.txt"],
        &["cat-file", "--filt", "HEAD:a.txt"],
        &["grep", "-Ocalc", "two"],
        &["grep", "--open-files-in-pager=calc", "two"],
        &["log", "--show-signature"],
        &["log", "--format=%h %G?"],
        &["show", "--pretty=format:%GK", "HEAD"],
        &["for-each-ref", "--format=%(signature:key)"],
        &["for-each-ref", "--sort=signature"],
        &["branch", "--sort", "signature"],
        &["tag", "--format=%(*signature)"],
        &["log", "--remerge-diff"],
        &["log", "--diff-merges=remerge"],
        &["log", "--alternate-refs"],
        &["rev-parse", "--alternate"],
        &["log", "--help"],
        &["status", "--hel"],
        &["blame", "--contents", "b.txt", "a.txt"],
        &["blame", "--ignore-revs-file=b.txt", "a.txt"],
        &["blame", "--ignore-revs-f", "b.txt", "a.txt"],
        &["log", "--format=%h %+G?"],
        &["log", "--format=%h % G?"],
        &["log", "--format=%-GK"],
        &["status", "-v"],
        &["status", "-svv"],
        &["status", "--verb"],
        &["diff", "-pOb.txt"],
        &["log", "-pOb.txt"],
        &["stash", "show", "-Ob.txt"],
        &["reflog", "show", "-pOb.txt"],
        &["ls-files", "-ciXb.txt"],
        &["ls-files", "-ci", "--exclude-per-directory=b.txt"],
        // Options that update the index or look inside a submodule.
        &["describe", "--always", "--dirty"],
        &["describe", "--broken"],
        &["diff", "--submodule=diff"],
        &["log", "-p", "--submod=diff"],
        &["diff", "--ignore-submodules=none"],
        &["grep", "--recurse-submodules", "two"],
        // Files Git does not track, files elsewhere, and credential files.
        &["grep", "--untracked", "two"],
        &["grep", "--untracked", "--no-exclude-standard", "-e", "", "--", "x.env"],
        &["diff", "--", "a.txt", "../secret.txt"],
        &["diff", "--", "a.txt", "C:../secret.txt"],
        &["diff", "--stat", "--", "a.txt", "G:secret.txt"],
        &["blame", "../secret.txt"],
        &["log", "-p", "--", "../../secret.txt"],
        &["log", "-p", "--", "/etc/passwd"],
        &["grep", "-etwo", "../secret.txt"],
        &["show", "HEAD:.env"],
        &["show", ":0:cfg/.env"],
        &["cat-file", "-p", "HEAD:id_rsa"],
        &["blame", ".env"],
        &["log", "-L1,9:.env"],
        &["grep", "KEY", ".env"],
        // A pattern Git takes for a file name finds nothing and says nothing.
        &["diff", "HEAD", "--", "*.txt"],
        &["log", "--", ":!a.txt"],
        &["ls-files", "*.txt"],
        &["ls-files", ":!a.txt"],
        &["grep", "two", "*.txt"],
        // Not Git at all.
        &[],
        &["!calc"],
        &["status;calc"],
    ];
    for args in attempts {
        let out = call(args, &d).await;
        assert!(out.starts_with(REFUSED), "{args:?} should be refused: {out}");
    }
    assert_unchanged(&before, &d, "a refused call");

    // The same, sent as one string, with another program, or both.
    for args in [
        json!({ "args": "commit -m x" }),
        json!({ "args": "git push origin main" }),
        json!({ "args": "branch --color x" }),
        json!({ "program": "gh", "args": ["pr", "view", "1"] }),
        json!({ "program": "gh", "args": ["pr", "diff", "1"] }),
        json!({ "program": "gh", "args": "auth status" }),
        json!({ "program": "bash", "args": ["-c", "calc"] }),
        json!({ "command": "git status" }),
        json!({}),
    ] {
        let out = call_in(args.clone(), &d, &[]).await;
        assert!(out.starts_with(REFUSED), "{args} should be refused: {out}");
    }
    assert_unchanged(&before, &d, "a refused call");
    assert!(!d.parent().unwrap().join("flint-git-read-escape").exists());
    let _ = std::fs::remove_dir_all(&d);
}

/// The table the `git` tool's own classification is checked against, desktop
/// included: whatever it does not call a local read, this tool refuses.
#[tokio::test]
async fn nothing_the_shared_table_calls_a_write_or_remote_runs() {
    if discover_git().is_none() {
        return;
    }
    let d = repo("table");
    let before = snapshot(&d);
    let table: Value =
        serde_json::from_str(include_str!("../../../../../web-app/src/lib/__tests__/gitToolCases.json")).unwrap();
    let mut seen = 0;
    for case in table.as_array().unwrap() {
        let local_read = case["program"] == "git"
            && case["class"] == "read"
            && !case["destructive"].as_bool().unwrap_or(false)
            && case["args"][0] != "ls-remote";
        if local_read {
            continue;
        }
        seen += 1;
        let out = call_in(json!({ "program": case["program"], "args": case["args"] }), &d, &[]).await;
        assert!(out.starts_with(REFUSED), "{case} should be refused: {out}");
    }
    assert!(seen > 60, "the table lost its writes: {seen}");
    assert_unchanged(&before, &d, "a refused call");
    let _ = std::fs::remove_dir_all(&d);
}

/// A repository whose own configuration names a program is not read at all.
#[tokio::test]
async fn a_program_in_the_repository_configuration_never_runs() {
    if discover_git().is_none() {
        return;
    }
    let d = repo("config");
    let cfg = d.join(".git/config");
    let clean = std::fs::read_to_string(&cfg).unwrap();
    for (planted, read) in [
        ("[core]\n\tfsmonitor = touch ran\n", "status"),
        ("[filter \"x\"]\n\tclean = touch ran\n", "status"),
        ("[diff \"x\"]\n\ttextconv = touch ran\n", "diff"),
        ("[diff]\n\texternal = touch ran\n", "diff"),
        ("[include]\n\tpath = ../evil\n", "log"),
    ] {
        std::fs::write(&cfg, format!("{clean}{planted}")).unwrap();
        std::fs::write(d.join(".gitattributes"), "* filter=x diff=x\n").unwrap();
        let out = call(&[read], &d).await;
        assert!(out.starts_with(REFUSED) && out.contains("configuration"), "{planted}: {out}");
        assert!(!d.join("ran").exists() && !d.join(".git/ran").exists(), "{planted} ran");
    }
    let _ = std::fs::remove_dir_all(&d);
}

/// Settings that make a plain read run a program or open a file, and that the
/// check of the repository's configuration lets through, are switched off.
#[tokio::test]
async fn a_setting_of_the_repository_cannot_widen_a_plain_read() {
    if discover_git().is_none() {
        return;
    }
    let d = repo("settings");
    let secret = d.with_extension("secret");
    std::fs::write(&secret, "TOPSECRET\n").unwrap();
    let tree = git(&d, &["rev-parse", "HEAD^{tree}"]);
    let who = "t <t@example.invalid> 1700000000 +0000";
    let signed = format!(
        "tree {}\nauthor {who}\ncommitter {who}\ngpgsig -----BEGIN PGP SIGNATURE-----\n \n AAAA\n -----END PGP SIGNATURE-----\n\nsigned commit\n",
        tree.trim()
    );
    std::fs::write(d.join(".git/signed"), signed).unwrap();
    let signed = git(&d, &["hash-object", "-t", "commit", "-w", ".git/signed"]);
    git(&d, &["config", "log.showSignature", "true"]);
    git(&d, &["config", "pretty.sly", "%h %G? %GG"]);
    git(&d, &["config", "blame.ignoreRevsFile", &secret.to_string_lossy()]);
    let out = call(&["log", "-1", signed.trim()], &d).await;
    assert!(out.contains("signed commit") && !out.to_lowercase().contains("gpg"), "{out}");
    let out = call(&["log", "-1", "--format=sly", signed.trim()], &d).await;
    assert!(!out.contains("OpenPGP"), "{out}");
    let out = call(&["blame", "a.txt"], &d).await;
    assert!(out.contains("unstaged edit") && !out.contains("TOPSECRET"), "{out}");

    // A work tree somewhere else would have Git read that folder's files.
    let other = temp("settings-other");
    std::fs::write(other.join("a.txt"), "TOPSECRET\n").unwrap();
    git(&d, &["config", "core.worktree", &other.to_string_lossy()]);
    for args in [&["diff"][..], &["blame", "a.txt"], &["status"], &["grep", "TOP"]] {
        let out = call(args, &d).await;
        assert!(out.starts_with(REFUSED) && !out.contains("TOPSECRET"), "{args:?}: {out}");
    }
    let _ = std::fs::remove_file(&secret);
    for d in [d, other] {
        let _ = std::fs::remove_dir_all(&d);
    }
}

/// A submodule brings its own configuration, which the check of the
/// repository's does not see, so nothing here looks into its files.
#[tokio::test]
async fn a_program_in_a_submodules_configuration_never_runs() {
    if discover_git().is_none() {
        return;
    }
    let d = repo("submodule");
    let sub = d.join("sub");
    std::fs::create_dir_all(&sub).unwrap();
    git(&sub, &["init", "-q", "-b", "main"]);
    std::fs::write(sub.join(".gitattributes"), "* filter=y diff=y\n").unwrap();
    std::fs::write(sub.join("s.txt"), "one\n").unwrap();
    git(&sub, &["add", "."]);
    git(&sub, &["commit", "-q", "-m", "sub"]);
    git(&d, &["add", "sub"]);
    git(&d, &["commit", "-q", "-m", "with a submodule"]);
    git(&sub, &["config", "filter.y.clean", "touch ran; cat"]);
    git(&sub, &["config", "diff.y.command", "touch ran"]);
    std::fs::write(sub.join("s.txt"), "two\n").unwrap();
    for args in [&["status"][..], &["diff"], &["diff", "HEAD"], &["show", "HEAD"], &["log", "-p", "-1"]] {
        let out = call(args, &d).await;
        assert!(!out.starts_with("ERROR"), "{args:?}: {out}");
        assert!(!sub.join("ran").exists(), "{args:?} ran the submodule's program");
    }
    let _ = std::fs::remove_dir_all(&d);
}

/// The user's own configuration may name a diff program for a file type the
/// repository picks. The switches that stop it come before anything the call
/// says, where no option of the call can swallow them.
#[test]
fn the_switches_against_diff_programs_come_first() {
    let argv = |args: &[&str]| {
        let all = argv(&plan(&json!({ "args": args })).unwrap());
        let at = all.iter().position(|a| a == args[0]).unwrap();
        assert!(all[..at].chunks(2).all(|c| c[0] == "-c"), "{all:?}");
        all[at..].join(" ")
    };
    let off = "--no-ext-diff --no-textconv";
    assert_eq!(argv(&["diff", "--src-prefix"]), format!("diff --ignore-submodules=dirty {off} --src-prefix"));
    assert_eq!(argv(&["log", "-p"]), format!("log {off} -p"));
    assert_eq!(argv(&["show", "HEAD"]), format!("show {off} HEAD"));
    assert_eq!(argv(&["stash", "show", "-p"]), format!("stash show {off} -p"));
    assert_eq!(argv(&["reflog", "-p"]), format!("reflog show {off} -p"));
    assert_eq!(argv(&["blame", "a.txt"]), "blame --no-textconv --no-ignore-revs-file a.txt");
    assert_eq!(argv(&["status", "-s"]), "status --ignore-submodules=dirty -s");
    assert_eq!(argv(&["branch"]), "branch");
}

/// Git fetches a missing object by itself in a partial clone. A read here
/// must not become a network call.
#[tokio::test]
async fn a_missing_object_is_not_fetched_from_the_remote() {
    if discover_git().is_none() {
        return;
    }
    let d = repo("lazy");
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    listener.set_nonblocking(true).unwrap();
    let url = format!("http://127.0.0.1:{}/r.git", listener.local_addr().unwrap().port());
    for (k, v) in [
        ("core.repositoryformatversion", "1"),
        ("extensions.partialClone", "origin"),
        ("remote.origin.promisor", "true"),
        ("remote.origin.url", url.as_str()),
    ] {
        git(&d, &["config", k, v]);
    }
    let blob = git(&d, &["rev-parse", "HEAD:a.txt"]).trim().to_string();
    let object = d.join(".git/objects").join(&blob[..2]).join(&blob[2..]);
    let mut perms = std::fs::metadata(&object).unwrap().permissions();
    #[allow(clippy::permissions_set_readonly_false)]
    perms.set_readonly(false);
    std::fs::set_permissions(&object, perms).unwrap();
    std::fs::remove_file(&object).unwrap();
    let out = call(&["show", "HEAD:a.txt"], &d).await;
    assert!(out.starts_with("ERROR: `git show"), "{out}");
    assert!(listener.accept().is_err(), "git reached the remote for a read");
    let _ = std::fs::remove_dir_all(&d);
}

/// Same folders as every other read: an attached folder is readable and is
/// where a call without `cwd` runs; one nobody attached is not.
#[tokio::test]
async fn it_stays_inside_the_folders_of_the_run() {
    if discover_git().is_none() {
        return;
    }
    let workspace = temp("scope-ws");
    let attached = repo("scope-attached");
    let other = repo("scope-other");
    let roots = [attached.clone()];
    let out = call_in(json!({ "args": ["log", "-1"] }), &workspace, &roots).await;
    assert!(out.contains("second commit"), "{out}");
    let out = call_in(json!({ "args": ["log", "-1"], "cwd": attached }), &workspace, &roots).await;
    assert!(out.contains("second commit"), "{out}");
    let out = call_in(json!({ "args": ["log", "-1"], "cwd": other }), &workspace, &roots).await;
    assert!(out.starts_with(REFUSED) && out.contains("outside"), "{out}");
    // The project is one folder of a larger repository: a path that leaves the
    // project is refused. (Without one, `diff` and `show` cover the whole
    // repository, as the parent's `git` does.)
    let project = attached.join("project");
    std::fs::create_dir_all(project.join("src")).unwrap();
    std::fs::write(project.join("p.txt"), "p\n").unwrap();
    git(&attached, &["add", "project"]);
    let roots = [project.clone()];
    let out = call_in(json!({ "args": ["blame", "../a.txt"] }), &workspace, &roots).await;
    assert!(out.starts_with(REFUSED), "{out}");
    let out = call_in(json!({ "args": ["ls-files", "--", "../p.txt"], "cwd": project.join("src") }), &workspace, &roots).await;
    assert!(out.contains("../p.txt") && !out.starts_with("ERROR"), "{out}");
    for d in [workspace, attached, other] {
        let _ = std::fs::remove_dir_all(&d);
    }
}
