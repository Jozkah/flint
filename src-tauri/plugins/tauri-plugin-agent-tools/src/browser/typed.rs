//! What the user types while they have control is kept from the agent, in both
//! browsers: this crate's own and the pane of the desktop app.
//!
//! A script at the start of every document (`typed_watch.js`) remembers which
//! fields somebody typed into and when, never what. The host knows when the user
//! had control ([`Hands`]) and says so with every question it puts to a page.

use std::sync::Mutex;
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use serde_json::{json, Value};

const WATCH_JS: &str = include_str!("typed_watch.js");
/// How long the agent waits for a page to take in the last of what the user did.
const CATCH_UP: Duration = Duration::from_secs(5);
/// The most spells kept; the oldest two are taken as one beyond that.
const MAX_SPELLS: usize = 64;

/// The watch as an expression: a function of the name it is kept under on the
/// page's `window`. Called again it gives back the one there is.
pub fn watch_expression() -> &'static str {
    WATCH_JS.trim_end()
}

/// The script for the start of every document.
pub fn install_script(key: &str) -> String {
    format!("{}({})", watch_expression(), Value::String(key.to_string()))
}

fn now_ms() -> u64 {
    SystemTime::now().duration_since(UNIX_EPOCH).map(|d| d.as_millis() as u64).unwrap_or(0)
}

/// The spells in which the user had control, by the clock the pages have too.
#[derive(Default)]
pub struct Hands(Mutex<Spells>);

#[derive(Default)]
struct Spells {
    made: u64,
    /// Number, from, to (none while it lasts).
    list: Vec<(u64, u64, Option<u64>)>,
}

impl Hands {
    fn lock(&self) -> std::sync::MutexGuard<'_, Spells> {
        self.0.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The user has control from now on.
    pub fn begin(&self) {
        let mut s = self.lock();
        s.made += 1;
        let number = s.made;
        s.list.push((number, now_ms(), None));
        if s.list.len() > MAX_SPELLS {
            let (_, from, _) = s.list.remove(0);
            s.list[0].1 = from;
        }
    }

    /// The spell that is under way, for `end`.
    pub fn under_way(&self) -> Option<u64> {
        self.lock().list.last().filter(|s| s.2.is_none()).map(|s| s.0)
    }

    /// The user handed back, and the page is done with all they did before.
    /// Until this is said, everything typed counts as theirs.
    pub fn end(&self, number: u64) {
        let at = now_ms();
        if let Some(s) = self.lock().list.iter_mut().find(|s| s.0 == number && s.2.is_none()) {
            s.2 = Some(at);
        }
    }

    /// Wait until the page is done with what the user did, so that the agent finds
    /// it as they left it. One that takes too long over it is not waited for: what
    /// was typed still counts as theirs then.
    pub async fn caught_up(&self) {
        let until = Instant::now() + CATCH_UP;
        while self.under_way().is_some() && Instant::now() < until {
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    }

    /// As the script in the page takes them.
    pub fn for_page(&self) -> Value {
        self.lock().list.iter().map(|(_, from, to)| json!([from, to])).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_spell_lasts_until_the_page_has_caught_up() {
        let hands = Hands::default();
        assert_eq!(hands.for_page(), json!([]));
        assert!(hands.under_way().is_none());
        hands.begin();
        let first = hands.under_way().expect("it lasts");
        assert!(hands.for_page()[0][1].is_null(), "{}", hands.for_page());
        // Taken over again before the page was done with the first one.
        hands.begin();
        let second = hands.under_way().unwrap();
        hands.end(first);
        assert!(hands.for_page()[0][1].is_u64() && hands.for_page()[1][1].is_null(), "{}", hands.for_page());
        assert_eq!(hands.under_way(), Some(second));
        hands.end(second);
        assert!(hands.under_way().is_none());
    }

    #[test]
    fn old_spells_are_taken_as_one_and_none_is_lost() {
        let hands = Hands::default();
        for _ in 0..MAX_SPELLS + 5 {
            hands.begin();
            hands.end(hands.under_way().unwrap());
        }
        let list = hands.for_page();
        assert_eq!(list.as_array().unwrap().len(), MAX_SPELLS);
        assert!(list[0][0].as_u64() <= list[1][0].as_u64());
    }

    #[test]
    fn the_script_installs_the_watch_under_its_name() {
        let js = install_script("a \"name\"");
        assert!(js.ends_with(r#"("a \"name\"")"#), "{}", &js[js.len() - 40..]);
        assert!(watch_expression().ends_with("})"));
    }
}
