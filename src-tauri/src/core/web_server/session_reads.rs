//! What a signed-in client may read about one session: the events it recorded
//! and the files of the folder it works in.
//!
//! A request names a session, never a folder. The session must be one
//! `agent_run_get` would show (its folder is inside an `--agent-root`), and the
//! tree is looked up from its stored thread: its own checkout when it has one
//! (`session_worktree`), else that folder. Nothing here writes, and the only
//! program it runs is git, to check that the checkout is still the session's.

use std::path::{Path, PathBuf};

use serde_json::{json, Value};
use tauri_plugin_agent_tools::{activity, event_log, project_browse, run_replay};

use super::agent::Fail;
use super::agent_runs;
use super::runner::scrub;
use super::session_worktree as wt;

/// Events in one page at most, as on the desktop.
const MAX_EVENTS: u64 = 5000;

/// Commands this module answers (`Agent::call` routes them).
pub fn handles(command: &str) -> bool {
    matches!(
        command,
        "agent_events_list"
            | "agent_events_runs"
            | "agent_events_run"
            | "tool_activity_diff"
            | "agent_run_list_dir"
            | "agent_run_read_file"
    )
}

fn fail(status: u16, message: impl Into<String>) -> Fail {
    Fail { status, body: Value::String(message.into()) }
}

fn text<'a>(args: &'a Value, key: &str) -> Result<&'a str, Fail> {
    args.get(key)
        .and_then(Value::as_str)
        .filter(|v| !v.is_empty())
        .ok_or_else(|| fail(400, format!("{key} is required")))
}

fn to_json(value: impl serde::Serialize) -> Result<Value, Fail> {
    serde_json::to_value(value).map_err(|_| fail(500, "could not encode the answer"))
}

/// The events as they leave the server: no secret it knows in a payload.
fn scrubbed(mut events: Vec<event_log::Envelope>) -> Vec<event_log::Envelope> {
    for event in &mut events {
        event.payload = scrub(event.payload.take());
    }
    events
}

/// A replay refusal in the shape the page reads: a kind and a message.
fn refusal(error: tauri_plugin_agent_tools::harness_error::HarnessError) -> Fail {
    match serde_json::to_value(&error) {
        Ok(body) => Fail { status: 422, body },
        Err(_) => fail(500, "could not encode the answer"),
    }
}

/// The folder a visible session works in.
fn tree(data: &Path, roots: &[PathBuf], id: &str) -> Result<PathBuf, Fail> {
    let (found, thread) = agent_runs::open(data, roots, id)?;
    let folder = Path::new(found.folder().unwrap_or_default())
        .canonicalize()
        .map_err(|_| fail(404, "that session's folder is not on this server any more"))?;
    match thread.get("metadata").and_then(wt::record_of) {
        Some(record) => {
            wt::validated(data, roots, &record)?;
            Ok(wt::tool_dir(&record, &folder))
        }
        None => Ok(folder),
    }
}

pub fn call(data: &Path, roots: &[PathBuf], command: &str, args: &Value) -> Result<Value, Fail> {
    match command {
        "agent_run_list_dir" | "agent_run_read_file" => {
            let root = tree(data, roots, text(args, "id")?)?;
            let root = root.to_string_lossy();
            let rel = args.get("rel").and_then(Value::as_str).unwrap_or_default();
            if command == "agent_run_list_dir" {
                return to_json(project_browse::list_dir(&root, rel).map_err(|e| fail(400, e))?);
            }
            // Never with the override that opens a credentials file: that is a
            // choice for the person at the machine.
            to_json(project_browse::read_file(&root, rel, false).map_err(|e| fail(400, e))?)
        }
        _ => {
            let id = text(args, "session")?;
            agent_runs::open(data, roots, id)?;
            match command {
                "agent_events_list" => {
                    let number = |key: &str| args.get(key).and_then(Value::as_u64);
                    let limit = number("limit").unwrap_or(MAX_EVENTS).clamp(1, MAX_EVENTS) as usize;
                    let page = event_log::read_session_after(data, id, number("afterSeq").unwrap_or(0), limit)
                        .map_err(|e| fail(500, e.message()))?;
                    Ok(json!({
                        "events": scrubbed(page.events),
                        "lastSeq": page.cursor,
                        "truncated": page.truncated,
                    }))
                }
                "agent_events_runs" => to_json(run_replay::finished_runs(data, id).map_err(refusal)?),
                "agent_events_run" => {
                    let mut run = run_replay::recording(data, id, text(args, "run")?).map_err(refusal)?;
                    run.events = scrubbed(run.events);
                    to_json(run)
                }
                "tool_activity_diff" => {
                    let invocation = args.get("invocation").and_then(Value::as_str);
                    let diff = activity::read_diff(data, id, invocation, text(args, "call")?);
                    Ok(diff.map_or(Value::Null, |d| scrub(Value::String(d))))
                }
                _ => Err(fail(404, "Unknown agent command")),
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::{Path, PathBuf};

    use serde_json::{json, Value};

    use super::super::agent::{handles, Agent};
    use super::super::session_worktree as wt;
    use tauri_plugin_agent_tools::event_log::{append, NewEvent};

    struct Fixture {
        _dir: tempfile::TempDir,
        data: PathBuf,
        work: PathBuf,
        agent: Agent,
    }

    fn fixture() -> Fixture {
        let dir = tempfile::tempdir().unwrap();
        let (data, work) = (dir.path().join("data"), dir.path().join("work"));
        std::fs::create_dir_all(&data).unwrap();
        std::fs::create_dir_all(work.join("app/src")).unwrap();
        std::fs::write(work.join("app/src/main.py"), "print(1)\n").unwrap();
        std::fs::write(work.join("app/.env"), "TOKEN=abc\n").unwrap();
        std::fs::write(work.join("beside.txt"), "not in the project\n").unwrap();
        let agent = Agent::open(&data, std::slice::from_ref(&work)).unwrap().unwrap();
        Fixture { _dir: dir, data, work, agent }
    }

    fn thread(data: &Path, id: &str, meta: Value) {
        let dir = crate::core::threads::utils::get_thread_dir(data, id);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("thread.json"),
            json!({ "id": id, "title": "T", "updated": 1.0, "metadata": meta }).to_string(),
        )
        .unwrap();
    }

    fn event(data: &Path, session: &str, kind: &str, payload: Value) {
        append(
            data,
            NewEvent {
                id: format!("{kind}:{session}"),
                session: session.into(),
                run: "r1".into(),
                invocation: String::new(),
                kind: kind.into(),
                payload,
            },
        )
        .unwrap();
    }

    fn git(dir: &Path, args: &[&str]) {
        let out = std::process::Command::new("git").current_dir(dir).args(args).output().unwrap();
        assert!(out.status.success(), "{args:?}: {}", String::from_utf8_lossy(&out.stderr));
    }

    const COMMANDS: &[&str] = &[
        "agent_events_list",
        "agent_events_runs",
        "agent_events_run",
        "tool_activity_diff",
        "agent_run_list_dir",
        "agent_run_read_file",
    ];

    fn args(id: &str) -> Value {
        json!({ "id": id, "session": id, "run": "r1", "call": "c1", "rel": "" })
    }

    #[test]
    fn the_events_of_a_session_are_listed_and_stepped_through() {
        let f = fixture();
        thread(&f.data, "s1", json!({ "folder": f.work.join("app") }));
        event(&f.data, "s1", "run.started", json!({ "model": "m" }));
        event(&f.data, "s1", "tool.succeeded", json!({ "call": "c1", "tool": "read" }));
        event(&f.data, "s1", "run.ended", json!({ "stoppedBy": "done" }));

        let page = f.agent.call("agent_events_list", &json!({ "session": "s1", "afterSeq": 1 })).unwrap();
        let kinds: Vec<&str> =
            page["events"].as_array().unwrap().iter().map(|e| e["kind"].as_str().unwrap()).collect();
        assert_eq!(kinds, ["tool.succeeded", "run.ended"]);
        assert_eq!((page["lastSeq"].as_u64(), page["truncated"].as_bool()), (Some(3), Some(false)));

        let runs = f.agent.call("agent_events_runs", &json!({ "session": "s1" })).unwrap();
        assert_eq!((runs[0]["run"].as_str(), runs[0]["stoppedBy"].as_str()), (Some("r1"), Some("done")));
        let run = f.agent.call("agent_events_run", &json!({ "session": "s1", "run": "r1" })).unwrap();
        assert_eq!(run["events"].as_array().unwrap().len(), 3);
        // The page reads a refusal by its kind and message.
        let gone = f.agent.call("agent_events_run", &json!({ "session": "s1", "run": "r9" })).unwrap_err();
        assert_eq!(gone.body["kind"], "not_found");
        assert!(gone.body["message"].as_str().unwrap().contains("r9"));
    }

    #[test]
    fn a_session_with_nothing_recorded_is_empty_not_an_error() {
        let f = fixture();
        thread(&f.data, "s1", json!({ "folder": f.work.join("app") }));
        let page = f.agent.call("agent_events_list", &json!({ "session": "s1" })).unwrap();
        assert_eq!(page["events"], json!([]));
        assert_eq!(f.agent.call("tool_activity_diff", &args("s1")).unwrap(), Value::Null);
    }

    #[test]
    fn a_session_outside_the_roots_answers_nothing() {
        let f = fixture();
        thread(&f.data, "chat", json!({}));
        thread(&f.data, "elsewhere", json!({ "folder": f.data.join("threads") }));
        event(&f.data, "elsewhere", "run.started", json!({}));
        for command in COMMANDS {
            assert!(handles(command), "{command}");
            assert_eq!(f.agent.call(command, &args("elsewhere")).unwrap_err().status, 403, "{command}");
            assert_eq!(f.agent.call(command, &args("chat")).unwrap_err().status, 403, "{command}");
            assert_eq!(f.agent.call(command, &args("nope")).unwrap_err().status, 404, "{command}");
            assert_eq!(f.agent.call(command, &args("../../x")).unwrap_err().status, 400, "{command}");
        }
    }

    #[test]
    fn files_are_read_in_the_sessions_folder_and_nowhere_else() {
        let f = fixture();
        thread(&f.data, "s1", json!({ "folder": f.work.join("app") }));
        let list = f.agent.call("agent_run_list_dir", &json!({ "id": "s1", "rel": "src" })).unwrap();
        assert_eq!(list["entries"][0]["relPath"], "src/main.py");
        // A folder the request names is not a folder it may read.
        let named = json!({ "id": "s1", "rel": "", "root": f.data, "folder": f.data });
        let root = f.agent.call("agent_run_list_dir", &named).unwrap();
        assert_eq!(root["entries"][0]["name"], "src");

        let read = |rel: &str| {
            f.agent.call("agent_run_read_file", &json!({ "id": "s1", "rel": rel, "allowSensitive": true }))
        };
        assert_eq!(read("src/main.py").unwrap()["content"], "print(1)\n");
        for rel in ["../beside.txt", "src/../../beside.txt", "/etc/passwd", "C:/Windows/win.ini"] {
            assert_eq!(read(rel).unwrap_err().status, 400, "{rel}");
        }
        // A credentials file stays closed, whatever the request asks for.
        let env = read(".env").unwrap_err();
        assert!(env.body.as_str().unwrap().starts_with("SENSITIVE:"), "{:?}", env.body);
    }

    #[test]
    fn a_session_with_its_own_checkout_shows_that_checkout() {
        let f = fixture();
        let app = f.work.join("app");
        git(&app, &["init", "-q", "-b", "main"]);
        git(&app, &["add", "src"]);
        git(&app, &["-c", "user.name=t", "-c", "user.email=t@t", "commit", "-qm", "init"]);
        let folder = app.canonicalize().unwrap();
        let roots = [f.work.canonicalize().unwrap()];
        let record = wt::create(&f.data, &roots, &folder, "s1", "T", None).unwrap();
        std::fs::write(Path::new(&record.path).join("src/new.py"), "print(2)\n").unwrap();
        thread(&f.data, "s1", json!({ "folder": folder, wt::KEY: wt::record_json(&record) }));

        let list = f.agent.call("agent_run_list_dir", &json!({ "id": "s1", "rel": "src" })).unwrap();
        let names: Vec<&str> =
            list["entries"].as_array().unwrap().iter().map(|e| e["name"].as_str().unwrap()).collect();
        assert_eq!(names, ["main.py", "new.py"]);
        let file = f.agent.call("agent_run_read_file", &json!({ "id": "s1", "rel": "src/new.py" })).unwrap();
        assert_eq!(file["content"], "print(2)\n");

        // A record naming a folder its repository does not list is refused.
        let mut forged = record.clone();
        forged.path = f.data.join("threads").to_string_lossy().into_owned();
        thread(&f.data, "s2", json!({ "folder": folder, wt::KEY: wt::record_json(&forged) }));
        let err = f.agent.call("agent_run_list_dir", &json!({ "id": "s2", "rel": "" })).unwrap_err();
        assert_eq!(err.status, 403);
    }
}
