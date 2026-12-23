//! Going on with a reply that was cut off: how the rest of it is asked for, and
//! what of the answer is new. The app goes about it in the same way for its own
//! runs (`web-app/src/lib/chat/transport/continuation.ts`).

/// Enough of the end of a reply to find the place again, in characters.
const LAST_WORDS: usize = 120;
/// Characters this few are said twice by chance.
const LEAST_REPEAT: usize = 12;
/// From here on, two replies that begin alike are the same one started over.
const LEAST_RESTART: usize = 24;
/// How far back the words a model says again are looked for.
const NEARBY: usize = 400;

/// Asks for the rest of a reply that got as far as `partial`. In words and as a
/// turn of its own, because not every provider can be handed the start of a
/// reply to complete. The place is quoted: a small model that is only told to
/// go on tends to start over.
pub(super) fn ask_for_the_rest(partial: &str) -> String {
    let text = partial.trim_end();
    if text.is_empty() {
        return "Continue exactly where you left off, without repeating anything.".into();
    }
    let end = tail(text, LAST_WORDS);
    // From the start of a word, when it was cut in the middle of one.
    let words = match end.split_once(char::is_whitespace) {
        Some((half, words)) if end.len() < text.len() && half.chars().count() <= 20 => {
            words.trim_start()
        }
        _ => end,
    };
    format!(
        "Your last message was cut off. It ended with these words:\n\n{words}\n\n\
         Write only what comes after them. Do not start over and do not repeat any of it."
    )
}

/// The last `chars` characters of `text`.
fn tail(text: &str, chars: usize) -> &str {
    let at = text
        .char_indices()
        .rev()
        .nth(chars.saturating_sub(1))
        .map_or(0, |(at, _)| at);
    &text[at..]
}

/// What goes between a reply that broke off and what goes on with it. The
/// model starts afresh, so usually a space; none where there is one already,
/// or before a mark that closes the sentence.
fn join(before: &str, next: &str) -> &'static str {
    let (Some(last), Some(first)) = (before.chars().last(), next.chars().next()) else {
        return "";
    };
    if last.is_whitespace() || first.is_whitespace() || ".,;:!?)]}%".contains(first) {
        return "";
    }
    " "
}

fn is_letter(c: Option<char>) -> bool {
    c.is_some_and(char::is_alphanumeric)
}

/// What the rest of a reply adds to the text before it, as it comes in.
///
/// Asked to go on, a model may first say its last words again, or start over
/// from the top. The reader has all of that already, so it is held back until
/// the reply gets past it. A second version that turns out different is shown
/// whole, on its own.
#[derive(Default)]
pub(super) struct Rest {
    before: String,
    held: String,
    settled: bool,
}

impl Rest {
    pub(super) fn of(before: &str) -> Self {
        Self {
            before: before.into(),
            ..Self::default()
        }
    }

    /// What to show now that `piece` has come in.
    pub(super) fn take(&mut self, piece: &str) -> String {
        if self.settled {
            return piece.into();
        }
        self.held.push_str(piece);
        let said = self.held.trim_start();
        if self.before.trim().starts_with(said) || self.nearby().contains(said) {
            return String::new();
        }
        let new = self.new_in_held();
        self.settled = new.is_some();
        new.unwrap_or_default()
    }

    /// What was held back and turned out to be new, now that the text is over.
    pub(super) fn end(&mut self) -> String {
        if self.settled || self.held.is_empty() {
            return String::new();
        }
        self.settled = true;
        self.new_in_held().unwrap_or_default()
    }

    /// Where the model may look for its place.
    fn nearby(&self) -> &str {
        tail(self.before.trim_end(), NEARBY)
    }

    /// What is new in the text held back, or `None` while nothing tells.
    fn new_in_held(&self) -> Option<String> {
        let start = self.before.trim();
        let said = self.held.trim_start();
        let known = self.repeated(said);
        if known > 0 {
            let more = &said[known..];
            if !self.before.ends_with(char::is_whitespace) {
                return Some(more.into());
            }
            return Some(more.trim_start())
                .filter(|more| !more.is_empty())
                .map(Into::into);
        }
        if let Some((at, c)) = said.char_indices().nth(LEAST_RESTART - 1) {
            if start.starts_with(said) {
                return None;
            }
            if start.starts_with(&said[..at + c.len_utf8()]) {
                return Some(format!("\n\n{said}"));
            }
        }
        Some(format!("{}{}", join(&self.before, &self.held), self.held))
    }

    /// How much of the start of `said` the reader has already, in bytes.
    fn repeated(&self, said: &str) -> usize {
        let start = self.before.trim();
        if said.starts_with(start) {
            return start.len();
        }
        let nearby = self.nearby();
        said.char_indices()
            .map(|(at, c)| at + c.len_utf8())
            .take_while(|&n| n <= nearby.len())
            .filter(|&n| nearby.ends_with(&said[..n]) && self.is_repeat(nearby, said, n))
            .last()
            .unwrap_or(0)
    }

    /// Whether the last `n` bytes of `nearby`, which `said` begins with, are a
    /// repeat. Nobody but a model finding its place says even the last word
    /// twice.
    fn is_repeat(&self, nearby: &str, said: &str, n: usize) -> bool {
        let words = &said[..n];
        if words.chars().count() >= LEAST_REPEAT {
            return true;
        }
        let whole_word = words
            .chars()
            .zip(words.chars().skip(1))
            .any(|(a, b)| a.is_alphanumeric() && b.is_alphanumeric());
        whole_word
            && !self.before.ends_with(char::is_whitespace)
            && !is_letter(nearby[..nearby.len() - n].chars().last())
            && !is_letter(said[n..].chars().next())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const LAMP: &str = "In the 19th century, lighthouses kept ships away from rocky shores. \
                        These structures were";

    /// What is shown of `next`, which has to be the same whatever pieces it
    /// comes in.
    fn shown(before: &str, next: &str) -> String {
        let mut rest = Rest::of(before);
        let whole = [rest.take(next), rest.end()].concat();
        let mut rest = Rest::of(before);
        let mut pieces: Vec<_> = next.chars().map(|c| rest.take(&c.to_string())).collect();
        pieces.push(rest.end());
        assert_eq!(pieces.concat(), whole, "{before:?} + {next:?}");
        whole
    }

    #[test]
    fn only_what_is_new_is_shown() {
        for (before, next, want) in [
            // Going on, with a space only where two words would run together.
            ("one", "two", " two"),
            ("one ", "two", "two"),
            ("one", "\ntwo", "\ntwo"),
            ("one", ", two", ", two"),
            ("(one", ")", ")"),
            ("one", "", ""),
            (
                "Ein Leuchtturm für",
                "Schiffe – überall",
                " Schiffe – überall",
            ),
            // From the start again.
            ("one", "one two", " two"),
            ("# ", "# How it works", "How it works"),
            (
                "Lighthouses were for ma",
                "Lighthouses were for maritime use",
                "ritime use",
            ),
            (
                "\n\nIt was lit at dusk",
                "It was lit at dusk by hand",
                " by hand",
            ),
            // The last words again.
            (LAMP, "These structures were often high.", " often high."),
            ("It changed with the rise", "the rise of steam", " of steam"),
            ("It changed with the rise", "rise of steam", " of steam"),
            ("Für große Häuser", "große Häuser gilt", " gilt"),
            // Words in common are not a repeat.
            (
                "The lamp was lit. The",
                "lamp was bright.",
                " lamp was bright.",
            ),
            ("half the price per", "person", " person"),
            ("if (a) {\n  b()\n}", "}", "}"),
            ("| the | end |\n", "| the | next |", "| the | next |"),
            ("Is it done? Yes.", "Yes", " Yes"),
            // Nothing to add.
            (LAMP, "These structures were", ""),
            (LAMP, LAMP, ""),
            (LAMP, &LAMP[..40], ""),
        ] {
            assert_eq!(shown(before, next), want, "{before:?} + {next:?}");
        }
    }

    #[test]
    fn a_second_version_that_differs_is_shown_whole() {
        let next = "In the 19th century, lighthouses were often built by hand.";
        assert_eq!(shown(LAMP, next), format!("\n\n{next}"));
    }

    #[test]
    fn the_question_says_where_the_reply_stopped() {
        assert!(ask_for_the_rest("half ").contains("\n\nhalf\n\n"));
        let long = format!("{}and here it stopped", "über ".repeat(60));
        let asked = ask_for_the_rest(&long);
        assert!(asked.contains("\n\nüber über"), "{asked}");
        assert!(asked.contains("über and here it stopped\n\n"), "{asked}");
        assert!(asked.len() < long.len());
        assert!(!ask_for_the_rest("  ").contains("cut off"));
    }
}
