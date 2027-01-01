//! The context window a server lists for a model.
//!
//! vLLM puts `max_model_len` on every entry of `GET /models`, other servers
//! `context_length` or the like. The desktop app reads it (`listedWindows.ts`);
//! the CLI took 128K for every model it did not know, and summed up the
//! conversation with a model of a million tokens at an eighth of what fits.
//!
//! What is found goes where the limits from overflow errors go
//! (`agent::learned_window`), for the life of the process. A configured
//! `context_window` and the built-in catalog come first. Nothing here can fail
//! a run: without an answer the 128K stay.

use std::collections::{BTreeSet, HashMap};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::sync::Mutex;

use crate::core::agent::{learned_window, upstream};
use crate::core::cli::model_capabilities::{resolve_context_window, ContextWindowSource};
use crate::core::state::ProviderConfig;

/// Longest a run waits for the list before it starts without.
const WAIT: Duration = Duration::from_secs(3);

/// Ask the server that answers for `model` how long its window is. Once per
/// model and process, and whoever asks meanwhile waits for that answer. The
/// request goes where the next one would go, with the same key.
pub(crate) async fn learn(model: &str, providers: Arc<Mutex<HashMap<String, ProviderConfig>>>) {
    static ASKED: Mutex<BTreeSet<String>> = Mutex::const_new(BTreeSet::new());
    if model.is_empty() || resolve_context_window(model, None).source != ContextWindowSource::Fallback {
        return;
    }
    let mut asked = ASKED.lock().await;
    if !asked.insert(model.to_string()) {
        return;
    }
    // Another wire API has another kind of list.
    let api = upstream::resolve_api_type_for_model(model, providers.clone()).await;
    if !matches!(api.as_deref(), None | Some("openai")) {
        return;
    }
    let Ok((chat, keys)) = upstream::resolve_upstream_for_model(model, providers.clone()).await else {
        return;
    };
    let Some(base) = chat.strip_suffix("/chat/completions") else {
        return;
    };
    let mut request = upstream::agent_http_client().get(format!("{base}/models")).timeout(WAIT);
    if let Some(key) = keys.first() {
        request = request.bearer_auth(key);
    }
    let list = match request.send().await {
        Ok(answer) if answer.status().is_success() => answer.json::<Value>().await,
        _ => return,
    };
    let bare = upstream::strip_provider_prefix(model, &*providers.lock().await);
    if let Some(tokens) = list.ok().and_then(|list| window_in(&list, &[model, &bare])) {
        learned_window::record(model, tokens);
    }
}

/// The window of the entry with one of these `ids`, by any of the names servers
/// use. What is loaded comes before what the model could do.
fn window_in(list: &Value, ids: &[&str]) -> Option<u64> {
    let entries = list.get("data").unwrap_or(list).as_array()?;
    let entry = entries
        .iter()
        .find(|entry| entry.get("id").and_then(Value::as_str).is_some_and(|id| ids.contains(&id)))?;
    ["loaded_context_length", "max_model_len", "context_length", "max_context_length", "context_window"]
        .iter()
        .find_map(|name| entry.get(name).and_then(Value::as_u64))
        // llama-server; `n_ctx_train` beside it is what the model was trained for.
        .or_else(|| entry.pointer("/meta/n_ctx").and_then(Value::as_u64))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[test]
    fn the_window_is_read_by_any_name_servers_use() {
        for entry in [
            json!({"id": "m", "max_model_len": 32_768}),
            json!({"id": "m", "context_length": 32_768}),
            json!({"id": "m", "max_context_length": 262_144, "loaded_context_length": 32_768}),
            json!({"id": "m", "meta": {"n_ctx": 32_768, "n_ctx_train": 262_144}}),
        ] {
            let other = json!({"id": "other", "max_model_len": 8_192});
            assert_eq!(window_in(&json!({"data": [other, entry]}), &["m"]), Some(32_768), "{entry}");
            assert_eq!(window_in(&json!([entry]), &["mote/m", "m"]), Some(32_768), "{entry}");
        }
        assert_eq!(window_in(&json!({"data": [{"id": "m"}]}), &["m"]), None);
        assert_eq!(window_in(&json!({"data": [{"id": "x", "max_model_len": 1}]}), &["m"]), None);
        assert_eq!(window_in(&json!({"error": "no"}), &["m"]), None);
    }

    /// A server that answers one request with `status` and `body`, and hands
    /// back what it was asked.
    async fn server(status: &str, body: Value) -> (String, tokio::task::JoinHandle<String>) {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let at = format!("http://{}/v1", listener.local_addr().unwrap());
        let answer = format!("HTTP/1.1 {status}\r\nContent-Type: application/json\r\nConnection: close\r\nContent-Length: {}\r\n\r\n{body}", body.to_string().len());
        let asked = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            let mut got = vec![0u8; 4096];
            let n = stream.read(&mut got).await.unwrap();
            stream.write_all(answer.as_bytes()).await.unwrap();
            String::from_utf8_lossy(&got[..n]).into_owned()
        });
        (at, asked)
    }

    fn provider(base_url: String, model: &str) -> Arc<Mutex<HashMap<String, ProviderConfig>>> {
        let config = ProviderConfig {
            provider: "own".into(),
            api_key: Some("k-1".into()),
            base_url: Some(base_url),
            models: vec![model.to_string()],
            ..Default::default()
        };
        Arc::new(Mutex::new(HashMap::from([("own".to_string(), config)])))
    }

    #[tokio::test]
    async fn an_unknown_model_gets_the_window_its_server_lists() {
        for api_type in [None, Some("openai")] {
            the_window_is_asked_for(api_type).await;
        }
    }

    async fn the_window_is_asked_for(api_type: Option<&str>) {
        let model = &format!("listed-window-test-model-{}", api_type.unwrap_or("none"));
        assert_eq!(resolve_context_window(model, None).source, ContextWindowSource::Fallback);
        let (at, asked) = server("200 OK", json!({"data": [{"id": model, "max_model_len": 1_048_576}]})).await;
        let providers = provider(at, model);
        providers.lock().await.get_mut("own").unwrap().api_type = api_type.map(String::from);
        // The second caller finds the answer, not a request under way.
        tokio::join!(learn(model, providers.clone()), async {
            learn(model, providers.clone()).await;
            assert_eq!(resolve_context_window(model, None).source, ContextWindowSource::Server);
        });
        let asked = asked.await.unwrap().to_ascii_lowercase();
        assert!(asked.starts_with("get /v1/models ") && asked.contains("authorization: bearer k-1"), "{asked}");
        let window = resolve_context_window(model, None);
        assert_eq!((window.tokens, window.source), (1_048_576, ContextWindowSource::Server));
        // What the user configured still comes first.
        assert_eq!(resolve_context_window(model, Some(64_000)).tokens, 64_000);
    }

    #[tokio::test]
    async fn a_server_without_a_list_changes_nothing() {
        let model = "unlisted-window-test-model";
        let (at, _asked) = server("404 Not Found", json!({"error": "no"})).await;
        learn(model, provider(at, model)).await;
        assert_eq!(resolve_context_window(model, None).source, ContextWindowSource::Fallback);
    }
}
