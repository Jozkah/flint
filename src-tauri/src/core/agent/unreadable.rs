//! Replies the server could not read itself.
//!
//! A server takes what its model writes apart into text, thinking and tool
//! calls. One bracket missing and it cannot, and then it answers with an error
//! although nothing was wrong with the request. The same request comes out right
//! the next time as often as not. The app draws the same line
//! (`web-app/src/lib/unreadableReply.ts`).

use std::sync::LazyLock;

use regex::Regex;
use serde_json::{json, Value};

/// How many times one reply is asked for again after such a failure.
pub(super) const MAX_SLIPS: u32 = 5;

type Pattern = LazyLock<Option<Regex>>;

fn pattern(words: &str) -> Option<Regex> {
    Regex::new(&format!("(?i){words}")).ok()
}

/// Said of what a model wrote and of nothing else, whatever the status.
static OF_A_REPLY: Pattern = LazyLock::new(|| {
    pattern(
        &[
            // llama.cpp, and LM Studio, which runs it.
            r"output that does not match the expected|failed to parse input at pos",
            // LM Studio, Ollama.
            r"failed to parse tool call:|error parsing tool call",
            // vLLM and others that read OpenAI's open models.
            r"unexpected tokens remaining in message header|unexpected token \d+ while expecting",
            // Groq, Cerebras: `failed_generation` holds what the model wrote.
            r"failed[_ ]generation|tool_use_failed|failed to (?:call a function|generate tool)|tool call validation failed",
            r"model (?:generated output that could not be parsed|produced invalid content)",
            r"undeclared or disallowed (?:function|tool)",
            // The codes of oMLX, Gemini and Bedrock.
            r"(?:invalid|incomplete|unexpected)_tool_call\b|malformed_(?:function|tool|model|response)",
        ]
        .join("|"),
    )
});

/// What one parser or another says, each in its own words.
static PARSED: Pattern = LazyLock::new(|| {
    pattern(r"\b(?:tool|function|call|arguments?|parameters?|arg_key|json|xml)s?\b|invalid character '")
});
static FAULT: Pattern = LazyLock::new(|| {
    pattern(
        r"\b(?:pars(?:e|ing)|invalid|incomplete|unfinished|unterminated|malformed|mismatched|missing|empty|repeated|(?:un)?expected|ended inside|no tool calls? found|not (?:declared|found))\b",
    )
});
/// llama.cpp about the request: what it was sent, not what its model wrote.
static OF_THE_REQUEST: Pattern = LazyLock::new(|| {
    pattern(
        r"failed to parse (?:messages|tools|request|grammar)\b|tool call arguments as json|\bjinja\b|parser for this template|json schema (?:error|conversion)",
    )
});

/// Whether a failure was one of reading the reply. A server that calls it its
/// own fault, or tells it in the middle of the reply, need not say so for
/// certain; a 502 and its like come from what stands before the server.
/// `status` is the HTTP status, or none for an error inside the stream.
pub(super) fn is_one(said: &str, status: Option<u16>) -> bool {
    let says = |pattern: &Pattern| pattern.as_ref().is_some_and(|re| re.is_match(said));
    says(&OF_A_REPLY)
        || (matches!(status, None | Some(500))
            && says(&PARSED)
            && says(&FAULT)
            && !says(&OF_THE_REQUEST))
}

/// What the log says of a failure. This one quotes what the model wrote, which is
/// not for whoever gets to read the log.
pub(super) fn for_the_log(said: &str) -> &str {
    if is_one(said, None) {
        "the reply could not be read"
    } else {
        said
    }
}

/// Both ends of what the server says: the fault is named before or after what it
/// quotes.
pub(super) fn in_short(said: &str) -> String {
    const HALF: usize = 150;
    let json = serde_json::from_str::<Value>(said).unwrap_or_default();
    let message = ["/error/message", "/message", "/error"].iter().find_map(|at| json.pointer(at)?.as_str());
    let said = message.unwrap_or(said).split_whitespace().collect::<Vec<_>>().join(" ");
    let length = said.chars().count();
    if length <= 2 * HALF {
        return said;
    }
    let first: String = said.chars().take(HALF).collect();
    let last: String = said.chars().skip(length - HALF).collect();
    format!("{first} … {last}")
}

/// Tells the model what was wrong with its last reply to `body`. Without that,
/// one that is not left to chance writes the same thing again. `goes_on` is
/// whether the request asks for the rest of a reply.
pub(super) fn tell(body: &mut Value, fault: &str, goes_on: bool) {
    let offers = body["tools"].as_array().is_some_and(|tools| !tools.is_empty());
    let first = if goes_on {
        format!("What you wrote after them could not be read: {fault}\n")
    } else {
        format!("Your last reply could not be read: {fault}\nWrite it again. ")
    };
    let then = if offers && body["tool_choice"] != "none" {
        "If you call a tool, use its exact name and give its arguments as valid JSON that fits its schema."
    } else {
        "Answer in words, without calling a tool."
    };
    say(body, &(first + then));
}

/// Adds `words` to what the user of `body` said last.
pub(super) fn say(body: &mut Value, words: &str) {
    let Some(messages) = body.get_mut("messages").and_then(Value::as_array_mut) else {
        return;
    };
    match messages.last_mut().filter(|last| last["role"] == "user").map(|last| &mut last["content"]) {
        Some(Value::String(text)) => text.push_str(&format!("\n\n{words}")),
        Some(Value::Array(parts)) => parts.push(json!({ "type": "text", "text": words })),
        _ => messages.push(json!({ "role": "user", "content": words })),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn what_the_model_wrote_is_not_for_the_log() {
        let quoted = r#"500: error parsing tool call: raw='{"text": "private"', err=unexpected end of JSON input"#;
        assert_eq!(for_the_log(quoted), "the reply could not be read");
        assert_eq!(for_the_log("503: overloaded"), "503: overloaded");
    }

    #[test]
    fn the_words_tell_a_reply_from_a_request() {
        let list = include_str!("../../../../web-app/src/lib/unreadableReply.fixtures.json");
        let list: std::collections::HashMap<String, Vec<(String, Option<u16>)>> =
            serde_json::from_str(list).expect("fixtures");
        for (of, wordings) in list {
            for (said, status) in wordings {
                assert_eq!(is_one(&said, status), of == "reply", "{said} ({status:?})");
            }
        }
    }
}
