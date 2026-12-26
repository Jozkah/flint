//! Replies that a server ends at a length of its own. Told nothing of how long
//! a reply may be, some fall back on 1,024 or 2,048 tokens: less than a model
//! thinks before it says a word, and less than a file takes. The app does the
//! same for its own runs (`web-app/src/lib/model/patientModel.ts`).

use std::collections::BTreeMap;
use std::sync::{Mutex, MutexGuard};

use serde_json::{json, Value};

use super::events::Usage;
use super::genai_bridge::reply_limit_in;
use super::refusals::model_of;
use super::upstream::extract_tool_calls;

/// What a reply may run to where the server would end it sooner by itself.
const ROOM: u64 = 32_000;
/// The same where a window has no room for that.
const LESS_ROOM: u64 = 8_000;
/// The requests such a reply may take when the server never writes that much at
/// once.
pub(super) const MAX_PIECES: u32 = 8;

/// What a reply may run to where the server has to be told, none to tell it
/// nothing, and how much it gave by itself.
#[derive(Clone, Copy)]
struct Brief {
    room: Option<u64>,
    itself: u64,
}

/// By address and model.
static BRIEF: Mutex<BTreeMap<(String, String), Brief>> = Mutex::new(BTreeMap::new());

fn brief() -> MutexGuard<'static, BTreeMap<(String, String), Brief>> {
    BRIEF.lock().unwrap_or_else(|e| e.into_inner())
}

/// Whether a reply of `wrote` tokens to a request of `read` was ended by the
/// limit a server falls back on when it is given none. Such a limit is a round
/// number. Where a full window ends a reply is not, but then what was read and
/// written comes to one.
pub(super) fn is_by_default(read: Option<u64>, wrote: u64) -> bool {
    let round = wrote >= 64 && (wrote.is_multiple_of(128) || wrote.is_multiple_of(100));
    round && read.is_none_or(|read| !(read + wrote).is_multiple_of(1_024))
}

/// How long one reply may be, over the requests it takes.
pub(super) struct Length {
    server: (String, String),
    /// The request under way asks for this much, because nobody has said.
    asks_for: Option<u64>,
    /// Somebody has said, or the credit does.
    chosen: bool,
    /// The server takes no request that asks for any.
    turned_down: bool,
    /// Those that the server ended, and what they came to.
    pieces: u32,
    wrote: u64,
    /// What the first of them was counted as.
    usage: Value,
    /// What those after it had to read again.
    reread: u64,
}

impl Length {
    pub(super) fn of(url: &str, body: &Value) -> Self {
        Self {
            server: (url.to_string(), model_of(body).to_string()),
            asks_for: None,
            chosen: false,
            turned_down: false,
            pieces: 0,
            wrote: 0,
            usage: Value::Null,
            reread: 0,
        }
    }

    /// Says in a request how long the reply may be, where the server has to be
    /// told.
    pub(super) fn say(&mut self, asked: &mut Value) {
        self.chosen = reply_limit_in(asked).is_some();
        let told = brief().get(&self.server).and_then(|brief| brief.room);
        self.asks_for = told.filter(|_| !self.chosen && !self.turned_down);
        if let Some(room) = self.asks_for {
            asked["max_tokens"] = json!(room);
        }
    }

    /// The request under way was refused. True when it asked for room that the
    /// window or the plan may not have, and asks for less from now on.
    pub(super) fn gives_way(&mut self) -> bool {
        let Some(room) = self.asks_for else {
            return false;
        };
        if room > LESS_ROOM {
            if let Some(brief) = brief().get_mut(&self.server) {
                brief.room = Some(LESS_ROOM).filter(|room| *room > brief.itself);
            }
        } else {
            self.turned_down = true;
        }
        true
    }

    /// Whether the server ended a reply where it need not have, and how long it
    /// was by then. The rest is asked for if it is `begun`, and otherwise the
    /// whole of it. `named` is the limit that went out with the request.
    pub(super) fn is_cut_short(&mut self, completion: &Value, named: Option<u64>, begun: bool) -> Option<u64> {
        let ended = completion.pointer("/choices/0/finish_reason")?;
        let usage = Usage::from_completion(completion)?;
        let wrote = usage.completion_tokens?;
        if self.chosen || ended != "length" || !is_by_default(usage.prompt_tokens, wrote) {
            return None;
        }
        if named.is_none() && wrote < ROOM {
            brief().entry(self.server.clone()).or_insert(Brief { room: Some(ROOM), itself: wrote });
        }
        // The calls before the one that was cut off are whole, and are not made
        // a second time.
        if extract_tool_calls(completion).len() > 1 {
            return None;
        }
        let so_far = self.wrote + wrote;
        let goes_on = if begun {
            self.pieces + 1 < MAX_PIECES
        } else {
            // A thought is begun anew, and would come to as much again.
            named.is_none() && !self.turned_down
        };
        if !goes_on || so_far >= ROOM {
            return None;
        }
        if self.pieces == 0 {
            self.usage = completion["usage"].clone();
        } else {
            self.reread += usage.prompt_tokens.unwrap_or_default();
        }
        self.pieces += 1;
        self.wrote = so_far;
        Some(wrote)
    }

    /// The request that comes next, counted from the first.
    pub(super) fn next(&self) -> u32 {
        self.pieces + 1
    }

    /// Counts what the pieces before came to, as if the reply had come in one.
    pub(super) fn add_up(self, completion: &mut Value) {
        if self.pieces == 0 {
            return;
        }
        let last = Usage::from_completion(completion).unwrap_or_default();
        let wrote = self.wrote + last.completion_tokens.unwrap_or_default();
        let read = Usage::from_completion(&json!({ "usage": self.usage })).and_then(|usage| usage.prompt_tokens);
        let mut usage = self.usage;
        usage["completion_tokens"] = json!(wrote);
        usage["reread_tokens"] = json!(self.reread + last.prompt_tokens.unwrap_or_default());
        if let Some(read) = read {
            usage["total_tokens"] = json!(read + wrote);
        }
        completion["usage"] = usage;
    }
}
