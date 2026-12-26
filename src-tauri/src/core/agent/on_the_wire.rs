//! What a run's tools and calls go by in a request.
//!
//! An MCP server may name a tool `files.read` or `21st_magic`, and some services
//! refuse every request with such a name in it. Others count the calls of each
//! reply from zero, which gives two calls of a conversation one id. Both are
//! changed on the way, here and back: a run knows each tool by the name the user
//! allowed or denied it under, and each call by an id of its own. The app does
//! the same (`web-app/src/lib/model/plainTools.ts`, `callIds.ts`).

use std::collections::{HashMap, HashSet};

use serde_json::Value;

use super::tool_name_cap::{cap_function_name, stable_hash, MAX_FUNCTION_NAME};

/// The names of the functions in a list of tools or calls.
pub(super) fn names(list: Option<&Value>) -> impl Iterator<Item = &str> {
    let list = list.and_then(Value::as_array).into_iter().flatten();
    list.filter_map(|one| one.pointer("/function/name")?.as_str())
}

fn messages(body: &Value) -> impl Iterator<Item = &Value> {
    body["messages"].as_array().into_iter().flatten()
}

/// The calls in a message.
pub(super) fn calls_of(message: &mut Value) -> &mut [Value] {
    message.get_mut("tool_calls").and_then(Value::as_array_mut).map_or(&mut [], Vec::as_mut_slice)
}

fn is_letter(c: char) -> bool {
    c.is_ascii_alphanumeric() || c == '_' || c == '-'
}

/// What OpenAI takes for a name, and Gemini, where no digit comes first.
fn is_plain(name: &str) -> bool {
    name.len() <= MAX_FUNCTION_NAME
        && name.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && name.chars().all(is_letter)
}

fn plain(name: &str) -> String {
    let mut plain: String = name.chars().map(|c| if is_letter(c) { c } else { '_' }).collect();
    if !plain.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_') {
        plain.insert(0, '_');
    }
    cap_function_name(&plain)
}

/// The names and ids of one reply's requests.
#[derive(Default)]
pub(super) struct OnTheWire {
    /// By a tool's own name, the plain one it goes by.
    plain: HashMap<String, String>,
    /// The ids that calls go by here, those given to a reply that broke off
    /// among them: they have been shown.
    used: HashSet<String>,
    /// By the server's id, the one a call of the reply under way goes by here.
    now: HashMap<String, String>,
}

impl OnTheWire {
    pub(super) fn of(body: &Value) -> Self {
        let called = messages(body).flat_map(|message| names(message.get("tool_calls")));
        let known: Vec<&str> = names(body.get("tools")).chain(called).collect();
        let mut taken: HashSet<String> =
            known.iter().filter(|name| is_plain(name)).map(|name| name.to_string()).collect();
        let mut others = HashMap::new();
        for name in known {
            if is_plain(name) || others.contains_key(name) {
                continue;
            }
            let mut other = plain(name);
            // Two that differ only in what was replaced, or one with nothing else in it.
            if taken.contains(&other) || !other.contains(|c: char| c.is_ascii_alphanumeric()) {
                other = cap_function_name(&format!("{other}_{:08x}", stable_hash(name)));
            }
            taken.insert(other.clone());
            others.insert(name.to_string(), other);
        }
        let calls = messages(body).filter_map(|message| message["tool_calls"].as_array()).flatten();
        let used = calls.filter_map(|call| call["id"].as_str()).map(str::to_string).collect();
        Self { plain: others, used, now: HashMap::new() }
    }

    /// Puts the plain names in a request.
    pub(super) fn send(&mut self, body: &mut Value) {
        self.now.clear();
        if self.plain.is_empty() {
            return;
        }
        let rename = |one: &mut Value| {
            if let Some(name) = one.pointer_mut("/function/name") {
                if let Some(plain) = name.as_str().and_then(|name| self.plain.get(name)) {
                    *name = plain.as_str().into();
                }
            }
        };
        if let Some(choice) = body.get_mut("tool_choice") {
            rename(choice);
        }
        let mut each = |list: &str, change: &dyn Fn(&mut Value)| {
            let list = body.get_mut(list).and_then(Value::as_array_mut);
            list.into_iter().flatten().for_each(change);
        };
        each("tools", &rename);
        each("messages", &|message| calls_of(message).iter_mut().for_each(rename));
    }

    /// The own name of the tool a server called by its plain one.
    pub(super) fn own_name(&self, name: &mut String) {
        if let Some((own, _)) = self.plain.iter().find(|(_, plain)| *plain == name) {
            own.clone_into(name);
        }
    }

    /// The id a call goes by here that the server gave this one.
    pub(super) fn own_id(&mut self, id: &mut String) {
        if let Some(own) = self.now.get(id) {
            own.clone_into(id);
            return;
        }
        let own = distinct(id, &self.used);
        self.used.insert(own.clone());
        self.now.insert(std::mem::replace(id, own.clone()), own);
    }

    /// The completion with every call as it goes by here.
    pub(super) fn receive(&mut self, completion: &mut Value) {
        let Some(message) = completion.pointer_mut("/choices/0/message") else {
            return;
        };
        for call in calls_of(message) {
            if let Some(Value::String(name)) = call.pointer_mut("/function/name") {
                self.own_name(name);
            }
            if let Some(Value::String(id)) = call.get_mut("id") {
                self.own_id(id);
            }
        }
    }
}

/// `id`, or one like it while a call in `used` goes by it.
fn distinct(id: &str, used: &HashSet<String>) -> String {
    if !used.contains(id) {
        return id.to_string();
    }
    let stem = id.trim_end_matches(|c: char| c.is_ascii_digit());
    let number: u32 = id[stem.len()..].parse().unwrap_or(0);
    let mut others = (1..).map(|n| format!("{stem}{}", u64::from(number) + n));
    others.find(|other| !used.contains(other)).unwrap_or_default()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn tool(name: &str) -> Value {
        json!({ "type": "function", "function": { "name": name } })
    }

    #[test]
    fn every_tool_has_a_plain_name_of_its_own() {
        let long = "list_".repeat(20);
        let own = ["files.read", "files read", "files_read", "21st_magic", "-dash", "搜索", "天气", &long];
        let mut body = json!({
            "tools": own.map(tool), "tool_choice": tool("files.read"),
            "messages": [{ "role": "assistant", "tool_calls": [tool("files.read"), tool("gone.since")] }],
        });
        let mut wire = OnTheWire::of(&body);
        wire.send(&mut body);
        let sent: Vec<String> = names(body.get("tools")).map(str::to_string).collect();
        assert!(sent.iter().all(|name| is_plain(name)), "{sent:?}");
        assert_eq!(sent.iter().collect::<HashSet<_>>().len(), own.len(), "{sent:?}");
        // The one that is plain keeps its name.
        assert_eq!([&sent[2], &sent[3]], ["files_read", "_21st_magic"]);
        let called: Vec<&str> = names(body.pointer("/messages/0/tool_calls")).collect();
        assert_eq!(called, [sent[0].as_str(), "gone_since"]);
        assert_eq!(body["tool_choice"]["function"]["name"], json!(sent[0]));
        let back: Vec<String> = sent.into_iter().map(|mut name| { wire.own_name(&mut name); name }).collect();
        assert_eq!(back, own);
    }

    #[test]
    fn an_id_that_is_taken_is_counted_on() {
        let used = HashSet::from(["call_0", "call_1", "a", "7"].map(str::to_string));
        for (id, own) in [("call_0", "call_2"), ("call_9", "call_9"), ("a", "a1"), ("7", "8")] {
            assert_eq!(distinct(id, &used), own);
        }
    }
}
