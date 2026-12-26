//! The tools a server does not take as they are described.
//!
//! One tool it cannot read is enough for it to refuse the whole request,
//! whatever the user had asked, and MCP servers describe their tools as they
//! like. So what a refusal is about is put right in every tool, or that one tool
//! is left out.

use std::collections::BTreeSet;

use regex::Regex;
use serde_json::{json, Map, Value};

use super::{pattern, says, Pattern};

static DECLARATION: Pattern = Pattern::new(|| pattern(r"function_?declarations?\[(\d+)\]"));
static TOOL: Pattern = Pattern::new(|| pattern(r#"\btools?['"`]?\s*(?:\[|\.|,\s*)(\d+)"#));
static ABOUT_A_DEFINITION: Pattern =
    Pattern::new(|| pattern("schema|parameter|definition|declaration"));
static QUOTED: Pattern = Pattern::new(|| pattern(r#"['"`]([^'"`\s]+)['"`]"#));

static TOO_MANY: Pattern = Pattern::new(|| {
    let tools = "(?:tools|functions|function[ _]?declarations)";
    pattern(&format!(
        r#"too many {tools}\b|\b{tools}\b['"`]?.{{0,40}}(?:too (?:long|many)|maximum number|at most|no more than|exceed)|(?:maximum|at most|no more than|up to|limit of)\D{{0,30}}\d+ {tools}\b"#
    ))
});
static NUMBER: Pattern = Pattern::new(|| pattern(r"(\d+)"));
/// What every hosted service takes that says how many tools a request may hold.
const HOSTED: usize = 128;

/// Servers that hold a model to the schemas of its tools make a grammar of them
/// first.
static NO_GRAMMAR: Pattern =
    Pattern::new(|| pattern(r"\bgrammar\b|json schema (?:error|conversion)"));

static RULE_FOR_NAMES: Pattern =
    Pattern::new(|| pattern(r#"keys? should match pattern\s*['"`]([^'"`]+)['"`]"#));
static ABOUT_A_DESCRIPTION: Pattern = Pattern::new(|| pattern("description"));
static LONGEST: Pattern =
    Pattern::new(|| pattern(r"(?:maximum|max|at most|up to)\D{0,30}(\d+)"));
static WANTS_TYPES: Pattern = Pattern::new(|| {
    pattern(
        r#"missing field|type field|(?:have|specify|include) an? ['"`]?type|['"`]type['"`].{0,30}(?:required|missing)|(?:required|missing).{0,30}['"`]type['"`]"#,
    )
});
static WANTS_VALUES: Pattern = Pattern::new(|| pattern(r"\benum\b.{0,40}\bempty\b"));
/// The keyword a path in a schema ends with.
static KEYWORD_AT: Pattern = Pattern::new(|| pattern(r#"\.([a-z$]+)(?:\[\d+\])*['"`]?\s*:"#));
static KEYWORD: Pattern = Pattern::new(|| pattern(r#"['"`]([a-z$]+)['"`]"#));

/// What a schema says nothing without.
const ESSENTIAL: &[&str] = &[
    "type", "properties", "items", "required", "anyOf", "oneOf", "allOf", "$ref", "$defs",
    "definitions", "description", "enum",
];

/// What `pattern` finds in `said`, one after the other.
fn found<'a>(said: &'a str, pattern: &'static Pattern) -> impl Iterator<Item = &'a str> {
    let finds = pattern.as_ref().into_iter().flat_map(move |re| re.captures_iter(said));
    finds.filter_map(|find| find.get(1)).map(|word| word.as_str())
}

/// What a server is known to want of every tool.
#[derive(Clone, Default)]
struct Rules {
    /// The pattern for the names of arguments.
    names: Option<String>,
    /// The most characters a description may have.
    longest: Option<usize>,
    /// Every argument has to have a type.
    typed: bool,
    /// No value an argument may have can be empty.
    filled: bool,
    /// The keywords of a schema that it does not take.
    without: BTreeSet<String>,
    /// Something in one of the schemas, and it did not say in which: they keep
    /// what they need.
    bare: bool,
}

/// What one model at one address does not take of the tools it is offered.
#[derive(Default)]
pub(super) struct Definitions {
    rules: Rules,
    /// The definitions it refused, word for word: described another way, a tool
    /// is offered again.
    refused: Vec<Value>,
    /// The most tools a request may hold.
    most: Option<usize>,
}

impl Definitions {
    pub(super) fn fit(&self, body: &mut Value) {
        let Some(tools) = body.get_mut("tools").and_then(Value::as_array_mut) else {
            return;
        };
        tools.retain_mut(|tool| {
            tool.get_mut("function")
                .is_none_or(|one| self.rules.mend(one) && !self.refused.contains(one))
        });
        // The run's own tools come last.
        let surplus = tools.len().saturating_sub(self.most.unwrap_or(usize::MAX));
        tools.drain(..surplus);
    }

    /// Whether the refusal is about them. `said` is all it says, in words.
    pub(super) fn learn(&mut self, said: &str, sent: &Value) -> bool {
        let tools = sent["tools"].as_array().into_iter().flatten();
        let all: Vec<&Value> = tools.filter_map(|tool| tool.get("function")).collect();
        if all.is_empty() {
            return false;
        }
        if let Some(one) = meant(said, &all) {
            // A rule it states for all of them, if this one breaks it.
            let broken = |rules: &Rules| {
                let mut mended = one.clone();
                !rules.mend(&mut mended) || mended != *one
            };
            match self.rules.stated_in(said).into_iter().find(broken) {
                Some(rules) => self.rules = rules,
                None => self.refused.push(one.clone()),
            }
        } else if says(said, &TOO_MANY) {
            self.most = Some(most_in(said, all.len()));
        } else if says(said, &NO_GRAMMAR) && !self.rules.bare {
            self.rules.bare = true;
        } else {
            return false;
        }
        true
    }
}

/// The definition a refusal is about, when it is about one.
fn meant<'a>(said: &str, all: &[&'a Value]) -> Option<&'a Value> {
    // Gemini has them all in its first tool, whose number says nothing.
    let geminis = said.contains("GenerateContentRequest");
    let place = found(said, &DECLARATION)
        .next()
        .or_else(|| found(said, &TOOL).next().filter(|_| !geminis));
    if let Some(place) = place {
        return all.get(place.parse::<usize>().ok()?).copied();
    }
    if !says(said, &ABOUT_A_DEFINITION) {
        return None;
    }
    let quoted: Vec<&str> = found(said, &QUOTED).collect();
    let name = |one: &&Value| one["name"].as_str().is_some_and(|name| quoted.contains(&name));
    all.iter().copied().find(name)
}

/// The most tools a refusal of too many allows.
fn most_in(said: &str, offered: usize) -> usize {
    // 400 is the status, and nobody takes less than a handful.
    let most = found(said, &NUMBER)
        .filter_map(|digits| digits.parse().ok())
        .filter(|most| (8..offered).contains(most) && *most != 400)
        .max();
    most.unwrap_or(if offered > HOSTED { HOSTED } else { offered / 2 })
}

impl Rules {
    /// These, each time with one more that a refusal of a tool may state for all
    /// of them.
    fn stated_in(&self, said: &str) -> Vec<Self> {
        let mut stated = Vec::new();
        let mut rule = |set: &dyn Fn(&mut Self)| {
            let mut rules = self.clone();
            set(&mut rules);
            stated.push(rules);
        };
        if let Some(names) = found(said, &RULE_FOR_NAMES).next() {
            rule(&|rules| rules.names = Some(names.to_string()));
        }
        let longest = found(said, &LONGEST).next().filter(|_| says(said, &ABOUT_A_DESCRIPTION));
        if let Some(longest) = longest.and_then(|most| most.parse().ok()) {
            rule(&|rules| rules.longest = Some(longest));
        }
        if says(said, &WANTS_TYPES) {
            rule(&|rules| rules.typed = true);
        }
        if says(said, &WANTS_VALUES) {
            rule(&|rules| rules.filled = true);
        }
        for keyword in found(said, &KEYWORD_AT).take(1).chain(found(said, &KEYWORD)) {
            if !ESSENTIAL.contains(&keyword) {
                rule(&|rules| _ = rules.without.insert(keyword.to_string()));
            }
        }
        stated
    }

    /// Puts a definition the way the server takes it. False when that costs an
    /// argument the tool cannot be called without.
    fn mend(&self, one: &mut Value) -> bool {
        if let (Some(longest), Some(Value::String(text))) = (self.longest, one.get_mut("description")) {
            shorten(text, longest);
        }
        let names = self.names.as_deref().and_then(|rule| Regex::new(rule).ok());
        one.get_mut("parameters").is_none_or(|schema| self.mend_schema(schema, names.as_ref()))
    }

    /// The same for a schema and every schema inside it.
    fn mend_schema(&self, schema: &mut Value, names: Option<&Regex>) -> bool {
        let Some(node) = schema.as_object_mut() else {
            return true;
        };
        if self.typed {
            give_type(node);
        }
        if self.filled {
            if let Some(Value::Array(values)) = node.get_mut("enum") {
                values.retain(|value| value != "");
                if values.is_empty() {
                    node.remove("enum");
                }
            }
        }
        node.retain(|key, _| {
            !self.without.contains(key) && (!self.bare || ESSENTIAL.contains(&key.as_str()))
        });
        let mut callable = true;
        if let (Some(names), true) = (names, node.contains_key("properties")) {
            let needed = node.get("required").and_then(Value::as_array).into_iter().flatten();
            callable = needed.filter_map(Value::as_str).all(|name| names.is_match(name));
            if let Some(Value::Object(properties)) = node.get_mut("properties") {
                properties.retain(|name, _| names.is_match(name));
            }
        }
        for (key, inside) in node {
            let schemas: Vec<&mut Value> = match (key.as_str(), inside) {
                ("properties" | "$defs" | "definitions", Value::Object(named)) => named.values_mut().collect(),
                ("anyOf" | "oneOf" | "allOf", Value::Array(several)) => several.iter_mut().collect(),
                ("items", each) => vec![each],
                _ => continue,
            };
            for schema in schemas {
                callable &= self.mend_schema(schema, names);
            }
        }
        callable
    }
}

/// Says of an argument what it is, where its schema does not.
fn give_type(node: &mut Map<String, Value>) {
    let says_it = ["type", "$ref", "anyOf", "oneOf", "allOf"];
    if says_it.iter().any(|key| node.contains_key(*key)) {
        return;
    }
    let kind = if node.contains_key("properties") {
        "object"
    } else if node.contains_key("items") {
        "array"
    } else {
        "string"
    };
    node.insert("type".to_string(), json!(kind));
}

/// Cuts `text` between two words, to at most `longest` characters.
fn shorten(text: &mut String, longest: usize) {
    if text.chars().count() <= longest {
        return;
    }
    let cut: String = text.chars().take(longest.saturating_sub(1)).collect();
    let whole = cut.rfind(char::is_whitespace).map_or(cut.as_str(), |at| cut[..at].trim_end());
    *text = format!("{whole}…");
}
