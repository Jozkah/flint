//! What becomes of the thinking in a model's earlier replies when they go back
//! to it with the history.
//!
//! Over chat/completions it travels as `reasoning_content`, and servers want
//! opposite things of it. With tools in the request, DeepSeek and Kimi refuse
//! every earlier reply that comes without its thinking; Groq, Cerebras and
//! other strict servers refuse every one that comes with it. Which kind a
//! server is shows in its name or in its refusal.

use serde_json::{json, Value};

use super::{model_of, pattern, says, Pattern};

/// What a server wants of it.
#[derive(Clone, Copy, PartialEq)]
enum Wish {
    /// Back, when there are tools in the request.
    Back,
    /// Back, tools or not.
    Always,
    Gone,
}

/// Stands for the thinking of a reply that has none: another model wrote it, or
/// this one did not think. An empty string counts as missing.
const NO_THINKING: &str = " ";

static MAKERS_THAT_ASK: Pattern = Pattern::new(|| pattern("deepseek|kimi|moonshot"));
static NAMES_IT: Pattern = Pattern::new(|| pattern("reasoning[_ ]content"));
static NOT_TAKEN: Pattern = Pattern::new(|| {
    pattern(
        "not (supported|permitted|allowed|recogni[sz]ed)|unsupported|unrecogni[sz]ed|unknown|unexpected|extra (input|field|propert)|additional propert|invalid (value|type|field|parameter|argument|property)",
    )
});
static MISSED: Pattern =
    Pattern::new(|| pattern("must be (passed|provided|included|sent)|missing|required"));

fn wish_in(said: &str) -> Option<Wish> {
    if !says(said, &NAMES_IT) {
        return None;
    }
    // First: a validator that lists every reading of a message it tried has
    // "field required" for the ones that did not apply.
    if says(said, &NOT_TAKEN) {
        return Some(Wish::Gone);
    }
    says(said, &MISSED).then_some(Wish::Back)
}

/// Whether a refusal is about thinking the server does not take back.
pub(in crate::core::agent) fn is_not_taken(said: &str) -> bool {
    wish_in(said) == Some(Wish::Gone)
}

/// The makers that ask for it. A gateway in front of them does not always pass
/// on why it refused, so the name has to do.
fn asks_for_it(url: &str, model: &str) -> bool {
    // On the user's own server the model's template decides, and asks for nothing.
    let own = reqwest::Url::parse(url)
        .ok()
        .and_then(|url| url.host_str().map(crate::core::net::resolver::is_local_hostname))
        .unwrap_or(false);
    !own && says(&format!("{url} {model}"), &MAKERS_THAT_ASK)
}

fn uses_tools(body: &Value) -> bool {
    body.get("tools").is_some()
        || body["messages"]
            .as_array()
            .is_some_and(|messages| messages.iter().any(|m| m.get("tool_calls").is_some()))
}

/// What one model at one address wants of its earlier thinking.
#[derive(Default)]
pub(super) struct Thinking {
    wish: Option<Wish>,
}

impl Thinking {
    pub(super) fn fit(&self, url: &str, body: &mut Value) {
        let presumed = || asks_for_it(url, model_of(body)).then_some(Wish::Back);
        let Some(wish) = self.wish.or_else(presumed) else {
            return;
        };
        if wish == Wish::Back && !uses_tools(body) {
            return;
        }
        let replies = body["messages"]
            .as_array_mut()
            .into_iter()
            .flatten()
            .filter(|m| m["role"] == "assistant")
            .filter_map(Value::as_object_mut);
        for reply in replies {
            if wish == Wish::Gone {
                reply.remove("reasoning_content");
                reply.remove("reasoning");
                continue;
            }
            let thought = reply.get("reasoning_content").or_else(|| reply.get("reasoning"));
            if thought.and_then(Value::as_str).unwrap_or_default().is_empty() {
                reply.insert("reasoning_content".to_string(), json!(NO_THINKING));
            }
        }
    }

    /// Whether the refusal is about it.
    pub(super) fn learn(&mut self, said: &str, sent: &Value) -> bool {
        let Some(wish) = wish_in(said) else {
            return false;
        };
        self.wish = Some(match wish {
            Wish::Back if self.wish == Some(Wish::Always) || !uses_tools(sent) => Wish::Always,
            wish => wish,
        });
        true
    }
}
