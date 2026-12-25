//! Conversations that a server, or the chat template of its model, does not
//! take as they are: who speaks after whom, the ids of calls, pictures, and
//! calls of tools that are not offered any more.

use super::*;

const LETTERS: &str = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";

fn call(id: &str) -> Value {
    json!({ "id": id, "type": "function", "function": { "name": "read", "arguments": "{}" } })
}

fn result(id: &str) -> Value {
    json!({ "role": "tool", "tool_call_id": id, "content": format!("found by {id}") })
}

/// A run that read twice at once, and was then told something by the user.
fn steered() -> Value {
    let mut body = step();
    body["messages"].as_array_mut().expect("messages").extend([
        json!({ "role": "assistant", "content": "Let me look.", "tool_calls": [call("functions.read:0"), call("functions.read:1")] }),
        result("functions.read:0"),
        result("functions.read:1"),
        json!({ "role": "user", "content": "and the box?" }),
    ]);
    body
}

fn said(body: &Value) -> Vec<Value> {
    body["messages"].as_array().cloned().unwrap_or_default()
}

fn roles(body: &Value) -> Vec<String> {
    said(body).iter().map(|m| m["role"].as_str().unwrap_or_default().to_string()).collect()
}

/// Asked twice, refused `times` in all; what it took in the end.
async fn put_right(server: &Fussy, format: Option<&str>, body: &Value, times: usize) -> Value {
    server.answers(format, body).await;
    server.answers(format, body).await;
    let sent = server.sent();
    assert_eq!(sent.len(), times + 2, "{:?}", sent.iter().map(roles).collect::<Vec<_>>());
    sent.last().cloned().expect("a request")
}

/// The run always has a system message, so such a model answered nothing.
#[tokio::test]
async fn the_user_says_what_the_system_may_not() {
    for refusal in [
        "System role not supported",
        "Developer instruction is not enabled for models/gemma-3-27b-it",
        "Conversation roles must alternate user/assistant/user/assistant/...",
    ] {
        let server = Fussy::new(move |body| {
            roles(body).contains(&"system".to_string()).then(|| (400, openai(refusal)))
        })
        .await;
        let sent = put_right(&server, None, &step(), 1).await;
        assert_eq!(said(&sent), [json!({ "role": "user", "content": "Be brief.\n\nread it" })], "{refusal}");
    }
}

/// What the user, or the run itself, says between two steps.
#[tokio::test]
async fn a_word_after_a_result_gets_an_answer_in_between() {
    for refusal in [
        "Unexpected role 'user' after role 'tool'",
        "After the optional system message, conversation roles must alternate user and assistant roles except for tool calls and results.",
    ] {
        let server = Fussy::new(move |body| {
            let after = roles(body).windows(2).any(|two| two == ["tool", "user"]);
            after.then(|| (400, openai(refusal)))
        })
        .await;
        let sent = put_right(&server, None, &steered(), 1).await;
        let kept = ["system", "user", "assistant", "tool", "tool", "assistant", "user"];
        assert_eq!(roles(&sent), kept, "{refusal}");
    }
}

#[tokio::test]
async fn two_words_in_a_row_become_one() {
    let refusal = "house-model does not support successive user or assistant messages (messages[1] and messages[2] in your input). You should interleave the user/assistant messages in the message sequence.";
    let server = Fussy::new(move |body| {
        let twice = roles(body).windows(2).any(|two| two == ["user", "user"]);
        twice.then(|| (400, openai(refusal)))
    })
    .await;
    let mut body = steered();
    body["messages"].as_array_mut().expect("messages").push(json!({ "role": "user", "content": "go on" }));
    let sent = put_right(&server, None, &body, 1).await;
    assert_eq!(said(&sent).last(), Some(&json!({ "role": "user", "content": "and the box?\n\ngo on" })));
    assert_eq!(roles(&sent), roles(&steered()));
}

/// The template of a model that was not made for tools.
#[tokio::test]
async fn a_model_without_a_place_for_calls_is_told_of_them() {
    let refusal = "After the optional system message, conversation roles must alternate user/assistant/user/assistant/...";
    let server = Fussy::new(move |body| {
        let turns: Vec<String> = roles(body).into_iter().skip(1).collect();
        let theirs = |(at, role): (usize, &String)| role == ["user", "assistant"][at % 2];
        (!turns.iter().enumerate().all(theirs)).then(|| (400, openai(refusal)))
    })
    .await;
    // Its turns are put right first: most of these templates do know calls.
    let sent = put_right(&server, None, &steered(), 2).await;
    let told = said(&sent);
    assert_eq!(roles(&sent), ["system", "user", "assistant", "user"]);
    assert_eq!(told[2]["content"], "Let me look.");
    let words = told[3]["content"].as_str().expect("text");
    for part in ["[read({}) returned]\nfound by functions.read:0", "found by functions.read:1", "and the box?"] {
        assert!(words.contains(part), "{words}");
    }
    // In one message with the request, the results read like a part of it, and
    // the model made the same calls again.
    let mut silent = steered();
    silent["messages"][2]["content"] = Value::Null;
    server.answers(None, &silent).await;
    let sent = server.sent().pop().expect("a request");
    assert_eq!(roles(&sent), ["system", "user", "assistant", "user"]);
    assert_eq!(said(&sent)[2]["content"], "…");
}

#[tokio::test]
async fn words_and_calls_go_in_messages_of_their_own() {
    let refusal = "Assistant message must have either content or tool_calls, but not both.";
    let server = Fussy::new(move |body| {
        let both = |m: &Value| m["tool_calls"].is_array() && m["content"].as_str().is_some_and(|c| !c.is_empty());
        said(body).iter().any(both).then(|| (400, openai(refusal)))
    })
    .await;
    let sent = put_right(&server, None, &steered(), 1).await;
    assert_eq!(roles(&sent), ["system", "user", "assistant", "assistant", "tool", "tool", "user"]);
    assert_eq!(said(&sent)[2]["content"], "Let me look.");
}

/// Llama 3's template.
#[tokio::test]
async fn calls_made_at_once_are_told_one_by_one() {
    let refusal = "This model only supports single tool-calls at once!";
    let server = Fussy::new(move |body| {
        let several = |m: &Value| m["tool_calls"].as_array().is_some_and(|calls| calls.len() > 1);
        said(body).iter().any(several).then(|| (500, openai(refusal)))
    })
    .await;
    let sent = put_right(&server, None, &steered(), 1).await;
    assert_eq!(roles(&sent), ["system", "user", "assistant", "tool", "assistant", "tool", "user"]);
    let told = said(&sent);
    for (at, id) in [(2, "functions.read:0"), (4, "functions.read:1")] {
        assert_eq!(told[at]["tool_calls"][0]["id"], id);
        assert_eq!(told[at + 1]["tool_call_id"], id);
    }
}

/// Every id in a request, those of the calls and those of the results.
fn ids(body: &Value) -> (Vec<String>, Vec<String>) {
    let (mut calls, mut results) = (Vec::new(), Vec::new());
    for message in said(body) {
        let id = |value: &Value| value.as_str().unwrap_or_default().to_string();
        calls.extend(message["tool_calls"].as_array().into_iter().flatten().map(|call| id(&call["id"])));
        results.extend(message.get("tool_call_id").map(id));
        for block in message["content"].as_array().into_iter().flatten() {
            calls.extend(block.get("id").map(id));
            results.extend(block.get("tool_use_id").map(id));
        }
    }
    (calls, results)
}

/// A run that another model began. Each server takes back only ids of its kind.
#[tokio::test]
async fn calls_go_by_ids_the_server_takes() {
    type Taken = fn(&str) -> bool;
    let nine: Taken = |id| id.len() == 9 && id.chars().all(|c| LETTERS.contains(c));
    let cases: [(Option<&str>, &str, Taken); 5] = [
        (None, "Tool call id was functions.read:0 but must be a-z, A-Z, 0-9, with a length of 9.", nine),
        (None, "Error: Jinja Exception: Tool call IDs should be alphanumeric strings with length 9!", nine),
        (None, "Tool call IDs should be alphanumeric strings with length >= 9!", nine),
        (None, "Invalid 'messages[2].tool_calls[0].id': string too long. Expected a string with maximum length 12, but got a string with length 16 instead.", |id| id.len() <= 12),
        (Some("anthropic"), "messages.1.content.1.tool_use.id: String should match pattern '^[a-zA-Z0-9_-]+$'", |id| {
            id.chars().all(|c| LETTERS.contains(c) || "_-".contains(c))
        }),
    ];
    for (format, refusal, taken) in cases {
        let server = Fussy::new(move |body| {
            let (calls, results) = ids(body);
            let right = calls.iter().chain(&results).all(|id| taken(id));
            (!right).then(|| (400, openai(refusal)))
        })
        .await;
        let sent = put_right(&server, format, &steered(), 1).await;
        let (calls, results) = ids(&sent);
        assert_eq!(calls, results, "{refusal}");
        assert!(calls.len() == 2 && calls[0] != calls[1], "{refusal}: {calls:?}");
    }
}

/// As runs were stored before calls were told apart.
#[tokio::test]
async fn an_id_that_was_used_twice_is_used_once() {
    let server = Fussy::new(|body| {
        let (calls, _) = ids(body);
        let once = calls.iter().collect::<std::collections::HashSet<_>>().len() == calls.len();
        (!once).then(|| (400, openai("messages.3.content.0: `tool_use` ids must be unique")))
    })
    .await;
    let mut body = step();
    for _ in 0..2 {
        body["messages"].as_array_mut().expect("messages").extend([
            json!({ "role": "assistant", "content": "", "tool_calls": [call("call_0")] }),
            result("call_0"),
        ]);
    }
    let (calls, results) = ids(&put_right(&server, None, &body, 1).await);
    assert_eq!(calls, results);
}

fn picture(name: &str) -> Value {
    json!({ "type": "image_url", "image_url": { "url": format!("data:image/png;base64,{name}") } })
}

/// A run that was shown three pictures, the second by a tool.
fn seen() -> Value {
    let mut body = step();
    body["messages"] = json!([
        { "role": "system", "content": "Be brief." },
        { "role": "user", "content": [{ "type": "text", "text": "what is it?" }, picture("AAAA")] },
        { "role": "assistant", "content": "", "tool_calls": [call("call_0")] },
        { "role": "tool", "tool_call_id": "call_0", "content": [{ "type": "text", "text": "a page" }, picture("BBBB")] },
        { "role": "user", "content": [{ "type": "text", "text": "and this?" }, picture("CCCC")] },
    ]);
    body
}

fn pictures(body: &Value) -> usize {
    ["AAAA", "BBBB", "CCCC"].iter().filter(|name| body.to_string().contains(*name)).count()
}

/// One picture had every later step refused as well.
#[tokio::test]
async fn a_model_that_sees_nothing_is_told_there_was_a_picture() {
    let wordings = [
        "No endpoints found that support image input",
        "image input is not supported - hint: if this is unexpected, you may need to provide the mmproj",
        "Invalid content type. image_url is only supported by certain models.",
        "Failed to deserialize the JSON body into the target type: messages[3]: unknown variant `image_url`, expected `text`",
        "This model does not support image inputs.",
        "Model does not support images. Please use a model that does.",
        "google/gemma-3-1b-it is not a multimodal model",
        "At most 0 image(s) may be provided in one request.",
        "this model is missing data required for image input",
        "'messages.1' : for 'role:user' the following must be satisfied[('messages.1.content' : value must be a string)]",
        "messages.1.content: Input should be a valid string",
    ];
    for format in [None, Some("anthropic"), Some("openai-responses"), Some("google")] {
        for refusal in wordings {
            let server =
                Fussy::new(move |body| (pictures(body) > 0).then(|| (404, openai(refusal)))).await;
            let sent = put_right(&server, format, &seen(), 1).await.to_string();
            for words in ["what is it?", "a page", "and this?"] {
                assert!(sent.contains(words), "{format:?} {refusal}: {sent}");
            }
            assert!(sent.contains("does not accept image input"), "{format:?} {refusal}");
        }
    }
}

#[tokio::test]
async fn only_the_newest_pictures_go_where_few_are_taken() {
    let server = Fussy::new(|body| {
        let refusal = "At most 1 image(s) may be provided in one request.";
        (pictures(body) > 1).then(|| (400, openai(refusal)))
    })
    .await;
    let sent = put_right(&server, None, &seen(), 1).await.to_string();
    assert!(sent.contains("CCCC") && !sent.contains("AAAA") && !sent.contains("BBBB"), "{sent}");
}

/// The names of the tools a request offers.
fn offered(body: &Value) -> Vec<String> {
    let tools = body["tools"].as_array().into_iter().flatten();
    tools.filter_map(|tool| tool.pointer("/function/name").or(tool.get("name"))?.as_str()).map(str::to_string).collect()
}

/// What LiteLLM says for the models it runs on Bedrock.
fn for_bedrock(body: &Value) -> Refusal {
    let refusal = if body["tool_choice"] == "none" {
        "litellm.UnsupportedParamsError: Bedrock doesn't support tool_choice=none. To drop it from the call, set `litellm.drop_params = True."
    } else if !ids(body).0.is_empty() && offered(body).is_empty() {
        "litellm.UnsupportedParamsError: Bedrock doesn't support tool calling without `tools=` param specified. Pass `tools=` param OR set `litellm.modify_params = True` // `litellm_settings::modify_params: True` to add dummy tool to the request."
    } else {
        return None;
    };
    Some((400, openai(refusal)))
}

/// The summary of a run, and the message that closes it, may not call tools.
#[tokio::test]
async fn a_gateway_that_wants_the_tools_of_past_calls_gets_them() {
    let mut without = steered();
    without.as_object_mut().expect("a body").retain(|key, _| key != "tools" && key != "tool_choice");
    let server = Fussy::new(for_bedrock).await;
    let sent = put_right(&server, None, &without, 2).await;
    assert_eq!(offered(&sent), ["read"]);
    assert_eq!(ids(&sent).0.len(), 2);

    let mut closing = steered();
    closing["tool_choice"] = json!("none");
    let server = Fussy::new(for_bedrock).await;
    let sent = put_right(&server, None, &closing, 1).await;
    assert_eq!(offered(&sent), ["read"]);
}

/// Groq reads the calls of a conversation as it does those of a reply. An MCP
/// server that is gone since had every run that ever used it refused.
#[tokio::test]
async fn a_tool_that_is_gone_is_still_named_where_it_was_called() {
    let server = Fussy::new(|body| {
        let calls = said(body);
        let calls = calls.iter().flat_map(|m| m["tool_calls"].as_array().into_iter().flatten());
        let names = calls.filter_map(|call| call["function"]["name"].as_str().map(str::to_string));
        let missing = names.into_iter().find(|name| !offered(body).contains(name))?;
        Some((400, openai(&format!(
            "tool call validation failed: attempted to call tool '{missing}' which was not in request.tools"
        ))))
    })
    .await;
    let mut body = steered();
    body["tools"][0]["function"]["name"] = json!("look");
    let sent = put_right(&server, None, &body, 1).await;
    assert_eq!(offered(&sent), ["look", "read"]);
    assert_eq!(sent["tool_choice"], "auto");
}

/// The user's own words in a refusal change nothing.
#[tokio::test]
async fn a_conversation_about_all_this_stays_as_it_is() {
    let server = Fussy::new(|body| {
        let words = "system role not supported, unexpected role 'user' after role 'tool', does not support image input";
        let quoted = json!({ "detail": [{ "loc": ["body", "temperature"], "msg": "Extra inputs are not permitted", "input": words }] });
        body.get("temperature").map(|_| (422, quoted))
    })
    .await;
    let sent = put_right(&server, None, &seen(), 1).await;
    assert_eq!(pictures(&sent), 3);
    assert_eq!(roles(&sent)[0], "system");
}
