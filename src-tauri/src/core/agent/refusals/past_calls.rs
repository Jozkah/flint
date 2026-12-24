//! Calls of tools that are not offered, or that may not be called now.
//!
//! Gateways that hand a request on to Bedrock take a conversation with calls in
//! it only while tools are offered, and know no choice that turns calls off.
//! Groq wants each tool that was ever called, those that are gone since
//! included.

use serde_json::{json, Value};

use super::{pattern, says, Pattern};
use crate::core::agent::on_the_wire::names;

static WANTS_TOOLS: Pattern = Pattern::new(|| {
    pattern("must define tools|without .?tools=|toolConfig field must be defined")
});
static WANTS_THIS_ONE: Pattern =
    Pattern::new(|| pattern(r"attempted to call tool '([^']+)' which was not in request\.tools"));

/// What one model at one address wants of the tools of past calls.
#[derive(Default)]
pub(super) struct PastCalls {
    /// That there are any.
    some: bool,
    /// That each of them is there.
    each: bool,
    /// It does not know the choice that turns calls off.
    no_choice: bool,
}

/// The names of the tools that were called and are not offered.
fn gone(body: &Value) -> Vec<String> {
    let offered: Vec<&str> = names(body.get("tools")).collect();
    let messages = body["messages"].as_array().into_iter().flatten();
    let mut gone: Vec<String> = Vec::new();
    for name in messages.flat_map(|message| names(message.get("tool_calls"))) {
        if !offered.contains(&name) && !gone.iter().any(|known| known == name) {
            gone.push(name.to_string());
        }
    }
    gone
}

fn has_tools(body: &Value) -> bool {
    names(body.get("tools")).next().is_some()
}

impl PastCalls {
    pub(super) fn fit(&self, body: &mut Value) {
        let offers = has_tools(body);
        if self.each || (self.some && !offers) {
            // There to be named, not to be called.
            let stand_ins: Vec<Value> = gone(body)
                .into_iter()
                .map(|name| json!({ "type": "function", "function": {
                    "name": name,
                    "description": "Not available any more. Do not call it.",
                    "parameters": { "type": "object", "properties": {} },
                } }))
                .collect();
            if !stand_ins.is_empty() {
                match body.get_mut("tools").and_then(Value::as_array_mut) {
                    Some(tools) => tools.extend(stand_ins),
                    None => body["tools"] = Value::Array(stand_ins),
                }
                if !offers {
                    body["tool_choice"] = json!("none");
                }
            }
        }
        if self.no_choice && body["tool_choice"] == "none" {
            if let Some(body) = body.as_object_mut() {
                body.remove("tool_choice");
            }
        }
    }

    pub(super) fn learn(&mut self, said: &str, sent: &Value) -> bool {
        // One that is not in the conversation the model made up just now.
        let missing = missing_in(said).is_some_and(|name| gone(sent).iter().any(|gone| gone == name));
        let wishes = [
            (&mut self.some, says(said, &WANTS_TOOLS)),
            (&mut self.each, missing),
            (&mut self.no_choice, sent["tool_choice"] == "none" && said.contains("tool_choice")),
        ];
        let mut understood = false;
        for (known, wished) in wishes {
            *known |= wished;
            understood |= wished;
        }
        understood
    }
}

/// The tool a refusal says was called without being offered.
fn missing_in(said: &str) -> Option<&str> {
    Some(WANTS_THIS_ONE.as_ref()?.captures(said)?.get(1)?.as_str())
}
