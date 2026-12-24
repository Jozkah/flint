//! The signatures Gemini puts on the calls it makes.
//!
//! Gemini 3 and newer refuse a step whose first call comes back without its
//! signature, for as long as the user's last message is being worked on. A call
//! that never had one, because another model made it, goes with the stand-in
//! Google documents for that case.
//!
//! To other makers' servers a call goes without: strict ones refuse a request
//! with a field they do not know.

use std::collections::HashSet;

use serde_json::{json, Value};

use super::{model_of, pattern, says, Pattern};

/// Where a call has what Google adds to it, in the format of chat/completions.
const ADDED: &str = "extra_content";
const STAND_IN: &str = "skip_thought_signature_validator";

static NAMES_THEM: Pattern = Pattern::new(|| pattern("thought[_ ]?signature"));
static MISSED: Pattern = Pattern::new(|| pattern("missing|required"));
static SERVES_GEMINI: Pattern = Pattern::new(|| pattern(r"googleapis\.com|gemini"));
/// Of a gateway only what it says counts: one that gives no signatures out may
/// not take any.
static NEEDS_THEM: Pattern = Pattern::new(|| pattern(r"googleapis\.com.*gemini-([3-9]|\d{2})"));

/// The signature on `call`, a call in a message.
pub(in crate::core::agent) fn signature_of(call: &Value) -> Option<&str> {
    let signature = call.pointer("/extra_content/google/thought_signature")?.as_str()?;
    (!signature.is_empty()).then_some(signature)
}

pub(in crate::core::agent) fn sign(call: &mut Value, signature: &str) {
    call[ADDED] = json!({ "google": { "thought_signature": signature } });
}

fn calls_of(message: &mut Value) -> &mut [Value] {
    message.get_mut("tool_calls").and_then(Value::as_array_mut).map_or(&mut [], Vec::as_mut_slice)
}

/// What one model at one address wants of them.
#[derive(Default)]
pub(super) struct Signatures {
    required: bool,
    /// It has signed a call.
    given: bool,
    /// Those it did not know for its own.
    disowned: HashSet<String>,
}

impl Signatures {
    pub(super) fn fit(&self, url: &str, body: &mut Value) {
        let server = format!("{url} {}", model_of(body));
        let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
            return;
        };
        if !self.required && !self.given && !says(&server, &SERVES_GEMINI) {
            let calls = messages.iter_mut().flat_map(|message| calls_of(message));
            for call in calls.filter_map(Value::as_object_mut) {
                call.remove(ADDED);
            }
            return;
        }
        let required = self.required || says(&server, &NEEDS_THEM);
        let turn = messages.iter().rposition(|message| message["role"] == "user");
        for (at, message) in messages.iter_mut().enumerate() {
            let Some(first) = calls_of(message).first_mut() else {
                continue;
            };
            let foreign = signature_of(first).is_some_and(|own| self.disowned.contains(own));
            if required && turn < Some(at) && (foreign || signature_of(first).is_none()) {
                sign(first, STAND_IN);
            } else if foreign {
                first.as_object_mut().map(|first| first.remove(ADDED));
            }
        }
    }

    /// Whether the refusal is about them.
    pub(super) fn learn(&mut self, said: &str, sent: &Value) -> bool {
        if !says(said, &NAMES_THEM) {
            return false;
        }
        self.required = true;
        if !says(said, &MISSED) {
            let calls = sent["messages"].as_array().into_iter().flatten();
            let signatures = calls.filter_map(|message| signature_of(message.pointer("/tool_calls/0")?));
            self.disowned.extend(signatures.filter(|own| *own != STAND_IN).map(str::to_string));
        }
        true
    }

    /// Notes what the server answered.
    pub(super) fn answered(&mut self, completion: &Value) {
        let calls = completion.pointer("/choices/0/message/tool_calls").and_then(Value::as_array);
        self.given |= calls.into_iter().flatten().any(|call| signature_of(call).is_some());
    }
}
