//! How much of a model's window a run has for its conversation.
//!
//! The instructions and tools are the same in every request, and in a small
//! window they are most of it. What a compaction keeps and where the next one
//! starts is measured against what they leave: measured against the window
//! alone, a run in a small one was summed up at every step.

use serde_json::Value;

use super::{
    apply_child_compact_window, child_compact_window_applied, stop_reason_of, thresholds_for,
    tool_tokens, ErrorKind, HarnessError, Usage, BODY_CHILD_COMPACT_WINDOW, BODY_COMPACT_AT,
    BODY_EFFECTIVE_WINDOW, BODY_POLICY, BODY_WINDOW,
};
use crate::core::agent::compaction::{in_place_tokens, is_compaction_summary, CompactOptions};
use crate::core::agent::compaction_policy::{
    calibrated_tokens, estimate_message_tokens, estimate_tokens, newest_step_tokens, Thresholds, UsageAnchor,
};
use crate::core::agent::brief::is_by_default;
use crate::core::agent::genai_bridge::reply_limit_in;
use crate::core::agent::patience::WINDOW_FULL;
use crate::core::agent::upstream::CONTEXT_OVERFLOW_MARKER;
use tauri_plugin_agent_tools::compaction_policy::Policy;

/// The least kept free for a reply.
const MIN_REPLY_TOKENS: u64 = 512;

/// A summary's heading and the task that travels with it, beside its own text.
const SUMMARY_FRAME_TOKENS: u64 = 100;

/// Said while the results are still there. A model that reads on without a word had
/// nothing left of them two steps later, and made up what was in them.
///
/// The wording matters: asked to note what it needs "if" it goes on, a model did so in
/// one step of three late in a long run, told to begin with notes in every one.
pub(super) const RESULTS_LEAVE_NOTE: &str = "The context window is nearly full: the tool results above leave this conversation as soon as you call another tool. Begin your reply with a few lines of notes that hold what matters for the task from them: the names, values, paths and line numbers themselves, not that you have found them (leave out what your earlier notes hold already). Then make the next call in the same reply. What is not in your notes is lost and has to be read again: never fill it in from memory. If you need no more tools, just answer, without a word about this note.";

/// How many summaries without a change to a file are a sign of going in circles.
pub(super) const CIRCLES_AFTER: u32 = 2;

/// In a small window what was read leaves with the next summary. A model that wanted to
/// see everything before its first change read it again, 15 summaries long, and ended
/// without one.
pub(super) fn going_in_circles(summaries: u32) -> String {
    format!(
        "This work has been summed up {summaries} times and no file has been changed since. What you read does not stay in \
         this window for long, so do not go through the files again to have it all before you. Work in small steps from what \
         the summary says: take the first change, read only the lines that it needs, make it, and go on to the next one. \
         What is still missing shows as you go. If no file is to be changed, look only at what you have not seen yet, write \
         down what you find, and give your answer."
    )
}

/// What a request weighs, by the server's own count where there is one.
#[derive(Clone, Copy, Debug)]
pub(super) struct Weight {
    pub all: u64,
    /// The part that is not conversation.
    pub fixed: u64,
}

pub(super) fn weigh(messages: &[Value], tools: &[Value], anchor: Option<&UsageAnchor>) -> Weight {
    let estimate = estimate_tokens(messages);
    let all = match anchor.filter(|a| a.holds_for(messages)) {
        Some(anchor) => calibrated_tokens(messages, Some(anchor)),
        None => estimate + tool_tokens(tools),
    };
    let instructions: u64 = messages
        .iter()
        .take_while(|m| m["role"] == "system")
        .filter(|m| !is_compaction_summary(m))
        .map(estimate_message_tokens)
        .sum();
    Weight { all, fixed: instructions + all.saturating_sub(estimate) }
}

/// What helps where the window is too small for the work.
fn advice(window: u64) -> &'static str {
    /// Room for the instructions, the core tools and some work.
    const ENOUGH: u64 = 16_384;
    if window < ENOUGH {
        "Load the model with a larger context, 16384 tokens or more, or choose another model."
    } else {
        "Load the model with a larger context, or choose another model."
    }
}

/// The window a run plans for. Read off its body once, and corrected by what a
/// refusal says of it.
pub(super) struct Room {
    policy: Option<Policy>,
    /// A subagent's own limit, from its definition.
    child_limit: Option<u64>,
    /// The window, where it is known rather than assumed.
    window: Option<u64>,
    /// Where compaction starts; `None` leaves it to a refusal.
    thresholds: Option<Thresholds>,
    /// The part of the window a request may take.
    effective: Option<u64>,
    /// How long a reply may be, where somebody has said so.
    reply_limit: Option<u64>,
    /// How many tokens were read, and read and written, when a reply was last
    /// cut off.
    ended_at: Option<(u64, u64)>,
}

impl Room {
    pub(super) fn of(body: &Value) -> Self {
        let number = |key: &str| body.get(key).and_then(Value::as_u64);
        let child_limit = number(BODY_CHILD_COMPACT_WINDOW);
        let window = number(BODY_WINDOW);
        let effective = number(BODY_EFFECTIVE_WINDOW);
        let thresholds = number(BODY_COMPACT_AT).zip(effective).map(|(compact_at, effective_window)| {
            // Read once per run: say when a subagent's own window moved the
            // trigger, so a QA run can see the override took effect.
            if child_compact_window_applied(compact_at, child_limit) {
                log::debug!(
                    "agent: subagent compact window applied: compact_at {compact_at} -> {} (definition window {})",
                    apply_child_compact_window(compact_at, child_limit),
                    child_limit.unwrap_or_default()
                );
            }
            Thresholds {
                context_window: window.unwrap_or(effective_window).max(effective_window),
                effective_window,
                compact_at: apply_child_compact_window(compact_at, child_limit),
            }
        });
        Self {
            policy: body.get(BODY_POLICY).and_then(|p| serde_json::from_value(p.clone()).ok()),
            child_limit,
            window,
            thresholds,
            effective,
            reply_limit: reply_limit_in(body),
            ended_at: None,
        }
    }

    pub(super) fn window(&self) -> Option<u64> {
        self.window
    }

    /// A refusal has said how much the window holds: the rest of the run is
    /// planned for that. A smaller window somebody set stays as it is.
    pub(super) fn refused_at(&mut self, limit: u64) {
        if self.window.is_some_and(|window| window <= limit) {
            return;
        }
        self.window = Some(limit);
        let Some(resolved) = self
            .policy
            .as_ref()
            .and_then(|policy| thresholds_for(policy, None, Some(limit)).ok().flatten())
        else {
            self.effective = Some(self.effective.map_or(limit, |e| e.min(limit)));
            return;
        };
        self.effective = Some(resolved.effective_window);
        // Only where this run compacts by itself at all.
        if self.thresholds.is_some() {
            self.thresholds = Some(Thresholds {
                compact_at: apply_child_compact_window(resolved.compact_at, self.child_limit),
                ..resolved
            });
        }
    }

    /// Whether `reply` ended because the window was full, and not at a limit on
    /// its length. A window that nobody knows the size of, or that is smaller
    /// than was thought, shows there how large it is: by a round number, or by
    /// the same one twice.
    pub(super) fn is_filled_by(&mut self, reply: &Value) -> bool {
        if stop_reason_of(reply) != "length" {
            return false;
        }
        if let Some(limit) = reply.get(WINDOW_FULL) {
            if let Some(limit) = limit.as_u64() {
                self.refused_at(limit);
            }
            return true;
        }
        let usage = Usage::from_completion(reply);
        let Some((read, wrote)) = usage.and_then(|u| u.prompt_tokens.zip(u.completion_tokens)) else {
            return false;
        };
        if self.reply_limit.is_some_and(|limit| wrote >= limit) {
            return false;
        }
        let total = read + wrote;
        let before = self.ended_at.replace((read, total));
        if self.window.is_some_and(|window| total >= window / 10 * 9) {
            return true;
        }
        // Some servers stop a token short of it.
        let round = [1_000, 1_024].iter().any(|unit| (total + 1) % unit <= 2);
        let again = before.is_some_and(|(earlier, end)| earlier != read && end.abs_diff(total) <= 1);
        let shows = again || (round && !is_by_default(Some(read), wrote));
        if shows {
            self.refused_at(total);
        }
        shows
    }

    /// Whether a reply can go on beside this many tokens.
    pub(super) fn has_room_beside(&self, taken: u64) -> bool {
        self.window.is_some_and(|window| taken + MIN_REPLY_TOKENS <= window)
    }

    /// The failure of a run whose window is full before a reply is done.
    pub(super) fn too_full(&self, weight: Weight) -> HarnessError {
        let window = self.window.unwrap_or_default();
        HarnessError::new(
            ErrorKind::ContextOverflow,
            format!(
                "[{CONTEXT_OVERFLOW_MARKER}] The model's context window of {window} tokens was full \
                 before its reply was done: the conversation takes about {} of them, and {} of those \
                 are the instructions and tools of a run. {}",
                weight.all,
                weight.fixed,
                advice(window)
            ),
        )
    }

    /// What to tell a person whose window has no room for a conversation beside
    /// what every request carries.
    pub(super) fn too_small_for(&self, fixed: u64) -> Option<String> {
        let window = self.window.filter(|window| fixed + MIN_REPLY_TOKENS > *window)?;
        Some(format!(
            "[{CONTEXT_OVERFLOW_MARKER}] The model's context window holds {window} tokens, and the \
             instructions and tools of a run alone take about {fixed}. {}",
            advice(window)
        ))
    }

    /// Where compaction starts in a run whose every request carries `fixed`.
    pub(super) fn thresholds(&self, fixed: u64) -> Option<Thresholds> {
        self.thresholds.map(|t| t.beside(fixed))
    }

    /// Whether one more step like the newest one fills the window, so that results
    /// have to go. `held`: whether none go before the window is past its end, since too
    /// many passes in a row brought nothing.
    pub(super) fn is_filled_by_another_step(&self, messages: &[Value], weight: Weight, held: bool) -> bool {
        let step = newest_step_tokens(messages);
        let full = |t: Thresholds| if held { t.context_window } else { t.compact_at };
        self.thresholds(weight.fixed).is_some_and(|t| step > 0 && weight.all + step >= full(t))
    }

    /// The most a request may weigh after one was refused: a fifth of the
    /// window stays free for the reply and for what the count misses, less
    /// where that is most of what the conversation has.
    pub(super) fn ceiling(&self, fixed: u64) -> Option<u64> {
        let window = self.window?;
        let left = window.saturating_sub(fixed);
        Some(window.saturating_sub((window / 5).min(left / 4).max(MIN_REPLY_TOKENS)))
    }

    /// How one compaction runs. The newest messages it leaves as they are take
    /// half of what is left beside a summary at most, or the next step would
    /// call for another.
    pub(super) fn options(&self, body: &Value, fixed: u64) -> CompactOptions {
        let mut options = CompactOptions::from_body(body);
        // Its answer is counted in, so the part a request may take is not the
        // measure: what that keeps free is for the answer.
        options.live_window = self.window.or(self.effective);
        // A subagent's own limit is all the window it has.
        let window = options.live_window.map(|window| apply_child_compact_window(window, self.child_limit));
        options.in_place_tokens = self.policy.as_ref().zip(window).map(|(policy, window)| in_place_tokens(policy, window));
        let summary = options.in_place_tokens.unwrap_or(options.summary_max_tokens);
        let share = self.effective.map(|e| e / crate::core::agent::compaction::RETAIN_SHARE_DIVISOR);
        let most = self
            .thresholds(fixed)
            .map(|t| t.compact_at)
            .or_else(|| self.ceiling(fixed))
            .map(|most| {
                most.saturating_sub(fixed + summary + SUMMARY_FRAME_TOKENS) / 2
            });
        options.retain_tokens = share.into_iter().chain(most).min();
        options
    }
}
