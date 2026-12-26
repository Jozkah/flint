//! A model that goes round in circles.
//!
//! One thought for an hour and 43 minutes: 621,207 words, 298 different ones,
//! some thirty sentences in ever another order. Nothing comes of that but heat,
//! and where every token costs money, a bill. The app draws the same lines, for
//! what is thought and for what is said (`web-app/src/lib/reasoningLoopGuard.ts`).

use std::collections::{HashMap, VecDeque};
use std::hash::{BuildHasher, BuildHasherDefault, DefaultHasher};

/// How many times one reply is asked for again after such thoughts.
pub(super) const MAX_ROUNDS: u32 = 2;

/// Said when it did so again and again.
pub(super) const GIVEN_UP: &str =
    "Reasoning stopped after repeating the same text. Try a different model or a lower thinking budget.";
/// Said of an answer, which is not asked for again: it is there to be read.
pub(super) const SAID_ENOUGH: &str =
    "The reply was stopped because it kept repeating the same text. Try again, or use a different model.";

/// The longest unit whose exact repeats are looked for, in words.
const MAX_PERIOD: usize = 64;
/// How often it has to come round at least, and how many words that has to be.
const MIN_REPEATS: usize = 4;
const MIN_COVERED: usize = 48;
/// The most of an unfinished word that is held: base64 has no end of one.
const MAX_PENDING: usize = 1024;

/// How many words make a phrase.
const PHRASE: usize = 5;
/// A phrase that was said this often is worn out.
const WORN: u32 = 10;
/// Of so many words on end, so many have to be worn phrases to call it a circle.
struct Limit {
    stretch: usize,
    worn: usize,
}
const THOUGHTS: Limit = Limit { stretch: 1000, worn: 700 };
/// An answer may have to say the same a thousand times: somebody asked for it.
const ANSWER: Limit = Limit { stretch: 20_000, worn: 19_000 };
/// The phrases remembered; then it begins anew.
const MAX_PHRASES: usize = 100_000;

/// Watches what a model thinks, or says.
#[derive(Default)]
pub(super) struct Guard {
    of_an_answer: bool,
    pending: String,
    /// The last words, each by its hash.
    words: VecDeque<u64>,
    /// The last words of a phrase; in scripts without spaces each character is one.
    phrase: VecDeque<u64>,
    said: HashMap<u64, u32>,
    worn: VecDeque<bool>,
    worn_words: usize,
}

fn hash(of: impl std::hash::Hash) -> u64 {
    BuildHasherDefault::<DefaultHasher>::default().hash_one(of)
}

fn is_unspaced(c: char) -> bool {
    matches!(c as u32, 0x0E00..=0x0EFF | 0x1000..=0x109F | 0x1780..=0x17FF | 0x3040..=0x30FF | 0x3400..=0x9FFF)
}

impl Guard {
    pub(super) fn of_an_answer() -> Self {
        Self { of_an_answer: true, ..Self::default() }
    }

    /// Whether it goes round in circles, with `text` as well.
    pub(super) fn add(&mut self, text: &str) -> bool {
        self.pending.push_str(text);
        let whole = self.pending.rfind(char::is_whitespace).unwrap_or(0);
        let rest = self.pending.split_off(whole);
        let mut said = std::mem::replace(&mut self.pending, rest);
        if self.pending.len() > MAX_PENDING {
            said.push(' ');
            said.push_str(&std::mem::take(&mut self.pending));
        }
        let mut circles = false;
        for word in said.split_whitespace() {
            self.words.push_back(hash(word));
            for piece in word.split_inclusive(is_unspaced) {
                let own = piece.chars().next_back().filter(|c| is_unspaced(*c)).map_or(0, char::len_utf8);
                let (before, own) = piece.split_at(piece.len() - own);
                circles |= [before, own].into_iter().filter(|p| !p.is_empty()).any(|p| self.wears(hash(p)));
            }
        }
        let over = self.words.len().saturating_sub(MAX_PERIOD * MIN_REPEATS);
        self.words.drain(..over);
        circles || (!self.of_an_answer && self.repeats())
    }

    /// Whether nearly all of the last words are of phrases said many times before.
    fn wears(&mut self, word: u64) -> bool {
        self.phrase.push_back(word);
        if self.phrase.len() > PHRASE {
            self.phrase.pop_front();
        }
        if self.phrase.len() < PHRASE {
            return false;
        }
        let phrase = hash(&self.phrase);
        if self.said.len() >= MAX_PHRASES && !self.said.contains_key(&phrase) {
            self.said.clear();
        }
        let times = self.said.entry(phrase).or_default();
        let is_worn = *times >= WORN;
        *times += 1;
        self.worn.push_back(is_worn);
        self.worn_words += usize::from(is_worn);
        let limit = if self.of_an_answer { ANSWER } else { THOUGHTS };
        if self.worn.len() > limit.stretch {
            self.worn_words -= usize::from(self.worn.pop_front().unwrap_or_default());
        }
        self.worn_words >= limit.worn
    }

    /// Whether the last words are one unit over and over: a paragraph, or three
    /// numbers through a whole list.
    fn repeats(&self) -> bool {
        (1..=MAX_PERIOD).any(|period| {
            let span = period * MIN_REPEATS.max(MIN_COVERED.div_ceil(period));
            let Some(start) = self.words.len().checked_sub(span) else {
                return false;
            };
            (start + period..self.words.len()).all(|i| self.words[i] == self.words[i - period])
        })
    }
}

/// What the model is told when it is asked again. `offers`: it may call a tool.
pub(super) fn words_for(offers: bool) -> String {
    let then = if offers { "Then answer, or call a tool." } else { "Answer in words, without calling a tool." };
    format!(
        "You went round in circles while you were thinking, so you were stopped. \
         Think only briefly now, and settle for what is most likely. {then}"
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Feeds it in pieces as a stream brings them; the words it took.
    fn stopped_after(sentences: impl Iterator<Item = String>) -> Option<usize> {
        let mut guard = Guard::default();
        let mut words = 0;
        for said in sentences {
            words += said.split_whitespace().count();
            let chars: Vec<char> = said.chars().collect();
            if chars.chunks(11).any(|piece| guard.add(&piece.iter().collect::<String>())) {
                return Some(words);
            }
        }
        None
    }

    #[test]
    fn a_circle_is_seen_in_whatever_order_it_goes() {
        let mut seed = 7u64;
        let circle = std::iter::repeat_with(move || {
            seed = seed * 16_807 % 2_147_483_647;
            let i = seed % 30;
            format!("Wait, reading number {i} says the line is the word uga and I will put out {i}. ")
        });
        let words = stopped_after(circle.take(2_000)).expect("stopped");
        assert!((2_000..9_000).contains(&words), "{words}");
        // Written without spaces, too.
        let mut seed = 7u64;
        let circle = std::iter::repeat_with(move || {
            seed = seed * 16_807 % 2_147_483_647;
            let i = seed % 30;
            format!("不对，第{i}行说的是这个词，所以我要输出第{i}个答案。\n")
        });
        assert!(stopped_after(circle.take(2_000)).is_some());
        // And an exact repeat at once.
        assert!(stopped_after(std::iter::repeat_n("5228, 12804, 17892, ".to_string(), 40)).is_some_and(|w| w < 60));
    }

    #[test]
    fn an_answer_may_repeat_itself_as_often_as_anyone_would_ask() {
        let mut guard = Guard::of_an_answer();
        assert!(!(0..1_000).any(|_| guard.add("All work and no play makes Jack a dull boy.\n")));
        let mut guard = Guard::of_an_answer();
        assert!((0..20_000).any(|_| guard.add("and then the keeper lit the lamp again, ")));
        let mut guard = Guard::of_an_answer();
        assert!(!(0..4_000).any(|i| guard.add(&format!("| {i} | yes | no | {} |\n", i * 7919 % 97))));
    }

    #[test]
    fn a_long_thought_may_come_back_to_what_it_said() {
        let line = |i: u32, by: u32| format!("Row {i} of the table has the value {}, so the sum so far is {}. ", i * 7919 % 997, i * by);
        let checked_nine_times = (0..9).flat_map(|_| (0..120).map(|i| line(i, 1)));
        assert_eq!(stopped_after(checked_nine_times.chain((0..3_000).map(|i| line(i, i % 13)))), None);
        assert_eq!(stopped_after(std::iter::once("yes ".repeat(20))), None);
        assert_eq!(stopped_after((0..50).map(|i: u32| i.to_string().repeat(1_500))), None);
    }
}
