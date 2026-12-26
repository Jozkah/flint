//! Tool calls a model wrote out in its answer.
//!
//! A server turns the way its model writes a call into a structured one. When
//! it cannot (a family it has no parser for, a tool it was not told of) the
//! markup arrives as the answer, no tool runs and the run is over. The app
//! reads the same formats (`web-app/src/lib/textToolCalls.ts`), and both are
//! held to the same cases (`textToolCalls.fixtures.json`).

use std::collections::HashMap;
use std::sync::LazyLock;

use regex::{Captures, Regex};
use serde_json::{json, Map, Value};

use super::on_the_wire::calls_of;
use super::upstream::{first_json_object, loosen_json_literals, recover_args_str};

/// The types of their arguments, by the names of the tools a reply may call.
type Tools = HashMap<String, HashMap<String, String>>;

struct Call {
    name: String,
    /// As the model wrote it where nobody can read it: the run then says why.
    args: Result<Map<String, Value>, String>,
}

impl Call {
    fn runs(&self, tools: &Tools) -> bool {
        self.args.is_ok() && tools.contains_key(&self.name)
    }
}

/// Calls, and the text that followed them.
struct Found {
    calls: Vec<Call>,
    rest: String,
}

/// How the id of a call made out of text begins.
const OF_TEXT: &str = "call_text_";

/// What the conversation says about calls in a code block: whether they are
/// what the answer shows, not calls to make.
#[derive(Default)]
struct Shown {
    /// The server reads the calls of this model, or the person writes about
    /// calls.
    always: bool,
    /// Those made before. Here one is again, so it was meant to be shown.
    made: Vec<(String, Value)>,
}

impl Shown {
    fn in_request(body: &Value) -> Self {
        let messages = body["messages"].as_array().map(Vec::as_slice).unwrap_or_default();
        let made = messages.iter().filter_map(|m| m["tool_calls"].as_array()).flatten();
        let read = made.clone().any(|call| !call["id"].as_str().unwrap_or_default().starts_with(OF_TEXT));
        let asked = messages.iter().rfind(|m| m["role"] == "user").map(|m| &m["content"]);
        let marked = |text: &Value| text.as_str().is_some_and(|text| find_marker(text, 0).is_some());
        let about = asked.is_some_and(|content| {
            marked(content) || content.as_array().into_iter().flatten().any(|part| marked(&part["text"]))
        });
        let made = made.filter_map(|call| {
            let arguments = serde_json::from_str(call["function"]["arguments"].as_str()?).ok()?;
            Some((call["function"]["name"].as_str()?.to_string(), arguments))
        });
        Self { always: read || about, made: made.collect() }
    }

    fn holds(&self, calls: &[Call]) -> bool {
        let made = |call: &Call| {
            let Ok(args) = &call.args else { return false };
            self.made.iter().any(|(name, with)| *name == call.name && with.as_object() == Some(args))
        };
        self.always || calls.iter().all(made)
    }
}

/// What a call begins with.
const MARKERS: [&str; 19] = [
    "<tool_call>",
    "<function=",
    "<invoke name=",
    "<function_calls>",
    "<minimax:tool_call>",
    "<｜DSML｜",
    "<｜｜DSML｜｜",
    "[TOOL_CALLS]",
    "<|python_tag|>",
    "<|tool_calls_section_begin|>",
    "<|tool_call_begin|>",
    "<｜tool▁calls▁begin｜>",
    "<｜tool▁call▁begin｜>",
    "<|start|>assistant",
    "<|channel|>",
    "commentary to=functions.",
    "analysis to=functions.",
    "to=functions.",
    "```tool_code",
];

type Pattern = LazyLock<Option<Regex>>;

fn pattern(words: &str) -> Option<Regex> {
    Regex::new(words).ok()
}

fn captures<'t>(pattern: &Pattern, text: &'t str) -> Option<Captures<'t>> {
    pattern.as_ref()?.captures(text)
}

/// Families that differ from Mistral's only in the tokens around a name and its JSON.
static TOKENS: LazyLock<Vec<(Regex, &str)>> = LazyLock::new(|| {
    let tokens = [
        // Kimi.
        (r"<\|tool_call_begin\|>\s*(?:functions\.)?([\w.-]+?)(?::\d+)?\s*<\|tool_call_argument_begin\|>", "[TOOL_CALLS]${1}[ARGS]"),
        (r"<\|tool_calls_section_(?:begin|end)\|>|<\|tool_call_end\|>", ""),
        // DeepSeek up to V3.1.
        (r"<｜tool▁call▁begin｜>\s*(?:function<｜tool▁sep｜>)?([\w.-]+)\s*(?:<｜tool▁sep｜>)?\s*(?:```json)?", "[TOOL_CALLS]${1}[ARGS]"),
        (r"```\s*<｜tool▁call▁end｜>|<｜tool▁call▁end｜>|<｜tool▁calls▁(?:begin|end)｜>", ""),
        // gpt-oss, whose tokens some servers leave out.
        (r"(?:<\|start\|>)?(?:assistant)?(?:<\|channel\|>)?(?:analysis|commentary) to=(?:functions\.)?([\w.-]+)\s*(?:<\|constrain\|>)?(?:json|code)?\s*(?:<\|message\|>)?", "[TOOL_CALLS]${1}[ARGS]"),
        (r"(?:<\|start\|>assistant )?to=(?:functions\.)?([\w.-]+)<\|channel\|>\w+\s*(?:<\|constrain\|>)?\w*<\|message\|>", "[TOOL_CALLS]${1}[ARGS]"),
        (r"<\|call\|>", ""),
        // DeepSeek from V3.2 on.
        (r"<(/?)｜+DSML｜+", "<${1}"),
    ];
    tokens.into_iter().filter_map(|(token, plain)| Some((pattern(token)?, plain))).collect()
});

/// The first marker in `text` from `from` on.
fn find_marker(text: &str, from: usize) -> Option<usize> {
    let rest = text.get(from..)?;
    MARKERS.iter().filter_map(|marker| rest.find(marker)).min().map(|at| from + at)
}

/// Whether `text` ends inside of a code block.
fn ends_in_block(text: &str) -> bool {
    text.matches("```").count() % 2 == 1
}

/// Whether it ends inside of code within a line.
fn ends_in_inline_code(text: &str) -> bool {
    let line = text.rsplit('\n').next().unwrap_or_default();
    line.replace("```", "").matches('`').count() % 2 == 1
}

/// What opens the code a reply begins with.
fn opening(text: &str) -> Option<&str> {
    static CODE: Pattern = Pattern::new(|| pattern(r"^\s*`{1,3}[\w-]*\s*"));
    captures(&CODE, text)?.get(0).map(|code| code.as_str())
}

/// Where a call may stand.
#[derive(Clone, Copy, PartialEq)]
enum Within {
    Words,
    /// In a reply that is nothing but code.
    Code,
    /// In a code block after words.
    Block,
}

/// The first place in `text`, from `from` on, where a call may begin. A call in
/// inline code is none: there an answer says what a call looks like.
fn find_call(text: &str, from: usize) -> Option<(usize, Within)> {
    let mut at = find_marker(text, from)?;
    loop {
        let before = &text[..at];
        let in_block = ends_in_block(before);
        if !in_block && !ends_in_inline_code(before) {
            return Some((at, Within::Words));
        }
        if opening(before) == Some(before) {
            return Some((at, Within::Code));
        }
        if in_block {
            return Some((at, Within::Block));
        }
        at = find_marker(text, at + 1)?;
    }
}

/// Whether a reply has but opened code so far, and a call may follow.
fn only_opens_code(text: &str) -> bool {
    opening(text).is_some_and(|code| half_marker(&text[code.len()..]) == text.len() - code.len())
}

/// How much of the end of `text` may be the start of a marker.
fn half_marker(text: &str) -> usize {
    let begins = |marker: &&str| {
        let most = text.len().min(marker.len() - 1);
        (1..=most).rev().find(|n| marker.as_bytes().starts_with(&text.as_bytes()[text.len() - n..]))
    };
    MARKERS.iter().filter_map(begins).max().unwrap_or(0)
}

const ARGUMENTS: [&str; 3] = ["arguments", "parameters", "args"];

/// Whether a reply that begins with `text` is one of JSON calls to `tools` and
/// nothing else. `None` while that cannot be told.
fn begins_as_call(text: &str, tools: &Tools) -> Option<bool> {
    let start: String = text.chars().filter(|c| !c.is_whitespace()).take(200).collect();
    if !start.is_empty() && !start.starts_with(['`', '{', '[']) {
        return Some(false);
    }
    let mut open = false;
    for name in tools.keys() {
        for fence in ["", "```", "```json"] {
            for opening in ["{", "[{", r#"{"type":"function","#, r#"[{"type":"function","#] {
                for key in ARGUMENTS {
                    let head = format!(r#"{fence}{opening}"name":"{name}","{key}":"#);
                    if start.starts_with(&head) {
                        return Some(true);
                    }
                    open |= head.starts_with(&start);
                }
            }
        }
    }
    (!open).then_some(false)
}

/// The calls of a reply that is nothing else.
fn bare_calls(text: &str) -> Option<Found> {
    let text = text.trim();
    let text = ["```json", "```"].iter().find_map(|fence| text.strip_prefix(fence)).unwrap_or(text);
    json_calls(text.strip_suffix("```").unwrap_or(text)).filter(|found| found.rest.is_empty())
}

fn before<'t>(text: &'t str, end: &str) -> &'t str {
    text.split(end).next().unwrap_or(text)
}

/// What a call passes, read the way every other call's arguments are.
fn args_of(written: &str) -> Result<Map<String, Value>, String> {
    match recover_args_str(written.trim()) {
        Some((Value::Object(args), _)) => Ok(args),
        _ if written.trim().is_empty() => Ok(Map::new()),
        _ => Err(written.to_string()),
    }
}

fn as_call(value: &Value) -> Option<Call> {
    let function = value.get("function").filter(|function| function.is_object()).unwrap_or(value);
    let name = function.get("name")?.as_str().filter(|name| !name.is_empty())?;
    let args = match ARGUMENTS.iter().find_map(|key| function.get(key).filter(|args| !args.is_null())) {
        Some(Value::String(written)) => args_of(written),
        Some(args) => args_of(&args.to_string()),
        None => Ok(Map::new()),
    };
    Some(Call { name: name.to_string(), args })
}

/// A call of which only the name can be read: what it passes is broken, or cut short.
fn broken_call(text: &str) -> Option<Call> {
    static HEAD: Pattern = Pattern::new(|| {
        pattern(r#"^\[?\s*\{\s*"name"\s*:\s*"([^"\\]+)"\s*,\s*"(?:arguments|parameters|args)"\s*:\s*"#)
    });
    let head = captures(&HEAD, text)?;
    Some(Call { name: head[1].to_string(), args: args_of(&text[head[0].len()..]) })
}

/// Calls written as JSON, one after the other or as a list.
fn json_calls(text: &str) -> Option<Found> {
    let mut calls = Vec::new();
    let mut rest = text.trim();
    rest = rest.strip_prefix('[').unwrap_or(rest).trim_start();
    while rest.starts_with('{') {
        // Where the object never ends, all that is left belongs to it.
        let written = first_json_object(rest).unwrap_or_else(|| before(rest, "</tool_call>"));
        let read = recover_args_str(written.trim()).and_then(|(value, _)| as_call(&value));
        calls.push(read.or_else(|| broken_call(written))?);
        // A brace too many is harmless.
        rest = rest[written.len()..].trim_start_matches(|c: char| c.is_whitespace() || ",;]}".contains(c));
    }
    Some(Found { calls, rest: rest.to_string() })
}

fn coerce(value: &str, kind: Option<&str>) -> Value {
    let read = match kind {
        Some("integer" | "number" | "boolean" | "array" | "object") => serde_json::from_str(value.trim()).ok(),
        _ => None,
    };
    read.unwrap_or_else(|| value.into())
}

/// What was read of arguments that were cut short, without the last brace:
/// nobody may take it for all.
fn cut_short(args: Map<String, Value>) -> String {
    let mut written = Value::Object(args).to_string();
    written.pop();
    written
}

/// `<function=x><parameter=k>v</parameter></function>`, or the same with
/// `<invoke name="x">` and `<parameter name="k">`. Llama puts a JSON object inside.
fn tagged_call(text: &str, tools: &Tools) -> Option<Found> {
    static HEAD: Pattern = Pattern::new(|| pattern(r#"^<(?:function=([^>\s]+)|invoke name="([^"]+)"[^>]*)>\s*"#));
    static PARAMETER: Pattern =
        Pattern::new(|| pattern(r#"^\s*<parameter(?:=([^>\s]+)| name="([^"]+)"([^>]*))>"#));
    let head = captures(&HEAD, text)?;
    let close = if head.get(1).is_some() { "</function>" } else { "</invoke>" };
    let name = head.get(1).or(head.get(2))?.as_str().to_string();
    let mut rest = &text[head[0].len()..];
    if rest.starts_with('{') {
        let written = first_json_object(rest).unwrap_or_else(|| before(rest, close));
        let rest = rest[written.len()..].trim_start_matches(|c: char| c.is_whitespace() || c == '}');
        return Some(Found { calls: vec![Call { name, args: args_of(written) }], rest: rest.to_string() });
    }
    let types = tools.get(&name);
    let mut args = Map::new();
    while let Some(parameter) = captures(&PARAMETER, rest) {
        const END: &str = "</parameter>";
        let value = &rest[parameter[0].len()..];
        // Models leave the last one open.
        let end = value.find(END).map(|end| (end, end + END.len()));
        let Some((end, after)) = end.or_else(|| value.find(close).map(|end| (end, end))) else {
            break;
        };
        let key = parameter.get(1).or(parameter.get(2)).map_or("", |key| key.as_str());
        let kind = match parameter.get(3).map_or("", |more| more.as_str()) {
            more if more.contains(r#"string="true""#) => Some("string"),
            more if more.contains(r#"string="false""#) => Some("object"),
            _ => types.and_then(|types| types.get(key)).map(String::as_str),
        };
        // The template puts each value between newlines; the value itself is verbatim.
        let written = &value[..end];
        let written = written.strip_prefix('\n').unwrap_or(written);
        let written = written.strip_suffix('\n').unwrap_or(written);
        args.insert(key.to_string(), coerce(written, kind));
        rest = &value[after..];
    }
    let rest = rest.trim_start();
    if rest.starts_with("</") {
        return Some(Found { calls: vec![Call { name, args: Ok(args) }], rest: rest.to_string() });
    }
    // Words come next where an answer only names the tag.
    if !rest.starts_with("<parameter") && !"<parameter".starts_with(rest) {
        return None;
    }
    Some(Found { calls: vec![Call { name, args: Err(cut_short(args)) }], rest: String::new() })
}

/// GLM: `name<arg_key>k</arg_key><arg_value>v</arg_value>...`
fn keyed_call(text: &str, tools: &Tools) -> Option<Found> {
    static NAME: Pattern = Pattern::new(|| pattern(r"^[A-Za-z_][\w.-]*$"));
    static PAIR: Pattern =
        Pattern::new(|| pattern(r"(?s)<arg_key>(.*?)</arg_key>\s*<arg_value>(.*?)</arg_value>"));
    let body = before(text, "</tool_call>");
    let name = before(body, "<arg_key>").trim();
    captures(&NAME, name)?;
    let types = tools.get(name);
    // An answer may end with a word about the tag.
    if body == text && name == body.trim() && types.is_none() {
        return None;
    }
    let pairs = PAIR.as_ref()?.captures_iter(body).map(|pair| {
        let key = pair[1].trim();
        let kind = types.and_then(|types| types.get(key)).map(String::as_str);
        (key.to_string(), coerce(&pair[2], kind))
    });
    let args: Map<String, Value> = pairs.collect();
    let whole = body.matches("<arg_key>").count() == body.matches("</arg_value>").count();
    let args = if whole { Ok(args) } else { Err(cut_short(args)) };
    Some(Found { calls: vec![Call { name: name.to_string(), args }], rest: text[body.len()..].to_string() })
}

/// Splits on the commas that stand in no quotes and no brackets.
fn split_top_level(text: &str) -> Option<Vec<&str>> {
    let (mut parts, mut from, mut depth, mut quote, mut escaped) = (Vec::new(), 0, 0, None, false);
    for (at, c) in text.char_indices() {
        match (quote, c) {
            (Some(_), _) if escaped => escaped = false,
            (Some(_), '\\') => escaped = true,
            (Some(open), _) if c == open => quote = None,
            (Some(_), _) => {}
            (None, '"' | '\'') => quote = Some(c),
            (None, '(' | '[' | '{') => depth += 1,
            (None, ')' | ']' | '}') => depth -= 1,
            (None, ',') if depth == 0 => {
                parts.push(&text[from..at]);
                from = at + 1;
            }
            _ => {}
        }
    }
    parts.push(&text[from..]);
    (quote.is_none() && depth == 0).then(|| parts.into_iter().filter(|part| !part.trim().is_empty()).collect())
}

/// A Python literal, and nothing that would have to be worked out.
fn python_literal(text: &str) -> Option<Value> {
    let text = text.trim();
    if let Ok(read) = serde_json::from_str(text) {
        return Some(read);
    }
    for quote in ['"', '\''] {
        if let Some(inner) = text.strip_prefix(quote).and_then(|text| text.strip_suffix(quote)) {
            return Some(unescaped(inner).into());
        }
    }
    let quoted = text.replace('\'', "\"");
    serde_json::from_str(&loosen_json_literals(&quoted).unwrap_or(quoted)).ok()
}

fn unescaped(text: &str) -> String {
    let mut out = String::new();
    let mut chars = text.chars();
    while let Some(c) = chars.next() {
        match (c, if c == '\\' { chars.next() } else { None }) {
            (_, None) => out.push(c),
            (_, Some('n')) => out.push('\n'),
            (_, Some('t')) => out.push('\t'),
            (_, Some('r')) => out.push('\r'),
            (_, Some(c @ ('"' | '\'' | '\\'))) => out.push(c),
            (_, Some(other)) => out.extend([c, other]),
        }
    }
    out
}

/// Gemma: one or more lines of `name(key=value, ...)` inside a fence.
fn code_calls(body: &str) -> Option<Vec<Call>> {
    static PRINTED: Pattern = Pattern::new(|| pattern(r"^print\((.*)\)$"));
    static CALL: Pattern = Pattern::new(|| pattern(r"^(?:[A-Za-z_]\w*\.)*([A-Za-z_]\w*)\((.*)\)$"));
    static ARGUMENT: Pattern = Pattern::new(|| pattern(r"(?s)^\s*([A-Za-z_]\w*)\s*=([^=].*)$"));
    let lines = body.lines().map(str::trim).filter(|line| !line.is_empty());
    let calls = lines.map(|line| {
        // The template sometimes has the model print the result of the call.
        let printed = captures(&PRINTED, line).and_then(|printed| Some(printed.get(1)?.as_str().trim()));
        let call = captures(&CALL, printed.unwrap_or(line))?;
        let args = split_top_level(call.get(2)?.as_str())?.into_iter().map(|part| {
            let argument = captures(&ARGUMENT, part)?;
            Some((argument[1].to_string(), python_literal(&argument[2])?))
        });
        Some(Call { name: call[1].to_string(), args: Ok(args.collect::<Option<_>>()?) })
    });
    calls.collect()
}

/// Every call at the start of `text` that stands in tags.
fn tagged_calls(text: &str, tools: &Tools) -> Found {
    static AROUND: Pattern = Pattern::new(|| {
        pattern(r"^(?:\s|</[\w:]*>?|<(?:function_calls|tool_calls|minimax:tool_call)>)+")
    });
    let mut calls = Vec::new();
    let mut rest = text.to_string();
    loop {
        // Tags around calls, and what closes the one before.
        let around = captures(&AROUND, &rest).map_or(0, |around| around[0].len());
        rest.drain(..around);
        let inner = rest.strip_prefix("<tool_call>").map(str::trim_start);
        let found = tagged_call(inner.unwrap_or(&rest), tools).or_else(|| match inner? {
            // An unclosed block is accepted: some templates end on EOS.
            json if json.starts_with(['{', '[']) => json_calls(json),
            keyed => keyed_call(keyed, tools),
        });
        match found {
            Some(found) if !found.calls.is_empty() => {
                calls.extend(found.calls);
                rest = found.rest;
            }
            _ => return Found { calls, rest: rest.trim().to_string() },
        }
    }
}

/// Mistral from v11 on: `name[ARGS]{...}`, each call behind a marker of its own.
fn headed_calls(text: &str) -> Found {
    static HEAD: Pattern = Pattern::new(|| {
        pattern(r"^\[TOOL_CALLS\]\s*([A-Za-z_][\w.-]*)(?:\[CALL_ID\][\w-]*)?\s*(?:\[ARGS\])?\s*")
    });
    let mut calls = Vec::new();
    let mut rest = text;
    while let Some(head) = captures(&HEAD, rest) {
        let written = &rest[head[0].len()..];
        let object = if written.starts_with('{') {
            first_json_object(written).unwrap_or(written)
        } else if head[0].contains("[ARGS]") && (written.is_empty() || written.starts_with("[TOOL_CALLS]")) {
            // Nothing at all is written for a call that passes nothing.
            ""
        } else {
            break;
        };
        calls.push(Call { name: head[1].to_string(), args: args_of(object) });
        rest = written[object.len()..].trim_start_matches(|c: char| c.is_whitespace() || c == '}');
    }
    Found { calls, rest: rest.to_string() }
}

/// The calls in a text that begins with a marker.
fn read(text: &str, tools: &Tools) -> Option<Found> {
    let mut start = text.trim_start().to_string();
    if ["<|", "<｜", "commentary ", "analysis ", "to="].iter().any(|token| start.starts_with(token)) {
        for (token, plain) in TOKENS.iter() {
            start = token.replace_all(&start, *plain).into_owned();
        }
        // What stands before the first call is a thought that leaked with it.
        start.drain(..start.find("[TOOL_CALLS]").unwrap_or(0));
        start = start.trim_start().to_string();
    }
    if let Some(list) = start.strip_prefix("[TOOL_CALLS]").map(str::trim) {
        return if list.starts_with(['{', '[']) { json_calls(list) } else { Some(headed_calls(&start)) };
    }
    if let Some(fenced) = start.strip_prefix("```tool_code") {
        // An unclosed fence is accepted: the model may stop on EOS after the call.
        let (body, rest) = fenced.split_once("```").unwrap_or((fenced, ""));
        return Some(Found { calls: code_calls(body)?, rest: rest.trim().to_string() });
    }
    if let Some(body) = start.strip_prefix("<|python_tag|>") {
        let body = body.trim_end();
        let ends = ["<|eom_id|>", "<|eot_id|>"];
        return json_calls(ends.iter().find_map(|end| body.strip_suffix(end)).unwrap_or(body));
    }
    Some(tagged_calls(&start, tools))
}

/// The words before the calls in an answer, and the calls.
fn convert(text: &str, tools: &Tools, shown: &Shown) -> Option<(String, Found)> {
    if begins_as_call(text, tools) == Some(true) {
        let in_code = text.trim_start().starts_with("```");
        let found = bare_calls(text).filter(|found| !in_code || !shown.holds(&found.calls));
        return found.map(|found| (String::new(), found));
    }
    let mut from = 0;
    loop {
        let (at, within) = find_call(text, from)?;
        from = at + 1;
        let found = read(&text[at..], tools).filter(|found| !found.calls.is_empty());
        let all_run = |found: &Found| found.calls.iter().all(|call| call.runs(tools));
        if within == Within::Words {
            // An answer that shows what a call looks like goes on after it.
            let found = found.filter(|found| found.rest.is_empty() || all_run(found))?;
            return Some((text[..at].to_string(), found));
        }
        // One in code is shown where the block is closed after words, or words follow.
        let Some(mut found) = found.filter(|found| !shown.holds(&found.calls)) else { continue };
        if within == Within::Code {
            found.rest = found.rest.trim_start_matches('`').trim_start().to_string();
        }
        if found.rest.is_empty() && (within == Within::Code || all_run(&found)) {
            let words = if within == Within::Code { "" } else { &text[..at] };
            return Some((words.to_string(), found));
        }
    }
}

/// OpenAI, Anthropic and Google make sense of every call of their models: what
/// looks like one in a reply of theirs is part of the answer.
fn reads_its_calls(url: &str) -> bool {
    let url = reqwest::Url::parse(url).ok();
    let host = url.as_ref().and_then(|url| url.host_str()).unwrap_or_default();
    host.ends_with(".openai.com") || host == "api.anthropic.com" || host == "generativelanguage.googleapis.com"
}

/// Where the answer begins in a text with the thoughts in it.
fn end_of_thoughts(text: &str) -> usize {
    const END: &str = "</think>";
    match text.find(END) {
        Some(at) => at + END.len(),
        None if text.trim_start().starts_with("<think>") => text.len(),
        None => 0,
    }
}

/// Reads one reply. What may be a call is held back until it turns out to be none.
#[derive(Default)]
pub(super) struct Reader {
    tools: Tools,
    examples: Shown,
    shown: String,
    held: String,
    /// There was text that is no call.
    begun: bool,
    /// A call began, by the look of it.
    caught: bool,
}

impl Reader {
    /// Takes note of the tools a reply of the server at `url` to `body` may call.
    pub(super) fn offer(&mut self, url: &str, body: &Value) {
        let tools = body["tools"].as_array().filter(|_| !reads_its_calls(url)).into_iter().flatten();
        let named = tools.filter_map(|tool| {
            let tool = tool.get("function")?;
            let arguments = tool.pointer("/parameters/properties").and_then(Value::as_object);
            let types = arguments.into_iter().flatten().filter_map(|(key, schema)| {
                Some((key.clone(), schema.get("type")?.as_str()?.to_string()))
            });
            Some((tool.get("name")?.as_str()?.to_string(), types.collect()))
        });
        self.tools = named.collect();
        self.examples = Shown::in_request(body);
    }

    /// What of the text so far can be shown.
    pub(super) fn show(&mut self, text: &str) -> String {
        if self.tools.is_empty() {
            return text.to_string();
        }
        self.held.push_str(text);
        if !self.begun && !self.caught {
            let is_call = begins_as_call(&self.held, &self.tools);
            self.begun = is_call == Some(false) && !only_opens_code(&self.held);
            self.caught = is_call == Some(true);
        }
        if self.caught || !self.begun {
            return String::new();
        }
        let call = find_marker(&self.held, 0)
            .and_then(|_| find_call(&[self.shown.as_str(), &self.held].concat(), self.shown.len()));
        self.caught = call.is_some();
        let held = self.held.split_off(match call {
            // What is around it goes with a call in code.
            Some((_, Within::Code)) => 0,
            Some((at, _)) => at - self.shown.len(),
            None => self.held.len() - half_marker(&self.held),
        });
        let shown = std::mem::replace(&mut self.held, held);
        self.shown.push_str(&shown);
        shown
    }

    /// What was held back: it is no call after all, or it does not matter any more.
    pub(super) fn give_up(&mut self) -> String {
        (self.begun, self.caught) = (true, false);
        let held = std::mem::take(&mut self.held);
        self.shown.push_str(&held);
        held
    }

    /// Makes the calls in the text of a whole reply. Returns what is left to show of it.
    pub(super) fn make_calls(&mut self, completion: &mut Value) -> String {
        let shown = self.shown.clone();
        let held = self.give_up();
        let Some(message) = completion.pointer_mut("/choices/0/message") else {
            return held;
        };
        if self.tools.is_empty() || !calls_of(message).is_empty() {
            return held;
        }
        let text = |key: &str| message.get(key).and_then(Value::as_str).unwrap_or_default();
        let content = text("content");
        let (thought, said) = content.split_at(end_of_thoughts(content));
        let (kept, calls, left) = if let Some((words, found)) = convert(said, &self.tools, &self.examples) {
            let gap = if words.is_empty() || found.rest.is_empty() { "" } else { "\n" };
            let kept = [thought, &words, gap, &found.rest].concat().trim().to_string();
            // One that was only shown may have held back words as well.
            let before = [thought, &words].concat();
            let left = [before.strip_prefix(&shown).unwrap_or_default(), &found.rest].concat();
            (kept, found.calls, left)
        } else {
            // Some servers take a call for a part of the thoughts it ends.
            let thoughts = [text("reasoning_content"), thought.trim_end_matches("</think>")].concat();
            match convert(&thoughts, &self.tools, &self.examples) {
                Some((_, found))
                    if said.trim().is_empty()
                        && found.rest.is_empty()
                        && found.calls.iter().all(|call| call.runs(&self.tools)) =>
                {
                    (content.to_string(), found.calls, held)
                }
                _ => return held,
            }
        };
        let made = calls.into_iter().enumerate().map(|(n, call)| {
            let arguments = call.args.map_or_else(|written| written, |args| Value::Object(args).to_string());
            json!({
                "id": format!("{OF_TEXT}{}_{n}", self.examples.made.len()), "type": "function",
                "function": { "name": call.name, "arguments": arguments },
            })
        });
        let made: Vec<Value> = made.collect();
        message["tool_calls"] = made.into();
        message["content"] = if kept.is_empty() { Value::Null } else { kept.into() };
        let ended = &mut completion["choices"][0]["finish_reason"];
        if *ended == "stop" {
            *ended = "tool_calls".into();
        }
        left
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// None of them may be missing: it would leave out the formats it reads.
    #[test]
    fn every_token_is_known() {
        assert_eq!(TOKENS.len(), 8);
    }

    /// Asked for an example, a model shows a call in a code block and nothing
    /// else. The run made it, the model wondered where the result came from,
    /// showed it again, and so on.
    #[test]
    fn a_call_in_a_code_block_is_shown_where_the_conversation_says_so() {
        let xml = "```xml\n<tool_call>{\"name\":\"look\",\"arguments\":{\"path\":\"a\"}}</tool_call>\n```";
        let bare = "```json\n{\"name\":\"look\",\"arguments\":{\"path\":\"a\"}}\n```";
        let user = |text: &str| json!({ "role": "user", "content": text });
        let made = |id: &str, path: &str| {
            let arguments = json!({ "path": path }).to_string();
            json!({ "role": "assistant", "content": null, "tool_calls": [
                { "id": id, "type": "function", "function": { "name": "look", "arguments": arguments } }
            ]})
        };
        let calls = |text: &str, messages: Vec<Value>| {
            let mut reader = Reader::default();
            let tools = json!([{ "type": "function", "function": { "name": "look" } }]);
            reader.offer("http://v100:8563/v1", &json!({ "tools": tools, "messages": messages }));
            let mut shown = reader.show(text);
            let mut completion = json!({ "choices": [{ "message": { "content": text }, "finish_reason": "stop" }] });
            shown.push_str(&reader.make_calls(&mut completion));
            let made = calls_of(&mut completion["choices"][0]["message"]);
            assert_eq!(shown, if made.is_empty() { text } else { "" });
            // Known again by its id as one the server did not read.
            assert!(made.iter().all(|call| call["id"].as_str().unwrap().starts_with(OF_TEXT)));
            made.len()
        };
        for text in [xml, bare] {
            // Nothing says that it is an example.
            assert_eq!(calls(text, vec![user("What is in a?")]), 1, "{text}");
            assert_eq!(calls(text, vec![user("And now?"), made("call_text_1_0", "b")]), 1, "{text}");
            // The same call was just made of text, and here it is again.
            assert_eq!(calls(text, vec![user("Show me."), made("call_text_1_0", "a")]), 0, "{text}");
            // The server reads the calls of this model.
            assert_eq!(calls(text, vec![user("x"), made("call_ca98", "b"), user("Show me.")]), 0, "{text}");
            // The person writes about calls, or did before.
            let about = json!({ "role": "user", "content": [{ "type": "text", "text": "A <tool_call>?" }] });
            assert_eq!(calls(text, vec![about.clone()]), 0, "{text}");
            assert_eq!(calls(text, vec![about, user("Look at a.")]), 1, "{text}");
        }
        // Among words it is a call all the same.
        let plain = "<tool_call>{\"name\":\"look\",\"arguments\":{\"path\":\"a\"}}</tool_call>";
        assert_eq!(calls(plain, vec![user("A <tool_call>?"), made("call_ca98", "a")]), 1);
    }

    #[test]
    fn a_service_that_reads_its_calls_is_left_alone() {
        let body = json!({ "tools": [{ "type": "function", "function": { "name": "look" } }] });
        for (url, reads) in [
            ("https://api.openai.com/v1/chat/completions", false),
            ("https://eu.api.openai.com/v1/responses", false),
            ("https://api.anthropic.com/v1/messages", false),
            ("https://generativelanguage.googleapis.com/v1beta/models/m:generateContent", false),
            ("https://openai.com.example.com/v1/chat/completions", true),
            ("https://myopenai.com/v1/chat/completions", true),
            ("http://127.0.0.1:1337/v1/chat/completions", true),
        ] {
            let mut reader = Reader::default();
            reader.offer(url, &body);
            assert_eq!(!reader.tools.is_empty(), reads, "{url}");
        }
    }
}
