//! What Anthropic's models take, by the version in their name.
//!
//! The rules change from one generation to the next, and a request that goes by
//! the wrong ones is refused. Models of other makers behind the same protocol
//! have no version here and keep to what the protocol began with.

use std::sync::LazyLock;

use regex::Regex;

type Version = (u32, u32);

/// `(4, 6)` for `claude-opus-4-6`, however the name goes on: gateways put a
/// maker before it, and a date is no part of the version.
fn version(model: &str) -> Option<Version> {
    static NAME: LazyLock<Option<Regex>> = LazyLock::new(|| {
        Regex::new(r"(?i)claude-(?:[a-z]+-)?(\d{1,2})(?:[-.](\d{1,2}))?(?:\D|$)").ok()
    });
    let name = NAME.as_ref()?.captures(model)?;
    let part = |at| name.get(at).and_then(|digits| digits.as_str().parse().ok());
    Some((part(1)?, part(2).unwrap_or(0)))
}

/// How a model is asked to think.
#[derive(Debug, PartialEq)]
pub(super) enum Thinking {
    /// It decides how much, and `effort` says how hard to try. Models that keep
    /// their thoughts to themselves have to be asked to show them.
    Adaptive { effort: &'static str, ask_to_show: bool },
    /// At most this many tokens.
    Budget(i64),
}

/// How `model` is asked to think with an effort in OpenAI's words. None where
/// it does not think, or nobody asked it to.
pub(super) fn thinking(model: &str, effort: &str) -> Option<Thinking> {
    let version = version(model);
    if let Some(version) = version.filter(|version| *version >= (4, 6)) {
        let effort = match effort {
            "minimal" | "low" => "low",
            "medium" => "medium",
            "xhigh" if version >= (4, 7) => "xhigh",
            "high" | "xhigh" => "high",
            "max" => "max",
            _ => return None,
        };
        return Some(Thinking::Adaptive { effort, ask_to_show: version >= (4, 7) });
    }
    if version.is_some_and(|version| version < (3, 7)) {
        return None;
    }
    match effort {
        "minimal" | "low" => Some(Thinking::Budget(1024)),
        "medium" => Some(Thinking::Budget(4096)),
        "high" => Some(Thinking::Budget(8192)),
        "xhigh" | "max" => Some(Thinking::Budget(16_384)),
        _ => None,
    }
}

/// Whether `model` takes a temperature and its kin. Newer ones refuse them.
pub(super) fn takes_sampling(model: &str) -> bool {
    version(model).is_none_or(|version| version < (4, 7))
}

/// Whether `model` can be made to call a tool. The newest refuse to be, all but
/// the smallest.
pub(super) fn can_be_made_to_call(model: &str) -> bool {
    version(model).is_none_or(|version| version < (5, 1))
        || model.to_ascii_lowercase().contains("haiku")
}

/// How long a reply may get when nobody said. The protocol wants a number, and
/// one below what the model writes cuts long answers and files short.
pub(super) fn reply_limit(model: &str) -> i64 {
    match version(model) {
        Some(version) if version >= (4, 6) => 128_000,
        Some((4, 5)) => 64_000,
        Some((3, 5)) => 8_192,
        Some(version) if version < (3, 5) => 4_096,
        _ => 32_000,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_name_gives_the_version_away() {
        for (model, is) in [
            ("claude-opus-5-6", Some((5, 6))),
            ("claude-sonnet-5", Some((5, 0))),
            ("claude-opus-4-20250514", Some((4, 0))),
            ("claude-opus-4@20250514", Some((4, 0))),
            ("claude-sonnet-4-5-20250929", Some((4, 5))),
            ("claude-3-7-sonnet-latest", Some((3, 7))),
            ("claude-3-opus-20240229", Some((3, 0))),
            ("anthropic/claude-sonnet-4.6", Some((4, 6))),
            ("us.anthropic.claude-haiku-4-5-20251001-v1:0", Some((4, 5))),
            ("Claude-Opus-5-5-fast", Some((5, 5))),
            ("claude-next", None),
            ("MiniMax-M2.7", None),
        ] {
            assert_eq!(version(model), is, "{model}");
        }
    }

    #[test]
    fn a_reply_may_be_as_long_as_the_model_writes() {
        for (model, most) in [
            ("claude-fable-5-2", 128_000),
            ("claude-opus-5-6", 128_000),
            ("claude-haiku-5-5", 128_000),
            ("claude-sonnet-4-6", 128_000),
            ("claude-haiku-4-5-20251001", 64_000),
            ("claude-opus-4-1-20250805", 32_000),
            ("claude-3-5-haiku-20241022", 8_192),
            ("claude-3-haiku-20240307", 4_096),
            ("MiniMax-M2.7", 32_000),
            ("house-model", 32_000),
        ] {
            assert_eq!(reply_limit(model), most, "{model}");
        }
    }
}
