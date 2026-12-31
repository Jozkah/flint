//! `bash` jobs that keep stdin open: `interactive` + `action: "write"`.

use super::*;
use serde_json::json;

fn job_id_of(out: &str) -> String {
    out.split("job_id=")
        .nth(1)
        .and_then(|s| s.split(|c: char| !(c.is_alphanumeric() || c == '-' || c == '_')).next())
        .unwrap_or_else(|| panic!("no job id in: {out}"))
        .to_string()
}

fn unconfined(root: &Path) -> ToolContext<'_> {
    let mut ctx = ToolContext::new(root, root, &[]);
    ctx.sandbox = false;
    ctx
}

#[tokio::test]
async fn interactive_needs_background() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = unconfined(dir.path());
    let out = bash(&json!({"command": "cat", "interactive": true}), &ctx).await;
    assert!(out.starts_with("ERROR:") && out.contains("background"), "{out}");
}

#[tokio::test]
async fn write_reaches_the_command_and_close_ends_it() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = unconfined(dir.path()).with_job_owner("stdin-a");
    let started = bash(
        &json!({"command": "cat", "background": true, "interactive": true}),
        &ctx,
    )
    .await;
    let id = job_id_of(&started);
    let wrote = bash(
        &json!({"job_id": id, "action": "write", "input": "hello stdin\n"}),
        &ctx,
    )
    .await;
    assert!(wrote.starts_with("Wrote 12 bytes"), "{wrote}");
    let closed = bash(&json!({"job_id": id, "action": "write", "close": true}), &ctx).await;
    assert!(closed.contains("closed its stdin"), "{closed}");
    let done = bash(&json!({"job_id": id}), &ctx).await;
    assert!(done.contains("hello stdin"), "{done}");
    let again = bash(&json!({"job_id": id, "action": "write", "input": "x"}), &ctx).await;
    assert!(again.starts_with("ERROR:"), "{again}");
}

#[tokio::test]
async fn a_plain_background_job_has_no_stdin_to_write() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = unconfined(dir.path()).with_job_owner("stdin-b");
    let started = bash(&json!({"command": "sleep 30", "background": true}), &ctx).await;
    let id = job_id_of(&started);
    let out = bash(&json!({"job_id": id, "action": "write", "input": "x\n"}), &ctx).await;
    assert!(out.contains("not started with"), "{out}");
    let _ = bash(&json!({"job_id": id, "action": "cancel"}), &ctx).await;
}

#[tokio::test]
async fn another_conversation_cannot_write() {
    let dir = tempfile::tempdir().unwrap();
    let mine = unconfined(dir.path()).with_job_owner("stdin-c");
    let theirs = unconfined(dir.path()).with_job_owner("stdin-other");
    let started = bash(
        &json!({"command": "cat", "background": true, "interactive": true}),
        &mine,
    )
    .await;
    let id = job_id_of(&started);
    let out = bash(&json!({"job_id": id, "action": "write", "input": "x\n"}), &theirs).await;
    assert!(out.contains("unknown or already-collected"), "{out}");
    let _ = bash(&json!({"job_id": id, "action": "cancel"}), &mine).await;
}

#[tokio::test]
async fn write_rejects_empty_and_oversized_input() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = unconfined(dir.path()).with_job_owner("stdin-d");
    let empty = bash(&json!({"job_id": "bash-x-1", "action": "write"}), &ctx).await;
    assert!(empty.contains("non-empty"), "{empty}");
    let big = "a".repeat(MAX_JOB_WRITE_BYTES + 1);
    let out = bash(&json!({"job_id": "bash-x-1", "action": "write", "input": big}), &ctx).await;
    assert!(out.contains("at most"), "{out}");
}

#[test]
fn written_lines_are_gated_like_commands() {
    use crate::resource::Resource;
    let res = Resource::for_builtin(
        "bash",
        &[],
        false,
        &json!({"job_id": "bash-0", "action": "write", "input": "ls\nrm -rf /\n"}),
        None,
    );
    let commands = res.iter().filter(|r| matches!(r, Resource::Command { .. })).count();
    assert_eq!(commands, 2, "{res:?}");
}

/// The log of decisions and the rules read the same resources.
#[test]
fn written_lines_are_listed_beside_a_command_too() {
    use crate::resource::Resource;
    let res = Resource::for_builtin(
        "bash",
        &[],
        false,
        &json!({"command": "ls", "job_id": "bash-0", "action": " write ", "input": "npm publish\n"}),
        None,
    );
    assert!(res.iter().any(|r| r.match_text() == "npm publish"), "{res:?}");
}

/// What `bash` refuses to run it does not send to a shell either.
#[tokio::test]
async fn text_for_a_job_meets_the_checks_a_command_meets() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = unconfined(dir.path()).with_job_owner("stdin-f");
    let tool = crate::tools::lookup("bash").unwrap();
    let start = json!({"command": "cat", "background": true, "interactive": true});
    let id = job_id_of(&execute_text(tool, &start, &ctx).await);
    let refused = execute_text(tool, &json!({"command": "git add .env"}), &ctx).await;
    assert!(refused.starts_with("ERROR"), "{refused}");
    let write = |input: &str| json!({"job_id": id, "action": "write", "input": input});
    let out = execute_text(tool, &write("git add .env\n"), &ctx).await;
    assert_eq!(out, refused);
    let out = execute_text(tool, &write("y\n"), &ctx).await;
    assert!(out.starts_with("Wrote 2 bytes"), "{out}");
    let _ = execute_text(tool, &json!({"job_id": id, "action": "write", "close": true}), &ctx).await;
    let got = execute_text(tool, &json!({"job_id": id}), &ctx).await;
    assert!(got.contains('y') && !got.contains(".env"), "{got}");
}

/// A model that manages a job fills the field for a command with `{}`, or with
/// the command it means to run next. `{}` was run, the job was not cancelled,
/// and `[exit 0]` read as if it had been.
#[tokio::test]
async fn an_action_on_a_job_is_done_whatever_stands_in_command() {
    let dir = tempfile::tempdir().unwrap();
    let ctx = unconfined(dir.path()).with_job_owner("stdin-e");
    let sleep = if cfg!(windows) { "ping -n 60 127.0.0.1" } else { "sleep 60" };
    let start = || async {
        let out = bash(&json!({"command": sleep, "background": true}), &ctx).await;
        out.split("job_id=").nth(1).unwrap().split(')').next().unwrap().to_string()
    };
    let gone = |id: String| async move {
        for _ in 0..100 {
            if inspect_bash_job(&id, Some("stdin-e")).is_none_or(|job| job.finished) {
                return true;
            }
            tokio::time::sleep(std::time::Duration::from_millis(50)).await;
        }
        false
    };

    let id = start().await;
    let status = bash(&json!({"command": "{}", "job_id": id, "action": "status"}), &ctx).await;
    assert!(status.contains("state=running"), "{status}");
    let out = bash(&json!({"command": "{}", "job_id": id, "action": "cancel", "description": "Stopped it"}), &ctx).await;
    assert!(out.starts_with("Stopped job") && gone(id).await, "{out}");

    let id = start().await;
    let out = bash(&json!({"command": "echo hi > ran.txt", "job_id": id, "action": "cancel"}), &ctx).await;
    assert!(out.starts_with("Stopped job") && out.contains("was not run") && gone(id).await, "{out}");
    assert!(!dir.path().join("ran.txt").exists(), "{out}");

    // An id of no job here is a stray one, and the command is what is meant.
    let out = bash(&json!({"command": "echo hi", "job_id": "none", "action": "await"}), &ctx).await;
    assert!(out.contains("hi") && out.contains("[exit 0]"), "{out}");
    let list = bash(&json!({"command": "null", "action": "list"}), &ctx).await;
    assert!(list.starts_with("Background commands") || list.starts_with("No background"), "{list}");
}
