//! `flint cli schedule add | edit | delete | enable | disable | preview |
//! cancel | tools | time-zones | os`: the Settings > Schedules page, from the
//! terminal. Validation, next-fire maths and every file write live in
//! `core::schedule`, shared with the desktop commands.

use tauri_plugin_agent_tools::harness_error::{ErrorKind, HarnessError, Stage};

use super::schedule::{data_folder, invalid, refuse_automation_task, stamp, store_err};
use crate::core::schedule::runner;
use crate::core::schedule::spec::{
    new_task_id, parse_timezone, Budgets, CatchUp, OnBlock, Policy, Schedule, Task, TimeOfDay, WriteMode,
};
use crate::core::schedule::store::Store;

/// What `schedule add` and `schedule edit` take. Every field is optional on an
/// edit; `add` requires the ones a task cannot do without.
#[derive(Debug, Default, Clone)]
pub struct TaskInput {
    pub name: Option<String>,
    pub prompt: Option<String>,
    pub model: Option<String>,
    pub project: Option<String>,
    pub timezone: Option<String>,
    pub profile: Option<String>,
    pub daily: Option<String>,
    pub weekdays: Option<String>,
    pub weekly: Option<String>,
    pub cron: Option<String>,
    pub allow_tools: Vec<String>,
    pub write: Option<WriteMode>,
    pub on_block: Option<OnBlock>,
    pub catch_up: Option<CatchUp>,
    pub max_turns: Option<u32>,
    pub max_tokens: Option<u64>,
    pub max_wall_clock_secs: Option<u64>,
    pub max_cost_usd: Option<f64>,
    pub disabled: bool,
}

const DAY_NAMES: [&str; 7] = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"];

fn parse_times(text: &str) -> Result<Vec<TimeOfDay>, HarnessError> {
    text.split(',')
        .map(|t| {
            TimeOfDay::parse(t)
                .ok_or_else(|| invalid(format!("'{}' is not a time of day (use HH:MM, 24-hour)", t.trim())))
        })
        .collect()
}

fn parse_days(text: &str) -> Result<Vec<u8>, HarnessError> {
    text.split(',')
        .map(|d| {
            let d = d.trim().to_ascii_lowercase();
            if let Ok(n) = d.parse::<u8>() {
                return (n <= 6)
                    .then_some(n)
                    .ok_or_else(|| invalid("days are 0 (Sunday) to 6 (Saturday)"));
            }
            DAY_NAMES
                .iter()
                .position(|n| d.starts_with(n))
                .map(|i| i as u8)
                .ok_or_else(|| invalid(format!("'{d}' is not a day of the week")))
        })
        .collect()
}

/// The schedule the flags name, if any. `--weekly` reads `mon,wed@09:00,17:00`.
fn parse_schedule(input: &TaskInput) -> Result<Option<Schedule>, HarnessError> {
    let given = [&input.daily, &input.weekdays, &input.weekly, &input.cron]
        .iter()
        .filter(|v| v.is_some())
        .count();
    if given > 1 {
        return Err(invalid("choose one of --daily, --weekdays, --weekly or --cron"));
    }
    if let Some(t) = &input.daily {
        return Ok(Some(Schedule::Daily { times: parse_times(t)? }));
    }
    if let Some(t) = &input.weekdays {
        return Ok(Some(Schedule::Weekdays { times: parse_times(t)? }));
    }
    if let Some(w) = &input.weekly {
        let (days, times) = w
            .split_once('@')
            .ok_or_else(|| invalid("--weekly reads DAYS@TIMES, e.g. mon,wed@09:00"))?;
        return Ok(Some(Schedule::Weekly { days: parse_days(days)?, times: parse_times(times)? }));
    }
    Ok(input.cron.as_ref().map(|expr| Schedule::Cron { expr: expr.clone() }))
}

/// The zone a new task defaults to: `TZ` when it names a real one, else the
/// machine's own zone. A task always stores its zone, so this is only the
/// default for `schedule add` and `schedule preview`. When neither is known the
/// answer is an error, not UTC: a daily 09:00 task that silently fires at 09:00
/// UTC is a task that runs at the wrong hour.
fn default_timezone() -> Result<String, HarnessError> {
    pick_timezone(std::env::var("TZ").ok(), || iana_time_zone::get_timezone().ok()).map_err(invalid)
}

fn pick_timezone(tz_env: Option<String>, detect: impl FnOnce() -> Option<String>) -> Result<String, String> {
    let valid = |z: &String| parse_timezone(z).is_ok();
    tz_env
        .map(|z| z.trim().to_string())
        .filter(valid)
        .or_else(|| detect().map(|z| z.trim().to_string()).filter(valid))
        .ok_or_else(|| "could not tell this machine's time zone; pass --timezone (for example Europe/Berlin)".to_string())
}

fn apply_input(task: &mut Task, input: &TaskInput) -> Result<(), HarnessError> {
    if let Some(v) = &input.name {
        task.name = v.clone();
    }
    if let Some(v) = &input.prompt {
        task.prompt = v.clone();
    }
    if let Some(v) = &input.model {
        task.model = v.clone();
    }
    if let Some(v) = &input.project {
        let path = std::fs::canonicalize(v).map_err(|e| invalid(format!("project folder '{v}': {e}")))?;
        let text = path.to_string_lossy().to_string();
        // canonicalize on Windows yields a verbatim path; keep the plain one.
        // `\\?\UNC\srv\sh` must become `\\srv\sh`, not `UNC\srv\sh`.
        task.project = super::pathnorm::strip_verbatim(&text);
    }
    if let Some(v) = &input.timezone {
        task.timezone = v.clone();
    }
    if let Some(v) = &input.profile {
        task.profile = if v.is_empty() { None } else { Some(v.clone()) };
    }
    if let Some(s) = parse_schedule(input)? {
        task.schedule = s;
    }
    if !input.allow_tools.is_empty() {
        // The names given here must be real built-ins, as an automation's
        // are; a typo would otherwise be saved and only show up as a run
        // that could not do its work.
        for t in &input.allow_tools {
            if !tauri_plugin_agent_tools::tools::BUILTIN_TOOLS.iter().any(|b| b.name == t.as_str()) {
                return Err(invalid(format!(
                    "'{t}' is not a built-in tool (see `flint cli schedule tools`)"
                )));
            }
        }
        task.policy.allow_tools = input.allow_tools.clone();
    }
    if let Some(w) = input.write {
        task.policy.write = w;
    }
    if let Some(v) = input.on_block {
        task.on_block = v;
    }
    if let Some(v) = input.catch_up {
        task.catch_up = v;
    }
    if let Some(v) = input.max_turns {
        task.budgets.max_turns = v;
    }
    if let Some(v) = input.max_tokens {
        task.budgets.max_tokens = v;
    }
    if let Some(v) = input.max_wall_clock_secs {
        task.budgets.max_wall_clock_secs = v;
    }
    if let Some(v) = input.max_cost_usd {
        task.budgets.max_cost_usd = Some(v);
    }
    if input.disabled {
        task.enabled = false;
    }
    if let Some(why) = super::schedule::worktree_unavailable(task) {
        return Err(invalid(why));
    }
    // Validated here so a bad value (a cron minute out of range, a zero
    // limit) is reported as invalid input, not as a storage failure.
    task.validate().map_err(|e| invalid(e.message))?;
    Ok(())
}

fn not_found(id: &str) -> HarnessError {
    HarnessError::new(ErrorKind::NotFound, format!("no scheduled task '{id}'")).at(Stage::Startup)
}

/// A token as a listing shows it: enough to tell two apart, not enough to call.
fn mask_token(token: &str) -> String {
    format!("{}...", token.chars().take(4).collect::<String>())
}

/// The copy of a task a listing may print: no signature secret, a masked
/// webhook token. `flint cli schedule webhook <id> --show-url` prints the path.
pub fn listing_copy(task: &Task) -> Task {
    let mut out = task.redacted();
    if let Some(w) = out.webhook.as_mut() {
        w.token = mask_token(&w.token);
    }
    out
}

fn print_task(task: &Task, json: bool) {
    if json {
        println!("{}", serde_json::to_string_pretty(&listing_copy(task)).unwrap_or_default());
        return;
    }
    let next = super::schedule::next_label(task, chrono::Utc::now());
    println!(
        "{}  {}  next {}  {}",
        task.id,
        if task.enabled { "enabled" } else { "disabled" },
        next,
        task.name
    );
    println!("timezone: {}", task.timezone);
}

/// One line per task, for the TUI's `/schedule` and anything else that cannot
/// print to stdout.
pub fn summary_lines() -> Result<Vec<String>, String> {
    let store = Store::new(&data_folder());
    let tasks = store.load_tasks().map_err(|e| e.message)?;
    let now = chrono::Utc::now();
    Ok(tasks
        .iter()
        .map(|t| {
            let next = super::schedule::next_label(t, now);
            format!("{}  {}  next {}  {}", t.id, if t.enabled { "on " } else { "off" }, next, t.name)
        })
        .collect())
}

/// Start a run now, detached. Returns the run id.
pub fn start_now(id: &str) -> Result<String, String> {
    use crate::core::schedule::runner::{start_run, SupervisorLauncher};
    use crate::core::schedule::store::Trigger;
    refuse_automation_task(id, "run").map_err(|e| e.message().to_string())?;
    let data = data_folder();
    let store = Store::new(&data);
    let task = store
        .get_task(id)
        .map_err(|e| e.message)?
        .ok_or_else(|| format!("no scheduled task '{id}'"))?;
    if task.schedule.is_webhook() {
        return Err("a task that runs on a webhook starts when its URL is called".to_string());
    }
    let record = start_run(&store, &data, &SupervisorLauncher, &task, Trigger::Manual, chrono::Utc::now())
        .map_err(|e| e.message)?;
    Ok(record.id)
}

/// `flint cli schedule add`
pub fn add(input: TaskInput, json: bool) -> Result<(), HarnessError> {
    let missing = |what: &str| invalid(format!("{what} is required to add a task"));
    let name = input.name.clone().ok_or_else(|| missing("--name"))?;
    let prompt = input.prompt.clone().ok_or_else(|| missing("--prompt"))?;
    let model = input.model.clone().ok_or_else(|| missing("--model"))?;
    if input.allow_tools.is_empty() {
        return Err(invalid("--allow-tool is required (repeat it for each tool the task may use)"));
    }
    if parse_schedule(&input)?.is_none() {
        return Err(invalid("choose when it runs: --daily, --weekdays, --weekly or --cron"));
    }
    let mut task = Task {
        id: new_task_id(),
        name,
        prompt,
        schedule: Schedule::Cron { expr: String::new() },
        timezone: match &input.timezone {
            Some(z) => z.clone(),
            None => default_timezone()?,
        },
        model,
        project: String::new(),
        profile: None,
        policy: Policy { allow_tools: Vec::new(), write: WriteMode::ReadOnly },
        budgets: Budgets { max_turns: 30, max_tokens: 200_000, max_wall_clock_secs: 1800, max_cost_usd: None },
        on_block: OnBlock::Continue,
        catch_up: CatchUp::Once,
        webhook: None,
        enabled: true,
        created_at_ms: 0,
        updated_at_ms: 0,
    };
    let mut input = input;
    if input.project.is_none() {
        input.project = Some(".".to_string());
    }
    apply_input(&mut task, &input)?;
    let saved = Store::new(&data_folder()).save_task(task).map_err(store_err)?;
    print_task(&saved, json);
    Ok(())
}

/// `flint cli schedule edit <id>`
pub fn edit(id: &str, input: TaskInput, json: bool) -> Result<(), HarnessError> {
    refuse_automation_task(id, "edit")?;
    let store = Store::new(&data_folder());
    let mut task = store.get_task(id).map_err(store_err)?.ok_or_else(|| not_found(id))?;
    apply_input(&mut task, &input)?;
    let saved = store.save_task(task).map_err(store_err)?;
    print_task(&saved, json);
    Ok(())
}

/// `flint cli schedule enable|disable <id>`
pub fn set_enabled(id: &str, enabled: bool, json: bool) -> Result<(), HarnessError> {
    refuse_automation_task(id, if enabled { "enable" } else { "disable" })?;
    let task = Store::new(&data_folder()).set_enabled(id, enabled).map_err(store_err)?;
    print_task(&task, json);
    Ok(())
}

/// `flint cli schedule delete <id>`: removes the task and its run history.
pub fn delete(id: &str) -> Result<(), HarnessError> {
    refuse_automation_task(id, "delete")?;
    let removed = Store::new(&data_folder()).delete_task(id).map_err(store_err)?;
    if !removed {
        return Err(not_found(id));
    }
    println!("Deleted {id} and its run history.");
    Ok(())
}

/// `flint cli schedule preview`: the next fire times of a task, or of a
/// schedule given by flags before anything is saved.
pub fn preview(id: Option<&str>, input: TaskInput, count: usize, json: bool) -> Result<(), HarnessError> {
    use chrono::{DateTime, Utc};
    let (schedule, tz_name) = match id {
        Some(id) => {
            let task = Store::new(&data_folder()).get_task(id).map_err(store_err)?.ok_or_else(|| not_found(id))?;
            (task.schedule, task.timezone)
        }
        None => (
            parse_schedule(&input)?
                .ok_or_else(|| invalid("give a task id, or --daily, --weekdays, --weekly or --cron"))?,
            match &input.timezone {
                Some(z) => z.clone(),
                None => default_timezone()?,
            },
        ),
    };
    let tz = parse_timezone(&tz_name).map_err(|e| invalid(e.message))?;
    let exprs = schedule.compile().map_err(|e| invalid(e.message))?;
    const MAX_PREVIEW: usize = 20;
    if count > MAX_PREVIEW {
        eprintln!("(showing the first {MAX_PREVIEW}; --count {count} is more than preview lists)");
    }
    let count = count.clamp(1, MAX_PREVIEW);
    let mut all: Vec<DateTime<Utc>> = Vec::new();
    for e in exprs {
        all.extend(e.next_fires(tz, Utc::now(), count));
    }
    all.sort();
    all.dedup();
    all.truncate(count);
    if all.is_empty() {
        return Err(invalid("this schedule never fires"));
    }
    let cron = schedule.to_cron().unwrap_or_default();
    if json {
        println!("{}", serde_json::json!({ "cron": cron, "timezone": tz_name, "next": all }));
        return Ok(());
    }
    println!("cron: {} ({tz_name}; times below are in your local time)", cron.join(" | "));
    for t in all {
        println!("{}", stamp(t.timestamp_millis() as u64));
    }
    Ok(())
}

/// `flint cli schedule webhook <id> [--rotate] [--show-url]`: a webhook task's
/// URL path. The token is a credential, so it is printed only when asked for
/// (`--show-url`) or just made (`--rotate`).
pub fn webhook(id: &str, rotate: bool, show_url: bool, json: bool) -> Result<(), HarnessError> {
    let store = Store::new(&data_folder());
    let task = if rotate {
        // Rotating changes the task; one an automation owns changes only
        // through it, like every other edit.
        refuse_automation_task(id, "webhook --rotate")?;
        store.rotate_webhook_token(id).map_err(store_err)?
    } else {
        store.get_task(id).map_err(store_err)?.ok_or_else(|| not_found(id))?
    };
    let hook = task
        .webhook
        .as_ref()
        .ok_or_else(|| invalid("that task does not run on a webhook"))?;
    let reveal = rotate || show_url;
    let path = if reveal { hook.path_for(&task.id) } else { format!("/hooks/{}/{}", task.id, mask_token(&hook.token)) };
    let signed = hook.signature.as_ref().is_some_and(|s| !s.secret.is_empty());
    if json {
        println!(
            "{}",
            serde_json::json!({ "id": task.id, "path": path, "signature": signed, "filters": hook.filters.len() })
        );
    } else {
        println!("{path}");
        println!("signature: {}", if signed { "required" } else { "off (anyone with the URL can start a run)" });
        if !reveal {
            println!("(token hidden; add --show-url to print the full path)");
        }
    }
    Ok(())
}

/// `flint cli schedule cancel <id> <run>`: stop a run in flight.
pub fn cancel_run(task_id: &str, run_id: &str) -> Result<(), HarnessError> {
    let data = data_folder();
    let store = Store::new(&data);
    let run = store
        .get_run(task_id, run_id)
        .map_err(store_err)?
        .ok_or_else(|| HarnessError::new(ErrorKind::NotFound, "no such run").at(Stage::Startup))?;
    if run.status.is_ended() {
        println!("That run already ended ({:?}).", run.status);
        return Ok(());
    }
    let Some(job) = run.job_id.as_deref() else {
        return Err(HarnessError::new(ErrorKind::Io, "that run has not started yet; try again in a moment").at(Stage::Startup));
    };
    tauri_plugin_agent_tools::worker::cancel(&data, &runner::owner_for(task_id), job)
        .map_err(|e| HarnessError::new(ErrorKind::Io, e.message().to_string()).at(Stage::Startup))?;
    runner::settle(&store, &data);
    match store.get_run(task_id, run_id).map_err(store_err)? {
        Some(after) if after.status.is_ended() => println!("Cancelled {run_id} ({:?}).", after.status),
        _ => println!("Cancel requested for {run_id}; it is still stopping."),
    }
    Ok(())
}

/// `flint cli schedule tools`: the built-in tools a task can be allowed.
pub fn tools(json: bool) -> Result<(), HarnessError> {
    use tauri_plugin_agent_tools::tools::{Capability, BUILTIN_TOOLS};
    let rows: Vec<(&str, &str)> = BUILTIN_TOOLS
        .iter()
        .map(|t| {
            (
                t.name,
                match t.capability {
                    Capability::Read => "read",
                    Capability::Write => "write",
                    Capability::Exec => "exec",
                    Capability::Net => "net",
                },
            )
        })
        .collect();
    if json {
        let v: Vec<_> = rows.iter().map(|(n, c)| serde_json::json!({ "name": n, "capability": c })).collect();
        println!("{}", serde_json::Value::Array(v));
    } else {
        for (n, c) in rows {
            println!("{c:<6} {n}");
        }
    }
    Ok(())
}

/// `flint cli schedule time-zones`
pub fn time_zones() {
    for tz in chrono_tz::TZ_VARIANTS {
        println!("{}", tz.name());
    }
}

/// `flint cli schedule os status|enable|disable`: the entry that ticks while
/// Flint is closed. `enable` installs it only with `--yes`, after showing what
/// it will write.
pub fn os(action: &str, interval_minutes: Option<u32>, yes: bool, json: bool) -> Result<(), HarnessError> {
    use crate::core::schedule::os_scheduler as osx;
    let io = |m: String| HarnessError::new(ErrorKind::Io, m).at(Stage::Startup);
    let exe = tauri_plugin_agent_tools::worker::supervisor_binary().map_err(|e| io(e.message().to_string()))?;
    let home = dirs::home_dir().ok_or_else(|| io("this user has no home folder".into()))?;
    let platform = osx::Platform::current();
    let installer = osx::SystemInstaller;
    let exe = osx::entry_program(platform, exe, std::env::var_os("APPIMAGE").as_deref());
    let install = osx::Install::new(exe, data_folder(), interval_minutes.unwrap_or(osx::DEFAULT_INTERVAL_MINUTES))
        .with_headless_host(osx::headless_host(platform, &installer, &osx::system_root()));
    let status = |detail: Option<String>| osx::status(platform, &install, &home, &installer, detail);
    let show = |s: &osx::OsStatus| {
        if json {
            println!("{}", serde_json::to_string_pretty(s).unwrap_or_default());
        } else {
            println!("{}: {}", s.platform_label, if s.installed { "installed" } else { "not installed" });
            println!("runs: {}", s.tick_command);
            for line in &s.preview {
                println!("  {line}");
            }
            if let Some(d) = &s.detail {
                println!("note: {d}");
            }
        }
    };
    match action {
        "status" => show(&status(None)),
        "enable" => {
            if !yes {
                show(&status(None));
                return Err(invalid("this writes the entry above; run again with --yes to install it"));
            }
            let detail = osx::enable(platform, &install, &home, &installer).err();
            let s = status(detail);
            show(&s);
            if !s.installed {
                return Err(io(s.detail.unwrap_or_else(|| "the entry was not installed".into())));
            }
        }
        "disable" => {
            let detail = osx::disable(platform, &install, &home, &installer).err();
            show(&status(detail));
        }
        other => return Err(invalid(format!("unknown os action '{other}' (status, enable, disable)"))),
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::core::schedule::spec::fixtures::task;

    #[test]
    fn unset_tz_uses_detected_zone() {
        assert_eq!(pick_timezone(None, || Some("Europe/Berlin".into())).unwrap(), "Europe/Berlin");
        assert_eq!(pick_timezone(Some("garbage".into()), || Some("Asia/Tokyo".into())).unwrap(), "Asia/Tokyo");
        assert_eq!(pick_timezone(Some("America/Chicago".into()), || Some("Asia/Tokyo".into())).unwrap(), "America/Chicago");
    }

    #[test]
    fn detection_failure_requires_timezone_flag() {
        let err = pick_timezone(None, || None).unwrap_err();
        assert!(err.contains("--timezone"), "{err}");
        assert!(pick_timezone(Some("nope".into()), || Some("also nope".into())).is_err());
    }

    #[test]
    fn schedule_flags_parse_and_conflict() {
        let mut i = TaskInput { daily: Some("09:00, 17:30".into()), ..Default::default() };
        assert_eq!(
            parse_schedule(&i).unwrap(),
            Some(Schedule::Daily { times: vec![TimeOfDay { hour: 9, minute: 0 }, TimeOfDay { hour: 17, minute: 30 }] })
        );
        i.cron = Some("0 9 * * *".into());
        assert!(parse_schedule(&i).is_err());

        let mut w = TaskInput { weekly: Some("mon,Wed@08:15".into()), ..Default::default() };
        assert_eq!(
            parse_schedule(&w).unwrap(),
            Some(Schedule::Weekly { days: vec![1, 3], times: vec![TimeOfDay { hour: 8, minute: 15 }] })
        );
        w.weekly = Some("mon 08:15".into());
        assert!(parse_schedule(&w).is_err());

        let bad = TaskInput { daily: Some("25:00".into()), ..Default::default() };
        assert!(parse_schedule(&bad).is_err());
    }

    #[test]
    fn apply_input_changes_only_what_was_given() {
        let mut t = task("task-1");
        // Worktree mode needs a repository; this source tree is one.
        t.project = env!("CARGO_MANIFEST_DIR").to_string();
        let before = t.clone();
        let i = TaskInput {
            max_turns: Some(5),
            write: Some(WriteMode::Worktree),
            allow_tools: vec!["read".into()],
            ..Default::default()
        };
        apply_input(&mut t, &i).unwrap();
        assert_eq!(t.budgets.max_turns, 5);
        assert_eq!(t.policy.write, WriteMode::Worktree);
        assert_eq!(t.policy.allow_tools, vec!["read".to_string()]);
        assert_eq!(t.name, before.name);
        assert_eq!(t.schedule, before.schedule);
    }

    #[test]
    fn add_edit_enable_delete_round_trip_through_the_store() {
        crate::core::app::commands::with_temp_data_folder(|data| {
            let project = data.join("proj");
            std::fs::create_dir_all(&project).unwrap();
            add(
                TaskInput {
                    name: Some("Digest".into()),
                    prompt: Some("Summarise the repo".into()),
                    model: Some("mock/m".into()),
                    project: Some(project.to_string_lossy().into()),
                    daily: Some("09:00".into()),
                    allow_tools: vec!["read".into()],
                    timezone: Some("UTC".into()),
                    ..Default::default()
                },
                true,
            )
            .unwrap();
            let store = Store::new(data);
            let id = store.load_tasks().unwrap()[0].id.clone();
            edit(&id, TaskInput { max_turns: Some(7), ..Default::default() }, true).unwrap();
            assert_eq!(store.get_task(&id).unwrap().unwrap().budgets.max_turns, 7);
            set_enabled(&id, false, true).unwrap();
            assert!(!store.get_task(&id).unwrap().unwrap().enabled);
            assert!(edit(&id, TaskInput { daily: Some("nope".into()), ..Default::default() }, true).is_err());
            delete(&id).unwrap();
            assert!(store.load_tasks().unwrap().is_empty());
            assert!(delete(&id).is_err());
        });
    }

    #[test]
    fn a_disabled_task_shows_no_next_run() {
        let mut t = task("task-n");
        t.schedule = Schedule::Daily { times: vec![TimeOfDay { hour: 9, minute: 0 }] };
        t.timezone = "UTC".into();
        let now = chrono::Utc::now();
        assert_ne!(super::super::schedule::next_label(&t, now), "-");
        t.enabled = false;
        assert_eq!(super::super::schedule::next_label(&t, now), "-");
    }

    #[test]
    fn bad_values_are_invalid_input_and_unknown_tools_are_refused() {
        crate::core::app::commands::with_temp_data_folder(|data| {
            let project = data.join("p");
            std::fs::create_dir_all(&project).unwrap();
            let base = TaskInput {
                name: Some("V".into()),
                prompt: Some("p".into()),
                model: Some("mock/m".into()),
                project: Some(project.to_string_lossy().into()),
                daily: Some("09:00".into()),
                allow_tools: vec!["read".into()],
                timezone: Some("UTC".into()),
                ..Default::default()
            };
            let err = add(TaskInput { allow_tools: vec!["reed".into()], ..base.clone() }, true).unwrap_err();
            assert_eq!(err.kind(), ErrorKind::InvalidInput);
            assert!(err.message().contains("'reed' is not a built-in tool"), "{}", err.message());
            let err = add(
                TaskInput { daily: None, cron: Some("99 9 * * *".into()), ..base.clone() },
                true,
            )
            .unwrap_err();
            assert_eq!(err.kind(), ErrorKind::InvalidInput, "{}", err.message());
            let err = add(TaskInput { max_turns: Some(0), ..base.clone() }, true).unwrap_err();
            assert_eq!(err.kind(), ErrorKind::InvalidInput, "{}", err.message());
            assert!(Store::new(data).load_tasks().unwrap().is_empty());
            add(base, true).unwrap();
        });
    }

    #[test]
    fn worktree_mode_is_refused_on_a_folder_that_is_not_a_repository() {
        crate::core::app::commands::with_temp_data_folder(|data| {
            let project = data.join("plain");
            std::fs::create_dir_all(&project).unwrap();
            let base = TaskInput {
                name: Some("W".into()),
                prompt: Some("p".into()),
                model: Some("mock/m".into()),
                project: Some(project.to_string_lossy().into()),
                daily: Some("09:00".into()),
                allow_tools: vec!["write".into()],
                timezone: Some("UTC".into()),
                ..Default::default()
            };
            let err = add(TaskInput { write: Some(WriteMode::Worktree), ..base.clone() }, true).unwrap_err();
            assert!(err.message().contains("not a git repository"), "{}", err.message());
            add(base, true).unwrap();
            let store = Store::new(data);
            let id = store.load_tasks().unwrap()[0].id.clone();
            let err = edit(&id, TaskInput { write: Some(WriteMode::Worktree), ..Default::default() }, true)
                .unwrap_err();
            assert_eq!(err.kind(), ErrorKind::InvalidInput);
            assert_eq!(store.get_task(&id).unwrap().unwrap().policy.write, WriteMode::ReadOnly);
            // A task saved before this check is refused when it runs, too.
            let mut t = store.get_task(&id).unwrap().unwrap();
            t.policy.write = WriteMode::Worktree;
            assert!(super::super::schedule::worktree_unavailable(&t).is_some());
        });
    }

    #[test]
    fn tasks_owned_by_an_automation_change_only_through_it() {
        crate::core::app::commands::with_temp_data_folder(|data| {
            use crate::core::automation::{Automation, AutomationStore, ToolProfile, Trigger};
            let repo = data.join("repo");
            std::fs::create_dir_all(repo.join(".git")).unwrap();
            AutomationStore::new(data)
                .save(Automation {
                    id: "nightly".into(),
                    name: "Nightly".into(),
                    trigger: Trigger::Schedule {
                        schedule: Schedule::Daily { times: vec![TimeOfDay { hour: 9, minute: 0 }] },
                        timezone: "UTC".into(),
                    },
                    prompt: "Summarise.".into(),
                    model: "mock/m".into(),
                    folders: vec![repo.to_string_lossy().into_owned()],
                    tool_profile: ToolProfile::ReadOnly,
                    budget: Budgets { max_turns: 10, max_tokens: 40_000, max_wall_clock_secs: 300, max_cost_usd: None },
                    on_block: OnBlock::Continue,
                    enabled: true,
                })
                .unwrap();
            let store = Store::new(data);
            let widen = TaskInput {
                allow_tools: vec!["write".into()],
                write: Some(WriteMode::Worktree),
                ..Default::default()
            };
            let err = edit("auto-nightly", widen, true).unwrap_err();
            assert!(err.message().contains("automation 'nightly'"), "{}", err.message());
            assert!(set_enabled("auto-nightly", false, true).is_err());
            assert!(delete("auto-nightly").is_err());
            assert!(start_now("auto-nightly").is_err());
            assert!(webhook("auto-nightly", true, false, true).is_err(), "rotating is an edit");
            let kept = store.get_task("auto-nightly").unwrap().unwrap();
            assert_eq!(kept.policy.write, WriteMode::ReadOnly);
            assert!(kept.enabled);
        });
    }

    #[test]
    fn an_orphaned_automation_task_can_be_disabled_and_deleted() {
        crate::core::app::commands::with_temp_data_folder(|data| {
            // No automation named "gone" exists: its task is an orphan.
            let store = Store::new(data);
            store.save_task(task("auto-gone")).unwrap();
            assert!(edit("auto-gone", TaskInput { max_turns: Some(3), ..Default::default() }, true).is_err());
            assert!(start_now("auto-gone").is_err());
            set_enabled("auto-gone", false, true).unwrap();
            assert!(!store.get_task("auto-gone").unwrap().unwrap().enabled);
            assert!(set_enabled("auto-gone", true, true).is_err(), "re-enabling stays with the automation");
            delete("auto-gone").unwrap();
            assert!(store.get_task("auto-gone").unwrap().is_none());
        });
    }
}
