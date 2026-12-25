//! Stream events emitted by the agent orchestration loop. Deliberately
//! Tauri-free: CLI/TUI consume these directly and `tauri-plugin-agent` bridges
//! them to a `tauri::ipc::Channel`. The loop emits per-token `Token` deltas
//! (the upstream call streams via SSE) plus per-step progress and one terminal
//! `Done`/`Error`.

/// One image in an outbound request, as [`StreamEvent::RequestProvenance`]
/// reports it: identity, not content.
#[derive(Clone, Debug, PartialEq, serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
pub struct ProvenanceImage {
    /// SHA-256 over the image's decoded bytes (over the URL text for a remote
    /// image, which has no bytes here).
    pub sha256: String,
    pub mime_type: String,
    /// Decoded length in bytes.
    pub bytes: u64,
    /// The tool call whose result carried it, when one did. `None` for an
    /// image the user attached.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub tool_call_id: Option<String>,
}

/// Version of the wire contract the event stream speaks, carried as
/// `protocol_version` on the headless channel's `init` record and in the
/// terminal envelope of `--output-format json`.
///
/// Bump it only for a change a v1 consumer cannot survive: a renamed or removed
/// tag, a removed field, or a new meaning for an existing one. Adding a variant
/// or a field is not a bump -- the contract requires a consumer to ignore what
/// it does not know, which is what lets a provider-neutral field land without
/// breaking anyone. The full rule is documented next to the channel it governs,
/// in `docs/src/pages/docs/agent/cli.mdx` under `jan cli agent run`.
pub const PROTOCOL_VERSION: u32 = 1;

/// Where a [`StreamEvent::Compaction`] is in its round trip.
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CompactionPhase {
    Started,
    Finished,
    /// The summarizer call failed or had nothing to fold; the history is
    /// unchanged.
    Failed,
}

/// Which path asked for a [`StreamEvent::Compaction`].
#[derive(Clone, Copy, Debug, PartialEq, Eq, serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(rename_all = "snake_case")]
pub enum CompactionReason {
    /// The request about to be sent was over the window's trigger.
    Preflight,
    /// The provider rejected a request as too long for its window.
    ContextOverflow,
    /// The run used up its session token budget.
    SessionBudget,
}

/// `Deserialize` as well as `Serialize`: a consumer validates what it received
/// against these shapes, and `JsonSchema` is what `jan cli agent schema`
/// publishes them as -- a consumer generates its own types from
/// `protocol/schema.json` rather than copying this declaration. The wire has to
/// survive a round trip, not just a write, so `#[serde(tag = "type")]` keeps the
/// tag on both sides.
#[derive(Clone, Debug, serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum StreamEvent {
    /// A snapshot of the exact payload that was just dispatched. AH-078.
    ///
    /// Carries the identity and the hash, never the payload: the activity
    /// timeline links to the record rather than embedding a copy that could
    /// drift from it, and the redaction count tells a reader that something was
    /// removed without saying what.
    PromptSnapshot {
        id: String,
        hash: String,
        redactions: usize,
    },
    /// What the run is about to send a provider, emitted immediately before
    /// each request goes out (upstream janhq/jan#9056): identity, not content.
    ///
    /// The hashes describe the body Jan built for the adapter, so two runs can
    /// be compared field by field without copying prompts or frames around.
    /// Nothing here is model input or output: it never joins the transcript,
    /// and a consumer may render it, store it or ignore it.
    RequestProvenance {
        /// The run that made the request (the same id its prompt snapshot and
        /// invocation records carry).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
        /// The session the request belongs to, when the run has one.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        session_id: Option<String>,
        /// The configured provider the model resolved to, when known.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        provider: Option<String>,
        /// The model id the upstream receives, without a `<provider>/` prefix.
        model: String,
        /// The wire API the request is built for (`anthropic`, `google`,
        /// `openai-responses`), absent for chat/completions.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        api_type: Option<String>,
        /// SHA-256 of the request body as Jan built it.
        request_sha256: String,
        body_bytes: u64,
        /// SHA-256 of the `tools` array as sent, able to change while the model
        /// id does not.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        tools_sha256: Option<String>,
        /// Every image in the body, in order, hashed over its decoded bytes.
        #[serde(default, skip_serializing_if = "Vec::is_empty")]
        images: Vec<ProvenanceImage>,
    },
    /// A streamed content delta from the model.
    Token { text: String },
    /// A streamed reasoning delta, carried natively when the upstream exposes
    /// it as a dedicated field (`reasoning_content`). Display-only: reasoning
    /// never joins the assistant `content` that is resent as history, and it
    /// must never leak into piped stdout. Providers that instead inline
    /// `<think>` tags in `content` stream those through [`Token`]; consumers
    /// fall back to stripping the tags manually.
    Reasoning { text: String },
    /// A new orchestration turn began (`index` is 1-based; `max` is the turn
    /// cap, `0` when the run is unbounded, which is the normal case).
    Step { index: u32, max: u32 },
    /// A tool call started streaming: emitted mid-stream the instant the model's
    /// tool-call `id` and `name` are known, before its arguments finish
    /// streaming. Lets a consumer show an in-progress indicator during the
    /// (potentially long) argument-streaming window; the full [`ToolCall`] with
    /// parsed `args` follows once the completion is assembled.
    ToolCallStarted { id: String, name: String },
    /// A chunk of a tool call's raw JSON arguments, exactly as it arrived on the
    /// wire. Emitted between [`ToolCallStarted`] and [`ToolCall`] so a consumer
    /// can render the arguments as they land -- the difference between a
    /// featureless spinner and a live preview while a large `write` streams.
    ///
    /// Deltas, not the accumulated buffer: re-sending the whole prefix on every
    /// chunk is quadratic in a file-sized argument. Consumers concatenate.
    /// The result is *incomplete JSON* until [`ToolCall`] arrives; parse it
    /// leniently or not at all.
    ToolCallArgsDelta { id: String, delta: String },
    /// The model requested a tool call. `args` is the parsed argument object
    /// (null if the model emitted non-JSON arguments).
    ToolCall {
        id: String,
        name: String,
        args: serde_json::Value,
    },
    /// A chunk of a tool's output, as it is produced. Emitted between
    /// [`ToolCall`] and [`ToolResult`] so a consumer can show a command's output
    /// while it runs instead of only once it exits.
    ///
    /// Deltas, not the accumulated buffer, for the same reason as
    /// [`ToolCallArgsDelta`]: resending the prefix on every chunk is quadratic in
    /// the output size. Chunks are raw fragments and may split a line.
    ///
    /// Keeps arriving after a `bash` call has backgrounded itself and returned a
    /// `job_id`, so a long-running job reports progress under the id of the call
    /// that started it.
    ToolOutputDelta { id: String, delta: String },
    /// A tool finished. `is_error` reflects the upstream "ERROR" encoding.
    /// `diff` is display-only focused-change text (line-prefixed `-`/`+`) for
    /// `write`/`edit`; `None` for other tools.
    ToolResult {
        id: String,
        content: String,
        is_error: bool,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diff: Option<String>,
    },
    /// What the commands a run started used, sent once as it ends (AH-174).
    RunResources {
        resources: tauri_plugin_agent_tools::resources::RunResources,
    },
    /// A backgrounded subagent run began. `run_id` identifies the run so a
    /// consumer can attribute concurrent children; brackets the child's wrapped
    /// events with `SubagentEnd`.
    SubagentStart {
        run_id: String,
        name: String,
        /// The task the child was dispatched with -- its sole user message.
        /// Carried on the event rather than left for consumers to correlate
        /// back to the `dispatch_subagent` call: two dispatches can share a
        /// `subagent_name`, so matching on name alone is ambiguous.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task: Option<String>,
    },
    /// A backgrounded subagent dispatch found the parent run's concurrency cap
    /// (`max_parallel_subagents`) exhausted and queued the child in FIFO order.
    /// `waiting` is the child's 1-based position in the queue (1 = next to
    /// start). The child's `SubagentStart` follows once a slot frees; a queued
    /// child aborted at parent teardown is closed by `SubagentEnd` like any
    /// other.
    SubagentQueued {
        run_id: String,
        name: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        task: Option<String>,
        waiting: u32,
    },
    /// The short name the dispatch gave an errand, sent before its
    /// `SubagentQueued` or `SubagentStart`. Its own event so those keep their
    /// shape for the consumers that match them; a dispatch with no title sends
    /// none.
    SubagentTitle {
        run_id: String,
        name: String,
        title: String,
    },
    /// A backgrounded subagent run finished (success or error). Pairs with the
    /// `SubagentStart` of the same `run_id`.
    SubagentEnd { run_id: String, name: String },
    /// How a backgrounded subagent ended and what it cost, sent just before its
    /// `SubagentEnd`. A separate event so `SubagentEnd` keeps its shape for the
    /// consumers that match it. `status` is `done`, `error` or `turn_limit`;
    /// `usage` is the child's own token usage when the provider reported any;
    /// `detail` is a bounded one-line reason for a non-`done` ending.
    SubagentFinished {
        run_id: String,
        name: String,
        status: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        usage: Option<serde_json::Value>,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        detail: Option<String>,
    },
    /// A backgrounded subagent's own internal event, tagged with its run so a
    /// consumer can attribute it to the right child even when several run
    /// concurrently. `event` is a non-terminal child event (Token/Step/ToolCall/
    /// ToolResult/PermissionRequest); the child's terminal Done/Error is never
    /// wrapped (its result is delivered via `await_subagent`).
    ///
    /// Never a `ToolRequest`: a client answers a request by `request_id` on
    /// stdin, and it is told nothing about this wrapper, so a nested request
    /// would be unanswerable. A child's host tool call is routed to the root
    /// channel unwrapped instead, attributed by `ToolRequest.run_id`.
    Subagent {
        run_id: String,
        name: String,
        event: Box<StreamEvent>,
    },
    /// The loop is summarizing part of the conversation to make room. Sent as
    /// `Started` before the summarizer call and `Finished` or `Failed` after
    /// it, so a consumer can show progress for what is otherwise a silent
    /// round trip. `reason` says which path asked. `messages` is how many
    /// messages the compaction removed from the history, `None` except on
    /// `Finished`. Display-only and never journaled; the compacted history
    /// itself arrives as `MessagesUpdated`.
    Compaction {
        phase: CompactionPhase,
        reason: CompactionReason,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        messages: Option<usize>,
    },
    /// The upstream request failed and is about to be sent again after
    /// `delay_ms`. `attempt` is the 1-based attempt that follows the wait, out
    /// of `max_attempts`; `reason` is the failure that prompted it. When part of
    /// the reply had already streamed, what follows goes on from its text rather
    /// than repeating it, and a tool call that was only started is void. Sent
    /// once per retry so a consumer can say "retrying" rather than show a spinner
    /// that looks like a slow model. Display-only and never journaled; the turn
    /// continues with the next event or ends in `Error`.
    Retry {
        attempt: u32,
        max_attempts: u32,
        delay_ms: u64,
        reason: String,
    },
    /// The loop's compaction reduced the conversation while retrying a
    /// context overflow. The client should replace its session history with
    /// `messages` for subsequent turns.
    MessagesUpdated { messages: Vec<serde_json::Value> },
    /// The `ask` tool is waiting for structured interactive input. Carries the
    /// `ask_timeout_secs` deadline (seconds until the loop auto-selects the
    /// recommended option) as `timeout_secs`, or `None` when no timeout is
    /// configured. It travels on the event so a client can render a countdown
    /// without re-reading config: the same value both arms the loop's timer and
    /// drives the display, keeping the two in agreement.
    AskRequest {
        request_id: String,
        request: crate::core::agent::interaction::AskRequest,
        timeout_secs: Option<u64>,
    },
    /// An `ask` request the loop resolved without a user answer (it timed out
    /// and auto-selected). Tells a client showing the live prompt for
    /// `request_id` to dismiss it, since no `respond` from that client is
    /// coming. User-driven answers never emit this: the client clears its own
    /// prompt as it responds.
    AskResolved { request_id: String },
    /// The canonical todo list changed (tool mutation or user edit in the
    /// TUI). Carries the full resulting snapshot for reconstruction.
    TodoUpdate {
        list: crate::core::agent::todo::TodoList,
    },
    /// Token usage for a single upstream request, emitted as soon as that
    /// request completes rather than waiting for the run to finish.
    ///
    /// `Done` carries only the *last* request's usage, which is too late and
    /// too little for a live display: a turn that calls tools makes many
    /// requests, and a subagent never emits `Done` into the parent stream at
    /// all. Consumers accumulate these to show context pressure, output
    /// volume, and throughput while the work is still happening -- for the
    /// parent run and, via the [`Subagent`] bracket, for each child.
    TurnUsage {
        usage: Usage,
        /// The provider's id for the execution that produced this usage, when
        /// it reported one. This is the handle a per-request billing lookup is
        /// keyed by. A sibling of `usage` rather than a field inside it, because
        /// it is a billing handle and not a token count. Absent on the default
        /// upstream path, which cannot see the response headers (see
        /// [`crate::core::agent::correlation`]).
        #[serde(default, skip_serializing_if = "Option::is_none")]
        execution_id: Option<String>,
    },
    /// Terminal success: the model returned a final (tool-free) completion.
    Done {
        stop_reason: String,
        usage: Option<Usage>,
    },
    /// Terminal failure (setup error, upstream/tool failure, or max_turns).
    Error { code: String, message: String },
    /// Why the run ended, as one typed value (see `end_reason`), emitted just
    /// before the terminal `Done`/`Error` so every surface says the same thing
    /// about the same ending. `reason` is one of `completed`, `user_stop`,
    /// `budget`, `turn_limit`, `refusal`, `error`, `lease_lost`; `label` is the
    /// sentence a desktop shows; `exit_code` is the status the CLI ends with.
    RunEnded {
        reason: String,
        label: String,
        exit_code: i32,
    },
    /// The loop needs the user to approve a gated tool call. The client replies via
    /// the `agent_permission_respond` command referencing `request_id`.
    PermissionRequest {
        request_id: String,
        tool_name: String,
        capability: String,
        path: Option<String>,
        /// The shell command for exec prompts (drives the command-scoped
        /// "allow always" grant); `None` for non-exec tools.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        command: Option<String>,
        /// Focused diff preview for `write`/`edit` prompts so the user sees the
        /// change before approving; `None` for other tools.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        diff: Option<String>,
        /// The same change as reviewable hunks, with the base it was computed
        /// against. AH-146. The text diff above is for reading; this is for a
        /// client that wants to present, or decide on, one hunk at a time.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        patch: Option<tauri_plugin_agent_tools::patch::PatchView>,
        prompt_kind: String,
        offers_always: bool,
        /// Why this call is being asked about when a grant or auto-approval
        /// would otherwise have let it run: a destructive shell command, or the
        /// check-in after a long streak of auto-approved calls. `None` for an
        /// ordinary prompt.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        reason: Option<String>,
        /// The sha256 (hex) of the tool name and its arguments as canonical
        /// JSON (keys sorted), taken when this prompt was raised. The approved
        /// call runs only if its arguments still hash to this value; otherwise
        /// it is refused unrun. `None` for a prompt not about one tool call's
        /// arguments.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        args_digest: Option<String>,
        /// The model's id for the tool call being asked about, so a client
        /// showing parallel calls of one tool ties the prompt to the right one.
        /// `None` for a prompt not about one tool call.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        call_id: Option<String>,
    },
    /// A host-registered tool was called and the run is waiting for the host to
    /// execute it. The client replies with a `tool_result` line carrying this
    /// `request_id`; until it does, the turn is parked on this one call.
    ///
    /// `tool_name` is the name the *host* declared, not the `host__`-prefixed
    /// name the model calls: the host dispatches on the name it chose and never
    /// has to know this layer's prefixing rule.
    ToolRequest {
        request_id: String,
        tool_name: String,
        /// The arguments the model produced, already parsed from the call's
        /// JSON string. Validated against nothing here -- the host owns the
        /// schema it declared and is the only party that can enforce it.
        args: serde_json::Value,
        /// Which run raised the request: `None` for the main run, the child's
        /// run id for a subagent. Attribution only -- the host answers by
        /// `request_id` alone, and a child's request is emitted unwrapped at
        /// the top level so the same answer path serves both.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        run_id: Option<String>,
    },
    /// A pending [`StreamEvent::ToolRequest`] was withdrawn: the host must not
    /// answer it any more, and a late answer is reported as not pending.
    /// `reason` is `aborted` | `interrupted` | `client_gone`.
    ToolRequestCancelled { request_id: String, reason: String },
    /// Host/UI-only structured data a host tool returned alongside its result,
    /// emitted right after that call's [`StreamEvent::ToolResult`] (same `id`).
    /// Never sent to the model; a display may render it or ignore it.
    ToolDetails {
        id: String,
        details: serde_json::Value,
    },
}

/// If `path` targets a file in the agent's skill or memory workspace, return the
/// kind (`"skill"`/`"memory"`) and the item name (file stem). None otherwise.
fn classify_agent_path(path: &str) -> Option<(&'static str, String)> {
    let norm = path.replace('\\', "/");
    for (needle, kind) in [
        (".jan/agent/skills/", "skill"),
        (".jan/agent/memory/", "memory"),
    ] {
        if let Some(idx) = norm.find(needle) {
            let rest = &norm[idx + needle.len()..];
            if rest.is_empty() || rest.ends_with('/') {
                return Some((kind, String::new()));
            }
            let stem = std::path::Path::new(rest)
                .file_stem()
                .and_then(|s| s.to_str())
                .unwrap_or(rest);
            return Some((kind, stem.to_string()));
        }
    }
    None
}

/// Human-facing one-line status for a tool call. Reads/writes of skill or memory
/// files get a semantic label (e.g. "Reading skill: deploy", "Updating memory:
/// decisions") instead of the raw tool name + path. Everything else falls back
/// to `name` + compact args.
pub fn describe_tool_call(name: &str, args: &serde_json::Value) -> String {
    // Dedicated skill/memory tools are self-describing via their name + `name` arg.
    let dedicated = match name {
        "memory_list" => Some(("Reading", "memory", String::new())),
        "skill_list" => Some(("Reading", "skill", String::new())),
        "memory_read" => Some(("Reading", "memory", arg_name(args))),
        "memory_write" => Some(("Updating", "memory", arg_name(args))),
        "skill_read" => Some(("Reading", "skill", arg_name(args))),
        "skill_write" => Some(("Updating", "skill", arg_name(args))),
        _ => None,
    };
    // Fallback: generic read/write/edit hitting the workspace by path.
    let labelled = dedicated.or_else(|| {
        args.get("path")
            .and_then(|v| v.as_str())
            .and_then(classify_agent_path)
            .map(|(kind, item)| {
                let verb = if matches!(name, "write" | "edit") {
                    "Updating"
                } else {
                    "Reading"
                };
                (verb, kind, item)
            })
    });
    if let Some((verb, kind, item)) = labelled {
        return if item.is_empty() {
            let plural = if kind == "memory" {
                "memory notes"
            } else {
                "skills"
            };
            format!("{verb} {plural}")
        } else {
            format!("{verb} {kind}: {item}")
        };
    }
    // Cap the rendered args: a `write` body or a `bash` command can carry file
    // contents or a token, and this line lands in terminals and CI logs. Each
    // string is passed through the credential scanner first, line by line as
    // it was written, so a flagged value is masked before it is cut short.
    let rendered = redact_strings(args).to_string();
    let mut chars = rendered.chars();
    let clipped: String = chars.by_ref().take(200).collect();
    if chars.next().is_some() {
        format!("{name} {clipped}\u{2026}")
    } else {
        format!("{name} {rendered}")
    }
}

/// `args` with every string value passed through the secret redactor.
fn redact_strings(args: &serde_json::Value) -> serde_json::Value {
    use serde_json::Value;
    match args {
        Value::String(s) => Value::String(tauri_plugin_agent_tools::secrets::redact_secrets(s)),
        Value::Array(items) => Value::Array(items.iter().map(redact_strings).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(k, v)| (k.clone(), redact_strings(v))).collect()),
        other => other.clone(),
    }
}

fn arg_name(args: &serde_json::Value) -> String {
    args.get("name")
        .and_then(|v| v.as_str())
        .map(|s| s.trim().trim_end_matches(".md").to_string())
        .unwrap_or_default()
}

#[derive(Clone, Debug, Default, serde::Serialize, serde::Deserialize, schemars::JsonSchema)]
pub struct Usage {
    pub prompt_tokens: Option<u64>,
    pub completion_tokens: Option<u64>,
    pub total_tokens: Option<u64>,
    /// Prompt tokens the provider read from its cache
    /// (`prompt_tokens_details.cached_tokens`). `None` when the provider did
    /// not say, which is not the same as nothing having been cached.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cached_prompt_tokens: Option<u64>,
    /// Prompt tokens written to the provider's cache. Part of the prompt
    /// total, never added to it again.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub cache_write_tokens: Option<u64>,
    /// Prompt tokens of the requests that asked for the rest of this reply:
    /// billed like the prompt, and no part of it. For the run's own accounts.
    #[serde(skip)]
    pub reread_tokens: Option<u64>,
}

impl Usage {
    /// Read a completion's `usage`, normalizing every provider convention to
    /// "`prompt_tokens` is the full prompt, cache shares included":
    ///
    /// * OpenAI-compatible: `prompt_tokens` already includes cached tokens;
    ///   reads are `prompt_tokens_details.cached_tokens`.
    /// * DeepSeek: `prompt_cache_hit_tokens` (+ `prompt_cache_miss_tokens`).
    /// * Anthropic native (`input_tokens`, no `prompt_tokens`): `input_tokens`
    ///   EXCLUDES `cache_read_input_tokens` and `cache_creation_input_tokens`,
    ///   so all three are summed into the prompt total.
    ///
    /// (genai already does the Anthropic sum before this runs.)
    pub(crate) fn from_completion(completion: &serde_json::Value) -> Option<Self> {
        let usage = completion.get("usage")?;
        let details = usage.get("prompt_tokens_details");
        let num = |v: Option<&serde_json::Value>| v.and_then(|v| v.as_u64());
        let cache_read_native = num(usage.get("cache_read_input_tokens"));
        let cache_write = num(usage.get("cache_creation_input_tokens"))
            .or_else(|| num(details.and_then(|d| d.get("cache_creation_tokens"))));
        let cached = num(details.and_then(|d| d.get("cached_tokens")))
            .or_else(|| num(usage.get("prompt_cache_hit_tokens")))
            .or(cache_read_native);

        let mut prompt = num(usage.get("prompt_tokens"));
        let mut completion_tokens = num(usage.get("completion_tokens"));
        let mut total = num(usage.get("total_tokens"));
        if prompt.is_none() {
            if let Some(input) = num(usage.get("input_tokens")) {
                // Anthropic's convention: cache is reported outside input.
                prompt = Some(
                    input
                        .saturating_add(cache_read_native.unwrap_or(0))
                        .saturating_add(cache_write.unwrap_or(0)),
                );
                completion_tokens = completion_tokens.or_else(|| num(usage.get("output_tokens")));
                if total.is_none() {
                    total = Some(
                        prompt.unwrap_or(0).saturating_add(completion_tokens.unwrap_or(0)),
                    );
                }
            }
        }
        Some(Self {
            prompt_tokens: prompt,
            completion_tokens,
            total_tokens: total,
            cached_prompt_tokens: cached,
            cache_write_tokens: cache_write,
            reread_tokens: num(usage.get("reread_tokens")),
        })
    }
}

/// Test-only, and reachable from the sibling test in `core::cli::run_report`
/// that checks the documented tag list against these variants: the table has to
/// live with the enum it enumerates, but the contract it defends is the one the
/// CLI channel documents.
#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::core::agent::interaction::{AskRequest, OptionItem, Question};
    use crate::core::agent::todo::{TodoItem, TodoList, TodoPhase, TodoStatus};
    use serde_json::json;

    /// One instance of every variant, paired with the variant's name as the
    /// enum spells it. The tag is read from serde when this list is serialized,
    /// so a variant's tag is never restated here -- only its coverage is.
    ///
    /// [`every_variant_is_sampled`] is what keeps this list honest: it matches
    /// every variant with no wildcard arm, so adding one to `StreamEvent` fails
    /// the build until it is added here too.
    pub(crate) fn sample_events() -> Vec<(&'static str, StreamEvent)> {
        vec![
            (
                "PromptSnapshot",
                StreamEvent::PromptSnapshot {
                    id: "p1".into(),
                    hash: "fnv1a64:0000000000000001".into(),
                    redactions: 0,
                },
            ),
            ("Token", StreamEvent::Token { text: "hi".into() }),
            ("Reasoning", StreamEvent::Reasoning { text: "hmm".into() }),
            ("Step", StreamEvent::Step { index: 1, max: 0 }),
            (
                "ToolCallStarted",
                StreamEvent::ToolCallStarted {
                    id: "t1".into(),
                    name: "read".into(),
                },
            ),
            (
                "ToolCallArgsDelta",
                StreamEvent::ToolCallArgsDelta {
                    id: "t1".into(),
                    delta: "{\"pa".into(),
                },
            ),
            (
                "ToolCall",
                StreamEvent::ToolCall {
                    id: "t1".into(),
                    name: "read".into(),
                    args: json!({ "path": "a.txt" }),
                },
            ),
            (
                "ToolOutputDelta",
                StreamEvent::ToolOutputDelta {
                    id: "t1".into(),
                    delta: "line\n".into(),
                },
            ),
            (
                "ToolResult",
                StreamEvent::ToolResult {
                    id: "t1".into(),
                    content: "ok".into(),
                    is_error: false,
                    diff: Some("-a\n+b\n".into()),
                },
            ),
            (
                "SubagentStart",
                StreamEvent::SubagentStart {
                    run_id: "r1".into(),
                    name: "scout".into(),
                    task: Some("look".into()),
                },
            ),
            (
                "SubagentQueued",
                StreamEvent::SubagentQueued {
                    run_id: "r1".into(),
                    name: "scout".into(),
                    task: None,
                    waiting: 2,
                },
            ),
            (
                "SubagentTitle",
                StreamEvent::SubagentTitle {
                    run_id: "r1".into(),
                    name: "scout".into(),
                    title: "Map the lexer".into(),
                },
            ),
            (
                "SubagentEnd",
                StreamEvent::SubagentEnd {
                    run_id: "r1".into(),
                    name: "scout".into(),
                },
            ),
            (
                "SubagentFinished",
                StreamEvent::SubagentFinished {
                    run_id: "r1".into(),
                    name: "scout".into(),
                    status: "done".into(),
                    usage: Some(serde_json::json!({ "total_tokens": 12 })),
                    detail: None,
                },
            ),
            (
                "Subagent",
                StreamEvent::Subagent {
                    run_id: "r1".into(),
                    name: "scout".into(),
                    event: Box::new(StreamEvent::Token { text: "hi".into() }),
                },
            ),
            (
                "RunResources",
                StreamEvent::RunResources {
                    resources: tauri_plugin_agent_tools::resources::RunResources {
                        commands: 2,
                        measured_commands: 1,
                        cpu_ms: 40,
                        peak_memory_bytes: 1024,
                        processes: 1,
                        unmeasured_reason: Some("exited too fast".into()),
                    },
                },
            ),
            (
                "Compaction",
                StreamEvent::Compaction {
                    phase: CompactionPhase::Finished,
                    reason: CompactionReason::SessionBudget,
                    messages: Some(12),
                },
            ),
            (
                "Retry",
                StreamEvent::Retry {
                    attempt: 2,
                    max_attempts: 10,
                    delay_ms: 250,
                    reason: "Upstream returned HTTP 503: busy".into(),
                },
            ),
            (
                "MessagesUpdated",
                StreamEvent::MessagesUpdated {
                    messages: vec![json!({ "role": "user", "content": "hi" })],
                },
            ),
            (
                "AskRequest",
                StreamEvent::AskRequest {
                    request_id: "ask-1".into(),
                    request: AskRequest {
                        questions: vec![Question {
                            id: "q1".into(),
                            question: "which?".into(),
                            options: vec![OptionItem {
                                label: "a".into(),
                                description: None,
                            }],
                            multi: false,
                            recommended: Some(0),
                        }],
                    },
                    timeout_secs: Some(30),
                },
            ),
            (
                "AskResolved",
                StreamEvent::AskResolved {
                    request_id: "ask-1".into(),
                },
            ),
            (
                "TodoUpdate",
                StreamEvent::TodoUpdate {
                    list: TodoList {
                        phases: vec![TodoPhase {
                            name: "Implement".into(),
                            tasks: vec![TodoItem {
                                content: "wire the record".into(),
                                status: TodoStatus::InProgress,
                            }],
                        }],
                    },
                },
            ),
            (
                "TurnUsage",
                StreamEvent::TurnUsage {
                    usage: Usage {
                        prompt_tokens: Some(120),
                        completion_tokens: Some(8),
                        total_tokens: Some(128),
                        cached_prompt_tokens: Some(64),
                        cache_write_tokens: None,
                        reread_tokens: None,
                    },
                    execution_id: Some("exec-1".into()),
                },
            ),
            (
                "Done",
                StreamEvent::Done {
                    stop_reason: "stop".into(),
                    usage: None,
                },
            ),
            (
                "Error",
                StreamEvent::Error {
                    code: "upstream_error".into(),
                    message: "boom".into(),
                },
            ),
            (
                "RunEnded",
                StreamEvent::RunEnded {
                    reason: "turn_limit".into(),
                    label: "Stopped: the turn limit was reached before the work was done.".into(),
                    exit_code: 53,
                },
            ),
            (
                "PermissionRequest",
                StreamEvent::PermissionRequest {
                    request_id: "perm-1".into(),
                    tool_name: "bash".into(),
                    capability: "exec".into(),
                    path: None,
                    command: Some("ls".into()),
                    diff: None,
                    patch: None,
                    prompt_kind: "exec".into(),
                    offers_always: true,
                    reason: None,
                    args_digest: None,
                    call_id: None,
                },
            ),
            (
                "ToolRequest",
                StreamEvent::ToolRequest {
                    request_id: "host-1".into(),
                    tool_name: "observe".into(),
                    args: serde_json::json!({ "camera": "front" }),
                    run_id: Some("run-1".into()),
                },
            ),
            (
                "ToolRequestCancelled",
                StreamEvent::ToolRequestCancelled {
                    request_id: "host-1".into(),
                    reason: "aborted".into(),
                },
            ),
            (
                "ToolDetails",
                StreamEvent::ToolDetails {
                    id: "t1".into(),
                    details: serde_json::json!({ "pose": [0, 1] }),
                },
            ),
            (
                "RequestProvenance",
                StreamEvent::RequestProvenance {
                    run_id: Some("run-1".into()),
                    session_id: Some("session-9".into()),
                    provider: Some("anthropic".into()),
                    model: "claude-sonnet-5".into(),
                    api_type: Some("anthropic".into()),
                    request_sha256: "0".repeat(64),
                    body_bytes: 41,
                    tools_sha256: Some("1".repeat(64)),
                    images: vec![ProvenanceImage {
                        sha256: "2".repeat(64),
                        mime_type: "image/png".into(),
                        bytes: 3,
                        tool_call_id: Some("call_7".into()),
                    }],
                },
            ),
        ]
    }

    /// Exhaustive on purpose: a variant added to `StreamEvent` stops this
    /// matching, and the error names the arm that is missing, which is the
    /// prompt to add it to [`sample_events`] as well.
    #[allow(dead_code)]
    fn every_variant_is_sampled(ev: &StreamEvent) {
        match ev {
            StreamEvent::Token { .. }
            | StreamEvent::Reasoning { .. }
            | StreamEvent::Step { .. }
            | StreamEvent::ToolCallStarted { .. }
            | StreamEvent::ToolCallArgsDelta { .. }
            | StreamEvent::ToolCall { .. }
            | StreamEvent::ToolOutputDelta { .. }
            | StreamEvent::ToolResult { .. }
            | StreamEvent::SubagentStart { .. }
            | StreamEvent::SubagentQueued { .. }
            | StreamEvent::SubagentTitle { .. }
            | StreamEvent::SubagentEnd { .. }
            | StreamEvent::SubagentFinished { .. }
            | StreamEvent::Subagent { .. }
            | StreamEvent::PromptSnapshot { .. }
            | StreamEvent::RunResources { .. }
            | StreamEvent::Compaction { .. }
            | StreamEvent::Retry { .. }
            | StreamEvent::MessagesUpdated { .. }
            | StreamEvent::AskRequest { .. }
            | StreamEvent::AskResolved { .. }
            | StreamEvent::TodoUpdate { .. }
            | StreamEvent::TurnUsage { .. }
            | StreamEvent::Done { .. }
            | StreamEvent::Error { .. }
            | StreamEvent::RunEnded { .. }
            | StreamEvent::PermissionRequest { .. }
            | StreamEvent::ToolRequest { .. }
            | StreamEvent::ToolRequestCancelled { .. }
            | StreamEvent::ToolDetails { .. }
            | StreamEvent::RequestProvenance { .. } => {}
        }
    }

    /// A consumer validates what it receives against these shapes, so every
    /// variant has to survive a write/read pair unchanged -- optional fields
    /// included, since a `skip_serializing_if` field that cannot be read back is
    /// how a consumer ends up with a struct it cannot deserialize at all.
    #[test]
    fn every_variant_round_trips_through_the_wire() {
        let samples = sample_events();
        assert!(samples.len() >= 24, "{} variants sampled", samples.len());
        for (name, ev) in samples {
            let line = serde_json::to_string(&ev).expect(name);
            let back: StreamEvent = serde_json::from_str(&line)
                .unwrap_or_else(|e| panic!("{name} does not read back: {e}\n{line}"));
            assert_eq!(
                serde_json::to_value(&back).unwrap(),
                serde_json::to_value(&ev).unwrap(),
                "{name} changed across a round trip"
            );
        }
    }

    /// `sample_events` pairs each instance with its variant name, and this is
    /// what makes the pairing meaningful: the names it uses are the ones the
    /// enum declares, and no two variants share a tag.
    #[test]
    fn sampled_names_are_distinct_and_match_their_tags() {
        let mut names: Vec<&str> = sample_events().iter().map(|(name, _)| *name).collect();
        let total = names.len();
        names.sort_unstable();
        names.dedup();
        assert_eq!(names.len(), total, "a variant is sampled twice");

        let mut tags: Vec<String> = sample_events()
            .iter()
            .map(|(name, ev)| {
                serde_json::to_value(ev).unwrap()["type"]
                    .as_str()
                    .unwrap_or_else(|| panic!("{name} has no tag"))
                    .to_string()
            })
            .collect();
        let total = tags.len();
        tags.sort();
        tags.dedup();
        assert_eq!(tags.len(), total, "two variants share one tag");
    }

    #[test]
    fn token_serializes_with_snake_case_tag() {
        let v = serde_json::to_value(StreamEvent::Token { text: "hi".into() }).unwrap();
        assert_eq!(v, json!({ "type": "token", "text": "hi" }));
    }

    #[test]
    fn reasoning_serializes_with_snake_case_tag() {
        let v = serde_json::to_value(StreamEvent::Reasoning { text: "hmm".into() }).unwrap();
        assert_eq!(v, json!({ "type": "reasoning", "text": "hmm" }));
    }

    #[test]
    fn step_serializes_with_snake_case_tag() {
        let v = serde_json::to_value(StreamEvent::Step { index: 1, max: 8 }).unwrap();
        assert_eq!(v, json!({ "type": "step", "index": 1, "max": 8 }));
    }

    #[test]
    fn describe_labels_dedicated_skill_and_memory_tools() {
        assert_eq!(
            describe_tool_call("memory_write", &json!({"name": "decisions"})),
            "Updating memory: decisions"
        );
        assert_eq!(
            describe_tool_call("memory_read", &json!({"name": "drift.md"})),
            "Reading memory: drift"
        );
        assert_eq!(
            describe_tool_call("skill_write", &json!({"name": "deploy"})),
            "Updating skill: deploy"
        );
        assert_eq!(
            describe_tool_call("memory_list", &json!({})),
            "Reading memory notes"
        );
        assert_eq!(
            describe_tool_call("skill_list", &json!({})),
            "Reading skills"
        );
    }

    #[test]
    fn describe_labels_fallback_path_ops() {
        assert_eq!(
            describe_tool_call("read", &json!({"path": ".jan/agent/skills/deploy.md"})),
            "Reading skill: deploy"
        );
        assert_eq!(
            describe_tool_call("write", &json!({"path": ".jan/agent/memory/decisions.md"})),
            "Updating memory: decisions"
        );
    }

    #[test]
    fn describe_masks_secrets_in_write_args() {
        let token = format!("{}{}", "ghp_", "9d7f6a5b4c3e2d1f0a9b8c7d6e5f4a3b2c1d0e");
        let content = format!("# config
GITHUB_TOKEN={token}
port = 8080
");
        let out = describe_tool_call("write", &json!({"path": "app.env", "content": content}));
        assert!(!out.contains(&token), "{out}");
        assert!(!out.contains("9d7f6a5b4c3e"), "{out}");
        // The rest stays readable.
        assert!(out.contains("app.env") && out.contains("port = 8080"), "{out}");
    }

    #[test]
    fn describe_clips_huge_args() {
        let out = describe_tool_call("write", &json!({"content": "x".repeat(5000)}));
        assert!(out.chars().count() < 220);
        assert!(out.ends_with('\u{2026}'));
    }

    #[test]
    fn describe_falls_back_for_non_workspace_calls() {
        assert_eq!(
            describe_tool_call("read", &json!({"path": "src/main.rs"})),
            "read {\"path\":\"src/main.rs\"}"
        );
        assert_eq!(
            describe_tool_call("search", &json!({"q": "rust"})),
            "search {\"q\":\"rust\"}"
        );
    }

    #[test]
    fn tool_call_started_serializes_to_wire_shape() {
        let v = serde_json::to_value(StreamEvent::ToolCallStarted {
            id: "c1".into(),
            name: "write".into(),
        })
        .unwrap();
        assert_eq!(
            v,
            json!({ "type": "tool_call_started", "id": "c1", "name": "write" })
        );
    }

    #[test]
    fn tool_call_and_result_serialize_to_wire_shape() {
        let call = serde_json::to_value(StreamEvent::ToolCall {
            id: "c1".into(),
            name: "search".into(),
            args: json!({ "q": "rust" }),
        })
        .unwrap();
        assert_eq!(
            call,
            json!({ "type": "tool_call", "id": "c1", "name": "search", "args": { "q": "rust" } })
        );

        let result = serde_json::to_value(StreamEvent::ToolResult {
            id: "c1".into(),
            content: "ok".into(),
            is_error: false,
            diff: None,
        })
        .unwrap();
        assert_eq!(
            result,
            json!({ "type": "tool_result", "id": "c1", "content": "ok", "is_error": false })
        );
    }

    #[test]
    fn done_and_error_serialize_to_wire_shape() {
        let done = serde_json::to_value(StreamEvent::Done {
            stop_reason: "stop".into(),
            usage: None,
        })
        .unwrap();
        assert_eq!(
            done,
            json!({ "type": "done", "stop_reason": "stop", "usage": null })
        );

        let err = serde_json::to_value(StreamEvent::Error {
            code: "error".into(),
            message: "boom".into(),
        })
        .unwrap();
        assert_eq!(
            err,
            json!({ "type": "error", "code": "error", "message": "boom" })
        );
    }

    #[test]
    fn permission_request_serializes_to_wire_shape() {
        let v = serde_json::to_value(StreamEvent::PermissionRequest {
            request_id: "perm-1".into(),
            tool_name: "write".into(),
            capability: "write".into(),
            path: Some("out.txt".into()),
            command: None,
            diff: Some("@@ created file @@\n+ hi".into()),
            patch: None,
            prompt_kind: "write".into(),
            offers_always: true,
            reason: None,
            args_digest: None,
            call_id: None,
        })
        .unwrap();
        assert_eq!(
            v,
            json!({
                "type": "permission_request",
                "request_id": "perm-1",
                "tool_name": "write",
                "capability": "write",
                "path": "out.txt",
                "diff": "@@ created file @@\n+ hi",
                "prompt_kind": "write",
                "offers_always": true
            })
        );
    }

    /// `run_id` is additive: a main-run request serializes exactly as it did
    /// before the field existed, so a v1 host sees no change.
    #[test]
    fn host_tool_events_serialize_to_wire_shape() {
        let main = serde_json::to_value(StreamEvent::ToolRequest {
            request_id: "host-1".into(),
            tool_name: "observe".into(),
            args: json!({}),
            run_id: None,
        })
        .unwrap();
        assert_eq!(
            main,
            json!({ "type": "tool_request", "request_id": "host-1", "tool_name": "observe", "args": {} })
        );
        let old: StreamEvent = serde_json::from_value(main).expect("no run_id reads back");
        assert!(matches!(old, StreamEvent::ToolRequest { run_id: None, .. }));

        let child = serde_json::to_value(StreamEvent::ToolRequest {
            request_id: "host-2".into(),
            tool_name: "observe".into(),
            args: json!({}),
            run_id: Some("sub-1".into()),
        })
        .unwrap();
        assert_eq!(child["run_id"], "sub-1");

        assert_eq!(
            serde_json::to_value(StreamEvent::ToolRequestCancelled {
                request_id: "host-1".into(),
                reason: "aborted".into(),
            })
            .unwrap(),
            json!({ "type": "tool_request_cancelled", "request_id": "host-1", "reason": "aborted" })
        );
        assert_eq!(
            serde_json::to_value(StreamEvent::ToolDetails {
                id: "c1".into(),
                details: json!({ "k": 1 }),
            })
            .unwrap(),
            json!({ "type": "tool_details", "id": "c1", "details": { "k": 1 } })
        );
    }

    #[test]
    fn subagent_bracket_events_serialize_to_wire_shape() {
        let start = serde_json::to_value(StreamEvent::SubagentStart {
            run_id: "sub-1".into(),
            name: "rust-reviewer".into(),
            task: None,
        })
        .unwrap();
        assert_eq!(
            start,
            json!({ "type": "subagent_start", "run_id": "sub-1", "name": "rust-reviewer" })
        );
        let queued = serde_json::to_value(StreamEvent::SubagentQueued {
            run_id: "sub-2".into(),
            name: "rust-reviewer".into(),
            task: None,
            waiting: 2,
        })
        .unwrap();
        assert_eq!(
            queued,
            json!({
                "type": "subagent_queued",
                "run_id": "sub-2",
                "name": "rust-reviewer",
                "waiting": 2
            })
        );
        let end = serde_json::to_value(StreamEvent::SubagentEnd {
            run_id: "sub-1".into(),
            name: "rust-reviewer".into(),
        })
        .unwrap();
        assert_eq!(
            end,
            json!({ "type": "subagent_end", "run_id": "sub-1", "name": "rust-reviewer" })
        );
    }

    #[test]
    fn subagent_finished_serializes_with_optional_usage_and_detail() {
        let ok = serde_json::to_value(StreamEvent::SubagentFinished {
            run_id: "sub-1".into(),
            name: "scout".into(),
            status: "done".into(),
            usage: Some(json!({ "total_tokens": 9 })),
            detail: None,
        })
        .unwrap();
        assert_eq!(
            ok,
            json!({
                "type": "subagent_finished", "run_id": "sub-1", "name": "scout",
                "status": "done", "usage": { "total_tokens": 9 }
            })
        );
        let bare = serde_json::to_value(StreamEvent::SubagentFinished {
            run_id: "sub-2".into(),
            name: "scout".into(),
            status: "turn_limit".into(),
            usage: None,
            detail: Some("ran out".into()),
        })
        .unwrap();
        assert_eq!(
            bare,
            json!({
                "type": "subagent_finished", "run_id": "sub-2", "name": "scout",
                "status": "turn_limit", "detail": "ran out"
            })
        );
    }

    #[test]
    fn wrapped_subagent_event_nests_inner_event() {
        let v = serde_json::to_value(StreamEvent::Subagent {
            run_id: "sub-1".into(),
            name: "reviewer".into(),
            event: Box::new(StreamEvent::Token { text: "hi".into() }),
        })
        .unwrap();
        assert_eq!(
            v,
            json!({
                "type": "subagent",
                "run_id": "sub-1",
                "name": "reviewer",
                "event": { "type": "token", "text": "hi" }
            })
        );
    }

    #[test]
    fn usage_parses_present_fields_and_none_when_absent() {
        let parsed = Usage::from_completion(&json!({
            "usage": { "prompt_tokens": 10, "completion_tokens": 5, "total_tokens": 15 }
        }))
        .unwrap();
        assert_eq!(parsed.prompt_tokens, Some(10));
        assert_eq!(parsed.completion_tokens, Some(5));
        assert_eq!(parsed.total_tokens, Some(15));

        assert!(Usage::from_completion(&json!({ "choices": [] })).is_none());
    }

    #[test]
    fn usage_keeps_cache_counts_only_when_reported() {
        let cached = Usage::from_completion(&json!({
            "usage": {
                "prompt_tokens": 5974, "completion_tokens": 8, "total_tokens": 5982,
                "prompt_tokens_details": { "cached_tokens": 5957 },
                "cache_creation_input_tokens": 12
            }
        }))
        .unwrap();
        assert_eq!(cached.cached_prompt_tokens, Some(5957));
        assert_eq!(cached.cache_write_tokens, Some(12));

        // A measured zero stays a zero.
        let zero = Usage::from_completion(&json!({
            "usage": { "prompt_tokens": 10, "prompt_tokens_details": { "cached_tokens": 0 } }
        }))
        .unwrap();
        assert_eq!(zero.cached_prompt_tokens, Some(0));

        // Nothing reported is nothing known, and is not serialized as zero.
        let silent = Usage::from_completion(&json!({
            "usage": { "prompt_tokens": 10, "completion_tokens": 1, "total_tokens": 11 }
        }))
        .unwrap();
        assert_eq!(silent.cached_prompt_tokens, None);
        assert_eq!(silent.cache_write_tokens, None);
        let wire = serde_json::to_value(&silent).unwrap();
        assert!(wire.get("cached_prompt_tokens").is_none());
        assert!(wire.get("cache_write_tokens").is_none());
    }

    #[test]
    fn usage_shapes_from_each_provider_normalize_to_prompt_including_cache() {
        // Anthropic native: input_tokens excludes cache.
        let a = Usage::from_completion(&json!({ "usage": {
            "input_tokens": 100, "output_tokens": 40,
            "cache_read_input_tokens": 900, "cache_creation_input_tokens": 50 } }))
        .unwrap();
        assert_eq!(a.prompt_tokens, Some(1050));
        assert_eq!(a.completion_tokens, Some(40));
        assert_eq!(a.total_tokens, Some(1090));
        assert_eq!(a.cached_prompt_tokens, Some(900));
        assert_eq!(a.cache_write_tokens, Some(50));
        // OpenAI: prompt_tokens already includes the cached share.
        let o = Usage::from_completion(&json!({ "usage": {
            "prompt_tokens": 1000, "completion_tokens": 5,
            "prompt_tokens_details": { "cached_tokens": 800 } } }))
        .unwrap();
        assert_eq!((o.prompt_tokens, o.cached_prompt_tokens), (Some(1000), Some(800)));
        // DeepSeek.
        let d = Usage::from_completion(&json!({ "usage": {
            "prompt_tokens": 1000, "completion_tokens": 5,
            "prompt_cache_hit_tokens": 640, "prompt_cache_miss_tokens": 360 } }))
        .unwrap();
        assert_eq!((d.prompt_tokens, d.cached_prompt_tokens), (Some(1000), Some(640)));
    }
}
