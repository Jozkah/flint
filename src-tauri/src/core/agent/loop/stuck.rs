use super::*;

/// Why the loop decided the model is stuck.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum StuckReason {
    /// The same tool calls, with the same arguments, `count` turns in a row.
    RepeatedCalls { count: usize, calls: String },
    /// Every tool call failed, `count` turns in a row.
    RepeatedErrors { count: usize, last_error: String },
}

impl StuckReason {
    pub(crate) fn summary(&self) -> String {
        match self {
            StuckReason::RepeatedCalls { count, calls } => format!(
                "The agent has made the same tool call {count} times in a row without progress: {calls}"
            ),
            StuckReason::RepeatedErrors { count, last_error } => format!(
                "The agent's tool calls have failed {count} turns in a row. Latest error: {last_error}"
            ),
        }
    }
}

/// Tracks executed tool-call turns to notice a model going around in circles.
#[derive(Debug, Default)]
pub(crate) struct StuckDetector {
    pub(super) last_signature: Option<String>,
    pub(super) repeats: usize,
    pub(super) error_turns: usize,
    /// The calls of those turns, and how many of them had already failed.
    failed: std::collections::HashSet<u64>,
    failed_again: usize,
    /// Every turn's calls so far, and how many turns since the last reset did
    /// something new that worked.
    seen: std::collections::HashSet<u64>,
    new_things: usize,
    /// Advisory text for the turn just observed, taken by the loop.
    reminder: Option<String>,
}

/// Tools that carry no work of their own. A turn of nothing else is invisible
/// to the repeat chain, and one alongside real calls is left out of its
/// signature, so interleaving bookkeeping cannot launder a loop.
const BOOKKEEPING_TOOLS: &[&str] = &["todo"];

/// Identical turns in a row at which the model is told, without being
/// stopped, that it is repeating itself. The first is brief, the second names
/// the repeated calls.
const REPEAT_REMINDER_AT: [usize; 2] = [3, 5];

/// Turns in a row that all failed, each with other calls than the ones before,
/// at which the run counts as stuck after all. Work that goes on until a check
/// passes fails several times in a row, and each attempt is a different one;
/// the same failing calls again are caught at [`STUCK_TURN_LIMIT`].
pub(super) const VARIED_ERROR_LIMIT: usize = 15;

/// New things that worked after which an earlier time of being stuck no longer
/// counts against the run (the desktop's guard uses the same number).
const MOVED_ON_AFTER: usize = 10;

/// What a command in the background has printed by now, as a mark that changes with it,
/// where the result is about one that still runs (`job_id=... state=running ...`).
pub(crate) fn printed_so_far(result: &str) -> Option<String> {
    let (state, rest) = result.split_once('\n')?;
    (state.starts_with("job_id=") && state.contains(" state=running ")).then(|| format!("#{:x}", hash_of(rest)))
}

impl StuckDetector {
    /// Canonical identity of a turn's calls: name plus parsed arguments, sorted
    /// so call order does not matter.
    pub(crate) fn signature(calls: &[serde_json::Value]) -> String {
        let mut parts: Vec<String> = calls
            .iter()
            .filter_map(|tc| {
                let f = tc.get("function");
                let name = f
                    .and_then(|f| f.get("name"))
                    .and_then(|v| v.as_str())
                    .unwrap_or("");
                if BOOKKEEPING_TOOLS.contains(&name) {
                    return None;
                }
                let args = match f.and_then(|f| f.get("arguments")) {
                    Some(serde_json::Value::String(s)) => {
                        serde_json::from_str::<serde_json::Value>(s)
                            .map(|v| canonical_json(&v))
                            .unwrap_or_else(|_| s.clone())
                    }
                    Some(v) => canonical_json(v),
                    None => String::new(),
                };
                Some(format!("{name}({args})"))
            })
            .collect();
        parts.sort();
        parts.join(", ")
    }

    /// Record one turn. Returns a reason once a limit is reached.
    pub(crate) fn observe(
        &mut self,
        signature: String,
        all_failed: bool,
        last_error: &str,
    ) -> Option<StuckReason> {
        self.reminder = None;
        if signature.is_empty() {
            // Only bookkeeping calls this turn: neither a repeat nor a break.
            return None;
        }
        if self.last_signature.as_deref() == Some(signature.as_str()) {
            self.repeats += 1;
        } else {
            self.repeats = 1;
        }
        let key = hash_of(&signature);
        let is_new = self.seen.insert(key);
        if all_failed {
            self.error_turns += 1;
            self.failed_again += usize::from(!self.failed.insert(key));
        } else {
            self.error_turns = 0;
            self.failed.clear();
            self.failed_again = 0;
            self.new_things += usize::from(is_new);
        }
        let reason = if self.repeats >= REPEATED_CALLS_LIMIT {
            Some(StuckReason::RepeatedCalls {
                count: self.repeats,
                calls: truncate_chars(&signature, 300),
            })
        } else if self.failed_again + 1 >= STUCK_TURN_LIMIT || self.error_turns >= VARIED_ERROR_LIMIT {
            Some(StuckReason::RepeatedErrors {
                count: self.error_turns,
                last_error: truncate_chars(last_error, 300),
            })
        } else {
            None
        };
        if reason.is_none() && REPEAT_REMINDER_AT.contains(&self.repeats) {
            self.reminder = Some(if self.repeats == REPEAT_REMINDER_AT[0] {
                "You have made the same tool call several times in a row. Look at the previous result before calling again, then change approach or finish."
                    .to_string()
            } else {
                format!(
                    "You have now made this identical tool call {} times in a row without progress: {}. The result will not change. Try a different approach, gather different evidence, or give your answer.",
                    self.repeats,
                    truncate_chars(&signature, 300)
                )
            });
        }
        self.last_signature = Some(signature);
        reason
    }

    /// Advisory text for the turn just observed, if it reached a reminder
    /// count. Taken once; the loop attaches it for the model.
    pub(crate) fn take_reminder(&mut self) -> Option<String> {
        self.reminder.take()
    }

    /// Forget history, e.g. after the user has given guidance. What was called
    /// before stays known, so doing it again is nothing new.
    pub(crate) fn reset(&mut self) {
        *self = Self { seen: std::mem::take(&mut self.seen), ..Self::default() };
    }

    /// Whether the run has got enough done since the last reset for it to be
    /// told once more, rather than stopped, when it is stuck again.
    pub(crate) fn moved_on(&self) -> bool {
        self.new_things >= MOVED_ON_AFTER
    }
}

fn hash_of(signature: &str) -> u64 {
    use std::hash::{Hash, Hasher};
    let mut hasher = std::collections::hash_map::DefaultHasher::new();
    signature.hash(&mut hasher);
    hasher.finish()
}

/// Whether a tool result is a failure that counts toward the "every call failed
/// N turns in a row" abort. A final refusal -- unsupported, not available,
/// denied -- does not: retrying it cannot help and the model's right move is to
/// report it, so aborting the run before it can would throw its answer away.
/// Identical repeated calls are still caught by the repeat guard.
pub(super) fn counts_toward_stuck(tool: &str, content: &str) -> bool {
    use tauri_plugin_agent_tools::harness_error::{classify_tool, ErrorKind};
    match classify_tool(tool, content) {
        None => false,
        Some(err) => !matches!(
            err.kind(),
            ErrorKind::Unsupported
                | ErrorKind::ToolUnavailable
                | ErrorKind::PermissionDenied
                | ErrorKind::ApprovalRefused
                | ErrorKind::SandboxDenied
                | ErrorKind::PolicyViolation
        ),
    }
}

/// JSON text with object keys sorted at every level, so two argument objects
/// that differ only in key order compare equal.
pub(super) fn canonical_json(v: &serde_json::Value) -> String {
    match v {
        serde_json::Value::Object(map) => {
            let mut keys: Vec<&String> = map.keys().collect();
            keys.sort();
            let body: Vec<String> = keys
                .into_iter()
                .map(|k| {
                    let key = serde_json::Value::String(k.clone());
                    format!("{key}:{}", canonical_json(&map[k]))
                })
                .collect();
            format!("{{{}}}", body.join(","))
        }
        serde_json::Value::Array(items) => {
            let body: Vec<String> = items.iter().map(canonical_json).collect();
            format!("[{}]", body.join(","))
        }
        other => other.to_string(),
    }
}

pub(super) fn truncate_chars(s: &str, max: usize) -> String {
    if s.chars().count() <= max {
        s.to_string()
    } else {
        let head: String = s.chars().take(max).collect();
        format!("{head}...")
    }
}

/// Result of asking the user for guidance outside of a model `ask` call.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum UserGuidance {
    /// No interactive UI is attached.
    Unavailable,
    /// The user dismissed the question or chose to stop.
    Stop,
    /// The user's answer, to hand to the model.
    Answer(String),
}

/// Option label the user picks to end a stuck run.
pub(super) const STUCK_STOP_LABEL: &str = "Stop the run";
/// Option label the user picks to let a stuck run continue.
pub(super) const STUCK_CONTINUE_LABEL: &str = "Try a different approach";
