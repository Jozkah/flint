//! OpenAI wire-format helpers shared by the proxy server and the agent's
//! upstream layer: tool-schema normalization and key-rotation status checks.
//! Tauri-free so the headless CLI build can use it without the proxy.

use std::borrow::Cow;
use std::collections::BTreeMap;

use percent_encoding::percent_decode_str;
#[cfg(not(feature = "cli"))]
use reqwest::StatusCode;
use serde_json::{json, Value};

type Schema = serde_json::Map<String, Value>;

const SCHEMA_PRIMITIVE_TYPES: &[&str] = &[
    "string", "number", "integer", "boolean", "null", "array", "object",
];

// llama.cpp's json-schema-to-grammar emits PCRE `\d` for these formats,
// which GBNF rejects; the failed grammar silently disables tool-call JSON.
const LLAMACPP_BROKEN_STRING_FORMATS: &[&str] = &["date", "time", "date-time"];

// Bounded repetition keywords expand into huge GBNF rules and can make the
// whole grammar fail to compile.
const LLAMACPP_BOUNDED_KEYWORDS: &[&str] = &[
    "minLength",
    "maxLength",
    "minItems",
    "maxItems",
    "minProperties",
    "maxProperties",
    "minContains",
    "maxContains",
];

const BOUNDS: &[&str] =
    &["minimum", "maximum", "exclusiveMinimum", "exclusiveMaximum", "multipleOf"];

/// The largest whole number JavaScript, and with it many a reader, holds exactly.
const MAX_SAFE_INTEGER: f64 = 9_007_199_254_740_991.0;

/// True when llama.cpp's regex-to-grammar converter cannot express `pattern`.
/// A failed conversion makes the whole tool schema fail ("Unable to generate
/// parser"), so such patterns are dropped. It accepts literals, `.`, classes,
/// groups, `(?:...)`, alternation and greedy quantifiers. It rejects
/// alphanumeric escapes other than `\n \t \r` (`\d \w \s \b \1 \p` and the
/// like), lookaround, named or flagged groups, and lazy or possessive
/// quantifiers.
fn pattern_unsupported_by_llamacpp(pattern: &str) -> bool {
    let chars: Vec<char> = pattern.chars().collect();
    let mut in_class = false;
    let mut i = 0;
    while i < chars.len() {
        match chars[i] {
            '\\' => {
                if let Some(next) = chars.get(i + 1) {
                    if next.is_ascii_alphanumeric() && !matches!(next, 'n' | 't' | 'r') {
                        return true;
                    }
                }
                i += 2;
                continue;
            }
            '[' if !in_class => in_class = true,
            ']' if in_class => in_class = false,
            '(' if !in_class => {
                if chars.get(i + 1) == Some(&'?')
                    && !(chars.get(i + 2) == Some(&':'))
                {
                    return true;
                }
            }
            '*' | '+' | '?' | '}' if !in_class => {
                // `(?:` was handled above; a `?` here follows a quantifier or
                // atom, so `??`, `*?`, `+?`, `}?` are lazy and `*+`, `++`,
                // `?+`, `}+` possessive.
                let prev_is_group_open = i > 0 && chars[i - 1] == '(';
                if !prev_is_group_open
                    && matches!(chars.get(i + 1), Some('?') | Some('+'))
                    && (chars[i] != '}' || chars[..i].contains(&'{'))
                {
                    return true;
                }
            }
            _ => {}
        }
        i += 1;
    }
    false
}

/// The JSON Schema type `name` stands for, if any. Hand-written schemas call
/// them mostly after Python's.
fn type_called(name: &str) -> Option<&'static str> {
    let name = name.to_lowercase();
    let name = match name.as_str() {
        "str" => "string",
        "int" => "integer",
        "float" => "number",
        "bool" => "boolean",
        "list" => "array",
        "dict" => "object",
        other => other,
    };
    SCHEMA_PRIMITIVE_TYPES.iter().copied().find(|known| *known == name)
}

fn listed(value: Option<&Value>) -> &[Value] {
    value.and_then(Value::as_array).map(Vec::as_slice).unwrap_or_default()
}

fn unique(values: impl IntoIterator<Item = Value>) -> Vec<Value> {
    let mut kept = Vec::new();
    for value in values {
        if !kept.contains(&value) {
            kept.push(value);
        }
    }
    kept
}

/// The types a schema allows, whether it names one or a list of them.
fn types_of(schema: &Schema) -> Vec<Value> {
    match schema.get("type") {
        Some(Value::Array(types)) => types.clone(),
        named => named.cloned().into_iter().collect(),
    }
}

/// `reference` without the escapes of an address.
fn unescaped(reference: &str) -> Cow<'_, str> {
    percent_decode_str(reference).decode_utf8().unwrap_or(Cow::Borrowed(reference))
}

/// What a `#/...` reference stands for.
fn referred_to<'a>(reference: &str, root: &'a Value) -> Option<&'a Value> {
    root.pointer(unescaped(reference).strip_prefix('#')?)
}

/// Enough for what people write, and an end for a schema that leads round and
/// round: how many parts are gone through for the arguments of one tool, and how
/// deep inside each other references are followed.
const MOST_PARTS: usize = 1000;
const DEEPEST: usize = 64;

/// The references of a schema, while it is gone through.
struct References {
    /// Where they lead from.
    root: Value,
    /// The name in `$defs` of what each leads to that was somewhere else.
    names: BTreeMap<String, String>,
    /// What went there.
    moved: Schema,
    /// How many schemas it is inside of.
    depth: usize,
}

impl References {
    /// `reference` as every reader follows it: to one of the `$defs`, where what
    /// it leads to is put when it is anywhere else. None for one that leads
    /// nowhere.
    fn plain(&mut self, reference: &str) -> Option<String> {
        let target = referred_to(reference, &self.root)?;
        // Not every reader takes an escape out of a name.
        let plain = |name: &str| {
            !name.is_empty() && name.chars().all(|c| c.is_ascii_alphanumeric() || "_.-".contains(c))
        };
        let defined = ["#/$defs/", "#/definitions/"];
        if defined.iter().any(|place| reference.strip_prefix(place).is_some_and(plain)) {
            return Some(reference.to_string());
        }
        let target = target.as_object()?.clone();
        if let Some(name) = self.names.get(reference) {
            return Some(format!("#/$defs/{name}"));
        }
        if self.depth > DEEPEST {
            return None;
        }
        let words = unescaped(reference);
        let words = words.split(|c: char| !c.is_ascii_alphanumeric()).filter(|word| !word.is_empty());
        let mut name = words.collect::<Vec<_>>().join("_");
        if name.is_empty() {
            name.push_str("root");
        }
        let taken = self.root.get("$defs").and_then(Value::as_object).cloned().unwrap_or_default();
        while self.moved.contains_key(&name) || taken.contains_key(&name) {
            name.push('_');
        }
        // Before it is gone through, because it can contain itself.
        self.names.insert(reference.to_string(), name.clone());
        self.moved.insert(name.clone(), json!({}));
        let target = Value::Object(normal(target, self));
        self.moved.insert(name.clone(), target);
        Some(format!("#/$defs/{name}"))
    }
}

/// The type of a value, or none for a list or an object.
fn type_of(value: &Value) -> Option<&'static str> {
    match value {
        Value::Null => Some("null"),
        Value::Bool(_) => Some("boolean"),
        Value::String(_) => Some("string"),
        Value::Number(_) => Some("number"),
        Value::Array(_) | Value::Object(_) => None,
    }
}

fn is_integer(value: &Value) -> bool {
    value.as_f64().is_some_and(|number| number.fract() == 0.0)
}

/// The values an argument may have (`enum`, or `const` for the only one): those
/// its type allows, and one list for each type where there are several.
fn mend_choice(node: &mut Schema) {
    let values = match (node.remove("const"), node.remove("enum")) {
        (None, None) => return,
        (Some(only), _) => vec![only],
        (None, Some(Value::Array(values))) => values,
        (None, Some(_)) => Vec::new(),
    };
    let allowed = node.contains_key("type").then(|| types_of(node));
    let values = unique(values.into_iter().filter(|value| {
        type_of(value).is_some_and(|its| {
            allowed.as_ref().is_none_or(|types| {
                types.iter().any(|t| t == its || (t == "integer" && is_integer(value)))
            })
        })
    }));
    let several = unique(values.iter().filter_map(type_of).map(Value::from));
    let ways: Vec<Value> = several
        .iter()
        .map(|its| {
            if its == "null" {
                return json!({ "type": its });
            }
            let some: Vec<_> = values.iter().filter(|v| type_of(v).is_some_and(|t| its == t)).collect();
            let integers = some.iter().all(|value| is_integer(value));
            json!({ "type": if integers { json!("integer") } else { its.clone() }, "enum": some })
        })
        .collect();
    let mut some = ways.iter().filter(|way| way["type"] != "null");
    match (some.next(), some.next()) {
        (Some(_), Some(_)) => {
            if !node.contains_key("anyOf") {
                node.remove("type");
                node.insert("anyOf".to_string(), ways.into());
            }
        }
        (Some(only), None) => {
            if !node.contains_key("type") {
                let its = &only["type"];
                let its = if ways.len() > 1 { json!([its, "null"]) } else { its.clone() };
                node.insert("type".to_string(), its);
            }
            node.insert("enum".to_string(), values.into());
        }
        (None, _) if !ways.is_empty() => {
            node.insert("type".to_string(), json!("null"));
        }
        (None, _) => {}
    }
}

/// Mends what only one reader or the other minds, and then refuses every request
/// over: a type there is none of, values it does not have, a reference it does
/// not follow, a bound past what an integer holds, properties written as a list,
/// a choice of nothing, an array that does not say what is in it or says so
/// place by place.
fn mend(node: &mut Schema, references: &mut References) {
    if let Some(reference) = node.remove("$ref") {
        if let Some(plain) = reference.as_str().and_then(|reference| references.plain(reference)) {
            node.insert("$ref".to_string(), plain.into());
        }
    }
    for choice in ["anyOf", "oneOf", "allOf"] {
        if listed(node.get(choice)).is_empty() {
            node.remove(choice);
        }
    }
    if !node.contains_key("anyOf") {
        if let Some(choice) = node.remove("oneOf") {
            node.insert("anyOf".to_string(), choice);
        }
    }
    if let [Value::Object(only)] = listed(node.get("allOf")) {
        if !only.keys().any(|key| node.contains_key(key) && key != "description") {
            let only = only.clone();
            node.remove("allOf");
            for (key, value) in only {
                node.entry(key).or_insert(value);
            }
        }
    }
    if let Some(named) = node.get("type") {
        let several = named.is_array();
        let known = |name: Value| name.as_str().and_then(type_called).map(Value::from);
        let mut types = unique(types_of(node).into_iter().filter_map(known));
        if types.is_empty() {
            node.remove("type");
        } else {
            let types = if several { types.into() } else { types.swap_remove(0) };
            node.insert("type".to_string(), types);
        }
    }
    mend_choice(node);
    for bound in BOUNDS {
        let holds = |bound: &Value| bound.as_f64().is_some_and(|n| n.abs() <= MAX_SAFE_INTEGER);
        if !node.get(*bound).is_some_and(holds) {
            node.remove(*bound);
        }
    }
    let described = match node.get("properties") {
        Some(properties) => properties.is_object(),
        None => node.get("type").is_none_or(|its| its != "object"),
    };
    if !described {
        node.insert("properties".to_string(), json!({}));
    }
    if let Some(Value::Array(required)) = node.remove("required") {
        let required = match node.get("properties") {
            Some(properties) => unique(required.into_iter().filter(|name| {
                name.as_str().is_some_and(|name| properties.get(name).is_some())
            })),
            None => required,
        };
        node.insert("required".to_string(), required.into());
    }
    if !node.get("additionalProperties").is_some_and(|more| more.is_boolean() || more.is_object()) {
        node.remove("additionalProperties");
    }
    let items = match node.get("items") {
        Some(Value::Array(places)) => {
            let mut each = unique(places.iter().cloned());
            Some(match each.len() {
                0 => json!({}),
                1 => each.swap_remove(0),
                _ => json!({ "anyOf": each }),
            })
        }
        Some(Value::Object(_)) => None,
        _ => types_of(node).iter().any(|its| its == "array").then(|| json!({})),
    };
    if let Some(items) = items {
        node.insert("items".to_string(), items);
    }
}

/// `value` as a schema. Some generators write `{ "properties": { "foo":
/// "string" } }`, which llama.cpp refuses with `Unrecognized schema: "string"`.
/// Others put the description there, or `true` for anything at all, which not
/// every reader takes.
fn as_schema(value: Value, references: &mut References) -> Value {
    let mut node = Schema::new();
    match value {
        Value::Object(schema) => node = schema,
        Value::String(word) => match type_called(&word) {
            Some(its) => _ = node.insert("type".to_string(), its.into()),
            None => _ = node.insert("description".to_string(), word.into()),
        },
        _ => return json!({}),
    }
    Value::Object(normal(node, references))
}

/// What is inside a schema where it holds something else than schemas.
fn inside(value: Value, references: &mut References) -> Value {
    match value {
        Value::Object(node) => Value::Object(normal(node, references)),
        Value::Array(parts) => parts.into_iter().map(|part| inside(part, references)).collect(),
        other => other,
    }
}

/// A schema with everything in it that a reader trips over taken out or put
/// right.
fn normal(node: Schema, references: &mut References) -> Schema {
    references.depth += 1;
    let mut normal = Schema::new();
    for (key, value) in node {
        // Generators write `null` for what nobody said; only these two can mean it.
        if value.is_null() && key != "default" && key != "const" {
            continue;
        }
        let value = match (key.as_str(), value) {
            ("properties" | "patternProperties" | "definitions" | "$defs", Value::Object(named)) => {
                let named = named.into_iter();
                Value::Object(named.map(|(name, value)| (name, as_schema(value, references))).collect())
            }
            ("anyOf" | "oneOf" | "allOf" | "prefixItems" | "items", Value::Array(several)) => {
                several.into_iter().map(|value| as_schema(value, references)).collect()
            }
            ("items", each) => as_schema(each, references),
            // Literal data, not sub-schemas: leave untouched.
            ("examples" | "example" | "default" | "enum" | "const", data) => data,
            (_, value) => inside(value, references),
        };
        normal.insert(key, value);
    }
    mend(&mut normal, references);
    references.depth -= 1;

    let nested = ["type", "properties", "items", "anyOf", "oneOf", "allOf", "$ref"];
    if normal.contains_key("description") && !nested.iter().any(|key| normal.contains_key(*key)) {
        normal.insert("type".to_string(), json!("string"));
    }
    // Bounded repetition (`char{0,10000}`, 100-item arrays) explodes llama.cpp's
    // grammar compiler; the model keeps `type` and `description`.
    normal.retain(|key, value| match (key.as_str(), value.as_str()) {
        ("format", Some(format)) => !LLAMACPP_BROKEN_STRING_FORMATS.contains(&format),
        ("pattern", Some(pattern)) => !pattern_unsupported_by_llamacpp(pattern),
        (key, _) => !LLAMACPP_BOUNDED_KEYWORDS.contains(&key),
    });
    normal
}

/// The two ways an argument may be described where one of several schemas applies.
fn either_way(one: Value, other: Value) -> Value {
    if one == other {
        return one;
    }
    let mut ways = match one {
        // One that was put together here before.
        Value::Object(mut several) if several.len() == 1 && several.get("anyOf").is_some_and(Value::is_array) => {
            listed(several.remove("anyOf").as_ref()).to_vec()
        }
        one => vec![one],
    };
    ways.push(other);
    json!({ "anyOf": unique(ways) })
}

/// The arguments of a schema, with those behind its references and choices.
#[derive(Default)]
struct Arguments {
    properties: Schema,
    required: Vec<Value>,
}

impl Arguments {
    /// `depth` and what is `left` of the parts are enough for what people write,
    /// and an end for a schema that names itself.
    fn of(schema: &Value, root: &Value, depth: u8, left: &mut usize) -> Self {
        let mut found = Self::default();
        let (Some(schema), Some(depth), Some(less)) =
            (schema.as_object(), depth.checked_sub(1), left.checked_sub(1))
        else {
            return found;
        };
        *left = less;
        found.add(schema.get("properties").and_then(Value::as_object).cloned().unwrap_or_default());
        found.need(listed(schema.get("required")).to_vec());
        let behind = schema.get("$ref").and_then(Value::as_str).and_then(|to| referred_to(to, root));
        for part in behind.into_iter().chain(listed(schema.get("allOf"))) {
            let part = Self::of(part, root, depth, left);
            found.add(part.properties);
            found.need(part.required);
        }
        for choice in ["anyOf", "oneOf"] {
            let parts = listed(schema.get(choice)).iter().map(|part| Self::of(part, root, depth, left));
            // What only one of them needs has to stay optional.
            let mut by_all: Option<Vec<Value>> = None;
            for part in parts {
                found.add(part.properties);
                by_all = Some(match by_all {
                    None => part.required,
                    Some(so_far) => so_far.into_iter().filter(|name| part.required.contains(name)).collect(),
                });
            }
            found.need(by_all.unwrap_or_default());
        }
        found
    }

    fn add(&mut self, properties: Schema) {
        for (name, how) in properties {
            let how = match self.properties.remove(&name) {
                Some(so_far) => either_way(so_far, how),
                None => how,
            };
            self.properties.insert(name, how);
        }
    }

    fn need(&mut self, names: Vec<Value>) {
        self.required = unique(std::mem::take(&mut self.required).into_iter().chain(names));
    }
}

/// What OpenAI and Anthropic take in the outermost schema of no tool.
const NOT_OUTERMOST: &[&str] = &["$ref", "anyOf", "oneOf", "allOf", "not", "enum", "const"];

/// Gives the input schema of a tool the form every service takes: the outermost
/// one a plain object with its arguments, and nothing in it that a reader trips
/// over.
///
/// Keep this behavior aligned with `normalizeToolInputSchema` in the frontend;
/// both are held to `toolSchema.fixtures.json`.
pub(crate) fn normalize_openai_tool_parameters_schema(schema: &mut Value) {
    let root = if schema.is_object() { schema.take() } else { json!({}) };
    let Arguments { properties, required } = Arguments::of(&root, &root, 9, &mut { MOST_PARTS });
    let mut plain = root.as_object().cloned().unwrap_or_default();
    plain.retain(|key, _| !NOT_OUTERMOST.contains(&key.as_str()));
    plain.insert("type".to_string(), json!("object"));
    plain.insert("properties".to_string(), properties.into());
    if !required.is_empty() {
        plain.insert("required".to_string(), required.into());
    }
    let mut references = References { root, names: BTreeMap::new(), moved: Schema::new(), depth: 0 };
    let mut plain = normal(plain, &mut references);
    if !references.moved.is_empty() {
        let defs = plain.entry("$defs").or_insert_with(|| json!({}));
        if let Some(defs) = defs.as_object_mut() {
            defs.extend(references.moved);
        }
    }
    *schema = plain.into();
}

pub(crate) fn normalize_openai_tools_in_chat_body(body: &mut Value) {
    let tools = match body.get_mut("tools") {
        Some(t) => t,
        None => return,
    };

    let tools_arr = match tools.as_array_mut() {
        Some(a) => a,
        None => return,
    };

    for tool in tools_arr.iter_mut() {
        let function = match tool.get_mut("function") {
            Some(f) => f,
            None => continue,
        };
        let parameters = match function.get_mut("parameters") {
            Some(p) => p,
            None => continue,
        };

        normalize_openai_tool_parameters_schema(parameters);
    }
}

/// Only the desktop API-server path branches on this; the agent's key
/// rotation lives in `agent::genai_bridge`.
#[cfg(not(feature = "cli"))]
pub(crate) fn http_status_indicates_api_key_retry(status: StatusCode) -> bool {
    matches!(
        status,
        StatusCode::UNAUTHORIZED
            | StatusCode::PAYMENT_REQUIRED
            | StatusCode::FORBIDDEN
            | StatusCode::TOO_MANY_REQUESTS
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The app holds its own cleaner to the same cases.
    const CASES: &str =
        include_str!("../../../web-app/src/lib/chat/transport/toolSchema.fixtures.json");

    #[test]
    fn a_schema_takes_the_form_every_service_accepts() {
        let cases: Vec<Value> = serde_json::from_str(CASES).unwrap();
        assert!(cases.len() > 20);
        for case in &cases {
            let mut schema = case["schema"].clone();
            normalize_openai_tool_parameters_schema(&mut schema);
            assert_eq!(schema, case["wanted"], "{}", case["name"]);
            // Every request is gone through, also with one that was before.
            normalize_openai_tool_parameters_schema(&mut schema);
            assert_eq!(schema, case["wanted"], "{} (again)", case["name"]);
        }
    }

    /// A few lines of schema from a server kept the app busy for minutes, or
    /// ended it.
    #[test]
    fn a_schema_that_leads_round_and_round_has_an_end() {
        let itself = vec![json!({ "$ref": "#" }); 40];
        let mut schema = json!({ "type": "object", "properties": { "a": { "type": "string" } }, "anyOf": itself });
        let started = std::time::Instant::now();
        normalize_openai_tool_parameters_schema(&mut schema);
        assert!(started.elapsed().as_secs() < 2, "{:?}", started.elapsed());
        assert_eq!(schema, json!({ "type": "object", "properties": { "a": { "type": "string" } } }));

        let link = |n: usize| (format!("p{n}"), json!({ "$ref": format!("#/properties/p{}", n + 1) }));
        let chain: Schema = (0..20_000).map(link).collect();
        let mut schema = json!({ "type": "object", "properties": chain });
        normalize_openai_tool_parameters_schema(&mut schema);
        assert_eq!(schema["properties"].as_object().map(|all| all.len()), Some(20_000));
        assert_eq!(schema["properties"]["p0"], json!({ "$ref": "#/$defs/properties_p1" }));
    }
}
