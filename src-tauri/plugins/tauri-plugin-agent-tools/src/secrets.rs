//! Finding credentials in text, and keeping them out of what is kept.
//! AH-045 / AH-157.
//!
//! Two jobs that share one detector. Before a diff is shown or applied, a
//! secret in it is worth stopping for: a key committed by accident is a key
//! that has to be rotated, and the moment to catch it is before it is written.
//! Before anything is persisted or rendered, a secret in it is worth removing:
//! a transcript, an audit line and an error message all outlive the session.
//!
//! Deliberately conservative about what it calls a secret, and deliberately
//! blunt about what it does with one. A false positive costs someone an
//! explanation; a false negative writes a live credential into a file that
//! gets shared.

use serde::{Deserialize, Serialize};

/// What kind of credential was found. Named, because the remedy differs.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SecretKind {
    PrivateKey,
    ApiKey,
    Token,
    Password,
    ConnectionString,
}

impl SecretKind {
    pub fn as_str(self) -> &'static str {
        match self {
            SecretKind::PrivateKey => "private key",
            SecretKind::ApiKey => "API key",
            SecretKind::Token => "token",
            SecretKind::Password => "password",
            SecretKind::ConnectionString => "connection string",
        }
    }
}

/// One find. Carries where it was, never what it was.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct SecretFinding {
    pub kind: SecretKind,
    /// 1-based line within the text scanned.
    pub line: usize,
    /// The file the line belongs to, when scanning a diff.
    #[serde(default)]
    pub file: String,
    /// A few characters of context with the value itself masked, so a person
    /// can find the line without the finding becoming a second copy of the
    /// secret.
    pub hint: String,
}

const REDACTED: &str = "[redacted]";

/// Does this line carry a credential, and of what kind?
///
/// Matched on shape rather than on a list of vendors: an assignment whose name
/// says "secret" and whose value looks like one, a PEM header, a URL with a
/// password in it. A vendor list ages badly and misses the in-house token
/// nobody registered.
fn classify_line(line: &str, guard: bool) -> Option<(SecretKind, String)> {
    // One diff marker, not every leading dash: stripping them all turns a PEM
    // header into ordinary text and the detector walks straight past a private
    // key, which is the single worst thing it could miss.
    let body = line
        .strip_prefix('+')
        .or_else(|| line.strip_prefix('-'))
        .unwrap_or(line);
    let trimmed = body.trim();
    if trimmed.is_empty() {
        return None;
    }
    if is_pem_begin(trimmed) {
        return Some((
            SecretKind::PrivateKey,
            "-----BEGIN … PRIVATE KEY-----".into(),
        ));
    }

    // scheme://user:password@host
    if !url_password_spans(trimmed).is_empty() {
        return Some((SecretKind::ConnectionString, mask_after(trimmed, "://")));
    }

    // A credential written into a sentence.
    //
    // Everything above this point needs the credential to be *shaped* like
    // something -- an assignment, a URL, a PEM header. That is the right model
    // for a diff or a config file, which is what this scanner was built for.
    // It is the wrong model for prose, and memory content is prose: "The API
    // key is sk-live-..." has no `NAME =` anywhere in it, so it walked straight
    // through and was stored verbatim. Found by a test asserting that
    // automatic memory saving refuses a secret; it did not.
    if let Some(found) = token_like(trimmed, guard) {
        return Some(found);
    }

    // NAME = value, where the name says what the value is -- every such pair
    // on the line, not just the first (Jozkah/jan#275): minified JSON and
    // multi-export lines put the secret after another key, and base64
    // padding is not the separator of `password: c2Vj…=`.
    // A placeholder is not a secret, and flagging one trains people to ignore
    // the warning that matters.
    named_pairs(trimmed).into_iter().find_map(|(name, v, w)| {
        let value = &trimmed[v..w];
        // An AWS secret access key has a shape of its own, and the shape is
        // the evidence, as the `AKIA` prefix is for the key id beside it: the
        // word "example" in one does not make it a stand-in. AWS's own sample
        // pair used to be flagged on its key-id line and waved through on the
        // secret line.
        let aws = is_aws_secret_pair(&name, value);
        // An already-redacted value is not a secret to find again; flagging it
        // made a second redaction pass wipe the whole line.
        if value.len() < 8
            || value.contains(REDACTED)
            || (!aws
                && (is_placeholder(value)
                    || is_code_reference(trimmed, v, value)
                    || (guard
                        && (counts_tokens(&name, value)
                            || is_sample(trimmed, v, value)
                            || is_shortened(&name, trimmed, v, value)))
                    || is_benign_value(trimmed, v, value)))
        {
            return None;
        }
        let kind = secret_name_kind(&name)?;
        Some((kind, format!("{name}={REDACTED}")))
    })
}

/// Whether this is how many tokens there are and not one of them: `tokens=16384/32768`,
/// `max_tokens: 128k-in,8k-out`. In a project about language models that stands in every
/// second file. The name has to be a plural that says nothing of a login, and each part
/// of the value a number, with a unit at most, or a word; one that mixes more than that,
/// or runs on for as long as a credential does, is none. For what is written only: what
/// is hidden in a log stays hidden.
fn counts_tokens(name: &str, value: &str) -> bool {
    const OF_A_LOGIN: [&str; 17] = [
        "access", "refresh", "auth", "api", "app", "session", "recovery", "backup", "secret", "bearer", "csrf",
        "device", "reset", "service", "otp", "login", "invite",
    ];
    let is_part_of_a_count = |part: &str| {
        let unit = part.trim_start_matches(|c: char| c.is_ascii_digit());
        part.len() <= 15 && (unit.len() == part.len() || unit.len() <= 4) && unit.chars().all(|c| c.is_ascii_alphabetic())
    };
    name.ends_with("tokens")
        && !OF_A_LOGIN.iter().any(|word| name.contains(word))
        && value.split(|c: char| !c.is_alphanumeric()).all(is_part_of_a_count)
}

/// Whether this is a key as a page shows it, with its middle left out: `"sk-gl-8f2a…9c1d"`,
/// or `` `sk-gl-${start}…${end}` `` where a program does it. No key holds a `…`, and of one
/// shortened like that 16 characters are written at most. Not for a password, which can be
/// shorter than that as a whole, and not in a `.env` line. For what is written only.
fn is_shortened(name: &str, line: &str, v: usize, value: &str) -> bool {
    !name.contains("passw")
        && !is_env_assignment(line, v)
        && text_written(&line[v..], value).is_some_and(|text| text.chars().count() <= 16)
}

/// What a shortened key or a template for one says itself. `None` where nothing is left
/// out, where that cannot be told, and where a `${` holds a value (`${KEY:-abc}`).
fn text_written(rest: &str, value: &str) -> Option<String> {
    // Unquoted, the value was cut at the first `}`.
    let whole = match rest.strip_prefix('`') {
        Some(inner) => &inner[..inner.find('`')?],
        None if value.contains("${") && rest[value.len()..].starts_with('}') => rest.split_whitespace().next()?,
        None => value,
    };
    if !whole.contains('…') {
        return None;
    }
    let mut parts = whole.split("${");
    let mut text = parts.next()?.to_string();
    for part in parts {
        let (inside, after) = part.split_once('}')?;
        if [":-", "||", "??"].iter().any(|or| inside.contains(or)) {
            return None;
        }
        text.push_str(after);
    }
    Some(text.replace('…', ""))
}

/// Whether this is a stand-in that says so, or one of several sample passwords, as tests
/// have them for their users: `"CHANGE_ME"`, `"a-long-password-2"`. Both are words alone,
/// the second with a small number behind a dash, in quotes, and not in a `.env` line. For
/// what is written only, like [`counts_tokens`].
fn is_sample(line: &str, v: usize, value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    let is_words = |text: &str| text.chars().all(|c| c.is_ascii_alphabetic() || matches!(c, '-' | '_'));
    if is_words(&lower) {
        let words: Vec<&str> = lower.split(['-', '_']).collect();
        return words.windows(2).any(|pair| pair == ["change", "me"]);
    }
    let quoted = v > 0 && matches!(line.as_bytes()[v - 1], b'"' | b'\'');
    let words = lower.trim_end_matches(|c: char| c.is_ascii_digit());
    quoted
        && !is_env_assignment(line, v)
        && (1..=2).contains(&(lower.len() - words.len()))
        && words.ends_with(['-', '_'])
        && is_words(words)
        && ["password", "passwd", "secret", "token"].iter().any(|thing| words.contains(thing))
}

/// Whether a value that sits after a credential-sounding name is plainly not a
/// credential. Used by the write guard only: redaction stays blunt, because
/// hiding a harmless value costs nothing and leaking a real one does.
///
/// A person writing authentication code names things `password`, `secret` and
/// `token` all day. What matters is the value: an identifier or expression is
/// code reading a credential from somewhere else (`password: hashedPassword`,
/// `secret: process.env.SESSION_SECRET!`, `token: Option<String>`), a label or
/// sentence is text (`'Confirm password'`), and a fixture says so in its value
/// (`'test-password-123'`). None of them is the credential itself.
fn is_benign_value(line: &str, v: usize, value: &str) -> bool {
    let quoted = v > 0 && matches!(line.as_bytes()[v - 1], b'"' | b'\'');
    let lower = value.to_ascii_lowercase();
    if quoted && value.contains(char::is_whitespace) {
        return true;
    }
    if is_stand_in_value(&lower) || is_filled_in(line, v, value) || names_code(line, v, value) {
        return true;
    }
    // A label: only words, one of which is the thing the field asks for.
    let words_only = lower
        .chars()
        .all(|c| c.is_ascii_alphabetic() || matches!(c, '-' | '_' | ' '));
    if words_only
        && ["password", "passwd", "secret", "token", "credential", "api-key", "api_key", "apikey"]
            .iter()
            .any(|w| lower.contains(w))
    {
        return true;
    }
    if quoted || is_env_assignment(line, v) {
        return false;
    }
    // An unquoted identifier or expression: no digits (a generated secret has
    // them), and some structure that only code has.
    let first = value.chars().next().unwrap_or(' ');
    let identifier_chars = value.chars().all(|c| {
        c.is_ascii_alphabetic()
            || matches!(c, '_' | '$' | '.' | '!' | '?' | '<' | '>' | '[' | ']' | ':' | '&')
    });
    let structured = value.chars().skip(1).any(|c| c.is_ascii_uppercase())
        || value
            .chars()
            .any(|c| matches!(c, '_' | '$' | '.' | '!' | '?' | '<' | '>' | '[' | ']' | ':'));
    (first.is_ascii_alphabetic() || matches!(first, '_' | '$' | '&')) && identifier_chars && structured
}

/// Words that say what a credential is for.
const CREDENTIAL_WORDS: [&str; 7] = ["password", "passwd", "secret", "token", "credential", "key", "auth"];

/// A place in a text that code fills in when it runs: `f"Password: {entry.password}"`
/// in Python, `"#{user.password}"` in Ruby. A password manager's own source was
/// refused for it. What stands inside has to be plain names up to the closing
/// brace, and one of them has to say that it is the credential: ODBC puts the
/// password itself in braces, a map (`auth: {password: ...}`) has it further on,
/// and so has `{password || "..."}`.
fn is_filled_in(line: &str, v: usize, value: &str) -> bool {
    let Some(inside) = value.strip_prefix("#{").or_else(|| value.strip_prefix('{')) else {
        return false;
    };
    // Unquoted, the pair ends before the closing brace.
    let closed = inside
        .strip_suffix('}')
        .map(|inside| (inside, ""))
        .or_else(|| Some((inside, line[v + value.len()..].strip_prefix('}')?)));
    let Some((inside, after)) = closed else {
        return false;
    };
    let lower = inside.to_ascii_lowercase();
    !is_env_assignment(line, v)
        && !after.starts_with(|c: char| c.is_ascii_alphanumeric())
        && CREDENTIAL_WORDS.iter().any(|word| lower.contains(word))
        && inside.starts_with(|c: char| c.is_ascii_alphabetic() || c == '_')
        && inside.split(['.', '(', ')', '[', ']', '!', '?']).filter(|part| !part.is_empty()).all(is_plain_name)
}

/// Where a program starts, as `pyproject.toml` has it (`password_manager:main`),
/// or the pattern of a check (`/^[A-Z0-9!@#]+$/`). Any other `a:b` may be a user
/// and a password.
fn names_code(line: &str, v: usize, value: &str) -> bool {
    if is_env_assignment(line, v) {
        return false;
    }
    let quoted = v > 0 && matches!(line.as_bytes()[v - 1], b'"' | b'\'');
    if !quoted && (value.starts_with("/^[") || value.starts_with("/[")) {
        return true;
    }
    value.split_once(':').is_some_and(|(module, function)| {
        matches!(function, "main" | "cli" | "app" | "run") && module.split('.').all(is_plain_name)
    })
}

/// A name without a digit, since those are what a generated secret has.
fn is_plain_name(part: &str) -> bool {
    !part.is_empty() && part.chars().all(|c| c.is_ascii_alphabetic() || c == '_')
}

/// A value that announces itself as a fixture or a stand-in.
fn is_stand_in_value(lower: &str) -> bool {
    [
        "test", "fake", "dummy", "sample", "placeholder", "changeme", "example", "your-", "your_",
        "xxxx",
    ]
    .iter()
    .any(|w| lower.contains(w))
        || lower.starts_with("${")
        || lower.starts_with("{{")
        || lower.starts_with('<')
}

/// A PEM / OpenSSH / PGP private-key header line: `-----BEGIN ... PRIVATE KEY...-----`.
/// Needs the dashes, so a sentence mentioning "begin" and "private key" is not one.
fn is_pem_begin(trimmed: &str) -> bool {
    let Some(at) = trimmed.find("----BEGIN ") else {
        return false;
    };
    let after = &trimmed[at + 10..];
    after.contains("PRIVATE KEY") && trimmed.ends_with("-----")
}

fn is_pem_end(trimmed: &str) -> bool {
    trimmed.contains("-----END ") && trimmed.contains("PRIVATE KEY")
}

/// Most lines of one key block that are redacted when no END line shows up.
const PEM_LINE_CAP: usize = 200;

/// Byte ranges of the password in every `scheme://user:password@host` on the
/// line. The authority ends at whitespace, `/`, `?`, `#` or a quote; an
/// all-digit "password" is a port (`host:8080@...`); stand-ins are skipped.
fn url_password_spans(line: &str) -> Vec<(usize, usize)> {
    let mut spans = Vec::new();
    let mut from = 0;
    while let Some(rel) = line[from..].find("://") {
        let start = from + rel + 3;
        let rest = &line[start..];
        let end = rest
            .find(|c: char| c.is_whitespace() || matches!(c, '/' | '?' | '#' | '"' | '\'' | '<' | '>'))
            .unwrap_or(rest.len());
        let authority = &rest[..end];
        if let Some(at) = authority.rfind('@') {
            let userinfo = &authority[..at];
            if let Some(colon) = userinfo.find(':') {
                let password = &userinfo[colon + 1..];
                if !password.is_empty()
                    && !password.bytes().all(|b| b.is_ascii_digit())
                    && !is_stand_in_password(password)
                {
                    spans.push((start + colon + 1, start + at));
                }
            }
        }
        from = start + end;
    }
    spans
}

/// Replace just the password of every URL userinfo on the line.
fn redact_url_passwords(line: &str) -> Option<String> {
    let spans = url_password_spans(line);
    if spans.is_empty() {
        return None;
    }
    let mut out = String::with_capacity(line.len());
    let mut copied = 0;
    for (s, e) in spans {
        out.push_str(&line[copied..s]);
        out.push_str(REDACTED);
        copied = e;
    }
    out.push_str(&line[copied..]);
    Some(out)
}

/// A whole-value shell reference: `$VAR`, `${VAR}` or `$(...)`.
fn is_variable_reference(value: &str) -> bool {
    let ident = |s: &str| {
        let mut c = s.chars();
        matches!(c.next(), Some(f) if f.is_ascii_alphabetic() || f == '_')
            && c.all(|c| c.is_ascii_alphanumeric() || c == '_')
    };
    if let Some(rest) = value.strip_prefix("${") {
        return rest.strip_suffix('}').is_some_and(ident);
    }
    if let Some(rest) = value.strip_prefix("$(") {
        return rest.strip_suffix(')').is_some_and(|r| !r.is_empty());
    }
    value.strip_prefix('$').is_some_and(ident)
}

/// The password half of `user:password@host`, when it is a stand-in.
fn is_stand_in_password(password: &str) -> bool {
    let lower = password.to_ascii_lowercase();
    lower.contains(REDACTED)
        || is_stand_in_value(&lower)
        || lower.is_empty()
        || lower.starts_with('$')
        || lower.starts_with('%')
        || matches!(
            lower.as_str(),
            "password" | "pass" | "pwd" | "secret" | "postgres" | "root" | "user" | "guest" | "mysql"
        )
}

/// Every `name<sep>value` pair on a line, separator `=` or `:`: the lowercase
/// name and the byte range of its value (inside quotes when quoted). A value
/// ends at its closing quote, or unquoted at whitespace, `,`, `}`, `;`, `&` or
/// a quote. Scanning resumes after each value, so `=` padding inside a
/// base64 value is never read as a separator.
fn named_pairs(line: &str) -> Vec<(String, usize, usize)> {
    let bytes = line.as_bytes();
    let mut pairs = Vec::new();
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] != b'=' && bytes[i] != b':' {
            i += 1;
            continue;
        }
        // Past spaces and quotes, escaped ones included: inside a JSON string
        // the name reads `\"api_key\"` (Jozkah/jan#276).
        let mut end = i;
        while end > 0 && matches!(bytes[end - 1], b' ' | b'\t' | b'"' | b'\'' | b'\\') {
            end -= 1;
        }
        let mut start = end;
        while start > 0
            && (bytes[start - 1].is_ascii_alphanumeric() || matches!(bytes[start - 1], b'_' | b'-' | b'.'))
        {
            start -= 1;
        }
        let mut v = i + 1;
        while v < bytes.len() && matches!(bytes[v], b' ' | b'\t') {
            v += 1;
        }
        let escaped = bytes.get(v) == Some(&b'\\')
            && matches!(bytes.get(v + 1), Some(b'"') | Some(b'\''));
        if escaped {
            v += 1;
        }
        let quote = bytes.get(v).copied().filter(|b| *b == b'"' || *b == b'\'');
        if quote.is_some() {
            v += 1;
        }
        let mut w = v;
        while w < bytes.len() {
            let b = bytes[w];
            let stop = match quote {
                // An escaped value closes at `\"`: stop at the backslash, so
                // the escape stays and the JSON string stays valid.
                Some(q) => b == q || (escaped && b == b'\\'),
                None => b.is_ascii_whitespace() || matches!(b, b',' | b'}' | b';' | b'&' | b'"' | b'\''),
            };
            if stop {
                break;
            }
            w += 1;
        }
        if start < end {
            pairs.push((line[start..end].to_ascii_lowercase(), v, w));
        }
        i = w.max(i + 1);
    }
    pairs
}

/// Whether a lowercase value name says the value is a credential, and which.
fn secret_name_kind(name: &str) -> Option<SecretKind> {
    let kind = if name.contains("private_key") || name.contains("privatekey") {
        SecretKind::PrivateKey
    } else if name.contains("password") || name.contains("passwd") {
        SecretKind::Password
    } else if name.contains("token") {
        SecretKind::Token
    } else if name.contains("api_key")
        || name.contains("apikey")
        || name.contains("secret")
        || name.contains("access_key")
    {
        SecretKind::ApiKey
    } else if name.contains("authorization")
        || name.ends_with("auth")
        || name.contains("proxy-authorization")
    {
        // `Authorization: Bearer …` and `Authorization: Basic …` are the most
        // common way a credential appears in tool output and in anything
        // pasted from a terminal, and the header's name says nothing about
        // tokens or keys -- so the rules above walked straight past it.
        SecretKind::Token
    } else {
        return None;
    };
    Some(kind)
}

/// Whether an unquoted value is code reading the credential from somewhere
/// else -- `secret = os.Getenv("SECRET")`, `token := load_token()` -- rather
/// than the credential itself. That is the fix the refusal asks for, so
/// refusing it too left the model no way to write the file.
fn is_call(line: &str, v: usize, value: &str) -> bool {
    let quoted = v > 0 && matches!(line.as_bytes()[v - 1], b'"' | b'\'');
    !quoted && value.contains('(')
}

/// A property read is code, not a literal credential.
///
/// Only identifier-shaped references qualify (`spend.spent`,
/// `process.env.API_KEY`). A dotted value that could be a credential is not
/// exempt: JWTs (`eyJ...`), parts that start with a digit, parts mixing
/// letters and digits the way generated secrets do (`abcd1234`), and the
/// value of an env-style `UPPER_NAME=value` assignment, which is a `.env` or
/// shell line rather than code.
fn is_code_reference(line: &str, v: usize, value: &str) -> bool {
    if is_call(line, v, value) {
        return true;
    }
    let quoted = v > 0 && matches!(line.as_bytes()[v - 1], b'"' | b'\'');
    if quoted || !value.contains('.') || value.starts_with("eyJ") || is_env_assignment(line, v) {
        return false;
    }
    value.split('.').all(|part| {
        let mut chars = part.chars();
        let Some(head) = chars.next() else {
            return false;
        };
        let has_digit = part.chars().any(|c| c.is_ascii_digit());
        let has_alpha = part.chars().any(|c| c.is_ascii_alphabetic());
        (head.is_ascii_alphabetic() || head == '_' || head == '$')
            && part
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '$')
            // `hunter2`, `abcd1234`: a letter/digit mix that long is a
            // generated secret, not a property name.
            && !(has_digit && has_alpha && part.len() >= 5 && !part.contains('_'))
    })
}

/// `NAME=value` with an upper-case name and no space around the `=`: a
/// `.env` / shell assignment, where a dotted value is data, not a property read.
fn is_env_assignment(line: &str, v: usize) -> bool {
    let before = line[..v].trim_end_matches(['"', '\'']);
    let Some(before) = before.strip_suffix('=') else {
        return false;
    };
    let name: String = before
        .chars()
        .rev()
        .take_while(|c| c.is_ascii_alphanumeric() || *c == '_')
        .collect();
    !name.is_empty() && name.chars().all(|c| c.is_ascii_uppercase() || c.is_ascii_digit() || c == '_')
}

/// An AWS secret access key under a name that says so: exactly 40 characters
/// of base64 (`A-Z a-z 0-9 / +`) after `aws_secret_access_key`,
/// `SecretAccessKey`, `secret_access_key` and the like. Only the unmistakable
/// stand-in markers excuse one (the list `token_like` uses for issued
/// credentials), since a real key can hold "test" or "example" by chance.
fn is_aws_secret_pair(name: &str, value: &str) -> bool {
    let squashed: String = name
        .chars()
        .filter(|c| c.is_ascii_alphanumeric())
        .map(|c| c.to_ascii_lowercase())
        .collect();
    let named = squashed.contains("secretaccesskey") || (squashed.contains("aws") && squashed.contains("secret"));
    let shaped = value.len() == 40
        && value.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '/' | '+'))
        && value.chars().any(|c| c.is_ascii_digit() || matches!(c, '/' | '+'));
    let low = value.to_ascii_lowercase();
    named && shaped && !["xxxx", "fake", "dummy", "placeholder"].iter().any(|w| low.contains(w))
}

/// Whether a value is a stand-in rather than a credential.
fn is_placeholder(value: &str) -> bool {
    let lower = value.to_ascii_lowercase();
    lower.contains("example")
        || lower.contains("changeme")
        || lower.contains("your-")
        || lower.starts_with("${")
        || lower.starts_with('<')
        || lower.chars().all(|c| c == 'x' || c == '*')
}

/// Replace the value of every `name = value` / `"name": "value"` on the line
/// whose name says it is a credential (Jozkah/jan#277). The word pass only
/// knows credentials by shape; a password has none, so on a line that also
/// held a shaped token it used to survive. `None` when nothing changed.
fn redact_named_values(line: &str) -> Option<String> {
    let mut out = String::with_capacity(line.len());
    let mut copied = 0;
    let mut changed = false;
    for (name, v, w) in named_pairs(line) {
        let value = &line[v..w];
        if secret_name_kind(&name).is_some()
            && value.len() >= 8
            && !value.contains(REDACTED)
            && !is_placeholder(value)
            && !is_code_reference(line, v, value)
        {
            out.push_str(&line[copied..v]);
            out.push_str(REDACTED);
            copied = w;
            changed = true;
        }
    }
    if !changed {
        return None;
    }
    out.push_str(&line[copied..]);
    Some(out)
}

/// Issued-credential prefixes, and how much must follow to be one.
///
/// Prefix plus a length floor rather than a full character-class pattern: these
/// are vendor-assigned shapes, so the prefix is the evidence and the length is
/// what separates a real key from someone typing `sk-` in a sentence about
/// keys. Deliberately conservative -- a missed credential is a stored
/// credential, but a false positive here refuses to remember something
/// harmless, so the floors are set where prose does not reach.
const ISSUED_PREFIXES: &[(&str, usize, SecretKind)] = &[
    // OpenAI, Stripe and everything that copied them.
    ("sk-", 20, SecretKind::ApiKey),
    ("sk_live_", 24, SecretKind::ApiKey),
    ("rk_live_", 24, SecretKind::ApiKey),
    ("pk-live-", 20, SecretKind::ApiKey),
    ("rk-live-", 20, SecretKind::ApiKey),
    // GitHub, all five token classes.
    ("ghp_", 30, SecretKind::Token),
    ("gho_", 30, SecretKind::Token),
    ("ghu_", 30, SecretKind::Token),
    ("ghs_", 30, SecretKind::Token),
    ("ghr_", 30, SecretKind::Token),
    // Slack.
    ("xoxb-", 24, SecretKind::Token),
    ("xoxp-", 24, SecretKind::Token),
    ("xoxa-", 24, SecretKind::Token),
    ("xoxs-", 24, SecretKind::Token),
    // AWS access key id.
    ("AKIA", 20, SecretKind::ApiKey),
    ("ASIA", 20, SecretKind::ApiKey),
    // Google.
    ("AIza", 35, SecretKind::ApiKey),
    // Anthropic.
    ("sk-ant-", 30, SecretKind::ApiKey),
];

/// Markup a value can be wrapped in: stripped before matching, kept in output.
const LEAD_PUNCT: [char; 7] = ['(', '[', '{', '<', '`', '*', '_'];
const TRAIL_PUNCT: [char; 9] = ['.', ';', ':', ')', ']', '}', '`', '*', '>'];

/// A credential recognisable by its own shape, anywhere in a line.
fn token_like(line: &str, guard: bool) -> Option<(SecretKind, String)> {
    // `Bearer <token>` and `Basic <token>` carry no variable name at all, and
    // are how a credential most often appears in pasted terminal output.
    let lower = line.to_ascii_lowercase();
    for scheme in ["bearer ", "basic "] {
        if let Some(at) = lower.find(scheme) {
            let rest = line[at + scheme.len()..].trim();
            let token: &str = rest.split_whitespace().next().unwrap_or("");
            // A credential is token68-shaped. `"Bearer "+cfg.InternalSecret)`
            // is code building the header from a variable, and refusing it
            // blocked a write that kept the secret out of the file.
            let shaped = token
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '.' | '_' | '~' | '+' | '/' | '='));
            if token.len() >= 16 && shaped {
                return Some((SecretKind::Token, format!("{scheme}{REDACTED}")));
            }
        }
    }

    // In what is written the markup around a key is not part of it either:
    // `<code>sk-your-key</code>` is one of 11. Nor is what a template fills in, or a key
    // that is shown with its middle left out (`sk-gl-${start}…${end}`).
    let ends = |c: char| {
        c.is_whitespace()
            || matches!(c, '"' | '\'' | ',' | '=')
            || (guard && matches!(c, '<' | '>' | '&' | '$' | '{' | '}' | '…'))
    };
    for word in line.split(ends) {
        // Punctuation a sentence puts after a value, not part of it.
        let word = word
            .trim_start_matches(LEAD_PUNCT)
            .trim_end_matches(TRAIL_PUNCT);
        if word.len() < 16 {
            continue;
        }
        // A JWT: three base64url segments, and the header always starts `eyJ`.
        // A stand-in is not an issued credential. Only the unmistakable markers
        // count: a real token can contain "test" by chance.
        let low = word.to_ascii_lowercase();
        if ["xxxx", "fake", "dummy", "placeholder"].iter().any(|w| low.contains(w)) {
            continue;
        }
        if word.starts_with("eyJ")
            && word.matches('.').count() == 2
            && word
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.' | '='))
        {
            return Some((SecretKind::Token, format!("jwt {REDACTED}")));
        }
        for (prefix, min_len, kind) in ISSUED_PREFIXES {
            if word.len() >= *min_len && word.starts_with(prefix) {
                return Some((*kind, format!("{prefix}{REDACTED}")));
            }
        }
    }
    None
}

fn split_assignment(line: &str) -> Option<(&str, &str)> {
    for separator in ['=', ':'] {
        if let Some(at) = line.find(separator) {
            let (head, value) = line.split_at(at);
            // The last token before the separator is the name: `const
            // STRIPE_SECRET = ...` and `export API_KEY=...` both name the
            // thing being set, and requiring the whole left side to look like
            // an identifier missed every declaration with a keyword in front
            // of it.
            let name = head
                .trim()
                .rsplit([' ', '\t'])
                .next()
                .unwrap_or("")
                .trim_matches(['"', '\'', ',', '(', '{'])
                .trim();
            if !name.is_empty()
                && name
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.')
            {
                return Some((name, &value[1..]));
            }
        }
    }
    None
}

fn mask_after(line: &str, marker: &str) -> String {
    match line.find(marker) {
        Some(at) => format!("{}{marker}{REDACTED}", &line[..at]),
        None => REDACTED.to_string(),
    }
}

/// Scan plain text. Line numbers are 1-based.
pub fn scan_text(text: &str) -> Vec<SecretFinding> {
    text.lines()
        .enumerate()
        .filter_map(|(i, line)| {
            classify_line(line, true).map(|(kind, hint)| SecretFinding {
                kind,
                line: i + 1,
                file: String::new(),
                hint,
            })
        })
        .collect()
}

/// Scan a unified diff, reporting only what the change *adds*. AH-157.
///
/// A secret on a removed line is a secret being taken out, which is the thing
/// we want people doing. Reporting it would make the warning fire on the fix.
pub fn scan_diff(diff: &str) -> Vec<SecretFinding> {
    let mut findings = Vec::new();
    let mut file = String::new();
    let mut line_no = 0usize;

    for raw in diff.lines() {
        if let Some(path) = raw.strip_prefix("+++ ") {
            file = path.trim_start_matches("b/").trim().to_string();
            line_no = 0;
            continue;
        }
        if raw.starts_with("--- ") || raw.starts_with("diff ") || raw.starts_with("index ") {
            continue;
        }
        if raw.starts_with("@@") {
            line_no = hunk_start(raw).unwrap_or(0);
            continue;
        }
        if raw.starts_with('-') {
            continue;
        }
        if let Some(added) = raw.strip_prefix('+') {
            line_no += 1;
            // The preview a person reviews draws a `  12 | text` gutter: the
            // number there is the line in the file, and the text after it is
            // the line.
            let (added, line_no) = match split_gutter(added) {
                Some((n, text)) => (text, n),
                None => (added, line_no),
            };
            if let Some((kind, hint)) = classify_line(added, true) {
                findings.push(SecretFinding {
                    kind,
                    line: line_no,
                    file: file.clone(),
                    hint,
                });
            }
            continue;
        }
        line_no += 1;
    }

    findings
}

/// `"  12 | text"` -> `(12, "text")`.
fn split_gutter(line: &str) -> Option<(usize, &str)> {
    let (number, text) = line.split_once(" | ")?;
    let n = number.trim().parse::<usize>().ok()?;
    Some((n, text))
}

/// The new-file starting line of a hunk header: `@@ -a,b +c,d @@`.
fn hunk_start(header: &str) -> Option<usize> {
    let plus = header.split('+').nth(1)?;
    let number: String = plus.chars().take_while(|c| c.is_ascii_digit()).collect();
    number.parse::<usize>().ok().map(|n| n.saturating_sub(1))
}

/// Replace credentials in text with a marker, keeping the shape of the line.
/// AH-045.
///
/// Applied before anything is persisted or rendered. The line stays legible --
/// which key was set, and where -- because a redaction that removes the whole
/// line loses the part that was worth keeping.
///
/// Line endings are kept exactly as they were -- `\r\n` stays `\r\n` and a
/// trailing newline stays -- so text holding no credential comes back
/// byte-for-byte unchanged. `str::lines` dropped both: a Windows tool's CRLF
/// output came back altered, and a batch whose last part was empty lost that
/// part, which the renderer reads as a failed check and withholds the whole
/// tool result (`git clone` output and a README printed back were withheld as
/// "could not be checked for credentials").
pub fn redact_secrets(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    // Lines of a private-key block seen so far; `None` outside one.
    let mut pem: Option<usize> = None;
    for piece in text.split_inclusive('\n') {
        let (line, ending) = if let Some(line) = piece.strip_suffix("\r\n") {
            (line, "\r\n")
        } else if let Some(line) = piece.strip_suffix('\n') {
            (line, "\n")
        } else {
            (piece, "")
        };
        let mut in_block = false;
        if let Some(n) = pem {
            in_block = true;
            pem = if is_pem_end(line.trim()) || n + 1 >= PEM_LINE_CAP {
                None
            } else {
                Some(n + 1)
            };
        } else {
            let body = line.strip_prefix(['+', '-']).unwrap_or(line);
            if is_pem_begin(body.trim()) {
                in_block = true;
                if !is_pem_end(body.trim()) {
                    pem = Some(1);
                }
            }
        }
        if in_block {
            out.push_str(REDACTED);
        } else {
            out.push_str(&redact_one_line(line));
        }
        out.push_str(ending);
    }
    out
}

/// A quoted key with a quoted value: `{"token":"abc"}` in a shell string or a
/// JSON record. An assignment whatever the value's length, so a short value is
/// still taken. Shared with the CLI log scrubber (`core::cli::secrets`), which
/// compiles this same pattern.
pub const QUOTED_KEY_VALUE_RE: &str = r#"(?i)((?:\\?["'])[A-Za-z0-9_\-]*(?:api[_-]?key|apikey|secret|token|password|passwd|pwd)(?:\\?["'])\s*:\s*\\?["'])[^"'\\<][^"'\\]*"#;

/// An upper-case variable named for a key: `STRIPE_KEY= value`, `KEY=value`,
/// `APIKEY=value`, but not a word that merely ends in KEY (`MONKEY=`).
/// Case-sensitive so prose ("the key = ...") is left. Shared with the CLI.
pub const ENV_KEY_ASSIGNMENT_RE: &str = r#"(\b(?:[A-Z0-9_]*(?:_|API))?KEY\s*=\s*)[^\s"'<;&|]{4,}"#;

/// An upper-case variable named for a password, secret or token, for
/// redaction only: its value is taken however short (`PASSWORD=ab`).
const ENV_SECRET_NAME_RE: &str = r#"(\b[A-Z0-9_]*(?:PASSWORD|PASSWD|SECRET|TOKEN)\s*=\s*)[^\s"'<;&|]+"#;

/// Names ending in KEY that hold no secret: a public key, a database key.
fn is_non_secret_key_name(label: &str) -> bool {
    let name = label.trim_end().trim_end_matches('=').trim_end();
    ["PUBLIC_KEY", "PUBKEY", "PRIMARY_KEY", "SORT_KEY", "PARTITION_KEY", "FOREIGN_KEY", "CACHE_KEY"]
        .iter()
        .any(|safe| name.ends_with(safe))
}

/// A value that is a file path, not key material: `SSH_KEY=~/.ssh/id_ed25519`.
fn is_path_value(value: &str) -> bool {
    let b = value.as_bytes();
    value.starts_with('/')
        || value.starts_with("./")
        || value.starts_with("../")
        || value.starts_with("~/")
        || (b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'\\' | b'/'))
}

/// Take the value of a quoted-key or env-key assignment, keeping the label.
/// `None` when nothing matched, so the caller keeps its original string.
fn redact_assignment_patterns(line: &str) -> Option<String> {
    use regex::{Captures, Regex};
    use std::sync::OnceLock;
    static RULES: OnceLock<[Regex; 3]> = OnceLock::new();
    let rules = RULES.get_or_init(|| {
        [
            Regex::new(QUOTED_KEY_VALUE_RE).expect("quoted key regex"),
            Regex::new(ENV_KEY_ASSIGNMENT_RE).expect("env key regex"),
            Regex::new(ENV_SECRET_NAME_RE).expect("env secret name regex"),
        ]
    });
    // Most lines match nothing: answer those without allocating.
    if !rules.iter().any(|re| re.is_match(line)) {
        return None;
    }
    let mut current = line.to_string();
    for (i, re) in rules.iter().enumerate() {
        let replaced = re.replace_all(&current, |caps: &Captures| {
            let whole = &caps[0];
            let label = caps.get(1).map_or("", |m| m.as_str());
            let value = &whole[label.len()..];
            // Already taken, or a reference to a value rather than the value.
            let env = i > 0;
            if value.starts_with(REDACTED)
                || is_variable_reference(value)
                || (env && is_path_value(value))
                || (i == 1 && is_non_secret_key_name(label))
            {
                whole.to_string()
            } else {
                format!("{label}{REDACTED}")
            }
        });
        if let std::borrow::Cow::Owned(replaced) = replaced {
            current = replaced;
        }
    }
    (current != line).then_some(current)
}

/// [`redact_secrets`] for a single line without its terminator.
fn redact_one_line(line: &str) -> String {
    // URL passwords first and on every line, so one sharing its line with
    // another secret is still taken (the core pass keeps only one finding).
    let pre = redact_url_passwords(line);
    let base = redact_one_line_core(pre.as_deref().unwrap_or(line));
    let base = redact_assignment_patterns(&base).unwrap_or(base);
    redact_authorization_header(&base).unwrap_or(base)
}

/// `Authorization: Bearer <value>` (also `Proxy-Authorization`): the value of
/// an authorization header is a credential whatever its length. The shape rules
/// above need 8 or 16 characters, which lets a short token through; the
/// renderer's `redactSecrets` redacts the header value at any length too.
fn redact_authorization_header(line: &str) -> Option<String> {
    const HEAD: &str = "authorization:";
    let lower = line.to_ascii_lowercase();
    let mut out = String::with_capacity(line.len());
    let mut copied = 0;
    let mut search = 0;
    let mut changed = false;
    while let Some(found) = lower[search..].find(HEAD) {
        let after = search + found + HEAD.len();
        search = after;
        let rest = &line[after..];
        let gap = rest.len() - rest.trim_start().len();
        let rest = &rest[gap..];
        let scheme_len = rest.find(char::is_whitespace).unwrap_or(rest.len());
        if !matches!(
            rest[..scheme_len].to_ascii_lowercase().as_str(),
            "bearer" | "basic" | "token"
        ) {
            continue;
        }
        let tail = &rest[scheme_len..];
        let spaces = tail.len() - tail.trim_start().len();
        if spaces == 0 {
            continue;
        }
        let start = after + gap + scheme_len + spaces;
        let value_rest = &line[start..];
        let value_len = value_rest
            .find(|c: char| c.is_whitespace() || c == '"' || c == '\'')
            .unwrap_or(value_rest.len());
        let value = &value_rest[..value_len];
        if value.is_empty() || value.contains(REDACTED) {
            continue;
        }
        out.push_str(&line[copied..start]);
        out.push_str(REDACTED);
        copied = start + value_len;
        search = copied;
        changed = true;
    }
    if !changed {
        return None;
    }
    out.push_str(&line[copied..]);
    Some(out)
}

fn redact_one_line_core(line: &str) -> String {
    std::iter::once(line)
        // The word-level pass first, wherever it can do the job: it replaces
        // the credential and leaves the rest of the line standing. Falling back
        // to the line-level pass matters for the shape configuration has, where
        // the value need not look like anything in particular -- `PASSWORD =
        // hunter2` is a secret that no shape rule can recognise, and there the
        // only safe move is to take the whole value.
        //
        // Ordering them the other way round is what made this wrong before:
        // `classify_line` recognises a credential in prose too, and answering
        // it with `redact_line` threw away the sentence that said where the
        // credential came from.
        .map(|line| match classify_line(line, false) {
            // A shaped token was replaced, but a named secret without a shape
            // can share its line (Jozkah/jan#277): take those values too.
            Some((_, _)) => match redact_tokens_in_line(line) {
                Some(rebuilt) => redact_named_values(&rebuilt).unwrap_or(rebuilt),
                // Take the named values themselves where there are any, so the
                // rest of the line stays readable; the whole value otherwise.
                None => redact_named_values(line).unwrap_or_else(|| redact_line(line)),
            },
            None => redact_tokens_in_line(line).unwrap_or_else(|| line.to_string()),
        })
        .next()
        .unwrap_or_default()
}

/// Replace credentials sitting in prose, leaving the rest of the line alone.
///
/// `None` when the line holds none, so the caller can keep the original string
/// rather than a rebuilt copy of it.
///
/// Every match keeps its prefix (`sk-live-[redacted]`), because which kind of
/// credential leaked is exactly what someone reading this later needs to know,
/// and the prefix alone identifies nobody.
fn redact_tokens_in_line(line: &str) -> Option<String> {
    let is_sep = |c: char| c.is_whitespace() || c == '"' || c == '\'' || c == ',';
    let mut out = String::with_capacity(line.len());
    let mut changed = false;
    // `Bearer <token>` and `Basic <token>` carry no variable name and no
    // recognisable prefix of their own: the scheme word in front is the only
    // thing that marks the next word as a credential.
    let mut after_scheme = false;
    let mut index = 0;

    while index < line.len() {
        let rest = &line[index..];
        let separators: usize = rest
            .chars()
            .take_while(|c| is_sep(*c))
            .map(char::len_utf8)
            .sum();
        if separators > 0 {
            out.push_str(&rest[..separators]);
            index += separators;
            continue;
        }
        let length: usize = rest
            .chars()
            .take_while(|c| !is_sep(*c))
            .map(char::len_utf8)
            .sum();
        let word = &rest[..length];

        match redacted_word(word, after_scheme) {
            Some(replacement) => {
                out.push_str(&replacement);
                changed = true;
            }
            None => out.push_str(word),
        }
        after_scheme = matches!(
            word.trim_end_matches(':').to_ascii_lowercase().as_str(),
            "bearer" | "basic"
        );
        index += length;
    }

    changed.then_some(out)
}

/// One word, replaced when it is a credential by its own shape.
///
/// Sentence punctuation after the value is kept, so a redacted line still reads
/// as a line; the value itself never survives.
fn redacted_word(word: &str, after_scheme: bool) -> Option<String> {
    let body = word.trim_start_matches(LEAD_PUNCT);
    let head = &word[..word.len() - body.len()];
    let trimmed = body.trim_end_matches(TRAIL_PUNCT);
    let tail = &word[head.len() + trimmed.len()..];
    // After `Bearer` / `Basic` the scheme word is the evidence, so a shorter
    // word counts when it is shaped like a credential: 8 or more characters
    // with a digit or a token separator in them. A plain word ("setup",
    // "authentication") is prose. The renderer's `schemeCredential` agrees.
    if after_scheme
        && (trimmed.len() >= 16
            || (trimmed.len() >= 8
                && trimmed
                    .chars()
                    .any(|c| c.is_ascii_digit() || "-._~+/=".contains(c))))
    {
        return Some(format!("{head}{REDACTED}{tail}"));
    }
    // Sixteen characters is the shortest of the issued formats below. Shorter
    // than that and a match would be a coincidence, not a credential.
    if trimmed.len() < 16 {
        return None;
    }
    // A JWT: three base64url segments, and the header always starts `eyJ`.
    if trimmed.starts_with("eyJ") && trimmed.matches('.').count() == 2 {
        return Some(format!("{head}{REDACTED}{tail}"));
    }
    for (prefix, min_len, _) in ISSUED_PREFIXES {
        if trimmed.len() >= *min_len && trimmed.starts_with(prefix) {
            return Some(format!("{head}{prefix}{REDACTED}{tail}"));
        }
    }
    None
}

fn redact_line(line: &str) -> String {
    // Only a diff marker and indentation count as leading here: a PEM header
    // is all dashes, and treating those as a prefix would leave the header in
    // place and redact nothing.
    let marker = if line.starts_with('+') || line.starts_with('-') {
        // A PEM header starts with five dashes; a diff marker is one.
        if line.starts_with("--") {
            ""
        } else {
            &line[..1]
        }
    } else {
        ""
    };
    let rest = &line[marker.len()..];
    let indent: String = rest.chars().take_while(|c| c.is_whitespace()).collect();
    let leading = format!("{marker}{indent}");
    let body = &line[leading.len()..];
    match split_assignment(body) {
        Some((name, _)) => format!("{leading}{name}={REDACTED}"),
        None => format!("{leading}{REDACTED}"),
    }
}

#[cfg(test)]
mod code_reading_a_secret_tests {
    use super::{redact_secrets, scan_text, REDACTED};

    /// A Go file that reads its secret from the environment and builds the
    /// header from it was refused as "API key" and "token" (session 8411d403).
    #[test]
    fn code_that_reads_a_secret_is_not_one() {
        let go = "\t\tcfg.InternalSecret = os.Getenv(\"INGEST_SECRET_X\")\n\
\treq.Header.Set(\"Authorization\", \"Bearer \"+cfg.InternalSecret)\n\
\ttoken := loadToken(ctx)\n";
        assert!(scan_text(go).is_empty(), "{:?}", scan_text(go));
    }

    /// `passkeep/cli.py` was refused for its line 66, twice, and never written.
    #[test]
    fn a_place_that_code_fills_in_is_not_a_credential() {
        for line in [
            "    print(f\"Password: {entry.password}\")",
            "    print(f\"Password: {account_password}\")",
            "puts \"Password: #{user.password}\"",
            "log(f\"token={session.token!r}\")",
            "connect(password=\"{db_password}\")",
            "<Login password={entry.password} />",
            "password-manager = \"password_manager.cli:main\"",
            "const allowedPasswordCharacters = /^[A-Z!@#$%^&*()_+={}:;\"'<>?,./]+$/;",
        ] {
            assert!(scan_text(line).is_empty(), "flagged {line}: {:?}", scan_text(line));
        }
        // Braces, a colon and a slash alone make no code of a credential.
        for line in [
            "password: {hunter2hunter2}",
            "DB_PASSWORD={correcthorsebattery",
            "password = \"{a}k3Yv9QzT\"",
            "password = \"admin:hunter2hunter2\"",
            "secret_key = /Zk3Yv9QzT81",
            "SERVICE_AUTH=octocat:ghp_Zk3Yv9QzT81aBcDeFgHiJkLmNoPqRsTuVw",
            "git_token: \"octocat:gh_Zk3Yv9QzT81aBcDeFgHiJkLmNoPq\"",
            "SERVICE_TOKEN=svc:Zk3_Yv9QzT81aBcDeFgHiJkLmNoPqRs",
            "SERVICE_TOKEN=admin:correcthorsebattery",
            "auth_token: \"deploy:S3cret_Pass_2024\"",
            "SERVICE_TOKEN=svc:main",
            "password = \"/^k3Yv9QzT81aa\"",
            "password = \"/[k3Yv9QzT81aa\"",
            "Password={S3cret_Pw_2024};",
            "Password={CorrectHorseBattery}",
            "password: \"{Tr0:ub4d:or_3}\"",
            // The value of a map, or what is used when there is none.
            "auth: {password: Zk3Yv9QzT81aBcD}",
            "basic_auth: {password: Zk3Yv9QzT81aBcD, username: ci}",
            "const auth = {password: \"Zk3Yv9QzT81aBcD\"};",
            "const secrets = {apiKey: \"Zk3Yv9QzT81aBcD\"};",
            "secrets: {database_password: Zk3Yv9QzT81aBcD}",
            "<Login password={password || \"Zk3Yv9QzT81aBcD\"} />",
            "<Api accessToken={accessToken ?? \"Zk3Yv9QzT81aBcD\"} />",
            "print(f\"Password: {password or 'Zk3Yv9QzT81aBcD'}\")",
            "password: {password}Zk3Yv9QzT81aBcD",
        ] {
            assert!(!scan_text(line).is_empty(), "missed {line}");
        }
    }

    #[test]
    fn property_read_is_not_a_literal_credential() {
        assert!(scan_text("sessionTokens: spend.spent\n").is_empty());
        assert!(super::scan_diff("+++ b/coworkRunner.ts\n@@ -1,0 +1,1 @@\n+          sessionTokens: spend.spent,\n").is_empty());
        assert!(!scan_text("sessionTokens: \"abcdefghijklmnop\"\n").is_empty());
    }

    /// An example configuration, the sample users of a test and a page of documentation
    /// could not be written. The refusal itself asks for a placeholder.
    #[test]
    fn what_stands_in_for_a_credential_is_none() {
        for line in [
            r#"{"password":"CHANGE_ME","session_secret":"CHANGE_ME"}"#,
            "password: change-me-please",
            "DB_PASSWORD=change_me",
            r#"c.post("/login", json={"name": "ada", "password": "a-long-password-2"})"#,
            r#"<span>AUTHORIZATION</span><code>Bearer sk-your-key</code></div>"#,
            r#"{ name: "studio-main", secret: "sk-gl-8f2a…9c1d", status: "active" },"#,
            "keys.push({ name, secret: `sk-gl-${suffix}…${String(keys.length + 7).padStart(4, \"0\")}` });",
        ] {
            assert!(scan_text(line).is_empty(), "flagged {line}: {:?}", scan_text(line));
        }
        for line in [
            "\"password\": \"hunter-password2024\"",
            "\"password\": \"a-long-password-20241\"",
            "\"password\": \"correct-horse-battery-2\"",
            "DB_PASSWORD=prod_password_42",
            "JWT_SECRET=\"my-super-secret-token-1\"",
            "- the staging password: staging-password-7",
            "password: change_me_Xk29fQ7zLm4V",
            "postgres://admin:change_me_9fX2kQ@db.internal/app",
            "<code>sk-proj-Zk3Yv9QzT81aBcDeFg</code>",
            r#"secret: "sk-proj-Zk3Yv9QzT81aBcDeFg…""#,
            r#"secret: "Zk3Yv9QzT81aBcDeFg…9c1d""#,
            "const key = `sk-proj-Zk3Yv9QzT81aBcDeFg${suffix}`;",
            "password: `db-${stage}-Zk3Yv9QzT81aBcDeFg`,",
            "secret: `v1.${region}.Zk3Yv9QzT81aBcDeFgHiJkLmNoPqRs`,",
            "POSTGRES_PASSWORD: pg-${ENV}-Zk3Yv9QzT81aBcDeFg",
            r#"password: "Summer2024!${region}""#,
            r#"mysql -u root --password="Summer2024!${N}" app"#,
            "Password: Hunter2024!…",
            r#"password: "aB3${kJ9qLmN2vX8pRt5wYz""#,
            r#"api_key: "prod-${API_KEY:-Zk3Yv9QzT81aBcDeFg}…""#,
            r#"secret: "Zk3Yv9QzT81a${A}BcDeFgHiJkLm${B}NoPqRsTuVwXy…""#,
            "DB_PASSWORD=hunter2x${SUFFIX}",
            "<b>key</b> ghp_Zk3Yv9QzT81aBcDeFgHiJkLmNoPqRsTuVw&nbsp;",
            "Authorization: Bearer Zk3Yv9QzT81aBcDeFg",
        ] {
            assert!(!scan_text(line).is_empty(), "missed {line}");
        }
        // Hidden in a log is what was hidden before, and the line around it stays.
        for line in ["password = a-long-password-2", "https://x.test/cb?token=sk-abc123def456ghij&user=ada"] {
            assert!(redact_secrets(line).contains(REDACTED), "{line}");
        }
        let page = "<h1>Docs for id: 7</h1><code>AKIAIOSFODNN7EXAMPLE</code><p>More text.</p>";
        assert!(redact_secrets(page).contains("More text."));
    }

    /// The notes on a model server could not be written: `tokens=` was in them.
    #[test]
    fn a_count_of_tokens_is_not_a_credential() {
        for line in [
            "tokens=16384/32768",
            "- throughput at tokens=128k-in+8k-out: 41 tok/s",
            "max_tokens: 4096*0.8+256",
            "\"prompt_tokens\": \"1024-131072\"",
            "MAX_NEW_TOKENS=512:1024:2048",
            "completion_tokens: unlimited-by-default",
            "| tokens=prompt+completion | 12.5 |",
        ] {
            assert!(scan_text(line).is_empty(), "flagged {line}: {:?}", scan_text(line));
        }
        for line in [
            "tokens=abc123def456ghi789",
            "access_tokens: \"Zk3Yv9QzT81aBcD\"",
            "REFRESH_TOKENS=svc:Zk3Yv9QzT81a",
            "tokens: \"abcdefghijklmnop\"",
            "tokens=ghp_Zk3Yv9QzT81aBcDeFgHiJkLmNoPqRsTuVw",
            // One token is no count, and a login has tokens of its own.
            "token=16384/32768",
            "recovery_tokens: \"4821-9930-1175-6620\"",
            "access_tokens: \"correct-horse-battery-staple\"",
            "APP_TOKENS=abcd-efgh-ijkl-mnop",
            "tokens: 48219930117566201234",
        ] {
            assert!(!scan_text(line).is_empty(), "missed {line}");
        }
        // Hidden in a log is what was hidden before, a count too.
        for line in ["RECOVERY_TOKENS=4821-9930-1175-6620", "tokens=16384/32768"] {
            assert!(redact_secrets(line).contains(REDACTED), "{line}");
        }
    }

    #[test]
    fn dotted_credentials_are_not_mistaken_for_property_reads() {
        for line in [
            "API_TOKEN=eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij",
            "DB_PASSWORD=correct.horse.battery",
            "secret: abc123.def456",
            "SECRET=abcd1234.efgh5678",
            "password: hunter2.hunter2x",
        ] {
            assert!(!scan_text(line).is_empty(), "missed {line}");
            let out = redact_secrets(line);
            assert!(out.contains(REDACTED), "not redacted: {out}");
        }
        assert!(scan_text("token = process.env.API_TOKEN\n").is_empty());
        assert!(scan_text("sessionTokens: spend.spent\n").is_empty());
    }

    #[test]
    fn literal_secrets_are_still_caught() {
        assert!(!scan_text("secret = abcd1234efgh5678").is_empty());
        assert!(!scan_text("api_key = \"f(abcd1234efgh5678)\"").is_empty());
        assert!(!scan_text("Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345").is_empty());
    }
}

#[cfg(test)]
mod tests {
    /// Ordinary `git clone` output and a README printed back carry no
    /// credential, so they come back byte-for-byte -- CRLF, trailing newlines
    /// and empty parts of a batch included -- and the renderer's batch of
    /// parts splits back into as many parts as went in.
    #[test]
    fn plain_git_output_passes_unchanged() {
        let clone = "Cloning into 'Hello-World'...\r\nremote: Enumerating objects: 13, done.\r\n\
remote: Total 13 (delta 0), reused 0 (delta 0), pack-reused 13 (from 1)\r\n\
Receiving objects: 100% (13/13), done.\r\n";
        assert_eq!(redact_secrets(clone), clone);
        let readme = "Hello World!\n";
        assert_eq!(redact_secrets(readme), readme);
        let url = "git clone https://github.com/octocat/Hello-World\n";
        assert_eq!(redact_secrets(url), url);
        assert_eq!(redact_secrets(""), "");

        // The renderer joins a tool result's strings with this separator and
        // splits them apart again; an empty last part must survive.
        let separator = "\n\u{0}\u{0}\n";
        let parts = [readme, clone, ""];
        let joined = parts.join(separator);
        let back = redact_secrets(&joined);
        assert_eq!(back, joined);
        assert_eq!(back.split(separator).count(), parts.len());
    }

    /// Keeping line endings does not weaken the redaction.
    #[test]
    fn secrets_are_still_redacted_with_line_endings_kept() {
        let text = "ok\r\nAuthorization: Bearer abcdefghijklmnopqrstuvwxyz012345\r\n\
key sk-live-abcdefghijklmnopqrstuvwxyz012345\n\
git clone https://user:hunter2hunter2@github.com/octocat/Hello-World\n";
        let out = redact_secrets(text);
        assert!(!out.contains("abcdefghijklmnopqrstuvwxyz012345"), "{out}");
        assert!(!out.contains("hunter2hunter2"), "{out}");
        assert!(out.starts_with("ok\r\n"), "{out}");
        assert!(out.ends_with('\n'), "{out}");
        assert_eq!(out.matches("\r\n").count(), 2, "{out}");
    }

    use super::*;

    /// Jozkah/jan#277: a shaped token on a line must not stop the assignment
    /// secret next to it from being redacted.
    #[test]
    fn an_assignment_secret_next_to_a_token_is_still_redacted() {
        for line in [
            r#"{"api_key":"sk-live-abcdefghijklmnopqrstuv","db_password":"hunter2seventeen"}"#,
            "token: ghp_9d7f6a5b4c3e2d1f0a9b8c7d password: hunter2seventeen",
            "Authorization: Bearer abcdefghijklmnopqrstuvwxyz0123 DB_PASSWORD=hunter2seventeen",
        ] {
            let out = redact_secrets(line);
            assert!(!out.contains("hunter2seventeen"), "{out}");
            assert!(!out.contains("abcdefghijklmnopqrstuv"), "{out}");
            assert!(!out.contains("9d7f6a5b4c3e2d1f0a9b8c7d"), "{out}");
        }
    }

    /// Jozkah/jan#275: base64 padding is not a separator, and a secret that
    /// is not the first key on its line is still a secret.
    #[test]
    fn a_secret_is_found_wherever_it_sits_on_the_line() {
        for (line, secret) in [
            ("db_password: c2VjcmV0cGFzc3dvcmQ=", "c2VjcmV0cGFzc3dvcmQ"),
            ("  password: cGFzc3dvcmQxMjM=", "cGFzc3dvcmQxMjM"),
            (r#""client_secret": "c2VjcmV0cGFzc3dvcmQ=""#, "c2VjcmV0cGFzc3dvcmQ"),
            (r#"{"id":1,"client_secret":"s3cr3tvalue123"}"#, "s3cr3tvalue123"),
            ("export FOO=bar PASSWORD=hunter2seventeen", "hunter2seventeen"),
        ] {
            assert!(!scan_text(line).is_empty(), "missed: {line}");
            let out = redact_secrets(line);
            assert!(!out.contains(secret), "{line} -> {out}");
        }
        assert!(!scan_diff("+  db_password: c2VjcmV0cGFzc3dvcmQ=\n").is_empty());
        // Jozkah/jan#276: the same, escaped inside a JSON string.
        let record = r#"{"role":"user","content":"cfg {\"id\":1,\"db_password\": \"hunter2seventeen\"}"}"#;
        assert!(!scan_text(record).is_empty(), "missed escaped: {record}");
        let out = redact_secrets(record);
        assert!(!out.contains("hunter2seventeen"), "{out}");
        assert!(out.contains(r#"\"[redacted]\""#), "the escape must survive: {out}");
        // Still not secrets.
        assert!(scan_text("url = https://example.com/a=b").is_empty());
        assert!(scan_text("password: changeme-example").is_empty());
    }

    #[test]
    fn finds_the_shapes_a_credential_actually_takes() {
        let findings = scan_text(
            "API_KEY = \"sk-live-2f8a91bd77\"\n\
             db_password: hunter2seventeen\n\
             AUTH_TOKEN=ghp_9d7f6a5b4c3e2d1f0a9b\n\
             -----BEGIN RSA PRIVATE KEY-----\n\
             DATABASE_URL=postgres://admin:s3cr3tvalue@db.internal/app\n",
        );
        let kinds: Vec<_> = findings.iter().map(|f| f.kind).collect();
        assert!(kinds.contains(&SecretKind::ApiKey));
        assert!(kinds.contains(&SecretKind::Password));
        assert!(kinds.contains(&SecretKind::Token));
        assert!(kinds.contains(&SecretKind::PrivateKey));
        assert!(kinds.contains(&SecretKind::ConnectionString));
    }

    /// A credential in a sentence, which is what memory content looks like.
    /// Everything else in this scanner needs an assignment, a URL or a PEM
    /// header; prose has none of those, so these went straight through and
    /// were stored.
    #[test]
    fn finds_an_issued_credential_written_into_prose() {
        for line in [
            "The API key is sk-live-abcdefghijklmnopqrstuvwxyz012345.",
            "use ghp_9d7f6a5b4c3e2d1f0a9b8c7d6e5f4a3b2c1d0e when pushing",
            "token: xoxb-123456789012-abcdefghijklmnopqrst",
            "the id is AKIAIOSFODNN7EXAMPLE",
            "Authorization: Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcdefghij",
            "anthropic key sk-ant-api03-aaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        ] {
            assert!(
                !scan_text(line).is_empty(),
                "missed a credential in: {line}"
            );
        }
    }

    #[test]
    fn a_prose_finding_does_not_repeat_the_credential() {
        let findings = scan_text("The API key is sk-live-abcdefghijklmnopqrstuvwxyz012345.");
        assert_eq!(findings.len(), 1);
        assert!(!findings[0].hint.contains("abcdefghijklmnopqrstuvwxyz"));
        assert!(findings[0].hint.contains(REDACTED));
    }

    /// The other half: refusing to remember something harmless is a real cost,
    /// so ordinary sentences that merely mention keys stay quiet.
    #[test]
    fn ordinary_prose_about_keys_is_not_a_credential() {
        for line in [
            "The user prefers tabs over spaces.",
            "Ask for the API key before deploying.",
            "sk- is the prefix OpenAI uses",
            "the bearer of this note may enter",
            "Set AWS_PROFILE to the one named production.",
            "documentation lives at https://example.com/api-keys",
        ] {
            assert!(scan_text(line).is_empty(), "cried wolf over: {line}");
        }
    }

    #[test]
    fn a_finding_never_carries_the_secret_it_found() {
        let findings = scan_text("API_KEY = \"sk-live-2f8a91bd77\"");
        assert_eq!(findings.len(), 1);
        assert!(!findings[0].hint.contains("sk-live-2f8a91bd77"));
        assert!(findings[0].hint.contains("[redacted]"));
    }

    #[test]
    fn does_not_cry_wolf_over_a_placeholder() {
        let quiet = scan_text(
            "API_KEY=your-key-here\n\
             PASSWORD=changeme\n\
             TOKEN=${VAULT_TOKEN}\n\
             SECRET=<fill this in>\n\
             api_key=xxxxxxxxxx\n\
             timeout = 30\n\
             name = \"a-real-project-name\"\n",
        );
        assert_eq!(quiet, Vec::new(), "{quiet:?}");
    }

    #[test]
    fn reports_what_a_diff_adds_and_not_what_it_removes() {
        let diff = "\
--- a/.env
+++ b/.env
@@ -1,2 +1,2 @@
-API_KEY=sk-old-8a7b6c5d4e
+API_KEY=sk-new-1f2e3d4c5b
";
        let findings = scan_diff(diff);
        // The removal is someone taking a key out. Flagging it would fire the
        // warning on the fix.
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].file, ".env");
        assert!(!findings[0].hint.contains("sk-new"));
    }

    #[test]
    fn names_the_file_a_finding_is_in() {
        let diff = "\
--- a/src/config.ts
+++ b/src/config.ts
@@ -10,0 +11,1 @@
+const STRIPE_SECRET = 'sk_live_51H8xQ2eZvKYlo2C'
";
        let findings = scan_diff(diff);
        assert_eq!(findings.len(), 1);
        assert_eq!(findings[0].file, "src/config.ts");
        assert_eq!(findings[0].line, 11);
    }

    /// The case tool output actually produces. A credential in a sentence is
    /// not an assignment, so the line-level pass declines it -- and before the
    /// word-level pass existed, that meant it went into the transcript intact.
    #[test]
    fn a_credential_in_prose_is_redacted() {
        let out = redact_secrets(
            "Authenticated with sk-live-abcdefghijklmnopqrstuvwxyz012345 successfully.",
        );
        assert!(!out.contains("abcdefghijklmnopqrstuvwxyz"), "{out}");
        assert!(out.contains("[redacted]"), "{out}");
        // The sentence survives: which kind of credential leaked, and where, is
        // the part worth keeping.
        assert!(out.starts_with("Authenticated with sk-"), "{out}");
        assert!(out.ends_with("successfully."), "{out}");
    }

    #[test]
    fn an_authorization_header_in_output_is_redacted() {
        let out = redact_secrets("< Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345");
        assert!(!out.contains("abcdefghijklmnopqrstuvwxyz"), "{out}");
        assert!(out.contains("[redacted]"), "{out}");
    }

    #[test]
    fn a_short_authorization_header_value_is_redacted() {
        for (text, secret) in [
            ("Authorization: Bearer abc123def456", "abc123def456"),
            ("Proxy-Authorization: Basic dXNlcjpwYXNz", "dXNlcjpwYXNz"),
            ("curl -H \"Authorization: Bearer abc.def.ghi\" x", "abc.def.ghi"),
        ] {
            let out = redact_secrets(text);
            assert!(!out.contains(secret), "{out}");
            assert!(out.contains("[redacted]"), "{out}");
            // A second pass changes nothing.
            assert_eq!(redact_secrets(&out), out);
        }
        // Prose that merely contains the words is left alone.
        assert_eq!(redact_secrets("Basic setup is done"), "Basic setup is done");
    }

    #[test]
    fn a_jwt_in_output_is_redacted() {
        let jwt = "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.dBjftJeZ4CVPmB92K27uhbUJU1p1rXwW1gFWFOEjXk";
        let out = redact_secrets(&format!("the response carried {jwt} in the body"));
        assert!(!out.contains("dBjftJeZ4CVPmB92K27uhbUJU1p1r"), "{out}");
        assert!(out.contains("[redacted]"), "{out}");
    }

    /// The other half, and the one that decides whether anybody leaves this
    /// turned on. A redactor that eats ordinary output protects nothing,
    /// because it gets switched off.
    #[test]
    fn ordinary_output_is_left_exactly_as_it_was() {
        let text = concat!(
            "Compiling jan v0.1.0\n",
            "  Finished in 12.34s\n",
            "file: src/main.rs:42:8\n",
            "https://example.com/a/very/long/path/that/is/not/a/credential\n",
            "hash 9f8e7d6c5b4a39281706f5e4d3c2b1a0"
        );
        assert_eq!(redact_secrets(text), text);
    }

    /// Several on one line, and the line still reads.
    #[test]
    fn every_credential_on_a_line_is_replaced_not_just_the_first() {
        let out = redact_secrets(
            "keys: ghp_abcdefghijklmnopqrstuvwxyz0123 and AKIAIOSFODNN7EXAMPLE done",
        );
        assert!(!out.contains("abcdefghijklmnopqrstuvwxyz"), "{out}");
        assert!(!out.contains("IOSFODNN7EXAMPLE"), "{out}");
        assert!(out.ends_with(" done"), "{out}");
    }

    #[test]
    fn redaction_keeps_the_line_legible_and_loses_the_value() {
        let redacted = redact_secrets("API_KEY = \"sk-live-2f8a91bd77\"\nport = 8080\n");
        // The name stays, the value goes; the line keeps its own layout.
        assert!(redacted.contains("API_KEY") && redacted.contains(REDACTED), "{redacted}");
        assert!(!redacted.contains("sk-live-2f8a91bd77"));
        // Everything else is left exactly as it was.
        assert!(redacted.contains("port = 8080"));
    }

    #[test]
    fn redacts_a_private_key_header_line() {
        let redacted = redact_secrets("-----BEGIN OPENSSH PRIVATE KEY-----");
        assert!(!redacted.contains("BEGIN"));
    }

    /// Parity with the CLI scrubber: a short value under a quoted key, and an
    /// upper-case `...KEY=` assignment with a space after the `=`.
    #[test]
    fn redacts_quoted_key_and_env_key_assignments_like_the_cli() {
        for (line, secret) in [
            ("API_KEY= abcdefghijklmnop1234", "abcdefghijklmnop1234"),
            ("export STRIPE_KEY= hunter2x", "hunter2x"),
            ("KEY= s3cr3tvalue", "s3cr3tvalue"),
            ("curl -d '{\"token\":\"abc\"}' https://x.test", "abc"),
            ("curl -d '{\"password\": \"pw\"}' https://x.test", "pw"),
            ("SECRET_KEY=hunter2hunter2", "hunter2hunter2"),
            ("PASSWORD=ab", "=ab"),
            ("export GITHUB_TOKEN=xyz", "xyz"),
        ] {
            let out = redact_secrets(line);
            assert!(!out.contains(secret), "{secret} survived: {out}");
            assert!(out.contains(REDACTED), "{out}");
        }
        let record = serde_json::json!({"cmd": "curl -d '{\"token\":\"abc\"}'"}).to_string();
        let out = redact_secrets(&record);
        assert!(!out.contains("abc"), "{out}");
        serde_json::from_str::<serde_json::Value>(&out).expect("still valid JSON");
        // Idempotent, and prose / counts / short unquoted values stay.
        assert_eq!(redact_secrets(&out), out);
        for clean in [
            "the key = value pair is stored in a map",
            r#"{"max_tokens": 4096}"#,
            r#"{"max_tokens": "10"}"#,
            "tokens: 5",
            "MONKEY=ab",
            "PUBLIC_KEY=abcdef123456",
            "SSH_KEY=~/.ssh/id_ed25519",
            "MAX_TOKENS=4096",
            "PATH=/usr/bin",
            "HOME=/home/user",
        ] {
            assert_eq!(redact_secrets(clean), clean);
        }
    }

    #[test]
    fn pem_multiline_body_redacted() {
        let text = "before\n-----BEGIN OPENSSH PRIVATE KEY-----\nb3BlbnNzaC1rZXktdjEAAAAA\nQyNTUxOQAAACD=\n-----END OPENSSH PRIVATE KEY-----\nafter\n";
        let out = redact_secrets(text);
        assert!(!out.contains("b3BlbnNz") && !out.contains("QyNTUx") && !out.contains("BEGIN"), "{out}");
        assert!(out.starts_with("before\n") && out.ends_with("\nafter\n"), "{out}");
        for kind in ["RSA ", "ENCRYPTED ", "EC ", ""] {
            let t = format!("-----BEGIN {kind}PRIVATE KEY-----\nAAAABBBB\n-----END {kind}PRIVATE KEY-----");
            assert!(!redact_secrets(&t).contains("AAAABBBB"));
        }
        let pgp = "-----BEGIN PGP PRIVATE KEY BLOCK-----\nxjMEAAAA\n-----END PGP PRIVATE KEY BLOCK-----";
        assert!(!redact_secrets(pgp).contains("xjMEAAAA"));
    }

    #[test]
    fn pem_unterminated_capped() {
        let mut text = String::from("-----BEGIN RSA PRIVATE KEY-----\n");
        for i in 0..300 {
            text.push_str(&format!("bodyline{i:04}\n"));
        }
        let out = redact_secrets(&text);
        assert!(!out.contains("bodyline0000") && !out.contains("bodyline0197"), "{out}");
        assert!(out.contains("bodyline0299"), "cap must end the block");
        assert_eq!(out.lines().filter(|l| *l == REDACTED).count(), PEM_LINE_CAP);
        // A sentence is not a header.
        let prose = "begin by rotating the private key weekly";
        assert!(scan_text(prose).is_empty());
        assert_eq!(redact_secrets(prose), prose);
    }

    #[test]
    fn assignment_dollar_secret_redacted() {
        let out = redact_secrets("API_KEY=$up3r$ecret!value");
        assert!(!out.contains("up3r"), "{out}");
        let out = redact_secrets("API_KEY=[abcdefgh1234]");
        assert!(!out.contains("abcdefgh1234"), "{out}");
    }

    #[test]
    fn assignment_reference_kept() {
        for l in ["PROD_KEY=$VAULT_KEY", "PROD_KEY=${VAULT_KEY}", "PROD_KEY=$(vault_read)", "API_KEY=[redacted]"] {
            assert_eq!(redact_secrets(l), l);
        }
    }

    #[test]
    fn url_port_plus_email_unchanged() {
        let t = "see http://localhost:8080/ and mail bob@example.com\n";
        assert!(scan_text(t).is_empty());
        assert_eq!(redact_secrets(t), t);
        let t = "ssh://host:22 user@example.com";
        assert_eq!(redact_secrets(t), t);
    }

    #[test]
    fn url_password_redacted_with_other_secret_on_line() {
        let line = "clone https://bob:hunter2hunter2@git.example.org/r.git token ghp_abcdefghijklmnopqrstuvwxyz0123";
        let out = redact_secrets(line);
        assert!(!out.contains("hunter2hunter2") && !out.contains("abcdefghijklmnopqrstuvwxyz"), "{out}");
        assert!(out.contains("https://bob:[redacted]@git.example.org"), "{out}");
    }

    #[test]
    fn bracketed_token_redacted() {
        let out = redact_secrets("key [ghp_abcdefghijklmnopqrstuvwxyz0123] and (AKIAIOSFODNN7EXAMPLE)");
        assert!(!out.contains("abcdefghijklmnopqrstuvwxyz") && !out.contains("IOSFODNN7"), "{out}");
        assert!(out.contains("[ghp_") && out.contains("(AKIA"), "{out}");
        assert!(!scan_text("[ghp_abcdefghijklmnopqrstuvwxyz0123]").is_empty());
    }

    #[test]
    fn backticked_token_redacted() {
        let out = redact_secrets("use `ghp_abcdefghijklmnopqrstuvwxyz0123` or **sk-live-abcdefghijklmnopqrstuvwxyz**");
        assert!(!out.contains("abcdefghijklmnopqrstuvwxyz"), "{out}");
        assert!(out.contains('`') && out.contains("**"), "{out}");
    }

    #[test]
    fn an_empty_scan_is_empty_rather_than_an_error() {
        assert!(scan_text("").is_empty());
        assert!(scan_diff("").is_empty());
    }
}

/// Regression corpus: ordinary authentication and crypto code must never be
/// refused as "a credential being written", and the shapes real secrets take
/// must still be. Every secret below is synthetic: it has the structure of the
/// real thing and is worth nothing.
#[cfg(test)]
mod credential_guard_corpus {
    use super::{scan_diff, scan_text};

    const ORDINARY: &[&str] = &[
        "import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto'",
        "const hash = scryptSync(password, salt, 64).toString('hex')",
        "const salt = randomBytes(16).toString('hex')",
        "const derived = scryptSync(password, Buffer.from(saltHex, 'hex'), 64)",
        "if (!timingSafeEqual(Buffer.from(hash, 'hex'), derived)) return false",
        "const [saltHex, hash] = stored.split(':')",
        "const passwordHash = await bcrypt.hash(password, 12)",
        "const ok = await bcrypt.compare(password, user.passwordHash)",
        "const valid = await argon2.verify(user.password_hash, password)",
        "export async function verifyPassword(password: string, stored: string) {",
        "password: string",
        "password: string;",
        "password_hash: hashedPassword,",
        "password: hashedPassword,",
        "passwordHash: user.passwordHash,",
        "passwordHash: await hashPassword(password),",
        "const password = String(formData.get('password'))",
        "password: formData.get('password') as string,",
        "password: z.string().min(8, 'Password must be at least 8 characters'),",
        "passwordError: 'Invalid password',",
        "passwordLabel: 'Password',",
        "label: 'Confirm password'",
        "<input type=\"password\" name=\"password\" autoComplete=\"current-password\" />",
        "const { password, ...rest } = user",
        "const secret = new TextEncoder().encode(process.env.SESSION_SECRET)",
        "secret: process.env.SESSION_SECRET!,",
        "const SESSION_SECRET = process.env.SESSION_SECRET ?? ''",
        "jwt.sign(payload, process.env.JWT_SECRET!, { expiresIn: '7d' })",
        "const token = await new SignJWT({ sub: id }).setProtectedHeader({ alg: 'HS256' }).sign(secret)",
        "headers: { Authorization: `Bearer ${accessToken}` },",
        "Authorization: `Bearer ${token}`",
        "const authToken = req.headers.get('authorization')",
        "resetToken: crypto.randomUUID(),",
        "access_token: tokens.accessToken,",
        "refresh_token = response.refreshToken",
        "const tokenHash = createHash('sha256').update(token).digest('hex')",
        "type Session = { userId: string; token: string }",
        "// never store the password in plain text; hash it with scrypt",
        "if (!process.env.SESSION_SECRET) throw new Error('SESSION_SECRET is not set')",
        "password_hash = bcrypt.hashpw(password.encode(), bcrypt.gensalt())",
        "secret_key = os.environ[\"SECRET_KEY\"]",
        "SECRET_KEY = os.environ.get('SECRET_KEY')",
        "let password_hash = argon2.hash_password(password.as_bytes(), &salt)?.to_string();",
        "let secret = std::env::var(\"SESSION_SECRET\")?;",
        "password: Option<String>,",
        "pub token: Option<String>,",
        "password: !Ref DbPassword",
        "password: ${{ secrets.DB_PASSWORD }}",
        "password: {{ .Values.db.password }}",
        "SESSION_SECRET=your-secret-here",
        "SESSION_SECRET=changeme",
        "STRIPE_SECRET_KEY=sk-xxxxxxxxxxxxxxxxxxxxxxxx",
        "DATABASE_URL=postgres://user:password@localhost:5432/app",
        "DATABASE_URL=postgres://postgres:postgres@localhost:5432/app",
        "DATABASE_URL=\"postgresql://user:pass@db:5432/app\"",
        "API_KEY=<your api key>",
        "const password = 'test-password-123'",
        "const apiKey = 'fake-api-key-for-tests'",
        "const token = 'dummy-token-value'",
        "\"integrity\": \"sha512-Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmF6cXV4Zm9vYmFyYmFyYmF6cQ==\",",
        "\"resolved\": \"https://registry.npmjs.org/jose/-/jose-5.2.0.tgz\",",
        "const SESSION_COOKIE = 'session'",
        "cookies().set('session_token', token, { httpOnly: true })",
    ];

    // Built by concatenation so no real-looking literal sits in the source.
    fn secrets() -> Vec<(&'static str, String)> {
        let alnum36 = "aB3dE5gH7jK9mN1pQ3sT5vW7yZ9bC2dE4fG6";
        vec![
            ("aws key id", format!("const id = \"{}{}\"", "AKIA", "Z7QX2M4N6P8R0T3V")),
            ("github pat", format!("GH_TOKEN={}{}", "ghp_", alnum36)),
            ("github oauth", format!("const t = '{}{}'", "gho_", alnum36)),
            ("anthropic", format!("key: {}{}", "sk-ant-", "api03-Zq8Lm2Xv5Rt7Yp9Ws3Kd6Hf1Jg4Nb0C")),
            ("openai", format!("const k = \"{}{}\"", "sk-", "proj-Qw3Er5Ty7Ui9Op1As3Df5Gh7Jk9")),
            ("slack bot", format!("SLACK={}{}", "xoxb-", "123456789012-abcdefghijklmnopqrstuvwx")),
            ("google key", format!("key = \"{}{}\"", "AIza", "SyD3fG5hJ7kL9mN1pQ3rS5tU7vW9xY1zA3b")),
            ("stripe live", format!("const stripe = '{}{}'", "sk_live_", "4eC39HqLyjWDarjtT1zdp7dc")),
            ("pem", format!("-----BEGIN {} PRIVATE KEY-----", "RSA")),
            ("jwt literal", format!("const t = \"{}{}\"", "eyJhbGciOiJIUzI1NiJ9.", "eyJzdWIiOiIxMjM0NTYifQ.dGhpc2lzbm90YXJlYWxzaWc")),
            ("postgres url", "DATABASE_URL=postgres://admin:Zx9fQ2mK7vLp@db.prod.internal/app".to_string()),
            ("mongo url", "const uri = 'mongodb+srv://svc:Pa55w0rdXyz9@cluster0.abcde.mongodb.net/db'".to_string()),
            ("quoted secret", "const STRIPE_SECRET = \"Xk29fQ7zLm4Vb8Rt2Yp6\"".to_string()),
            ("quoted password", "password: \"Xk29#fQ7zL!m4Vb8\"".to_string()),
            ("env hex secret", "SESSION_SECRET=9f86d081884c7d659a2feaa0c55ad015".to_string()),
            ("env password", "DB_PASSWORD=hunter2seventeen".to_string()),
            ("client secret", "client_secret: 'a1B2c3D4e5F6g7H8i9J0'".to_string()),
            ("bearer literal", "Authorization: Bearer abcdefghijklmnopqrstuvwxyz012345".to_string()),
            ("aws secret", "aws_secret_access_key = wJalrXUtnFEMI/K7MDENG/bPxRfiCYzQ4w7r9tkz".to_string()),
        ]
    }

    #[test]
    fn ordinary_auth_and_crypto_code_is_never_refused() {
        assert!(ORDINARY.len() >= 30);
        for line in ORDINARY {
            assert!(scan_text(line).is_empty(), "refused: {line} -> {:?}", scan_text(line));
            let diff = format!("+++ b/lib/session.ts\n@@ -0,0 +1,1 @@\n+{line}\n");
            assert!(scan_diff(&diff).is_empty(), "diff refused: {line}");
        }
    }

    #[test]
    fn a_whole_session_module_is_not_refused() {
        let file = "\
import { scryptSync, randomBytes, timingSafeEqual } from 'node:crypto'
import { SignJWT, jwtVerify } from 'jose'

const secret = new TextEncoder().encode(process.env.SESSION_SECRET)

export function hashPassword(password: string) {
  const salt = randomBytes(16).toString('hex')
  const hash = scryptSync(password, salt, 64).toString('hex')
  return `${salt}:${hash}`
}

export function verifyPassword(password: string, stored: string) {
  const [salt, hash] = stored.split(':')
  const derived = scryptSync(password, salt, 64)
  return timingSafeEqual(Buffer.from(hash, 'hex'), derived)
}

export async function createSession(userId: string) {
  return new SignJWT({ userId }).setProtectedHeader({ alg: 'HS256' }).sign(secret)
}
";
        assert!(scan_text(file).is_empty(), "{:?}", scan_text(file));
    }

    #[test]
    fn real_looking_secrets_are_still_flagged() {
        let all = secrets();
        assert!(all.len() >= 15);
        for (what, line) in &all {
            assert!(!scan_text(line).is_empty(), "missed {what}: {line}");
        }
    }

    #[test]
    fn an_aws_secret_access_key_is_flagged_even_when_it_says_example() {
        // AWS's documented sample pair, as a person pastes it into a file.
        let text = format!(
            "aws_access_key_id = {}{}\naws_secret_access_key = {}\n",
            "AKIA", "IOSFODNN7EXAMPLE", "wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY"
        );
        let found = scan_text(&text);
        let lines: Vec<usize> = found.iter().map(|f| f.line).collect();
        assert_eq!(lines, vec![1, 2], "{found:?}");
        assert!(found.iter().all(|f| !f.hint.contains("wJalrXUtn")), "{found:?}");
        for shape in [
            "AWS_SECRET_ACCESS_KEY=wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
            "\"SecretAccessKey\": \"wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY\"",
            "secret_access_key: wJalrXUtnFEMI/K7MDENG/bPxRfiCYEXAMPLEKEY",
        ] {
            assert!(!scan_text(shape).is_empty(), "missed: {shape}");
            let shown = crate::secrets::redact_secrets(shape);
            assert!(!shown.contains("bPxRfiCY"), "kept: {shown}");
        }
        // Still not a secret: a reference, a stand-in, the wrong length.
        for benign in [
            "aws_secret_access_key = ${AWS_SECRET_ACCESS_KEY}",
            "aws_secret_access_key = xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx",
            "aws_secret_access_key = your-secret-access-key-here",
            "AWS_SECRET_ACCESS_KEY=fakeFAKEfakeFAKEfakeFAKEfakeFAKEfake1234",
        ] {
            assert!(scan_text(benign).is_empty(), "refused: {benign} -> {:?}", scan_text(benign));
        }
    }

    #[test]
    fn a_finding_names_the_line_and_hides_the_value() {
        let diff = "+++ b/lib/env.ts\n@@ -0,0 +1,2 @@\n+const a = 1\n+const STRIPE_SECRET = \"Xk29fQ7zLm4Vb8Rt2Yp6\"\n";
        let f = scan_diff(diff);
        assert_eq!(f.len(), 1);
        assert_eq!((f[0].file.as_str(), f[0].line), ("lib/env.ts", 2));
        assert!(!f[0].hint.contains("Xk29fQ7z"));
    }
}
