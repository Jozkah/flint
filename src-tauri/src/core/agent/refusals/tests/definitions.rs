//! One tool a server cannot read is enough for it to refuse the whole request,
//! and MCP servers name and describe their tools as they like.

use super::signatures::with_results;
use super::*;

fn tool(name: &str, properties: Value) -> Value {
    json!({ "type": "function", "function": {
        "name": name, "description": "Does something.",
        "parameters": { "type": "object", "properties": properties },
    } })
}

fn offering(tools: Vec<Value>) -> Value {
    let mut body = step();
    body["tools"] = json!(tools);
    body
}

/// The tools in a request, in whichever format.
fn tools_in(body: &Value) -> Vec<Value> {
    let tools = body.pointer("/tools/0/functionDeclarations").unwrap_or(&body["tools"]);
    let tools = tools.as_array().cloned().unwrap_or_default();
    tools.into_iter().map(|tool| tool.get("function").cloned().unwrap_or(tool)).collect()
}

fn schema_of(tool: &Value) -> &Value {
    let keys = ["parameters", "parametersJsonSchema", "input_schema"];
    keys.iter().find_map(|key| tool.get(key)).expect("a schema")
}

fn names_in(body: &Value) -> Vec<String> {
    tools_in(body).iter().map(|tool| tool["name"].as_str().expect("a name").to_string()).collect()
}

/// Which of the tools `has` something.
fn place(body: &Value, has: impl Fn(&Value) -> bool) -> Option<usize> {
    tools_in(body).iter().position(has)
}

#[tokio::test]
async fn tools_are_described_the_way_every_service_reads() {
    let odd = json!({
        "anyOf": [{ "$ref": "#/$defs/One" }],
        "$defs": { "One": { "properties": { "rows": { "type": "list" } }, "required": ["rows"] } },
    });
    for format in [None, Some("anthropic"), Some("openai-responses"), Some("google")] {
        let server = Fussy::new(|_| None).await;
        let mut body = offering(vec![tool("odd", json!({}))]);
        body["tools"][0]["function"]["parameters"] = odd.clone();
        server.answers(format, &body).await;
        let sent = tools_in(&server.sent()[0]);
        let schema = schema_of(&sent[0]);
        assert_eq!(schema["type"], "object", "{format:?}");
        assert_eq!(schema["properties"], json!({ "rows": { "type": "array", "items": {} } }), "{format:?}");
        assert_eq!(schema["required"], json!(["rows"]), "{format:?}");
        assert!(schema.get("anyOf").is_none(), "{format:?}");
    }
}

/// Google's `parameters` know neither references nor a list of types.
#[tokio::test]
async fn gemini_gets_a_json_schema_as_one() {
    let server = Fussy::new(|_| None).await;
    server.answers(Some("google"), &step()).await;
    let sent = &tools_in(&server.sent()[0])[0];
    assert!(sent.get("parameters").is_none());
    assert_eq!(sent["parametersJsonSchema"]["required"], json!(["path"]));
}

/// Servers that take only what they know refuse a request over it.
#[tokio::test]
async fn nothing_is_said_of_a_strictness_nobody_asked_for() {
    let server = Fussy::new(|_| None).await;
    server.answers(None, &step()).await;
    assert!(tools_in(&server.sent()[0])[0].get("strict").is_none());
}

/// An MCP server names its tools as it likes. One such name had every request
/// refused that the tool was offered in.
#[tokio::test]
async fn a_name_that_not_every_service_takes_is_changed_on_the_way() {
    let called = |name: &str| json!({ "index": 0, "id": "call_0", "function": { "name": name, "arguments": "{}" } });
    let calls: [(Option<&str>, String); 2] = [
        (None, whole(&[json!({ "choices": [{ "delta": { "tool_calls": [called("files_read")] } }] }), stops("tool_calls")])),
        (Some("google"), stream(&lines(&[json!({ "candidates": [{
            "content": { "role": "model", "parts": [{ "functionCall": { "name": "files_read", "args": {} } }] }, "finishReason": "STOP",
        }] })]), 0)),
    ];
    for (format, reply) in calls {
        let server = Fussy::giving(vec![reply.clone(), reply], |_| None).await;
        let mut body = offering(["files.read", "look"].map(|name| tool(name, json!({}))).to_vec());
        for _ in 0..2 {
            let (tx, mut rx) = mpsc::unbounded_channel();
            let completion = server.asked_aloud(format, &body, &tx).await.expect("a call");
            drop(tx);
            let call = completion["choices"][0]["message"]["tool_calls"][0].clone();
            // What the user allowed or denied goes by its own name.
            assert_eq!(call["function"]["name"], "files.read", "{format:?}");
            let mut told = Vec::new();
            while let Some(event) = rx.recv().await {
                if let StreamEvent::ToolCallStarted { id, name } = event {
                    told.push((json!(id), name));
                }
            }
            assert_eq!(told, [(call["id"].clone(), "files.read".to_string())], "{format:?}");
            with_results(&mut body, &completion);
        }
        server.answers(format, &body).await;
        let sent = server.sent();
        assert_eq!(names_in(&sent[2]), ["files_read", "look"], "{format:?}");
        assert!(!sent[2].to_string().contains("files.read"), "{format:?}");
        // And no two calls of the conversation by one id.
        let ids: std::collections::HashSet<String> = body["messages"].as_array().expect("messages").iter()
            .filter_map(|message| message.pointer("/tool_calls/0/id")).map(Value::to_string).collect();
        assert_eq!(ids.len(), 2, "{format:?}");
    }
}

type Words = fn(usize) -> Value;

#[tokio::test]
async fn a_tool_the_server_refuses_is_left_out_and_the_others_stay() {
    let told: [(Option<&str>, u16, Words); 12] = [
        (None, 400, |_| openai("Invalid schema for function 'broken': schema must have type 'object'.")),
        (None, 400, |at| openai(&format!("'tools.{at}.function.parameters.type' : value must be one of \"object\""))),
        (None, 400, |at| openai(&format!("[{{'type': 'value_error', 'loc': ('body', 'tools', {at}, 'function', 'parameters'), 'msg': 'no'}}]"))),
        (None, 400, |at| openai(&format!("Provider returned error: tools[{at}].function.parameters is not valid under any of the given schemas"))),
        (None, 400, |_| openai("Unable to submit request because `broken` functionDeclaration `parameters.data` schema specified other fields alongside any_of.")),
        // In another service's JSON.
        (None, 400, |_| json!({ "error": { "message": "Provider returned error", "code": 400, "metadata": {
            "raw": "{\"error\":{\"message\":\"\\nInvalid schema for function \\\"broken\\\": no\"}}", "provider_name": "OpenAI",
        } } })),
        // As a place in the request, with a part of it.
        (None, 422, |at| json!({ "detail": [{
            "type": "missing", "loc": ["body", "tools", at, "function", "parameters"], "msg": "Field required",
            "input": { "say": "tools[0] is not it" },
        }] })),
        // Gemini behind OpenAI's protocol counts them its own way.
        (None, 400, |at| openai(&format!("* GenerateContentRequest.tools[0].function_declarations[{at}].parameters.properties[a].any_of[0]: no"))),
        (Some("google"), 400, |at| openai(&format!("* GenerateContentRequest.tools[0].function_declarations[{at}].parameters.required[0]: property is not defined"))),
        (Some("anthropic"), 400, |at| claudes(&format!("tools.{at}.custom.input_schema: JSON schema is invalid. It must match JSON Schema draft 2020-12"))),
        (Some("openai-responses"), 400, |_| openai("Invalid schema for function 'broken': In context=(), object schema missing properties.")),
        (Some("openai-responses"), 400, |at| json!({ "error": { "message": "Invalid value: 'object'.", "type": "invalid_request_error", "param": format!("tools[{at}].parameters"), "code": "invalid_value" } })),
    ];
    for (format, status, words) in told {
        let refusal = words(1).to_string();
        let server = Fussy::new(move |body| {
            place(body, |tool| tool["name"] == "broken").map(|at| (status, words(at)))
        })
        .await;
        let body = offering(["aaa", "broken", "look"].map(|name| tool(name, json!({}))).to_vec());
        server.answers(format, &body).await;
        // Known from here on.
        server.answers(format, &body).await;
        let sent = server.sent();
        assert_eq!(sent.len(), 3, "{refusal}");
        assert_eq!(names_in(&sent[2]), ["aaa", "look"], "{refusal}");
    }
}

#[tokio::test]
async fn a_request_whose_only_tool_is_refused_goes_without_tools() {
    let server = Fussy::new(|body| {
        place(body, |_| true).map(|_| (400, openai("Invalid schema for function 'broken': no")))
    })
    .await;
    server.answers(None, &offering(vec![tool("broken", json!({}))])).await;
    let sent = &server.sent()[1];
    assert_eq!([sent.get("tools"), sent.get("tool_choice")], [None, None]);
}

/// Mended by its server, it is offered again.
#[tokio::test]
async fn a_tool_that_is_described_another_way_is_offered_again() {
    let server = Fussy::new(|body| {
        let at = place(body, |tool| tool["description"] == "Does something.")?;
        Some((400, openai(&format!("tools[{at}].function.parameters: no"))))
    })
    .await;
    let mut body = offering(vec![tool("broken", json!({}))]);
    server.answers(None, &body).await;
    body["tools"][0]["function"]["description"] = json!("Mended.");
    server.answers(None, &body).await;
    assert_eq!(names_in(&server.sent()[2]), ["broken"]);
}

/// Said of one tool, true of all: they are put right, not left out one by one.
#[tokio::test]
async fn what_one_refusal_says_of_every_tool_is_put_right_in_all_of_them() {
    let text = json!({ "type": "string" });
    let state = json!({ "type": "string", "enum": ["", "open"] });
    type Rule = (Option<&'static str>, Value, fn(&Value) -> bool, Words, Value);
    let rules: Vec<Rule> = vec![
        (
            Some("anthropic"),
            json!({ "$.xgafv": text, "id": text }),
            |tool| schema_of(tool)["properties"].get("$.xgafv").is_some(),
            |at| claudes(&format!("tools.{at}.custom.input_schema.properties: Property keys should match pattern '^[a-zA-Z0-9_.-]{{1,64}}$'")),
            json!({ "id": text }),
        ),
        // With an escape in it, which JSON doubles.
        (
            Some("anthropic"),
            json!({ "$x": text, "ok.1": text }),
            |tool| schema_of(tool)["properties"].get("$x").is_some(),
            |at| claudes(&format!("tools.{at}.custom.input_schema.properties: Property keys should match pattern '^[\\w.-]{{1,64}}$'")),
            json!({ "ok.1": text }),
        ),
        (
            Some("google"),
            json!({ "url": { "type": "string", "format": "uri" } }),
            |tool| tool.to_string().contains("\"format\""),
            |at| openai(&format!("* GenerateContentRequest.tools[0].function_declarations[{at}].parameters.properties[url].format: only 'enum' and 'date-time' are supported for STRING type")),
            json!({ "url": text }),
        ),
        (
            Some("google"),
            json!({ "state": state }),
            |tool| tool.to_string().contains("\"\""),
            |at| openai(&format!("* GenerateContentRequest.tools[0].function_declarations[{at}].parameters.properties[state].enum[0]: cannot be empty")),
            json!({ "state": { "type": "string", "enum": ["open"] } }),
        ),
        (
            Some("google"),
            json!({ "rows": { "type": "array" }, "any": {} }),
            |tool| tool.to_string().contains("{}"),
            |at| openai(&format!("* GenerateContentRequest.tools[0].function_declarations[{at}].parameters.properties[rows].items: missing field.")),
            json!({ "rows": { "type": "array", "items": text }, "any": text }),
        ),
        // One argument is called like the keyword, and stays.
        (
            None,
            json!({ "ids": { "type": "array", "items": text, "uniqueItems": true }, "uniqueItems": { "type": "boolean" } }),
            |tool| schema_of(tool)["properties"]["ids"].get("uniqueItems").is_some(),
            |at| openai(&format!("Invalid JSON payload received. Unknown name \"uniqueItems\" at 'tools[0].function_declarations[{at}].parameters.properties[0].value': Cannot find field.")),
            json!({ "ids": { "type": "array", "items": text }, "uniqueItems": { "type": "boolean" } }),
        ),
        // Where in the schema, and not in the schema of which tool.
        (
            None,
            json!({ "name": { "type": "string", "description": "Lower case.", "pattern": "^[a-z$" } }),
            |tool| tool.to_string().contains("\"pattern\""),
            |_| openai("JSON schema conversion failed:\nInvalid pattern ^[a-z$: unterminated character class"),
            json!({ "name": { "type": "string", "description": "Lower case." } }),
        ),
        (
            None,
            json!({ "name": { "type": "string", "pattern": "^[a-z$" } }),
            |tool| tool.to_string().contains("\"pattern\""),
            |_| openai("Failed to initialize samplers: failed to parse grammar"),
            json!({ "name": text }),
        ),
    ];
    for (format, properties, breaks, words, wanted) in rules {
        let refusal = words(0).to_string();
        let server = Fussy::new(move |body| place(body, breaks).map(|at| (400, words(at)))).await;
        let tools: Vec<Value> = (0..12).map(|n| tool(&format!("t{n}"), properties.clone())).collect();
        server.answers(format, &offering(tools.clone())).await;
        server.answers(format, &offering(tools)).await;
        let sent = server.sent();
        assert_eq!(sent.len(), 3, "{refusal}");
        let tools = tools_in(&sent[2]);
        assert_eq!(tools.len(), 12, "{refusal}");
        assert_eq!(schema_of(&tools[11])["properties"], wanted, "{refusal}");
    }
}

/// The names of its arguments are its own server's: one that cannot be passed on
/// under its name leaves the tool without a way to be called.
#[tokio::test]
async fn a_tool_that_needs_an_argument_the_server_does_not_take_is_left_out() {
    let server = Fussy::new(|body| {
        let at = place(body, |tool| tool.to_string().contains("filter[name]"))?;
        Some((400, claudes(&format!("tools.{at}.custom.input_schema.properties: Property keys should match pattern '^[a-zA-Z0-9_.-]{{1,64}}$'"))))
    })
    .await;
    let mut needs = tool("needs", json!({ "filter[name]": { "type": "string" } }));
    needs["function"]["parameters"]["required"] = json!(["filter[name]"]);
    server.answers(Some("anthropic"), &offering(vec![needs, tool("look", json!({}))])).await;
    assert_eq!(names_in(&server.sent()[1]), ["look"]);
}

#[tokio::test]
async fn a_description_is_as_long_as_the_server_takes() {
    let length = |tool: &Value| tool["description"].as_str().unwrap_or_default().chars().count();
    let server = Fussy::new(move |body| {
        let at = place(body, |tool| length(tool) > 1024)?;
        let long = length(&tools_in(body)[at]);
        Some((400, openai(&format!("Invalid 'tools[{at}].function.description': string too long. Expected a string with maximum length 1024, but got a string with length {long} instead."))))
    })
    .await;
    let mut tools: Vec<Value> = (0..12).map(|n| tool(&format!("t{n}"), json!({}))).collect();
    for tool in &mut tools {
        tool["function"]["description"] = json!("wörter ".repeat(400));
    }
    server.answers(None, &offering(tools)).await;
    let sent = tools_in(&server.sent()[1]);
    assert_eq!(sent.len(), 12);
    let cut = sent[11]["description"].as_str().expect("a description");
    assert!(cut.ends_with(" wörter…") && length(&sent[11]) > 1000, "{cut}");
}

/// The tools of the run itself come last.
#[tokio::test]
async fn no_more_tools_go_out_than_the_server_takes() {
    for (offered, most, stay, words) in [
        (200, 128, 128, (|n| format!("Invalid 'tools': array too long. Expected an array with maximum length 128, but got an array with length {n} instead.")) as fn(usize) -> String),
        (100, 64, 64, |n| format!("Too many tools: {n} provided, maximum is 64.")),
        (100, 64, 50, |_| "tools: too many tools were given".to_string()),
    ] {
        let server = Fussy::new(move |body| {
            let sent = tools_in(body).len();
            (sent > most).then(|| (400, openai(&words(sent))))
        })
        .await;
        let mut tools: Vec<Value> = (1..offered).map(|n| tool(&format!("mcp_{n}"), json!({}))).collect();
        tools.push(tool("bash", json!({})));
        server.answers(None, &offering(tools)).await;
        let sent = server.sent();
        assert_eq!(sent.len(), 2);
        let names = names_in(&sent[1]);
        assert_eq!((names.len(), names.last().map(String::as_str)), (stay, Some("bash")));
    }
}

#[tokio::test]
async fn a_refusal_about_a_call_says_nothing_about_the_tool() {
    for words in [
        "messages[2].tool_calls[0]: the call of 'look' has no result",
        "house-model does not support tools",
        "\"auto\" tool choice requires --enable-auto-tool-choice and --tool-call-parser to be set",
    ] {
        let server = Fussy::new(move |_| Some((400, openai(words)))).await;
        let body = without(&offering(vec![tool("look", json!({}))]), "reasoning_effort");
        let error = server.asked(None, &without(&body, "tool_choice")).await.expect_err("refused");
        assert!(error.contains(words.split('"').next_back().expect("words")), "{error}");
        assert_eq!(server.sent().len(), 1, "{words}");
    }
}
