//! Q1-010: the pieces split out of the `bash` handler, pinned to what the
//! single function did (argument defaults, policy fields, result texts).

use super::*;
use serde_json::json;

#[test]
fn foreground_timeout_defaults_and_is_clamped() {
    assert_eq!(bash_timeout(&json!({})), (false, DEFAULT_BASH_TIMEOUT_SECS));
    assert_eq!(
        bash_timeout(&json!({"timeout": 100_000})),
        (false, MAX_FOREGROUND_BASH_TIMEOUT_SECS)
    );
    // The schema's minimum is 1: a 0 the provider did not validate is the
    // default wait, not an instant kill.
    assert_eq!(bash_timeout(&json!({"timeout": 0})), (false, DEFAULT_BASH_TIMEOUT_SECS));
    assert_eq!(bash_timeout(&json!({"timeout": 1})), (false, 1));
    assert_eq!(bash_timeout(&json!({"timeout": 7})), (false, 7));
    assert_eq!(bash_timeout(&json!({"timeout": 120})), (false, 120));
}

#[test]
fn background_timeout_defaults_to_zero_and_waits_at_most_the_foreground_cap() {
    assert_eq!(bash_timeout(&json!({"background": true})), (true, 0));
    // 0 keeps meaning "background straight away".
    assert_eq!(bash_timeout(&json!({"background": true, "timeout": 0})), (true, 0));
    assert_eq!(bash_timeout(&json!({"background": true, "timeout": 30})), (true, 30));
    // The wait before backgrounding blocks the call, so it has the same cap.
    assert_eq!(
        bash_timeout(&json!({"background": true, "timeout": 100_000})),
        (true, MAX_FOREGROUND_BASH_TIMEOUT_SECS)
    );
    assert_eq!(
        bash_timeout(&json!({"background": true, "timeout": u64::MAX})),
        (true, MAX_FOREGROUND_BASH_TIMEOUT_SECS)
    );
}

#[test]
fn unconfined_policy_starts_in_the_workspace_with_the_roots_anchored() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let read = dir.path().join("ref");
    std::fs::create_dir_all(&read).unwrap();
    let reads = vec![read.clone()];
    let mut ctx = ToolContext::new(&root, &root, &[]);
    ctx.sandbox = false;
    ctx.read_roots = &reads;
    let roots = AnchoredRoots::from_ctx(&ctx);
    assert!(roots.root.is_absolute());
    assert_eq!(roots.read, vec![anchored(&read)]);
    let built = build_bash_policy(&ctx, &roots);
    assert_eq!(built.start, roots.root);
    assert!(!built.in_worktree);
    assert_eq!(built.policy.read_roots, vec![anchored(&read)]);
    assert!(built.policy.write_roots.is_empty());
    assert!(built.policy.unreachable_grants.is_empty());
}

#[test]
fn unconfined_policy_follows_the_direct_shell_start_folder() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("ws");
    let edit = dir.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&edit).unwrap();
    let mut ctx = ToolContext::new(&root, &root, &[]);
    ctx.sandbox = false;
    ctx.direct_shell_start = Some(edit.clone());
    let built = build_bash_policy(&ctx, &AnchoredRoots::from_ctx(&ctx));
    assert_eq!(built.start, anchored(&edit));
    assert!(built.in_worktree);
    // The policy only moves its start into a write root; the shell's start
    // is what follows the edit folder.
    assert_eq!(built.policy.start_dir(), anchored(&root).as_path());
}

#[test]
fn a_missing_direct_shell_start_folder_keeps_the_workspace() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().to_path_buf();
    let mut ctx = ToolContext::new(&root, &root, &[]);
    ctx.sandbox = false;
    ctx.direct_shell_start = Some(dir.path().join("gone"));
    let built = build_bash_policy(&ctx, &AnchoredRoots::from_ctx(&ctx));
    assert_eq!(built.start, anchored(&root));
    assert!(!built.in_worktree);
}

#[test]
fn confined_shell_ignores_the_direct_shell_start_folder() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("ws");
    let edit = dir.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    std::fs::create_dir_all(&edit).unwrap();
    let mut ctx = ToolContext::new(&root, &root, &[]);
    ctx.sandbox = true;
    ctx.direct_shell_start = Some(edit);
    let built = build_bash_policy(&ctx, &AnchoredRoots::from_ctx(&ctx));
    assert_eq!(built.start, anchored(&root));
    assert!(!built.in_worktree);
}

#[test]
fn background_started_text_keeps_the_sentence_the_desktop_parses() {
    let now = background_job_started_text("bash-x-1", 0);
    assert!(now.starts_with("Command was started as a background job and is continuing"));
    assert!(now.contains("(job_id=bash-x-1)"));
    let later = background_job_started_text("bash-x-2", 30);
    assert!(later.starts_with("Command exceeded 30s and is continuing in the background"));
    assert!(later.contains("{\"job_id\": \"bash-x-2\", \"action\": \"cancel\"}"));
}

#[test]
fn timeout_text_lists_warning_and_partial_output_in_order() {
    let clean = timeout_text(5, true, "  ");
    assert!(clean.starts_with("ERROR: command timed out after 5s and was terminated."));
    assert!(!clean.contains("[warning"));
    assert!(!clean.contains("--- output before the timeout ---"));

    let messy = timeout_text(5, false, "partial");
    let warn = messy.find("[warning: the process tree").unwrap();
    let part = messy.find("--- output before the timeout ---\npartial").unwrap();
    assert!(warn < part);
}

#[tokio::test]
async fn job_actions_without_a_command_answer_as_before() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = ToolContext::new(dir.path(), dir.path(), &[]);
    let unknown = bash(&json!({"action": "bogus"}), &ctx).await;
    assert!(unknown.starts_with("ERROR: unknown action 'bogus'"), "{unknown}");
    let missing = bash(&json!({"command": "   "}), &ctx).await;
    assert!(missing.starts_with("ERROR: missing required argument 'command'"), "{missing}");
    let status = bash(&json!({"action": "status", "job_id": "nope"}), &ctx).await;
    assert!(status.contains("unknown or already-collected job_id 'nope'"), "{status}");
}

/// A repository with one commit, or nothing where git is not installed.
fn repo_with_a_commit(at: &Path) -> Option<()> {
    let git = crate::tools::git_native::discover_git()?;
    std::fs::create_dir_all(at).unwrap();
    std::fs::write(at.join("a.txt"), "one\n").unwrap();
    for args in [
        &["init", "-q"][..],
        &["add", "a.txt"],
        &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "first commit"],
    ] {
        let run = std::process::Command::new(&git).args(args).current_dir(at).output().unwrap();
        assert!(run.status.success(), "{}", String::from_utf8_lossy(&run.stderr));
    }
    Some(())
}

fn split(command: &str) -> Vec<crate::tools::nul_programs::Piece> {
    crate::tools::nul_programs::split_for_host_git(command, &[]).unwrap()
}

/// `git -C <dir>` reads in the folder it names, relative to where the shell
/// starts or absolute, and a folder outside the run's own keeps the approval.
#[tokio::test]
async fn a_git_read_in_a_named_folder_runs_there_when_the_run_may_read_it() {
    let base = tempfile::tempdir().unwrap();
    let root = base.path().join("workspace");
    let outside = base.path().join("outside");
    if repo_with_a_commit(&root.join("my repo")).is_none() {
        return;
    }
    repo_with_a_commit(&outside).unwrap();
    let ctx = ToolContext::new(&root, &root, &[]);

    let absolute = root.join("my repo");
    let command = format!(
        "git -C 'my repo' log -1 --format=%s; git -C \"{}\" status --short --branch",
        absolute.display()
    );
    let pieces = split(&command);
    assert!(split_folders_allowed(&ctx, &root, &pieces));
    let out = run_split_read_only(&json!({}), &ctx, &root, pieces).await;
    assert!(out.contains("first commit"), "{out}");
    assert!(out.contains("## "), "{out}");
    assert!(!out.contains("ERROR"), "{out}");

    for dir in [outside.display().to_string(), "../outside".into(), "missing".into()] {
        let pieces = split(&format!("git -C \"{dir}\" status"));
        assert!(!split_folders_allowed(&ctx, &root, &pieces), "{dir}");
        let out = run_split_read_only(&json!({}), &ctx, &root, pieces).await;
        assert!(out.starts_with("ERROR: git:"), "{dir}: {out}");
    }
}

/// How models look at a project: `cd` to it, ask Git, cut the answer short. All of
/// it is reading and none of it needs the user; what is no part of Git stays in
/// one shell of the sandbox.
#[tokio::test]
async fn git_after_a_cd_and_into_a_pipe_does_not_ask_to_leave_the_sandbox() {
    if !crate::tools::jail::null_device_refuses_sandbox() {
        return;
    }
    let base = tempfile::tempdir().unwrap();
    let root = base.path().join("project");
    let scratch = base.path().join("scratch");
    std::fs::create_dir_all(&scratch).unwrap();
    let repo = root.join("kit Größe");
    if repo_with_a_commit(&repo).is_none() {
        return;
    }
    std::fs::write(repo.join("a.txt"), "eins\nzwei Größen\ndrei\n").unwrap();
    let ctx = ToolContext::new(&root, &root, &[]).with_scratch_root(&scratch);
    let ran = |command: String| {
        let ctx = &ctx;
        async move {
            let out = bash(&json!({ "command": command }), ctx).await;
            assert!(!ctx.null_refusal.is_set(), "{command}: {out}");
            out
        }
    };

    let out = ran(format!("cd \"{}\"; git status --short", repo.display())).await;
    assert!(out.contains(" M a.txt") && !out.contains("ERROR"), "{out}");

    let out = ran("cd 'kit Größe'; git diff | Select-String zwei; Get-ChildItem -Name".into()).await;
    assert!(out.contains("+zwei Größen") && !out.contains("eins"), "{out}");
    assert!(out.contains("a.txt") && out.contains("[exit 0]"), "{out}");
    // Plain lines, as from a program.
    let out = ran("git -C 'kit Größe' ls-files | ConvertTo-Json".into()).await;
    assert!(out.contains("\"a.txt\"") && !out.contains("PSPath"), "{out}");
    // A long history is not read to its end for its beginning, and is there whole
    // for what looks through it.
    std::fs::write(repo.join("long.txt"), "a line of this long file, and one more word\n".repeat(60_000)).unwrap();
    let git = crate::tools::git_native::discover_git().unwrap();
    for args in [&["add", "long.txt"][..], &["-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "-q", "-m", "long"]] {
        assert!(std::process::Command::new(&git).args(args).current_dir(&repo).status().unwrap().success());
    }
    let out = ran("git -C 'kit Größe' show HEAD:long.txt | Select-Object -First 2".into()).await;
    assert_eq!(out.matches("a line of this long file").count(), 2, "{out}");
    let out = ran("git -C 'kit Größe' show HEAD:long.txt | Select-String 'one more' | Measure-Object | ForEach-Object Count".into()).await;
    assert!(out.contains("60000"), "{out}");
    let left = std::fs::read_dir(scratch.join("jan-bash")).map(|d| d.count()).unwrap_or(0);
    assert_eq!(left, 0, "what was handed on is gone again");

    let out = ran("cd 'kit Größe'; git show HEAD:a.txt | Set-Content before.txt; Get-Content before.txt".into()).await;
    assert!(out.contains("one") && std::fs::read_to_string(repo.join("before.txt")).unwrap().trim() == "one", "{out}");

    let out = ran("$n = 41 + 1\nforeach ($i in 1..2) {\n  Write-Output \"n=$n i=$i\"\n}\ngit -C 'kit Größe' log -2 --format=%s".into()).await;
    assert!(out.contains("n=42 i=2") && out.contains("first commit") && !out.contains("ERROR"), "{out}");
}

/// Git's refusal is one of the answers. The steps around it have run, or run.
#[tokio::test]
async fn a_git_step_that_fails_does_not_swallow_the_others() {
    let base = tempfile::tempdir().unwrap();
    let root = base.path().to_path_buf();
    if repo_with_a_commit(&root).is_none() {
        return;
    }
    let ctx = ToolContext::new(&root, &root, &[]).with_scratch_root(&root);
    let config = root.join(".git").join("config");
    let mut text = std::fs::read_to_string(&config).unwrap();
    text.push_str("[filter \"x\"]\n\tclean = calc\n");
    std::fs::write(&config, text).unwrap();
    let mut ctx = ctx;
    ctx.sandbox = false;
    let out = run_split_read_only(&json!({}), &ctx, &root, split("echo before; git status; echo after")).await;
    assert!(out.contains("before") && out.contains("ERROR: git:") && out.contains("after"), "{out}");
}

/// A file that was moved into the project keeps its old permissions. One that the
/// command names is opened before it runs, one it comes across after it failed.
#[cfg(windows)]
#[tokio::test]
async fn a_file_moved_into_the_project_is_opened_to_the_shell() {
    use crate::tools::jail;
    if jail::backend() != jail::Backend::AppContainer {
        return;
    }
    let base = tempfile::tempdir().unwrap();
    let root = base.path().join("project");
    std::fs::create_dir_all(&root).unwrap();
    let ctx = ToolContext::new(&root, &root, &[]);
    let first = bash(&json!({"command": "echo ready"}), &ctx).await;
    assert!(first.contains("ready"), "{first}");
    for (name, content) in [("named one.txt", "read at once"), ("met.txt", "read again")] {
        let file = base.path().join(name);
        std::fs::write(&file, content).unwrap();
        let fixed = std::process::Command::new("icacls").arg(&file).arg("/inheritance:d").output().unwrap();
        assert!(fixed.status.success());
        std::fs::rename(&file, root.join(name)).unwrap();
    }
    let out = bash(&json!({"command": "Get-Content '.\\named one.txt'"}), &ctx).await;
    assert!(out.contains("read at once"), "{out}");
    let all = json!({"command": "foreach ($f in Get-ChildItem -Filter m*) { Get-Content -LiteralPath $f.FullName }"});
    let out = bash(&all, &ctx).await;
    assert!(!out.contains("read again") && out.contains("met.txt is open now") && out.contains("again"), "{out}");
    let out = bash(&all, &ctx).await;
    assert!(out.contains("read again"), "{out}");
}

/// The whole call, where the machine's null device refuses the sandbox: a
/// plain read no longer raises the question, a write still does.
#[tokio::test]
async fn a_git_read_in_a_named_folder_does_not_ask_to_leave_the_sandbox() {
    if !crate::tools::jail::null_device_refuses_sandbox() {
        return;
    }
    let base = tempfile::tempdir().unwrap();
    let root = base.path().to_path_buf();
    if repo_with_a_commit(&root.join("repo")).is_none() {
        return;
    }
    let ctx = ToolContext::new(&root, &root, &[]);
    let out = bash(&json!({"command": "git -C repo log -1 --format=%s"}), &ctx).await;
    assert!(out.contains("first commit"), "{out}");
    assert!(!ctx.null_refusal.is_set(), "{out}");

    let out = bash(&json!({"command": "git -C repo commit --allow-empty -m x"}), &ctx).await;
    assert!(ctx.null_refusal.is_set(), "{out}");
}

/// The sandbox gives a shell an environment of its own, and a long command comes in
/// there: it was refused as "The filename or extension is too long".
#[cfg(windows)]
#[tokio::test]
async fn a_long_command_reaches_the_shell_in_the_sandbox() {
    let base = tempfile::tempdir().unwrap();
    let mut ctx = ToolContext::new(base.path(), base.path(), &[]).with_scratch_root(base.path());
    ctx.sandbox = true;
    let text = "it''s one line of ✓\n".repeat(4_000);
    let command = format!("Set-Content t.txt '{text}' -NoNewline; (Get-Content t.txt -Raw).Length");
    let said = bash(&json!({ "command": command }), &ctx).await;
    assert_eq!(said, format!("{}\n[exit 0]", 4_000 * "it's one line of ✓\n".chars().count()));
}
