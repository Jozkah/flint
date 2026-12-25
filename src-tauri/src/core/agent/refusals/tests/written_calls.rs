//! Calls a model wrote out in its answer, because its server has no parser for
//! them or was not told of the tool. To the run such a reply was a finished
//! answer. The app is held to the same cases
//! (`web-app/src/lib/textToolCalls.fixtures.json`).

use super::*;
use crate::core::agent::upstream::extract_tool_calls;

#[derive(serde::Deserialize)]
struct Case {
    name: String,
    text: String,
    #[serde(default)]
    calls: Vec<Value>,
}

#[derive(serde::Deserialize)]
struct Cases {
    run: Vec<Case>,
    refuse: Vec<Case>,
    leave: Vec<Case>,
}

fn cases() -> Cases {
    let list = include_str!("../../../../../../web-app/src/lib/textToolCalls.fixtures.json");
    serde_json::from_str(list).expect("the cases")
}

/// A step that offers `tool`.
fn offers(tool: &str) -> Value {
    let mut body = step();
    body["tools"][0]["function"]["name"] = json!(tool);
    body["tools"][0]["function"]["parameters"] =
        json!({ "type": "object", "properties": { "q": { "type": "string" } } });
    body
}

type Events = mpsc::UnboundedReceiver<StreamEvent>;

/// What comes of `replies`, and what is told of them on the way.
async fn heard(replies: Vec<String>, format: Option<&str>, body: &Value) -> (Result<Value, String>, Events) {
    let server = Fussy::giving(replies, |_| None).await;
    let (tx, rx) = mpsc::unbounded_channel();
    (server.asked_aloud(format, body, &tx).await, rx)
}

/// The completion a reply comes to, and what was shown of it on the way.
async fn read(reply: String, format: Option<&str>, body: &Value) -> (Value, String) {
    let (completion, events) = heard(vec![reply], format, body).await;
    (completion.expect("a reply"), told(events))
}

fn in_one_piece(text: &str) -> String {
    whole(&[says(text), stops("stop")])
}

fn letter_by_letter(text: &str) -> String {
    let mut events: Vec<Value> = text.chars().map(|letter| says(&letter.to_string())).collect();
    events.push(stops("stop"));
    whole(&events)
}

/// The calls of a reply the way the cases have them: arguments nobody can read
/// are the words the model wrote.
fn made(completion: &Value) -> Vec<Value> {
    let made = extract_tool_calls(completion).into_iter().map(|call| {
        let written = call["function"]["arguments"].as_str().expect("arguments").to_string();
        let args = serde_json::from_str(&written).unwrap_or(Value::String(written));
        json!({ "name": call["function"]["name"], "args": args })
    });
    made.collect()
}

fn ended(completion: &Value) -> &Value {
    &completion["choices"][0]["finish_reason"]
}

const CALL: &str = r#"[TOOL_CALLS]look[ARGS]{"q": "x"}"#;

/// One that cannot be carried out is made as well: the run tells the model why.
#[tokio::test]
async fn a_call_written_out_is_made() {
    let Cases { run, refuse, .. } = cases();
    for Case { name, text, calls } in run.iter().chain(&refuse) {
        for reply in [in_one_piece(text), letter_by_letter(text)] {
            let (completion, shown) = read(reply, None, &offers("look")).await;
            assert_eq!(made(&completion), *calls, "{name}");
            assert_eq!(ended(&completion), "tool_calls", "{name}");
            assert_eq!(text_of(&completion).as_str().unwrap_or_default(), "", "{name}");
            assert_eq!(shown, "", "{name}");
        }
    }
}

#[tokio::test]
async fn an_answer_that_shows_a_call_is_left_as_it_is() {
    for Case { name, text, .. } in cases().leave {
        for reply in [in_one_piece(&text), letter_by_letter(&text)] {
            let (completion, shown) = read(reply, None, &offers("look")).await;
            assert_eq!(made(&completion), [] as [Value; 0], "{name}");
            assert_eq!((ended(&completion), text_of(&completion)), (&json!("stop"), &json!(text)), "{name}");
            assert_eq!(shown, text, "{name}");
        }
    }
}

/// JSON holds an answer back only where it begins with it, and a call in code not at all.
#[tokio::test]
async fn an_answer_is_shown_as_it_comes() {
    for answer in [
        r#"So it is {"name": "look", "arguments": {"q": "x"}}"#,
        r#"Write `<tool_call>{"name": "look", "arguments": {"q": "x"}}</tool_call>`!"#,
    ] {
        let (_, mut events) = heard(vec![letter_by_letter(answer)], None, &offers("look")).await;
        let pieces: Vec<String> = std::iter::from_fn(|| events.try_recv().ok())
            .filter_map(|event| if let StreamEvent::Token { text } = event { Some(text) } else { None })
            .collect();
        assert_eq!(pieces.concat(), answer);
        // Word by word, to the very end.
        assert!(pieces.last().is_some_and(|last| last.len() < 3), "{pieces:?}");
    }
}

/// A block that shows a call is closed after it. Where nothing follows the call,
/// the model forgot to close the one before.
#[tokio::test]
async fn a_call_is_made_after_code_and_after_one_that_was_shown() {
    let real = r#"<tool_call>{"name": "look", "arguments": {"q": "x"}}</tool_call>"#;
    let example = real.replace("\"x\"", "\"for show\"");
    for words in [
        "So:\n```js\nlook()\n\n".to_string(),
        format!("So:\n```\n{example}\n```\nNow:\n"),
        format!("Like `{example}`. Now: "),
    ] {
        let text = format!("{words}{real}");
        for reply in [in_one_piece(&text), letter_by_letter(&text)] {
            let (completion, shown) = read(reply, None, &offers("look")).await;
            assert_eq!(made(&completion), [json!({ "name": "look", "args": { "q": "x" } })], "{words}");
            assert_eq!((text_of(&completion), &shown), (&json!(words.trim()), &words));
        }
    }
    // One to a tool that is not there may as well be shown.
    let text = format!("So:\n```\n{}", real.replace("look", "peek"));
    let (completion, shown) = read(letter_by_letter(&text), None, &offers("look")).await;
    assert_eq!((made(&completion).len(), shown), (0, text));
}

#[tokio::test]
async fn the_words_around_a_call_stay() {
    let hermes = r#"<tool_call>{"name": "look", "arguments": {"q": "x"}}</tool_call>"#;
    for (text, kept, seen) in [
        (format!("Let me see. {CALL}"), "Let me see.", "Let me see. "),
        (format!("Let me see. {hermes}\nThat should do."), "Let me see. \nThat should do.", "Let me see. That should do."),
    ] {
        for reply in [in_one_piece(&text), letter_by_letter(&text)] {
            let (completion, shown) = read(reply, None, &offers("look")).await;
            assert_eq!(made(&completion), [json!({ "name": "look", "args": { "q": "x" } })]);
            assert_eq!((text_of(&completion), shown.as_str()), (&json!(kept), seen));
        }
    }
}

/// Some servers take a call for a part of the thoughts before it.
#[tokio::test]
async fn a_call_that_ends_the_thoughts_of_a_reply_without_words_is_made() {
    let elsewhere = CALL.replace("look", "peek");
    let thinks_and = |thought: &str, more: &[Value]| {
        let end = [stops("stop")];
        whole(&[&[thinks(thought)], more, &end].concat())
    };
    for (reply, calls) in [
        (thinks_and(&format!("I need to look. {CALL}"), &[]), 1),
        (in_one_piece(&format!("<think>I need to look.</think>\n{CALL}")), 1),
        (in_one_piece(&format!("<think>I need to look. {CALL}</think>")), 1),
        // A thought: more follows, the tool is not there, or there is an answer.
        (thinks_and(&format!("{CALL} would work, but no."), &[]), 0),
        (thinks_and(&elsewhere, &[]), 0),
        (thinks_and(CALL, &[says("It is blue.")]), 0),
        (in_one_piece(&format!("<think>{CALL}</think>It is blue.")), 0),
        (in_one_piece(&format!("{CALL} would do.</think>It is blue.")), 0),
    ] {
        let (completion, shown) = read(reply.clone(), None, &offers("look")).await;
        assert_eq!(made(&completion).len(), calls, "{reply}");
        if calls == 0 {
            assert_eq!(ended(&completion), "stop");
            assert_eq!(text_of(&completion).as_str().unwrap_or_default(), shown, "{reply}");
        }
    }
}

/// In the protocols of Claude and OpenAI as well, where others speak them.
#[tokio::test]
async fn a_call_is_read_in_every_format() {
    let claude = native(&[native_start(), native_text(CALL), native_end()], 0);
    let responses = stream(
        &lines(&[
            json!({ "type": "response.output_text.delta", "output_index": 0, "content_index": 0, "delta": CALL }),
            json!({ "type": "response.completed", "response": { "id": "r", "status": "completed", "output": [] } }),
        ]),
        0,
    );
    for (format, reply) in [("anthropic", claude), ("openai-responses", responses)] {
        let (completion, shown) = read(reply, Some(format), &offers("look")).await;
        assert_eq!(made(&completion), [json!({ "name": "look", "args": { "q": "x" } })], "{format}");
        assert_eq!(shown, "", "{format}");
    }
}

/// The model knows the tool by the name it went out under, and the run the call
/// by an id of its own.
#[tokio::test]
async fn a_call_goes_by_its_own_name_and_id() {
    let mut body = offers("files.look");
    body["messages"].as_array_mut().expect("messages").extend([
        json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": "call_0", "type": "function", "function": { "name": "files.look", "arguments": "{}" } }] }),
        json!({ "role": "tool", "tool_call_id": "call_0", "content": "found" }),
    ]);
    let twice = [CALL, CALL].concat().replace("look", "files_look");
    let (completion, _) = read(in_one_piece(&twice), None, &body).await;
    let calls = extract_tool_calls(&completion);
    let named: Vec<_> = calls.iter().map(|call| (&call["function"]["name"], &call["id"])).collect();
    assert_eq!(named, [(&json!("files.look"), &json!("call_text_1_0")), (&json!("files.look"), &json!("call_text_1_1"))]);
}

/// A server that reads the calls of its model has read them all.
#[tokio::test]
async fn text_beside_a_real_call_is_text() {
    let made_too = json!({ "choices": [{ "delta": { "tool_calls": [{
        "index": 0, "id": "own", "type": "function",
        "function": { "name": "look", "arguments": "{\"q\":\"y\"}" },
    }] } }] });
    let reply = whole(&[says(CALL), made_too, stops("tool_calls")]);
    let (completion, mut events) = heard(vec![reply], None, &offers("look")).await;
    let completion = completion.expect("a reply");
    assert_eq!(made(&completion), [json!({ "name": "look", "args": { "q": "y" } })]);
    assert_eq!(text_of(&completion), CALL);
    // Shown where it stands, before the call.
    assert!(matches!(events.try_recv(), Ok(StreamEvent::Token { text }) if text == CALL));
    assert_eq!(told(events), "");
}

/// The run is to know that the last of them may not be whole.
#[tokio::test]
async fn a_reply_that_reached_its_limit_still_says_so() {
    let reply = whole(&[says(&CALL[..CALL.len() - 3]), stops("length")]);
    let (completion, _) = read(reply, None, &offers("look")).await;
    assert_eq!(made(&completion), [json!({ "name": "look", "args": "{\"q\": \"" })]);
    assert_eq!(ended(&completion), "length");
}

/// No tools, no calls: a summary or a title may quote one.
#[tokio::test]
async fn a_request_without_tools_gets_what_was_written() {
    let body = without(&without(&step(), "tools"), "tool_choice");
    let (completion, shown) = read(in_one_piece(CALL), None, &body).await;
    assert_eq!((text_of(&completion), shown.as_str()), (&json!(CALL), CALL));
}

/// The connection dropped in the middle of the call.
#[tokio::test]
async fn a_call_is_whole_again_after_a_reply_that_broke_off() {
    let (cut, rest) = CALL.split_at(CALL.len() - 4);
    let replies = vec![dropped(&[says("On it. "), says(cut)]), whole(&[says(rest), stops("stop")])];
    let (completion, events) = heard(replies, None, &offers("look")).await;
    let completion = completion.expect("a reply");
    assert_eq!(made(&completion), [json!({ "name": "look", "args": { "q": "x" } })]);
    assert_eq!((text_of(&completion), told(events).as_str()), (&json!("On it."), "On it. "));
}

#[tokio::test]
async fn half_a_call_is_shown_where_the_rest_never_comes() {
    let half = dropped(&[says("[TOOL_CALLS]look[ARGS]{ ")]);
    let (completion, events) = heard(vec![half; 4], None, &offers("look")).await;
    completion.expect_err("it never finished");
    let shown = told(events);
    assert!(shown.starts_with("[TOOL_CALLS]look[ARGS]{"), "{shown}");
}

/// It named a call when the connection dropped, and was thought anew.
#[tokio::test]
async fn nothing_is_kept_of_a_thought_that_broke_off() {
    let replies = vec![dropped(&[says("<think>Perhaps <tool_call> or ")]), in_one_piece("It is blue.")];
    let (completion, events) = heard(replies, None, &offers("look")).await;
    assert_eq!(text_of(&completion.expect("a reply")), "It is blue.");
    assert_eq!(told(events), "<think>Perhaps It is blue.");
}
