//! Replies that end at a length their server falls back on when it is told
//! none, 1,024 or 2,048 tokens as a rule. A model that thinks never got to its
//! first word, a file never to its last line, and the run ended there.

use super::*;

/// The tokens of a request.
const READ: u64 = 5_003;

fn counted(read: u64, wrote: u64) -> Value {
    json!({ "choices": [], "usage": { "prompt_tokens": read, "completion_tokens": wrote, "total_tokens": read + wrote } })
}

/// A reply that ends after so many tokens, whatever it was in the middle of.
fn cut(events: &[Value], wrote: u64) -> String {
    whole(&[events, &[stops("length"), counted(READ, wrote)]].concat())
}

fn calls(index: u64, id: &str, arguments: &str) -> Value {
    json!({ "choices": [{ "delta": { "tool_calls": [{
        "index": index, "id": id, "type": "function", "function": { "name": "read", "arguments": arguments },
    }] } }] })
}

fn limits(sent: &[Value]) -> Vec<Option<u64>> {
    sent.iter().map(limit).collect()
}

/// Asks once and gives what a person read along as well.
async fn overheard(server: &Fussy, format: Option<&str>) -> (Value, String, Vec<String>) {
    let (tx, mut rx) = mpsc::unbounded_channel();
    let completion = server.asked_aloud(format, &step(), &tx).await.expect("answered");
    let (mut text, mut reasons) = (String::new(), Vec::new());
    while let Ok(event) = rx.try_recv() {
        match event {
            StreamEvent::Token { text: piece } => text.push_str(&piece),
            StreamEvent::Retry { reason, .. } => reasons.push(reason),
            _ => {}
        }
    }
    (completion, text, reasons)
}

#[tokio::test]
async fn a_thought_cut_off_is_begun_anew_with_room_for_it() {
    let server = Fussy::giving(vec![cut(&[thinks("Hm, ")], 2_048)], |_| None).await;
    let (completion, _, reasons) = overheard(&server, None).await;
    assert_eq!(text_of(&completion), "fine");
    assert_eq!(completion["usage"]["completion_tokens"], 2_048, "it is paid for");
    assert!(reasons.len() == 1 && reasons[0].contains("2048 tokens"), "{reasons:?}");
    let sent = server.sent();
    assert_eq!(limits(&sent), [None, Some(32_000)]);
    assert_eq!(sent[0]["messages"], sent[1]["messages"]);
    // Known from here on.
    server.answers(None, &step()).await;
    assert_eq!(server.sent()[2], sent[1]);
}

/// In as many pieces as it takes, and there is one answer in the end.
#[tokio::test]
async fn an_answer_cut_off_is_gone_on_with() {
    let pieces = vec![
        cut(&[says("One, two, "), says("thr")], 1_024),
        cut(&[says("three, four, "), says("five, ")], 1_024),
    ];
    let server = Fussy::giving(pieces, |_| None).await;
    let (completion, read, _) = overheard(&server, None).await;
    assert_eq!(text_of(&completion), "One, two, three, four, five, fine");
    assert_eq!(text_of(&completion), &read);
    let usage = &completion["usage"];
    assert_eq!([&usage["prompt_tokens"], &usage["completion_tokens"], &usage["total_tokens"]], [READ, 2_048, READ + 2_048]);
    let sent = server.sent();
    assert_eq!(limits(&sent), [None, Some(32_000), Some(32_000)]);
    let messages = sent[2]["messages"].as_array().expect("messages");
    assert_eq!(messages.len(), 4);
    assert_eq!(messages[2]["content"], "One, two, three, four, five, ");
}

/// What there is of an answer is not lost because the rest of it cannot be had.
#[tokio::test]
async fn an_answer_is_kept_when_the_rest_of_it_is_refused() {
    let begins = "One, two, three, ";
    for (status, words, full) in [
        (403, "Your credit is used up.", None),
        (400, "This model's maximum context length is 8192 tokens. However, your messages resulted in 9000 tokens. Please reduce the length of the messages.", Some(8_192)),
    ] {
        let server = Fussy::giving(vec![cut(&[says(begins)], 1_024)], move |body| {
            let goes_on = body["messages"].as_array().is_some_and(|all| all.len() > 2);
            goes_on.then(|| (status, openai(words)))
        })
        .await;
        let (completion, read, _) = overheard(&server, None).await;
        assert_eq!(text_of(&completion), begins, "{words}");
        assert_eq!(read, begins, "{words}");
        assert_eq!(completion["choices"][0]["finish_reason"], "length", "{words}");
        assert_eq!(completion["usage"]["completion_tokens"], 1_024, "{words}");
        // For a run that can make room.
        assert_eq!(completion["window_full"].as_u64(), full, "{words}");
    }

    // What came before the server went away for good belongs to it.
    let pieces = ["four, ", "five, ", "six, ", "seven, "].map(|piece| dropped(&[says(piece)]));
    let replies = std::iter::once(cut(&[says(begins)], 1_024)).chain(pieces).collect();
    let server = Fussy::giving(replies, |_| None).await;
    let (completion, read, _) = overheard(&server, None).await;
    assert_eq!(text_of(&completion), "One, two, three, four, five, six, seven, ");
    assert_eq!(text_of(&completion), &read);

    // Where there is no word of it, the failure is what there is to say.
    let server = Fussy::giving(vec![cut(&[thinks("Hm, ")], 2_048)], |body| {
        limit(body).map(|_| (403, openai("Your credit is used up.")))
    })
    .await;
    let error = server.asked(None, &step()).await.expect_err("refused");
    assert!(error.contains("credit is used up"), "{error}");
}

#[tokio::test]
async fn every_format_is_asked_for_more_room() {
    let begins = "The first half,";
    for format in ["anthropic", "openai-responses", "google"] {
        let cut = match format {
            "anthropic" => native(&[native_start(), native_text(begins), json!({
                "type": "message_delta", "delta": { "stop_reason": "max_tokens" }, "usage": { "output_tokens": 2_048 },
            })], 0),
            "google" => stream(&lines(&[json!({
                "candidates": [{ "content": { "role": "model", "parts": [{ "text": begins }] }, "finishReason": "MAX_TOKENS" }],
                "usageMetadata": { "promptTokenCount": READ, "candidatesTokenCount": 2_048, "totalTokenCount": READ + 2_048 },
            })]), 0),
            _ => stream(&lines(&[
                json!({ "type": "response.output_text.delta", "output_index": 0, "content_index": 0, "delta": begins }),
                json!({ "type": "response.incomplete", "response": {
                    "id": "r", "status": "incomplete", "incomplete_details": { "reason": "max_output_tokens" }, "output": [],
                    "usage": { "input_tokens": READ, "output_tokens": 2_048, "total_tokens": READ + 2_048 },
                } }),
            ]), 0),
        };
        let server = Fussy::giving(vec![cut], |_| None).await;
        let (completion, read, _) = overheard(&server, Some(format)).await;
        assert_eq!(text_of(&completion), "The first half, fine", "{format}");
        assert_eq!(text_of(&completion), &read, "{format}");
        assert_eq!(limit(&server.sent()[1]), Some(32_000), "{format}");
    }
}

/// Half a call is not carried out, and the ones before it are not made again.
#[tokio::test]
async fn a_call_cut_off_is_made_anew_and_whole_ones_are_kept() {
    let half = r#"{"path": "a.t"#;
    let server = Fussy::giving(vec![cut(&[calls(0, "a", half)], 2_048)], |_| None).await;
    let (completion, _, reasons) = overheard(&server, None).await;
    assert!(completion.pointer("/choices/0/message/tool_calls").is_none_or(Value::is_null), "{completion}");
    assert_eq!((limits(&server.sent()), reasons.len()), (vec![None, Some(32_000)], 1));

    let server = Fussy::giving(vec![cut(&[calls(0, "a", r#"{"path": "a.txt"}"#), calls(1, "b", half)], 2_048)], |_| None).await;
    let (completion, _, _) = overheard(&server, None).await;
    assert_eq!(completion["choices"][0]["finish_reason"], "length");
    assert_eq!(completion["choices"][0]["message"]["tool_calls"].as_array().map(Vec::len), Some(2));
    assert_eq!(limits(&server.sent()), [None]);
    // The step after it has room from the start.
    server.answers(None, &step()).await;
    assert_eq!(limit(&server.sent()[1]), Some(32_000));
}

/// More than the model writes, than its window has left, or than a server
/// takes at all: the reply is not lost over it.
#[tokio::test]
async fn room_a_server_does_not_have_is_given_up() {
    type Objects = fn(u64) -> Option<String>;
    type Limits = &'static [Option<u64>];
    let table: [(&str, Objects, Limits, Limits); 4] = [
        (
            "the model's own limit",
            |asked| (asked > 4_096).then(|| format!("max_tokens is too large: {asked}. This model supports at most 4096 completion tokens, whereas you provided {asked}.")),
            &[None, Some(32_000), Some(4_096)],
            &[Some(4_096)],
        ),
        (
            "a small window",
            |asked| (READ + asked > 16_384).then(|| format!("This model's maximum context length is 16384 tokens. However, you requested {} tokens ({READ} in the messages, {asked} in the completion). Please reduce the length of the messages or completion.", READ + asked)),
            &[None, Some(32_000), Some(8_000)],
            &[Some(8_000)],
        ),
        (
            "a window with little left",
            |asked| Some(format!("'max_tokens' or 'max_completion_tokens' is too large: {asked}. This model's maximum context length is 8192 tokens and your request has {READ} input tokens ({asked} > 8192 - {READ}).")),
            &[None, Some(32_000), Some(8_000), None],
            &[Some(8_000), None],
        ),
        (
            "no reason given",
            |_| Some("Bad request".to_string()),
            &[None, Some(32_000), Some(8_000), None],
            &[Some(8_000), None],
        ),
    ];
    for (who, objects, first, next) in table {
        let server = Fussy::giving(vec![cut(&[thinks("Hm, ")], 2_048)], move |body| {
            limit(body).and_then(objects).map(|said| (400, openai(&said)))
        })
        .await;
        server.answers(None, &step()).await;
        assert_eq!(limits(&server.sent()), first, "{who}");
        server.answers(None, &step()).await;
        assert_eq!(limits(&server.sent()[first.len()..]), next, "{who}");
    }
}

/// A reply is not held to less than its server gives by itself.
#[tokio::test]
async fn a_server_that_gives_much_by_itself_is_left_to_it() {
    let server = Fussy::giving(vec![cut(&[says("One, two, ")], 100_000)], |_| None).await;
    server.asked(None, &step()).await.expect("answered");
    server.answers(None, &step()).await;
    assert_eq!(limits(&server.sent()), [None, None]);

    let pieces = vec![cut(&[says("One, ")], 10_000), cut(&[says("two, ")], 10_000)];
    let server = Fussy::giving(pieces, |body| limit(body).map(|_| (400, openai("Bad request")))).await;
    let (completion, _, _) = overheard(&server, None).await;
    assert_eq!(text_of(&completion), "One, two, fine");
    server.answers(None, &step()).await;
    assert_eq!(limits(&server.sent()), [None, Some(32_000), None, None, None]);
}

/// Whatever its reply may take, such a conversation is refused. Asked again for
/// shorter ones, it was so three times over, and later replies were kept short
/// for it.
#[tokio::test]
async fn a_conversation_longer_than_its_window_is_refused_once() {
    let mut long = step();
    long["messages"][1]["content"] = json!("It said more. ".repeat(6_000));
    for format in [None, Some("anthropic")] {
        let server = Fussy::giving(vec![cut(&[thinks("Hm, ")], 2_048)], |body| {
            (body.to_string().len() > 80_000).then(|| {
                let asked = limit(body).unwrap_or_default();
                (400, openai(&format!("This model's maximum context length is 16384 tokens. However, you requested {} tokens (21000 in the messages, {asked} in the completion). Please reduce the length of the messages or completion.", 21_000 + asked)))
            })
        })
        .await;
        if format.is_none() {
            server.answers(format, &step()).await;
        }
        server.answers(format, &step()).await;
        let usual = limit(server.sent().last().expect("asked"));
        assert!(usual > Some(8_000), "{format:?}: {usual:?}");
        let asked = server.sent().len();
        let refusal = server.asked(format, &long).await.expect_err("it does not fit");
        assert!(refusal.contains("16384"), "{format:?}: {refusal}");
        assert_eq!(server.sent().len(), asked + 1, "{format:?}");
        server.answers(format, &step()).await;
        assert_eq!(limit(server.sent().last().expect("asked")), usual, "{format:?}");
    }
}

#[tokio::test]
async fn a_server_that_ends_every_reply_early_is_not_asked_forever() {
    let numbers = ["one, ", "two, ", "three, ", "four, ", "five, ", "six, ", "seven, ", "eight, ", "nine, ", "ten, "];
    let server = Fussy::giving(numbers.map(|n| cut(&[says(n)], 1_024)).to_vec(), |_| None).await;
    let (completion, read, _) = overheard(&server, None).await;
    assert_eq!(text_of(&completion), &numbers[..8].concat());
    assert_eq!(text_of(&completion), &read);
    assert_eq!(completion["choices"][0]["finish_reason"], "length");
    assert_eq!(completion["usage"]["completion_tokens"], 8 * 1_024);
    // The conversation is as long as it was, but it was paid for eight times.
    assert_eq!(completion["usage"]["prompt_tokens"], READ);
    assert_eq!(completion["usage"]["reread_tokens"], 7 * READ);
    assert_eq!(server.sent().len(), 8);

    // A thought would come to as much the next time.
    let server = Fussy::giving(vec![cut(&[thinks("Hm, ")], 2_048); 9], |_| None).await;
    let (completion, _, _) = overheard(&server, None).await;
    assert_eq!(completion["choices"][0]["finish_reason"], "length");
    assert_eq!(server.sent().len(), 2);
    overheard(&server, None).await;
    assert_eq!(server.sent().len(), 3);
}

/// Where a full window ends a reply, what was read and written comes to a round
/// number, and room is made elsewhere.
#[tokio::test]
async fn a_reply_that_ends_for_another_reason_is_left_as_it_is() {
    let said = |end: &str, count: Option<Value>| {
        let events = [vec![thinks("Hm, "), stops(end)], count.into_iter().collect()].concat();
        whole(&events)
    };
    let mut chosen = step();
    chosen["max_tokens"] = json!(2_048);
    for (who, body, reply) in [
        ("a limit somebody chose", chosen, said("length", Some(counted(READ, 2_048)))),
        ("a full window", step(), said("length", Some(counted(6_144, 2_048)))),
        ("no round number", step(), said("length", Some(counted(READ, 1_777)))),
        ("nothing is counted", step(), said("length", None)),
        ("it was done", step(), said("stop", Some(counted(READ, 2_048)))),
    ] {
        let server = Fussy::giving(vec![reply], |_| None).await;
        server.asked(None, &body).await.expect("answered");
        server.asked(None, &body).await.expect("answered");
        let sent = server.sent();
        assert_eq!(sent.len(), 2, "{who}");
        assert_eq!(sent[0], sent[1], "{who}");
    }
}
