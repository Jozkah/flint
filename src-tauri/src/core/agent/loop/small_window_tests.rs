//! A long run in a small context window: LM Studio and Ollama start a model
//! with 4,096 tokens unless told otherwise, and the instructions and tools of a
//! run take more than that before anything is said.
//!
//! The model writes one file per step here, in a window that counts as this app
//! does. What is watched is what a person would notice: that the run gets to
//! its end, that the model still knows its task and its last step in every
//! request, and how often it is refused or summed up on the way.

use super::tests::MockTool;
use super::*;
use crate::core::agent::compaction_policy::{estimate_message_tokens, estimate_tokens, estimate_tokens_str};
use crate::core::agent::learned_window;
use async_trait::async_trait;
use serde_json::{json, Value};
use std::sync::Mutex as StdMutex;
use tauri_plugin_agent_tools::compaction_policy::Policy;

const TASK: &str = "Write the files one after the other, then say that you are done.";

#[derive(Default)]
struct Seen {
    /// The requests that were answered, summaries left out.
    sent: Vec<Value>,
    refused: usize,
    /// Replies that ended where the window did.
    cut: usize,
    summed_up: usize,
}

struct Writer {
    room: u64,
    steps: usize,
    /// How long each file is.
    chars: usize,
    /// How many it writes in one step.
    at_once: usize,
    /// Whether a refusal says how many tokens there are.
    tells: bool,
    /// How many tokens the server counts for each of this app's.
    counts: f64,
    /// How many tokens it thinks for before each step.
    thinks: u64,
    /// Whether it gives out what it thinks, and counts it when it comes back.
    aloud: bool,
    /// Whether it gets back only what it thought since the last message of a user.
    forgets: bool,
    /// Whether it thinks less when told to be brief.
    heeds: bool,
    /// The tool it calls.
    calls: &'static str,
    /// What it says once the files are there.
    last_words: String,
    seen: StdMutex<Seen>,
}

impl Writer {
    fn new(room: u64, steps: usize) -> Self {
        Self {
            room,
            steps,
            chars: 2_000,
            at_once: 1,
            tells: true,
            counts: 1.0,
            thinks: 0,
            aloud: false,
            forgets: false,
            heeds: true,
            calls: "write",
            last_words: "done".into(),
            seen: StdMutex::default(),
        }
    }

    fn seen(&self) -> std::sync::MutexGuard<'_, Seen> {
        self.seen.lock().unwrap()
    }
}

fn thoughts_in(message: &Value) -> u64 {
    message["reasoning_content"].as_str().map_or(0, estimate_tokens_str)
}

/// What was thought apart: not every server counts it.
fn weigh(request: &Value) -> u64 {
    let of = |key: &str| request[key].as_array().cloned().unwrap_or_default();
    estimate_tokens(&strip_assistant_reasoning(&of("messages")))
        + of("tools").iter().map(|t| estimate_tokens_str(&t.to_string())).sum::<u64>()
}

fn overflow(words: String) -> HarnessError {
    format!("[{}] Upstream returned HTTP 400: {words}", crate::core::agent::upstream::CONTEXT_OVERFLOW_MARKER)
        .into()
}

#[async_trait]
impl ModelInvoker for Writer {
    async fn invoke(
        &self,
        request: &Value,
        events: &mpsc::UnboundedSender<StreamEvent>,
    ) -> Result<Value, HarnessError> {
        let messages = request["messages"].as_array().map(Vec::as_slice).unwrap_or_default();
        let since = messages.iter().rposition(|m| m["role"] == "user").filter(|_| self.forgets).unwrap_or(0);
        let again: u64 = messages[since..].iter().map(thoughts_in).sum();
        let size = (weigh(request) as f64 * self.counts) as u64 + if self.aloud { again } else { 0 };
        let mut seen = self.seen();
        if size > self.room {
            seen.refused += 1;
            return Err(overflow(if self.tells {
                format!(
                    "This model's maximum context length is {} tokens. However, your messages resulted in {size} tokens.",
                    self.room
                )
            } else {
                "context_length_exceeded".to_string()
            }));
        }
        let usage = |wrote: u64| json!({ "prompt_tokens": size, "completion_tokens": wrote, "total_tokens": size + wrote });
        let asked = request["messages"].as_array().and_then(|m| m.last()).and_then(|m| m["content"].as_str());
        let summary = asked.is_some_and(|text| text.starts_with("[Compaction request"))
            || request["tools"].as_array().is_none_or(Vec::is_empty);
        if summary {
            seen.summed_up += 1;
            let text = format!("SUMMARY {}", "of what was written so far. ".repeat(12));
            return Ok(json!({ "choices": [{ "message": { "content": text }, "finish_reason": "stop" }], "usage": usage(50) }));
        }
        let step = seen.sent.len();
        let left = self.room - size;
        let writes = (step < self.steps).then(|| {
            json!({ "path": format!("{step}.txt"), "content": "line of text\n".repeat(self.chars / 13) }).to_string()
        });
        // Asked for the rest of what it was saying, it goes on from there.
        let (said, asked) = match request["messages"].as_array().map(Vec::as_slice) {
            Some([.., said, asked]) => (said, asked),
            _ => (&Value::Null, &Value::Null),
        };
        let gone_on = asked["content"].as_str().is_some_and(|ask| ask.starts_with("Your last message was cut off"));
        let said = said["content"].as_str().filter(|_| gone_on).unwrap_or_default();
        let whole = writes.as_deref().unwrap_or_else(|| self.last_words.strip_prefix(said).expect("its own words"));
        let takes = estimate_tokens_str(whole) * if writes.is_some() { self.at_once as u64 } else { 1 };
        let told = request["messages"].as_array().and_then(|m| m.last()).is_some_and(|m| m.to_string().contains("Think only briefly"));
        // To go on takes less thought than to begin.
        let thinks = if (told && self.heeds) || gone_on { self.thinks.min(100) } else { self.thinks };
        // It ends where the window does, whatever it was in the middle of.
        let cut = thinks + takes > left;
        let kept = if cut { left.saturating_sub(thinks) as usize * 4 } else { whole.len() };
        let kept = &whole[..kept.min(whole.len())];
        let call = (0..self.at_once).map(|n| {
            let name = if n == 0 { step.to_string() } else { format!("{step}-{n}") };
            let arguments = kept.replace(&format!("{step}.txt"), &format!("{name}.txt"));
            json!({ "id": format!("c{name}"), "type": "function", "function": { "name": self.calls, "arguments": arguments } })
        });
        let mut message = json!({ "content": "" });
        if writes.is_none() {
            message["content"] = json!(kept);
            for piece in kept.split_inclusive(' ') {
                let _ = events.send(StreamEvent::Token { text: piece.into() });
            }
        } else if !kept.is_empty() {
            message["tool_calls"] = call.collect();
        }
        if self.thinks > 0 {
            message["reasoning_content"] = json!("Hm. ".repeat(if self.aloud { thinks as usize } else { 1 }));
        }
        let finish = match cut {
            true => "length",
            false if writes.is_some() => "tool_calls",
            false => "stop",
        };
        let wrote = if cut { left } else { thinks + takes };
        if cut {
            seen.cut += 1;
        } else {
            seen.sent.push(request.clone());
        }
        Ok(json!({ "choices": [{ "message": message, "finish_reason": finish }], "usage": usage(wrote) }))
    }
}

fn tool(name: &str, tokens: usize) -> Value {
    json!({ "type": "function", "function": {
        "name": name,
        "description": "word ".repeat(tokens * 4 / 5),
        "parameters": { "type": "object", "properties": {} },
    } })
}

/// Instructions of so many tokens, and the task.
fn opening(instructions: usize) -> Vec<Value> {
    vec![
        json!({ "role": "system", "content": "word ".repeat(instructions * 4 / 5) }),
        json!({ "role": "user", "content": TASK }),
    ]
}

/// The body of a run as it is started, where this much is known of the window.
fn body(model: &str, window: Option<u64>) -> Value {
    plan_compaction(&json!({ "model": model }), &Policy::default(), window, None).unwrap()
}

async fn run(model: &Writer, body: Value, tools: &[Value], conversation: Vec<Value>) -> (Result<Value, HarnessError>, Vec<StreamEvent>) {
    run_on(&MockTool::default(), model, body, tools, conversation).await
}

/// [`run`], its calls answered by `invoker`.
async fn run_on(
    invoker: &impl ToolInvoker,
    model: &Writer,
    body: Value,
    tools: &[Value],
    conversation: Vec<Value>,
) -> (Result<Value, HarnessError>, Vec<StreamEvent>) {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let result = run_turn_cycle(
        &tx,
        &body,
        "m",
        tools,
        conversation,
        0,
        &mut SessionBudget::new(None),
        model,
        invoker,
        crate::core::agent::plan::RunMode::Normal,
        None,
        None,
        None,
        None,
    )
    .await;
    (result, std::iter::from_fn(|| rx.try_recv().ok()).collect())
}

/// The text a person read along.
fn read_along(events: &[StreamEvent]) -> String {
    events.iter().filter_map(|ev| if let StreamEvent::Token { text } = ev { Some(text.as_str()) } else { None }).collect()
}

fn text_of(request: &Value) -> String {
    request["messages"].to_string()
}

/// Every request carries the task and, whole, the step just done.
fn assert_told(sent: &[Value]) {
    for (step, request) in sent.iter().enumerate() {
        let text = text_of(request);
        assert!(text.contains(TASK), "request {step} has lost the task");
        if step > 0 {
            let last = step - 1;
            assert!(text.contains(&format!("\"tool_call_id\":\"c{last}\"")), "request {step} has lost its last result");
            assert!(text.contains(&format!("{last}.txt")), "request {step} has lost its last call");
        }
    }
}

/// A model may think for many times what it writes, and many a template repeats
/// it all. That goes before anything is summed up; the last steps keep theirs.
#[tokio::test]
async fn old_thinking_goes_before_anything_is_summed_up() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    let model = Writer { thinks: 900, aloud: true, chars: 200, ..Writer::new(16_384, 14) };
    let (result, _) = run(&model, body("m-aloud", Some(16_384)), &tools, opening(2_700)).await;
    assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done");
    let seen = model.seen();
    assert_told(&seen.sent);
    assert_eq!((seen.refused, seen.summed_up), (0, 0));
    let last = seen.sent.last().unwrap()["messages"].as_array().unwrap();
    let thoughts: Vec<_> = last.iter().filter(|m| m["role"] == "assistant").map(|m| thoughts_in(m) > 0).collect();
    assert!(thoughts.starts_with(&[false, false]) && thoughts.ends_with(&[true, true, true]), "{thoughts:?}");
}

/// The answer of a turn before stays word for word when only the thinking that
/// led to it is too long for the window.
#[tokio::test]
async fn an_answer_is_not_summed_up_for_the_sake_of_its_thinking() {
    let tools = [tool("write", 200)];
    let mut conversation = opening(900);
    let story = json!({ "role": "assistant", "content": "The keeper was called Ossian Vell.", "reasoning_content": "Hm. ".repeat(5_500) });
    conversation.splice(1..1, [json!({ "role": "user", "content": "Tell me a story." }), story]);
    let model = Writer { aloud: true, chars: 100, ..Writer::new(8_192, 2) };
    let (result, _) = run(&model, body("m-story", Some(8_192)), &tools, conversation).await;
    assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done");
    let seen = model.seen();
    assert_eq!((seen.refused, seen.summed_up), (0, 0));
    assert!(seen.sent.iter().all(|request| text_of(request).contains("Ossian Vell")));
}

/// Five and a half thousand tokens of an 8K window are instructions and tools.
/// Four steps later the eight messages always kept were the whole conversation:
/// there was nothing to sum up, and the run ended.
#[tokio::test]
async fn a_run_goes_on_after_the_first_steps_have_filled_its_window() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    for tells in [true, false] {
        let model = Writer { tells, chars: 3_000, ..Writer::new(8_192, 6) };
        let (result, _) = run(&model, body("m-first-steps", None), &tools, opening(2_700)).await;
        let result = result.unwrap_or_else(|e| panic!("tells: {tells}: {e}"));
        assert_eq!(result["choices"][0]["message"]["content"], "done", "tells: {tells}");
        assert_told(&model.seen().sent);
    }
}

/// Once a refusal has said how much there is, the run keeps to it: no request
/// is refused again, and a summary buys more than one step.
#[tokio::test]
async fn a_window_named_by_a_refusal_is_kept_to_for_the_rest_of_the_run() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    let model = Writer::new(12_000, 24);
    let (result, _) = run(&model, body("m-named", None), &tools, opening(2_700)).await;
    assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done");
    let seen = model.seen();
    assert_told(&seen.sent);
    assert!(seen.refused <= 1, "refused {} times", seen.refused);
    assert!(seen.summed_up <= 8, "summed up {} times in 24 steps", seen.summed_up);
}

/// A model went through the same files for 131 steps and 15 summaries, to have it all
/// before its first change, and ended without one.
#[tokio::test]
async fn a_run_that_is_summed_up_again_without_a_change_is_told_so() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    for calls in ["read", "write"] {
        let model = Writer { calls, ..Writer::new(12_000, 24) };
        let (result, _) = run(&model, body("m-circles", Some(12_000)), &tools, opening(2_700)).await;
        assert!(result.is_ok(), "{calls}");
        let seen = model.seen();
        assert!(seen.summed_up >= 3, "{calls}: summed up {} times", seen.summed_up);
        let told: Vec<bool> = seen.sent.iter().map(|request| text_of(request).contains("no file has been changed since")).collect();
        assert_eq!(told.iter().any(|told| *told), calls == "read", "{calls}: {told:?}");
        assert!(!told[0], "not before there is a reason");
    }
}

/// Where the window is known beforehand and what every request carries passes
/// the point where a conversation is summed up, each step was.
#[tokio::test]
async fn a_run_is_not_summed_up_at_every_step_where_its_tools_fill_most_of_the_window() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    for window in [8_192, 12_000] {
        let model = Writer::new(window, 12);
        let (result, _) = run(&model, body("m-known", Some(window)), &tools, opening(2_700)).await;
        assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done", "{window}");
        let seen = model.seen();
        assert_told(&seen.sent);
        assert!(seen.summed_up <= 6, "{window}: summed up {} times in 12 steps", seen.summed_up);
        assert!(seen.refused <= 1, "{window}: refused {} times", seen.refused);
    }
}

/// A step of a thousand tokens in a room of three thousand: two of them fit
/// between one summary and the next, and none has to be refused.
#[tokio::test]
async fn a_summary_buys_more_than_one_large_step() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    for (window, chars) in [(12_000, 4_000), (7_000, 1_000)] {
        let model = Writer { chars, ..Writer::new(window, 24) };
        let (result, _) = run(&model, body("m-large-steps", Some(window)), &tools, opening(2_700)).await;
        assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done", "{window}");
        let seen = model.seen();
        assert_told(&seen.sent);
        assert_eq!(seen.refused, 0, "{window}");
        assert!(seen.summed_up <= 12, "{window}: summed up {} times in 24 steps", seen.summed_up);
    }
}

/// This app counts characters, the server tokens: code and other languages are
/// a good deal more of them.
#[tokio::test]
async fn a_server_that_counts_more_than_this_app_does_is_believed() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    for window in [None, Some(12_000)] {
        let model = Writer { counts: 1.4, ..Writer::new(12_000, 12) };
        let (result, _) = run(&model, body("m-counts", window), &tools, opening(2_700)).await;
        assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done", "{window:?}");
        let seen = model.seen();
        assert_told(&seen.sent);
        assert!(seen.refused <= 1, "{window:?}: refused {} times", seen.refused);
        assert!(seen.summed_up <= 6, "{window:?}: summed up {} times in 12 steps", seen.summed_up);
    }
}

fn names(request: &Value) -> Vec<&str> {
    let tools = request["tools"].as_array().unwrap();
    tools.iter().map(|t| t["function"]["name"].as_str().unwrap()).collect()
}

/// All the tools of a run would leave a 24K window almost nothing. Where that
/// is known, no request has to be refused to find it out, and nothing is summed
/// up to make room for tools.
#[tokio::test]
async fn a_known_window_too_small_for_every_tool_gets_the_core_ones_at_once() {
    let mut tools: Vec<_> = (0..40).map(|i| tool(&format!("extra_{i}"), 420)).collect();
    tools.extend([tool("write", 1_400), tool("read", 1_400)]);
    let model = Writer::new(24_000, 12);
    let (result, events) = run(&model, body("m-crowded", Some(24_000)), &tools, opening(2_700)).await;
    assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done");
    {
        let seen = model.seen();
        assert_eq!((seen.refused, seen.summed_up), (0, 0));
        assert!(seen.sent.iter().all(|request| names(request) == ["write", "read"]));
    }
    let told = |ev: &StreamEvent| matches!(ev, StreamEvent::Retry { reason, .. } if reason.contains("core tools"));
    assert_eq!(events.iter().filter(|ev| told(ev)).count(), 1, "the person is told, once");

    // One with room for them keeps them all.
    let model = Writer::new(128_000, 2);
    run(&model, body("m-roomy", Some(128_000)), &tools, opening(2_700)).await.0.unwrap();
    assert_eq!(names(&model.seen().sent[0]).len(), 42);
}

/// Where the instructions and tools do not fit by themselves, no summary helps
/// and the person is told what does.
#[tokio::test]
async fn a_window_too_small_for_the_instructions_says_so() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    for window in [None, Some(4_096)] {
        let model = Writer::new(4_096, 1);
        let (result, _) = run(&model, body("m-hopeless", window), &tools, opening(2_700)).await;
        let error = result.unwrap_err();
        assert_eq!(error.kind(), ErrorKind::ContextOverflow);
        let words = error.message();
        assert!(words.contains("4096") && words.contains("instructions and tools"), "{words}");
        assert!(words.contains("larger context"), "{words}");
        let seen = model.seen();
        assert_eq!((seen.refused, seen.summed_up), (1, 0), "nothing is summed up in vain");
    }
}

/// Somebody who switched automatic compaction off is not summed up until a
/// request was refused, or a reply cut off, for want of room.
#[tokio::test]
async fn automatic_compaction_can_be_switched_off() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    let policy = Policy { auto: false, ..Policy::default() };
    for (window, learned) in [(Some(12_000), None), (None, Some(12_000)), (None, None)] {
        let body = plan_compaction(&json!({ "model": "m-switched-off" }), &policy, window, learned).unwrap();
        let model = Writer::new(12_000, 24);
        let (result, _) = run(&model, body, &tools, opening(2_700)).await;
        assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done", "{window:?}");
        let seen = model.seen();
        assert_told(&seen.sent);
        let full = seen.refused + seen.cut;
        assert!(full > 0, "{window:?} {learned:?}");
        assert_eq!(seen.summed_up, full, "{window:?} {learned:?}: only a full window is summed up");
    }
}

/// A model that thinks before each step ran out of window in the middle of a
/// thought, was told that it had said nothing, thought as long again, and the
/// run ended half-way as if it were finished.
#[tokio::test]
async fn a_reply_the_full_window_cut_off_is_asked_for_again_with_room_for_it() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    for (room, window) in [(12_000, None), (12_000, Some(12_000)), (9_000, Some(9_000)), (16_384, None), (14_321, None)] {
        let model = Writer { thinks: 1_200, ..Writer::new(room, 24) };
        let (result, events) = run(&model, body("m-thinks", window), &tools, opening(2_700)).await;
        let result = result.unwrap_or_else(|e| panic!("{room} {window:?}: {e}"));
        assert_eq!(result["choices"][0]["message"]["content"], "done", "{room} {window:?}");
        let seen = model.seen();
        assert_told(&seen.sent);
        assert_eq!(seen.sent.len(), 25, "{room} {window:?}");
        assert!(seen.cut + seen.refused <= 12, "{room} {window:?}: cut {} times, refused {}", seen.cut, seen.refused);
        // Whoever is watching hears that a call it was in the middle of is void.
        // A window of an odd size is not known for one until it cuts off a second.
        let told = |ev: &StreamEvent| matches!(ev, StreamEvent::Retry { reason, .. } if reason.contains("window was full"));
        let unknown = usize::from(room == 14_321);
        assert_eq!(events.iter().filter(|ev| told(ev)).count(), seen.cut - unknown, "{room} {window:?}");
    }
}

/// Every tool of a run fits a 24K window, and then nothing else does.
#[tokio::test]
async fn tools_that_leave_no_room_for_a_reply_are_left_out() {
    let mut tools: Vec<_> = (0..40).map(|i| tool(&format!("extra_{i}"), 420)).collect();
    tools.extend([tool("write", 1_400), tool("read", 1_400)]);
    let model = Writer { thinks: 1_200, ..Writer::new(24_576, 6) };
    let (result, events) = run(&model, body("m-crowded-reply", None), &tools, opening(2_700)).await;
    assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done");
    let seen = model.seen();
    assert_eq!((seen.cut, seen.refused, seen.summed_up), (1, 0, 0));
    assert!(seen.sent.iter().all(|request| names(request) == ["write", "read"]));
    let told = |ev: &StreamEvent| matches!(ev, StreamEvent::Retry { reason, .. } if reason.contains("core tools"));
    assert_eq!(events.iter().filter(|ev| told(ev)).count(), 1);
}

/// An answer the window has no room for is written in two parts, and there is
/// one answer.
#[tokio::test]
async fn an_answer_the_full_window_cut_off_is_gone_on_with() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    let words: String = (0..1_100).map(|i| format!("word{i} ")).collect();
    for window in [None, Some(9_216)] {
        let mut cut = 0;
        // However full the window is when the answer begins.
        for steps in 0..8 {
            let model = Writer { last_words: words.trim_end().into(), ..Writer::new(9_216, steps) };
            let (result, events) = run(&model, body("m-answer", window), &tools, opening(2_700)).await;
            let result = result.unwrap_or_else(|e| panic!("{window:?}, {steps} steps: {e}"));
            assert_eq!(result["choices"][0]["message"]["content"], words.trim_end(), "{window:?}, {steps} steps");
            assert_eq!(result["choices"][0]["finish_reason"], "stop", "{window:?}, {steps} steps");
            assert_eq!(read_along(&events), words.trim_end(), "{window:?}, {steps} steps");
            cut += model.seen().cut;
        }
        assert!(cut > 0, "{window:?}: it always fitted");
    }
}

/// What a model thought before it answered is not sent again: there is room to
/// go on in, even where the conversation cannot be made any shorter.
#[tokio::test]
async fn an_answer_goes_on_in_the_room_its_thoughts_took() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    let words: String = (0..1_300).map(|i| format!("word{i} ")).collect();
    for window in [None, Some(9_216)] {
        let model = Writer { thinks: 1_800, last_words: words.trim_end().into(), ..Writer::new(9_216, 0) };
        let (result, events) = run(&model, body("m-room-of-thoughts", window), &tools, opening(2_700)).await;
        let result = result.unwrap_or_else(|e| panic!("{window:?}: {e}"));
        assert_eq!(result["choices"][0]["message"]["content"], words.trim_end(), "{window:?}");
        assert_eq!(result["choices"][0]["finish_reason"], "stop", "{window:?}");
        assert_eq!(read_along(&events), words.trim_end(), "{window:?}");
        let seen = model.seen();
        assert_eq!((seen.cut, seen.summed_up), (1, 0), "{window:?}");
    }
}

/// One that is longer than its whole window is given as far as it goes. It is
/// paid for once, like any other.
#[tokio::test]
async fn an_answer_longer_than_the_window_is_not_lost() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    let words: String = (0..4_000).map(|i| format!("word{i} ")).collect();
    for window in [None, Some(9_216)] {
        let model = Writer { last_words: words.clone(), ..Writer::new(9_216, 3) };
        let (result, events) = run(&model, body("m-endless", window), &tools, opening(2_700)).await;
        let result = result.unwrap_or_else(|e| panic!("{window:?}: {e}"));
        let answer = result["choices"][0]["message"]["content"].as_str().unwrap();
        assert!(answer.len() > 6_000 && words.starts_with(answer), "{window:?}: {answer}");
        assert_eq!(result["choices"][0]["finish_reason"], "length", "{window:?}");
        assert_eq!(read_along(&events), answer, "{window:?}");
        let seen = model.seen();
        let paid = events.iter().filter(|ev| matches!(ev, StreamEvent::TurnUsage { .. })).count();
        assert_eq!(paid, seen.sent.len() + seen.cut, "{window:?}");
    }
}

/// A model that thinks for as long as there is room to is not helped by more of
/// it.
#[tokio::test]
async fn a_model_that_fills_any_window_with_its_thoughts_is_told_to_be_brief() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    for window in [None, Some(12_000)] {
        let model = Writer { thinks: 50_000, ..Writer::new(12_000, 6) };
        let (result, _) = run(&model, body("m-muses", window), &tools, opening(2_700)).await;
        let result = result.unwrap_or_else(|e| panic!("{window:?}: {e}"));
        assert_eq!(result["choices"][0]["message"]["content"], "done", "{window:?}");
        assert_told(&model.seen().sent);
    }
}

/// What a cut-off reply shows of a window is a guess, and not held against the
/// runs after this one. What a refusal says of it is not.
#[tokio::test]
async fn only_a_window_that_a_refusal_names_is_remembered() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    // What was said before the task: nothing, or more than there is room for.
    for (name, before, refused) in [("m-guessed", 0, false), ("m-told", 24, true)] {
        let mut conversation = opening(2_700);
        let earlier = (0..before).flat_map(|i| {
            [json!({ "role": "user", "content": format!("{i}? ").repeat(300) }), json!({ "role": "assistant", "content": "Yes." })]
        });
        conversation.splice(1..1, earlier);
        let model = Writer { thinks: 1_200, ..Writer::new(12_000, 16) };
        run(&model, body(name, None), &tools, conversation).await.0.unwrap();
        let seen = model.seen();
        assert!(if refused { seen.refused > 0 } else { seen.cut > 0 && seen.refused == 0 }, "{name}");
        assert_eq!(learned_window::lookup(name).is_some(), refused, "{name}");
    }
}

/// Sized for the model's window, a subagent's summary and what is kept beside it
/// filled its own limit at once.
#[test]
fn a_subagent_with_a_limit_gets_a_summary_that_fits_it() {
    let mut body = body("m-child", Some(400_000));
    let of = |body: &Value| room::Room::of(body).options(body, 10_000);
    let alone = of(&body);
    body[BODY_CHILD_COMPACT_WINDOW] = json!(20_000);
    let child = of(&body);
    assert_eq!((alone.in_place_tokens, child.in_place_tokens), (Some(4_000), Some(512)));
    assert!(child.retain_tokens.unwrap() < 5_000, "{:?}", child.retain_tokens);
}

/// Beside its instructions and tools the window has room for a question, and
/// none for the reply.
#[tokio::test]
async fn a_window_too_small_for_a_reply_says_so() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    for window in [None, Some(6_600)] {
        let model = Writer { thinks: 1_200, heeds: false, ..Writer::new(6_600, 1) };
        let (result, _) = run(&model, body("m-no-reply", window), &tools, opening(2_700)).await;
        let error = result.unwrap_err();
        assert_eq!(error.kind(), ErrorKind::ContextOverflow);
        let words = error.message();
        assert!(words.contains("6600") && words.contains("larger context"), "{words}");
        let seen = model.seen();
        assert!(seen.cut <= 3, "{window:?}: cut {} times", seen.cut);
    }
}

/// Answers every call with a long text.
struct Lengthy;

#[async_trait]
impl ToolInvoker for Lengthy {
    async fn invoke(&self, tool_calls: &[Value]) -> Result<Vec<ToolOutcome>, HarnessError> {
        let outcome = |call: &Value| {
            let id = call["id"].as_str().unwrap_or_default().to_string();
            ToolOutcome::plain(id, "a line of what it found. ".repeat(400))
        };
        Ok(tool_calls.iter().map(outcome).collect())
    }
}

/// Each result kept some 300 tokens, however little room there was for them all.
#[tokio::test]
async fn results_that_come_back_together_share_the_room_there_is() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    for at_once in [4, 10, 16] {
        for window in [None, Some(8_192)] {
            let model = Writer { chars: 60, at_once, ..Writer::new(8_192, 4) };
            let (result, _) = run_on(&Lengthy, &model, body("m-at-once", window), &tools, opening(2_700)).await;
            let result = result.unwrap_or_else(|e| panic!("{at_once} at once, {window:?}: {e}"));
            assert_eq!(result["choices"][0]["message"]["content"], "done", "{at_once} at once, {window:?}");
            assert_told(&model.seen().sent);
        }
    }
}

/// The user has set less than the server would take. Steps that read a lot fill
/// that again at once, and after three of them in a row nothing was summed up any
/// more: the rest of the run went on growing, past what was set and up to whatever
/// the server refuses.
#[tokio::test]
async fn a_window_that_fills_up_at_every_step_is_kept_to_all_the_same() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    for (window, at_once) in [(32_768, 3), (32_768, 5), (65_536, 9), (24_576, 6), (24_576, 9)] {
        let model = Writer { chars: 60, at_once, ..Writer::new(1_000_000, 30) };
        let (result, _) = run_on(&Lengthy, &model, body("m-refills", Some(window)), &tools, opening(2_700)).await;
        assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done", "{window}, {at_once} at once");
        let seen = model.seen();
        assert_told(&seen.sent);
        let longest = seen.sent.iter().map(weigh).max().unwrap();
        assert!(longest <= window, "{window}, {at_once} at once: a request of {longest}, summed up {} times", seen.summed_up);
        // Of the little before a step that fills the window by itself, none is made.
        assert!(seen.summed_up <= 10, "{window}, {at_once} at once: summed up {} times in 30 steps", seen.summed_up);
    }
}

/// Results went as soon as the next ones came in. Nobody had told the model, which
/// had read on without a word and made up what was in them.
#[tokio::test]
async fn results_do_not_go_before_the_model_was_told_to_write_down_what_it_needs() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    let whole = |request: &Value, id: &str| {
        let messages = request["messages"].as_array().unwrap();
        messages.iter().any(|m| m["tool_call_id"] == id && m["content"].as_str().is_some_and(|text| text.len() > 9_000))
    };
    let notes = |request: &Value| text_of(request).matches("The context window is nearly full").count();
    for (window, at_once) in [(32_768, 2), (32_768, 4), (65_536, 9), (1_000_000, 4)] {
        let model = Writer { chars: 60, at_once, ..Writer::new(1_000_000, 12) };
        let (result, _) = run_on(&Lengthy, &model, body("m-told", Some(window)), &tools, opening(2_700)).await;
        assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done", "{window}, {at_once} at once");
        let sent = &model.seen().sent;
        for (step, pair) in sent.windows(2).enumerate() {
            let ids = (0..step).flat_map(|of| (0..at_once).map(move |n| if n == 0 { format!("c{of}") } else { format!("c{of}-{n}") }));
            let gone: Vec<_> = ids.filter(|id| whole(&pair[0], id) && !whole(&pair[1], id)).collect();
            assert!(gone.is_empty() || notes(&pair[0]) == 1, "{window}, {at_once} at once: {gone:?} went after step {step} without a word");
        }
        // One at most, since it is in no record, and none where there is room.
        let most = if window == 1_000_000 { 0 } else { 1 };
        assert_eq!(sent.iter().map(notes).max(), Some(most), "{window}, {at_once} at once");
    }
}

/// Answers with a long text, but for one step, which brings next to nothing.
struct Uneven {
    short_at: usize,
    lines: usize,
}

#[async_trait]
impl ToolInvoker for Uneven {
    async fn invoke(&self, tool_calls: &[Value]) -> Result<Vec<ToolOutcome>, HarnessError> {
        let outcome = |call: &Value| {
            let id = call["id"].as_str().unwrap_or_default().to_string();
            let lines = if id == format!("c{}", self.short_at) { 1 } else { self.lines };
            ToolOutcome::plain(id, "a line of what it found. ".repeat(lines))
        };
        Ok(tool_calls.iter().map(outcome).collect())
    }
}

/// To such a model the note is a new turn. The count that came back was without all it
/// had thought, which the next request had in it again.
#[tokio::test]
async fn what_a_model_forgets_for_the_note_is_counted_all_the_same() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    let mut cut = Vec::new();
    for thinks in [3_000, 4_000] {
        for lines in [300, 400] {
            for short_at in 1..5 {
                let model = Writer { chars: 60, thinks, aloud: true, forgets: true, ..Writer::new(32_768, 8) };
                let (result, _) = run_on(&Uneven { short_at, lines }, &model, body("m-forgets", Some(32_768)), &tools, opening(2_700)).await;
                assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done");
                let seen = model.seen();
                if seen.refused + seen.cut > 0 {
                    cut.push((thinks, lines, short_at));
                }
            }
        }
    }
    assert!(cut.is_empty(), "{} ran out of room: {cut:?}", cut.len());
}

/// A server ended it at a length of its own, and had no room for the rest.
#[test]
fn a_reply_whose_rest_did_not_fit_has_filled_the_window() {
    let cut = json!({
        "choices": [{ "message": { "content": "One, " }, "finish_reason": "length" }],
        "usage": { "prompt_tokens": 5_003, "completion_tokens": 1_024 },
    });
    let refused = |window: Value| {
        let mut reply = cut.clone();
        reply["window_full"] = window;
        reply
    };
    let mut room = room::Room::of(&body("m-rest", None));
    assert!(!room.is_filled_by(&cut));
    assert!(room.is_filled_by(&refused(Value::Null)));
    assert_eq!(room.window(), None);
    assert!(room.is_filled_by(&refused(json!(8_192))));
    assert_eq!(room.window(), Some(8_192));
}

/// The control: a window with room to spare is used as before.
#[tokio::test]
async fn a_run_with_room_is_neither_refused_nor_summed_up() {
    let tools = [tool("write", 1_400), tool("read", 1_400)];
    let model = Writer::new(65_536, 24);
    let (result, _) = run(&model, body("m-room", Some(65_536)), &tools, opening(2_700)).await;
    assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done");
    let seen = model.seen();
    assert_eq!((seen.refused, seen.summed_up), (0, 0));
    assert_eq!(seen.sent[24]["messages"].as_array().unwrap().len(), 2 + 24 * 2, "nothing was left out");
    assert!(estimate_message_tokens(&seen.sent[24]["messages"][2]) > 400);
}
