//! Who may speak after whom.
//!
//! The chat templates of many models take only the plainest conversation: user
//! and assistant in turns, no message from the system, or no place for calls.
//! A run always has a system message, and the user, or the run itself, may say
//! something between two steps.

use std::collections::HashMap;

use serde_json::{json, Value};

use super::{pattern, says, Pattern};

static NO_SYSTEM: Pattern = Pattern::new(|| {
    pattern("(system|developer) ?(role|messages?|prompts?|instructions?)?.{0,20}not (supported|enabled|allowed)")
});
static IN_TURNS: Pattern = Pattern::new(|| {
    pattern("roles must alternate|only user and assistant roles|successive user or assistant messages")
});
/// DeepSeek's: about nothing but two in a row.
static SUCCESSIVE: Pattern = Pattern::new(|| pattern("successive"));
/// A template that takes a system message says so.
static OPTIONAL_SYSTEM: Pattern = Pattern::new(|| pattern("optional system"));
/// Mistral's, on its own service and wherever its models are served.
static AN_ANSWER: Pattern =
    Pattern::new(|| pattern("unexpected role .?user.? after role .?tool"));
static APART: Pattern =
    Pattern::new(|| pattern("either content or tool_calls, but not both"));
/// Llama 3's template.
static ONE_CALL: Pattern = Pattern::new(|| pattern("only supports? single tool-?calls?"));

/// The order one model at one address takes a conversation in.
#[derive(Default)]
pub(super) struct Turns {
    no_system: bool,
    no_calls: bool,
    one_call: bool,
    in_turns: bool,
    answered: bool,
    apart: bool,
}

/// One way to put the turns of a conversation right.
type Step = fn(Vec<Value>) -> Vec<Value>;

impl Turns {
    pub(super) fn fit(&self, body: &mut Value) {
        let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
            return;
        };
        let steps: [(bool, Step); 6] = [
            (self.no_calls, told_by_the_user),
            (self.one_call, one_by_one),
            (self.no_system, said_by_the_user),
            (self.in_turns || self.answered, merged),
            (self.answered, answered),
            (self.apart, apart),
        ];
        for (_, step) in steps.into_iter().filter(|(wanted, _)| *wanted) {
            *messages = step(std::mem::take(messages));
        }
    }

    /// Whether the refusal is about that.
    pub(super) fn learn(&mut self, said: &str, sent: &Value) -> bool {
        let turns = says(said, &IN_TURNS);
        let strict = turns && !says(said, &SUCCESSIVE);
        let plainest = strict && !says(said, &OPTIONAL_SYSTEM);
        // Most templates with a system message take calls as well, so those are
        // told in words only where it has its turns and still refuses.
        let mut messages = sent["messages"].as_array().into_iter().flatten();
        let still = strict && self.answered && messages.any(|m| m["role"] == "tool" || has_calls(m));
        let wishes = [
            (&mut self.no_calls, plainest || still),
            (&mut self.no_system, plainest || says(said, &NO_SYSTEM)),
            (&mut self.one_call, says(said, &ONE_CALL)),
            (&mut self.in_turns, turns),
            (&mut self.answered, strict || says(said, &AN_ANSWER)),
            (&mut self.apart, says(said, &APART)),
        ];
        let mut understood = false;
        for (known, wished) in wishes {
            *known |= wished;
            understood |= wished;
        }
        understood
    }
}

fn has_calls(message: &Value) -> bool {
    message["tool_calls"].as_array().is_some_and(|calls| !calls.is_empty())
}

fn is_empty(content: &Value) -> bool {
    match content {
        Value::String(text) => text.is_empty(),
        Value::Array(parts) => parts.is_empty(),
        _ => true,
    }
}

/// Two contents as one, a text while both are.
fn joined(first: Value, second: Value, between: &str) -> Value {
    match (first, second) {
        (first, second) if is_empty(&second) => first,
        (first, second) if is_empty(&first) => second,
        (Value::String(first), Value::String(second)) => json!(format!("{first}{between}{second}")),
        contents => {
            let parts = |content| match content {
                Value::Array(parts) => parts,
                text => vec![json!({ "type": "text", "text": text })],
            };
            Value::Array([parts(contents.0), parts(contents.1)].concat())
        }
    }
}

/// What the system says, said by the user at the start of the next message.
fn said_by_the_user(messages: Vec<Value>) -> Vec<Value> {
    let mut out = Vec::new();
    let mut words = Value::Null;
    for mut message in messages {
        match message["role"].as_str() {
            Some("system" | "developer") => {
                words = joined(words, message["content"].take(), "\n\n");
                continue;
            }
            Some("user") => {
                message["content"] = joined(words.take(), message["content"].take(), "\n\n");
            }
            _ => {}
        }
        out.push(message);
    }
    if !is_empty(&words) {
        out.push(json!({ "role": "user", "content": words }));
    }
    out
}

/// Calls and their results, told by the user. The turn they were made in stays,
/// or the model takes the results for a part of the request and begins anew. It
/// does not say what was called, or the model would write its next call into the
/// text the same way.
fn told_by_the_user(messages: Vec<Value>) -> Vec<Value> {
    let mut calls = HashMap::new();
    let mut out = Vec::new();
    for mut message in messages {
        let made = message.as_object_mut().and_then(|message| message.remove("tool_calls"));
        for call in made.iter().filter_map(Value::as_array).flatten() {
            let part = |key: &str| call["function"][key].as_str().unwrap_or_default();
            calls.insert(call["id"].clone(), format!("{}({})", part("name"), part("arguments")));
        }
        if message["role"] == "tool" {
            let what = calls.get(&message["tool_call_id"]).map_or("A tool", String::as_str);
            let content = joined(json!(format!("[{what} returned]")), message["content"].take(), "\n");
            out.push(json!({ "role": "user", "content": content }));
        } else {
            if made.is_some() && is_empty(&message["content"]) {
                message["content"] = json!("…");
            }
            out.push(message);
        }
    }
    out
}

/// Calls made at once, one after the other, each with its result right behind it.
fn one_by_one(messages: Vec<Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    let mut rest = messages.into_iter().peekable();
    while let Some(mut message) = rest.next() {
        let several = message["tool_calls"].as_array().filter(|calls| calls.len() > 1);
        let Some(calls) = several.cloned() else {
            out.push(message);
            continue;
        };
        let mut results: Vec<Value> = Vec::new();
        while let Some(result) = rest.next_if(|next| next["role"] == "tool") {
            results.push(result);
        }
        for call in calls {
            let id = call["id"].clone();
            message["tool_calls"] = json!([call]);
            out.push(message);
            out.extend(results.iter().filter(|result| result["tool_call_id"] == id).cloned());
            message = json!({ "role": "assistant", "content": "" });
        }
    }
    out
}

/// Messages of one speaker in a row, as one. A call and its result stay as they
/// are.
fn merged(messages: Vec<Value>) -> Vec<Value> {
    let mut out: Vec<Value> = Vec::new();
    for mut message in messages {
        let goes_on = |before: &&mut Value| {
            before["role"] == message["role"] && message["role"] != "tool" && !has_calls(before)
        };
        let Some(before) = out.last_mut().filter(goes_on) else {
            out.push(message);
            continue;
        };
        message["content"] = joined(before["content"].take(), message["content"].take(), "\n\n");
        if let (Some(before), Value::Object(later)) = (before.as_object_mut(), message) {
            before.extend(later);
        }
    }
    out
}

/// Somebody's word wherever it was not their turn. A call and its result are
/// nobody's, so a user who speaks after one speaks twice in a row; and the first
/// turn is the user's.
fn answered(messages: Vec<Value>) -> Vec<Value> {
    let mut last = "assistant";
    let mut out = Vec::new();
    for message in messages {
        let role = match message["role"].as_str() {
            Some("user") => "user",
            Some("assistant") if !has_calls(&message) => "assistant",
            _ => {
                out.push(message);
                continue;
            }
        };
        if role == last {
            let (other, word) = if role == "user" { ("assistant", " ") } else { ("user", "…") };
            out.push(json!({ "role": other, "content": word }));
        }
        last = role;
        out.push(message);
    }
    out
}

/// What a message says, and what it calls, as two.
fn apart(messages: Vec<Value>) -> Vec<Value> {
    let mut out = Vec::new();
    for mut message in messages {
        if has_calls(&message) && !is_empty(&message["content"]) {
            let said = message["content"].take();
            out.push(json!({ "role": "assistant", "content": said }));
            message["content"] = json!("");
        }
        out.push(message);
    }
    out
}
