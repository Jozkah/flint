//! Seeing one reply through.
//!
//! A long reply is a long time to hold a connection open. One that breaks off
//! part-way is gone on with from where it stopped, so a Wi-Fi hiccup or a
//! provider that restarts costs a pause, not the run and everything it had
//! written. So is one that the server ends early (see [`super::brief`]). One in
//! which the model thinks in circles is stopped here and asked for again (see
//! [`super::circles`]). The app does the same for its own runs
//! (`web-app/src/lib/model/patientModel.ts`).

use serde_json::{json, Value};
use tauri_plugin_agent_tools::harness_error::HarnessError;
use tokio::sync::mpsc;

use super::brief::{Length, MAX_PIECES};
use super::circles::{self, MAX_ROUNDS};
use super::continuation::{ask_for_the_rest, whole_len, whole_words, Rest};
use super::events::StreamEvent;
use super::genai_bridge::{next_delay, request, ChatPlan, Ended};
use super::learned_window::{is_outgrown_by, parse_context_limit};
use super::r#loop::ModelInvoker;
use super::on_the_wire::OnTheWire;
use super::refusals;
use super::text_calls::Reader;
use super::unreadable::{self, MAX_SLIPS};
use super::upstream::CONTEXT_OVERFLOW_MARKER;
use super::verification::strip_reasoning;

/// How many times one reply is picked up again. Each time costs the tokens it
/// had already used, so a connection that never holds has to end somewhere.
pub(super) const MAX_DROPS: u32 = 3;

/// In the completion of a reply that did not fit beside its conversation: the
/// window, or null where the server does not say how large that is.
pub(super) const WINDOW_FULL: &str = "window_full";

/// One reply to `body` from the server at `url`, over as many requests as it
/// takes. `plan` prepares the request for a body, in whichever format the
/// provider speaks.
pub(super) async fn see_through<'a>(
    url: &str,
    body: &Value,
    events: &mpsc::UnboundedSender<StreamEvent>,
    plan: impl Fn(&Value) -> Result<ChatPlan<'a>, String>,
) -> Result<Value, String> {
    let mut reply = Reply { guards: Some(Guards::default()), ..Default::default() };
    let mut wire = OnTheWire::of(body);
    let mut length = Length::of(url, body);
    let mut drops = 0;
    let mut slips = 0;
    let mut rounds = 0;
    let mut refused = 0;
    // An answer the server ended early, while the rest of it is asked for.
    let mut kept = None;
    loop {
        let mut asked = reply.asked_in(body);
        length.say(&mut asked);
        wire.send(&mut asked);
        let sent = refusals::fit(url, asked);
        reply.reader.offer(url, &sent);
        let plan = plan(&sent)?;
        let (sink, heard) = mpsc::unbounded_channel();
        let asking = async {
            let ended = request(&plan, &sent, &sink).await;
            // Closes the channel, which is what ends the passing on.
            drop(sink);
            ended
        };
        // In this one task, so a run that is stopped takes both with it. The
        // passing on is over when the request is, or before that where nothing
        // will come of it: the request is dropped then, which hangs up.
        let (ended, circle) = {
            let passing = reply.pass_on(heard, events, &mut wire);
            tokio::pin!(asking, passing);
            tokio::select! {
                biased;
                circle = &mut passing => match circle {
                    Some(Circle::Thoughts) => (Err(Ended::for_good(circles::GIVEN_UP.into())), circle),
                    Some(Circle::Answer) => (Err(Ended::for_good(circles::SAID_ENOUGH.into())), circle),
                    None => (asking.await, None),
                },
                ended = &mut asking => {
                    passing.await;
                    (ended, None)
                }
            }
        };
        let in_circles = circle == Some(Circle::Thoughts);
        let ended = match ended {
            Ok(completion) => {
                refusals::answered(url, &sent, &completion);
                if let Some(wrote) = length.is_cut_short(&completion, plan.wire.reply_limit(), reply.is_begun(body)) {
                    if reply.is_begun(body) {
                        kept = Some(completion);
                    }
                    reply.broke_off(body);
                    reply.fault = None;
                    let _ = events.send(StreamEvent::Retry {
                        attempt: length.next(),
                        max_attempts: MAX_PIECES,
                        delay_ms: 0,
                        reason: format!("the server ended the reply after {wrote} tokens: asking for more"),
                    });
                    continue;
                }
                reply.let_go(events);
                let mut reader = std::mem::take(&mut reply.reader);
                let mut completion = reply.complete(completion);
                show(reader.make_calls(&mut completion), events);
                wire.receive(&mut completion);
                length.add_up(&mut completion);
                return Ok(completion);
            }
            Err(ended) => ended,
        };
        if ended.learned && refused < refusals::MAX_ROUNDS {
            refused += 1;
            continue;
        }
        // No shorter reply makes room for a conversation that is too long itself.
        if ended.refused && !is_outgrown_by(&sent, &ended.error) && length.gives_way() {
            continue;
        }
        if ended.affordable.is_some_and(|most| reply.shorten(most)) {
            continue;
        }
        let (tried, most) = match ended.unreadable {
            _ if in_circles => (&mut rounds, MAX_ROUNDS),
            Some(_) => (&mut slips, MAX_SLIPS),
            None => (&mut drops, ended.pick_ups),
        };
        if *tried >= most {
            refusals::gave_up(url, &sent);
            // Held back as a possible repeat, it never showed that it was none.
            reply.rest = None;
            reply.let_go(events);
            show(reply.reader.give_up(), events);
            if let Some(completion) = kept {
                let mut completion = reply.what_there_is(completion);
                length.add_up(&mut completion);
                if ended.error.contains(CONTEXT_OVERFLOW_MARKER) {
                    completion[WINDOW_FULL] = json!(parse_context_limit(&ended.error));
                }
                return Ok(completion);
            }
            return Err(match ended.unreadable {
                Some(fault) => format!(
                    "The model kept writing replies that its server could not read; try again or pick another model.\n\n{fault}"
                ),
                None => ended.error,
            });
        }
        let wait = if ended.unreadable.is_some() || in_circles { 0 } else { *tried };
        let delay = next_delay(wait, None, rand::random::<f64>());
        *tried += 1;
        let tried = *tried;
        if in_circles {
            reply.now.reasoning.clear();
        }
        reply.broke_off(body);
        log::warn!(
            "agent: a reply broke off ({}) -- picking it up in {}ms ({tried}/{most})",
            unreadable::for_the_log(&ended.error),
            delay.as_millis()
        );
        reply.fault = match ended.unreadable {
            _ if in_circles => Some(Fault::InCircles),
            fault => fault.map(Fault::Unreadable),
        };
        let reason = if in_circles { "the model was going round in circles while it was thinking" } else { &ended.error };
        let _ = events.send(StreamEvent::Retry {
            attempt: tried + 1,
            max_attempts: most + 1,
            delay_ms: delay.as_millis() as u64,
            reason: reason.split_whitespace().collect::<Vec<_>>().join(" "),
        });
        if let Some(reason) =
            tauri_plugin_agent_tools::lifecycle::sleep_unless_stopped(delay).await
        {
            return Err(format!(
                "{} (retry {} while waiting to retry)",
                ended.error,
                reason.as_str()
            ));
        }
    }
}

/// Goes on with a reply to `body` that was cut off after it had `said` this
/// much. The completion is that of the whole reply.
pub(super) async fn go_on(
    model: &dyn ModelInvoker,
    body: &Value,
    said: &str,
    events: &mpsc::UnboundedSender<StreamEvent>,
) -> Result<Value, HarnessError> {
    let mut reply = Reply {
        before: Written { text: said.into(), ..Default::default() },
        rest: Some(Rest::of(said, false)),
        ..Default::default()
    };
    let asked = reply.asked_in(body);
    let mut wire = OnTheWire::default();
    let (sink, heard) = mpsc::unbounded_channel();
    let asking = async {
        let answer = model.invoke(&asked, &sink).await;
        drop(sink);
        answer
    };
    let (answer, _) = tokio::join!(asking, reply.pass_on(heard, events, &mut wire));
    reply.let_go(events);
    answer.map(|completion| reply.complete(completion))
}

/// Whether `text` is an answer to `body` that can be gone on with. A thought,
/// or a tool call that was half written, is asked for again. So is an answer in
/// a set format, whose two halves would not parse as one.
pub(super) fn is_begun(body: &Value, text: &str) -> bool {
    let set_format = body.pointer("/response_format/type").is_some_and(|kind| kind != "text");
    !set_format && !strip_reasoning(text).trim().is_empty()
}

/// What has been written, as whoever is reading along has it.
#[derive(Default)]
struct Written {
    text: String,
    reasoning: String,
}

/// What was wrong with a reply that is asked for again.
enum Fault {
    /// The server could not read it, for this reason.
    Unreadable(String),
    InCircles,
}

/// What goes round in one.
#[derive(Clone, Copy, PartialEq)]
enum Circle {
    Thoughts,
    Answer,
}

struct Guards {
    thoughts: circles::Guard,
    answer: circles::Guard,
}

impl Default for Guards {
    fn default() -> Self {
        Self { thoughts: circles::Guard::default(), answer: circles::Guard::of_an_answer() }
    }
}

/// A reply and the requests it takes.
#[derive(Default)]
struct Reply {
    /// By the requests that broke off. Empty while there is no answer to go on
    /// with: the reply is then asked for from the start.
    before: Written,
    /// By the request under way.
    now: Written,
    /// What has come in since: half a word perhaps, or the mark a line begins
    /// with. It is shown once it is whole. When the connection drops there, the
    /// model takes another word as often as not, and this one would be left
    /// standing.
    loose: String,
    /// Whether the request before broke off inside a word.
    mid_word: bool,
    /// What of its text is new, when it goes on with an answer.
    rest: Option<Rest>,
    /// What was wrong with the one before.
    fault: Option<Fault>,
    /// They see when the model goes round in circles. None where the model it is
    /// asked of sees to that itself.
    guards: Option<Guards>,
    /// The longest it may be for the credit there is.
    most: Option<u64>,
    /// Whether it goes without thinking for the same reason.
    unthinking: bool,
    /// Finds the calls a model wrote out as text.
    reader: Reader,
}

impl Reply {
    /// The body that asks for what is still missing.
    fn asked_in(&self, body: &Value) -> Value {
        let mut body = body.clone();
        let goes_on = !self.before.text.is_empty();
        let messages = body.get_mut("messages").and_then(Value::as_array_mut);
        if let (true, Some(messages)) = (goes_on, messages) {
            let written = whole_words(&self.before.text);
            messages.push(json!({ "role": "assistant", "content": written }));
            let ask = ask_for_the_rest(&strip_reasoning(written));
            messages.push(json!({ "role": "user", "content": ask }));
        }
        match &self.fault {
            Some(Fault::Unreadable(fault)) => unreadable::tell(&mut body, fault, goes_on),
            Some(Fault::InCircles) => {
                let offers = body["tools"].as_array().is_some_and(|tools| !tools.is_empty());
                let words = circles::words_for(offers && body["tool_choice"] != "none");
                unreadable::say(&mut body, &words);
            }
            None => {}
        }
        if let (true, Some(body)) = (self.unthinking, body.as_object_mut()) {
            body.remove("reasoning_effort");
        }
        if let Some(most) = self.most {
            let key = ["max_completion_tokens", "max_tokens"].into_iter().find(|key| body.get(key).is_some());
            let limit = &mut body[key.unwrap_or("max_tokens")];
            *limit = json!(limit.as_u64().map_or(most, |limit| limit.min(most)));
        }
        body
    }

    /// Holds it to `most` tokens. False when that is known and did not do.
    fn shorten(&mut self, most: u64) -> bool {
        if self.most.is_some_and(|known| known <= most) {
            // Claude's format may add a budget for thinking to the answer.
            return !std::mem::replace(&mut self.unthinking, true);
        }
        self.most = Some(most);
        true
    }

    /// Hand the request's events on, and keep what they said. Over at once when
    /// the model goes round in circles.
    async fn pass_on(
        &mut self,
        mut heard: mpsc::UnboundedReceiver<StreamEvent>,
        events: &mpsc::UnboundedSender<StreamEvent>,
        wire: &mut OnTheWire,
    ) -> Option<Circle> {
        while let Some(mut event) = heard.recv().await {
            match &mut event {
                StreamEvent::Token { text } => {
                    if self.guards.as_mut().is_some_and(|guards| guards.answer.add(text)) {
                        return Some(Circle::Answer);
                    }
                    match &mut self.rest {
                        Some(rest) => self.loose.push_str(&rest.take(text)),
                        None => self.loose.push_str(text),
                    }
                    let half = self.loose.split_off(whole_len(&self.loose));
                    *text = std::mem::replace(&mut self.loose, half);
                    self.now.text.push_str(text);
                    *text = self.reader.show(text);
                    if text.is_empty() {
                        continue;
                    }
                }
                StreamEvent::Reasoning { text } => {
                    if self.guards.as_mut().is_some_and(|guards| guards.thoughts.add(text)) {
                        return Some(Circle::Thoughts);
                    }
                    self.now.reasoning.push_str(text);
                }
                StreamEvent::ToolCallStarted { id, name } => {
                    self.let_go(events);
                    // The server reads the calls itself: what looks like one is text.
                    show(self.reader.give_up(), events);
                    wire.own_id(id);
                    wire.own_name(name);
                }
                StreamEvent::ToolCallArgsDelta { id, .. } => {
                    self.let_go(events);
                    wire.own_id(id);
                }
                _ => self.let_go(events),
            }
            let _ = events.send(event);
        }
        None
    }

    /// Hand on the text that was held back: it is over, or something follows.
    fn let_go(&mut self, events: &mpsc::UnboundedSender<StreamEvent>) {
        let mut text = std::mem::take(&mut self.loose);
        text.push_str(&self.rest.as_mut().map(Rest::end).unwrap_or_default());
        self.now.text.push_str(&text);
        show(self.reader.show(&text), events);
    }

    /// Whether there is an answer to go on with by now.
    fn is_begun(&self, body: &Value) -> bool {
        is_begun(body, &[self.before.text.as_str(), &self.now.text].concat())
    }

    /// The request under way broke off.
    fn broke_off(&mut self, body: &Value) {
        if let Some(guards) = &mut self.guards {
            guards.thoughts = circles::Guard::default();
        }
        let now = std::mem::take(&mut self.now);
        self.mid_word = !std::mem::take(&mut self.loose).is_empty();
        self.before.text.push_str(&now.text);
        if !is_begun(body, &self.before.text) {
            self.before = Written::default();
            self.rest = None;
            self.reader = Reader::default();
            return;
        }
        self.before.reasoning = both(&self.before.reasoning, &now.reasoning);
        self.rest = Some(Rest::of(&self.before.text, self.mid_word));
    }

    /// The completion of what there is of the reply, from that of a request before
    /// the last. What that came to is counted already.
    fn what_there_is(self, mut completion: Value) -> Value {
        completion["usage"] = Value::Null;
        if let Some(message) = completion.pointer_mut("/choices/0/message") {
            message["content"] = json!([self.before.text, self.now.text].concat());
            let thought = both(&self.before.reasoning, &self.now.reasoning);
            if !thought.is_empty() {
                message["reasoning_content"] = json!(thought);
            }
        }
        completion
    }

    /// The completion of the whole reply, from that of its last request.
    fn complete(self, mut completion: Value) -> Value {
        if self.before.text.is_empty() {
            return completion;
        }
        if let Some(message) = completion.pointer_mut("/choices/0/message") {
            let content = message["content"].as_str().unwrap_or_default();
            let mut rest = Rest::of(&self.before.text, self.mid_word);
            let text = [self.before.text.as_str(), &rest.take(content), &rest.end()].concat();
            message["content"] = json!(text);
            let thought = message["reasoning_content"].as_str().unwrap_or_default();
            let thought = both(&self.before.reasoning, thought);
            if !thought.is_empty() {
                message["reasoning_content"] = json!(thought);
            }
        }
        completion
    }
}

fn show(text: String, events: &mpsc::UnboundedSender<StreamEvent>) {
    if !text.is_empty() {
        let _ = events.send(StreamEvent::Token { text });
    }
}

fn both(first: &str, second: &str) -> String {
    let gap = if first.is_empty() || second.is_empty() { "" } else { "\n\n" };
    format!("{first}{gap}{second}")
}

#[cfg(test)]
mod tests {
    use super::*;

    /// Reasoning some servers leave in the text is not an answer to go on with.
    #[test]
    fn only_an_answer_is_gone_on_with() {
        let body = json!({ "messages": [{ "role": "user", "content": "hi" }] });
        let asked_for = |body: &Value, written: &str| {
            let mut reply = Reply { now: Written { text: written.into(), ..Default::default() }, ..Default::default() };
            reply.broke_off(body);
            reply.asked_in(body)["messages"].as_array().map(Vec::len)
        };
        for (written, goes_on) in [
            ("", false),
            ("  \n", false),
            ("<think>Let me see", false),
            ("<think>Seen.</think>\n", false),
            ("<think>Seen.</think>Hello", true),
            ("Hello", true),
        ] {
            assert_eq!(asked_for(&body, written), Some(if goes_on { 3 } else { 1 }), "{written:?}");
        }
        // Half of a JSON object and the start of another are not one.
        let mut body = body;
        body["response_format"] = json!({ "type": "json_schema" });
        assert_eq!(asked_for(&body, "{\"a\":"), Some(1));
    }

    #[test]
    fn the_completion_carries_the_whole_reply() {
        let broke_off = |text: &str, reasoning: &str| {
            let now = Written { text: text.into(), reasoning: reasoning.into() };
            let mut reply = Reply { now, ..Default::default() };
            reply.broke_off(&json!({}));
            reply
        };
        let last = json!({
            "choices": [{
                "message": { "content": "two.", "reasoning_content": "second", "tool_calls": [{ "id": "c" }] },
                "finish_reason": "tool_calls",
            }],
            "usage": { "total_tokens": 9 },
        });
        let whole = broke_off("One,", "first").complete(last);
        let message = &whole["choices"][0]["message"];
        assert_eq!(message["content"], "One, two.");
        assert_eq!(message["reasoning_content"], "first\n\nsecond");
        assert_eq!(message["tool_calls"][0]["id"], "c");
        assert_eq!(whole["usage"]["total_tokens"], 9);

        // A model with nothing to add has said it all already.
        let whole = broke_off("All of it.", "")
            .complete(json!({ "choices": [{ "message": { "content": null } }] }));
        assert_eq!(whole["choices"][0]["message"]["content"], "All of it.");
    }
}
