//! What a server will not have, learned from what it refuses.
//!
//! Servers that speak the same protocol take different requests, and which ones
//! shows only when one is refused. A refusal that names what it is about is
//! answered with a request that heeds it, and the server's model is asked like
//! that from the start for as long as this process runs. The app does the same
//! for its own requests (`web-app/src/lib/model/serverQuirks.ts`).

use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard};

use serde_json::Value;

mod settings;

/// How often one reply is asked for in another way. Each time follows a refusal
/// that taught something; this only ends a server that is never content.
pub(super) const MAX_ROUNDS: u32 = 20;

/// What is known of one model at one address.
#[derive(Default)]
struct Known {
    settings: settings::Settings,
}

/// By address and model.
static KNOWN: Mutex<BTreeMap<(String, String), Known>> = Mutex::new(BTreeMap::new());

fn known() -> MutexGuard<'static, BTreeMap<(String, String), Known>> {
    KNOWN.lock().unwrap_or_else(|e| e.into_inner())
}

fn model_of(body: &Value) -> &str {
    body.get("model").and_then(Value::as_str).unwrap_or_default()
}

/// `body`, a chat request in OpenAI's shape, as the server at `url` is known to
/// take it.
pub(super) fn fit(url: &str, body: &Value) -> Value {
    let mut body = body.clone();
    settings::without_tools_no_choice(&mut body);
    if let Some(known) = known().get(&(url.to_string(), model_of(&body).to_string())) {
        known.settings.fit(&mut body);
    }
    body
}

/// A request that was refused.
pub(super) struct Refused<'a> {
    pub(super) url: &'a str,
    /// What was sent, as [`fit`] gave it.
    pub(super) sent: &'a Value,
    /// The most the reply could run to. A provider's own format can name a
    /// limit where `sent` has none.
    pub(super) reply_limit: Option<u64>,
}

/// Reads what the server `said` against a request. True when the same request
/// goes out differently from now on.
pub(super) fn learn(refused: &Refused<'_>, said: &str) -> bool {
    let Refused { url, sent, .. } = *refused;
    let complaint = Complaint::of(said, model_of(sent));
    known()
        .entry((url.to_string(), model_of(sent).to_string()))
        .or_default()
        .settings
        .learn(&complaint, refused);
    let learned = fit(url, sent) != *sent;
    if learned {
        log::warn!("agent: {url} refused a request to {} and is asked in another way: {said}", model_of(sent));
    }
    learned
}

/// A refusal without what it quotes of the request: a conversation about the
/// temperature says nothing about the setting.
struct Complaint(String);

impl Complaint {
    fn of(said: &str, model: &str) -> Self {
        let mut text = match serde_json::from_str::<Value>(said) {
            Ok(mut json) => {
                forget_quotes(&mut json);
                json.to_string()
            }
            Err(_) => said.to_string(),
        };
        // It may have a date in it, which reads like a limit.
        if model.len() > 3 {
            text = text.replace(model, "");
        }
        Self(text)
    }
}

/// FastAPI servers repeat the part of the request they object to.
fn forget_quotes(json: &mut Value) {
    match json {
        Value::Object(map) => {
            map.retain(|key, _| key != "input" && key != "ctx");
            map.values_mut().for_each(forget_quotes);
        }
        Value::Array(items) => items.iter_mut().for_each(forget_quotes),
        _ => {}
    }
}
