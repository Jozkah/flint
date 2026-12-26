//! What a failing check of a task says about the task.
//!
//! A task works in a copy that starts where the campaign stood then. Its check
//! fails there for two reasons that are not its own: what other tasks have
//! merged since is missing, and what was broken before still is.

use std::collections::{BTreeSet, HashMap};
use std::path::Path;
use std::sync::{Mutex, OnceLock};

use regex::Regex;

use super::{campaign_lock, integration_record, part_of_repo, run_check, CommandRun, TASK_CHECK_SECS};
use crate::core::agent::campaign::{Campaign, CampaignTask};
use crate::core::agent::worktree::{self, WorktreeRecord};

/// Bring what the campaign has merged into the task's branch, so that its check
/// runs on what will be merged. `false` where there is nothing to bring, and
/// where the two do not go together: the merge names that conflict.
pub(super) fn catch_up(c: &Campaign, t: &CampaignTask, record: &WorktreeRecord, roots: &Path, message: &str) -> bool {
    let Ok(integration) = integration_record(c, roots) else { return false };
    let behind = |a: &str, b: &str| {
        let refs = ["merge-base", "--is-ancestor", &format!("refs/heads/{a}"), &format!("refs/heads/{b}")];
        worktree::run_status(Path::new(&record.source_root), &refs).is_ok_and(|(ok, _)| !ok)
    };
    // Its uncommitted work is committed as the merge would do it, or it is in the way.
    behind(&integration.branch, &record.branch)
        && worktree::commit_pending_declared(record, message, &t.paths).is_ok()
        && worktree::merge(&integration, Some(&record.branch), None).is_ok_and(|m| m.merged)
}

/// How a check ended on a commit of the campaign, and the failures it named.
type Before = (Option<i32>, BTreeSet<String>);

/// Whether `run`, which failed in `copy`, fails in the same way on the campaign's
/// branch, without the task's work: the same exit code, and no failure more.
pub(super) fn fails_without(
    data_folder: &Path,
    c: &Campaign,
    roots: &Path,
    command: &str,
    copy: &Path,
    run: &CommandRun,
) -> bool {
    let now = failures(&run.output, copy);
    // A check that names no failure cannot be compared with another.
    if run.timed_out || now.is_empty() {
        return false;
    }
    let Some((exit, before)) = before(data_folder, c, roots, command) else { return false };
    exit == run.exit_code && now.is_subset(&before)
}

/// The check on the campaign's branch as it stands, run once for each commit.
fn before(data_folder: &Path, c: &Campaign, roots: &Path, command: &str) -> Option<Before> {
    static SEEN: OnceLock<Mutex<HashMap<[String; 3], Option<Before>>>> = OnceLock::new();
    let seen = || SEEN.get_or_init(Default::default).lock().unwrap_or_else(|e| e.into_inner());
    let integration = integration_record(c, roots).ok()?;
    let source = Path::new(&integration.source_root);
    let tip = worktree::run(source, &["rev-parse", "--verify", &format!("refs/heads/{}", integration.branch)]).ok()?;
    let lock = campaign_lock(data_folder, &format!("{}//before", c.id));
    let _held = lock.lock().unwrap_or_else(|e| e.into_inner());
    // Another campaign may start from the same commit in another part of it.
    let key = [tip.clone(), part_of_repo(c), command.to_string()];
    if let Some(known) = seen().get(&key) {
        return known.clone();
    }
    let found = on_a_copy(source, &tip, |copy| {
        let (run, undecided) = run_check(c, copy, command, TASK_CHECK_SECS).ok()?;
        (!run.timed_out && undecided.is_none()).then(|| (run.exit_code, failures(&run.output, copy)))
    });
    seen().insert(key, found.clone());
    found
}

/// Run `work` on a checkout of `commit` that is gone afterwards. Not on the
/// campaign's own: what a check leaves there would stop every later merge.
fn on_a_copy<T>(source: &Path, commit: &str, work: impl FnOnce(&Path) -> Option<T>) -> Option<T> {
    let dir = std::env::temp_dir().join(format!("flint-check-{}", uuid::Uuid::new_v4().simple()));
    worktree::run(source, &["worktree", "add", "-q", "--detach", &dir.to_string_lossy(), commit]).ok()?;
    let found = work(&dir);
    if let Err(e) = worktree::remove_checkout(source, &dir) {
        log::warn!("the copy of a check was not removed: {e}");
    }
    found
}

/// The lines of a check's output that name a failure, without what differs from
/// one run to the next: colours, times, places in a file and the copy's folder.
pub(super) fn failures(output: &str, copy: &Path) -> BTreeSet<String> {
    /// What names a failure, and what is replaced by what.
    type Forms = (Regex, Vec<(Regex, &'static str)>);
    static FORMS: OnceLock<Option<Forms>> = OnceLock::new();
    let forms = FORMS.get_or_init(|| {
        let names = r"(?i)fail|error|✖|✗|✘|×|\bnot ok\b|panick|exception|cannot|could not|traceback";
        let varies = [
            (r"\x1b\[[0-9;]*[A-Za-z]", ""),
            (r"\b\d+(?:[.,]\d+)?\s?(?:ms|µs|s|m|min|sec|seconds?)\b", "#"),
            (r":\d+(?::\d+)?\b|\(\d+(?:, ?\d+)?\)", ":#"),
            (r"(?i)\b\d+ ((?:tests? |suites? )?(?:fail|error|pass|problem|skip))", "# $1"),
            (r"(?i)\b(fail\w*|errors?|pass\w*|tests?)([:=]?\s+)\d+\b", "$1$2#"),
            (r"\s+", " "),
        ]
        .into_iter()
        .map(|(find, with)| Some((Regex::new(find).ok()?, with)));
        Some((Regex::new(names).ok()?, varies.collect::<Option<_>>()?))
    });
    let Some((names, varies)) = forms else { return BTreeSet::new() };
    let folder = copy.to_string_lossy();
    output
        .lines()
        .map(|line| {
            let line = line.replace(&*folder, ".").replace(&folder.replace('\\', "/"), ".");
            varies.iter().fold(line, |line, (find, with)| find.replace_all(&line, *with).into_owned())
        })
        .map(|line| line.trim().chars().take(400).collect::<String>())
        .filter(|line| names.is_match(line))
        .collect()
}
