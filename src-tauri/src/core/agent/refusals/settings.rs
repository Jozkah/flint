//! The settings of a request: how it is answered, not what it asks. No message
//! is worth failing over one of those.

use std::collections::BTreeSet;

use regex::Regex;
use serde_json::{json, Value};

use super::{pattern, says, Pattern, Refused};

/// What a request is about. Everything else in it is a setting.
const ESSENTIAL: &[&str] = &["model", "stream", "messages", "tools", "response_format"];

const EFFORT: &str = "reasoning_effort";
const LIMIT: &str = "max_tokens";
/// What OpenAI's newer models call it.
const COMPLETION_LIMIT: &str = "max_completion_tokens";

/// `max_tokens` in any of its spellings.
static NAMES_LIMIT: Pattern = Pattern::new(|| {
    pattern("max[ _]?(output|completion|new)?[ _]?tokens|maximum tokens you requested")
});
static WANTS_COMPLETION_LIMIT: Pattern =
    Pattern::new(|| pattern(r"\buse\b.{0,3}max_completion_tokens"));
static NUMBER: Pattern = Pattern::new(|| pattern(r"\d{1,3}(?:,\d{3})+\b|\d+"));
/// What a refused effort is called where it is not called by its name.
static ABOUT_THINKING: Pattern = Pattern::new(|| {
    pattern(
        "reasoning|effort|thinking|unknown (parameter|field)|unrecognized (request )?(argument|parameter|field)|unsupported (parameter|value)|extra inputs",
    )
});

/// In a refusal of too much text: the reply is counted in.
static NAMES_THE_REPLY: Pattern = Pattern::new(|| pattern("max_tokens|completion"));

/// What a reply is held to where its length has to give way.
const SHORT_REPLY: u64 = 4_096;

/// Below this a number in a refusal is not a limit on a reply.
const LEAST_LIMIT: u64 = 256;
/// Nor are these: written before its words, they are what it came with.
const STATUSES: &[u64] = &[400, 404, 413, 422, 500];

/// What one model at one address does not take.
#[derive(Default)]
pub(super) struct Settings {
    known: Known,
    /// What was known before the refusals of a request that is not answered yet.
    /// Where leaving things out was no help, they were not to blame.
    before: Option<Known>,
    /// An effort that is left out on a guess.
    suspect: Option<String>,
}

#[derive(Clone, Default)]
struct Known {
    without: BTreeSet<String>,
    /// One by one: a model may take some efforts and not others.
    efforts: BTreeSet<String>,
    /// The longest reply it gives.
    most: Option<u64>,
    /// The provider's format named a limit nobody had asked for.
    name_most: bool,
    completion_limit: bool,
}

/// OpenAI, Azure, Claude and Bedrock refuse a word on how to choose among tools
/// where there are none.
pub(super) fn without_tools_no_choice(body: &mut Value) {
    let tools = body.get("tools").and_then(Value::as_array);
    if tools.is_some_and(|tools| !tools.is_empty()) {
        return;
    }
    if let Some(body) = body.as_object_mut() {
        for key in ["tools", "tool_choice", "parallel_tool_calls"] {
            body.remove(key);
        }
    }
}

fn effort_of(body: &Value) -> Option<&str> {
    body.get(EFFORT).and_then(Value::as_str)
}

impl Settings {
    pub(super) fn fit(&self, body: &mut Value) {
        let known = &self.known;
        let refused_effort = effort_of(body)
            .is_some_and(|e| known.efforts.contains(e) || self.suspect.as_deref() == Some(e));
        let Some(body) = body.as_object_mut() else {
            return;
        };
        if refused_effort {
            body.remove(EFFORT);
        }
        for key in &known.without {
            // The usage a stream ends with is asked for further down.
            if key == "stream_options" {
                body.insert(key.clone(), Value::Null);
            } else {
                body.remove(key);
            }
        }
        if let Some(most) = known.most {
            let limit = [LIMIT, COMPLETION_LIMIT].into_iter().find(|key| body.contains_key(*key));
            let too_much = match limit {
                Some(key) => body[key].as_u64().is_some_and(|limit| limit > most),
                None => known.name_most,
            };
            if too_much {
                body.insert(limit.unwrap_or(LIMIT).to_string(), json!(most));
            }
        }
        if known.completion_limit {
            if let Some(limit) = body.remove(LIMIT) {
                body.insert(COMPLETION_LIMIT.to_string(), limit);
            }
        }
    }

    /// Whether the refusal is about one of them.
    pub(super) fn learn(&mut self, said: &str, sentences: &str, refused: &Refused<'_>) -> bool {
        self.on_trial(|known| {
            known.learn_limit(said, sentences, refused) || known.learn_names(said, refused.sent)
        })
    }

    fn on_trial(&mut self, learn: impl FnOnce(&mut Known) -> bool) -> bool {
        let before = self.known.clone();
        let learned = learn(&mut self.known);
        if learned {
            self.before.get_or_insert(before);
        }
        learned
    }

    pub(super) fn answered(&mut self) {
        self.before = None;
    }

    pub(super) fn gave_up(&mut self) {
        if let Some(before) = self.before.take() {
            self.known = before;
        }
    }

    /// Puts a refusal nothing else was understood in down to the effort, when it
    /// reads that way. Refused without one as well, a request has something else
    /// wrong with it, and the effort is cleared.
    pub(super) fn suspect(&mut self, said: &str, refused: &Refused<'_>) {
        // Anything else is trouble with the reply, or with the server.
        if !matches!(refused.status, Some(400 | 422)) {
            return;
        }
        self.suspect =
            effort_of(refused.sent).filter(|_| says(said, &ABOUT_THINKING)).map(str::to_string);
    }

    /// See [`super::make_room`].
    pub(super) fn make_room(&mut self, refused: &Refused<'_>, said: &str) -> bool {
        let named = [LIMIT, COMPLETION_LIMIT].iter().any(|key| refused.sent.get(key).is_some());
        let longer = refused.reply_limit.is_some_and(|limit| limit > SHORT_REPLY);
        let gives_way = !named && longer && says(said, &NAMES_THE_REPLY);
        gives_way && self.on_trial(Known::shorten)
    }
}

impl Known {
    /// Holds a reply that nobody gave a limit to the shorter one.
    fn shorten(&mut self) -> bool {
        self.most = Some(SHORT_REPLY);
        self.name_most = true;
        true
    }

    fn learn_limit(&mut self, said: &str, sentences: &str, refused: &Refused<'_>) -> bool {
        let sent = refused.sent;
        let asked = [LIMIT, COMPLETION_LIMIT].into_iter().find(|key| sent[*key].is_u64());
        let Some(limit) = refused.reply_limit.filter(|_| says(said, &NAMES_LIMIT)) else {
            return false;
        };
        if asked == Some(LIMIT) && says(said, &WANTS_COMPLETION_LIMIT) {
            self.completion_limit = true;
        } else if let Some(most) = most_allowed(sentences, limit) {
            self.most = Some(most);
            self.name_most = asked.is_none();
        } else if let Some(key) = asked {
            self.without.insert(key.to_string());
        } else {
            return limit > SHORT_REPLY && self.shorten();
        }
        true
    }

    fn learn_names(&mut self, said: &str, sent: &Value) -> bool {
        let mut learned = false;
        if let Some(effort) = effort_of(sent) {
            if speaks_of(said, EFFORT) || speaks_of(said, "reasoning.effort") {
                self.efforts.insert(effort.to_string());
                learned = true;
            }
        }
        let usage_is_asked_for = sent.get("stream_options") != Some(&Value::Null);
        let refused = sent
            .as_object()
            .into_iter()
            .flat_map(|sent| sent.iter())
            .filter(|(key, value)| match key.as_str() {
                EFFORT | LIMIT | COMPLETION_LIMIT => false,
                // Any other choice is what the request is about.
                "tool_choice" => *value == "auto",
                "stream_options" => false,
                key => !ESSENTIAL.contains(&key),
            })
            .map(|(key, _)| key.as_str())
            .chain(usage_is_asked_for.then_some("stream_options"))
            .filter(|key| speaks_of(said, key));
        for key in refused {
            self.without.insert(key.to_string());
            learned = true;
        }
        learned
    }
}

/// Whether `said` is about the setting `key`, in whichever case it is written.
fn speaks_of(said: &str, key: &str) -> bool {
    let mut camel = String::new();
    for part in key.split('_') {
        let mut letters = part.chars();
        match letters.next() {
            Some(first) if !camel.is_empty() => camel.push(first.to_ascii_uppercase()),
            Some(first) => camel.push(first),
            None => {}
        }
        camel.push_str(letters.as_str());
    }
    // A word that is also an everyday one has to be named as a setting.
    let before = if key.contains(['_', '.']) || key == "temperature" {
        "(?:^|[^A-Za-z0-9_])"
    } else {
        r#"(?:["'`\[.]|(?:argument|param|parameter|field|property|name|key)s?(?: supplied)?:? )"#
    };
    let name = regex::escape(key);
    Regex::new(&format!("(?i){before}(?:{name}|{camel})(?:[^A-Za-z0-9_]|$)"))
        .is_ok_and(|re| re.is_match(said))
}

/// The largest number in `said` that is less than `ours`: what the server allows.
fn most_allowed(said: &str, ours: u64) -> Option<u64> {
    let numbers = NUMBER.as_ref()?;
    let most = numbers
        .find_iter(said)
        .filter_map(|digits| digits.as_str().replace(',', "").parse::<u64>().ok())
        .filter(|n| (LEAST_LIMIT..ours).contains(n) && !STATUSES.contains(n))
        .max()?;
    Some(if said.to_lowercase().contains("exclusive") { most - 1 } else { most })
}
