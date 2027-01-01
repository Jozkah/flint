//! Context limits learned from the provider's own overflow errors.
//!
//! Many servers do not say how long a remote model's window is, so proactive
//! compaction assumed the documented 128K default for it. (Where the model list
//! says it, `cli::listed_window` records it here too.) When a provider rejects
//! a request for length it usually says what the limit is ("maximum context
//! length is 8192 tokens", "prompt is too long: 210000 tokens > 200000
//! maximum"). This module reads that number and remembers it per model for the
//! life of the process, so the next run compacts before the limit instead of
//! learning it from another failure.
//!
//! A configured `context_window` always wins; this only fills the gap when there
//! is none. A number outside a sane range is ignored: a provider error that
//! mentions some other count must not shrink the window to nothing.

use std::collections::HashMap;
use std::sync::Mutex;

use regex::Regex;
use serde_json::Value;

use super::compaction_policy::{estimate_message_tokens, estimate_tokens_str};

/// Smallest window worth learning. Below this the number is something else.
const MIN_WINDOW: u64 = 1_024;
/// Largest window worth learning.
const MAX_WINDOW: u64 = 10_000_000;

static LEARNED: Mutex<Option<HashMap<String, u64>>> = Mutex::new(None);

/// The context limit a provider overflow message states, if it states one.
pub(crate) fn parse_context_limit(message: &str) -> Option<u64> {
    use std::sync::OnceLock;
    static PATTERNS: OnceLock<Vec<Regex>> = OnceLock::new();
    let patterns = PATTERNS.get_or_init(|| {
        [
            // llama-server: "n_ctx = 4096", or in the body, "n_ctx":4096; LM
            // Studio: "n_keep (5291) >= n_ctx (4096)".
            r"(?i)\bn_ctx\W{1,4}(\d[\d,_]*)",
            // OpenAI, vLLM, Azure: "maximum context length is 8192 tokens"; LM
            // Studio: "context length of only 4096"; "context size is 32768".
            r"(?i)context (?:window|size|length) (?:is|of)(?: only)? (\d[\d,_]*)",
            // llama-server: "exceeds the available context size (16384 tokens)".
            r"(?i)context (?:window|size|length) \((\d[\d,_]*)",
            // Anthropic: "prompt is too long: 210000 tokens > 200000 maximum", and
            // with the reply counted in: "context limit: 188240 + 21333 > 200000".
            r"(?i)prompt is too long: *\d[\d,_]* tokens? *> *(\d[\d,_]*)",
            r"(?i)context limit: *\d[\d,_]* *\+ *\d[\d,_]* *> *(\d[\d,_]*)",
            // Gemini: "exceeds the maximum number of tokens allowed (1048576)".
            r"(?i)maximum number of tokens allowed *\((\d[\d,_]*)\)",
            // OpenAI's newer models: "exceed the configured limit of 272000
            // tokens"; Copilot: "exceeds the limit of 128000".
            r"(?i)exceeds? the (?:configured )?limit of (\d[\d,_]*)",
            // xAI, Cerebras, Kimi, Mistral, Qwen.
            r"(?i)maximum prompt length is (\d[\d,_]*)",
            r"(?i)while limit is (\d[\d,_]*)",
            r"(?i)model token limit: *(\d[\d,_]*)",
            r"(?i)too large for model with (\d[\d,_]*)",
            r"(?i)range of input length should be \[\d+, *(\d[\d,_]*)\]",
            // Groq and OpenAI, on a plan that takes less in a minute than this
            // one request: "Request too large for … (TPM): Limit 6000".
            r"(?i)request too large for\b.{0,200}?limit (\d[\d,_]*)",
        ]
        .iter()
        .filter_map(|p| Regex::new(p).ok())
        .collect()
    });
    patterns.iter().find_map(|re| {
        let digits: String = re
            .captures(message)?
            .get(1)?
            .as_str()
            .chars()
            .filter(char::is_ascii_digit)
            .collect();
        let n: u64 = digits.parse().ok()?;
        (MIN_WINDOW..=MAX_WINDOW).contains(&n).then_some(n)
    })
}

/// Whether `refusal` names a window that the request `sent` is too long for,
/// however short its reply. An eighth is left for what the estimate gets wrong.
pub(crate) fn is_outgrown_by(sent: &Value, refusal: &str) -> bool {
    let Some(window) = parse_context_limit(refusal) else {
        return false;
    };
    let list = |key: &str| sent.get(key).and_then(Value::as_array).into_iter().flatten();
    let messages: u64 = list("messages").map(estimate_message_tokens).sum();
    let tools: u64 = list("tools").map(|tool| estimate_tokens_str(&tool.to_string())).sum();
    messages + tools > window + window / 8
}

/// Remember `tokens` as the window of `model`. A smaller number replaces a
/// larger one (a limit only ever turns out lower than assumed); a larger one
/// never replaces a smaller one the provider has already confirmed.
pub(crate) fn record(model: &str, tokens: u64) {
    if model.is_empty() || !(MIN_WINDOW..=MAX_WINDOW).contains(&tokens) {
        return;
    }
    let mut table = LEARNED.lock().unwrap();
    let table = table.get_or_insert_with(HashMap::new);
    let entry = table.entry(model.to_string()).or_insert(tokens);
    *entry = (*entry).min(tokens);
}

/// The window learned for `model`, if any.
pub(crate) fn lookup(model: &str) -> Option<u64> {
    LEARNED.lock().unwrap().as_ref()?.get(model).copied()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn reads_the_limit_from_each_provider_wording() {
        let cases = [
            (
                "This model's maximum context length is 8192 tokens. However, you requested 9000 tokens",
                8_192,
            ),
            ("maximum context length is 262,144 tokens", 262_144),
            (
                "the request exceeds the available context size, try increasing it: n_prompt_tokens=9000, n_ctx=4096",
                4_096,
            ),
            ("prompt is too long: 210000 tokens > 200000 maximum", 200_000),
            (
                "input token count (1200000) exceeds the maximum number of tokens allowed (1048576)",
                1_048_576,
            ),
            (
                "request (17284 tokens) exceeds the available context size (16384 tokens), try increasing it",
                16_384,
            ),
            (r#"{"error":{"type":"exceed_context_size_error","n_prompt_tokens":4267,"n_ctx":4096}}"#, 4_096),
            ("input length and `max_tokens` exceed context limit: 188240 + 21333 > 200000", 200_000),
            ("Input tokens exceed the configured limit of 272000 tokens. Your messages resulted in 281273 tokens.", 272_000),
            ("This model's maximum prompt length is 131072 but the request contains 537812 tokens.", 131_072),
            ("Current length is 10889 while limit is 8192", 8_192),
            ("prompt token count of 140000 exceeds the limit of 128000", 128_000),
            ("Input length (265330) exceeds model's maximum context length (262144).", 262_144),
            ("However, the model is loaded with context length of only 4096 tokens", 4_096),
            ("n_keep (5291) >= n_ctx (4096)", 4_096),
            ("Your request exceeded model token limit: 262144 (requested: 300000)", 262_144),
            ("Prompt contains 40000 tokens and 0 draft tokens, too large for model with 32768 maximum context length", 32_768),
            ("Prompt has 140,000 tokens, but the configured context size is 131,072 tokens", 131_072),
            ("Range of input length should be [1, 129024]", 129_024),
            ("Request too large for model `llama-3.3-70b` on tokens per minute (TPM): Limit 6000, Requested 6294", 6_000),
        ];
        for (message, expected) in cases {
            assert_eq!(parse_context_limit(message), Some(expected), "{message}");
        }
    }

    #[test]
    fn ignores_messages_with_no_limit_or_an_absurd_one() {
        assert_eq!(parse_context_limit("invalid api key"), None);
        assert_eq!(parse_context_limit("context length exceeded"), None);
        assert_eq!(parse_context_limit("maximum context length is 12 tokens"), None);
        assert_eq!(parse_context_limit("maximum context length is 99999999999 tokens"), None);
    }

    #[test]
    fn a_request_is_too_long_itself_only_where_it_is_clearly_so() {
        let refusal = "maximum context length is 8000 tokens";
        let asking = |said: usize, tools: usize| {
            json!({
                "messages": [{ "role": "user", "content": "word".repeat(said) }],
                "tools": [{ "function": { "name": "look", "description": "word".repeat(tools) } }],
            })
        };
        assert!(is_outgrown_by(&asking(9_200, 0), refusal));
        assert!(is_outgrown_by(&asking(4_000, 5_200), refusal), "tools count as well");
        assert!(!is_outgrown_by(&asking(8_500, 0), refusal), "the estimate may be off");
        assert!(!is_outgrown_by(&asking(9_200, 0), "context length exceeded"));
        assert!(!is_outgrown_by(&json!({ "model": "m" }), refusal));
    }

    #[test]
    fn a_small_learned_window_still_gives_a_compaction_threshold() {
        use crate::core::agent::compaction_policy as cpol;
        // The default reserve is larger than any small window: the run clamps
        // it to a quarter of the learned window, so it still starts.
        for window in [1_024u64, 4_096, 8_192, 16_384] {
            let reserve = 16_384u64.min(window / 4);
            let cfg = cpol::WindowConfig::from_config(Some(window), Some(reserve));
            assert!(cpol::thresholds(&cfg).is_ok() || window <= 2_048, "window {window}");
        }
    }

    #[test]
    fn remembers_the_lowest_limit_a_model_has_shown() {
        record("learned-test/model-a", 32_768);
        assert_eq!(lookup("learned-test/model-a"), Some(32_768));
        record("learned-test/model-a", 16_384);
        assert_eq!(lookup("learned-test/model-a"), Some(16_384));
        record("learned-test/model-a", 65_536);
        assert_eq!(lookup("learned-test/model-a"), Some(16_384));
        assert_eq!(lookup("learned-test/never-seen"), None);
        record("", 8_192);
        record("learned-test/model-b", 10);
        assert_eq!(lookup("learned-test/model-b"), None);
    }
}
