//! A model its service does not have: shut down, renamed, never there, or not
//! for this key. What the services say of it is meant for developers, and some
//! say no more than "model: claude-3-5-haiku-latest". The app reads the same
//! words (`web-app/src/lib/model/missingModel.ts`).

use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;
use tauri_plugin_agent_tools::harness_error::MODEL_NOT_OFFERED;

static SAYS_SO: LazyLock<Option<Regex>> = LazyLock::new(|| {
    // "model", and its name if that comes next: a word that is not only letters.
    let model = r"\bmodel:? (?:\S*[^\sa-z]\S* )?";
    let wordings = [
        // OpenAI, Groq, xAI, Qwen, vLLM; DeepSeek.
        format!("{model}(?:does not|doesn.t|not) exist"),
        // OpenAI, Groq, Google, Cohere.
        format!(r"{model}(?:has been|was|is) (?:deprecated|decommissioned|removed|retired|discontinued|shut ?down|no longer (?:available|supported))"),
        // NVIDIA, Amazon.
        r"reached (?:its|the) end of (?:its )?life".to_string(),
        // Claude, Ollama, Fireworks; Google; Kimi; NVIDIA.
        format!("{model}(?:was |is )?not found"),
        r"\bmodels/\S+ is not found|not found the model|function \S+: not found for account".to_string(),
        r"(?m:^model: \S+\s*$)".to_string(),
        // OpenRouter. Its other endpoints that are not found are for a wish of the request.
        "no endpoints found for|is not a valid model id".to_string(),
        // Together; Hugging Face; Codex.
        r"unable to access model|requested model (?:\S+ )?is not supported|model is not supported when using".to_string(),
        // Amazon; Azure.
        "model identifier is invalid|on-demand throughput isn.t supported|deployment for this resource does not exist".to_string(),
    ];
    Regex::new(&format!("(?i){}", wordings.join("|"))).ok()
});
/// Mistral, Perplexity, LiteLLM, LM Studio, Z.ai, MiniMax. One word after it
/// makes it about something else.
static INVALID: LazyLock<Option<Regex>> =
    LazyLock::new(|| Regex::new(r"(?i)\b(?:invalid|unknown) model\b(?: (\w+))?").ok());

fn says_so(text: &str) -> bool {
    let of_the_model = |find: regex::Captures<'_>| {
        let next = find.get(1).map(|word| word.as_str().to_ascii_lowercase());
        !matches!(next.as_deref(), Some("output" | "response" | "parameter" | "setting"))
    };
    SAYS_SO.as_ref().is_some_and(|re| re.is_match(text))
        || INVALID.as_ref().is_some_and(|re| re.captures_iter(text).any(of_the_model))
}

/// Whether a service `said` that it does not have the model.
pub(super) fn is_one(said: &str) -> bool {
    match serde_json::from_str::<Value>(said) {
        Ok(json) if json.is_object() || json.is_array() => any_text(&json),
        _ => says_so(said),
    }
}

fn any_text(json: &Value) -> bool {
    match json {
        Value::String(text) => is_one(text),
        Value::Array(parts) => parts.iter().any(any_text),
        Value::Object(map) => map.values().any(any_text),
        _ => false,
    }
}

/// Such a failure with what can be done about it first, and then the service's
/// own words.
pub(super) fn explained(error: &str, model: &str) -> String {
    format!(
        "{MODEL_NOT_OFFERED} {model} (any more), or the key has no access to it. Pick another model.\n\n{error}"
    )
}
