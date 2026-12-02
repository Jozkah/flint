//! One running agent: newline-delimited JSON-RPC 2.0 over its stdin/stdout.
//!
//! The connection is generic over the byte streams so tests can drive it with
//! an in-memory fake agent. A reader task routes what the agent writes:
//! responses to the request waiting for them, `session/update` notifications
//! to the prompt that is running, and the agent's own requests
//! (`session/request_permission`) to the person or to the auto-allow rule.

use std::collections::{HashMap, VecDeque};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;
use tokio::io::{AsyncBufRead, AsyncBufReadExt, AsyncWrite, AsyncWriteExt};
use tokio::sync::{mpsc, oneshot, watch, Mutex};

use super::protocol::{self, AcpEvent};

/// How long a permission question waits for the person before it is cancelled.
const PERMISSION_TIMEOUT: Duration = Duration::from_secs(600);
/// Lines of the agent's stderr kept for error messages.
const STDERR_LINES: usize = 20;
/// How long an exit message waits for the agent's last stderr lines.
const STDERR_DRAIN: Duration = Duration::from_secs(1);

type Reply = Result<Value, Value>;

/// The prompt that is running: where its events go and whether tool
/// permissions are granted without asking.
struct Turn {
    sink: mpsc::UnboundedSender<AcpEvent>,
    auto_allow: bool,
}

pub struct Connection {
    writer: Mutex<Box<dyn AsyncWrite + Send + Unpin>>,
    pending: Mutex<HashMap<u64, oneshot::Sender<Reply>>>,
    next_id: AtomicU64,
    turn: Mutex<Option<Turn>>,
    permissions: Mutex<HashMap<String, oneshot::Sender<Option<String>>>>,
    closed: AtomicBool,
    stderr: std::sync::Mutex<VecDeque<String>>,
    /// `true` once stderr has been read to its end, or when nothing watches it.
    stderr_done: watch::Sender<bool>,
}

impl Connection {
    /// Start routing what `reader` carries. The connection is closed when the
    /// reader ends (the agent exited).
    pub fn start<R, W>(reader: R, writer: W) -> Arc<Self>
    where
        R: AsyncBufRead + Send + Unpin + 'static,
        W: AsyncWrite + Send + Unpin + 'static,
    {
        let conn = Arc::new(Self {
            writer: Mutex::new(Box::new(writer)),
            pending: Mutex::new(HashMap::new()),
            next_id: AtomicU64::new(1),
            turn: Mutex::new(None),
            permissions: Mutex::new(HashMap::new()),
            closed: AtomicBool::new(false),
            stderr: std::sync::Mutex::new(VecDeque::new()),
            stderr_done: watch::Sender::new(true),
        });
        let reading = conn.clone();
        tokio::spawn(async move { reading.read_loop(reader).await });
        conn
    }

    /// Keep the tail of the agent's stderr for error messages.
    pub fn watch_stderr<R: AsyncBufRead + Send + Unpin + 'static>(self: &Arc<Self>, stderr: R) {
        let conn = self.clone();
        self.stderr_done.send_replace(false);
        tokio::spawn(async move {
            let mut lines = stderr.lines();
            while let Ok(Some(line)) = lines.next_line().await {
                log::debug!("acp agent stderr: {line}");
                let mut tail = conn.stderr.lock().unwrap_or_else(|e| e.into_inner());
                if tail.len() == STDERR_LINES {
                    tail.pop_front();
                }
                tail.push_back(line);
            }
            conn.stderr_done.send_replace(true);
        });
    }

    pub fn is_closed(&self) -> bool {
        self.closed.load(Ordering::SeqCst)
    }

    /// Why the agent is gone, with the tail of its stderr. stdout and stderr
    /// close at the same moment, so the stderr reader may not have caught up
    /// yet: an agent that prints usage and exits would otherwise report nothing.
    async fn exit_message(&self) -> String {
        let mut done = self.stderr_done.subscribe();
        let _ = tokio::time::timeout(STDERR_DRAIN, done.wait_for(|d| *d)).await;
        let tail = self.stderr.lock().unwrap_or_else(|e| e.into_inner());
        let last: Vec<&str> = tail.iter().rev().take(5).map(String::as_str).collect::<Vec<_>>();
        let detail: Vec<&str> = last.into_iter().rev().collect();
        if detail.is_empty() {
            "The agent exited.".to_owned()
        } else {
            format!("The agent exited: {}", detail.join(" | "))
        }
    }

    async fn write(&self, record: &Value) -> Result<(), String> {
        if self.is_closed() {
            return Err(self.exit_message().await);
        }
        let mut line = serde_json::to_vec(record).map_err(|e| e.to_string())?;
        line.push(b'\n');
        let mut writer = self.writer.lock().await;
        writer.write_all(&line).await.map_err(|e| format!("Could not write to the agent: {e}"))?;
        writer.flush().await.map_err(|e| format!("Could not write to the agent: {e}"))
    }

    /// Send a request and wait for its result. `timeout` = `None` waits as
    /// long as the agent takes (a prompt turn).
    pub async fn call(&self, method: &str, params: Value, timeout: Option<Duration>) -> Result<Value, String> {
        let id = self.next_id.fetch_add(1, Ordering::SeqCst);
        let (tx, rx) = oneshot::channel();
        self.pending.lock().await.insert(id, tx);
        if let Err(e) = self.write(&protocol::request(id, method, params)).await {
            self.pending.lock().await.remove(&id);
            return Err(e);
        }
        let reply = match timeout {
            Some(limit) => match tokio::time::timeout(limit, rx).await {
                Ok(r) => r,
                Err(_) => {
                    self.pending.lock().await.remove(&id);
                    return Err(format!("The agent did not answer {method} in {}s.", limit.as_secs()));
                }
            },
            None => rx.await,
        };
        match reply {
            Ok(Ok(result)) => Ok(result),
            Ok(Err(error)) => Err(protocol::rpc_error_text(&error)),
            Err(_) => Err(self.exit_message().await),
        }
    }

    pub async fn notify(&self, method: &str, params: Value) -> Result<(), String> {
        self.write(&protocol::notification(method, params)).await
    }

    /// Route the events of the prompt about to start to `sink`.
    pub async fn begin_turn(&self, sink: mpsc::UnboundedSender<AcpEvent>, auto_allow: bool) {
        *self.turn.lock().await = Some(Turn { sink, auto_allow });
    }

    /// Whether a prompt is running.
    pub async fn has_turn(&self) -> bool {
        self.turn.lock().await.is_some()
    }

    /// Stop routing events and cancel any question still open.
    pub async fn end_turn(&self) {
        *self.turn.lock().await = None;
        self.cancel_permissions().await;
    }

    pub async fn emit(&self, event: AcpEvent) {
        if let Some(turn) = self.turn.lock().await.as_ref() {
            let _ = turn.sink.send(event);
        }
    }

    /// Answer an open permission question; `false` when there is none by that id.
    pub async fn answer_permission(&self, request_id: &str, option_id: Option<String>) -> bool {
        match self.permissions.lock().await.remove(request_id) {
            Some(tx) => tx.send(option_id).is_ok(),
            None => false,
        }
    }

    pub async fn cancel_permissions(&self) {
        for (_, tx) in self.permissions.lock().await.drain() {
            let _ = tx.send(None);
        }
    }

    async fn read_loop<R: AsyncBufRead + Send + Unpin>(self: Arc<Self>, reader: R) {
        let mut lines = reader.lines();
        while let Ok(Some(line)) = lines.next_line().await {
            let line = line.trim();
            if line.is_empty() {
                continue;
            }
            match serde_json::from_str::<Value>(line) {
                Ok(message) => self.clone().route(message).await,
                // An agent that prints a banner to stdout: not ours to parse.
                Err(_) => log::debug!("acp agent stdout (not JSON): {line}"),
            }
        }
        self.closed.store(true, Ordering::SeqCst);
        // Dropping the senders wakes every waiter with "the agent exited".
        self.pending.lock().await.clear();
        self.cancel_permissions().await;
    }

    async fn route(self: Arc<Self>, message: Value) {
        let method = message.get("method").and_then(Value::as_str).map(str::to_owned);
        let id = message.get("id").cloned().filter(|v| !v.is_null());
        match (method, id) {
            // A response to one of our requests.
            (None, Some(id)) => {
                let Some(id) = id.as_u64() else { return };
                if let Some(tx) = self.pending.lock().await.remove(&id) {
                    let reply = match message.get("error") {
                        Some(error) if !error.is_null() => Err(error.clone()),
                        _ => Ok(message.get("result").cloned().unwrap_or(Value::Null)),
                    };
                    let _ = tx.send(reply);
                }
            }
            (Some(method), None) => {
                if method == "session/update" {
                    for event in protocol::map_update(&message["params"]["update"]) {
                        self.emit(event).await;
                    }
                }
            }
            (Some(method), Some(id)) => {
                if method == "session/request_permission" {
                    // Answered on its own task: the person may take minutes,
                    // and updates must keep flowing meanwhile.
                    tokio::spawn(async move { self.permission(id, message["params"].clone()).await });
                } else {
                    let reply = protocol::error_response(&id, -32601, &format!("Flint does not offer {method}"));
                    let _ = self.write(&reply).await;
                }
            }
            (None, None) => {}
        }
    }

    async fn permission(self: Arc<Self>, id: Value, params: Value) {
        let options = protocol::permission_options(&params);
        let (auto, sink) = match self.turn.lock().await.as_ref() {
            Some(turn) => (turn.auto_allow, Some(turn.sink.clone())),
            None => (false, None),
        };
        let choice = match (auto.then(|| protocol::auto_allow(&options)).flatten(), sink) {
            (Some(option), _) => Some(option),
            (None, Some(sink)) => {
                let request_id = uuid::Uuid::new_v4().to_string();
                let (tx, rx) = oneshot::channel();
                self.permissions.lock().await.insert(request_id.clone(), tx);
                let tool = &params["toolCall"];
                let _ = sink.send(AcpEvent::Permission {
                    request_id: request_id.clone(),
                    tool_call_id: tool["toolCallId"].as_str().map(str::to_owned),
                    title: tool["title"].as_str().unwrap_or("Run a tool").to_owned(),
                    input: tool.get("rawInput").filter(|v| !v.is_null()).cloned(),
                    options,
                });
                let answer = tokio::time::timeout(PERMISSION_TIMEOUT, rx).await;
                self.permissions.lock().await.remove(&request_id);
                answer.ok().and_then(Result::ok).flatten()
            }
            // No prompt is running: nobody to ask.
            (None, None) => None,
        };
        let reply = protocol::response(&id, protocol::permission_outcome(choice.as_deref()));
        let _ = self.write(&reply).await;
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;
    use tokio::io::{duplex, AsyncBufReadExt, AsyncWriteExt, BufReader};

    /// A connection wired to an in-memory "agent": returns the connection, a
    /// line reader of what the client sent, and a writer for the agent's lines.
    fn wired() -> (Arc<Connection>, tokio::io::Lines<BufReader<tokio::io::DuplexStream>>, tokio::io::DuplexStream) {
        let (client_out, agent_in) = duplex(64 * 1024);
        let (agent_out, client_in) = duplex(64 * 1024);
        let conn = Connection::start(BufReader::new(client_in), client_out);
        (conn, BufReader::new(agent_in).lines(), agent_out)
    }

    async fn say(agent: &mut tokio::io::DuplexStream, v: Value) {
        let mut line = serde_json::to_vec(&v).unwrap();
        line.push(b'\n');
        agent.write_all(&line).await.unwrap();
    }

    #[tokio::test]
    async fn a_call_gets_its_result_and_errors_become_text() {
        let (conn, mut sent, mut agent) = wired();
        let c = conn.clone();
        let call = tokio::spawn(async move { c.call("initialize", json!({}), None).await });
        let req: Value = serde_json::from_str(&sent.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(req["method"], "initialize");
        say(&mut agent, json!({"jsonrpc": "2.0", "id": req["id"], "result": {"ok": 1}})).await;
        assert_eq!(call.await.unwrap().unwrap(), json!({"ok": 1}));

        let c = conn.clone();
        let call = tokio::spawn(async move { c.call("session/new", json!({}), None).await });
        let req: Value = serde_json::from_str(&sent.next_line().await.unwrap().unwrap()).unwrap();
        say(&mut agent, json!({"jsonrpc": "2.0", "id": req["id"], "error": {"code": -32000, "message": "auth"}})).await;
        assert!(call.await.unwrap().unwrap_err().contains("sign in"));
    }

    #[tokio::test]
    async fn updates_reach_the_running_turn_only() {
        let (conn, mut sent, mut agent) = wired();
        let (tx, mut rx) = mpsc::unbounded_channel();
        let chunk = json!({"jsonrpc": "2.0", "method": "session/update", "params": {"sessionId": "s",
            "update": {"sessionUpdate": "agent_message_chunk", "content": {"type": "text", "text": "hi"}}}});
        conn.begin_turn(tx, false).await;
        say(&mut agent, chunk.clone()).await;
        assert_eq!(rx.recv().await.unwrap(), AcpEvent::Text { text: "hi".into() });
        conn.end_turn().await;
        say(&mut agent, chunk).await;
        // A round trip after the chunk: once its answer is in, the chunk was read.
        let c = conn.clone();
        let call = tokio::spawn(async move { c.call("ping", json!({}), None).await });
        let req: Value = serde_json::from_str(&sent.next_line().await.unwrap().unwrap()).unwrap();
        say(&mut agent, json!({"jsonrpc": "2.0", "id": req["id"], "result": {}})).await;
        call.await.unwrap().unwrap();
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn auto_allow_answers_without_asking() {
        let (conn, mut sent, mut agent) = wired();
        let (tx, mut rx) = mpsc::unbounded_channel();
        conn.begin_turn(tx, true).await;
        say(&mut agent, json!({"jsonrpc": "2.0", "id": 7, "method": "session/request_permission", "params": {
            "sessionId": "s", "toolCall": {"toolCallId": "t"},
            "options": [{"optionId": "no", "name": "No", "kind": "reject_once"},
                        {"optionId": "yes", "name": "Yes", "kind": "allow_once"}]}})).await;
        let reply: Value = serde_json::from_str(&sent.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(reply["id"], 7);
        assert_eq!(reply["result"]["outcome"]["optionId"], "yes");
        assert!(rx.try_recv().is_err());
    }

    #[tokio::test]
    async fn a_question_waits_for_the_person() {
        let (conn, mut sent, mut agent) = wired();
        let (tx, mut rx) = mpsc::unbounded_channel();
        conn.begin_turn(tx, false).await;
        say(&mut agent, json!({"jsonrpc": "2.0", "id": "p1", "method": "session/request_permission", "params": {
            "sessionId": "s", "toolCall": {"toolCallId": "t", "title": "Run ls", "rawInput": {"cmd": "ls"}},
            "options": [{"optionId": "yes", "name": "Yes", "kind": "allow_once"}]}})).await;
        let AcpEvent::Permission { request_id, title, input, .. } = rx.recv().await.unwrap() else {
            panic!("expected a permission event")
        };
        assert_eq!(title, "Run ls");
        assert_eq!(input, Some(json!({"cmd": "ls"})));
        assert!(conn.answer_permission(&request_id, Some("yes".into())).await);
        let reply: Value = serde_json::from_str(&sent.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(reply["id"], "p1");
        assert_eq!(reply["result"]["outcome"]["optionId"], "yes");
    }

    #[tokio::test]
    async fn ending_the_turn_cancels_open_questions() {
        let (conn, mut sent, mut agent) = wired();
        let (tx, mut rx) = mpsc::unbounded_channel();
        conn.begin_turn(tx, false).await;
        say(&mut agent, json!({"jsonrpc": "2.0", "id": 3, "method": "session/request_permission", "params": {
            "sessionId": "s", "toolCall": {"toolCallId": "t"}, "options": []}})).await;
        assert!(matches!(rx.recv().await.unwrap(), AcpEvent::Permission { .. }));
        conn.end_turn().await;
        let reply: Value = serde_json::from_str(&sent.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(reply["result"]["outcome"]["outcome"], "cancelled");
    }

    #[tokio::test]
    async fn client_methods_are_declined() {
        let (_conn, mut sent, mut agent) = wired();
        say(&mut agent, json!({"jsonrpc": "2.0", "id": 9, "method": "fs/read_text_file", "params": {}})).await;
        let reply: Value = serde_json::from_str(&sent.next_line().await.unwrap().unwrap()).unwrap();
        assert_eq!(reply["error"]["code"], -32601);
    }

    #[tokio::test]
    async fn an_exit_fails_the_waiting_call() {
        let (conn, mut sent, agent) = wired();
        let c = conn.clone();
        let call = tokio::spawn(async move { c.call("session/prompt", json!({}), None).await });
        sent.next_line().await.unwrap();
        drop(agent);
        assert!(call.await.unwrap().unwrap_err().contains("exited"));
        assert!(conn.is_closed());
    }

    /// `opencode mcp` (instead of `acp`) prints usage to stderr and exits; the
    /// message has to carry that even when stderr is read after stdout closed.
    #[tokio::test]
    async fn an_exit_reports_stderr_that_arrives_late() {
        let (conn, mut sent, agent) = wired();
        let (err_rx, mut err_tx) = duplex(1024);
        conn.watch_stderr(tokio::io::BufReader::new(err_rx));
        let c = conn.clone();
        let call = tokio::spawn(async move { c.call("initialize", json!({}), None).await });
        sent.next_line().await.unwrap();
        drop(agent);
        tokio::time::sleep(Duration::from_millis(50)).await;
        err_tx.write_all(b"manage MCP servers\n").await.unwrap();
        drop(err_tx);
        let err = call.await.unwrap().unwrap_err();
        assert!(err.contains("manage MCP servers"), "{err}");
    }
}
