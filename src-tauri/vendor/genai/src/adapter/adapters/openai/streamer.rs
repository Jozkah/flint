use super::OpenAIAdapter;
use crate::adapter::AdapterKind;
use crate::adapter::adapters::support::{StreamerCapturedData, StreamerOptions};
use crate::adapter::inter_stream::{InterStreamEnd, InterStreamEvent};
use crate::chat::{ChatOptionsSet, StopReason, ToolCall, Usage};
use crate::webc::{Event, EventSourceStream};
use crate::{Error, ModelIden, Result};
use serde_json::Value;
use std::collections::VecDeque;
use std::pin::Pin;
use std::task::{Context, Poll};
use value_ext::JsonValueExt;

fn take_stream_error(message_data: &mut Value, model_iden: &ModelIden) -> Option<Error> {
	let error_body = message_data.x_take::<Value>("error").ok()?;
	Some(Error::ChatResponse {
		model_iden: model_iden.clone(),
		body: error_body,
	})
}

fn take_finish_reason_usage(message_data: &mut Value, adapter_kind: AdapterKind, capture_usage: bool) -> Option<Usage> {
	if !capture_usage {
		return None;
	}

	let path = match adapter_kind {
		AdapterKind::Groq => "/x_groq/usage",
		_ => "usage",
	};

	take_usage(message_data, path, adapter_kind)
}

fn take_usage(message_data: &mut Value, path: &str, adapter_kind: AdapterKind) -> Option<Usage> {
	message_data
		.x_take::<Value>(path)
		.ok()
		.and_then(|value| into_non_empty_usage(adapter_kind, value))
}

fn into_non_empty_usage(adapter_kind: AdapterKind, usage_value: Value) -> Option<Usage> {
	let usage = OpenAIAdapter::into_usage(adapter_kind, usage_value);
	usage_has_token_counts(&usage).then_some(usage)
}

fn usage_has_token_counts(usage: &Usage) -> bool {
	usage.prompt_tokens.is_some()
		|| usage.completion_tokens.is_some()
		|| usage.total_tokens.is_some()
		|| usage.prompt_tokens_details.is_some()
		|| usage.completion_tokens_details.is_some()
}

fn capture_usage_tail(
	captured_usage: &mut Option<Usage>,
	message_data: &mut Value,
	adapter_kind: AdapterKind,
	capture_usage: bool,
) {
	if !capture_usage || matches!(adapter_kind, AdapterKind::Groq) {
		return;
	}

	if captured_usage.as_ref().is_some_and(usage_has_token_counts) {
		return;
	}

	if let Some(usage) = take_usage(message_data, "usage", adapter_kind) {
		*captured_usage = Some(usage);
	}
}

/// FLINT PATCH: `function.arguments` is a JSON string per the OpenAI spec, but some
/// OpenAI-compatible servers send the parsed object (or a number/bool/null).
/// Upstream read it as `String` and silently turned anything else into "".
fn take_tool_call_arguments(function: &mut Value) -> String {
	match function.x_take::<Value>("arguments") {
		Ok(Value::String(s)) => s,
		Ok(Value::Null) | Err(_) => String::new(),
		Ok(other) => other.to_string(),
	}
}

/// FLINT PATCH: the signature Gemini puts on a call, where Google's OpenAI-compatible endpoint
/// has it. Gemini 3 refuses the results of a call that comes back without it.
fn take_thought_signatures(tool_call: &mut Value) -> Option<Vec<String>> {
	let signature = tool_call.x_take::<String>("/extra_content/google/thought_signature").ok()?;
	(!signature.is_empty()).then(|| vec![signature])
}

pub struct OpenAIStreamer {
	inner: EventSourceStream,
	options: StreamerOptions,

	// -- Set by the poll_next
	/// Flag to prevent polling the EventSource after a MessageStop event
	done: bool,
	captured_data: StreamerCapturedData,
	// FLINT PATCH: events produced by one SSE message beyond the first (several tool calls in one chunk).
	pending: VecDeque<InterStreamEvent>,
	/// FLINT PATCH: per tool-call index, the argument length the last chunk event carried.
	emitted_args: Vec<usize>,
}

impl OpenAIStreamer {
	pub fn new(inner: EventSourceStream, model_iden: ModelIden, options_set: ChatOptionsSet<'_, '_>) -> Self {
		Self {
			inner,
			done: false,
			options: StreamerOptions::new(model_iden, options_set),
			captured_data: Default::default(),
			pending: VecDeque::new(),
			emitted_args: Vec::new(),
		}
	}

	/// Captures a single tool call into `captured_data.tool_calls`, merging with existing if needed.
	/// Returns the (possibly merged) tool call for use in events, or `None` for a call whose
	/// `index` the stream cannot be trusted with (see [`capture_into`]).
	///
	/// FLINT PATCH: `Err` when the call's accumulated arguments would pass
	/// [`MAX_TOOL_CALL_ARGS`]; the stream then ends with that error.
	fn capture_tool_call(
		&mut self,
		index: usize,
		call_id: String,
		fn_name: String,
		arguments: String,
		thought_signatures: Option<Vec<String>>,
	) -> std::result::Result<Option<ToolCall>, String> {
		let tool_call = ToolCall {
			call_id,
			fn_name,
			fn_arguments: Value::String(arguments),
			thought_signatures,
		};

		if !self.options.capture_tool_calls {
			return Ok(Some(tool_call));
		}

		let calls = self.captured_data.tool_calls.get_or_insert_with(Vec::new);
		try_capture(calls, &mut self.emitted_args, index, tool_call)
	}
}

/// FLINT PATCH: the most tool calls one response may hold, and how far past the end an
/// `index` may point. The index is the server's word and is used to size a vector, so a
/// hostile or buggy server sending `"index": 4000000000` would otherwise allocate gigabytes.
const MAX_TOOL_CALLS: usize = 256;
const MAX_INDEX_GAP: usize = 64;

/// FLINT PATCH (local change to the vendored crate): the most argument text one streamed
/// tool call may accumulate. Past it the stream fails with a clear error instead of growing
/// without bound on a hostile or broken server.
const MAX_TOOL_CALL_ARGS: usize = 4 * 1024 * 1024;
/// FLINT PATCH: below this many argument bytes every chunk is re-emitted; above it a chunk
/// event (which carries the *accumulated* arguments, a copy) is emitted only once the
/// arguments grew by a sixteenth since the last one. Emitting a full copy per chunk made a
/// many-chunk stream quadratic; the authoritative calls come from the stream end anyway.
const EMIT_EVERY_CHUNK_BELOW: usize = 8 * 1024;

fn too_long(name: &str) -> String {
	format!(
		"the tool call {} streamed more than {} MB of arguments; it was dropped and the response stopped",
		if name.is_empty() { "(unnamed)" } else { name },
		MAX_TOOL_CALL_ARGS / (1024 * 1024)
	)
}

/// Merge `tool_call` into `calls` at `index` (arguments accumulate in place), or add it. A
/// call whose index is far past the end, or would take the list over [`MAX_TOOL_CALLS`], is
/// skipped. `Ok(None)` also means "merged, no event this chunk" (see
/// [`EMIT_EVERY_CHUNK_BELOW`]); `emitted` is the argument length last emitted per index.
fn try_capture(
	calls: &mut Vec<ToolCall>,
	emitted: &mut Vec<usize>,
	index: usize,
	tool_call: ToolCall,
) -> std::result::Result<Option<ToolCall>, String> {
	if emitted.len() < calls.len() {
		emitted.resize(calls.len(), 0);
	}
	if let Some(existing_call) = calls.get_mut(index) {
		// Merge with existing: accumulate arguments as strings, in place.
		let chunk = tool_call.fn_arguments.as_str().unwrap_or_default();
		if let Value::String(existing_args) = &mut existing_call.fn_arguments {
			if existing_args.len().saturating_add(chunk.len()) > MAX_TOOL_CALL_ARGS {
				return Err(too_long(&existing_call.fn_name));
			}
			existing_args.push_str(chunk);
		}
		// Update call_id and fn_name on first chunk that has them
		let named = !tool_call.fn_name.is_empty();
		if named {
			existing_call.call_id = tool_call.call_id;
			existing_call.fn_name = tool_call.fn_name;
		}
		if tool_call.thought_signatures.is_some() {
			existing_call.thought_signatures = tool_call.thought_signatures;
		}
		let len = existing_call.fn_arguments.as_str().map_or(0, str::len);
		let last = emitted[index];
		let emit = named || len < EMIT_EVERY_CHUNK_BELOW || len.saturating_sub(last) >= len / 16;
		if emit {
			emitted[index] = len;
			Ok(Some(existing_call.clone()))
		} else {
			Ok(None)
		}
	} else if index > calls.len() + MAX_INDEX_GAP || index >= MAX_TOOL_CALLS {
		tracing::warn!("skipping tool call with implausible index {index} ({} captured)", calls.len());
		Ok(None)
	} else {
		let len = tool_call.fn_arguments.as_str().map_or(0, str::len);
		if len > MAX_TOOL_CALL_ARGS {
			return Err(too_long(&tool_call.fn_name));
		}
		// New tool call - resize to handle potential gaps (though unlikely in streaming)
		calls.resize(index + 1, tool_call.clone());
		emitted.resize(index + 1, 0);
		emitted[index] = len;
		Ok(Some(tool_call))
	}
}

/// FLINT PATCH: the slot for a streamed tool call that carries no `index` (the Gemini
/// OpenAI-compatible endpoint omits it, and sends each parallel call in its own chunk, so the
/// array position is always 0 and every call merged into the first). An id already captured
/// continues that call; a new id or a name starts a new one. A bare argument delta continues
/// the last call, unless it shares its chunk with other entries: then its array position
/// names the call, as before.
fn unindexed_slot(calls: &[ToolCall], tc: &Value, position: usize, batch_len: usize) -> u32 {
	fn text(value: Option<&Value>) -> Option<&str> {
		value.and_then(Value::as_str).filter(|s| !s.is_empty())
	}
	let slot = if let Some(id) = text(tc.get("id")) {
		calls.iter().position(|c| c.call_id == id).unwrap_or(calls.len())
	} else if text(tc.get("function").and_then(|f| f.get("name"))).is_some() {
		calls.len()
	} else if batch_len > 1 {
		position
	} else {
		calls.len().saturating_sub(1)
	};
	slot as u32
}

/// The capture as the original tests drive it: every call starts from a fresh emit record.
#[cfg(test)]
fn capture_into(calls: &mut Vec<ToolCall>, index: usize, tool_call: ToolCall) -> Option<ToolCall> {
	let mut emitted = vec![0; calls.len()];
	try_capture(calls, &mut emitted, index, tool_call).ok().flatten()
}

impl futures::Stream for OpenAIStreamer {
	type Item = Result<InterStreamEvent>;

	fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
		// FLINT PATCH: drain events queued by the previous message first.
		if let Some(event) = self.pending.pop_front() {
			return Poll::Ready(Some(Ok(event)));
		}
		if self.done {
			// The last poll was definitely the end, so end the stream.
			// This will prevent triggering a stream ended error
			return Poll::Ready(None);
		}
		while let Poll::Ready(event) = Pin::new(&mut self.inner).poll_next(cx) {
			match event {
				Some(Ok(Event::Open)) => return Poll::Ready(Some(Ok(InterStreamEvent::Start))),
				Some(Ok(Event::Message(message))) => {
					// -- End Message
					// According to OpenAI Spec, this is the end message
					if message.data == "[DONE]" {
						self.done = true;

						// -- Build the usage and captured_content
						// TODO: Needs to clarify wh for usage we do not adopt the same strategy from captured content below
						let captured_usage = if self.options.capture_usage {
							self.captured_data.usage.take()
						} else {
							None
						};

						// -- Process the captured_tool_calls
						// NOTE: here we attempt to parse the `fn_arguments` if it is string, because it means that it was accumulated
						let captured_tool_calls = if let Some(tools_calls) = self.captured_data.tool_calls.take() {
							let tools_calls: Vec<ToolCall> = tools_calls
								.into_iter()
								.map(|tool_call| {
									// extrat
									let ToolCall {
										call_id,
										fn_name,
										fn_arguments,
										thought_signatures,
									} = tool_call;
									// parse fn_arguments if needed
									let fn_arguments = match fn_arguments {
										Value::String(fn_arguments_string) => {
											// NOTE: Here we are resilient for now, if we cannot parse, just return the original String
											match serde_json::from_str::<Value>(&fn_arguments_string) {
												Ok(fn_arguments) => fn_arguments,
												Err(_) => Value::String(fn_arguments_string),
											}
										}
										_ => fn_arguments,
									};

									ToolCall {
										call_id,
										fn_name,
										fn_arguments,
										thought_signatures,
									}
								})
								.collect();
							Some(tools_calls)
						} else {
							None
						};

						// Return the internal stream end
						let inter_stream_end = InterStreamEnd {
							captured_usage,
							captured_stop_reason: self.captured_data.stop_reason.take().map(StopReason::from),
							captured_text_content: self.captured_data.content.take(),
							captured_reasoning_content: self.captured_data.reasoning_content.take(),
							captured_tool_calls,
							captured_thought_signatures: None,
							captured_response_id: None,
						};

						return Poll::Ready(Some(Ok(InterStreamEvent::End(inter_stream_end))));
					}

					// -- Other Content Messages
					// Parse to get the choice
					let mut message_data: Value =
						serde_json::from_str(&message.data).map_err(|serde_error| Error::StreamParse {
							model_iden: self.options.model_iden.clone(),
							serde_error,
						})?;

					if let Some(error) = take_stream_error(&mut message_data, &self.options.model_iden) {
						return Poll::Ready(Some(Err(error)));
					}

					let first_choice: Option<Value> = message_data.x_take("/choices/0").ok();

					let adapter_kind = self.options.model_iden.adapter_kind;

					// If we have a first choice, then it's a normal message
					if let Some(mut first_choice) = first_choice {
						// -- Finish Reason
						// If finish_reason exists, it's the end of this choice.
						// Since we support only a single choice, we can proceed,
						// as there might be other messages, and the last one contains data: `[DONE]`
						// NOTE: xAI has no `finish_reason` when not finished, so, need to just account for both null/absent
						if let Ok(Some(finish_reason)) = first_choice.x_take::<Option<String>>("finish_reason") {
							self.captured_data.stop_reason = Some(finish_reason);
							// NOTE: Some providers (e.g., Ollama) send tool_calls AND finish_reason in the same message.
							// We need to capture tool_calls here before continuing to the next message.
							// Capture tool_calls that arrive in the same chunk as finish_reason.
							// After capturing, emit the first ToolCallChunk so downstream
							// consumers (e.g. agent loops) see the tool call event.
							// FLINT PATCH: keep an event for every call, not only the first.
							let mut tool_call_events: Vec<ToolCall> = Vec::new();
							if let Ok(delta_tool_calls) = first_choice.x_take::<Value>("/delta/tool_calls")
								&& delta_tool_calls != Value::Null
								&& let Some(delta_tool_calls) = delta_tool_calls.as_array()
							{
								for (position, tool_call_obj_val) in delta_tool_calls.iter().enumerate() {
									let mut tool_call_obj = tool_call_obj_val.clone();
									if let (Ok(index), Ok(mut function)) = (
										tool_call_obj.x_take::<u32>("index").or_else(|_| {
											Ok::<u32, ()>(unindexed_slot(
												self.captured_data.tool_calls.as_deref().unwrap_or_default(),
												tool_call_obj_val,
												position,
												delta_tool_calls.len(),
											))
										}),
										tool_call_obj.x_take::<Value>("function"),
									) {
										let call_id = tool_call_obj
											.x_take::<String>("id")
											.unwrap_or_else(|_| format!("call_{index}"));
										let fn_name = function.x_take::<String>("name").unwrap_or_default();
										let arguments = take_tool_call_arguments(&mut function);
										let signatures = take_thought_signatures(&mut tool_call_obj);

										match self.capture_tool_call(index as usize, call_id, fn_name, arguments, signatures) {
											Ok(tc) => tool_call_events.extend(tc),
											Err(why) => {
												self.done = true;
												return Poll::Ready(Some(Err(Error::Internal(why))));
											}
										}
									}
								}
							}

							if let Some(usage) =
								take_finish_reason_usage(&mut message_data, adapter_kind, self.options.capture_usage)
							{
								self.captured_data.usage = Some(usage);
							}

							// NOTE: Some providers (e.g., mistral) send delta/content AND finish_reason
							// in the same SSE message. We must capture and emit that final content chunk
							// before continuing to the next message, otherwise it is silently lost.
							let content = first_choice.x_take::<Option<String>>("/delta/content").ok().flatten();
							let reasoning_content = first_choice
								.x_take::<Option<String>>("/delta/reasoning_content")
								.ok()
								.flatten()
								.or_else(|| first_choice.x_take::<Option<String>>("/delta/reasoning").ok().flatten());

							self.pending
								.extend(tool_call_events.into_iter().map(InterStreamEvent::ToolCallChunk));

							if let Some(content) = content
								&& !content.is_empty()
							{
								if self.options.capture_content {
									match self.captured_data.content {
										Some(ref mut c) => c.push_str(&content),
										None => self.captured_data.content = Some(content.clone()),
									}
								}
								return Poll::Ready(Some(Ok(InterStreamEvent::Chunk(content))));
							} else if let Some(reasoning_content) = reasoning_content
								&& !reasoning_content.is_empty()
							{
								if self.options.capture_reasoning_content {
									match self.captured_data.reasoning_content {
										Some(ref mut c) => c.push_str(&reasoning_content),
										None => self.captured_data.reasoning_content = Some(reasoning_content.clone()),
									}
								}
								return Poll::Ready(Some(Ok(InterStreamEvent::ReasoningChunk(reasoning_content))));
							}

							// Tool calls captured in the finish_reason chunk are queued in
							// `pending` above; emit the first now so the agent loop sees them.
							if let Some(event) = self.pending.pop_front() {
								return Poll::Ready(Some(Ok(event)));
							}

							continue;
						}
						// -- Tool Call
						else if let Ok(delta_tool_calls) = first_choice.x_take::<Value>("/delta/tool_calls")
							&& delta_tool_calls != Value::Null
						{
							// FLINT PATCH: a provider may batch several tool calls into one chunk
							// (`delta.tool_calls` holds one entry per call, each with its own `index`).
							// Upstream only looked at `.first()`, dropping the rest. Capture every entry,
							// emit the first now and queue the remainder in `pending`.
							if let Some(delta_tool_calls) = delta_tool_calls.as_array() {
								for (position, tool_call_obj_val) in delta_tool_calls.iter().enumerate() {
									let mut tool_call_obj = tool_call_obj_val.clone();

									// Extract tool call data. A missing `index` (seen on some
									// compatible servers) falls back to the array position.
									if let (Ok(index), Ok(mut function)) = (
										tool_call_obj.x_take::<u32>("index").or_else(|_| {
											Ok::<u32, ()>(unindexed_slot(
												self.captured_data.tool_calls.as_deref().unwrap_or_default(),
												tool_call_obj_val,
												position,
												delta_tool_calls.len(),
											))
										}),
										tool_call_obj.x_take::<Value>("function"),
									) {
										let call_id = tool_call_obj
											.x_take::<String>("id")
											.unwrap_or_else(|_| format!("call_{index}"));
										let fn_name = function.x_take::<String>("name").unwrap_or_default();
										let arguments = take_tool_call_arguments(&mut function);
										let signatures = take_thought_signatures(&mut tool_call_obj);

										match self.capture_tool_call(index as usize, call_id, fn_name, arguments, signatures) {
											Ok(Some(tool_call)) => {
												self.pending.push_back(InterStreamEvent::ToolCallChunk(tool_call));
											}
											Ok(None) => {}
											Err(why) => {
												self.done = true;
												self.pending.clear();
												return Poll::Ready(Some(Err(Error::Internal(why))));
											}
										}
									}
								}
								if let Some(event) = self.pending.pop_front() {
									return Poll::Ready(Some(Ok(event)));
								}
							}
							// No valid tool call found, continue to next message
							continue;
						}
						// -- Content / Reasoning Content
						// Some providers (e.g., Ollama) emit reasoning in `delta.reasoning` and send empty content.
						else {
							let content = first_choice.x_take::<Option<String>>("/delta/content").ok().flatten();
							let reasoning_content = first_choice
								.x_take::<Option<String>>("/delta/reasoning_content")
								.ok()
								.flatten()
								.or_else(|| first_choice.x_take::<Option<String>>("/delta/reasoning").ok().flatten());

							if let Some(content) = content
								&& !content.is_empty()
							{
								// Add to the captured_content if chat options allow it
								if self.options.capture_content {
									match self.captured_data.content {
										Some(ref mut c) => c.push_str(&content),
										None => self.captured_data.content = Some(content.clone()),
									}
								}

								// Return the Event
								return Poll::Ready(Some(Ok(InterStreamEvent::Chunk(content))));
							} else if let Some(reasoning_content) = reasoning_content
								&& !reasoning_content.is_empty()
							{
								// Add to the captured_content if chat options allow it
								if self.options.capture_reasoning_content {
									match self.captured_data.reasoning_content {
										Some(ref mut c) => c.push_str(&reasoning_content),
										None => self.captured_data.reasoning_content = Some(reasoning_content.clone()),
									}
								}

								// Return the Event
								return Poll::Ready(Some(Ok(InterStreamEvent::ReasoningChunk(reasoning_content))));
							}

							// If we do not have content, then log a trace message
							// TODO: use tracing debug
							tracing::warn!("EMPTY CHOICE CONTENT");
						}
					}
					// -- Usage message
					else {
						// OpenAI-compatible streams can send a final `choices: []` chunk with usage.
						let capture_usage = self.options.capture_usage;
						capture_usage_tail(
							&mut self.captured_data.usage,
							&mut message_data,
							adapter_kind,
							capture_usage,
						);
					}
				}
				Some(Err(err)) => {
					tracing::error!("Error: {}", err);
					return Poll::Ready(Some(Err(Error::WebStream {
						model_iden: self.options.model_iden.clone(),
						cause: err.to_string(),
						error: err,
					})));
				}
				None => {
					return Poll::Ready(None);
				}
			}
		}
		Poll::Pending
	}
}

#[cfg(test)]
mod tests {
	use super::*;
	use crate::adapter::AdapterKind;

	fn call(id: &str, name: &str, args: &str) -> ToolCall {
		ToolCall {
			call_id: id.into(),
			fn_name: name.into(),
			fn_arguments: Value::String(args.into()),
			thought_signatures: None,
		}
	}

	#[test]
	fn a_hostile_tool_call_index_is_skipped_not_allocated() {
		// A crafted SSE chunk: the index is read the way the streamer reads it.
		let mut chunk = serde_json::json!({"choices":[{"delta":{"tool_calls":[
			{"index": 4000000000u32, "id": "x", "function": {"name": "f", "arguments": "{}"}}
		]}}]});
		let mut first = chunk.x_take::<Value>("/choices/0/delta/tool_calls/0").unwrap();
		let index = first.x_take::<u32>("index").unwrap() as usize;
		let mut calls: Vec<ToolCall> = Vec::new();
		assert!(capture_into(&mut calls, index, call("x", "f", "{}")).is_none());
		assert!(calls.is_empty());
		assert!(calls.capacity() < 1024);
		// Just past the gap is skipped; a small gap is still filled.
		assert!(capture_into(&mut calls, MAX_INDEX_GAP + 1, call("a", "f", "")).is_none());
		assert!(capture_into(&mut calls, 2, call("b", "f", "")).is_some());
		assert_eq!(calls.len(), 3);
	}

	#[test]
	fn unindexed_parallel_tool_calls_stay_apart() {
		// Gemini's OpenAI-compatible endpoint: no `index`, one call per chunk.
		let chunks = [
			serde_json::json!([{"id": "call_a", "function": {"name": "read", "arguments": "{\"path\":\"a\"}"}}]),
			serde_json::json!([{"id": "call_b", "function": {"name": "grep", "arguments": "{\"q\":"}}]),
			serde_json::json!([{"function": {"arguments": "\"x\""}}]),
			serde_json::json!([{"id": "call_b", "function": {"arguments": "}"}}]),
		];
		let mut calls: Vec<ToolCall> = Vec::new();
		for chunk in &chunks {
			let entries = chunk.as_array().unwrap();
			for (position, tc) in entries.iter().enumerate() {
				let index = unindexed_slot(&calls, tc, position, entries.len()) as usize;
				let id = tc.get("id").and_then(Value::as_str).unwrap_or("");
				let name = tc.pointer("/function/name").and_then(Value::as_str).unwrap_or("");
				let args = tc.pointer("/function/arguments").and_then(Value::as_str).unwrap_or("");
				capture_into(&mut calls, index, call(id, name, args));
			}
		}
		assert_eq!(calls.len(), 2, "{calls:?}");
		assert_eq!((calls[0].call_id.as_str(), calls[0].fn_name.as_str()), ("call_a", "read"));
		assert_eq!(calls[0].fn_arguments, Value::String("{\"path\":\"a\"}".into()));
		assert_eq!((calls[1].call_id.as_str(), calls[1].fn_name.as_str()), ("call_b", "grep"));
		assert_eq!(calls[1].fn_arguments, Value::String("{\"q\":\"x\"}".into()));
		// An unindexed batch in one chunk still maps by position.
		let batch = serde_json::json!([{"function": {"arguments": "1"}}, {"function": {"arguments": "2"}}]);
		let entries = batch.as_array().unwrap();
		assert_eq!(unindexed_slot(&calls, &entries[0], 0, 2), 0);
		assert_eq!(unindexed_slot(&calls, &entries[1], 1, 2), 1);
	}

	#[test]
	fn the_total_number_of_tool_calls_is_capped() {
		let mut calls: Vec<ToolCall> = Vec::new();
		for i in 0..MAX_TOOL_CALLS {
			assert!(capture_into(&mut calls, i, call("c", "f", "")).is_some(), "{i}");
		}
		assert!(capture_into(&mut calls, MAX_TOOL_CALLS, call("c", "f", "")).is_none());
		assert_eq!(calls.len(), MAX_TOOL_CALLS);
	}

	#[test]
	fn a_many_chunk_hostile_stream_is_capped_and_linear() {
		let mut calls: Vec<ToolCall> = Vec::new();
		let mut emitted = Vec::new();
		assert!(try_capture(&mut calls, &mut emitted, 0, call("id", "write", "{")).unwrap().is_some());
		let chunk = "x".repeat(16);
		let mut events = 0usize;
		let mut err = None;
		let started = std::time::Instant::now();
		for _ in 0..(MAX_TOOL_CALL_ARGS / chunk.len() + 10) {
			match try_capture(&mut calls, &mut emitted, 0, call("", "", &chunk)) {
				Ok(Some(_)) => events += 1,
				Ok(None) => {}
				Err(e) => {
					err = Some(e);
					break;
				}
			}
		}
		let err = err.expect("the cap must stop the stream");
		assert!(err.contains("write") && err.contains("4 MB"), "{err}");
		let len = calls[0].fn_arguments.as_str().unwrap().len();
		assert!(len <= MAX_TOOL_CALL_ARGS && len > MAX_TOOL_CALL_ARGS - 32, "{len}");
		// Copies of the accumulated arguments stay few, not one per chunk.
		assert!(events < 2_000, "{events} events");
		assert!(started.elapsed() < std::time::Duration::from_secs(30));
		// A single oversized first chunk is refused too.
		let mut more: Vec<ToolCall> = Vec::new();
		let huge = "y".repeat(MAX_TOOL_CALL_ARGS + 1);
		assert!(try_capture(&mut more, &mut Vec::new(), 0, call("id", "f", &huge)).is_err());
		assert!(more.is_empty());
	}

	#[test]
	fn argument_chunks_still_merge_into_the_same_call() {
		let mut calls: Vec<ToolCall> = Vec::new();
		capture_into(&mut calls, 0, call("id", "f", "{\"a\":"));
		let merged = capture_into(&mut calls, 0, call("", "", "1}")).unwrap();
		assert_eq!(merged.fn_arguments, Value::String("{\"a\":1}".into()));
		assert_eq!(merged.fn_name, "f");
	}

	fn test_model() -> ModelIden {
		ModelIden::new(AdapterKind::OpenAI, "test-model")
	}

	#[test]
	fn test_take_stream_error_reads_openai_error_payload() {
		let mut message_data = serde_json::json!({
			"error": {
				"message": "Error in input stream",
				"type": "server_error",
			}
		});

		let err = take_stream_error(&mut message_data, &test_model()).expect("expected stream error");
		match err {
			Error::ChatResponse { body, .. } => {
				assert_eq!(body["message"], "Error in input stream");
				assert_eq!(body["type"], "server_error");
			}
			other => panic!("unexpected error variant: {other:?}"),
		}
	}

	#[test]
	fn test_take_stream_error_none_when_error_key_missing() {
		let mut message_data = serde_json::json!({
			"choices": [{"delta": {"content": "hi"}}]
		});
		assert!(take_stream_error(&mut message_data, &test_model()).is_none());
	}

	#[test]
	fn test_take_finish_reason_usage_reads_inline_openai_usage() {
		let mut message_data = serde_json::json!({
			"usage": {
				"prompt_tokens": 11,
				"completion_tokens": 3,
				"total_tokens": 14
			}
		});

		let usage =
			take_finish_reason_usage(&mut message_data, AdapterKind::OpenAI, true).expect("usage should be captured");

		assert_eq!(usage.prompt_tokens, Some(11));
		assert_eq!(usage.completion_tokens, Some(3));
		assert_eq!(usage.total_tokens, Some(14));
		assert!(message_data.get("usage").is_some_and(Value::is_null));
	}

	#[test]
	fn test_take_finish_reason_usage_ignores_null_deepseek_usage() {
		let mut message_data = serde_json::json!({
			"usage": null
		});

		let usage = take_finish_reason_usage(&mut message_data, AdapterKind::DeepSeek, true);

		assert!(usage.is_none());
		assert!(message_data.get("usage").is_some_and(Value::is_null));
	}

	#[test]
	fn test_capture_usage_tail_replaces_empty_deepseek_usage() {
		let mut captured_usage = Some(Usage::default());
		let mut message_data = serde_json::json!({
			"usage": {
				"prompt_tokens": 259,
				"completion_tokens": 16,
				"total_tokens": 275
			}
		});

		capture_usage_tail(&mut captured_usage, &mut message_data, AdapterKind::DeepSeek, true);

		let usage = captured_usage.expect("tail usage should be captured");
		assert_eq!(usage.prompt_tokens, Some(259));
		assert_eq!(usage.completion_tokens, Some(16));
		assert_eq!(usage.total_tokens, Some(275));
	}

	#[test]
	fn test_take_finish_reason_usage_respects_capture_flag() {
		let mut message_data = serde_json::json!({
			"usage": {
				"prompt_tokens": 11,
				"completion_tokens": 3,
				"total_tokens": 14
			}
		});

		let usage = take_finish_reason_usage(&mut message_data, AdapterKind::OpenAI, false);

		assert!(usage.is_none());
		assert_eq!(message_data["usage"]["prompt_tokens"], 11);
	}
}
