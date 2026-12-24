//! What becomes of a request its server will not have. The refusals are the
//! services' own words, the server that says them is an imitation: real sockets
//! and real bytes, over each of the formats the agent speaks.

use super::*;
use std::sync::{Arc, Mutex};

/// A server that turns down each request `objects` has something to say about,
/// and answers any other.
struct Fussy {
    addr: SocketAddr,
    heard: Arc<Mutex<Vec<(String, Value)>>>,
}

type Refusal = Option<(u16, Value)>;

impl Fussy {
    async fn new(objects: impl Fn(&Value) -> Refusal + Send + 'static) -> Self {
        let (listener, addr) = listen("127.0.0.1:0").await;
        let heard: Arc<Mutex<Vec<(String, Value)>>> = Default::default();
        let hears = heard.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let (path, body) = read_request(&mut socket).await;
                let reply = match objects(&body) {
                    Some((status, words)) => refuses(&format!("{status} No"), &words),
                    None => fine(&path),
                };
                hears.lock().expect("heard").push((path, body));
                socket.write_all(reply.as_bytes()).await.expect("reply");
                let _ = socket.shutdown().await;
            }
        });
        Self { addr, heard }
    }

    /// What it was sent, refused or not.
    fn sent(&self) -> Vec<Value> {
        self.heard.lock().expect("heard").iter().map(|(_, body)| body.clone()).collect()
    }

    async fn asked(&self, format: Option<&str>, body: &Value) -> Result<Value, String> {
        let (tx, _rx) = mpsc::unbounded_channel();
        let url = url(self.addr);
        let sending = Sending::default();
        let Some(format) = format else {
            let http = build_http_client();
            let asking = stream_chat_completions(&http, &url, &[], None, body, &tx, sending);
            return tokio::time::timeout(PATIENCE, asking).await.expect("the request never ended");
        };
        let converter = converter_for(Some(format)).expect("converter");
        let http = reqwest::Client::builder().no_proxy().build().expect("client");
        let asking = stream_converted_chat_completions(
            &http, &url, &[], converter.as_ref(), body, &tx, sending,
        );
        tokio::time::timeout(PATIENCE, asking).await.expect("the request never ended")
    }

    /// Asks, and expects to be answered.
    async fn answers(&self, format: Option<&str>, body: &Value) {
        let completion = self.asked(format, body).await.expect("answered");
        assert_eq!(text_of(&completion), "fine");
    }
}

/// The same short answer in the format of the endpoint asked for it.
fn fine(path: &str) -> String {
    let sse = |events: &[Value]| stream(&lines(events), 0);
    if path.ends_with("/messages") {
        native(&[native_start(), native_text("fine"), native_end()], 0)
    } else if path.ends_with("/responses") {
        sse(&[
            json!({ "type": "response.output_text.delta", "output_index": 0, "content_index": 0, "delta": "fine" }),
            json!({ "type": "response.completed", "response": { "id": "r", "status": "completed", "output": [] } }),
        ])
    } else if path.contains("GenerateContent") {
        sse(&[json!({ "candidates": [{
            "content": { "role": "model", "parts": [{ "text": "fine" }] }, "finishReason": "STOP",
        }] })])
    } else {
        whole(&[says("fine"), stops("stop")])
    }
}

const MODEL: &str = "house-model";

/// A step of a run, with every setting the agent has.
fn step() -> Value {
    json!({
        "model": MODEL,
        "messages": [
            { "role": "system", "content": "Be brief." },
            { "role": "user", "content": "read it" },
        ],
        "tools": [{ "type": "function", "function": {
            "name": "read", "description": "Reads a file.",
            "parameters": { "type": "object", "properties": { "path": { "type": "string" } }, "required": ["path"] },
        } }],
        "tool_choice": "auto",
        "temperature": 0.7,
        "top_p": 0.9,
        "top_k": 40,
        "presence_penalty": 0.1,
        "reasoning_effort": "medium",
    })
}

fn openai(message: &str) -> Value {
    json!({ "error": { "message": message, "type": "invalid_request_error", "param": null, "code": null } })
}

fn claudes(message: &str) -> Value {
    json!({ "type": "error", "error": { "type": "invalid_request_error", "message": message } })
}

fn forbidden(key: &str) -> Value {
    json!({ "detail": [{ "type": "extra_forbidden", "loc": ["body", key], "msg": "Extra inputs are not permitted", "input": "medium" }] })
}

fn without(body: &Value, key: &str) -> Value {
    let mut body = body.clone();
    body.as_object_mut().expect("a body").remove(key);
    body
}

/// Whole answers only come at the end: nothing to read until then, and a silent
/// connection that proxies close.
#[tokio::test]
async fn every_format_is_asked_for_a_stream() {
    for format in [None, Some("anthropic"), Some("openai-responses"), Some("google")] {
        let server = Fussy::new(|_| None).await;
        server.answers(format, &step()).await;
        let (path, body) = server.heard.lock().expect("heard")[0].clone();
        assert!(body["stream"] == true || path.ends_with(":streamGenerateContent"), "{path}");
    }
}

// -- Settings.

/// The terminal asks every model for an effort.
#[tokio::test]
async fn a_model_that_cannot_think_is_asked_without_an_effort() {
    for (who, status, refusal) in [
        ("OpenAI", 400, openai("Unrecognized request argument supplied: reasoning_effort")),
        ("OpenAI", 400, openai("Unsupported parameter: 'reasoning_effort' is not supported with this model.")),
        ("Groq", 400, openai("`reasoning_effort` is not supported with this model")),
        ("xAI", 400, json!({ "code": "Client specified an invalid argument", "error": "Model house-model does not support parameter reasoningEffort." })),
        ("Mistral", 422, forbidden("reasoning_effort")),
        ("a gateway", 400, claudes("reasoning_effort: Extra inputs are not permitted")),
        ("another", 400, json!({ "message": "reasoning_effort 'medium' is not supported for this model; supported values: ['low', 'high', 'max']" })),
    ] {
        let server = Fussy::new(move |body| {
            body.get("reasoning_effort").map(|_| (status, refusal.clone()))
        })
        .await;
        server.answers(None, &step()).await;
        // Known from here on.
        server.answers(None, &step()).await;
        let sent = server.sent();
        assert_eq!(sent.len(), 3, "{who}");
        assert_eq!(sent[0]["reasoning_effort"], "medium", "{who}");
        let rest = without(&sent[0], "reasoning_effort");
        assert_eq!([&sent[1], &sent[2]], [&rest, &rest], "{who}");
    }
}

#[tokio::test]
async fn a_model_that_cannot_think_is_not_asked_to_in_any_format() {
    for (format, asks, refusal) in [
        ("anthropic", "/thinking", claudes("'house-model' does not support thinking.")),
        ("anthropic", "/thinking", claudes("adaptive thinking is not supported on this model")),
        ("openai-responses", "/reasoning", openai("Unsupported parameter: 'reasoning.effort' is not supported with this model.")),
        ("google", "/generationConfig/thinkingConfig", json!({ "error": { "code": 400, "status": "INVALID_ARGUMENT", "message": "Unable to submit request because thinking is not supported by this model." } })),
    ] {
        let server = Fussy::new(move |body| body.pointer(asks).map(|_| (400, refusal.clone()))).await;
        server.answers(Some(format), &step()).await;
        server.answers(Some(format), &step()).await;
        let sent = server.sent();
        assert_eq!(sent.len(), 3, "{format}");
        assert!(sent[0].pointer(asks).is_some(), "{format}");
    }
}

/// Blamed on a guess, the effort is cleared when the request fails without it.
#[tokio::test]
async fn an_effort_that_was_not_to_blame_is_asked_for_again() {
    let server = Fussy::new(|body| {
        let loud = body["messages"][1]["content"] == "LOUD";
        loud.then(|| (400, openai("Unsupported value: messages of this kind.")))
    })
    .await;
    let mut loud = step();
    loud["messages"][1]["content"] = json!("LOUD");
    let error = server.asked(None, &loud).await.expect_err("refused either way");
    assert!(error.contains("messages of this kind"), "{error}");
    let refused = server.sent().len();
    assert!(refused <= 3, "asked {refused} times");
    server.answers(None, &step()).await;
    assert_eq!(server.sent()[refused]["reasoning_effort"], "medium");
}

#[tokio::test]
async fn a_setting_the_server_does_not_take_is_left_out() {
    for (who, key, refusal) in [
        ("OpenAI", "temperature", openai("Unsupported value: 'temperature' does not support 0.7 with this model. Only the default (1) value is supported.")),
        ("OpenAI", "top_k", openai("Unrecognized request argument supplied: top_k")),
        ("OpenAI", "top_k", openai("Unknown parameter: 'top_k'.")),
        ("Gemini", "top_k", json!([{ "error": { "code": 400, "message": "Invalid JSON payload received. Unknown name \"top_k\": Cannot find field.", "status": "INVALID_ARGUMENT" } }])),
        ("a FastAPI server", "top_k", forbidden("top_k")),
        ("LiteLLM", "temperature", openai("litellm.UnsupportedParamsError: gpt-5 models (including gpt-5-codex) don't support temperature=0.7. Only temperature=1 is supported.")),
        ("xAI", "presence_penalty", json!({ "code": "Client specified an invalid argument", "error": "Argument not supported on this model: presencePenalty" })),
        ("Kimi", "temperature", openai("invalid temperature: only 1 is allowed for this model")),
        ("Databricks", "stream_options", claudes("stream_options: Extra inputs are not permitted")),
        ("some gateway", "tool_choice", openai("Unknown parameter: 'tool_choice'.")),
    ] {
        let server = Fussy::new(move |body| body.get(key).map(|_| (400, refusal.clone()))).await;
        server.answers(None, &step()).await;
        server.answers(None, &step()).await;
        let sent = server.sent();
        assert_eq!(sent.len(), 3, "{who}: {key}");
        let rest = without(&sent[0], key);
        assert_eq!([&sent[1], &sent[2]], [&rest, &rest], "{who}: {key}");
    }
}

#[tokio::test]
async fn several_settings_go_one_after_the_other() {
    let server = Fussy::new(|body| {
        let key = ["top_k", "temperature", "reasoning_effort"].into_iter().find(|k| body.get(*k).is_some())?;
        Some((400, openai(&format!("Unsupported parameter: '{key}' is not supported with this model."))))
    })
    .await;
    server.answers(None, &step()).await;
    let sent = server.sent();
    assert_eq!(sent.len(), 4);
    assert_eq!(sent[3]["top_p"], 0.9);
}

#[tokio::test]
async fn claude_is_asked_without_a_setting_it_gave_up() {
    let refusal = claudes("`temperature` is deprecated for this model.");
    let server = Fussy::new(move |body| body.get("temperature").map(|_| (400, refusal.clone()))).await;
    let body = without(&step(), "reasoning_effort");
    server.answers(Some("anthropic"), &body).await;
    let sent = server.sent();
    assert_eq!(sent[1], without(&sent[0], "temperature"));
}

#[tokio::test]
async fn a_reply_may_be_as_long_as_the_server_allows() {
    let capped = |most: u64| {
        let mut body = step();
        body["max_tokens"] = json!(most);
        body
    };
    let nvidia = json!({ "detail": [{ "type": "less_than_equal", "loc": ["body", "max_tokens"], "msg": "Input should be less than or equal to 4096", "input": 32000, "ctx": { "le": 4096 } }] });
    for (who, most, refusal) in [
        ("OpenAI", 16384, openai("max_tokens is too large: 32000. This model supports at most 16384 completion tokens, whereas you provided 32000.")),
        ("Groq", 8192, openai("`max_tokens` must be less than or equal to `8192`, the maximum value for `max_tokens` is less than the `context_window` for this model")),
        ("DeepSeek", 8192, openai("Invalid max_tokens value, the valid range of max_tokens is [1, 8192]")),
        ("NVIDIA", 4096, nvidia),
        ("a dated model", 16384, openai("max_tokens is too large: 32000. house-model-2025-04-14 supports at most 16,384 completion tokens.")),
    ] {
        let too_long = move |body: &Value| body["max_tokens"].as_u64().is_some_and(|n| n > most);
        let server = Fussy::new(move |body| too_long(body).then(|| (400, refusal.clone()))).await;
        server.answers(None, &capped(32_000)).await;
        server.answers(None, &capped(200)).await;
        let caps: Vec<_> = server.sent().iter().map(|body| body["max_tokens"].clone()).collect();
        assert_eq!(caps, [json!(32_000), json!(most), json!(200)], "{who}");
    }

    // Claude's format always names a limit, whether or not the user did.
    let refusal = claudes("max_tokens: 32000 > 1024, which is the maximum allowed number of output tokens for house-model");
    let server = Fussy::new(move |body| {
        body["max_tokens"].as_u64().is_some_and(|n| n > 1024).then(|| (400, refusal.clone()))
    })
    .await;
    server.answers(Some("anthropic"), &without(&step(), "reasoning_effort")).await;
    assert_eq!(server.sent().last().expect("sent")["max_tokens"], 1024);
}

#[tokio::test]
async fn the_limit_of_a_reply_goes_by_the_name_the_server_wants() {
    let refusal = openai("Unsupported parameter: 'max_tokens' is not supported with this model. Use 'max_completion_tokens' instead.");
    let server = Fussy::new(move |body| body.get("max_tokens").map(|_| (400, refusal.clone()))).await;
    let mut body = step();
    body["max_tokens"] = json!(900);
    server.answers(None, &body).await;
    server.answers(None, &body).await;
    let sent = server.sent();
    assert_eq!(sent.len(), 3);
    assert_eq!([&sent[1]["max_completion_tokens"], &sent[2]["max_completion_tokens"]], [900, 900]);
}

/// OpenAI, Azure, Claude and Bedrock refuse a choice among no tools.
#[tokio::test]
async fn nothing_is_said_of_a_choice_of_tools_where_there_are_none() {
    let mut body = without(&step(), "tools");
    body["parallel_tool_calls"] = json!(true);
    for format in [None, Some("anthropic"), Some("openai-responses"), Some("google")] {
        let server = Fussy::new(|_| None).await;
        server.answers(format, &body).await;
        let sent = server.sent()[0].to_string();
        for word in ["tool_choice", "toolConfig", "parallel_tool_calls"] {
            assert!(!sent.contains(word), "{format:?}: {sent}");
        }
    }
}

/// Subagents ask side by side, and each is refused before the first one's
/// refusal could teach the others anything.
#[tokio::test]
async fn requests_refused_at_the_same_time_are_all_answered() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let words = openai("Unrecognized request argument supplied: reasoning_effort");
    tokio::spawn(async move {
        // Both are read before either is refused.
        let mut both = Vec::new();
        for _ in 0..2 {
            let (mut socket, _) = listener.accept().await.expect("accept");
            read_request(&mut socket).await;
            both.push(socket);
        }
        for mut socket in both {
            socket.write_all(refuses("400 Bad Request", &words).as_bytes()).await.expect("reply");
            let _ = socket.shutdown().await;
        }
        answer(listener, vec![fine(""), fine("")]).await
    });
    let server = Fussy { addr, heard: Default::default() };
    let body = step();
    tokio::join!(server.answers(None, &body), server.answers(None, &body));
}

// -- What is left as it is.

#[tokio::test]
async fn a_refusal_that_teaches_nothing_is_reported_at_once() {
    let quoted = json!({ "detail": [{
        "type": "string_type", "loc": ["body", "messages", 0, "content"],
        "msg": "Input should be a valid string", "input": "what does 'temperature' mean, and top_k?",
    }] });
    for (status, refusal, says) in [
        (400, openai("The model is not in the mood."), "not in the mood"),
        (422, quoted, "Input should be a valid string"),
        // About the key and the account, whatever else they mention.
        (401, openai("Invalid key for temperature and reasoning_effort."), "Invalid key"),
        (403, openai("Your plan has no top_k."), "Your plan"),
        // Compaction's to deal with: a shorter reply does not help.
        (400, openai("This model's maximum context length is 32768 tokens. However, you requested 40000 tokens (30000 in the messages, 10000 in the completion). Please reduce the length of the messages or max_tokens."), "context-overflow"),
    ] {
        let server = Fussy::new(move |_| Some((status, refusal.clone()))).await;
        let mut body = without(&step(), "reasoning_effort");
        body["max_tokens"] = json!(10_000);
        let error = server.asked(None, &body).await.expect_err("refused");
        assert!(error.contains(says), "{error}");
        assert_eq!(server.sent().len(), 1, "{says}");
    }
}
