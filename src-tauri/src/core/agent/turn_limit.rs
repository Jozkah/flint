//! A closing answer when a run hits its turn limit (`[agent]
//! final_answer_on_limit`).
//!
//! A run with a finite `max_turns` that is still calling tools on its last
//! turn ends today with a `BudgetExhausted` error and no answer. With
//! `final_answer_on_limit = true` a top-level run instead makes one more
//! request with tool use withheld and a note telling the model it is out of
//! turns, and returns that reply as the run's answer with
//! `finish_reason: "turn_limit_exceeded"` -- named like the cost ceiling's
//! `budget_exceeded`: the run was stopped by a limit, not failed, and the
//! answer may describe unfinished work.
//!
//! A subagent is asked for the same, in words of its own, and still ends in the
//! turn-limit error, which its parent turns into a status: what it says on the
//! closing request reaches the parent with that, as its last output. Without it a
//! child that had only called tools came back empty after all of its turns. On by
//! default; a project that sets it off makes nothing here touch the run.
//!
//! The tools stay in the closing request with `tool_choice: "none"` rather
//! than being dropped, because some providers refuse a history that holds
//! tool calls when the request declares no tools. Any tool call the model
//! emits anyway is dropped from the answer: nothing will run it.

use serde_json::Value;

/// Body key the orchestration layer sets on a top-level run that opted in.
/// Private to the loop like the other `jan_` keys; never forwarded upstream.
pub(crate) const BODY_FINAL_ANSWER_ON_LIMIT: &str = "jan_final_answer_on_limit";

/// The `finish_reason` of an answer produced at the turn limit.
pub(crate) const FINISH_REASON: &str = "turn_limit_exceeded";

/// What the model is told on the closing request.
pub(crate) const OUT_OF_TURNS_NOTE: &str =
    "You are out of turns. Say what you did, what is unfinished and what to do next.";

/// What the model is told on the closing request when the token budget, rather
/// than the turn count, is what stopped the run.
pub(crate) const OUT_OF_BUDGET_NOTE: &str =
    "You are out of budget for this run. Say what you did, what is unfinished and what to do next.";

/// What a subagent is told there. All the parent will ever know of its work.
pub(crate) const REPORT_NOTE: &str =
    "You are out of turns. Report now, without calling a tool: all you have found or changed so far, with file paths, names and values, then what is unfinished.";

/// The value of the key in a subagent's body.
const FOR_THE_PARENT: &str = "report";

/// Set or clear the body key for this run, where the project enabled it: a closing
/// answer for a top-level run, a report for a child. Always set anew, so a child
/// cannot inherit its parent's from a body it was built from.
pub(crate) fn annotate(body: &mut Value, enabled: bool, is_child: bool) {
    let Some(obj) = body.as_object_mut() else { return };
    if enabled {
        let value = if is_child { FOR_THE_PARENT.into() } else { Value::Bool(true) };
        obj.insert(BODY_FINAL_ANSWER_ON_LIMIT.to_string(), value);
    } else {
        obj.remove(BODY_FINAL_ANSWER_ON_LIMIT);
    }
}

/// Whether this run asked for a closing answer at the turn limit.
pub(crate) fn enabled(body: &Value) -> bool {
    body.get(BODY_FINAL_ANSWER_ON_LIMIT).and_then(Value::as_bool).unwrap_or(false)
}

/// Whether this run is a subagent's that reports at the turn limit.
pub(crate) fn reports(body: &Value) -> bool {
    body.get(BODY_FINAL_ANSWER_ON_LIMIT).and_then(Value::as_str) == Some(FOR_THE_PARENT)
}

/// The closing request: the ordinary request with tool use switched off.
pub(crate) fn without_tool_use(mut request: Value) -> Value {
    if let Some(obj) = request.as_object_mut() {
        obj.insert("tool_choice".to_string(), Value::String("none".to_string()));
    }
    request
}

/// The closing reply as the run's terminal answer: no tool calls, and the
/// turn-limit finish reason.
pub(crate) fn as_final_answer(mut completion: Value) -> Value {
    if let Some(choice) = completion
        .get_mut("choices")
        .and_then(|c| c.as_array_mut())
        .and_then(|choices| choices.first_mut())
    {
        if let Some(message) = choice.get_mut("message").and_then(|m| m.as_object_mut()) {
            message.remove("tool_calls");
        }
        choice["finish_reason"] = Value::String(FINISH_REASON.to_string());
    }
    completion
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn an_enabled_run_closes_with_an_answer_and_a_child_with_a_report() {
        let mut body = json!({ "model": "m" });
        annotate(&mut body, false, false);
        assert_eq!(body, json!({ "model": "m" }), "off leaves the body as it was");
        annotate(&mut body, true, true);
        assert_eq!((enabled(&body), reports(&body)), (false, true), "a child reports");
        annotate(&mut body, true, false);
        assert_eq!((enabled(&body), reports(&body)), (true, false));
        // A child built from a top-level body does not go on with its key.
        annotate(&mut body, true, true);
        assert!(!enabled(&body));
        annotate(&mut body, false, true);
        assert_eq!((enabled(&body), reports(&body)), (false, false));
    }

    #[test]
    fn the_closing_reply_has_no_tool_calls_and_the_limit_reason() {
        let reply = json!({ "choices": [{
            "message": { "content": "did a, b is left", "tool_calls": [{ "id": "x" }] },
            "finish_reason": "tool_calls"
        }]});
        let out = as_final_answer(reply);
        assert_eq!(out["choices"][0]["finish_reason"], "turn_limit_exceeded");
        assert!(out["choices"][0]["message"].get("tool_calls").is_none());
        assert_eq!(out["choices"][0]["message"]["content"], "did a, b is left");
        let req = without_tool_use(json!({ "tool_choice": "auto", "tools": [1] }));
        assert_eq!(req["tool_choice"], "none");
        assert_eq!(req["tools"], json!([1]));
    }
}
