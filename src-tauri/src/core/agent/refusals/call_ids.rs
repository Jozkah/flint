//! The ids that tie calls to their results. Some servers take back no other kind
//! than their own, so a run that another model began was refused for good.

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::{pattern, says, Pattern};
use crate::core::agent::on_the_wire::calls_of;
use crate::core::agent::tool_name_cap::stable_hash;

static WANTS_OTHERS: Pattern = Pattern::new(|| {
    let mistral = r"call ids?.{0,80}length (?:of |>= )?9\b";
    let claude = r"tool_?use(?:_?id|\.id).{0,120}pattern|tool_use.? ids must be unique";
    let openai = r"(?:tool_calls\S*\.id|call_id)\W.{0,20}too long";
    pattern(&format!("{mistral}|{claude}|{openai}"))
});

/// Whether one model at one address wants other ids than those it was sent.
#[derive(Default)]
pub(super) struct CallIds {
    plain: bool,
}

/// Nine letters and digits: every server takes that.
const LENGTH: usize = 9;

fn is_plain(id: &str) -> bool {
    id.len() == LENGTH && id.chars().all(|c| c.is_ascii_alphanumeric())
}

/// Such an id, the same one for the same `id` as long as none in `used` is it.
fn plain(id: &str, used: &HashSet<String>) -> String {
    if is_plain(id) && !used.contains(id) {
        return id.to_string();
    }
    let ids = (0..).map(|n| format!("c{:08x}", stable_hash(&format!("{id}#{n}"))));
    ids.into_iter().find(|id: &String| !used.contains(id)).unwrap_or_default()
}

impl CallIds {
    pub(super) fn fit(&self, body: &mut Value) {
        if !self.plain {
            return;
        }
        let mut used = HashSet::new();
        let mut now: HashMap<String, String> = HashMap::new();
        let messages = body.get_mut("messages").and_then(Value::as_array_mut);
        for message in messages.into_iter().flatten() {
            for call in calls_of(message) {
                let Some(Value::String(id)) = call.get_mut("id") else {
                    continue;
                };
                let other = plain(id, &used);
                used.insert(other.clone());
                now.insert(std::mem::replace(id, other.clone()), other);
            }
            if let Some(Value::String(id)) = message.get_mut("tool_call_id") {
                *id = now.get(id.as_str()).cloned().unwrap_or_else(|| plain(id, &HashSet::new()));
            }
        }
    }

    pub(super) fn learn(&mut self, said: &str) -> bool {
        let wants_others = says(said, &WANTS_OTHERS);
        self.plain |= wants_others;
        wants_others
    }
}
