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
/// Letters in a row, from here on, are a key or an address and not a word.
const LONGEST_WORD: usize = 40;
/// Marks around words. They open before one, after a space or a bracket.
const QUOTES: &str = "\"'“‘*_~`$";

/// Asks for the rest of a reply that got as far as `partial`. In words and as a
/// turn of its own, because not every provider can be handed the start of a
/// reply to complete. The place is quoted: a small model that is only told to
/// go on tends to start over. The tool calls are named: asked for the words
/// alone, a model ends its turn after them, and what it was about to do is
/// never done.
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
         Go on right after them, without starting over or repeating any of it: write the rest \
         of the message, then make the tool calls it was leading up to, if any."
    )
}

/// How far `text` is whole, in bytes: up to the word it ends in, which may be
/// half of one, or up to the line that has only begun with the mark of its kind.
pub(super) fn whole_len(text: &str) -> usize {
    let in_word = |c: char| (c.is_alphanumeric() || "_'’".contains(c)) && !is_unspaced(c);
    let digit = |c: char| c.is_ascii_digit();
    let mut kept = text.trim_end_matches(in_word);
    // The marks inside a number are part of it.
    while let Some(number) = kept.strip_suffix(['.', ',']) {
        if !number.ends_with(digit) || !text[kept.len()..].starts_with(digit) {
            break;
        }
        kept = number.trim_end_matches(in_word);
    }
    if text[kept.len()..].chars().count() >= LONGEST_WORD {
        return text.len();
    }
    // A mark that opens something belongs to the word after it.
    let bare = kept.trim_end_matches(|c| "([{".contains(c) || QUOTES.contains(c));
    if bare.is_empty() || bare.ends_with(char::is_whitespace) {
        kept = bare;
    }
    let line = kept.rfind('\n').map_or(0, |at| at + 1);
    let begins = |c: char| c.is_whitespace() || digit(c) || "-*+>|#_`.:[])".contains(c);
    let begun = &kept[line..];
    if begun.chars().count() <= LONGEST_WORD && begun.chars().all(begins) {
        return line;
    }
    kept.len()
}

/// `text` without its last word: nothing tells whether that is a whole one. A
/// model that is asked in words to go on starts with a whole word, and rather
/// with a whole line than after the mark that begins it. So it is asked from
/// before those and says them again (see [`Rest`]).
pub(super) fn whole_words(text: &str) -> &str {
    let whole = &text[..whole_len(text)];
    if whole.trim().is_empty() {
        return text;
    }
    whole
}

/// Whether `c` belongs to a script written without spaces between the words, or
/// to its punctuation.
fn is_unspaced(c: char) -> bool {
    matches!(u32::from(c),
        0x0E00..=0x0EFF | 0x1000..=0x109F | 0x1780..=0x17FF | 0x3000..=0x30FF
        | 0x3400..=0x4DBF | 0x4E00..=0x9FFF | 0xF900..=0xFAFF | 0xFF00..=0xFFEF
        | 0x20000..=0x3FFFF)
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

/// Whether the next word follows `before` at once: after a bracket or a mark
/// that opens, or a hyphen inside a word.
fn opens(before: &str) -> bool {
    let bare = before.trim_end_matches(|c| QUOTES.contains(c));
    if bare.len() < before.len() && !bare.ends_with(['(', '[', '{']) {
        return bare.is_empty() || bare.ends_with(char::is_whitespace);
    }
    let word = bare.strip_suffix(['-', '/']).unwrap_or_default();
    bare.ends_with(['(', '[', '{']) || is_letter(word.chars().last())
}

/// What goes between a reply that broke off and what goes on with it. The
/// model starts afresh, so usually a space; none where there is one already or
/// the script has none, or where a mark belongs to the word on its other side.
fn join(before: &str, next: &str) -> &'static str {
    let (Some(last), Some(first)) = (before.chars().last(), next.chars().next()) else {
        return "";
    };
    let apart = last.is_whitespace() || first.is_whitespace();
    if apart || opens(before) || is_unspaced(last) || is_unspaced(first) || ".,;:!?)]}%".contains(first) {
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
    /// A word had begun right after `before` and was not shown.
    mid_word: bool,
    /// Where in `before` the model was told that the reply ended.
    told: usize,
    held: String,
    settled: bool,
}

impl Rest {
    pub(super) fn of(before: &str, mid_word: bool) -> Self {
        Self {
            before: before.into(),
            mid_word,
            told: whole_words(before).len(),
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
        let recent = tail(self.before.trim_end(), NEARBY);
        if self.before.trim().starts_with(said) || recent.contains(said) {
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

    /// What the model is to say again: a word that may turn out to be a longer
    /// one.
    fn again(&self) -> &str {
        let end = self.before.trim_end();
        end.get(self.told..).unwrap_or_default().trim_start()
    }

    /// Whether the next word goes on a line of its own.
    fn is_new_line(&self) -> bool {
        self.before[self.before.trim_end().len()..].contains('\n')
    }

    /// What is new in the text held back, or `None` while nothing tells.
    fn new_in_held(&self) -> Option<String> {
        // The next word goes right where `before` ends.
        let ready = self.mid_word || self.before.ends_with(char::is_whitespace);
        let start = self.before.trim();
        let said = self.held.trim_start();
        let known = self.repeated(said);
        if known > 0 {
            let more = &said[known..];
            if !ready {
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
        if ready && self.is_new_line() {
            let blank = self.held.split_once('\n').filter(|(line, _)| line.trim().is_empty());
            return Some(blank.map_or(self.held.as_str(), |(_, rest)| rest).into());
        }
        if ready {
            return Some(said.into());
        }
        let mut between = join(&self.before, &self.held);
        // Asked for a line, it wrote another one than the one that had begun.
        if between == " " && !self.again().is_empty() && self.before[..self.told].ends_with('\n') {
            between = "\n";
        }
        Some(format!("{between}{}", self.held))
    }

    /// How much of the start of `said` the reader has already, in bytes.
    fn repeated(&self, said: &str) -> usize {
        let told = &self.before[..self.told];
        let again = self.again();
        let ends_in_a_word = |n: usize| !again.is_empty() && is_letter(said[n..].chars().next());
        let start = told.trim();
        let known = if said.starts_with(start) && !ends_in_a_word(start.len()) {
            start.len()
        } else {
            let nearby = tail(told.trim_end(), NEARBY);
            said.char_indices()
                .map(|(at, c)| at + c.len_utf8())
                .take_while(|&n| n <= nearby.len())
                .filter(|&n| nearby.ends_with(&said[..n]) && !ends_in_a_word(n))
                .filter(|&n| self.is_repeat(nearby, said, n))
                .last()
                .unwrap_or(0)
        };
        let next = &said[known..];
        let gap = next.len() - next.trim_start().len();
        if again.is_empty() || !next[gap..].starts_with(again) {
            return known;
        }
        known + gap + again.len()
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
            && !self.is_new_line()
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
        let mut rest = Rest::of(before, false);
        let whole = [rest.take(next), rest.end()].concat();
        let mut rest = Rest::of(before, false);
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
            ("It changed with the ", "the rise of steam", "rise of steam"),
            ("Für große Häuser", "große Häuser gilt", " gilt"),
            // Words in common are not a repeat.
            (
                "The lamp was lit. The",
                "lamp was bright.",
                " lamp was bright.",
            ),
            ("if (a) {\n  b()\n}", "}", "}"),
            // The word it was cut off in, which it was asked to say again.
            ("ships through treacher", "treacherous waters", "ous waters"),
            ("In the 19", "19th century", "th century"),
            ("lit with a", "an old lamp", "n old lamp"),
            ("ships through rough", "rough waters", " waters"),
            ("ships through rough", "dark waters", " dark waters"),
            ("It costs 1,2", "1,200 euros", "00 euros"),
            // It finds its place by the words before that one.
            ("so that the light s", "the light shines", "hines"),
            (
                "so that the light s",
                "the light reaches far",
                " reaches far",
            ),
            (
                "keep the light sh",
                "keep the lighthouse",
                " keep the lighthouse",
            ),
            // The line it was cut off at the start of.
            ("Steps:\n1. **", "1. **Sort** it", "Sort** it"),
            ("Steps:\n-", "- one cup", " one cup"),
            ("Steps:\n- ", "- one cup", "one cup"),
            ("Steps:\n    cle", "    clear()", "ar()"),
            (
                "| a | b |\n| **",
                "| **Noise** | low |",
                "Noise** | low |",
            ),
            ("Capitals:\n4. **R", "4. **London**", "\n4. **London**"),
            // A mark belongs to the word after it, or to the one before.
            ("see (", "below", "below"),
            ("It is **", "vital**", "vital**"),
            ("a multi-", "part lens", "part lens"),
            ("It is **bold**", "text", " text"),
            ("see (it)", "below", " below"),
            // No spaces where a script has none.
            ("灯塔在十九世", "纪很重要", "纪很重要"),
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

    /// Nothing tells half a word from a whole one, so the model says it again.
    #[test]
    fn it_goes_on_from_the_last_word_that_is_whole_for_certain() {
        let key = format!("the key {}", "k3y".repeat(20));
        for (written, from) in [
            ("ships through treacher", "ships through "),
            ("in the 19", "in the "),
            ("It was lit.", "It was lit."),
            ("Light", "Light"),
            ("It costs 1,2", "It costs "),
            // A line that has only just begun is begun again.
            ("Steps:\n1. **", "Steps:\n"),
            ("Steps:\n- St", "Steps:\n"),
            ("Run it:\n```py", "Run it:\n"),
            // So is a word in quotes, in bold or in brackets.
            ("It is **impor", "It is "),
            ("see (Fig", "see "),
            ("call foo(ba", "call foo("),
            ("灯塔在十九世", "灯塔在十九世"),
            (&key, &key),
        ] {
            assert_eq!(whole_words(written), from, "{written:?}");
        }
    }

    #[test]
    fn the_question_says_where_the_reply_stopped() {
        assert!(ask_for_the_rest("half ").contains("\n\nhalf\n\n"));
        let long = format!("{}and here it stopped", "über ".repeat(60));
        let asked = ask_for_the_rest(&long);
        assert!(asked.contains("\n\nüber über"), "{asked}");
        assert!(asked.contains("über and here it stopped\n\n"), "{asked}");
        assert!(asked.len() < long.len());
        // Asked to write "only" what comes next, a model ends its turn there,
        // and the tool call it was about to make never comes.
        assert!(!asked.contains("only"), "{asked}");
        assert!(asked.contains("then make the tool calls"), "{asked}");
        assert!(!ask_for_the_rest("  ").contains("cut off"));
    }
}
