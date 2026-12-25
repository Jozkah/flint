//! What becomes of a request its server will not have. The refusals are the
//! services' own words, the server that says them is an imitation: real sockets
//! and real bytes, over each of the formats the agent speaks.

use super::*;
use crate::core::agent::refusals;
use std::collections::BTreeMap;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};

#[path = "refusals_tests/conversation.rs"]
mod conversation;
#[path = "refusals_tests/definitions.rs"]
mod definitions;
#[path = "refusals_tests/lengths.rs"]
mod lengths;
#[path = "refusals_tests/replies.rs"]
mod replies;
#[path = "refusals_tests/signatures.rs"]
mod signatures;
#[path = "refusals_tests/written_calls.rs"]
mod written_calls;

/// A server that turns down each request `objects` has something to say about,
/// and answers any other.
struct Fussy {
    addr: SocketAddr,
    heard: Arc<Mutex<Vec<(String, Value)>>>,
}

type Refusal = Option<(u16, Value)>;

impl Fussy {
    async fn new(objects: impl Fn(&Value) -> Refusal + Send + 'static) -> Self {
        Self::giving(Vec::new(), objects).await
    }

    /// Answers with `replies` first.
    async fn giving(
        replies: Vec<String>,
        objects: impl Fn(&Value) -> Refusal + Send + 'static,
    ) -> Self {
        let mut replies = replies.into_iter();
        let (listener, addr) = listen("127.0.0.1:0").await;
        let heard: Arc<Mutex<Vec<(String, Value)>>> = Default::default();
        let hears = heard.clone();
        tokio::spawn(async move {
            while let Ok((mut socket, _)) = listener.accept().await {
                let (path, body) = read_request(&mut socket).await;
                let reply = match objects(&body) {
                    Some((status, words)) => refuses(&format!("{status} No"), &words),
                    None => replies.next().unwrap_or_else(|| fine(&path)),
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

    /// Where it was asked.
    fn paths(&self) -> Vec<String> {
        let heard = self.heard.lock().expect("heard");
        heard.iter().map(|(path, _)| path.trim_start_matches("/v1/").to_string()).collect()
    }

    async fn asked(&self, format: Option<&str>, body: &Value) -> Result<Value, String> {
        self.asked_aloud(format, body, &mpsc::unbounded_channel().0).await
    }

    async fn asked_aloud(
        &self,
        format: Option<&str>,
        body: &Value,
        tx: &mpsc::UnboundedSender<StreamEvent>,
    ) -> Result<Value, String> {
        let url = url(self.addr);
        let sending = Sending::default();
        let Some(format) = format else {
            let http = build_http_client();
            let asking = stream_chat_completions(&http, &url, &[], None, body, tx, sending);
            return tokio::time::timeout(PATIENCE, asking).await.expect("the request never ended");
        };
        let converter = converter_for(Some(format)).expect("converter");
        let http = reqwest::Client::builder().no_proxy().build().expect("client");
        let asking = stream_converted_chat_completions(
            &http, &url, &[], converter.as_ref(), body, tx, sending,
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

fn thinks(text: &str) -> Value {
    json!({ "choices": [{ "index": 0, "delta": { "reasoning_content": text } }] })
}

/// What a request said the reply may run to, in whichever format.
fn limit(body: &Value) -> Option<u64> {
    super::super::reply_limit_in(body)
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

/// Names end in what reads like an effort, and a cache is not to be switched
/// off by the version in one.
#[tokio::test]
async fn a_model_is_asked_for_by_its_whole_name_and_nothing_is_read_into_it() {
    for model in ["qwen3-max", "gemini-3-pro-high", "gpt-5.1-codex-max", "gpt-6.2-sol", "gpt-5.6-mini"] {
        let server = Fussy::new(|_| None).await;
        let mut body = without(&step(), "reasoning_effort");
        body["model"] = json!(model);
        server.answers(None, &body).await;
        let sent = &server.sent()[0];
        assert_eq!(sent["model"], model);
        for key in ["reasoning_effort", "prompt_cache_options"] {
            assert!(sent.get(key).is_none(), "{model}: {key}");
        }
    }
}

#[tokio::test]
async fn every_effort_reaches_the_server() {
    for effort in ["none", "minimal", "low", "medium", "high", "xhigh", "max"] {
        let server = Fussy::new(|_| None).await;
        let mut body = step();
        body["reasoning_effort"] = json!(effort);
        server.answers(None, &body).await;
        assert_eq!(server.sent()[0]["reasoning_effort"], effort);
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
/// The first request of a run used to be refused by every model from 4.7 on,
/// and the rest of it went without thinking.
#[tokio::test]
async fn the_newest_claude_thinks_from_the_first_request() {
    let server = Fussy::new(|body| {
        let refusal = if body["thinking"]["type"] == "enabled" {
            r#""thinking.type.enabled" is not supported for this model. Use "thinking.type.adaptive" and "output_config.effort" to control thinking behavior."#
        } else if body["tool_choice"]["type"] != "auto" {
            r#"tool_choice: type "tool" and "any" are not supported for this model."#
        } else if body.get("temperature").is_some() {
            "`temperature` is deprecated for this model."
        } else {
            return None;
        };
        Some((400, claudes(refusal)))
    })
    .await;
    let mut body = step();
    body["model"] = json!("claude-opus-5-6");
    body["temperature"] = json!(0.2);
    body["tool_choice"] = json!({ "type": "function", "function": { "name": "read" } });
    server.answers(Some("anthropic"), &body).await;
    let sent = server.sent();
    assert_eq!(sent.len(), 1);
    assert_eq!(sent[0]["output_config"]["effort"], "medium");
}

/// Its thinking is asked for in fields that a service in between may not know.
#[tokio::test]
async fn a_service_that_does_not_know_how_claude_is_asked_to_think_still_answers() {
    for (what, said) in [
        ("thinking", "thinking.adaptive.display: Extra inputs are not permitted"),
        ("thinking", "thinking: Input tag 'adaptive' found using 'type' does not match any of the expected tags: 'disabled', 'enabled'"),
        ("output_config", "output_config: Extra inputs are not permitted"),
        ("output_config", "output_config.effort: Input should be 'low', 'medium' or 'high'"),
    ] {
        let server = Fussy::new(move |body| body.get(what).map(|_| (400, claudes(said)))).await;
        let mut body = step();
        body["model"] = json!("claude-opus-5-6");
        server.answers(Some("anthropic"), &body).await;
        server.answers(Some("anthropic"), &body).await;
        assert_eq!(server.sent().len(), 3, "{said}");
    }
}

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

/// Nor is any other setting that is refused either way.
#[tokio::test]
async fn a_setting_that_was_not_to_blame_is_sent_again() {
    let server = Fussy::new(|body| {
        let loud = body["messages"][1]["content"] == "LOUD";
        loud.then(|| (400, openai("Could not template the request (got temperature=0.7, top_p=0.9)")))
    })
    .await;
    let mut loud = step();
    loud["messages"][1]["content"] = json!("LOUD");
    server.asked(None, &loud).await.expect_err("refused either way");
    let refused = server.sent().len();
    server.answers(None, &step()).await;
    let next = &server.sent()[refused];
    assert_eq!([&next["temperature"], &next["top_p"]], [0.7, 0.9]);
}

/// One that was to blame stays out, whatever goes wrong later.
#[tokio::test]
async fn a_setting_that_was_to_blame_is_not_sent_again() {
    let server = Fussy::new(|body| {
        if body.get("top_k").is_some() {
            return Some((400, openai("Unknown parameter: 'top_k'.")));
        }
        let loud = body["messages"][1]["content"] == "LOUD";
        loud.then(|| (400, openai("Unsupported value: messages of this kind.")))
    })
    .await;
    server.answers(None, &step()).await;
    let mut loud = step();
    loud["messages"][1]["content"] = json!("LOUD");
    server.asked(None, &loud).await.expect_err("refused either way");
    server.answers(None, &step()).await;
    let with_it = server.sent().iter().filter(|body| body.get("top_k").is_some()).count();
    assert_eq!(with_it, 1);
}

/// vLLM prints Python's own description of an error, with the whole request in it.
#[tokio::test]
async fn a_setting_is_not_left_out_because_a_refusal_quotes_it() {
    let server = Fussy::new(|body| {
        let quoted = body.to_string().replace('"', "'");
        let said = format!(
            "2 validation errors: {{'type': 'value_error', 'loc': ('body',), 'msg': 'Value error', 'input': {}, \
             'note': \"it's {{[\"}}, 'ctx': {{'error': ValueError()}}}}, {{'loc': ('body', 'top_k'), 'msg': 'must be -1'}}",
            quoted.strip_suffix('}').expect("an object"),
        );
        let refusal = json!({ "object": "error", "message": said, "type": "BadRequestError", "code": 400 });
        body.get("top_k").map(|_| (400, refusal))
    })
    .await;
    server.answers(None, &step()).await;
    let sent = server.sent();
    assert_eq!(sent.len(), 2);
    assert_eq!(sent[1], without(&sent[0], "top_k"));
}

/// Trouble with a reply is no word against what was asked for.
#[tokio::test]
async fn an_effort_is_not_blamed_for_a_server_that_stumbles() {
    let stumbled = AtomicBool::new(false);
    let server = Fussy::new(move |_| {
        let first = !stumbled.swap(true, Ordering::Relaxed);
        first.then(|| (500, openai("The reasoning parser failed.")))
    })
    .await;
    server.answers(None, &step()).await;
    assert_eq!(server.sent()[1]["reasoning_effort"], "medium");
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

/// The number beside the words is a status or a code.
#[tokio::test]
async fn a_limit_that_nobody_names_is_not_read_off_a_status() {
    let words = "max_tokens is too large for this model";
    for refusal in [
        json!({ "error": { "message": words, "code": 400 } }),
        json!({ "error": { "message": words, "code": "1214" }, "status": 422 }),
        json!(format!("HTTP 400: {words}")),
    ] {
        let server = Fussy::new(move |body| body.get("max_tokens").map(|_| (400, refusal.clone()))).await;
        let mut body = step();
        body["max_tokens"] = json!(32_000);
        server.answers(None, &body).await;
        assert!(server.sent()[1].get("max_tokens").is_none());
    }
    // Claude's format has to name one.
    let server = Fussy::new(move |body| {
        limit(body).filter(|n| *n > 4_096).map(|_| (400, claudes(words)))
    })
    .await;
    server.answers(Some("anthropic"), &without(&step(), "reasoning_effort")).await;
    assert_eq!(server.sent()[1]["max_tokens"], 4_096);
}

/// Nobody asked for that much: the format wants a number. What the user has to
/// say is not cut for it.
#[tokio::test]
async fn a_length_nobody_asked_for_gives_way_to_the_conversation() {
    let too_long = |body: &Value| {
        let wants = body["max_tokens"].as_u64().filter(|n| *n > 8_000)?;
        Some((400, claudes(&format!("This model's maximum context length is 32768 tokens. However, you requested {} tokens (24768 in the messages, {wants} in the completion). Please reduce the length of the messages or completion.", 24_768 + wants))))
    };
    let server = Fussy::new(too_long).await;
    let body = without(&step(), "reasoning_effort");
    server.answers(Some("anthropic"), &body).await;
    server.answers(Some("anthropic"), &body).await;
    let limits: Vec<_> = server.sent().iter().map(|body| body["max_tokens"].clone()).collect();
    assert_eq!(limits, [32_000, 4_096, 4_096]);

    // The user's own limit stays, and compaction makes the room.
    let server = Fussy::new(too_long).await;
    let mut own = body.clone();
    own["max_tokens"] = json!(10_000);
    let error = server.asked(Some("anthropic"), &own).await.expect_err("too long");
    assert!(error.contains("context-overflow"), "{error}");
    assert_eq!(server.sent().len(), 1);

    // So it does where the conversation alone is too long.
    let server = Fussy::new(|_| Some((400, claudes("prompt is too long: 205000 tokens > 200000 maximum")))).await;
    let error = server.asked(Some("anthropic"), &body).await.expect_err("too long");
    assert!(error.contains("context-overflow"), "{error}");
    assert_eq!(server.sent().len(), 1);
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

// -- Thinking and tools in one request.

const NOT_BOTH: &str = "Function tools with reasoning_effort are not supported for house-model in /v1/chat/completions. To use function tools, use /v1/responses or set reasoning_effort to 'none'.";

/// OpenAI's newest models: over chat/completions they take tools only from who
/// does not have them think. `next` is what the Responses API says.
async fn newest(next: impl Fn(&Value) -> Refusal + Send + 'static) -> Fussy {
    Fussy::new(move |body| {
        if body.get("messages").is_none() {
            return next(body);
        }
        let both = body.get("tools").is_some() && body["reasoning_effort"] != "none";
        both.then(|| (400, openai(NOT_BOTH)))
    })
    .await
}

#[tokio::test]
async fn a_model_that_cannot_do_both_here_is_asked_where_it_can() {
    for body in [step(), without(&step(), "reasoning_effort")] {
        let server = newest(|_| None).await;
        server.answers(None, &body).await;
        server.answers(None, &body).await;
        assert_eq!(server.paths(), ["chat/completions", "responses", "responses"]);
        for sent in &server.sent()[1..] {
            assert_eq!(sent["tools"][0]["name"], "read");
            assert_eq!(sent.pointer("/reasoning/effort"), body.get("reasoning_effort"));
        }
    }
}

/// OpenAI's pro and codex models are not served over chat/completions at all.
/// The app reads the same list of wordings.
#[tokio::test]
async fn a_model_that_is_only_served_elsewhere_is_asked_there() {
    let list: BTreeMap<&str, Vec<&str>> =
        serde_json::from_str(include_str!("../../../../web-app/src/lib/model/needsResponses.fixtures.json"))
            .expect("fixtures");
    for words in list["other"].iter().copied() {
        let server = Fussy::new(move |body| body.get("messages").map(|_| (400, openai(words)))).await;
        let _ = server.asked(None, &step()).await;
        assert!(!server.paths().contains(&"responses".to_string()), "{words}");
    }
    for words in list["needs"].iter().copied() {
        let refuses = move |body: &Value| body.get("messages").map(|_| (404, openai(words)));
        for body in [step(), without(&step(), "tools")] {
            let server = Fussy::new(refuses).await;
            server.answers(None, &body).await;
            server.answers(None, &body).await;
            assert_eq!(server.paths(), ["chat/completions", "responses", "responses"], "{words}");
            assert_eq!(server.sent()[1].pointer("/reasoning/effort"), body.get("reasoning_effort"));
        }
        // Where there is no other place, it says so itself.
        let server = Fussy::new(move |body| refuses(body).or(Some((404, json!({ "detail": "Not Found" }))))).await;
        let error = server.asked(None, &step()).await.expect_err("refused");
        assert!(error.contains(words), "{error}");
        assert!(server.sent().len() <= 3, "{words}");
    }
}

const ONLY_THERE: &str = "This model is only supported in v1/responses and not in v1/chat/completions.";

/// A model that is only served over the Responses API, which says of a request
/// what `next` does.
async fn elsewhere(next: impl Fn(&Value) -> Refusal + Send + 'static) -> Fussy {
    Fussy::new(move |body| {
        if body.get("messages").is_some() { Some((404, openai(ONLY_THERE))) } else { next(body) }
    })
    .await
}

/// It is gone back to chat/completions only from a place that is not there. Any
/// other trouble with the first request locked such a model out for good, with
/// words that hid what had gone wrong.
#[tokio::test]
async fn trouble_with_the_first_request_there_is_no_sign_that_there_is_no_such_place() {
    // A stumble is tried again.
    let stumbled = AtomicBool::new(false);
    let server = elsewhere(move |_| {
        (!stumbled.swap(true, Ordering::Relaxed)).then(|| (502, openai("Bad gateway")))
    })
    .await;
    server.answers(None, &step()).await;
    server.answers(None, &step()).await;
    assert_eq!(server.paths(), ["chat/completions", "responses", "responses", "responses"]);

    // So is one without the effort, where that reads like the trouble.
    let words = "Your organization must be verified to generate reasoning summaries. Please go to: https://platform.openai.com/settings";
    let server = elsewhere(move |body| body.get("reasoning").map(|_| (400, openai(words)))).await;
    server.answers(None, &step()).await;
    server.answers(None, &step()).await;
    assert_eq!(server.paths(), ["chat/completions", "responses", "responses", "responses"]);

    // The rest is the user's to know.
    for (status, words) in [
        (400, "Invalid prompt: your prompt was flagged as potentially violating our usage policy."),
        (404, "The model `house-model` does not exist or you do not have access to it."),
    ] {
        let server = elsewhere(move |body| {
            body["input"].to_string().contains("LOUD").then(|| (status, openai(words)))
        })
        .await;
        let mut loud = step();
        loud["messages"][1]["content"] = json!("LOUD");
        let error = server.asked(None, &loud).await.expect_err("refused");
        assert!(error.contains(&words[..20]), "{error}");
        server.answers(None, &step()).await;
        assert_eq!(server.paths(), ["chat/completions", "responses", "responses"], "{words}");
    }
}

/// A gateway can learn a new endpoint, or have one that comes and goes.
#[tokio::test]
async fn a_place_that_was_missing_is_looked_for_again_with_the_next_request() {
    let missing = AtomicBool::new(true);
    let server = elsewhere(move |_| {
        missing.swap(false, Ordering::Relaxed).then(|| (404, json!({ "detail": "Not Found" })))
    })
    .await;
    let error = server.asked(None, &step()).await.expect_err("refused");
    assert!(error.contains(ONLY_THERE), "{error}");
    server.answers(None, &step()).await;
    server.answers(None, &step()).await;
    let chat = "chat/completions";
    assert_eq!(server.paths(), [chat, "responses", chat, chat, "responses", "responses"]);
}

/// What it says there is about the request, not about the place.
#[tokio::test]
async fn it_stays_there_once_it_has_answered() {
    let server = newest(|body| {
        let input = body["input"].to_string();
        if body.get("temperature").is_some() {
            return Some((400, openai("Unsupported parameter: 'temperature' is not supported with this model.")));
        }
        input.contains("LOUD").then(|| (400, openai("Invalid value: a message of this kind.")))
    })
    .await;
    server.answers(None, &step()).await;
    let mut loud = step();
    loud["messages"][1]["content"] = json!("LOUD");
    let error = server.asked(None, &loud).await.expect_err("refused");
    assert!(error.contains("a message of this kind"), "{error}");
    server.answers(None, &step()).await;
    let paths = server.paths();
    assert_eq!(paths[0], "chat/completions");
    assert!(paths[1..].iter().all(|path| path == "responses"), "{paths:?}");
}

/// A gateway that knows chat/completions alone says so in many ways.
#[tokio::test]
async fn a_model_with_one_endpoint_calls_tools_without_thinking() {
    for (status, words) in [
        (404, json!({ "detail": "Not Found" })),
        (405, json!({ "detail": "Method Not Allowed" })),
        (400, openai("Unsupported endpoint.")),
        (500, openai("not implemented")),
    ] {
        let server = newest(move |_| Some((status, words.clone()))).await;
        server.answers(None, &step()).await;
        server.answers(None, &step()).await;
        let chat = "chat/completions";
        assert_eq!(server.paths(), [chat, "responses", chat, chat], "{status}");
        let sent = server.sent();
        for body in &sent[2..] {
            assert_eq!(body["reasoning_effort"], "none", "{status}");
            assert_eq!(body["tools"], sent[0]["tools"], "{status}");
        }
        // Where there are none, it thinks as before.
        server.answers(None, &without(&step(), "tools")).await;
        assert_eq!(server.sent()[4]["reasoning_effort"], "medium", "{status}");
    }
}

/// Whatever goes wrong with a later request.
#[tokio::test]
async fn a_model_that_calls_tools_without_thinking_goes_on_doing_so() {
    let server = Fussy::new(|body| {
        if body.get("messages").is_none() {
            return Some((404, json!({ "detail": "Not Found" })));
        }
        if body["messages"][1]["content"] == "LOUD" {
            return Some((400, openai("Invalid value: a message of this kind.")));
        }
        let both = body.get("tools").is_some() && body["reasoning_effort"] != "none";
        both.then(|| (400, openai(NOT_BOTH)))
    })
    .await;
    server.answers(None, &step()).await;
    let mut loud = step();
    loud["messages"][1]["content"] = json!("LOUD");
    server.asked(None, &loud).await.expect_err("refused");
    let before = server.sent().len();
    server.answers(None, &step()).await;
    assert_eq!(server.sent().len(), before + 1);
    assert_eq!(server.paths().iter().filter(|path| *path == "responses").count(), 1);
}

#[tokio::test]
async fn a_model_that_cannot_stop_thinking_is_reported_in_the_words_that_say_why() {
    let server = Fussy::new(|body| {
        if body.get("messages").is_none() {
            return Some((404, json!({ "detail": "Not Found" })));
        }
        if body["reasoning_effort"] == "none" {
            return Some((400, openai("Unsupported value: 'reasoning_effort' does not support 'none' with this model. Supported values are: 'low', 'medium', 'high', and 'xhigh'.")));
        }
        body.get("tools").map(|_| (400, openai(NOT_BOTH)))
    })
    .await;
    for asked in [4, 5] {
        let error = server.asked(None, &step()).await.expect_err("refused");
        assert!(error.contains("Function tools with reasoning_effort are not supported"), "{error}");
        assert_eq!(server.sent().len(), asked);
    }
    server.answers(None, &without(&step(), "tools")).await;
    assert_eq!(server.sent()[5]["reasoning_effort"], "medium");
}

// -- What the model thought before.

/// A run's history: a call, which the model thought about, and an answer
/// another model gave without a thought.
fn thoughtful() -> Value {
    let mut body = step();
    body["messages"] = json!([
        { "role": "user", "content": "read it" },
        { "role": "assistant", "content": null, "reasoning_content": "I need the file.", "tool_calls": [
            { "id": "call_1", "type": "function", "function": { "name": "read", "arguments": "{}" } },
        ] },
        { "role": "tool", "tool_call_id": "call_1", "content": "text" },
        { "role": "assistant", "content": "It is short." },
        { "role": "user", "content": "and now?" },
    ]);
    body
}

fn thoughts(body: &Value) -> Vec<Value> {
    let messages = body["messages"].as_array().expect("messages");
    messages.iter().filter(|m| m["role"] == "assistant").map(|m| m["reasoning_content"].clone()).collect()
}

#[tokio::test]
async fn thinking_goes_back_to_a_server_that_asks_for_it() {
    for words in [
        "The `reasoning_content` in the thinking mode must be passed back to the API.",
        "thinking is enabled but reasoning_content is missing in assistant tool call message at index 3",
    ] {
        let server = Fussy::new(move |body| {
            let missing = thoughts(body).iter().any(|t| t.as_str().unwrap_or_default().is_empty());
            missing.then(|| (400, openai(words)))
        })
        .await;
        server.answers(None, &thoughtful()).await;
        server.answers(None, &thoughtful()).await;
        let sent = server.sent();
        assert_eq!(sent.len(), 3, "{words}");
        for body in &sent[1..] {
            assert_eq!(thoughts(body), ["I need the file.", " "], "{words}");
            assert_eq!(body["reasoning_effort"], "medium", "{words}");
        }
    }
}

/// Gateways do not always pass on why a request was refused.
#[test]
fn makers_that_ask_for_thinking_get_it_from_the_start() {
    let body = |model: &str| {
        let mut body = thoughtful();
        body["model"] = json!(model);
        body
    };
    let sent = |url: &str, model: &str| thoughts(&refusals::fit(url, body(model)));
    let whole = [json!("I need the file."), json!(" ")];
    let as_it_is = [json!("I need the file."), Value::Null];
    assert_eq!(sent("https://api.deepseek.com/v1/chat/completions", "some-model"), whole);
    assert_eq!(sent("https://gateway.example/v1/chat/completions", "moonshotai/kimi-k3"), whole);
    assert_eq!(sent("https://gateway.example/v1/chat/completions", "house-model"), as_it_is);
    // There the model's template decides, and asks for nothing.
    assert_eq!(sent("http://192.168.1.4:8000/v1/chat/completions", "deepseek-v4"), as_it_is);

    // Only a request with tools has to bring it.
    let mut plain = body("deepseek-v4");
    plain.as_object_mut().expect("a body").remove("tools");
    plain["messages"] = json!([
        { "role": "assistant", "content": "Hello." }, { "role": "user", "content": "hi" },
    ]);
    let url = "https://api.deepseek.com/v1/chat/completions";
    assert_eq!(thoughts(&refusals::fit(url, plain)), [Value::Null]);
}

#[tokio::test]
async fn thinking_stays_out_where_the_server_does_not_take_it() {
    for (status, refusal) in [
        (400, openai("'messages.1' : for 'role:assistant' the following must be satisfied[('messages.1.reasoning_content' : property 'reasoning_content' is unsupported)]")),
        // Every reading of the message that was tried, with what each misses.
        (422, json!({ "detail": [
            { "type": "extra_forbidden", "loc": ["body", "messages", 1, "assistant", "reasoning_content"], "msg": "Extra inputs are not permitted" },
            { "type": "missing", "loc": ["body", "messages", 1, "tool", "content"], "msg": "Field required" },
        ] })),
    ] {
        let server = Fussy::new(move |body| {
            thoughts(body).iter().any(|t| !t.is_null()).then(|| (status, refusal.clone()))
        })
        .await;
        server.answers(None, &thoughtful()).await;
        server.answers(None, &thoughtful()).await;
        let sent = server.sent();
        assert_eq!(sent.len(), 3);
        assert_eq!([&sent[1]["reasoning_effort"], &sent[2]["reasoning_effort"]], ["medium", "medium"]);
    }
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
