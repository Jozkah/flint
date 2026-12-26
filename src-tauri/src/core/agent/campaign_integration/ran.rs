//! What a campaign task's worker ran, for the model that checks the task.
//!
//! What the worker says is a claim. The exit code and the output of a command
//! it ran are not: Flint recorded them as the command ended. Without them a
//! task in a project that declares no check of its own could never pass once a
//! criterion was that something runs.

use std::path::Path;

use serde_json::Value;
use tauri_plugin_agent_tools::activity::{self, Phase, ToolActivityItem};

use super::{clip_text, tail};

/// Characters shown of one command.
const MAX_COMMAND: usize = 600;
/// Characters shown of one command's output: its end.
const MAX_OUTPUT: usize = 1_500;
/// Characters for all commands together: the newest that fit.
const MAX_RAN: usize = 10_000;

/// What the worker's `session` ran, oldest first, with the changes it made in
/// between, since a command says nothing about what was changed after it.
/// `None` where nothing at all was recorded.
pub(super) fn commands_of(data_folder: &Path, session: &str) -> Option<String> {
    let items = activity::items(data_folder, Some(session));
    if items.is_empty() {
        return None;
    }
    let mut blocks: Vec<String> = Vec::new();
    let mut changed: Vec<&str> = Vec::new();
    let mut commands = 0;
    for item in &items {
        if let Some(command) = command_of(item) {
            note_changes(&mut blocks, &mut changed);
            blocks.push(format!("$ {}\n{}", clip_text(&command, MAX_COMMAND), ending_of(item)));
            commands += 1;
        } else if let Some(change) = &item.change {
            if !changed.contains(&change.path.as_str()) {
                changed.push(&change.path);
            }
        }
    }
    if commands == 0 {
        return Some("The worker ran no command.".to_string());
    }
    note_changes(&mut blocks, &mut changed);

    let mut room = MAX_RAN;
    let kept = blocks
        .iter()
        .rev()
        .take_while(|block| {
            let size = block.chars().count();
            let fits = size <= room;
            room = room.saturating_sub(size);
            fits
        })
        .count();
    let left_out = blocks.len() - kept;
    let mut shown = String::from(
        "Commands the worker ran, oldest first. Flint recorded how each ended: \
the exit codes and the output are the commands' own, not the worker's words.\n",
    );
    if left_out > 0 {
        shown.push_str("[earlier commands are left out]\n");
    }
    shown.push_str(&blocks[left_out..].join("\n"));
    Some(shown)
}

fn note_changes(blocks: &mut Vec<String>, changed: &mut Vec<&str>) {
    if !changed.is_empty() {
        blocks.push(format!("[the worker changed: {}]", changed.join(", ")));
        changed.clear();
    }
}

/// The command a call ran, or `None` for a call that ran none.
fn command_of(item: &ToolActivityItem) -> Option<String> {
    let input = item.input.as_deref().unwrap_or_default();
    serde_json::from_str::<Value>(input)
        .ok()
        .and_then(|v| v.get("command").and_then(Value::as_str).map(str::to_string))
        // Arguments too long to be recorded whole no longer parse.
        .or_else(|| (item.tool == "bash").then(|| if item.resource.is_empty() { input } else { &item.resource }.to_string()))
        .filter(|command| !command.trim().is_empty())
}

fn ending_of(item: &ToolActivityItem) -> String {
    let how = match (item.phase, item.exit_code) {
        (Phase::Refused, _) => return "refused: it did not run".to_string(),
        (Phase::TimedOut, _) => "timed out".to_string(),
        (Phase::Cancelled, _) => "stopped before it ended".to_string(),
        (_, Some(code)) => format!("exit: {code}"),
        (Phase::Succeeded, None) => String::new(),
        (Phase::Failed, None) => "failed".to_string(),
        _ => "how it ended is not recorded".to_string(),
    };
    let output = tail(item.output.as_deref().unwrap_or_default().trim(), MAX_OUTPUT);
    [how, output].into_iter().filter(|part| !part.is_empty()).collect::<Vec<_>>().join("\n")
}
