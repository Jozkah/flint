//! What a server will not have, learned from what it refuses.
//!
//! Servers that speak the same protocol take different requests, and which ones
//! shows only when one is refused. A refusal that names what it is about is
//! answered with a request that heeds it, and the server's model is asked like
//! that from the start for as long as this process runs. The app does the same
//! for its own requests (`web-app/src/lib/model/serverQuirks.ts`).

use std::collections::BTreeMap;
use std::sync::{LazyLock, Mutex, MutexGuard};

use regex::Regex;
use serde_json::Value;

use super::learned_window::is_outgrown_by;
use super::unreadable;
use super::upstream::{log_brief, log_safe_upstream_url};
use crate::core::openai_schema::normalize_openai_tools_in_chat_body;

mod beside_tools;
mod call_ids;
mod definitions;
mod past_calls;
mod pictures;
mod settings;
mod signatures;
mod thinking;
mod turns;

pub(super) use beside_tools::goes_over_responses;
pub(super) use signatures::{sign, signature_of};
pub(super) use thinking::is_not_taken as takes_no_thinking;

/// How often one reply is asked for in another way. Each time follows a refusal
/// that taught something; this only ends a server that is never content.
pub(super) const MAX_ROUNDS: u32 = 20;

/// What is known of one model at one address.
#[derive(Default)]
struct Known {
    turns: turns::Turns,
    call_ids: call_ids::CallIds,
    pictures: pictures::Pictures,
    definitions: definitions::Definitions,
    past_calls: past_calls::PastCalls,
    settings: settings::Settings,
    thinking: thinking::Thinking,
    beside_tools: beside_tools::BesideTools,
    signatures: signatures::Signatures,
}

impl Known {
    fn fit(&self, url: &str, body: &mut Value) {
        self.pictures.fit(body);
        self.turns.fit(body);
        self.call_ids.fit(body);
        self.definitions.fit(body);
        settings::without_tools_no_choice(body);
        self.past_calls.fit(body);
        self.settings.fit(body);
        self.thinking.fit(url, body);
        self.beside_tools.fit(body);
        self.signatures.fit(url, body);
    }

    fn learn(&mut self, refused: &Refused<'_>, complaint: &str, words: &str, sentences: &str) {
        // Of a reply, but Groq reads the calls of a conversation like one.
        if unreadable::is_one(complaint, refused.status) {
            self.past_calls.learn(complaint, refused.sent);
            return;
        }
        // It names the effort as well, and there is nothing wrong with that.
        if self.beside_tools.learn(complaint) {
            return;
        }
        // Each reads it: one refusal can name more than one thing.
        let mut understood = self.thinking.learn(complaint, refused.sent);
        understood |= self.settings.learn(complaint, sentences, refused);
        understood |= self.signatures.learn(complaint, refused.sent);
        understood |= self.turns.learn(complaint, refused.sent);
        understood |= self.call_ids.learn(complaint);
        understood |= self.pictures.learn(complaint, refused.sent);
        understood |= self.past_calls.learn(complaint, refused.sent);
        understood = understood || self.definitions.learn(words, refused.sent);
        if !understood && !self.beside_tools.turned_away(refused, complaint) {
            self.settings.suspect(complaint, refused);
        }
    }
}

/// By address and model.
static KNOWN: Mutex<BTreeMap<(String, String), Known>> = Mutex::new(BTreeMap::new());

fn known() -> MutexGuard<'static, BTreeMap<(String, String), Known>> {
    KNOWN.lock().unwrap_or_else(|e| e.into_inner())
}

pub(super) fn model_of(body: &Value) -> &str {
    body.get("model").and_then(Value::as_str).unwrap_or_default()
}

/// `body`, a chat request in OpenAI's shape, as the server at `url` is known to
/// take it.
pub(super) fn fit(url: &str, mut body: Value) -> Value {
    normalize_openai_tools_in_chat_body(&mut body);
    let key = (url.to_string(), model_of(&body).to_string());
    match known().get(&key) {
        Some(known) => known.fit(url, &mut body),
        // Some makers' wishes are known beforehand.
        None => Known::default().fit(url, &mut body),
    }
    body
}

/// A request that was refused.
pub(super) struct Refused<'a> {
    pub(super) url: &'a str,
    /// What was sent, as [`fit`] gave it.
    pub(super) sent: &'a Value,
    /// The HTTP status, or none for an error inside the stream.
    pub(super) status: Option<u16>,
    /// The most the reply could run to. A provider's own format can name a
    /// limit where `sent` has none.
    pub(super) reply_limit: Option<u64>,
}

/// Reads what the server `said` against a request. True when the same request
/// goes out differently from now on.
pub(super) fn learn(refused: &Refused<'_>, said: &str) -> bool {
    let Refused { url, sent, .. } = *refused;
    let model = model_of(sent);
    let complaint = without_model(complaint(said), model);
    let words = without_model(words_of(&Value::from(said)), model);
    let sentences = without_model(sentences_of(&Value::from(said)), model);
    known()
        .entry((url.to_string(), model.to_string()))
        .or_default()
        .learn(refused, &complaint, &words, &sentences);
    let learned = fit(url, sent.clone()) != *sent;
    if learned {
        log::warn!(
            "agent: {} refused a request to {model} and is asked in another way: {}",
            log_safe_upstream_url(url),
            log_brief(said),
        );
    }
    learned
}

/// A request was refused because the conversation and the reply do not fit into
/// the model's window together. True when nobody had asked for a reply that
/// long, and a shorter one is asked for from now on. A conversation that is too
/// long by itself is not helped by that.
pub(super) fn make_room(refused: &Refused<'_>, said: &str) -> bool {
    let Refused { url, sent, .. } = *refused;
    if is_outgrown_by(sent, said) {
        return false;
    }
    known()
        .entry((url.to_string(), model_of(sent).to_string()))
        .or_default()
        .settings
        .make_room(refused, said)
}

/// Notes that the server answered a request as it was `sent`.
pub(super) fn answered(url: &str, sent: &Value, completion: &Value) {
    let mut known = known();
    let known = known.entry((url.to_string(), model_of(sent).to_string())).or_default();
    known.beside_tools.answered(sent);
    known.settings.answered();
    known.signatures.answered(completion);
}

/// Notes that the server did not answer `sent`, whatever was left out of it.
pub(super) fn gave_up(url: &str, sent: &Value) {
    if let Some(known) = known().get_mut(&(url.to_string(), model_of(sent).to_string())) {
        known.beside_tools.gave_up();
        known.settings.gave_up();
    }
}

/// A refusal without what it quotes of the request: a conversation about the
/// temperature says nothing about the setting.
fn complaint(said: &str) -> String {
    match serde_json::from_str::<Value>(said) {
        Ok(mut json) => {
            forget_quotes(&mut json);
            json.to_string()
        }
        Err(_) => without_quotes(said),
    }
}

/// Only its words. A number beside them is a status, a code, or a place in the
/// request.
fn sentences_of(said: &Value) -> String {
    match said {
        Value::String(text) => match serde_json::from_str::<Value>(text) {
            Ok(json) if json.is_object() || json.is_array() => sentences_of(&json),
            _ => without_quotes(text),
        },
        Value::Array(parts) => parts.iter().map(sentences_of).collect::<Vec<_>>().join(" "),
        Value::Object(map) => {
            let no_words = ["code", "status", "type", "id", "request_id"];
            let said = map.iter().filter(|(key, _)| !is_quote(key) && !no_words.contains(&key.as_str()));
            said.map(|(_, value)| sentences_of(value)).collect::<Vec<_>>().join(" ")
        }
        _ => String::new(),
    }
}

/// The same without the JSON around it: only the words, and places in the
/// request as `tools.3.function`.
fn words_of(said: &Value) -> String {
    match said {
        // One service passes on what another said.
        Value::String(text) => match serde_json::from_str::<Value>(text) {
            Ok(json) if json.is_object() || json.is_array() => words_of(&json),
            _ => text.clone(),
        },
        Value::Array(parts) => {
            let between = if parts.iter().any(Value::is_object) { " " } else { "." };
            parts.iter().map(words_of).collect::<Vec<_>>().join(between)
        }
        Value::Object(map) => {
            let said = map.iter().filter(|(key, _)| !is_quote(key));
            said.map(|(_, value)| words_of(value)).collect::<Vec<_>>().join(" ")
        }
        Value::Null => String::new(),
        other => other.to_string(),
    }
}

/// The name of a model may have a date in it, which reads like a limit.
fn without_model(text: String, model: &str) -> String {
    if model.len() > 3 { text.replace(model, "") } else { text }
}

/// What is looked for in a refusal, whatever its case.
type Pattern = LazyLock<Option<Regex>>;

fn pattern(words: &str) -> Option<Regex> {
    Regex::new(&format!("(?i){words}")).ok()
}

fn says(said: &str, pattern: &Pattern) -> bool {
    pattern.as_ref().is_some_and(|re| re.is_match(said))
}

/// FastAPI servers repeat the part of the request they object to.
fn is_quote(key: &str) -> bool {
    key == "input" || key == "ctx"
}

/// vLLM does so in the middle of its words.
static QUOTED: Pattern = Pattern::new(|| pattern(r#"(?:'(?:input|ctx)'|"(?:input|ctx)")\s*:\s*"#));

fn without_quotes(text: &str) -> String {
    let mut kept = String::new();
    let mut rest = text;
    while let Some(quoted) = QUOTED.as_ref().and_then(|quoted| quoted.find(rest)) {
        kept.push_str(&rest[..quoted.start()]);
        rest = after_value(&rest[quoted.end()..]);
    }
    kept + rest
}

/// What follows the value `text` begins with, written in JSON's way or in
/// Python's.
fn after_value(text: &str) -> &str {
    let mut depth = 0;
    let mut quote = None;
    let mut chars = text.char_indices();
    while let Some((at, c)) = chars.next() {
        match (quote, c) {
            (Some(_), '\\') => _ = chars.next(),
            (Some(mark), c) if c == mark => quote = None,
            (Some(_), _) => {}
            (None, '"' | '\'') => quote = Some(c),
            (None, '{' | '[' | '(') => depth += 1,
            (None, '}' | ']' | ')') if depth == 0 => return &text[at..],
            (None, '}' | ']' | ')') => depth -= 1,
            _ => {}
        }
    }
    ""
}

fn forget_quotes(json: &mut Value) {
    match json {
        Value::Object(map) => {
            map.retain(|key, _| !is_quote(key));
            map.values_mut().for_each(forget_quotes);
        }
        Value::Array(items) => items.iter_mut().for_each(forget_quotes),
        Value::String(text) => *text = without_quotes(text),
        _ => {}
    }
}
