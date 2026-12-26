//! What becomes of a run when its model server falters: a reply that breaks off
//! part-way, a server that is away for a moment, a provider that is busy. Real
//! sockets and real bytes, over both of the wires the agent speaks.

use super::*;
use crate::core::agent::upstream::stream_converted_chat_completions;
use crate::core::server::converters::converter_for;
use serde_json::{json, Value};
use std::net::SocketAddr;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};

// -- What the server says, in chat/completions.

fn says(text: &str) -> Value {
    json!({ "choices": [{ "delta": { "content": text } }] })
}

fn thinks(text: &str) -> Value {
    json!({ "choices": [{ "delta": { "reasoning_content": text } }] })
}

fn calls(id: &str, arguments: &str) -> Value {
    json!({ "choices": [{ "delta": { "tool_calls": [{
        "index": 0, "id": id, "type": "function",
        "function": { "name": "read", "arguments": arguments },
    }] } }] })
}

fn stops(reason: &str) -> Value {
    json!({ "choices": [{ "delta": {}, "finish_reason": reason }] })
}

fn lines(events: &[Value]) -> String {
    events.iter().map(|e| format!("data: {e}\n\n")).collect()
}

/// A reply that says when it is over.
fn whole(events: &[Value]) -> String {
    stream(&format!("{}data: [DONE]\n\n", lines(events)), 0)
}

/// A reply whose connection drops before the length it promised.
fn dropped(events: &[Value]) -> String {
    stream(&lines(events), 100)
}

fn stream(body: &str, missing: usize) -> String {
    format!(
        "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\nContent-Length: {}\r\n\r\n{body}",
        body.len() + missing
    )
}

fn refuses(status: &str, body: &Value) -> String {
    let body = body.to_string();
    format!(
        "HTTP/1.1 {status}\r\nContent-Type: application/json\r\nContent-Length: {}\r\n\r\n{body}",
        body.len()
    )
}

// -- The same, in Anthropic's own format.

fn native(events: &[Value], missing: usize) -> String {
    let body: String = events
        .iter()
        .map(|e| format!("event: {}\ndata: {e}\n\n", e["type"].as_str().unwrap_or_default()))
        .collect();
    stream(&body, missing)
}

fn native_start() -> Value {
    json!({ "type": "message_start", "message": { "id": "msg", "model": "m", "usage": { "input_tokens": 1 } } })
}

fn native_text(text: &str) -> Value {
    json!({ "type": "content_block_delta", "index": 0, "delta": { "type": "text_delta", "text": text } })
}

fn native_end() -> Value {
    json!({ "type": "message_delta", "delta": { "stop_reason": "end_turn" }, "usage": { "output_tokens": 1 } })
}

// -- The server.

/// Where a request went, and the JSON it carried.
async fn read_request(socket: &mut TcpStream) -> (String, Value) {
    let mut bytes = Vec::new();
    let mut chunk = [0u8; 4096];
    loop {
        let read = socket.read(&mut chunk).await.expect("request");
        bytes.extend_from_slice(&chunk[..read]);
        let text = String::from_utf8_lossy(&bytes);
        if let Some((head, body)) = text.split_once("\r\n\r\n") {
            let length: usize = head
                .lines()
                .find_map(|l| l.to_ascii_lowercase().strip_prefix("content-length:").map(str::to_string))
                .and_then(|n| n.trim().parse().ok())
                .unwrap_or(0);
            if body.len() >= length {
                let path = head.split_whitespace().nth(1).unwrap_or_default();
                let path = path.split('?').next().unwrap_or_default().to_string();
                return (path, serde_json::from_str(body).unwrap_or(Value::Null));
            }
        }
        assert!(read > 0, "the request ended early");
    }
}

/// Gives `replies` in order, one per connection, then stops listening. What it
/// was sent comes back when it is done.
async fn answer(listener: TcpListener, replies: Vec<String>) -> Vec<Value> {
    let mut sent = Vec::new();
    let mut open = Vec::new();
    for reply in replies {
        let (mut socket, _) = listener.accept().await.expect("accept");
        sent.push(read_request(&mut socket).await.1);
        socket.write_all(reply.as_bytes()).await.expect("reply");
        socket.flush().await.expect("flush");
        // A FIN, not a reset: a reset can take back bytes nobody has read yet.
        let _ = socket.shutdown().await;
        open.push(socket);
    }
    sent
}

/// A reply that drops after `cut`, and what the model goes on with.
async fn answer_with(listener: TcpListener, cut: [&str; 3], rest: &str) -> Vec<Value> {
    let begun: Vec<Value> = cut.iter().map(|piece| says(piece)).collect();
    answer(listener, vec![dropped(&begun), whole(&[says(rest), stops("stop")])]).await
}

async fn listen(at: &str) -> (TcpListener, SocketAddr) {
    let listener = TcpListener::bind(at).await.expect("bind");
    let addr = listener.local_addr().expect("addr");
    (listener, addr)
}

fn url(addr: SocketAddr) -> String {
    format!("http://{addr}/v1/chat/completions")
}

/// The same server under a name that does not say it is on this machine: from a
/// local one, text that just ends is taken for a whole reply.
fn remote_url(addr: SocketAddr) -> String {
    format!("http://{REMOTE}:{}/v1/chat/completions", addr.port())
}

const REMOTE: &str = "provider.test";

fn request() -> Value {
    json!({ "model": "m", "messages": [{ "role": "user", "content": "hi" }] })
}

/// Long enough for every wait these cases need, short enough to end a run that
/// would wait for a server that is not coming back.
const PATIENCE: Duration = Duration::from_secs(45);

async fn ask(url: &str, events: &mpsc::UnboundedSender<StreamEvent>) -> Result<Value, String> {
    let http = build_http_client();
    let body = request();
    let asking = stream_chat_completions(&http, url, &[], None, &body, events, Sending::default());
    tokio::time::timeout(PATIENCE, asking).await.expect("the request never ended")
}

async fn ask_native(url: &str, events: &mpsc::UnboundedSender<StreamEvent>) -> Result<Value, String> {
    let converter = converter_for(Some("anthropic")).expect("converter");
    let http = reqwest::Client::builder()
        .resolve(REMOTE, SocketAddr::from(([127, 0, 0, 1], 0)))
        .no_proxy()
        .build()
        .expect("client");
    let body = request();
    let sending = Sending::default();
    let asking =
        stream_converted_chat_completions(&http, url, &[], converter.as_ref(), &body, events, sending);
    tokio::time::timeout(PATIENCE, asking).await.expect("the request never ended")
}

/// What whoever is reading along was given of the answer.
fn told(events: mpsc::UnboundedReceiver<StreamEvent>) -> String {
    let mut events = events;
    std::iter::from_fn(|| events.try_recv().ok())
        .filter_map(|e| match e {
            StreamEvent::Token { text } => Some(text),
            _ => None,
        })
        .collect()
}

fn text_of(completion: &Value) -> &Value {
    &completion["choices"][0]["message"]["content"]
}

// -- A model that goes round in circles while it thinks.

fn circling(at: u64) -> String {
    format!("No, reading {} is not it, the line says uga, so I put out {}. ", at * 7 % 31, at * at % 29)
}

/// Says `before`, and then thinks in circles until it is hung up on.
async fn think_in_circles(listener: &TcpListener, before: &[Value]) -> Value {
    go_on_and_on(listener, before, |at| thinks(&circling(at))).await
}

async fn go_on_and_on(listener: &TcpListener, before: &[Value], more: impl Fn(u64) -> Value) -> Value {
    let (mut socket, _) = listener.accept().await.expect("accept");
    let (_, body) = read_request(&mut socket).await;
    let head = "HTTP/1.1 200 OK\r\nContent-Type: text/event-stream\r\n\r\n";
    socket.write_all(format!("{head}{}", lines(before)).as_bytes()).await.expect("reply");
    for at in 0u64.. {
        if socket.write_all(lines(&[more(at)]).as_bytes()).await.is_err() {
            break;
        }
    }
    body
}

fn last_word(body: &Value) -> &str {
    body["messages"].as_array().and_then(|m| m.last()).and_then(|m| m["content"].as_str()).expect("a message")
}

/// One went on for an hour and 43 minutes.
#[tokio::test]
async fn a_model_that_thinks_in_circles_is_stopped_and_asked_again() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(async move {
        // The next request is only taken once the one before was hung up on.
        let first = think_in_circles(&listener, &[]).await;
        // What it said to itself before does not count against it now.
        let brief: String = (0..20).map(circling).collect();
        let (mut socket, _) = listener.accept().await.expect("accept");
        let (_, second) = read_request(&mut socket).await;
        let reply = whole(&[thinks(&brief), says("uga"), stops("stop")]);
        // The thought is there before the rest: a reply that is over stands.
        let (thought, rest) = reply.split_at(reply.find("\"uga\"").expect("the answer"));
        socket.write_all(thought.as_bytes()).await.expect("thought");
        tokio::time::sleep(Duration::from_millis(100)).await;
        socket.write_all(rest.as_bytes()).await.expect("rest");
        [first, second]
    });
    let (tx, mut rx) = mpsc::unbounded_channel();
    let completion = ask(&url(addr), &tx).await.expect("an answer");
    assert_eq!(text_of(&completion), "uga");
    let thought = completion["choices"][0]["message"]["reasoning_content"].as_str().unwrap_or_default();
    assert_eq!(thought.matches("uga").count(), 20, "{thought}");
    let sent = server.await.expect("server");
    assert_eq!(sent.len(), 2);
    assert_eq!(last_word(&sent[0]), "hi");
    assert!(last_word(&sent[1]).starts_with("hi\n\nYou went round in circles"), "{}", last_word(&sent[1]));
    let told_why = std::iter::from_fn(|| rx.try_recv().ok())
        .any(|e| matches!(e, StreamEvent::Retry { reason, .. } if reason.contains("round in circles")));
    assert!(told_why);
}

#[tokio::test]
async fn a_model_that_never_stops_thinking_in_circles_is_given_up_on() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(async move {
        for _ in 0..3 {
            think_in_circles(&listener, &[]).await;
        }
    });
    let (tx, _rx) = mpsc::unbounded_channel();
    let error = ask(&url(addr), &tx).await.expect_err("no answer");
    assert!(error.contains("repeating the same text"), "{error}");
    server.await.expect("asked three times, and no more");
}

#[tokio::test]
async fn what_was_said_before_the_circles_stays_and_the_circles_do_not() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(async move {
        let first = think_in_circles(&listener, &[says("I will look. ")]).await;
        [vec![first], answer(listener, vec![whole(&[says("It is uga."), stops("stop")])]).await].concat()
    });
    let (tx, rx) = mpsc::unbounded_channel();
    let completion = ask(&url(addr), &tx).await.expect("an answer");
    assert_eq!(text_of(&completion), "I will look. It is uga.");
    assert_eq!(told(rx), "I will look. It is uga.");
    assert!(completion["choices"][0]["message"].get("reasoning_content").is_none(), "{completion}");
    let sent = server.await.expect("server");
    assert_eq!(sent[1]["messages"][1]["content"], "I will look. ");
    assert!(last_word(&sent[1]).contains("round in circles"));
}

#[tokio::test]
async fn an_answer_that_only_repeats_itself_is_ended() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(async move {
        go_on_and_on(&listener, &[], |_| says("and then the keeper lit the lamp again, ")).await;
    });
    let (tx, rx) = mpsc::unbounded_channel();
    let error = ask(&url(addr), &tx).await.expect_err("no end to it");
    assert!(error.contains("kept repeating the same text"), "{error}");
    let shown = told(rx);
    assert!(shown.starts_with("and then the keeper") && shown.len() < 200_000, "{}", shown.len());
    server.await.expect("asked once, and hung up on");
}

// -- A reply that breaks off.

#[tokio::test]
async fn a_reply_cut_off_part_way_is_gone_on_with() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(answer(
        listener,
        vec![
            dropped(&[thinks("Two halves."), says("The first"), says(" half,")]),
            whole(&[says("and the second."), stops("stop")]),
        ],
    ));
    let (tx, rx) = mpsc::unbounded_channel();
    let completion = ask(&url(addr), &tx).await.expect("the reply is gone on with");

    let answer = "The first half, and the second.";
    assert_eq!(text_of(&completion), answer);
    assert_eq!(told(rx), answer, "nothing shown twice, nothing taken back");
    assert_eq!(completion["choices"][0]["finish_reason"], "stop");

    let sent = server.await.expect("server");
    let messages = sent[1]["messages"].as_array().expect("messages");
    assert_eq!(messages.len(), 3, "{messages:?}");
    assert_eq!(messages[1]["role"], "assistant");
    assert_eq!(messages[1]["content"], "The first half,");
    assert_eq!(messages[2]["role"], "user");
}

/// A small model asked to go on often starts over, or finds its place by saying
/// its last words again.
#[tokio::test]
async fn what_a_model_says_again_is_not_shown_twice() {
    let half = "The keeper lit the lamp at dusk, and";
    for again in [
        ["The keeper lit", " the lamp at dusk, and slept all day."],
        ["lamp at dusk, and", " slept all day."],
    ] {
        let (listener, addr) = listen("127.0.0.1:0").await;
        let server = tokio::spawn(answer(
            listener,
            vec![dropped(&[says(half)]), whole(&[says(again[0]), says(again[1]), stops("stop")])],
        ));
        let (tx, rx) = mpsc::unbounded_channel();
        let completion = ask(&url(addr), &tx).await.expect("the reply is gone on with");

        let answer = format!("{half} slept all day.");
        assert_eq!(text_of(&completion), answer.as_str());
        assert_eq!(told(rx), answer);
        let sent = server.await.expect("server");
        let asked = sent[1]["messages"][2]["content"].as_str().expect("asked in words");
        assert!(asked.contains("the lamp at dusk,"), "says where it stopped: {asked}");
    }
}

/// A connection drops between any two tokens, so as often as not inside a word.
#[tokio::test]
async fn a_word_that_was_cut_in_half_is_whole_again() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(answer(
        listener,
        vec![
            dropped(&[says("It led ships through"), says(" treacher")]),
            whole(&[says("treacher"), says("ous waters."), stops("stop")]),
        ],
    ));
    let (tx, rx) = mpsc::unbounded_channel();
    let completion = ask(&url(addr), &tx).await.expect("the reply is gone on with");
    let answer = "It led ships through treacherous waters.";
    assert_eq!(text_of(&completion), answer);
    assert_eq!(told(rx), answer);
    let sent = server.await.expect("server");
    assert_eq!(sent[1]["messages"][1]["content"], "It led ships through ");
}

/// Asked to go on, a model takes another word as often as not, so none may be
/// left standing that it does not finish.
#[tokio::test]
async fn no_half_word_is_left_behind_that_the_rest_does_not_finish() {
    for (cut, rest, answer) in [
        (["It led ships through", " treach", "er"], "dark waters.", "It led ships through dark waters."),
        (["It is", " **", "impor"], "**vital** to know.", "It is **vital** to know."),
        (["a multi", "-", "ele"], "part lens", "a multi-part lens"),
        (["Capitals:", "\n4.", " **R"], "4. **London**", "Capitals:\n4. **London**"),
        (["if (a) {", "\n", "    ret"], "\n    b()", "if (a) {\n    b()"),
        (["It changed with", " the", " r"], "the start of it", "It changed with the start of it"),
    ] {
        let (listener, addr) = listen("127.0.0.1:0").await;
        let server = tokio::spawn(answer_with(listener, cut, rest));
        let (tx, rx) = mpsc::unbounded_channel();
        let completion = ask(&url(addr), &tx).await.expect("the reply is gone on with");
        assert_eq!(text_of(&completion), answer);
        assert_eq!(told(rx), answer);
        server.await.expect("server");
    }
}

/// Two drops in a row, the second while the model was still finding its place.
#[tokio::test]
async fn a_repeat_that_is_itself_cut_off_leaves_no_trace() {
    let half = "The keeper lit the lamp at dusk, and";
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(answer(
        listener,
        vec![
            dropped(&[says(half)]),
            dropped(&[says("The keeper")]),
            whole(&[says("and slept all day."), stops("stop")]),
        ],
    ));
    let (tx, rx) = mpsc::unbounded_channel();
    let completion = ask(&url(addr), &tx).await.expect("the reply is gone on with");
    let answer = format!("{half} slept all day.");
    assert_eq!(text_of(&completion), answer.as_str());
    assert_eq!(told(rx), answer);
    let sent = server.await.expect("server");
    assert_eq!(sent[2]["messages"][1]["content"], "The keeper lit the lamp at dusk, ");
}

/// Text that could have been the start of a repeat, until a call came after it.
#[tokio::test]
async fn text_held_back_is_shown_before_what_follows_it() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(answer(
        listener,
        vec![
            dropped(&[says("Is it done? It is")]),
            whole(&[says("is done"), calls("c1", "{\"path\":\"a.rs\"}"), stops("tool_calls")]),
        ],
    ));
    let (tx, mut rx) = mpsc::unbounded_channel();
    let completion = ask(&url(addr), &tx).await.expect("the reply is gone on with");
    assert_eq!(text_of(&completion), "Is it done? It is done");

    let mut told = Vec::new();
    while let Ok(event) = rx.try_recv() {
        match event {
            StreamEvent::Token { text } => told.push(text),
            StreamEvent::ToolCallStarted { id, .. } => told.push(id),
            _ => {}
        }
    }
    assert_eq!(told, ["Is it done? It ", "is ", "done", "c1"]);
    server.await.expect("server");
}

#[tokio::test]
async fn a_reply_cut_off_while_thinking_is_asked_for_again() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(answer(
        listener,
        vec![
            dropped(&[thinks("Let me see")]),
            whole(&[says("Hello."), stops("stop")]),
        ],
    ));
    let (tx, _rx) = mpsc::unbounded_channel();
    let completion = ask(&url(addr), &tx).await.expect("asked for again");
    assert_eq!(text_of(&completion), "Hello.");
    let sent = server.await.expect("server");
    assert_eq!(sent[0]["messages"], sent[1]["messages"]);
}

#[tokio::test]
async fn a_half_written_tool_call_is_asked_for_again() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(answer(
        listener,
        vec![
            dropped(&[calls("c1", "{\"path\":\"a")]),
            whole(&[calls("c2", "{\"path\":\"a.rs\"}"), stops("tool_calls")]),
        ],
    ));
    let (tx, _rx) = mpsc::unbounded_channel();
    let completion = ask(&url(addr), &tx).await.expect("asked for again");
    let made = completion["choices"][0]["message"]["tool_calls"].as_array().expect("a call");
    assert_eq!(made.len(), 1, "{made:?}");
    assert_eq!(made[0]["id"], "c2");
    assert_eq!(made[0]["function"]["arguments"], "{\"path\":\"a.rs\"}");
    let sent = server.await.expect("server");
    assert_eq!(sent[0]["messages"], sent[1]["messages"]);
}

/// Every reply picked up again costs the tokens it had used, so it ends.
#[tokio::test]
async fn a_reply_that_breaks_off_every_time_is_reported() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(answer(
        listener,
        ["One,", "two,", "three,", "four"].map(|t| dropped(&[says(t)])).to_vec(),
    ));
    let (tx, rx) = mpsc::unbounded_channel();
    let error = ask(&url(addr), &tx).await.expect_err("it never finished");
    assert!(error.contains("Upstream request failed"), "{error}");
    assert_eq!(told(rx), "One, two, three, four");
    let sent = server.await.expect("server");
    assert_eq!(sent[3]["messages"][1]["content"], "One, two, three,", "one partial reply, not three");
    assert_eq!(sent[3]["messages"].as_array().map(Vec::len), Some(3));
}

/// The loop shortens the conversation and asks again itself.
#[tokio::test]
async fn an_overflow_part_way_is_left_to_compaction() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(answer(
        listener,
        vec![whole(&[
            says("The"),
            json!({ "error": { "message": "the request exceeds the available context size" } }),
        ])],
    ));
    let (tx, _rx) = mpsc::unbounded_channel();
    let error = ask(&url(addr), &tx).await.expect_err("too long");
    assert!(crate::core::agent::upstream::is_context_overflow_error(&error), "{error}");
    server.await.expect("asked once");
}

// -- A server that is away.

/// A server that was answering a moment ago is restarting, not misspelt.
#[tokio::test]
async fn a_server_that_was_answering_is_waited_for() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let before = tokio::spawn(answer(listener, vec![whole(&[says("one"), stops("stop")])]));
    let (tx, mut rx) = mpsc::unbounded_channel();
    ask(&url(addr), &tx).await.expect("up");
    before.await.expect("server");

    // Back only once two tries have found nobody there.
    let after = tokio::spawn(async move {
        while let Some(event) = rx.recv().await {
            if matches!(event, StreamEvent::Retry { attempt: 3, .. }) {
                break;
            }
        }
        let (listener, _) = listen(&addr.to_string()).await;
        answer(listener, vec![whole(&[says("two"), stops("stop")])]).await
    });
    let completion = ask(&url(addr), &tx).await.expect("waited for");
    assert_eq!(text_of(&completion), "two");
    drop(tx);
    after.await.expect("server");
}

/// Google calls a minute's limit a spent quota, and names the wait in the body
/// alone. With one key the run was over at once.
#[tokio::test]
async fn a_limit_that_names_its_wait_in_words_is_waited_out() {
    for native in [false, true] {
        let (listener, addr) = listen("127.0.0.1:0").await;
        let said = "You exceeded your current quota, please check your plan and billing details. Please retry in 0.2s.";
        let busy = refuses("429 Too Many Requests", &json!({ "error": { "code": 429, "message": said, "status": "RESOURCE_EXHAUSTED" } }));
        let fine = if native {
            stream(&lines(&[json!({ "candidates": [{ "content": { "role": "model", "parts": [{ "text": "one" }] }, "finishReason": "STOP" }] })]), 0)
        } else {
            whole(&[says("one"), stops("stop")])
        };
        let server = tokio::spawn(answer(listener, vec![busy, fine]));
        let (tx, _rx) = mpsc::unbounded_channel();
        let completion = if native {
            let converter = converter_for(Some("google")).expect("converter");
            let http = reqwest::Client::builder().no_proxy().build().expect("client");
            stream_converted_chat_completions(&http, &url(addr), &[], converter.as_ref(), &request(), &tx, Sending::default()).await
        } else {
            ask(&url(addr), &tx).await
        };
        assert_eq!(text_of(&completion.expect("waited out")), "one", "native: {native}");
        server.await.expect("server");
    }
}

/// With a fallback configured, waiting is worse than asking someone else.
#[tokio::test]
async fn a_provider_with_a_stand_in_is_not_waited_for() {
    let http = build_http_client();
    let body = request();
    let sending = Sending { replaceable: true, ..Default::default() };
    let (tx, mut rx) = mpsc::unbounded_channel();

    // Answers once, then asks for more time than there is.
    let (listener, addr) = listen("127.0.0.1:0").await;
    let limited = refuses("429 Too Many Requests\r\nRetry-After: 60", &json!({ "error": "slow down" }));
    let server = tokio::spawn(answer(listener, vec![whole(&[says("one"), stops("stop")]), limited]));
    let url = url(addr);
    let ask = || stream_chat_completions(&http, &url, &[], None, &body, &tx, sending);
    ask().await.expect("up");
    let error = ask().await.expect_err("handed over at once");
    assert!(error.contains("429") && error.contains("60s wait"), "{error}");
    server.await.expect("server");
    assert!(!std::iter::from_fn(|| rx.try_recv().ok()).any(|e| matches!(e, StreamEvent::Retry { .. })));

    // And then is gone.
    let error = ask().await.expect_err("handed over");
    assert!(error.contains("unreachable after 2 attempts"), "{error}");
}

// -- Providers with a format of their own.

#[tokio::test]
async fn a_busy_native_provider_is_asked_again() {
    let busy = json!({ "type": "error", "error": { "type": "overloaded_error", "message": "Overloaded" } });
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(answer(
        listener,
        vec![
            refuses("529 Overloaded", &busy),
            refuses("503 Service Unavailable", &busy),
            native(&[native_start(), native_text("Hello."), native_end()], 0),
        ],
    ));
    let (tx, _rx) = mpsc::unbounded_channel();
    let completion = ask_native(&url(addr), &tx).await.expect("asked again");
    assert_eq!(text_of(&completion), "Hello.");
    server.await.expect("server");
}

#[tokio::test]
async fn a_native_reply_cut_off_part_way_is_gone_on_with() {
    let overloaded = json!({ "type": "error", "error": { "type": "overloaded_error", "message": "Overloaded" } });
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(answer(
        listener,
        vec![
            // Dropped, then failed by the provider, then closed with no word.
            native(&[native_start(), native_text("One,")], 100),
            native(&[native_start(), native_text("two,"), overloaded], 0),
            native(&[native_start(), native_text("three,")], 0),
            native(&[native_start(), native_text("four."), native_end()], 0),
        ],
    ));
    let (tx, rx) = mpsc::unbounded_channel();
    let completion = ask_native(&remote_url(addr), &tx).await.expect("gone on with");
    assert_eq!(text_of(&completion), "One, two, three, four.");
    assert_eq!(told(rx), "One, two, three, four.");
    let sent = server.await.expect("server");
    assert_eq!(sent[3]["messages"][1]["content"][0]["text"], "One, two, three,");
}

#[tokio::test]
async fn a_local_native_server_that_never_says_done_keeps_its_text() {
    let (listener, addr) = listen("127.0.0.1:0").await;
    let server = tokio::spawn(answer(
        listener,
        vec![native(&[native_start(), native_text("Hello.")], 0)],
    ));
    let (tx, _rx) = mpsc::unbounded_channel();
    let completion = ask_native(&url(addr), &tx).await.expect("local text is kept");
    assert_eq!(text_of(&completion), "Hello.");
    server.await.expect("asked once");
}

#[tokio::test]
async fn a_native_provider_that_refuses_is_not_asked_again() {
    for (status, message) in [
        ("400 Bad Request", "messages: at least one message is required"),
        ("404 Not Found", "model: nope"),
        ("401 Unauthorized", "invalid x-api-key"),
    ] {
        let (listener, addr) = listen("127.0.0.1:0").await;
        let server = tokio::spawn(answer(
            listener,
            vec![refuses(status, &json!({ "error": { "message": message } }))],
        ));
        let (tx, _rx) = mpsc::unbounded_channel();
        let error = ask_native(&url(addr), &tx).await.expect_err("refused");
        assert!(error.contains(&status[..3]) && error.contains(message), "{error}");
        server.await.expect("asked once");
    }
}

#[path = "refusals/tests/mod.rs"]
mod refusals_tests;
