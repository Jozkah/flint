//! What becomes of the signatures Gemini puts on the calls it makes.

use super::*;

const GEMINI: &str = "gemini-4-carbon";
const GOOGLE: &str = "https://generativelanguage.googleapis.com/v1beta/chat/completions";
const GATEWAY: &str = "https://gateway.example/v1/chat/completions";
const STAND_IN: &str = "skip_thought_signature_validator";

fn call(signature: &str) -> Value {
    json!({
        "id": format!("call_{signature}"), "type": "function",
        "function": { "name": "read", "arguments": "{}" },
        "extra_content": { "google": { "thought_signature": signature } },
    })
}

/// A reply that calls, as Google's own endpoint sends it: in one piece.
fn signed(signature: &str) -> String {
    whole(&[json!({ "choices": [{
        "index": 0, "finish_reason": "tool_calls",
        "delta": { "role": "assistant", "tool_calls": [call(signature)] },
    }] })])
}

/// The same the way most gateways do.
fn signed_in_pieces(signature: &str) -> String {
    let mut begins = call(signature);
    begins["index"] = json!(0);
    begins["function"]["arguments"] = json!("");
    let goes_on = json!({ "index": 0, "function": { "arguments": "{}" } });
    let pieces = [begins, goes_on].map(|piece| json!({ "choices": [{ "delta": { "tool_calls": [piece] } }] }));
    whole(&[pieces[0].clone(), pieces[1].clone(), stops("tool_calls")])
}

fn signed_natively(signature: &str) -> String {
    let parts = json!([
        { "functionCall": { "name": "read", "args": {} }, "thoughtSignature": signature },
        { "functionCall": { "name": "read", "args": {} } },
    ]);
    stream(&lines(&[json!({ "candidates": [{
        "content": { "role": "model", "parts": parts }, "finishReason": "STOP",
    }] })]), 0)
}

/// The signature of each step, which is that of its first call.
fn signatures(body: &Value) -> Vec<Value> {
    if let Some(contents) = body["contents"].as_array() {
        let steps = contents.iter().filter_map(|content| {
            content["parts"].as_array()?.iter().find(|part| part.get("functionCall").is_some())
        });
        return steps.map(|part| part["thoughtSignature"].clone()).collect();
    }
    let messages = body["messages"].as_array().expect("messages");
    let steps = messages.iter().filter(|m| m.get("tool_calls").is_some());
    steps.map(|m| m["tool_calls"][0]["extra_content"]["google"]["thought_signature"].clone()).collect()
}

/// A step more: what the model called, and what came of it.
pub(super) fn with_results(body: &mut Value, completion: &Value) {
    let messages = body["messages"].as_array_mut().expect("messages");
    let message = completion["choices"][0]["message"].clone();
    let calls = message["tool_calls"].as_array().expect("calls").clone();
    messages.push(message);
    messages.extend(calls.iter().map(|call| {
        json!({ "role": "tool", "tool_call_id": call["id"], "content": "text" })
    }));
}

#[tokio::test]
async fn the_signature_of_a_call_goes_back_with_it() {
    for (format, reply) in [
        (None, signed as fn(&str) -> String),
        (None, signed_in_pieces),
        (Some("google"), signed_natively),
    ] {
        let server = Fussy::giving(vec![reply("one"), reply("two")], |_| None).await;
        let mut body = step();
        for _ in 0..2 {
            let completion = server.asked(format, &body).await.expect("a call");
            with_results(&mut body, &completion);
        }
        server.answers(format, &body).await;
        assert_eq!(signatures(&server.sent()[2]), ["one", "two"], "{format:?}");
    }
}

/// A turn before this one, and two steps of this one. The last call is another
/// model's.
fn run_under_way(model: &str) -> Value {
    let mut body = step();
    body["model"] = json!(model);
    let unsigned = without(&call("other"), "extra_content");
    let result = |of: &str| json!({ "role": "tool", "tool_call_id": format!("call_{of}"), "content": "text" });
    let calls = |call: Value| json!({ "role": "assistant", "content": null, "tool_calls": [call] });
    body["messages"] = json!([
        { "role": "user", "content": "read it" },
        calls(unsigned.clone()), result("other"),
        { "role": "assistant", "content": "It is short." },
        { "role": "user", "content": "and now?" },
        calls(call("one")), result("one"),
        calls(unsigned), result("other"),
    ]);
    body
}

#[test]
fn a_call_without_a_signature_goes_with_a_stand_in_where_one_is_needed() {
    let sent = |url: &str, model: &str| signatures(&refusals::fit(url, run_under_way(model)));
    assert_eq!(sent(GOOGLE, GEMINI), [Value::Null, json!("one"), json!(STAND_IN)]);
    // These do not need one, or have not said so.
    let as_it_is = [Value::Null, json!("one"), Value::Null];
    assert_eq!(sent(GOOGLE, "gemini-2.5-pro"), as_it_is);
    assert_eq!(sent(GATEWAY, "google/gemini-4-carbon"), as_it_is);
}

/// Strict servers refuse a request with a field they do not know.
#[test]
fn another_makers_model_gets_no_signatures() {
    let body = refusals::fit("https://api.groq.com/openai/v1/chat/completions", run_under_way("gpt-oss-120b"));
    assert!(!body.to_string().contains("extra_content"));
}

#[tokio::test]
async fn a_server_that_misses_a_signature_gets_a_stand_in() {
    for format in [None, Some("google")] {
        let server = Fussy::new(|body| {
            let last = signatures(body).pop().unwrap_or_default();
            last.is_null().then(|| (400, openai("Function call is missing a thought_signature in functionCall parts. This is required for tools to work correctly, and missing thought_signature may lead to degraded model performance.")))
        })
        .await;
        server.answers(format, &run_under_way(MODEL)).await;
        server.answers(format, &run_under_way(MODEL)).await;
        let sent = server.sent();
        assert_eq!(sent.len(), 3, "{format:?}");
        assert_eq!(signatures(&sent[2]), [Value::Null, json!("one"), json!(STAND_IN)], "{format:?}");
    }
}

#[tokio::test]
async fn a_signature_the_server_does_not_know_for_its_own_is_given_up() {
    for format in [None, Some("google")] {
        let server = Fussy::new(|body| {
            let foreign = signatures(body).contains(&json!("one"));
            foreign.then(|| (400, openai("Corrupted thought signature.")))
        })
        .await;
        let mut body = run_under_way(GEMINI);
        server.answers(format, &body).await;
        // One of its own still goes back to it.
        let own = json!([{ "role": "assistant", "content": null, "tool_calls": [call("own")] },
            { "role": "tool", "tool_call_id": "call_own", "content": "text" }]);
        body["messages"].as_array_mut().expect("messages").extend(own.as_array().expect("a step").clone());
        server.answers(format, &body).await;
        let sent = server.sent();
        assert_eq!(sent.len(), 3, "{format:?}");
        let stand_in = json!(STAND_IN);
        assert_eq!(signatures(&sent[2]), [Value::Null, stand_in.clone(), stand_in, json!("own")], "{format:?}");
    }
}
