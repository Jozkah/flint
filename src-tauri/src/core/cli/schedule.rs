//! `flint cli schedule`: list scheduled tasks, run one now, read its history,
//! and the hidden `run-spec` a supervisor starts for each run.
//!
//! A scheduled run has nobody watching. The child therefore:
//! * runs the task's frozen allow-list and nothing else (`allowed_tools`);
//! * has the auto-mode classifier forced on (`FLINT_UNATTENDED_RUN`);
//! * answers every permission prompt with a deny, writes the prompt into the
//!   run's "blocked on" lines, and tells `needs.attention` listeners that a run
//!   is waiting -- never what it was working on;
//! * edits only inside a fresh worktree on its own branch, and only when the
//!   task asked for that; otherwise nothing that changes the folder is ever
//!   approved;
//! * stops at the turn, token and wall-clock budgets the task was saved with.
//!
//! The quota and spend ceilings the loop already enforces apply as for any run.

use std::path::{Path, PathBuf};
use std::time::Duration;

use tauri_plugin_agent_tools::harness_error::{ErrorKind, HarnessError, Stage};
use tauri_plugin_agent_tools::tools::gate::PermissionDecision;
use tokio::sync::mpsc;

use super::providers::ProviderOverrides;
use super::{agent_dir_for, cli_save_thread, completion_text, prepare_agent_run, PreparedRun, SessionFlags};
use crate::core::agent::events::StreamEvent;
use crate::core::agent::notify::{self, Moment, Notification};
use crate::core::agent::r#loop::run_orchestration_streamed;
use crate::core::schedule::runner::{self, Ending, Observer, SupervisorLauncher};
use crate::core::schedule::spec::{OnBlock, WriteMode};
use crate::core::schedule::store::{now_ms, RunRecord, RunStatus, Store, Trigger};

pub(super) fn invalid(message: impl Into<String>) -> HarnessError {
    HarnessError::new(ErrorKind::InvalidInput, message).at(Stage::Startup)
}

/// Why a task set to edit in a worktree cannot have one, or `None` when it can
/// (or does not need one). A worktree needs a git repository; without one the
/// run would edit the project folder itself with its writes auto-approved.
pub(super) fn worktree_unavailable(task: &crate::core::schedule::spec::Task) -> Option<String> {
    (task.policy.write == WriteMode::Worktree
        && crate::core::agent::git::repo_root(Path::new(&task.project)).is_none())
    .then(|| {
        format!(
            "'{}' is not a git repository, and this task edits in a worktree; \
             use --write read-only or point --project at a repository",
            task.project
        )
    })
}

/// The automation that owns a scheduled task, if any. An automation keeps its
/// task in the schedule store as `auto-<id>` and rewrites it from its own
/// definition; changing the task directly would leave a policy that no longer
/// matches `automation show`, so those tasks change only through the automation.
pub(super) fn owning_automation(task_id: &str) -> Option<&str> {
    task_id.strip_prefix("auto-").filter(|id| !id.is_empty())
}

/// Refuse `action` on a task an automation owns, naming the command to use.
pub(super) fn refuse_automation_task(task_id: &str, action: &str) -> Result<(), HarnessError> {
    match owning_automation(task_id) {
        None => Ok(()),
        // An orphan (its automation is gone) can still be stopped and removed
        // here; nothing else would ever remove it.
        Some(id)
            if matches!(action, "delete" | "disable")
                && matches!(crate::core::automation::AutomationStore::new(&data_folder()).get(id), Ok(None)) =>
        {
            Ok(())
        }
        Some(id) => Err(invalid(format!(
            "'{task_id}' belongs to the automation '{id}', so `schedule {action}` cannot touch it; \
             change it through the automation instead (`flint cli automation run {id}`, \
             `automation add <file>` to update it, `automation remove {id}`)"
        ))),
    }
}

pub(super) fn store_err(e: crate::core::schedule::store::StoreError) -> HarnessError {
    HarnessError::new(ErrorKind::Io, e.message).at(Stage::Startup)
}

/// Environment a `schedule tick --data D` or `schedule run-spec --spec F`
/// process needs, computed from the raw arguments so `main` can apply it before
/// any thread exists. Empty for every other command.
pub fn process_env_for(args: &[String]) -> Vec<(&'static str, String)> {
    let args: Vec<&str> = args.iter().map(String::as_str).take_while(|a| *a != "--").collect();
    let value_of = |from: usize, flag: &str| -> Option<String> {
        let rest = &args[from..];
        let prefix = format!("{flag}=");
        rest.iter().enumerate().find_map(|(i, a)| {
            if *a == flag {
                rest.get(i + 1).filter(|v| !v.starts_with('-')).map(|v| v.to_string())
            } else {
                a.strip_prefix(prefix.as_str()).map(str::to_string)
            }
        })
    };
    let Some(at) = args.windows(2).position(|w| w[0] == "schedule" && matches!(w[1], "tick" | "run-spec")) else {
        return Vec::new();
    };
    let from = at + 2;
    if args[at + 1] == "tick" {
        return value_of(from, "--data").map(|d| vec![("JAN_DATA_FOLDER", d)]).unwrap_or_default();
    }
    let mut out = vec![(crate::core::agent::auto_mode::UNATTENDED_ENV, "1".to_string())];
    if let Some(file) = value_of(from, "--spec") {
        if let Ok(spec) = runner::read_spec(Path::new(&file)) {
            out.push(("JAN_DATA_FOLDER", spec.data_folder));
        }
    }
    out
}

pub(super) fn data_folder() -> PathBuf {
    crate::core::app::commands::resolve_jan_data_folder()
}

pub(super) fn stamp(ms: u64) -> String {
    chrono::DateTime::from_timestamp_millis(ms as i64)
        .map(|t| t.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_else(|| "-".to_string())
}

/// When `task` fires next, for a listing: `-` when it is disabled (it will
/// not fire at all) or never fires again.
pub(super) fn next_label(task: &crate::core::schedule::spec::Task, now: chrono::DateTime<chrono::Utc>) -> String {
    if !task.enabled {
        return "-".to_string();
    }
    if task.schedule.is_webhook() {
        return "on webhook".to_string();
    }
    task.next_fires(now, 1)
        .ok()
        .and_then(|f| f.first().copied())
        .map(|f| stamp(f.timestamp_millis() as u64))
        .unwrap_or_else(|| "-".to_string())
}

/// `flint cli schedule list`
pub fn list(json: bool) -> Result<(), HarnessError> {
    let store = Store::new(&data_folder());
    let tasks = store.load_tasks().map_err(store_err)?;
    if json {
        let shown: Vec<_> = tasks.iter().map(super::schedule_manage::listing_copy).collect();
        println!("{}", serde_json::to_string_pretty(&shown).unwrap_or_default());
        return Ok(());
    }
    if tasks.is_empty() {
        println!("No scheduled tasks. Create one in Settings > Schedules.");
        return Ok(());
    }
    let now = chrono::Utc::now();
    for t in tasks {
        let next = next_label(&t, now);
        println!(
            "{}  {:<8}  next {}  {}",
            t.id,
            if t.enabled { "enabled" } else { "disabled" },
            next,
            t.name
        );
    }
    Ok(())
}

/// `flint cli schedule tick`: what the app's 30-second driver does, once. The
/// OS-scheduler entry runs this. It takes the same tick lock as the app, so
/// when the app is open and ticking too, whichever gets the lock starts the
/// run and the other does nothing.
///
/// `--data` has already been applied to `JAN_DATA_FOLDER` by `process_env_for`
/// in `main`, before any thread existed; this never touches the environment.
pub fn tick(_data: Option<&str>, json: bool) -> Result<(), HarnessError> {
    let data = data_folder();
    let store = Store::new(&data);
    let report = runner::tick(&store, &data, &SupervisorLauncher, chrono::Utc::now());
    if json {
        println!(
            "{}",
            serde_json::json!({
                "started": report.started.iter().map(|r| &r.id).collect::<Vec<_>>(),
                "skipped": report.skipped.len(),
                "lockedOut": report.locked_out,
                "errors": report.errors,
            })
        );
    } else if report.locked_out {
        println!("Another process is ticking; nothing to do.");
    } else {
        println!("{} started, {} skipped", report.started.len(), report.skipped.len());
        for e in &report.errors {
            eprintln!("{e}");
        }
    }
    if report.errors.is_empty() {
        Ok(())
    } else {
        Err(HarnessError::new(ErrorKind::Io, report.errors.join("; ")).at(Stage::Startup))
    }
}

/// `flint cli schedule runs <id>`
pub fn runs(task_id: &str, limit: usize, json: bool) -> Result<(), HarnessError> {
    let store = Store::new(&data_folder());
    let runs = store.list_runs(task_id, limit).map_err(store_err)?;
    if json {
        println!("{}", serde_json::to_string_pretty(&runs).unwrap_or_default());
        return Ok(());
    }
    if runs.is_empty() {
        println!("No runs yet.");
    }
    for r in runs {
        println!(
            "{}  {}  {:?}  turns {}  tokens {}  {}",
            r.id,
            stamp(r.started_at_ms),
            r.status,
            r.spend.turns,
            r.spend.input_tokens + r.spend.output_tokens,
            if r.blocked_on.is_empty() { String::new() } else { format!("blocked on {}", r.blocked_on.join("; ")) }
        );
    }
    Ok(())
}

/// `flint cli schedule run <id>`: start a run now, detached. With `wait`, stay
/// until it ends and report how.
pub async fn run_now(task_id: &str, wait: bool) -> Result<(), HarnessError> {
    refuse_automation_task(task_id, "run")?;
    let task = Store::new(&data_folder())
        .get_task(task_id)
        .map_err(store_err)?
        .ok_or_else(|| HarnessError::new(ErrorKind::NotFound, format!("no scheduled task '{task_id}'")).at(Stage::Startup))?;
    if task.schedule.is_webhook() {
        return Err(invalid("a task that runs on a webhook starts when its URL is called"));
    }
    run_task(task, wait).await
}

/// Start a run of `task` now (it need not be in the task list: an automation
/// compiles to one), and with `wait` stay until it ends.
pub async fn run_task(task: crate::core::schedule::spec::Task, wait: bool) -> Result<(), HarnessError> {
    let task_id = task.id.as_str();
    let data = data_folder();
    let store = Store::new(&data);
    let record = runner::start_run(&store, &data, &SupervisorLauncher, &task, Trigger::Manual, chrono::Utc::now())
        .map_err(store_err)?;
    println!("{}", record.id);
    if record.status == RunStatus::Skipped {
        return Err(HarnessError::new(ErrorKind::InvalidInput, record.error.unwrap_or_default()).at(Stage::Startup));
    }
    if !wait {
        return Ok(());
    }
    loop {
        tokio::time::sleep(Duration::from_millis(500)).await;
        runner::settle(&store, &data);
        if let Some(r) = store.get_run(task_id, &record.id).map_err(store_err)? {
            if r.status.is_ended() {
                println!("{:?}", r.status);
                if let Some(s) = r.summary {
                    println!("{s}");
                }
                for b in r.blocked_on {
                    println!("blocked on: {b}");
                }
                return match r.status {
                    RunStatus::Succeeded => Ok(()),
                    _ => Err(HarnessError::new(ErrorKind::ChildFailed, r.error.unwrap_or_else(|| "the run did not succeed".into()))
                        .at(Stage::Child)),
                };
            }
        }
    }
}

/// `flint cli schedule run-spec --spec <file>`: one run, as a supervisor starts
/// it. Always writes its ending into the run record, whatever happened.
pub async fn run_spec(spec_file: &Path) -> Result<(), HarnessError> {
    let spec = runner::read_spec(spec_file).map_err(invalid)?;
    // The data folder and the unattended flag were set by `process_env_for`
    // in `main`, before the runtime existed. Mutating the environment here,
    // under running threads, is not sound.
    let data = PathBuf::from(&spec.data_folder);
    let store = Store::new(&data);
    let mut record = store
        .get_run(&spec.task.id, &spec.run_id)
        .map_err(store_err)?
        .ok_or_else(|| HarnessError::new(ErrorKind::NotFound, "this run has no record").at(Stage::Startup))?;

    let mut obs = Observer::new(spec.task.on_block);
    let ending = execute(&spec, &store, &mut record, &mut obs).await;
    runner::finish(&mut record, &obs, ending, now_ms());
    store.update_run(&record).map_err(store_err)?;
    let _ = std::fs::remove_file(spec_file);

    // Who asked to be told hears how it ended, and nothing of what it did.
    let root = PathBuf::from(&spec.task.project);
    if let Ok(cfg) = crate::core::agent::project::load_agent_config(&root) {
        if let Ok(Some(n)) = notify::check(&cfg.notify) {
            let session = record.session_id.clone().unwrap_or_default();
            let note = Notification::new(Moment::RunEnded, &session, None, runner::notification_line(record.status));
            for outcome in notify::deliver(&n, &note, &root, Moment::RunEnded).await {
                if let notify::Delivered::Failed(why) = outcome {
                    log::warn!("notify: {why}");
                }
            }
        }
    }
    match record.status {
        RunStatus::Succeeded => Ok(()),
        _ => Err(HarnessError::new(ErrorKind::ChildFailed, record.error.clone().unwrap_or_else(|| "the run did not succeed".into()))
            .at(Stage::Child)),
    }
}

async fn execute(
    spec: &runner::RunSpec,
    store: &Store,
    record: &mut RunRecord,
    obs: &mut Observer,
) -> Ending {
    let task = &spec.task;
    let worktree = task.policy.write == WriteMode::Worktree;
    if let Some(why) = worktree_unavailable(task) {
        return Ending::Failed(why);
    }
    let flags = SessionFlags {
        // Writes are approved only inside a worktree of their own; a read-only
        // task approves nothing, so its write and shell prompts are denied.
        auto_approve: worktree,
        require_model: true,
        worktree: Some(worktree),
        profile: task.profile.clone(),
        max_turns: Some(u64::from(task.budgets.max_turns)),
        max_budget_usd: task.budgets.max_cost_usd,
        max_session_tokens: Some(task.budgets.max_tokens),
        ..Default::default()
    };
    let prepared = prepare_agent_run(
        &task.project,
        &task.prompt,
        Some(task.model.clone()),
        false,
        ProviderOverrides::default(),
        flags,
        None,
    );
    let PreparedRun { args, mut body, permission_requests, mcp_task, persist, .. } = match prepared {
        Ok(p) => p,
        Err(e) => return Ending::Failed(runner::explain_setup_failure(&e, task.budgets.max_cost_usd)),
    };
    // Writes are auto-approved only because they land in a worktree. If none
    // was made (git failed, or the folder stopped being a repository), the run
    // would write straight into the project folder: refuse instead.
    if worktree && persist.workspace.is_none() {
        if let Some(t) = mcp_task {
            t.abort();
        }
        return Ending::Failed(format!(
            "no worktree could be created in '{}', and this task edits in a worktree; nothing was run",
            task.project
        ));
    }
    body["allowed_tools"] = serde_json::json!(task.policy.allow_tools);
    let session_id = persist.thread_id.clone().unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    record.session_id = Some(session_id.clone());
    record.branch = persist.workspace.as_ref().map(|w| w.branch.clone());
    let _ = store.update_run(record);

    if let Some(task) = mcp_task {
        let _ = task.await;
    }

    let notify_cfg = crate::core::agent::project::load_agent_config(Path::new(&task.project))
        .ok()
        .and_then(|cfg| notify::check(&cfg.notify).ok().flatten());
    let (tx, mut rx) = mpsc::unbounded_channel::<StreamEvent>();
    let stop = std::sync::Arc::new(tokio::sync::Notify::new());
    let stop_for_drain = stop.clone();
    let on_block = task.on_block;
    let project_root = PathBuf::from(&task.project);
    let session_for_notify = session_id.clone();
    let registry = permission_requests.clone();
    let drain = tokio::spawn(async move {
        let mut observer = Observer::new(on_block);
        let mut conversation: Option<Vec<serde_json::Value>> = None;
        let mut held = Vec::new();
        while let Some(ev) = rx.recv().await {
            observer.observe(&ev);
            match &ev {
                StreamEvent::MessagesUpdated { messages } => conversation = Some(messages.clone()),
                // The spend pause and the check-in after many unasked calls ask
                // whether to go on; nobody attached means the run goes on
                // exactly as it would with no pause set.
                StreamEvent::PermissionRequest { request_id, tool_name, reason, .. }
                    if tool_name == "spend_pause"
                        || crate::core::agent::r#loop::is_check_in(reason.as_deref()) =>
                {
                    if let Some(sender) = registry.lock().await.remove(request_id) {
                        let _ = sender.send(PermissionDecision::AllowOnce);
                    }
                }
                StreamEvent::PermissionRequest { request_id, tool_name, capability, path, command, .. } => {
                    eprintln!("(scheduled run: {tool_name} needs approval and nobody is attached; denied)");
                    let end = observer.blocked(tool_name, capability, path.as_deref(), command.as_deref());
                    let sender = registry.lock().await.remove(request_id);
                    if end {
                        // The run ends here, so the prompt is never answered:
                        // the stop is signalled first and the loop is left
                        // waiting on it. Answering "deny" would let the loop
                        // go on to its next provider request while the stop
                        // was still being delivered (the notification below
                        // can take seconds), which is the request on_block=end
                        // exists to prevent. The sender is kept, not dropped,
                        // because a dropped one reads as an answer too.
                        stop_for_drain.notify_one();
                        held.extend(sender);
                    } else if let Some(sender) = sender {
                        let decision = crate::core::agent::r#loop::answer_unattended(request_id, None);
                        let _ = sender.send(decision);
                    }
                    if let Some(n) = notify_cfg.as_ref() {
                        let note = Notification::new(
                            Moment::NeedsAttention,
                            &session_for_notify,
                            None,
                            format!("a scheduled run was blocked on a {tool_name} call"),
                        );
                        let _ = notify::deliver(n, &note, &project_root, Moment::NeedsAttention).await;
                    }
                }
                _ => {}
            }
        }
        drop(held);
        (observer, conversation)
    });

    let wall = Duration::from_secs(task.budgets.max_wall_clock_secs);
    enum Stopped {
        Done(Result<serde_json::Value, HarnessError>),
        TimedOut,
        Blocked,
    }
    let outcome = {
        let run = run_orchestration_streamed(&tx, &body, &args);
        tokio::select! {
            r = run => Stopped::Done(r),
            _ = tokio::time::sleep(wall) => Stopped::TimedOut,
            _ = stop.notified() => Stopped::Blocked,
        }
    };
    drop(tx);
    // Dropping the run future stops what it was awaiting, not the shell
    // commands it had started: a `sleep` or a build would outlive the stop.
    // This process exists only for this run, so everything under it is the
    // run's. Every ending, not only the stopped ones: a command the model
    // backgrounded must not outlive a run that finished either.
    let reaped = tauri_plugin_agent_tools::tools::proc::kill_descendants(std::process::id());
    if reaped > 0 {
        eprintln!("(scheduled run: stopped {reaped} process(es) the run had left behind)");
    }
    let (observed, conversation) = drain.await.unwrap_or_else(|_| (Observer::new(OnBlock::Continue), None));
    *obs = observed;

    // Keep the transcript whatever the ending: a run that stopped at a limit
    // is the one somebody most wants to read.
    let history = conversation.filter(|m| !m.is_empty());
    if let Some(messages) = history {
        let mut messages = messages;
        if let Stopped::Done(Ok(completion)) = &outcome {
            if let Some(text) = completion_text(completion) {
                let last_is_it = messages
                    .last()
                    .and_then(|m| m.get("content"))
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|c| c == text);
                if !last_is_it {
                    messages.push(serde_json::json!({ "role": "assistant", "content": text }));
                }
            }
        }
        if let Err(e) = cli_save_thread(&agent_dir_for(Path::new(&task.project)), Some(&session_id), &persist.model, &messages, None) {
            eprintln!("(could not save the transcript: {e})");
        }
        // And a copy in the app's own thread store, so the run history can open
        // it as an ordinary conversation.
        save_app_copy(&PathBuf::from(&spec.data_folder), &session_id, &persist.model, &messages, spec, record);
    }
    let _ = tauri_plugin_agent_tools::workspace::remove_scratch_dir(&session_id).await;

    match outcome {
        Stopped::Done(Ok(completion)) => match runner::cost_stop(&completion, task.budgets.max_cost_usd) {
            Some(why) => Ending::BudgetStopped(why, completion_text(&completion)),
            None => Ending::Answered(completion_text(&completion).unwrap_or_default()),
        },
        Stopped::Done(Err(e)) if e.kind() == ErrorKind::BudgetExhausted => Ending::BudgetStopped(e.message().to_string(), None),
        Stopped::Done(Err(e)) => Ending::Failed(e.message().to_string()),
        Stopped::TimedOut => Ending::WallClock,
        Stopped::Blocked => Ending::Blocked,
    }
}

/// Save the transcript where the app lists conversations, titled for the task
/// and marked as scheduled so it can be told from a chat.
fn save_app_copy(
    data: &Path,
    session_id: &str,
    model: &str,
    messages: &[serde_json::Value],
    spec: &runner::RunSpec,
    record: &RunRecord,
) {
    let when = chrono::DateTime::from_timestamp_millis(record.started_at_ms as i64)
        .map(|t| t.with_timezone(&chrono::Local).format("%Y-%m-%d %H:%M").to_string())
        .unwrap_or_default();
    let metadata = serde_json::json!({
        "scheduled": { "taskId": spec.task.id, "runId": spec.run_id },
    });
    if let Err(e) = cli_save_thread(data, Some(session_id), model, messages, Some(metadata)) {
        eprintln!("(could not save the transcript for the app: {e})");
        return;
    }
    let path = crate::core::threads::utils::get_thread_metadata_path(data, session_id);
    let Ok(text) = std::fs::read_to_string(&path) else { return };
    let Ok(mut thread) = serde_json::from_str::<serde_json::Value>(&text) else { return };
    thread["title"] = serde_json::json!(format!("{} - {when}", spec.task.name));
    let _ = crate::core::threads::helpers::update_thread_metadata(data, session_id, &thread);
}

#[cfg(test)]
mod env_tests {
    use super::*;

    fn a(v: &[&str]) -> Vec<String> {
        v.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn tick_data_flag_becomes_data_folder_env() {
        assert_eq!(
            process_env_for(&a(&["cli", "schedule", "tick", "--data", "D"])),
            vec![("JAN_DATA_FOLDER", "D".to_string())]
        );
        assert_eq!(
            process_env_for(&a(&["cli", "schedule", "tick", "--data=E"])),
            vec![("JAN_DATA_FOLDER", "E".to_string())]
        );
    }

    #[test]
    fn run_spec_child_is_marked_unattended() {
        let env = process_env_for(&a(&["cli", "schedule", "run-spec", "--spec", "no-such-file.json"]));
        assert_eq!(env, vec![(crate::core::agent::auto_mode::UNATTENDED_ENV, "1".to_string())]);
    }

    #[test]
    fn other_commands_set_nothing() {
        assert!(process_env_for(&a(&["cli", "schedule", "list"])).is_empty());
        assert!(process_env_for(&a(&["agent", "run", "--", "schedule", "tick", "--data", "D"])).is_empty());
    }

    #[test]
    fn run_spec_source_never_mutates_env() {
        let src = include_str!("schedule.rs");
        let body = src.split("pub async fn run_spec").nth(1).unwrap().split("async fn execute").next().unwrap();
        assert!(!body.contains("set_var"));
    }
}
