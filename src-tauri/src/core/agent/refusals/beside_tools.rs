//! Thinking and calling tools in the same request.
//!
//! OpenAI's models from GPT-5.4 on do both over the Responses API only, and its
//! pro and codex models are served there alone. Where a model can be reached
//! over chat/completions alone, it calls tools without thinking. One that cannot
//! stop thinking calls none there, and its refusal is what the run ends with.

use serde_json::{json, Value};

use super::{pattern, says, Pattern, Refused};
use crate::core::agent::missing_model;

/// Marks a body for the Responses API. The request itself does not have it.
const OVER_RESPONSES: &str = "over_responses";

static WITHOUT_THINKING: Pattern =
    Pattern::new(|| pattern(r#"set reasoning_effort to ['"`]?none"#));
/// As OpenAI, Azure, Copilot and gateways say it. The app's `NEEDS_RESPONSES`
/// is its twin.
static ONLY_THERE: Pattern = Pattern::new(|| {
    pattern(concat!(
        r"only supported (in|on|with|by|via) (the )?/?(v1/)?responses|(only|available) (in|on|via) (the )?/?(v1/)?responses",
        r"|use (the )?/?(v1/responses|responses api)|not (supported|accessible) (in|on|via) (the )?/?(v1/)?chat/completions",
        r"|not a chat model|does not support (the )?chat ?completions|chatCompletion operation does not work",
    ))
});
static CANNOT_STOP: Pattern =
    Pattern::new(|| pattern(r#"(does not support|invalid value:?) ['"`]?none"#));
/// What a service that has no Responses API says of it, as the app's
/// `RESPONSES_MISSING_TEXT`.
static NOT_THERE: Pattern = Pattern::new(|| {
    pattern(concat!(
        r"(unknown|unsupported|invalid) (endpoint|url|route|path)|no route|cannot (post|get)|method not allowed",
        r"|not implemented|responses api (is )?(not|un) ?supported|does not (support|implement) (the )?responses",
    ))
});

/// How one model at one address does both.
#[derive(Clone, Copy, Default, PartialEq)]
pub(super) enum BesideTools {
    /// Like any other, as far as is known.
    #[default]
    Here,
    /// Over the Responses API. Whether there is one shows when it answers.
    There { answered: bool },
    /// The same: whether that helps does.
    WithoutThinking { answered: bool },
    Never,
}

/// Whether `body`, as [`super::fit`] gave it, goes out over the Responses API.
pub(in crate::core::agent) fn goes_over_responses(body: &Value) -> bool {
    body.get(OVER_RESPONSES).is_some()
}

impl BesideTools {
    pub(super) fn fit(self, body: &mut Value) {
        let Some(body) = body.as_object_mut() else {
            return;
        };
        body.remove(OVER_RESPONSES);
        let stopped = body.get("reasoning_effort").is_some_and(|effort| effort == "none");
        match self {
            Self::There { .. } => {
                body.insert(OVER_RESPONSES.to_string(), json!(true));
            }
            Self::WithoutThinking { .. } if body.contains_key("tools") => {
                body.insert("reasoning_effort".to_string(), json!("none"));
            }
            Self::Never if stopped => {
                body.remove("reasoning_effort");
            }
            _ => {}
        }
    }

    /// Whether the refusal is about doing both, or about the place.
    pub(super) fn learn(&mut self, said: &str) -> bool {
        if says(said, &WITHOUT_THINKING) || says(said, &ONLY_THERE) {
            if *self == Self::Here {
                *self = Self::There { answered: false };
            }
            return true;
        }
        let cannot_stop = matches!(self, Self::WithoutThinking { .. }) && says(said, &CANNOT_STOP);
        if cannot_stop {
            *self = Self::Never;
        }
        cannot_stop
    }

    /// Whether there is no Responses API for this model: that is what the refusal
    /// says, and it has never answered.
    pub(super) fn turned_away(&mut self, refused: &Refused<'_>, said: &str) -> bool {
        if !goes_over_responses(refused.sent) || *self == (Self::There { answered: true }) {
            return false;
        }
        let missing = matches!(refused.status, Some(404 | 405 | 501)) && !missing_model::is_one(said);
        if !missing && !says(said, &NOT_THERE) {
            return false;
        }
        if *self == (Self::There { answered: false }) {
            *self = Self::WithoutThinking { answered: false };
        }
        true
    }

    pub(super) fn answered(&mut self, sent: &Value) {
        if goes_over_responses(sent) {
            *self = Self::There { answered: true };
        } else if let Self::WithoutThinking { answered } = self {
            *answered = true;
        }
    }

    /// Neither helped: the next request finds out anew.
    pub(super) fn gave_up(&mut self) {
        if *self == (Self::WithoutThinking { answered: false }) {
            *self = Self::Here;
        }
    }
}
