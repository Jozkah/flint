//! Failures that are about the reply and not about the request: one the server
//! could not read, one that would cost more than there is, one from a model
//! that is gone.

use tauri_plugin_agent_tools::harness_error::{classify_upstream, may_try_another, ErrorKind};

use super::*;

const PEG: &str = "The model produced output that does not match the expected peg-native format";
const RAW: &str = r#"error parsing tool call: raw='{"q": "x"', err=unexpected end of JSON input"#;

/// Groq's refusal of what its own model wrote.
fn failed(message: &str) -> Value {
    json!({ "error": {
        "message": message,
        "type": "invalid_request_error",
        "code": "tool_use_failed",
        "failed_generation": "I was thinking with some effort: {\"temperature\": 1, \"reasoning\"",
    } })
}

/// A reply that ends in an error of the server's.
fn breaks_off(before: Value, error: Value) -> String {
    stream(&lines(&[before, error]), 0)
}

fn last_word(body: &Value) -> String {
    let messages = body["messages"].as_array().expect("messages");
    messages.last().expect("a message")["content"].as_str().unwrap_or_default().to_string()
}

fn thinks(text: &str) -> Value {
    json!({ "choices": [{ "index": 0, "delta": { "reasoning_content": text } }] })
}

/// One bracket missing in a tool call, and the run ended there.
#[tokio::test]
async fn a_reply_its_server_could_not_read_is_asked_for_again() {
    let plain = |status: u16, said: &Value| refuses(&format!("{status} No"), said);
    let schema = "tool call validation failed: parameters for tool read did not match schema: errors: [missing properties: 'path']";
    let slips = [
        ("llama.cpp", plain(500, &openai(PEG)), PEG),
        ("Ollama", plain(500, &openai(RAW)), RAW),
        ("Groq", plain(400, &failed(schema)), schema),
        ("made up", plain(400, &failed("tool call validation failed: attempted to call tool 'browser.search' which was not in request.tools")), "browser.search"),
        ("llama.cpp, in the stream", breaks_off(thinks("Hm."), json!({ "error": { "code": 500, "message": PEG, "type": "server_error" } })), PEG),
        ("Ollama, in the stream", breaks_off(thinks("Hm."), json!({ "error": { "message": RAW, "type": "api_error", "code": null } })), RAW),
        ("Groq, in the stream", breaks_off(thinks("Hm."), failed(schema)), schema),
    ];
    for (who, slip, fault) in slips {
        let server = Fussy::giving(vec![slip], |_| None).await;
        server.answers(None, &step()).await;
        let sent = server.sent();
        assert_eq!(sent.len(), 2, "{who}");
        // Told what was wrong: a model that is not left to chance would write
        // the same thing again.
        let told = last_word(&sent[1]);
        assert!(told.starts_with("read it\n\n") && told.contains("could not be read"), "{who}: {told}");
        assert!(told.contains(fault), "{who}: {told}");
        // Nothing was wrong with the request.
        let apart = |body: &Value| {
            let mut body = body.clone();
            body["messages"] = json!([]);
            body
        };
        assert_eq!(apart(&sent[0]), apart(&sent[1]), "{who}");
        // The next one knows nothing of it.
        server.answers(None, &step()).await;
        assert_eq!(server.sent()[2], sent[0], "{who}");
    }
}

#[tokio::test]
async fn the_model_is_told_so_after_the_results_it_goes_on_from() {
    let server = Fussy::giving(vec![refuses("500 No", &openai(RAW))], |_| None).await;
    let mut body = step();
    body["tool_choice"] = json!("none");
    body["messages"].as_array_mut().expect("messages").extend([
        json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "c", "type": "function", "function": { "name": "read", "arguments": "{}" } }] }),
        json!({ "role": "tool", "tool_call_id": "c", "content": "found" }),
    ]);
    server.answers(None, &body).await;
    let sent = server.sent();
    let messages = sent[1]["messages"].as_array().expect("messages");
    assert_eq!(messages.len(), 5);
    assert_eq!(messages[4]["role"], "user");
    assert!(last_word(&sent[1]).ends_with("Answer in words, without calling a tool."));
}

#[tokio::test]
async fn a_model_that_never_gets_a_reply_through_ends_the_run_in_plain_words() {
    let long = format!("error parsing tool call: raw='{{\"text\": \"{}', err=invalid character", "word\n".repeat(2000));
    let server = Fussy::new(move |_| Some((500, openai(&long)))).await;
    let error = server.asked(None, &step()).await.expect_err("no reply");
    let sent = server.sent();
    assert_eq!(sent.len(), 6);
    assert!(last_word(&sent[1]).chars().count() < 700);
    for words in ["could not read", "try again or pick another model", "error parsing tool call", "err=invalid character"] {
        assert!(error.contains(words), "{words}: {error}");
    }
    assert!(error.chars().count() < 1_000, "{error}");
}

/// What a request said the reply may run to, in whichever format.
fn limit(body: &Value) -> Option<u64> {
    super::super::super::reply_limit_in(body)
}

/// OpenRouter sets aside what a reply could cost at most.
#[tokio::test]
async fn a_small_credit_is_enough_for_a_run() {
    for format in [None, Some("anthropic"), Some("openai-responses"), Some("google")] {
        let server = Fussy::new(|body| {
            let asked = limit(body).unwrap_or(65_536);
            let refusal = format!("This request requires more credits, or fewer max_tokens. You requested up to {asked} tokens, but can only afford 3,021. To increase, visit https://openrouter.ai/settings/credits and add more credits");
            (asked > 3_021).then(|| (402, json!({ "error": { "code": 402, "message": refusal } })))
        })
        .await;
        server.answers(format, &step()).await;
        let sent = server.sent();
        // Claude's format adds a budget for thinking to the answer.
        assert_eq!(sent.len(), if format == Some("anthropic") { 3 } else { 2 }, "{format:?}");
        // With something to spare: other requests are paid from it as well.
        assert_eq!(limit(&sent[sent.len() - 1]), Some(2_869), "{format:?}");
    }
}

#[tokio::test]
async fn a_shorter_reply_is_asked_for_where_no_figure_is_named() {
    let heavy = |body: &Value| {
        let message = "This request would exceed your available credits.";
        let refusal = json!({ "error": { "code": 402, "message": message, "metadata": {
            "reason": "weight_exceeds_budget", "remedy_hint": "Lower max_tokens or the prompt size, or add credits.",
        } } });
        (limit(body).unwrap_or(65_536) > 3_000).then_some((402, refusal))
    };
    let server = Fussy::new(heavy).await;
    server.answers(None, &step()).await;
    let asked: Vec<Option<u64>> = server.sent().iter().map(limit).collect();
    assert_eq!(asked, [None, Some(8_192), Some(4_096), Some(2_048)]);
}

#[tokio::test]
async fn no_credit_at_all_is_said_at_once() {
    for message in [
        "Insufficient credits. Add more using https://openrouter.ai/credits",
        // Next to nothing.
        "This request requires more credits, or fewer max_tokens. You requested up to 65536 tokens, but can only afford 12.",
    ] {
        let server = Fussy::new(move |_| Some((402, openai(message)))).await;
        let error = server.asked(None, &step()).await.expect_err("no credit");
        assert!(error.contains(message), "{error}");
        assert_eq!(server.sent().len(), 1);
    }
}

/// Another key may have more, and then the reply need not be short.
#[tokio::test]
async fn another_key_is_tried_before_the_reply_is_made_short() {
    let refusal = "You requested up to 65536 tokens, but can only afford 3021.";
    let server = Fussy::giving(vec![refuses("402 No", &openai(refusal))], |_| None).await;
    let keys = ["one".to_string(), "two".to_string()];
    let (tx, _rx) = mpsc::unbounded_channel();
    let (http, url, body) = (build_http_client(), url(server.addr), step());
    let asking = stream_chat_completions(&http, &url, &keys, None, &body, &tx, Sending::default());
    let completion = asking.await.expect("answered");
    assert_eq!(text_of(&completion), "fine");
    assert_eq!(server.sent().iter().map(limit).collect::<Vec<_>>(), [None, None]);
}

/// Credit that other requests hold for the moment.
#[tokio::test]
async fn credit_that_comes_free_is_waited_for() {
    let words = "This request would exceed your available credits given your current in-flight requests. Retry after in-flight requests settle, or add credits.";
    let held = refuses("402 No\r\nRetry-After: 1", &openai(words));
    let server = Fussy::giving(vec![held], |_| None).await;
    server.answers(None, &step()).await;
    let sent = server.sent();
    assert_eq!(sent[0], sent[1]);
}

/// The words of the services that shut a model down. The app reads the same
/// list.
#[tokio::test]
async fn a_model_that_is_gone_is_named_with_what_to_do() {
    let list = include_str!("../../../../../web-app/src/lib/model/missingModel.fixtures.json");
    let list: Value = serde_json::from_str(list).expect("fixtures");
    let words = |of: &str| -> Vec<String> {
        serde_json::from_value(list[of].clone()).expect("a list of wordings")
    };
    for said in words("missing") {
        let refusal = said.clone();
        let server = Fussy::new(move |_| Some((404, openai(&refusal)))).await;
        let error = server.asked(None, &step()).await.expect_err("gone");
        assert!(error.starts_with("This service does not offer the model house-model"), "{error}");
        let theirs = json!(said).to_string();
        assert!(error.contains(theirs.trim_matches('"')), "{error}");
        assert_eq!(server.sent().len(), 1, "{said}");
        // Another provider may well have one.
        let classified = classify_upstream(&error);
        assert_eq!(classified.kind(), ErrorKind::NotFound, "{error}");
        assert!(may_try_another(&classified), "{error}");
    }
    for said in words("other") {
        let refusal = said.clone();
        let server = Fussy::new(move |_| Some((400, openai(&refusal)))).await;
        if let Err(error) = server.asked(None, &step()).await {
            assert!(!error.contains("does not offer the model"), "{error}");
        }
    }
}
