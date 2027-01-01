//! What to do with a picture the model's server cannot read. It stays in the
//! conversation, so that each later request is refused as well: one damaged file,
//! read once, and a session was over.
//!
//! A model that takes no pictures, or only so many, is a matter of the server and
//! learned in [`crate::core::agent::refusals`]. This is about the one picture, so it
//! leaves the conversation itself, and a later process does not meet it again.

use serde_json::{json, Value};
use tauri_plugin_agent_tools::harness_error::{ErrorKind, HarnessError};

fn is_picture(part: &Value) -> bool {
    part["type"] == "image_url"
}

fn has_picture(message: &Value) -> bool {
    message["content"].as_array().is_some_and(|parts| parts.iter().any(is_picture))
}

/// Whether the server refused the request over a picture, and there is one in it.
pub(super) fn are_refused(error: &HarnessError, messages: &[Value]) -> bool {
    let says = error.message().to_lowercase();
    // What is wrapped around the answer names the model (`phi-4-multimodal`), and the
    // page of a gateway that is down has pictures of its own.
    let says = says.split_once("body: ").map_or(says.as_str(), |(_, body)| body);
    matches!(error.kind(), ErrorKind::InvalidInput | ErrorKind::Unsupported | ErrorKind::Upstream)
        && !says.contains("<html")
        && ["image", "multimodal", "mmproj"].iter().any(|word| says.contains(word))
        && messages.iter().any(has_picture)
}

/// The server's own words, without what is wrapped around them, on one short line.
pub(super) fn words_of(error: &HarnessError) -> String {
    let text = error.message();
    let inner = text.split_once("\"message\":").and_then(|(_, rest)| {
        let rest = rest.trim_start();
        serde_json::Deserializer::from_str(rest).into_iter::<String>().next()?.ok()
    });
    let words = inner.as_deref().unwrap_or(text).split_whitespace().collect::<Vec<_>>().join(" ");
    words.chars().take(200).collect()
}

/// Put a word in the place of each picture the refusal can be about, and say how many
/// those were: the ones that came with the last step, since the request before was
/// answered, or else all.
pub(super) fn leave_out(messages: &mut [Value], words: &str) -> usize {
    let last_step = messages.iter().rposition(|m| m["role"] == "assistant").map_or(0, |at| at + 1);
    let from = if messages[last_step..].iter().any(has_picture) { last_step } else { 0 };
    let parts = messages[from..].iter().filter_map(|m| m["content"].as_array()).flatten();
    let count = parts.filter(|part| is_picture(part)).count();
    let one_by_one = if count > 1 { " So were those beside it. Look at them one at a time: one alone may be damaged." } else { "" };
    let note = format!("[A picture was here. The model's server did not take it, so it was left out: {words}.{one_by_one}]");
    for message in messages[from..].iter_mut().filter(|m| has_picture(m)) {
        let Some(parts) = message["content"].as_array_mut() else { continue };
        for part in parts.iter_mut().filter(|part| is_picture(part)) {
            *part = json!({ "type": "text", "text": note });
        }
        // Text alone is written as text: not each server takes parts from a tool.
        if parts.iter().all(|part| part["type"] == "text") {
            let text: Vec<&str> = parts.iter().filter_map(|part| part["text"].as_str()).collect();
            message["content"] = json!(text.join("\n"));
        }
    }
    count
}

#[cfg(test)]
mod tests {
    use super::*;

    fn picture(name: &str) -> Value {
        json!({ "type": "image_url", "image_url": { "url": format!("data:image/png;base64,{name}") } })
    }

    fn step(id: &str, pictures: &[&str]) -> [Value; 2] {
        let mut parts = vec![json!({ "type": "text", "text": format!("Read {id}") })];
        parts.extend(pictures.iter().map(|name| picture(name)));
        [
            json!({ "role": "assistant", "content": "", "tool_calls": [{ "id": id, "function": { "name": "read" } }] }),
            json!({ "role": "tool", "tool_call_id": id, "content": parts }),
        ]
    }

    fn left(messages: &[Value]) -> Vec<String> {
        let parts = messages.iter().filter_map(|m| m["content"].as_array()).flatten();
        let url = |part: &Value| part["image_url"]["url"].as_str().map(|url| url.rsplit(',').next().unwrap().to_string());
        parts.filter_map(url).collect()
    }

    #[test]
    fn the_pictures_of_the_last_step_go_first_and_then_all() {
        let mut all = [json!({ "role": "user", "content": [picture("mine")] })].to_vec();
        all.extend(step("a", &["A"]));
        all.extend(step("b", &["B", "C"]));
        assert_eq!(leave_out(&mut all, "cannot decode"), 2);
        assert_eq!(left(&all), ["mine", "A"]);
        let told = all[4]["content"].as_str().expect("text alone is text");
        assert!(told.starts_with("Read b\n[A picture was here.") && told.contains("cannot decode"), "{told}");
        assert!(told.contains("one at a time"), "{told}");
        // Refused again: it was an older one.
        assert_eq!(leave_out(&mut all, "cannot decode"), 2);
        assert_eq!(left(&all), [""; 0]);
        assert_eq!(leave_out(&mut all, "cannot decode"), 0);
    }

    #[test]
    fn only_a_refusal_over_a_picture_counts() {
        let error = |text: &str| HarnessError::from(text.to_string());
        let with = [json!({ "role": "user", "content": [picture("A")] })];
        let real = error("Upstream returned HTTP 400: Web stream error for model 'm'.\nBody: {\"error\": {\"message\": \"failed to decode base64 image payload\", \"type\": \"invalid_request_error\"}}");
        assert!(are_refused(&real, &with), "{:?}", real.kind());
        assert_eq!(words_of(&real), "failed to decode base64 image payload");
        for says in ["You uploaded an unsupported image. Please make sure your image is valid.", "Unsupported MIME type: image/gif"] {
            let other = error(&format!("Upstream returned HTTP 400: {{\"error\": {{\"message\": \"{says}\"}}}}"));
            assert!(are_refused(&other, &with), "{says}: {:?}", other.kind());
        }
        for says in [
            "Upstream returned HTTP 502: Web stream error for model 'm'.\nBody: <!DOCTYPE html>\n<html lang=en><a href=//x/><img src=//x/images/errors/robot.png>",
            "Upstream returned HTTP 400: Web stream error for model 'phi-4-multimodal-instruct (adapter: OpenAI)'.\nBody: {\"error\": {\"message\": \"temperature must be below 2\"}}",
        ] {
            assert!(!are_refused(&error(says), &with), "{says}");
        }
        assert!(!are_refused(&real, &[json!({ "role": "user", "content": "an image" })]));
        assert!(!are_refused(&error("Upstream returned HTTP 400: temperature must be below 2"), &with));
        assert!(!are_refused(&error("Upstream returned HTTP 401: no key for image models"), &with));
    }
}
