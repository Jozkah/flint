//! Replies that end before they are done, because of their length: at a limit
//! somebody has set, or one the run does not know the reason of. What the full
//! window cuts off is in `small_window_tests`.

use super::tests::MockTool;
use super::*;
use async_trait::async_trait;
use serde_json::{json, Value};
use std::sync::Mutex as StdMutex;

/// More requests than any run here needs.
const TOO_MANY: usize = 60;

/// Gives each request the reply that `answers` it, by its number.
struct Scripted<F> {
    answers: F,
    sent: StdMutex<Vec<Value>>,
}

#[async_trait]
impl<F: Fn(usize) -> Value + Send + Sync> ModelInvoker for Scripted<F> {
    async fn invoke(
        &self,
        request: &Value,
        _: &mpsc::UnboundedSender<StreamEvent>,
    ) -> Result<Value, HarnessError> {
        let mut sent = self.sent.lock().unwrap();
        assert!(sent.len() < TOO_MANY, "the run goes on forever");
        sent.push(request.clone());
        Ok((self.answers)(sent.len() - 1))
    }
}

/// The run's end, the requests it took and the calls that were carried out.
async fn run(answers: impl Fn(usize) -> Value + Send + Sync) -> (Result<Value, HarnessError>, Vec<Value>, Vec<String>) {
    let model = Scripted { answers, sent: StdMutex::default() };
    let tool = MockTool::default();
    let (tx, _rx) = mpsc::unbounded_channel();
    let result = run_turn_cycle(
        &tx,
        &json!({ "model": "m", "max_tokens": 1_000 }),
        "m",
        &[],
        vec![json!({ "role": "user", "content": "write it all down" })],
        0,
        &mut SessionBudget::new(None),
        &model,
        &tool,
        crate::core::agent::plan::RunMode::Normal,
        None,
        None,
        None,
        None,
    )
    .await;
    let calls = tool.calls.lock().unwrap().iter().flatten().map(|c| c["id"].as_str().unwrap().to_string()).collect();
    (result, model.sent.into_inner().unwrap(), calls)
}

fn call(id: &str, arguments: &str) -> Value {
    json!({ "id": id, "type": "function", "function": { "name": "write", "arguments": arguments } })
}

fn reply(finish: &str, content: &str, calls: &[Value]) -> Value {
    let mut message = json!({ "content": content, "reasoning_content": "Hm." });
    if !calls.is_empty() {
        message["tool_calls"] = json!(calls);
    }
    json!({ "choices": [{ "message": message, "finish_reason": finish }] })
}

fn last(request: &Value) -> &Value {
    request["messages"].as_array().unwrap().last().unwrap()
}

/// The half call was taken out of the conversation before the next request, and
/// what the model was to be told of it with it: the same request went out again,
/// and the same reply came back, for as long as the run was left alone.
#[tokio::test]
async fn a_model_is_told_that_its_tool_call_was_too_long() {
    let half = r#"{"path":"a.txt","content":"line 1\nline 2"#;
    let (result, sent, calls) = run(|n| match n {
        0 => reply("length", "On it.", &[call("long", half)]),
        1 => reply("tool_calls", "", &[call("short", r#"{"path":"a.txt"}"#)]),
        _ => reply("stop", "done", &[]),
    })
    .await;
    assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done");
    assert_eq!(calls, ["short"], "half a call is not carried out");
    assert_eq!(sent.len(), 3);
    let told = last(&sent[1]);
    assert_eq!((&told["role"], &told["tool_call_id"]), (&json!("tool"), &json!("long")));
    let words = told["content"].as_str().unwrap();
    assert!(words.contains("several smaller calls"), "{words}");
    // What it answers is there, and no server objects to it.
    let messages = sent[1]["messages"].as_array().unwrap();
    let made = &messages[messages.len() - 2];
    assert_eq!(made["content"], "On it.");
    assert_eq!(made["tool_calls"][0]["function"]["arguments"], "{}");
}

/// A server may close the brackets of what it cut off, so the last call is not
/// trusted however whole it looks. The ones before it are whole.
#[tokio::test]
async fn the_calls_before_the_one_cut_off_are_carried_out() {
    let whole = |id: &str| call(id, r#"{"path":"a.txt","content":"line 1"}"#);
    let (result, sent, calls) = run(|n| match n {
        0 => reply("length", "", &[whole("one"), whole("two"), whole("three")]),
        _ => reply("stop", "done", &[]),
    })
    .await;
    result.unwrap();
    assert_eq!(calls, ["one", "two"]);
    let told = last(&sent[1]);
    assert_eq!(told["tool_call_id"], "three");
    assert!(told["content"].as_str().unwrap().contains("several smaller calls"));
}

/// A model that never writes a shorter one has to end somewhere.
#[tokio::test]
async fn a_model_whose_calls_are_all_too_long_does_not_go_on_forever() {
    let (result, sent, calls) = run(|_| reply("length", "", &[call("long", r#"{"content":"line 1"#)])).await;
    let error = result.unwrap_err();
    assert_eq!(error.kind(), ErrorKind::InvalidResponse);
    assert!(error.message().contains("length limit"), "{}", error.message());
    assert!(sent.len() < 20, "{} requests", sent.len());
    assert!(calls.is_empty());
}

/// It said nothing because it had thought for too long, and has to know that:
/// asked for its answer alone, it thinks for as long again.
#[tokio::test]
async fn a_model_is_told_that_it_thought_for_too_long() {
    let (result, sent, _) = run(|n| match n {
        0 => reply("length", "", &[]),
        1 => reply("stop", "", &[]),
        _ => reply("stop", "done", &[]),
    })
    .await;
    assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done");
    let words = last(&sent[1])["content"].as_str().unwrap();
    assert!(words.contains("Think only briefly"), "{words}");
    // An empty reply that was not cut off is another matter.
    let words = last(&sent[2])["content"].as_str().unwrap();
    assert!(words.contains("no answer text") && words.matches("Think only briefly").count() == 1, "{words}");
}

/// Three empty replies in a run of hours are not three in a row.
#[tokio::test]
async fn a_long_run_gets_over_more_than_two_empty_replies() {
    let (result, sent, calls) = run(|n| match n {
        12.. => reply("stop", "done", &[]),
        n if n % 2 == 0 => reply("length", "", &[]),
        n => reply("tool_calls", "", &[call(&format!("c{n}"), &format!(r#"{{"path":"{n}.txt"}}"#))]),
    })
    .await;
    assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "done");
    assert_eq!((sent.len(), calls.len()), (13, 6));

    // Three in a row are the model's last word.
    let (result, sent, _) = run(|_| reply("stop", "", &[])).await;
    assert_eq!(result.unwrap()["choices"][0]["message"]["content"], "");
    assert_eq!(sent.len(), 3);
}

/// A reply that ends at the length somebody asked for is what was asked for.
#[tokio::test]
async fn an_answer_as_long_as_was_asked_for_is_left_alone() {
    let (result, sent, _) = run(|_| reply("length", "The first half", &[])).await;
    let result = result.unwrap();
    assert_eq!(result["choices"][0]["message"]["content"], "The first half");
    assert_eq!(result["choices"][0]["finish_reason"], "length");
    assert_eq!(sent.len(), 1);
}
