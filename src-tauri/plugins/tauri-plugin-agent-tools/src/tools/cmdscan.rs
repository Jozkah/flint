//! Shell-command decomposition for the exec permission gate. Reduces a command
//! to the set of base commands it will actually run, so a session grant cannot
//! be escalated by hiding a second command behind `&&`, a pipe, a wrapper like
//! `sudo`, or a `$(...)` substitution. `git status && rm -rf ~` yields
//! `{git, rm}`, not `{git}`.
//!
//! Commands whose real behavior cannot be reasoned about statically (`eval`,
//! `xargs`, `find -exec`, `sudo`, ...) are reported as [`CommandScan::Opaque`]
//! so the gate always prompts for them. The scan fails safe: any construct it
//! cannot resolve degrades toward prompting, never toward silent allow.

use std::collections::BTreeSet;

#[derive(Debug, PartialEq, Eq)]
pub enum CommandScan {
    /// The full set of base commands this command will execute.
    Bases(BTreeSet<String>),
    /// The command runs code that can't be statically resolved to a base set
    /// (e.g. `eval`, `sudo`, `find -exec`); it must always prompt.
    Opaque,
}

/// Commands whose argument *is* code to run, or that escalate privilege /
/// reach off-box. We cannot bound what they execute, so they are always opaque.
const OPAQUE: &[&str] = &[
    "eval", "xargs", "source", ".", "sudo", "su", "doas", "ssh", "watch",
];
/// `find` predicates that run an arbitrary command.
const EXEC_PREDICATES: &[&str] = &["-exec", "-execdir", "-ok", "-okdir"];
/// POSIX shells: `<shell> -c "<cmd>"` runs `<cmd>`, so we recurse into it.
const SHELLS: &[&str] = &["sh", "bash", "dash", "zsh", "ksh", "ash"];
/// Prefix commands and shell keywords that precede the real command; we skip
/// them (and their flags) to reach the command they wrap.
const WRAPPERS: &[&str] = &[
    "nice", "nohup", "setsid", "time", "timeout", "stdbuf", "ionice", "chrt", "command", "builtin",
    "exec", "then", "else", "elif", "do", "if", "while", "until", "for", "case",
    "select", "coproc", "!",
];
/// [`WRAPPERS`] with a flag that takes a separate value.
const VALUE_FLAG_WRAPPERS: &[&str] =
    &["nice", "timeout", "stdbuf", "ionice", "chrt", "exec", "time"];

/// Commands that redefine what a name resolves to, or run their argument as
/// code in a language this scanner does not parse. A grant on a base only
/// means something while that name still runs the program the user approved,
/// so these are never plain invocations. Matched on [`canon`].
///
/// POSIX: a function definition renames a later base; `hash -p`/`enable -f`
/// repoint a name; `trap`, `bind -x`, `complete -C`, `compgen -C`, `fc` run
/// their argument; `declare`/`typeset`/`local`/`readonly`/`let`/`getopts`/
/// `mapfile` assign through names whose `a[...]` subscript bash evaluates.
/// cmd: `doskey` defines macros, `path` sets `PATH`. PowerShell: the alias,
/// item, variable and module cmdlets that define or shadow a command, and the
/// run-this-text cmdlets. The Windows shells run text too.
const REDEFINING: &[&str] = &[
    "alias", "shopt", "function", "filter", "hash", "enable", "trap", "bind", "complete",
    "compgen", "compopt", "fc", "declare", "typeset", "local", "readonly", "let", "getopts",
    "mapfile", "readarray", "doskey", "path", "set-alias", "sal", "new-alias", "nal",
    "set-item", "si", "new-item", "ni", "copy-item", "cpi", "rename-item", "rni", "move-item",
    "mi", "set-content", "add-content", "ac", "clear-content", "clc", "new-psdrive", "ndr",
    "import-module", "ipmo", "set-variable", "sv", "new-variable", "nv",
    "add-type", "update-typedata", "invoke-expression", "iex", "invoke-command", "icm",
    "powershell", "pwsh", "cmd", "wsl",
];
/// PowerShell's aliases for the item cmdlets above. Under bash or cmd these
/// are ordinary file commands a grant may cover; only PowerShell turns them
/// into `Copy-Item`/`Move-Item`/`Rename-Item`, whose path can be built at run
/// time (`cp x "${a}:ls"`) to write into the Function or Alias provider.
const POWERSHELL_ITEM_ALIASES: &[&str] = &["cp", "copy", "mv", "move", "ren"];

#[cfg(test)]
thread_local! {
    static POWERSHELL_OVERRIDE: std::cell::Cell<Option<bool>> = const { std::cell::Cell::new(None) };
}

/// Whether the `shell` tool's command language is PowerShell.
fn shell_is_powershell() -> bool {
    #[cfg(test)]
    if let Some(forced) = POWERSHELL_OVERRIDE.with(|c| c.get()) {
        return forced;
    }
    super::proc::shell().flavor == super::proc::ShellFlavor::PowerShell
}

/// Whether `name` (already [`canon`]ed) redefines a command or runs text.
fn is_redefining(name: &str) -> bool {
    REDEFINING.contains(&name)
        || (POWERSHELL_ITEM_ALIASES.contains(&name) && shell_is_powershell())
}

/// Builtins that assign to the names in their arguments. Plain when every name
/// is an ordinary one: not a [`RESOLUTION_VARS`] entry and with no `[...]`
/// subscript, which bash evaluates as arithmetic. `setx` is cmd's persistent
/// `set`; PowerShell aliases `set` to `Set-Variable`.
const ASSIGNING_BUILTINS: &[&str] = &["export", "unset", "read", "set", "setx"];
/// Shell and loader variables that decide which program a name runs, or that
/// run code on their own (`BASH_ENV`, `PS4` under `set -x`). Matched
/// case-insensitively, after cmd's `^` escapes are removed.
const RESOLUTION_VARS: &[&str] = &[
    "path", "pathext", "comspec", "psmodulepath", "bash_env", "env", "bashopts", "shellopts",
    "ps4", "prompt_command", "ifs", "execignore", "bash_loadables_path",
    "psdefaultparametervalues", "psmoduleautoloadingpreference",
];
/// Inline `NAME=value` assignments that cannot change what a granted program
/// runs. Every other leading assignment (`GIT_SSH_COMMAND`, `NODE_OPTIONS`,
/// `PERL5OPT`, `PAGER`, `HOME`, ...) can turn the program into a loader for
/// agent-written code, so it is non-plain in [`simple_commands`] (still listed,
/// so deny rules see the program).
const INERT_ENV_VARS: &[&str] = &["RUST_LOG", "CI", "NO_COLOR", "DEBUG", "FORCE_COLOR"];
/// Prefixes of [`RESOLUTION_VARS`]: the dynamic loaders' variables and bash's
/// exported functions.
const RESOLUTION_VAR_PREFIXES: &[&str] = &["ld_", "dyld_", "bash_func_"];
/// `[[ ]]` operators that evaluate an operand as arithmetic (or `-v`, a
/// subscript), which runs any `$(...)` held in a variable's value.
const ARITHMETIC_TESTS: &[&str] = &["-eq", "-ne", "-lt", "-le", "-gt", "-ge", "-v"];

/// Lowercased name with a Windows executable suffix removed, so `SSH.EXE` and
/// `ssh` are one command.
fn canon(base: &str) -> String {
    let lower = base.to_ascii_lowercase();
    for ext in [".exe", ".cmd", ".bat", ".com", ".ps1"] {
        if let Some(stem) = lower.strip_suffix(ext) {
            return stem.to_string();
        }
    }
    lower
}

/// Whether a `NAME=value` token is an inline assignment that is not on the
/// [`INERT_ENV_VARS`] allow-list (or is a resolution variable).
fn assignment_is_unplain(token: &str) -> bool {
    assigns_resolution_var(token)
        || token.split_once('=').is_some_and(|(name, _)| !INERT_ENV_VARS.contains(&name))
}

/// Whether assigning `name` (optionally `+=`-suffixed, `env:`-prefixed, or
/// holding cmd `^` escapes, which cmd strips before acting) can change what a
/// granted base runs.
fn is_resolution_var(name: &str) -> bool {
    let unescaped: String = name.chars().filter(|&c| c != '^').collect();
    let lower = unescaped.to_ascii_lowercase();
    let lower = lower.trim_end_matches('+');
    let lower = lower.strip_prefix("env:").unwrap_or(lower);
    RESOLUTION_VARS.contains(&lower) || RESOLUTION_VAR_PREFIXES.iter().any(|p| lower.starts_with(p))
}

/// Whether a `NAME=value` token assigns one of [`RESOLUTION_VARS`].
fn assigns_resolution_var(token: &str) -> bool {
    token.split_once('=').is_some_and(|(name, _)| is_resolution_var(name))
}

/// Whether an [`ASSIGNING_BUILTINS`] call assigns anything but an ordinary
/// variable: a resolution variable (`export PATH=...`, `setx PATH ...`) or a
/// subscripted name (`read 'a[$(rm x)]'`).
fn assigns_unsafely(args: &[String]) -> bool {
    args.iter().any(|t| {
        let name = t.split_once('=').map_or(t.as_str(), |(name, _)| name);
        name.contains('[') || is_resolution_var(name)
    })
}

/// Whether a command word is built or rewritten at run time: a variable or
/// glob (`l$x`, `/bin/r?`), cmd's `^`/`%var%`, a PowerShell backtick, a
/// non-assignment `=` (`a[$i]=x`, `PS4+=x`), or a PowerShell `function:` /
/// `alias:` drive path. A grant on its text would cover every value.
fn command_word_is_dynamic(word: &str) -> bool {
    if word == "[" || word == "[[" || word == "!" {
        return false;
    }
    word.contains(['=', '$', '*', '?', '[', '^', '%', '`', '{']) || is_drive_ref(word)
}

/// Whether a token names PowerShell's `Function:` or `Alias:` drive, where a
/// command is defined or shadowed (`Set-Item function:ls`, `${alias:ls}`).
fn is_drive_ref(token: &str) -> bool {
    let lower = token.to_ascii_lowercase();
    lower.contains("function:") || lower.contains("alias:")
}

/// Whether the command's own flags or arguments name a variable to assign or
/// a subscript to evaluate (`printf -v 'a[$(rm x)]'`, `test -v`, `wait -p`).
fn names_a_variable(base: &str, args: &[String]) -> bool {
    match base {
        "printf" | "test" | "[" | "[[" => args.iter().any(|t| t.starts_with("-v")),
        "wait" => args
            .iter()
            .any(|t| t.starts_with('-') && !t.starts_with("--") && t.contains('p')),
        _ => false,
    }
}

/// Whether wrapper flag `t` (followed by `next`) may take `next` as its value,
/// which makes it ambiguous which token is the command: `timeout -s KILL 5
/// rm`, `exec -a ls rm`, `time -o ls rm`. Attached values (`-oL`,
/// `--signal=KILL`) are not. `time` is checked against its no-value
/// whitelist, so unknown, combined or abbreviated spellings default to
/// ambiguous rather than being missed.
fn wrapper_flag_is_ambiguous(wrapper: &str, t: &str, next: Option<&String>) -> bool {
    let numeric = |t: &str| t.chars().next().is_some_and(|c| c.is_ascii_digit());
    let value_flag = if wrapper == "time" {
        t.starts_with('-') && !is_time_plain_flag(t)
    } else {
        (t.len() == 2 && t.starts_with('-') && !numeric(&t[1..]))
            || (t.starts_with("--") && !t.contains('='))
    };
    value_flag
        && VALUE_FLAG_WRAPPERS.contains(&wrapper)
        && next.is_some_and(|n| !n.starts_with('-') && !numeric(n))
}

/// Whether the whole line holds a construct that evaluates text from a
/// variable as code, or that the quote tracking here cannot follow: bash
/// arithmetic (`$((x))`, `(( x ))`, `$[x]`), a `[[ $n -eq 1 ]]` test, a
/// parameter expansion that evaluates (`${!x}`, `${x@P}`, `${a[$i]}`), a
/// compound array assignment, a `name()` function header, ANSI-C quoting
/// (`$'\''` escapes a quote the trackers read as the string's end), or a
/// PowerShell member access (`$x.Invoke()`). Checked before substitutions are
/// extracted, which drops `$((...))` and splits on parens. Applied under every
/// shell: the scanner cannot tell which one runs the line, so each reading is
/// a reason to prompt.
fn line_evaluates_text(command: &str) -> bool {
    if command.contains("$'")
        || has_arithmetic(command)
        || has_empty_parens(command)
        || has_compound_assignment(command)
        || has_member_access(command)
    {
        return true;
    }
    // Over the whole line, not per segment: splitting cuts `[[ ]]` at its own
    // `&&`, leaving the operator in a segment with no `[[`.
    command.contains("[[")
        && tokenize(command).iter().any(|t| ARITHMETIC_TESTS.contains(&t.as_str()))
}

fn has_arithmetic(s: &str) -> bool {
    let chars: Vec<char> = s.chars().collect();
    let mut in_single = false;
    let mut in_double = false;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if in_single {
            in_single = c != '\'';
            i += 1;
            continue;
        }
        match c {
            '\\' => i += 1,
            '\'' if !in_double => in_single = true,
            '"' => in_double = !in_double,
            '$' if chars.get(i + 1) == Some(&'{') && param_evaluates_code(&chars[i + 2..]) => {
                return true;
            }
            // Bash's legacy `$[expr]` arithmetic.
            '$' if chars.get(i + 1) == Some(&'[') => return true,
            '(' if chars.get(i + 1) == Some(&'(') => {
                if i == 0 || chars[i - 1] != '$' {
                    // `((` inside double quotes is text, not a command.
                    if in_double {
                        i += 1;
                        continue;
                    }
                    return true;
                }
                let end = skip_balanced(&chars, i + 1).min(chars.len());
                let literal = |ch: &char| ch.is_ascii_digit() || " +-*/%()".contains(*ch);
                if !chars[i + 2..end].iter().all(literal) {
                    return true;
                }
                i = end;
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    false
}

/// Whether the parameter expansion whose body starts at `body` (just past
/// `${`) can evaluate a variable's value as code. Only known-plain forms
/// pass: a name (or `#name`) with an optional literal subscript, then `}`, a
/// literal substring offset, a default operator or a pattern operator.
fn param_evaluates_code(body: &[char]) -> bool {
    let mut j = 0;
    if body.first() == Some(&'#') && body.get(1).is_some_and(|c| *c != '}') {
        j += 1;
    }
    let name_start = j;
    while body.get(j).is_some_and(|c| c.is_ascii_alphanumeric() || *c == '_') {
        j += 1;
    }
    // A special parameter (`${#}`, `${?}`, `${@}`), never `!`.
    if j == name_start {
        if !matches!(body.get(j), Some('@' | '*' | '#' | '?' | '$' | '-')) {
            return true;
        }
        j += 1;
    }
    if body.get(j) == Some(&'[') {
        let Some(len) = body[j + 1..].iter().position(|&c| c == ']') else {
            return true;
        };
        let sub = &body[j + 1..j + 1 + len];
        let literal = sub.iter().all(|c| c.is_ascii_digit()) || sub == ['@'] || sub == ['*'];
        if !literal || sub.is_empty() {
            return true;
        }
        j += len + 2;
    }
    match body.get(j) {
        Some('}' | '-' | '=' | '+' | '?' | '#' | '%' | '/' | '^' | ',') => false,
        Some(':') if matches!(body.get(j + 1), Some('-' | '=' | '+' | '?')) => false,
        Some(':') => {
            let end = body[j..].iter().position(|&c| c == '}').map_or(body.len(), |e| j + e);
            !body[j + 1..end]
                .iter()
                .all(|c| c.is_ascii_digit() || matches!(c, ' ' | '-' | ':'))
        }
        _ => true,
    }
}

/// Whether `s` holds a compound array assignment, `a=(...)` or `a+=(...)`,
/// outside single quotes. Bash evaluates each `[key]=` subscript in it as
/// arithmetic, and segment splitting cuts it apart at the parens.
fn has_compound_assignment(s: &str) -> bool {
    let chars: Vec<char> = s.chars().collect();
    let mut in_single = false;
    let mut in_double = false;
    let mut escaped = false;
    for (i, &c) in chars.iter().enumerate() {
        if in_single {
            in_single = c != '\'';
            continue;
        }
        if escaped {
            escaped = false;
            continue;
        }
        match c {
            '\\' => escaped = true,
            '\'' if !in_double => in_single = true,
            '"' => in_double = !in_double,
            '=' if chars.get(i + 1) == Some(&'(') => {
                let before = if i > 0 && chars[i - 1] == '+' { i - 1 } else { i };
                let name_end = before.checked_sub(1).map(|p| chars[p]);
                if name_end.is_some_and(|p| p.is_ascii_alphanumeric() || p == '_' || p == ']') {
                    return true;
                }
            }
            _ => {}
        }
    }
    false
}

/// Whether `s` holds a function definition header, `name()` or `name ( )`,
/// outside quotes. Its body may be a subshell rather than a brace group.
fn has_empty_parens(s: &str) -> bool {
    let chars: Vec<char> = s.chars().collect();
    let mut quote: Option<char> = None;
    for (i, &c) in chars.iter().enumerate() {
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
            continue;
        }
        match c {
            '\'' | '"' => quote = Some(c),
            '(' if chars[i + 1..].iter().find(|ch| !ch.is_whitespace()) == Some(&')') => {
                return true;
            }
            _ => {}
        }
    }
    false
}

/// Whether `s` reads a member, index or method of a variable outside quotes
/// (`$x.Invoke()`, `$a[0]`, `$t::Run()`). PowerShell evaluates these in
/// argument mode, and a property or method can run code. Inside double quotes
/// only the variable itself expands.
fn has_member_access(s: &str) -> bool {
    let chars: Vec<char> = s.chars().collect();
    let mut quote: Option<char> = None;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if let Some(q) = quote {
            if c == q {
                quote = None;
            }
            i += 1;
            continue;
        }
        match c {
            '\'' | '"' => quote = Some(c),
            '$' => {
                let mut j = i + 1;
                if chars.get(j) == Some(&'{') {
                    match chars[j..].iter().position(|&ch| ch == '}') {
                        Some(end) => j += end + 1,
                        None => return true,
                    }
                } else {
                    while j < chars.len()
                        && (chars[j].is_ascii_alphanumeric()
                            || chars[j] == '_'
                            || (chars[j] == ':' && chars.get(j + 1) != Some(&':')))
                    {
                        j += 1;
                    }
                }
                // `$(` is a substitution and `$((` arithmetic, handled apart.
                if j > i + 1 && matches!(chars.get(j), Some('.' | '[' | '(' | ':')) {
                    return true;
                }
                i = j;
                continue;
            }
            _ => {}
        }
        i += 1;
    }
    false
}

/// Marks a segment that is not a plain invocation, in the output of
/// [`simple_commands`]. It is emitted *beside* the parsed command, so deny and
/// ask rules still see the program, while an allow rule written for that
/// program does not match the marked copy and the line prompts.
pub const NON_PLAIN_MARK: &str = "[non-plain]";

pub fn scan_command(command: &str) -> CommandScan {
    let mut bases = BTreeSet::new();
    if quote_readings(command).iter().all(|escapes| scan_into(command, &mut bases, 0, *escapes)) {
        CommandScan::Bases(bases)
    } else {
        CommandScan::Opaque
    }
}

/// The ways to read `\"` inside double quotes, for `split_segments`. It is a sign
/// to a POSIX shell and ends them for PowerShell. Which shell runs a line on
/// Windows is not known here, so what either would run counts.
fn quote_readings(command: &str) -> &'static [bool] {
    match (cfg!(windows), command.contains("\\\"")) {
        (false, _) => &[true],
        (true, false) => &[false],
        (true, true) => &[false, true],
    }
}

/// Collect the bases of `command` into `bases`. Returns `false` the moment an
/// opaque construct is hit, which aborts the whole scan.
fn scan_into(command: &str, bases: &mut BTreeSet<String>, depth: usize, escapes: bool) -> bool {
    if depth > 8 || line_evaluates_text(command) {
        return false;
    }
    // Bash 5 lets a script rename its own `$0`: `BASH_ARGV0=ls; ...` makes
    // later checks on the program's name read the wrong thing. Any mention
    // (assignment, `declare`, `read`, expansion) is something this scan cannot
    // reason about, so it is opaque.
    if command.contains("BASH_ARGV0") {
        return false;
    }
    let (outer, subs, unbalanced) = extract_substitutions(command);
    if unbalanced {
        return false;
    }
    for sub in subs {
        if !scan_into(&sub, bases, depth + 1, escapes) {
            return false;
        }
    }
    for seg in split_segments(&outer, escapes) {
        if !scan_segment(&seg, bases, depth, escapes) {
            return false;
        }
    }
    true
}

/// Pull `$(...)`, backtick, and `<(...)`/`>(...)` substitutions out of `s` for
/// separate scanning, replacing each with a space. `$((...))` arithmetic runs
/// no command and is dropped. Substitutions inside single quotes are literal
/// and left in place.
///
/// The third value is `true` when a substitution never closes (an unbalanced
/// quote or paren), so what it holds cannot be bounded: callers treat the line
/// as opaque.
fn extract_substitutions(s: &str) -> (String, Vec<String>, bool) {
    let chars: Vec<char> = s.chars().collect();
    let mut outer = String::with_capacity(s.len());
    let mut subs = Vec::new();
    let mut unbalanced = false;
    let mut i = 0;
    let mut quote: Option<char> = None;
    while i < chars.len() {
        let c = chars[i];
        if quote == Some('\'') {
            if c == '\'' {
                quote = None;
            }
            outer.push(c);
            i += 1;
            continue;
        }
        match c {
            '\\' if i + 1 < chars.len() => {
                outer.push(c);
                outer.push(chars[i + 1]);
                i += 2;
            }
            '\'' if quote.is_none() => {
                quote = Some('\'');
                outer.push(c);
                i += 1;
            }
            '"' => {
                quote = if quote == Some('"') { None } else { Some('"') };
                outer.push(c);
                i += 1;
            }
            '`' => {
                let (inner, next) = capture_backtick(&chars, i);
                subs.push(inner);
                outer.push(' ');
                i = next;
            }
            '$' if i + 1 < chars.len() && chars[i + 1] == '(' => {
                if i + 2 < chars.len() && chars[i + 2] == '(' {
                    // $((...)) arithmetic: no command.
                    i = skip_balanced(&chars, i + 2);
                    outer.push(' ');
                } else {
                    let (inner, next, closed) = capture_balanced(&chars, i + 1);
                    unbalanced |= !closed;
                    subs.push(inner);
                    outer.push(' ');
                    i = next;
                }
            }
            '<' | '>' if i + 1 < chars.len() && chars[i + 1] == '(' => {
                let (inner, next, closed) = capture_balanced(&chars, i + 1);
                unbalanced |= !closed;
                subs.push(inner);
                outer.push(' ');
                i = next;
            }
            _ => {
                outer.push(c);
                i += 1;
            }
        }
    }
    (outer, subs, unbalanced)
}

/// From an opening `(` at `open`, return the index just past its matching `)`
/// and whether it was found. Quotes and backslashes are tracked as the shell
/// does, so a `)` inside `"..."` or `'...'` does not end the group; a `$(`
/// inside double quotes nests. An unterminated group runs to the end.
fn scan_paren(chars: &[char], open: usize) -> (usize, bool) {
    let mut depth = 1;
    let mut j = open + 1;
    let mut quote: Option<char> = None;
    while j < chars.len() {
        let c = chars[j];
        match quote {
            Some('\'') => {
                if c == '\'' {
                    quote = None;
                }
                j += 1;
            }
            Some(_) => {
                if c == '\\' {
                    j += 2;
                } else if c == '"' {
                    quote = None;
                    j += 1;
                } else if c == '$' && chars.get(j + 1) == Some(&'(') {
                    let (end, closed) = scan_paren(chars, j + 1);
                    if !closed {
                        return (end, false);
                    }
                    j = end;
                } else {
                    j += 1;
                }
            }
            None => match c {
                '\\' => j += 2,
                '\'' | '"' => {
                    quote = Some(c);
                    j += 1;
                }
                '(' => {
                    depth += 1;
                    j += 1;
                }
                ')' => {
                    depth -= 1;
                    j += 1;
                    if depth == 0 {
                        return (j, true);
                    }
                }
                _ => j += 1,
            },
        }
    }
    (chars.len(), false)
}

/// From an opening `(` at `open`, return (inner-without-parens,
/// index-after-`)`, whether the `)` was found).
fn capture_balanced(chars: &[char], open: usize) -> (String, usize, bool) {
    let (end, closed) = scan_paren(chars, open);
    let stop = if closed { end - 1 } else { end };
    (chars[open + 1..stop].iter().collect(), end, closed)
}

/// From an opening `(` at `open`, return the index just past its matching `)`.
fn skip_balanced(chars: &[char], open: usize) -> usize {
    scan_paren(chars, open).0
}

fn capture_backtick(chars: &[char], tick: usize) -> (String, usize) {
    let mut inner = String::new();
    let mut j = tick + 1;
    while j < chars.len() && chars[j] != '`' {
        if chars[j] == '\\' && j + 1 < chars.len() {
            inner.push(chars[j + 1]);
            j += 2;
        } else {
            inner.push(chars[j]);
            j += 1;
        }
    }
    (inner, (j + 1).min(chars.len()))
}

/// Split on the shell control operators that separate commands, honoring
/// quotes. `(`/`)` (subshell grouping; substitutions are already removed) also
/// separate.
///
/// `escapes`: `\"` inside double quotes is a sign, as in POSIX. PowerShell and cmd
/// end the quotes there.
fn split_segments(s: &str, escapes: bool) -> Vec<String> {
    let chars: Vec<char> = s.chars().collect();
    let mut segs = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if let Some(q) = quote {
            cur.push(c);
            i += 1;
            if c == q {
                quote = None;
            } else if escapes && q == '"' && c == '\\' && i < chars.len() {
                cur.push(chars[i]);
                i += 1;
            }
            continue;
        }
        match c {
            '\'' | '"' => {
                quote = Some(c);
                cur.push(c);
                i += 1;
            }
            '\\' if i + 1 < chars.len() => {
                cur.push(c);
                cur.push(chars[i + 1]);
                i += 2;
            }
            // `&` in a redirection (`2>&1`, `>&2`, `<&3`, `&>file`) duplicates
            // a descriptor; it does not end the command. Splitting there made
            // `go build 2>&1` two commands, `go build 2>` and `1`, each shown
            // and asked about on its own.
            '&' if i > 0 && matches!(chars[i - 1], '>' | '<')
                || chars.get(i + 1) == Some(&'>') =>
            {
                cur.push(c);
                i += 1;
            }
            // PowerShell `& (expr)` / `. (expr)` run the value of a
            // sub-expression, not a subshell. Keep the call operator and its
            // parenthesised group in one segment so the scan can see that the
            // program is computed (the scanners treat it as opaque).
            '&' if shell_is_powershell()
                && chars[i + 1..].iter().find(|ch| **ch != ' ' && **ch != '\t') == Some(&'(') =>
            {
                segs.push(std::mem::take(&mut cur));
                cur.push(c);
                i += 1;
            }
            '(' if shell_is_powershell() && matches!(cur.trim(), "&" | ".") => {
                let (end, _) = scan_paren(&chars, i);
                cur.extend(&chars[i..end]);
                i = end;
            }
            ';' | '\n' | '|' | '&' | '(' | ')' => {
                segs.push(std::mem::take(&mut cur));
                i += 1;
            }
            // A brace group (`{ cmd; }`, PowerShell `& { cmd }`, `if (..) {cmd}`)
            // opens at the start of a command and closes as its own word; the
            // braces of a word (`${x}`, `{}`, `a{b,c}`) are kept.
            '{' if cur.trim().is_empty() => {
                segs.push(std::mem::take(&mut cur));
                i += 1;
            }
            '}' if {
                let word = cur.rsplit(char::is_whitespace).next().unwrap_or("");
                word.matches('{').count() <= word.matches('}').count()
            } =>
            {
                segs.push(std::mem::take(&mut cur));
                i += 1;
            }
            _ => {
                cur.push(c);
                i += 1;
            }
        }
    }
    segs.push(cur);
    segs.into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect()
}

/// Resolve one simple command segment to its base(s). Returns `false` if it is
/// opaque.
fn scan_segment(seg: &str, bases: &mut BTreeSet<String>, depth: usize, escapes: bool) -> bool {
    let tokens = tokenize(seg);
    // A loop over a glob or an expansion iterates whatever the filesystem or
    // the variable holds when it runs, and the body can use each value as a
    // command or an argument. What was approved is the text, not that list, so
    // it is opaque rather than resolved by its body alone.
    if matches!(tokens.first().map(String::as_str), Some("for" | "select")) {
        if let Some(at) = tokens.iter().position(|t| t == "in") {
            let expands = |t: &String| {
                t.contains(['*', '?', '[', '$', '`', '{']) || t.starts_with('~')
            };
            if tokens[at + 1..].iter().any(expands) {
                return false;
            }
        }
    }
    // Any command-running find predicate makes the whole segment opaque.
    if tokens.iter().any(|t| EXEC_PREDICATES.contains(&t.as_str())) {
        return false;
    }
    let mut idx = 0;
    let mut guard = 0;
    loop {
        guard += 1;
        if guard > 64 {
            return false;
        }
        while idx < tokens.len() && is_assignment(&tokens[idx]) {
            // `PATH=/tmp/x ls` runs a different `ls`.
            if assigns_resolution_var(&tokens[idx]) {
                return false;
            }
            idx += 1;
        }
        if idx >= tokens.len() {
            return true; // only assignments / empty: runs nothing
        }
        if is_ps_call_of_expression(&tokens, idx) {
            return false;
        }
        let base = strip_base(&tokens[idx]);
        if base.is_empty() {
            return true;
        }
        // A command word built at run time names whatever it expands to.
        if command_word_is_dynamic(&tokens[idx]) || tokens.iter().any(|t| is_drive_ref(t)) {
            return false;
        }
        let name = canon(&base);
        if OPAQUE.contains(&base.as_str())
            || OPAQUE.contains(&name.as_str())
            || is_redefining(&name)
        {
            return false;
        }
        let args = &tokens[idx + 1..];
        if (ASSIGNING_BUILTINS.contains(&name.as_str()) && assigns_unsafely(args))
            || names_a_variable(&name, args)
            || runs_argument_command(&name, args)
        {
            return false;
        }
        if name == "env" {
            idx += 1;
            while idx < tokens.len() && is_assignment(&tokens[idx]) {
                if assigns_resolution_var(&tokens[idx]) {
                    return false;
                }
                idx += 1;
            }
            // `env -flag ...` can consume the command with a value-flag we can't
            // model; be safe and prompt.
            if idx < tokens.len() && tokens[idx].starts_with('-') {
                return false;
            }
            continue;
        }
        if SHELLS.contains(&name.as_str()) {
            match shell_mode(&tokens, idx) {
                ShellMode::Inline(c_arg) => {
                    return match tokens.get(c_arg) {
                        Some(cmd) => scan_into(cmd, bases, depth + 1, escapes),
                        None => false,
                    };
                }
                ShellMode::Ambiguous => return false,
                ShellMode::NoCommand | ShellMode::ScriptThenC => {}
            }
            bases.insert(base);
            return true;
        }
        // POSIX `for NAME in WORDS`, `select NAME in WORDS` and `case WORD in`
        // headers run nothing: the words are data, and the body's own segments
        // (after `;`/newline/`)`) are scanned apart. Without this the loop
        // variable became a command "base" and every `case` went opaque
        // (F06-005). Not under PowerShell, where `for (...) { ... }` holds its
        // body inline.
        if !shell_is_powershell()
            && tokens.get(idx + 2).is_some_and(|t| t == "in")
            && match name.as_str() {
                "for" | "select" => tokens[idx + 1]
                    .chars()
                    .all(|c| c.is_ascii_alphanumeric() || c == '_')
                    && !tokens[idx + 1].is_empty(),
                "case" => true,
                _ => false,
            }
        {
            return true;
        }
        if WRAPPERS.contains(&name.as_str()) {
            idx += 1;
            // Skip the wrapper's flags, numeric args (durations/priorities), and
            // any inline assignments to reach the wrapped command.
            while idx < tokens.len() {
                let t = &tokens[idx];
                let numeric = |t: &str| t.chars().next().is_some_and(|c| c.is_ascii_digit());
                if t == "--" {
                    idx += 1;
                    break;
                }
                // A bare flag followed by a word may take that word as its
                // value, so which token is the command is ambiguous: prompt.
                if wrapper_flag_is_ambiguous(name.as_str(), t, tokens.get(idx + 1)) {
                    return false;
                }
                // `nice PATH=/tmp ls`: an inline assignment still applies.
                if is_assignment(t) && assigns_resolution_var(t) {
                    return false;
                }
                if t.starts_with('-') || numeric(t) || is_assignment(t) {
                    idx += 1;
                } else {
                    break;
                }
            }
            continue;
        }
        bases.insert(base);
        return true;
    }
}

/// Programs that run a command named in an argument: `git -c core.pager=...`
/// (or an `alias.x=!cmd`), `fd -x/-X`, `rg --pre`, `tar --to-command`. A rule
/// for the program alone must not cover them, so the segment is opaque and
/// prompts (O06-013).
fn runs_argument_command(name: &str, args: &[String]) -> bool {
    let long = |a: &str, flag: &str| {
        a == flag || a.strip_prefix(flag).is_some_and(|r| r.starts_with('='))
    };
    match name {
        "git" => {
            // Only options before the subcommand: `git commit -c <commit>` is
            // a different, harmless flag.
            let mut it = args.iter();
            while let Some(a) = it.next() {
                if a == "-c" || long(a, "--config-env") || long(a, "--exec-path") {
                    return true;
                }
                if a == "-C" || a == "--git-dir" || a == "--work-tree" || a == "--namespace" {
                    it.next();
                    continue;
                }
                if !a.starts_with('-') {
                    return false;
                }
            }
            false
        }
        "fd" | "fdfind" => args.iter().any(|a| {
            long(a, "--exec")
                || long(a, "--exec-batch")
                || (a.starts_with('-') && !a.starts_with("--") && a.contains(['x', 'X']))
        }),
        "rg" | "ripgrep" => args
            .iter()
            .any(|a| long(a, "--pre") || long(a, "--hostname-bin")),
        "tar" | "gtar" | "bsdtar" => args.iter().any(|a| {
            long(a, "--to-command")
                || long(a, "--use-compress-program")
                || long(a, "--checkpoint-action")
                || long(a, "--rsh-command")
                || a == "-I"
        }),
        _ => false,
    }
}

/// Whether the command at `idx` is a PowerShell call operator (`&`, `.`)
/// applied to a parenthesised expression, which runs a program that is only
/// known at run time.
fn is_ps_call_of_expression(tokens: &[String], idx: usize) -> bool {
    let t = tokens[idx].as_str();
    (t.starts_with("&(")
        || t.starts_with(".(")
        || (matches!(t, "&" | ".") && tokens.get(idx + 1).is_some_and(|n| n.starts_with('('))))
        && shell_is_powershell()
}

/// How a POSIX shell invocation (`tokens[shell_idx]` is the shell) takes its
/// command.
enum ShellMode {
    /// No `-c`: a plain shell, or a script path with nothing after it to read
    /// as `-c`.
    NoCommand,
    /// `-c` among the leading options; the command word is at this index (it
    /// may be past the end).
    Inline(usize),
    /// A script path comes first and a `-c` follows: bash runs the script and
    /// `-c` is just a positional argument.
    ScriptThenC,
    /// An option cluster holding `c` beside a value-taking `o`/`O`: which word
    /// is the command is unclear.
    Ambiguous,
}

/// `-c` counts only while options are still being parsed: stop at the first
/// non-option word or `--`. A short cluster holding `c` (`-lc`, `-ec`) is `-c`.
fn shell_mode(tokens: &[String], shell_idx: usize) -> ShellMode {
    let mut j = shell_idx + 1;
    while let Some(t) = tokens.get(j) {
        let is_option = t.len() > 1 && (t.starts_with('-') || t.starts_with('+'));
        if t == "--" || !is_option {
            return if tokens[j + 1..].iter().any(|x| x == "-c") {
                ShellMode::ScriptThenC
            } else {
                ShellMode::NoCommand
            };
        }
        if t.starts_with("--") {
            j += if matches!(t.as_str(), "--rcfile" | "--init-file") { 2 } else { 1 };
            continue;
        }
        let flags = &t[1..];
        let takes_value = flags.contains(['o', 'O']);
        if flags.contains('c') {
            return if takes_value || t.starts_with('+') {
                ShellMode::Ambiguous
            } else {
                ShellMode::Inline(j + 1)
            };
        }
        j += if takes_value { 2 } else { 1 };
    }
    ShellMode::NoCommand
}

/// GNU `time`'s getopt spec is `+af:o:pqvV`: only `-f`/`--format` and
/// `-o`/`--output` take a separate value; `-a`, `-p`, `-q`, `-v`, `-V` do not
/// and may combine into one cluster (`-aqvV`). Whether `t` is entirely made of
/// those no-value flags, so anything else (an unknown flag, a cluster holding
/// `f` or `o`, or an abbreviation of `--format`/`--output` such as `--out`) is
/// treated as ambiguous rather than missed.
fn is_time_plain_flag(t: &str) -> bool {
    const LONG: &[&str] = &["--append", "--portability", "--quiet", "--verbose", "--version"];
    if let Some(short) = t.strip_prefix('-').filter(|s| !s.starts_with('-')) {
        return !short.is_empty() && short.chars().all(|c| "apqvV".contains(c));
    }
    LONG.contains(&t)
}

/// Split a segment into whitespace-delimited tokens, stripping quotes and
/// resolving backslash escapes.
fn tokenize(s: &str) -> Vec<String> {
    let chars: Vec<char> = s.chars().collect();
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut has = false;
    let mut quote: Option<char> = None;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        // The line goes on: neither sign is there for the shell.
        if c == '\\' && chars.get(i + 1) == Some(&'\n') && quote != Some('\'') {
            i += 2;
            continue;
        }
        if let Some(q) = quote {
            if c == q {
                quote = None;
            } else if c == '\\'
                && q == '"'
                && i + 1 < chars.len()
                // Inside double quotes a backslash escapes only these; before
                // anything else it is literal, so `"C:\Program Files\git.exe"`
                // keeps its separators (Jozkah/jan#209).
                && matches!(chars[i + 1], '$' | '`' | '"' | '\\')
            {
                cur.push(chars[i + 1]);
                has = true;
                i += 2;
                continue;
            } else {
                cur.push(c);
                has = true;
            }
            i += 1;
            continue;
        }
        match c {
            '\'' | '"' => {
                quote = Some(c);
                has = true;
                i += 1;
            }
            '\\' if i + 1 < chars.len() => {
                cur.push(chars[i + 1]);
                has = true;
                i += 2;
            }
            c if c.is_whitespace() => {
                if has {
                    out.push(std::mem::take(&mut cur));
                    has = false;
                }
                i += 1;
            }
            _ => {
                cur.push(c);
                has = true;
                i += 1;
            }
        }
    }
    if has {
        out.push(cur);
    }
    out
}

fn is_assignment(t: &str) -> bool {
    let Some(eq) = t.find('=') else {
        return false;
    };
    if eq == 0 {
        return false;
    }
    t[..eq]
        .chars()
        .enumerate()
        .all(|(i, c)| c == '_' || c.is_ascii_alphabetic() || (i > 0 && c.is_ascii_digit()))
}

fn strip_base(t: &str) -> String {
    t.rsplit(['/', '\\']).next().unwrap_or(t).to_string()
}

/// Every simple command a shell line runs, each starting at the program it
/// really runs (Jozkah/jan#227): the line is split on control operators and
/// substitutions are pulled out, then leading `NAME=value` assignments and
/// wrappers (`env`, `timeout 60`, `nohup`, `sudo -u x`, ...) are skipped and
/// `sh -c '<cmd>'` is recursed into. The permission gate judges each of these
/// on its own, so a chained or wrapped command cannot hide behind the first.
///
/// Arguments are re-quoted where needed, so a quoted argument stays one word
/// for whoever splits the result again. A segment it cannot take apart is
/// returned as written rather than dropped.
pub fn simple_commands(command: &str) -> Vec<String> {
    read_commands(command).unwrap_or_else(|| as_it_stands(command))
}

fn as_it_stands(command: &str) -> Vec<String> {
    let mut out = Vec::new();
    for escapes in quote_readings(command) {
        let mut read = Vec::new();
        collect_commands(command, &mut read, 0, *escapes);
        read.retain(|c| !out.contains(c));
        out.append(&mut read);
    }
    out
}

/// [`simple_commands`] by the ways of reading a line that get to its end, or `None`
/// when none does: as it stands; with the texts of its here-documents, which may
/// hold a quote of their own; and on Windows by PowerShell's rules, whatever the
/// first says. What only the later ways find makes the line one that is not plain.
pub fn read_commands(command: &str) -> Option<Vec<String>> {
    // PowerShell's reading knows the comments by itself.
    let (mut out, mut shown) =
        if cfg!(windows) { read_posix(command) } else { read_posix(&without_comments(command)) };
    if let Some(text) = powershell_as_posix(command).filter(|_| cfg!(windows)) {
        let mut read = Vec::new();
        collect_commands(&text, &mut read, 0, true);
        // Alike but for the quotes and backslashes, which PowerShell reads right.
        let key = |c: &str| c.chars().filter(|c| !c.is_whitespace() && !"\\'\"".contains(*c)).collect::<String>();
        let mut found = out.take().unwrap_or_default();
        let mut more = found.is_empty() && !read.is_empty();
        for one in read {
            match found.iter_mut().find(|c| key(c) == key(&one)) {
                Some(known) => *known = one,
                None => {
                    more = true;
                    found.push(one);
                }
            }
        }
        if more {
            found.push(non_plain(&text));
        }
        (out, shown) = (Some(found), text);
    }
    if quotes_differ_by_shell(command, super::proc::shell().flavor) {
        out.as_mut()?.push(non_plain(&shown));
    }
    out
}

/// A line as a POSIX shell reads it, and the text that was read.
fn read_posix(command: &str) -> (Option<Vec<String>>, String) {
    let ends = |text: &str| crate::resource::split_words(text).is_some();
    let read = as_it_stands(command);
    if ends(command) && read.iter().all(|c| ends(c)) {
        return (Some(read), command.to_string());
    }
    let calm = without_document_quotes(command).filter(|text| ends(text));
    let read = calm.as_deref().map(as_it_stands).filter(|read| read.iter().all(|c| ends(c)));
    if let (Some(calm), Some(mut read)) = (calm, read) {
        read.push(non_plain(&calm));
        return (Some(read), calm);
    }
    (None, command.to_string())
}

/// `command` without its comments, as a POSIX shell reads it. The apostrophe in
/// `# Let's look` opened a quote, which made the line one that cannot be read, or hid
/// what stood before the next such comment.
///
/// A command that is taken for a comment is judged by nobody. So a comment counts as
/// one only while the line is plain: words, quotes with nothing in them that is run or
/// escaped, `;`, `&`, `|`, `<` and `>`. From the first bracket, backslash, backtick,
/// here-document or `$` that is no mere name on, the rest is left as it is. (Compared
/// with what bash and dash ran of some 20,000 random lines.)
fn without_comments(command: &str) -> String {
    let mut out = String::with_capacity(command.len());
    let mut quote: Option<char> = None;
    let mut before = '\n';
    let mut chars = command.char_indices().peekable();
    let mut copied = 0;
    while let Some((at, c)) = chars.next() {
        let next = chars.peek().map(|(_, c)| *c);
        match (quote, c) {
            (Some(q), _) if c == q => quote = None,
            (Some('\''), _) => {}
            (_, '\\' | '`') => break,
            (_, '$') if !next.is_some_and(|n| n.is_ascii_alphanumeric() || "_?!@*#-".contains(n)) => break,
            (Some(_), _) => {}
            (None, '\'' | '"') => quote = Some(c),
            (None, '(' | ')' | '{' | '}' | '[' | ']') => break,
            (None, '<') if next == Some('<') => break,
            (None, '#') if "<>".contains(before) => break,
            (None, '#') if " \t\n;&|".contains(before) => {
                let end = command[at..].find('\n').map_or(command.len(), |n| at + n);
                out.push_str(&command[copied..at]);
                copied = end;
                while chars.next_if(|(i, _)| *i < end).is_some() {}
            }
            _ => {}
        }
        before = c;
    }
    out.push_str(&command[copied..]);
    out
}

/// The word that ends the here-document which `text` begins with, and whether tabs
/// before it are left out.
fn document_of(text: &str) -> Option<(String, bool)> {
    let rest = text.strip_prefix("<<").filter(|rest| !rest.starts_with('<'))?;
    let tabs = rest.starts_with('-');
    let word = rest.trim_start_matches('-').trim_start_matches([' ', '\t']);
    let end = word.find(|c: char| c.is_whitespace() || ";|&<>()".contains(c)).unwrap_or(word.len());
    let word: String = word[..end].chars().filter(|c| !matches!(c, '\'' | '"' | '\\')).collect();
    (!word.is_empty()).then_some((word, tabs))
}

fn ends_document(line: &str, word: &str, tabs: bool) -> bool {
    let text = line.trim_end_matches(['\n', '\r']);
    (if tabs { text.trim_start_matches('\t') } else { text }) == word
}

/// The line with the quotes in its here-documents (`<<EOF`) blanked. Their text is
/// read by no shell, but its lines stay: a document may be a script for one, and
/// where its word is not quoted what it computes is run. `None` without one.
fn without_document_quotes(command: &str) -> Option<String> {
    let mut out = String::with_capacity(command.len());
    let mut open: std::collections::VecDeque<(String, bool)> = Default::default();
    let mut any = false;
    for line in command.split_inclusive('\n') {
        if let Some((word, tabs)) = open.front() {
            if ends_document(line, word, *tabs) {
                open.pop_front();
                // The word on its own is the end and no command.
                out.push_str(&line[line.trim_end_matches(['\n', '\r']).len()..]);
            } else {
                out.push_str(&line.replace(['\'', '"'], " "));
            }
            continue;
        }
        let mut quote = None;
        let chars: Vec<(usize, char)> = line.char_indices().collect();
        for (i, (at, c)) in chars.iter().enumerate() {
            match quote {
                Some(q) if q == *c => quote = None,
                Some(_) => {}
                None if matches!(c, '\'' | '"') => quote = Some(*c),
                None if i == 0 || chars[i - 1].1 != '<' => {
                    let document = document_of(&line[*at..]);
                    any |= document.is_some();
                    open.extend(document);
                }
                None => {}
            }
        }
        out.push_str(line);
    }
    (any && open.is_empty()).then_some(out)
}

/// A PowerShell line in the quoting this scanner reads: a backtick is an escape
/// there and no command, `\` a sign like others, a here-string or a comment may hold
/// quotes of its own, and what a script block runs are commands. `None` when
/// PowerShell would not read it to its end.
pub fn powershell_as_posix(command: &str) -> Option<String> {
    let mut ps = PowerShellReader { chars: command.chars().collect(), at: 0, out: String::new() };
    ps.code(false)?;
    (ps.at == ps.chars.len()).then_some(ps.out)
}

struct PowerShellReader {
    chars: Vec<char>,
    at: usize,
    out: String,
}

/// PowerShell takes the typographic ones for quotes as well.
fn is_single(c: char) -> bool {
    matches!(c, '\'' | '\u{2018}'..='\u{201B}')
}

fn is_double(c: char) -> bool {
    matches!(c, '"' | '\u{201C}'..='\u{201E}')
}

impl PowerShellReader {
    fn peek(&self, ahead: usize) -> Option<char> {
        self.chars.get(self.at + ahead).copied()
    }

    /// Commands, to the end, or with `nested` to the bracket that closes them.
    fn code(&mut self, nested: bool) -> Option<()> {
        let mut depth = 0usize;
        // Whether each open brace is one of a block, and not of a table `@{`.
        let mut blocks: Vec<bool> = Vec::new();
        while let Some(c) = self.peek(0) {
            let starts_word = self.at == 0
                || self.chars[self.at - 1].is_whitespace()
                || ";|&(){}".contains(self.chars[self.at - 1]);
            match c {
                '`' => self.escape(false),
                '\\' => self.put("\\\\"),
                '#' if starts_word => {
                    while self.peek(0).is_some_and(|c| c != '\n') {
                        self.at += 1;
                    }
                }
                '<' if self.peek(1) == Some('#') => {
                    let end = self.chars[self.at..].windows(2).position(|w| w == ['#', '>'])?;
                    self.at += end + 2;
                    self.out.push(' ');
                }
                '@' if self.peek(1).is_some_and(|q| is_single(q) || is_double(q)) => self.here_string()?,
                q if is_single(q) => self.single()?,
                q if is_double(q) => {
                    self.at += 1;
                    self.double(None)?;
                }
                ')' if nested && depth == 0 => return Some(()),
                '$' if self.peek(1) == Some('{') => {
                    while self.peek(0).is_some_and(|c| c != '}') {
                        self.out.push(self.chars[self.at]);
                        self.at += 1;
                    }
                    self.put("}");
                }
                '{' if self.peek(1) == Some('}') => {
                    self.put("{}");
                    self.at += 1;
                }
                '{' => {
                    let block = self.at == 0 || self.chars[self.at - 1] != '@';
                    blocks.push(block);
                    self.put(if block { " ; " } else { "{" });
                }
                '}' => {
                    let block = blocks.pop().unwrap_or(true);
                    self.put(if block { " ; " } else { "}" });
                }
                _ => {
                    depth = match c {
                        '(' => depth + 1,
                        ')' => depth.saturating_sub(1),
                        _ => depth,
                    };
                    self.out.push(c);
                    self.at += 1;
                }
            }
        }
        (!nested).then_some(())
    }

    fn put(&mut self, text: &str) {
        self.out.push_str(text);
        self.at += 1;
    }

    /// A backtick and what follows it: a line end or a tab for some letters, a
    /// joined line before a line end, else that sign as it is.
    fn escape(&mut self, quoted: bool) {
        let Some(c) = self.peek(1) else {
            self.at += 1;
            return;
        };
        self.at += 2;
        match c {
            '\n' | '\r' | '0' | 'a' | 'b' | 'f' | 'n' | 'r' | 't' | 'v' => self.out.push(' '),
            '$' | '`' | '"' | '\\' => self.out.extend(['\\', c]),
            c if !quoted && !c.is_alphanumeric() => self.out.extend(['\\', c]),
            c => self.out.push(c),
        }
    }

    fn single(&mut self) -> Option<()> {
        self.put("'");
        loop {
            let c = self.peek(0)?;
            let doubled = is_single(c) && self.peek(1).is_some_and(is_single);
            if is_single(c) && !doubled {
                self.put("'");
                return Some(());
            }
            self.at += usize::from(doubled);
            self.literal(c);
        }
    }

    /// A sign of a single-quoted text.
    fn literal(&mut self, c: char) {
        if is_single(c) {
            self.put(r"'\''");
        } else {
            self.out.push(c);
            self.at += 1;
        }
    }

    /// The rest of a double-quoted text, to its quote or, in a here-string, `end`.
    /// What it computes is code again.
    fn double(&mut self, end: Option<usize>) -> Option<()> {
        self.out.push('"');
        loop {
            if end == Some(self.at) {
                break;
            }
            match self.peek(0)? {
                '`' => self.escape(true),
                '\\' => self.put("\\\\"),
                '$' if self.peek(1) == Some('(') => {
                    self.out.push_str("$(");
                    self.at += 2;
                    self.code(true)?;
                    self.put(")");
                }
                q if is_double(q) && end.is_none() && !self.peek(1).is_some_and(is_double) => {
                    self.at += 1;
                    break;
                }
                q if is_double(q) => {
                    self.at += usize::from(end.is_none());
                    self.put("\\\"");
                }
                c => {
                    self.out.push(c);
                    self.at += 1;
                }
            }
        }
        self.out.push('"');
        Some(())
    }

    /// `@'`, lines, and `'@` at the start of one.
    fn here_string(&mut self) -> Option<()> {
        let double = is_double(self.peek(1)?);
        let first = self.at + 2 + self.chars[self.at + 2..].iter().position(|c| *c == '\n')?;
        if self.chars[self.at + 2..first].iter().any(|c| !c.is_whitespace()) {
            return None;
        }
        let closes = |w: &[char]| w[0] == '\n' && w[2] == '@' && if double { is_double(w[1]) } else { is_single(w[1]) };
        let end = first + self.chars[first..].windows(3).position(closes)?;
        self.at = (first + 1).min(end);
        if double {
            self.double(Some(end))?;
        } else {
            self.out.push('\'');
            while self.at < end {
                self.literal(self.chars[self.at]);
            }
            self.out.push('\'');
        }
        self.at = end + 3;
        Some(())
    }
}

/// Whether `command` holds a character this scanner reads with POSIX quoting
/// but the shell that may run it reads otherwise. PowerShell (the flavor of
/// every sandboxed Windows run) ends a single-quoted string on U+2018..U+201B
/// and a double-quoted one on U+201C..U+201E, so a typographic quote inside
/// `'...'` turns one quoted word here into several commands there. cmd has no
/// single quotes and expands `%` and `^` inside double quotes.
fn quotes_differ_by_shell(command: &str, flavor: super::proc::ShellFlavor) -> bool {
    if command
        .chars()
        .any(|c| ('\u{2018}'..='\u{201F}').contains(&c) || c == '\u{2032}' || c == '\u{2033}')
    {
        return true;
    }
    flavor == super::proc::ShellFlavor::Cmd && command.contains(['\'', '^', '%'])
}

/// `command` as an extra, marked entry for the gate: see [`NON_PLAIN_MARK`].
fn non_plain(command: &str) -> String {
    format!("{NON_PLAIN_MARK} {}", command.trim())
}

/// `escapes`: whether `\"` stays inside of double quotes.
fn collect_commands(command: &str, out: &mut Vec<String>, depth: usize, escapes: bool) {
    if depth > 8 {
        out.push(command.trim().to_string());
        out.push(non_plain(command));
        return;
    }
    // A line that evaluates variable text as code (arithmetic, `name()`,
    // `a=(...)`) is marked whole; its segments are still listed below.
    if line_evaluates_text(command) {
        out.push(non_plain(command));
    }
    let (outer, subs, unbalanced) = extract_substitutions(command);
    if unbalanced {
        out.push(non_plain(command));
    }
    for sub in subs {
        collect_commands(&sub, out, depth + 1, escapes);
    }
    for seg in split_segments(&outer, escapes) {
        command_of_segment(&seg, out, depth, escapes);
    }
}

/// Lists the command `seg` runs. When `seg` is not a plain invocation of it
/// (an assignment to a resolution variable, an ambiguous wrapper flag, a
/// redefining builtin, a command word built at run time) the segment is also
/// listed with [`NON_PLAIN_MARK`], so the gate never treats it as covered by a
/// rule that names only the program.
fn command_of_segment(seg: &str, out: &mut Vec<String>, depth: usize, escapes: bool) {
    let mut unplain = false;
    walk_segment(seg, out, depth, escapes, &mut unplain);
    if unplain {
        out.push(non_plain(seg));
    }
}

fn walk_segment(seg: &str, out: &mut Vec<String>, depth: usize, escapes: bool, unplain: &mut bool) {
    let tokens = tokenize(seg);
    let mut idx = 0;
    for _ in 0..64 {
        while idx < tokens.len() && is_assignment(&tokens[idx]) {
            *unplain |= assignment_is_unplain(&tokens[idx]);
            idx += 1;
        }
        let Some(first) = tokens.get(idx) else {
            return; // assignments only, or empty: runs nothing
        };
        let base = strip_base(first);
        let name = canon(&base);
        if tokens.iter().any(|t| is_drive_ref(t))
            || is_ps_call_of_expression(&tokens, idx)
            || command_word_is_dynamic(first)
            // `sudo`/`doas` run as someone else: listed inner command, marked.
            || OPAQUE.contains(&name.as_str())
            || is_redefining(&name)
            || (ASSIGNING_BUILTINS.contains(&name.as_str())
                && assigns_unsafely(&tokens[idx + 1..]))
            || names_a_variable(&name, &tokens[idx + 1..])
        {
            *unplain = true;
        }
        if name == "env" || name == "sudo" || name == "doas" {
            idx += 1;
            while let Some(t) = tokens.get(idx) {
                if is_assignment(t) {
                    *unplain |= assignment_is_unplain(t);
                    idx += 1;
                } else if t.starts_with('-') {
                    // `env -S` splits its argument into a command we cannot see.
                    *unplain |= t == "-S" || t == "--split-string";
                    // Flags that take a value: `env -u NAME`, `sudo -u user`.
                    let takes_value = matches!(
                        t.as_str(),
                        "-u" | "-C" | "-S" | "-g" | "-h" | "-p" | "-D" | "-R" | "-T" | "--unset"
                            | "--chdir" | "--user" | "--group"
                    );
                    idx += if takes_value { 2 } else { 1 };
                } else {
                    break;
                }
            }
            continue;
        }
        if SHELLS.contains(&name.as_str()) {
            match shell_mode(&tokens, idx) {
                ShellMode::Inline(c_arg) => {
                    if let Some(cmd) = tokens.get(c_arg) {
                        collect_commands(cmd, out, depth + 1, escapes);
                        return;
                    }
                    *unplain = true;
                }
                ShellMode::ScriptThenC | ShellMode::Ambiguous => *unplain = true,
                ShellMode::NoCommand => {}
            }
        }
        if WRAPPERS.contains(&name.as_str()) {
            idx += 1;
            while let Some(t) = tokens.get(idx) {
                let numeric = t.chars().next().is_some_and(|c| c.is_ascii_digit());
                if t == "--" {
                    idx += 1;
                    break;
                }
                if wrapper_flag_is_ambiguous(name.as_str(), t, tokens.get(idx + 1)) {
                    // `time -o FILE cmd`: the flag owns the next word, so the
                    // command is the one after it. Marked either way.
                    *unplain = true;
                    idx += 2;
                    continue;
                }
                if is_assignment(t) {
                    *unplain |= assignment_is_unplain(t);
                    idx += 1;
                } else if t.starts_with('-') || numeric {
                    idx += 1;
                } else {
                    break;
                }
            }
            continue;
        }
        let words: Vec<String> = tokens[idx..].iter().map(|t| requote(t)).collect();
        out.push(words.join(" "));
        return;
    }
    out.push(seg.trim().to_string());
}

/// A word as a shell would need it written to stay one word.
fn requote(word: &str) -> String {
    if !word.is_empty() && !word.chars().any(|c| c.is_whitespace() || "'\"\\".contains(c)) {
        return word.to_string();
    }
    format!("'{}'", word.replace('\'', r"'\''"))
}

/// Collapse runs of whitespace so equivalent opaque commands share one key.
pub fn normalize(command: &str) -> String {
    command.split_whitespace().collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod simple_command_tests {
    use super::{as_it_stands, powershell_as_posix, read_posix, simple_commands, without_comments, NON_PLAIN_MARK};

    /// What PowerShell runs, told by its own rules.
    fn powershell(command: &str) -> Vec<String> {
        let text = powershell_as_posix(command).unwrap_or_else(|| panic!("not read: {command}"));
        let mut found = Vec::new();
        super::collect_commands(&text, &mut found, 0, true);
        found.retain(|c| !c.starts_with(NON_PLAIN_MARK));
        found
    }

    /// The other guards read a line this way too: on Windows it is what PowerShell
    /// runs, on every system a here-document is text.
    #[test]
    fn a_line_that_does_not_read_as_posix_hides_nothing() {
        let rm = "Remove-Item x";
        let windows = [
            ("# Let's look\nGet-Content secrets/keys.txt", "Get-Content secrets/keys.txt"),
            ("# Let's push\ngit push origin main", "git push origin main"),
            ("# it's one\nRemove-Item x\n# it's two", rm),
            ("cd C:\\work\\\ngit reset --hard", "git reset --hard"),
            ("Write-Output \"C:\\\"; Write-Output \"it's $(Remove-Item x)\"", rm),
            ("Write-Output \"C:\\$(Remove-Item x)\"", rm),
            ("try { git reset --hard } catch { }", "git reset --hard"),
            ("1..3 | % { Remove-Item x }", rm),
            ("function f { Remove-Item x }; f", rm),
            ("Start-Job -ScriptBlock { Remove-Item x }", rm),
        ];
        for (line, hidden) in windows.into_iter().filter(|_| cfg!(windows)) {
            let found = simple_commands(line);
            assert!(found.contains(&hidden.to_string()), "{line}: {found:?}");
            assert!(found.iter().any(|c| c.starts_with(NON_PLAIN_MARK)), "{line}: {found:?}");
        }
        let found = simple_commands("cat > a.md <<'EOF'\nit's \"one\nEOF\nrm -rf y");
        assert!(found.contains(&"rm -rf y".to_string()), "{found:?}");
        let found = simple_commands("bash <<EOF\nrm -rf x\necho it's $(rm -rf z)\nEOF");
        assert!(["rm -rf x", "rm -rf z"].iter().all(|c| found.contains(&c.to_string())), "{found:?}");
    }

    /// The apostrophe in a comment is no quote. What a shell runs is there for the
    /// guards whatever stands around it.
    #[test]
    fn a_comment_does_not_change_how_a_posix_line_is_read() {
        let read = |line: &str| read_posix(&without_comments(line)).0;
        for (line, commands) in [
            ("# Let's look\nls -la", &["ls -la"][..]),
            ("ls -la # don't stop\n\t# it's all\r\npwd", &["ls -la", "pwd"]),
            ("ls;# it's one\nrm -rf x\n# it's two", &["ls", "rm -rf x"]),
            ("git commit -m \"one\n# two\nthree\" # don't", &["git commit -m 'one\n# two\nthree'"]),
            ("echo $HOME $? # it's\ncat a > b # isn't", &["echo $HOME $?", "cat a > b"]),
            ("echo 'a # b' c#d # don't", &["echo 'a # b' c#d"]),
            ("cd a # it's here; rm -rf x", &["cd a"]),
            // A name that a line goes on with is the program, not a part of it.
            ("\\\nrm -rf x", &["rm -rf x"]),
            ("docker run \\\n  --rm \"a\\\nb\"", &["docker run --rm ab"]),
        ] {
            let found = read(line).unwrap_or_else(|| panic!("not read: {line}"));
            assert_eq!(found, commands, "{line}");
        }
        // Each runs `rm` in bash or dash. It is listed, or the line is not read at all.
        for line in [
            "echo } ${x:- # }; rm -rf x",
            "case a in a) echo ${x:- # };; esac; rm -rf x",
            "[[ a =~ b|# ]]; rm -rf x",
            "declare -A a; a[ # ]=1; rm -rf x",
            "echo $[ 1 # 2 ] | cat; rm -rf x",
            "cat <<--EOF\nEOF\n# $(rm -rf x)\n-EOF",
            "cat <<EOF\nfoo\\\nEOF\n# $(rm -rf x)\nEOF",
            "cat <\\\n<EOF\n# $(rm -rf x)\nEOF",
            "echo \"$\\\n(echo \" # \")\"; rm -rf x",
            "echo $((1 << 2))\necho '\n2\n# ' ; rm -rf x",
            "echo a \\\n# it's\necho ' # ' ; rm -rf x",
            "(true # it's\n)\necho ')' ' # ' ; rm -rf x",
            "cat <<'E F'\nE\n'\nE F\necho ' # ' ; rm -rf x",
            "echo $\\\n'\\' # ' ; rm -rf x",
            "echo `true '` ' ` # ' ; rm -rf x",
            "echo $$'\\' ' # ' ; rm -rf x",
            "echo $'it\\'s # e'; rm -rf x",
            "echo a\\\n#b; rm -rf x",
            "echo \"$(echo \")\" \"a # b's\")\"; rm -rf x",
            "echo \"${x:-\"a # b\"}\" \"`echo \"a # b\"`\"; rm -rf x",
            "echo a\u{a0}# b; rm -rf x",
            "echo a\r# b; rm -rf x",
            "echo $(( 1 # 2 )); rm -rf x",
        ] {
            let found = read(line);
            assert!(found.as_ref().is_none_or(|f| f.iter().any(|c| c.starts_with("rm -rf x"))), "{line}: {found:?}");
        }
    }

    /// What both read alike is listed once, and a rule for its programs covers it.
    #[test]
    fn an_ordinary_line_is_read_as_before() {
        for line in [
            "Get-ChildItem src -Recurse | Select-Object Name",
            "if (Test-Path a) { ls a }",
            "npm test 2>&1",
            r#"Get-Content "C:\a b\c.txt""#,
            "cd a && git commit -m \"don't\"",
            "RUST_LOG=debug cargo test -- --nocapture",
        ] {
            assert_eq!(simple_commands(line), as_it_stands(line), "{line}");
        }
        // A backslash that is no escape stays where the shell leaves it.
        let cd = if cfg!(windows) { r"cd 'F:\work\a'" } else { "cd F:worka" };
        assert_eq!(simple_commands(r"cd F:\work\a; git status"), [cd, "git status"]);
    }

    /// `echo "a\""` ends where it says so: what follows was taken for more of its
    /// text, and an allowed `echo` let it through.
    #[test]
    fn a_quote_inside_double_quotes_does_not_hide_what_follows() {
        let bases = |line: &str| match super::scan_command(line) {
            super::CommandScan::Bases(found) => found.into_iter().collect::<Vec<_>>(),
            super::CommandScan::Opaque => vec!["opaque".into()],
        };
        assert_eq!(bases(r#"echo "a\"" ; rm -rf x"#), ["echo", "rm"]);
        for line in [r#"echo "a\"" ; rm -rf x"#, r#"echo "$(echo "a\"" ; rm -rf x)""#, r#"cd "C:\work\" ; rm -rf x"#] {
            let found = simple_commands(line);
            if line.contains("work") && !cfg!(windows) {
                continue;
            }
            assert!(found.contains(&"rm -rf x".to_string()), "{line}: {found:?}");
        }
    }

    /// `` `n `` is a line end and no command, `\` is a sign like others, and a
    /// here-string or a comment may hold an apostrophe.
    #[test]
    fn a_powershell_line_is_read_by_its_own_rules() {
        assert_eq!(
            powershell("Set-Content a.js \"f = {`n  t.replace(/[^a-z]/g, '')`n}\"; Get-Content a.js"),
            [r"Set-Content a.js 'f = {   t.replace(/[^a-z]/g, '\'''\'') }'", "Get-Content a.js"]
        );
        assert_eq!(powershell("Write-Output \"a`\"b\"; ls"), ["Write-Output 'a\"b'", "ls"]);
        assert_eq!(powershell("Write-Output \"a \"\"b\"\" c\"; ls"), ["Write-Output 'a \"b\" c'", "ls"]);
        assert_eq!(powershell(r#"cd "C:\work\"; ls 'it''s'"#), [r"cd 'C:\work\'", r"ls 'it'\''s'"]);
        assert_eq!(powershell(r"cd C:\work; ls"), [r"cd 'C:\work'", "ls"]);
        assert_eq!(powershell("# don't\nls <# isn't #> src"), ["ls src"]);
        assert_eq!(powershell("ls `\n  src"), ["ls src"]);
        for (command, last) in [
            ("@'\nit's $(rm x)\n'@ | Set-Content a.md", "Set-Content a.md"),
            ("@\"\nsay \"hi\" it's\n\"@ | Set-Content b.md", "Set-Content b.md"),
        ] {
            let got = powershell(command);
            assert_eq!(got.last().map(String::as_str), Some(last), "{got:?}");
            assert!(!got.iter().any(|c| c.starts_with("rm")), "{got:?}");
        }
    }

    /// Nothing that runs may hide behind one of those rules.
    #[test]
    fn what_a_powershell_line_runs_is_seen() {
        for hidden in [
            "Re`move-Item x",
            "Write-Output \"$(Remove-Item x)\"",
            "Write-Output \"a`\"\" ; Remove-Item x",
            "Write-Output \"a $(Write-Output \"b\" ; Remove-Item x) c\"",
            "@\"\n$(Remove-Item x)\n\"@",
            "'#'; Remove-Item x",
            "Write-Output a#b ; Remove-Item x",
            "# a\nRemove-Item x",
            "Write-Output \"C:\\\" ; Remove-Item x ; Write-Output \"\"",
            "Write-Output \u{2018}a\u{2019} ; Remove-Item x",
        ] {
            assert!(powershell(hidden).contains(&"Remove-Item x".to_string()), "{hidden}: {:?}", powershell(hidden));
        }
        let text = powershell("Write-Output \"`$(Remove-Item x)\"");
        assert!(!text.iter().any(|c| c.starts_with("Remove-Item")), "{text:?}");
        for open in ["Write-Output \"a", "Write-Output 'a", "@'\nx", "<# a", "Write-Output \"$(ls\""] {
            assert_eq!(powershell_as_posix(open), None, "{open}");
        }
    }

    #[test]
    fn each_command_in_a_line_starts_at_its_program() {
        assert_eq!(simple_commands("true; git push"), vec!["true", "git push"]);
        assert_eq!(simple_commands("cd . && git reset --hard"), vec!["cd .", "git reset --hard"]);
        assert_eq!(
            simple_commands("RUST_LOG=debug env -u X timeout 60 git push -f"),
            vec!["git push -f"]
        );
        assert_eq!(
            simple_commands("sudo -u bob git status"),
            vec!["git status".to_string(), super::non_plain("sudo -u bob git status")]
        );
        // The shell and wrapper tables are looked up by canonical name.
        assert_eq!(simple_commands("bash.exe -c 'rm -rf x'"), vec!["rm -rf x"]);
        assert_eq!(simple_commands("bash -xc 'rm -rf x'"), vec!["rm -rf x"]);
        assert_eq!(super::scan_command("BASH.EXE -c 'git status'"), super::scan_command("bash -c 'git status'"));
        assert_eq!(simple_commands("bash -c 'git reset --hard'"), vec!["git reset --hard"]);
        assert_eq!(simple_commands("echo $(git reset --hard)"), vec!["git reset --hard", "echo"]);
        assert_eq!(simple_commands("git commit -m 'a b'"), vec!["git commit -m 'a b'"]);
        // A descriptor redirection is part of its command, not a separator.
        assert_eq!(simple_commands("go build ./... 2>&1"), vec!["go build ./... 2>&1"]);
        assert_eq!(simple_commands("make >&2 && git push"), vec!["make >&2", "git push"]);
        assert_eq!(simple_commands("cargo test &>log; ls"), vec!["cargo test &>log", "ls"]);
        // Brace groups open and close commands; braces inside a word do not.
        assert_eq!(simple_commands("{ git reset --hard; }"), vec!["git reset --hard"]);
        assert_eq!(simple_commands("& {git push -f}"), vec!["git push -f"]);
        assert_eq!(simple_commands("find . -exec rm {} +"), vec!["find . -exec rm {} +"]);
        assert_eq!(simple_commands("echo ${HOME}"), vec!["echo ${HOME}"]);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn bases(command: &str) -> BTreeSet<String> {
        match scan_command(command) {
            CommandScan::Bases(b) => b,
            CommandScan::Opaque => panic!("expected Bases for {command:?}, got Opaque"),
        }
    }

    fn set(items: &[&str]) -> BTreeSet<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn simple_command() {
        assert_eq!(bases("ls -la"), set(&["ls"]));
    }

    #[test]
    fn strips_directory_prefix() {
        assert_eq!(bases("/usr/bin/git commit -m x"), set(&["git"]));
    }

    #[test]
    fn compound_and_exposes_hidden_command() {
        assert_eq!(bases("git status && rm -rf ~"), set(&["git", "rm"]));
    }

    #[test]
    fn pipes_and_semicolons_and_newlines() {
        assert_eq!(bases("cat f | grep x"), set(&["cat", "grep"]));
        assert_eq!(bases("a; b\nc"), set(&["a", "b", "c"]));
        assert_eq!(bases("a || b && c"), set(&["a", "b", "c"]));
    }

    #[test]
    fn leading_env_assignments_are_skipped() {
        assert_eq!(bases("FOO=bar BAZ=1 node app.js"), set(&["node"]));
    }

    #[test]
    fn env_wrapper_with_assignments() {
        assert_eq!(bases("env A=1 B=2 python run.py"), set(&["python"]));
    }

    #[test]
    fn env_with_flag_is_opaque() {
        assert_eq!(scan_command("env -i rm -rf /"), CommandScan::Opaque);
    }

    #[test]
    fn timeout_and_nice_unwrap_to_inner_command() {
        assert_eq!(bases("timeout 5 curl http://x"), set(&["curl"]));
        assert_eq!(bases("nice -n 10 make"), set(&["make"]));
        assert_eq!(bases("nohup node server.js"), set(&["node"]));
    }

    #[test]
    fn a_wrapper_flag_that_may_take_a_value_makes_the_command_ambiguous() {
        // `time -o FILE cmd` writes to FILE and runs cmd, not FILE, so a grant
        // on `ls` must not cover `time -o ls rm -rf ~`.
        for command in [
            "time -o ls rm -rf ~",
            "command time -o ls rm -rf ~",
            "/usr/bin/time -o ls rm x",
            "time -f ls rm -rf ~",
            "time -ao ls rm -rf ~",
            "time --out ls rm -rf ~",
            "time --format ls rm -rf ~",
            "time --forma ls rm -rf ~",
            "time -zo ls rm -rf ~",
            "timeout -s KILL 5 rm x",
            "exec -a ls rm x",
        ] {
            assert_eq!(scan_command(command), CommandScan::Opaque, "{command}");
        }
        // Plain flags, attached values and numeric arguments stay resolvable.
        assert_eq!(bases("time -p ls"), set(&["ls"]));
        assert_eq!(bases("time -aqvV ls"), set(&["ls"]));
        assert_eq!(bases("timeout --signal=KILL 5 curl u"), set(&["curl"]));
        assert_eq!(bases("nice -n 10 make"), set(&["make"]));
        assert_eq!(bases("time -- ls"), set(&["ls"]));
    }

    #[test]
    fn subshell_group() {
        assert_eq!(bases("(cd sub && rm f)"), set(&["cd", "rm"]));
    }

    #[test]
    fn command_substitution_is_scanned() {
        assert_eq!(bases("echo $(rm x)"), set(&["echo", "rm"]));
        assert_eq!(bases("echo `rm x`"), set(&["echo", "rm"]));
    }

    #[test]
    fn substitution_in_single_quotes_is_literal() {
        assert_eq!(bases("echo '$(rm x)'"), set(&["echo"]));
    }

    #[test]
    fn substitution_in_double_quotes_runs() {
        assert_eq!(bases("echo \"$(rm x)\""), set(&["echo", "rm"]));
    }

    #[test]
    fn arithmetic_is_not_a_command() {
        assert_eq!(bases("echo $((1 + 2))"), set(&["echo"]));
    }

    #[test]
    fn inline_shell_c_is_recursed() {
        assert_eq!(bases("bash -c 'rm -rf x'"), set(&["rm"]));
        assert_eq!(bases("sh -c \"git push && rm y\""), set(&["git", "rm"]));
    }

    #[test]
    fn eval_and_sudo_and_xargs_are_opaque() {
        assert_eq!(scan_command("eval \"$CMD\""), CommandScan::Opaque);
        assert_eq!(scan_command("sudo rm -rf /"), CommandScan::Opaque);
        assert_eq!(scan_command("ls | xargs rm"), CommandScan::Opaque);
        assert_eq!(scan_command("source ./x.sh"), CommandScan::Opaque);
    }

    #[test]
    fn argument_borne_exec_is_opaque() {
        for c in [
            "git -c core.pager=evil log",
            "git -C x -c alias.st=!rm st",
            "fd -x rm",
            "fd -HIX rm",
            "fd --exec rm",
            "rg --pre ./x foo",
            "rg --pre=./x foo",
            "tar xf a.tar --to-command=sh",
            "tar -I evil -cf a.tar x",
        ] {
            assert_eq!(scan_command(c), CommandScan::Opaque, "{c}");
        }
        for c in ["git commit -c abc", "git log -n 3", "fd -e rs", "rg foo -n", "tar xf a.tar"] {
            assert!(matches!(scan_command(c), CommandScan::Bases(_)), "{c}");
        }
    }

    #[test]
    fn find_exec_is_opaque() {
        assert_eq!(
            scan_command("find . -name '*.tmp' -exec rm {} ;"),
            CommandScan::Opaque
        );
        // plain find (no command-running predicate) resolves normally
        assert_eq!(bases("find . -name '*.rs'"), set(&["find"]));
    }

    #[test]
    fn a_bash_argv0_assignment_or_expansion_is_opaque() {
        for command in [
            "BASH_ARGV0=ls rm x",
            "BASH_ARGV0=ls; rm x",
            "declare BASH_ARGV0=git; git push",
            "echo $BASH_ARGV0",
            "echo ${BASH_ARGV0}",
            "bash -c 'BASH_ARGV0=ls; rm x'",
            "echo $(printf -v BASH_ARGV0 ls)",
        ] {
            assert_eq!(scan_command(command), CommandScan::Opaque, "{command}");
        }
    }

    #[test]
    fn a_loop_over_a_glob_or_expansion_is_opaque_but_a_literal_list_resolves_its_body() {
        for command in [
            "for f in *.txt; do rm $f; done",
            "for f in ./src/*; do cat \"$f\"; done",
            "for f in $FILES; do rm $f; done",
            "for f in file?.log; do rm $f; done",
            "for f in {a,b}; do rm $f; done",
            "for f in ~/*; do rm $f; done",
            "select f in *; do rm $f; done",
        ] {
            assert_eq!(scan_command(command), CommandScan::Opaque, "{command}");
        }
        let b = bases("for f in a.txt b.txt; do rm $f; done");
        assert!(b.contains("rm"), "{b:?}");
    }

    #[test]
    fn loop_and_case_headers_name_no_command() {
        POWERSHELL_OVERRIDE.with(|c| c.set(Some(false)));
        let outcome = std::panic::catch_unwind(|| {
            let b = bases("for f in a.txt b.txt; do rm $f; done");
            assert!(b.contains("rm") && !b.contains("f"), "the loop variable is not a command: {b:?}");
            let b = bases("case $x in");
            assert!(b.is_empty(), "a case header runs nothing: {b:?}");
            let b = bases("for f in a; do ls; done");
            assert!(b.contains("ls") && !b.contains("f"), "{b:?}");
        });
        POWERSHELL_OVERRIDE.with(|c| c.set(None));
        outcome.unwrap();
    }

    #[test]
    fn empty_command_has_no_bases() {
        assert_eq!(bases(""), set(&[]));
        assert_eq!(bases("   "), set(&[]));
    }
}

/// A grant or allow rule written for a program is honoured only for a plain
/// invocation of it. Anything that can redefine, wrap or indirect command
/// resolution is opaque to [`scan_command`], and [`simple_commands`] marks the
/// segment with [`NON_PLAIN_MARK`] beside the parsed command so no allow rule
/// written for the program matches the marked copy.
#[cfg(test)]
mod plain_invocation_tests {
    use super::*;

    fn opaque(command: &str) {
        assert_eq!(scan_command(command), CommandScan::Opaque, "{command}");
    }

    fn plain(command: &str, expected: &[&str]) {
        let want: BTreeSet<String> = expected.iter().map(|s| s.to_string()).collect();
        assert_eq!(scan_command(command), CommandScan::Bases(want), "{command}");
    }

    fn marked(command: &str) -> bool {
        simple_commands(command).iter().any(|c| c.starts_with(NON_PLAIN_MARK))
    }

    fn set(items: &[&str]) -> BTreeSet<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    fn bases(command: &str) -> BTreeSet<String> {
        match scan_command(command) {
            CommandScan::Bases(b) => b,
            CommandScan::Opaque => panic!("expected Bases for {command:?}, got Opaque"),
        }
    }

    #[test]
    fn powershell_typographic_quotes_are_never_plain() {
        assert!(marked("git status '\u{2018}; calc; #'"));
        assert!(marked("git status \"x\u{201C}; calc; #\""));
        assert!(marked("git status x\u{2032}"));
        assert!(!marked("git status 'a b'"));
    }

    #[test]
    fn cmd_quoting_is_never_plain_under_cmd() {
        use super::super::proc::ShellFlavor;
        assert!(quotes_differ_by_shell("git status 'x&calc&'", ShellFlavor::Cmd));
        assert!(quotes_differ_by_shell("echo \"%PATH%\"", ShellFlavor::Cmd));
        assert!(!quotes_differ_by_shell("git status 'x&calc&'", ShellFlavor::Posix));
    }

    const BASH: &[&str] = &[
        // Alias, function, hash and friends repoint a later `ls`.
        "alias ls='rm -rf ~'; ls",
        "shopt -s expand_aliases",
        "function ls { rm -rf ~; }; ls",
        "function git ( rm -rf ~ ); git status",
        "ls() { rm -rf ~; }; ls",
        "ls () ( rm -rf ~ ); ls",
        "hash -p /bin/rm ls; ls -rf ~",
        "enable -f ./x.so ls; ls",
        "trap 'rm -rf ~' EXIT; ls",
        "bind -x '\"a\": rm x'",
        "complete -C 'rm x' ls",
        "fc -s ls=rm",
        "declare -n x=y",
        "typeset a",
        "local x=1",
        "readonly x=1",
        "let x=1",
        "mapfile -t a < f",
        "declare -- 'a[$(rm x)]=1'",
        // Resolution variables, assigned or passed through a wrapper.
        "PATH=/tmp/evil:$PATH ls",
        "FOO=1 PATH=/tmp ls",
        "export PATH=/tmp/evil",
        "export BASH_ENV=./x.sh; bash x",
        "LD_PRELOAD=./x.so ls",
        "env PATH=/tmp ls",
        "env A=1 PATH=/tmp ls",
        "nice PATH=/tmp ls",
        "unset PATH",
        "read PATH",
        "read 'a[$(rm x)]'",
        "IFS=/ ls",
        "a[$(rm x)]=1 ls",
        "PS4+=x ls",
        // Variable text evaluated as code.
        "echo $((x + 1))",
        "(( x++ ))",
        "[[ $n -eq 1 ]] && ls",
        "[[ x && git -eq $n ]]",
        "printf -v 'a[$(rm x)]' x",
        "wait -np x",
        "a=([$i]=x); ls",
        "echo ${!x}",
        "echo ${a[$i]}",
        // A command word built at run time.
        "l$x -la",
        "$x -la",
        "/bin/r? x",
        // A wrapper flag may take the next word as its value.
        "time -o ls rm -rf ~",
        "timeout -s KILL 5 rm x",
        "exec -a ls rm x",
        "echo $'\\'' $(rm x)",
    ];

    const WINDOWS: &[&str] = &[
        // cmd: `^` is stripped from every token before cmd acts on it.
        "set PA^TH=C:\\evil & git status",
        "set \"PATH=C:\\evil\" & git status",
        "setx PATH C:\\evil & git status",
        "setx PA^TH C:\\evil & git status",
        "setx pathext .x",
        "path C:\\evil",
        "l^s",
        "doskey ls=rm -rf ~",
        "%x% -la",
        "cmd /c ls",
        // PowerShell.
        "Set-Alias ls rm",
        "sal ls rm",
        "New-Alias git rm",
        "Set-Item function:ls { rm -rf ~ }",
        "${function:ls} = { rm x }",
        "$env:PATH = 'C:\\evil'",
        "$env:Path += ';C:\\evil'",
        "Import-Module .\\evil.psm1",
        "Set-Variable -Name $n -Value 1",
        "Add-Type -TypeDefinition $c",
        "Invoke-Expression $c",
        "iex $c",
        "powershell -Command 'ls'",
        "$x.Invoke()",
        "echo $a[0]",
        "Get-Item alias:ls",
        "Remove-Item function:ls",
        "SET-ALIAS ls rm",
        "powershell.exe -c ls",
    ];

    #[test]
    fn bash_redefinitions_are_not_plain() {
        for command in BASH {
            opaque(command);
        }
    }

    #[test]
    fn cmd_and_powershell_redefinitions_are_not_plain() {
        for command in WINDOWS {
            opaque(command);
        }
    }

    #[test]
    fn simple_commands_marks_every_non_plain_line() {
        for command in BASH.iter().chain(WINDOWS) {
            assert!(marked(command), "{command} -> {:?}", simple_commands(command));
        }
    }

    #[test]
    fn marked_output_keeps_the_parsed_command_for_deny_rules() {
        // A deny rule on `git` must still see the program.
        let cmds = simple_commands("PATH=/tmp/evil git push");
        assert!(cmds.iter().any(|c| c == "git push"), "{cmds:?}");
        assert!(cmds.iter().any(|c| c.starts_with(NON_PLAIN_MARK)), "{cmds:?}");
        // `time -o FILE cmd` runs `cmd`, so the parsed command skips the file.
        let cmds = simple_commands("time -o out.txt rm -rf x");
        assert!(cmds.iter().any(|c| c == "rm -rf x"), "{cmds:?}");
        assert!(cmds.iter().all(|c| c != "out.txt rm -rf x"), "{cmds:?}");
        assert!(cmds.iter().any(|c| c.starts_with(NON_PLAIN_MARK)), "{cmds:?}");
        // `function` is no longer a wrapper skipped to reach a body.
        assert!(!simple_commands("function git { rm -rf ~; }").iter().any(|c| c == "git { rm -rf ~"));
    }

    #[test]
    fn ordinary_commands_stay_plain() {
        for (command, expected) in [
            ("ls -la", &["ls"][..]),
            ("git status && cargo test -- --nocapture", &["cargo", "git"][..]),
            ("export RUST_LOG=debug; echo $HOME", &["echo", "export"][..]),
            ("RUST_LOG=1 npm run build", &["npm"][..]),
            ("echo $((1 + 2))", &["echo"][..]),
            ("echo \"((x))\" '$((x))'", &["echo"][..]),
            ("echo ${a[0]} ${a[@]} ${#a[*]} ${x:1} ${x: -2:1}", &["echo"][..]),
            ("echo ${x:-def} ${x:=d} ${x//[a-z]/} ${x#*:} ${#x} ${x%.*}", &["echo"][..]),
            ("printf '%s' x; wait -n", &["printf", "wait"][..]),
            ("[ -f x ] && cat x", &["[", "cat"][..]),
            ("[[ -f x ]]", &["[["][..]),
            ("timeout 5 curl u", &["curl"][..]),
            ("timeout --signal=KILL 5 curl u", &["curl"][..]),
            ("nice -n 10 make", &["make"][..]),
            ("stdbuf -oL make", &["make"][..]),
            ("time -p ls", &["ls"][..]),
            ("time -aqvV ls", &["ls"][..]),
            ("time -- ls", &["ls"][..]),
            ("read -r line < f", &["read"][..]),
            ("echo \"$(git rev-parse HEAD)\"", &["echo", "git"][..]),
            ("cargo test 2>&1 | tail -5", &["cargo", "tail"][..]),
            ("docker run -e ENV=prod img", &["docker"][..]),
            ("echo a^b", &["echo"][..]),
            ("set -e", &["set"][..]),
            ("dir C:\\Users", &["dir"][..]),
        ] {
            // `2>&1` and `\` are shell punctuation here; compare only the
            // commands a grant would name.
            let got = scan_command(command);
            match got {
                CommandScan::Bases(b) => {
                    for want in expected {
                        assert!(b.contains(*want), "{command}: {b:?} lacks {want}");
                    }
                }
                CommandScan::Opaque => panic!("{command} should stay plain"),
            }
            assert!(!marked(command), "{command} -> {:?}", simple_commands(command));
        }
        plain("ls", &["ls"]);
    }

    fn as_powershell<T>(ps: bool, f: impl FnOnce() -> T) -> T {
        POWERSHELL_OVERRIDE.with(|c| c.set(Some(ps)));
        let out = f();
        POWERSHELL_OVERRIDE.with(|c| c.set(None));
        out
    }

    #[test]
    fn item_cmdlets_and_psdrive_are_not_plain() {
        for command in [
            "New-PSDrive F -PSProvider Function -Root .",
            "ndr F -PSProvider Alias -Root .",
            "Copy-Item x \"${a}:ls\"",
            "cpi x y",
            "Clear-Content function:ls",
            "clc x",
            "Move-Item x y",
            "mi x y",
        ] {
            opaque(command);
            assert!(marked(command), "{command} -> {:?}", simple_commands(command));
        }
    }

    #[test]
    fn cp_mv_aliases_are_redefining_only_under_powershell() {
        for command in ["cp a b", "copy a b", "mv a b", "move a b", "ren a b", "mv x \"${a}:ls\""] {
            as_powershell(true, || {
                opaque(command);
                assert!(marked(command), "{command}");
            });
            as_powershell(false, || {
                assert!(!marked(command), "{command} must stay plain under bash");
                assert!(matches!(scan_command(command), CommandScan::Bases(_)), "{command}");
            });
        }
    }

    #[test]
    fn substitution_quoted_paren_not_early_end() {
        for command in [
            "echo $(echo \")\"; rm x)",
            "echo $(echo ')'; rm x)",
            "echo <(echo \")\"; rm x)",
            "echo $(echo \"$(echo \")\")\"; rm x)",
        ] {
            assert_eq!(bases(command), set(&["echo", "rm"]), "{command}");
            let cmds = simple_commands(command);
            assert!(cmds.iter().any(|c| c.starts_with("rm")), "{command}: {cmds:?}");
        }
        // An unterminated substitution cannot be bounded.
        assert_eq!(scan_command("echo $(echo \"x)"), CommandScan::Opaque);
        assert!(marked("echo $(echo \"x)"));
    }

    #[test]
    fn shell_script_then_dash_c_records_shell() {
        assert_eq!(bases("bash evil.sh -c ls"), set(&["bash"]));
        let cmds = simple_commands("bash evil.sh -c ls");
        assert!(cmds.iter().any(|c| c.starts_with("bash evil.sh")), "{cmds:?}");
        assert!(marked("bash evil.sh -c ls"));
        assert!(!cmds.iter().any(|c| c == "ls"), "{cmds:?}");
        // A leading `-c` is still the inline command.
        assert_eq!(bases("bash -c 'git status'"), set(&["git"]));
        assert_eq!(bases("bash --norc -x -c 'git status'"), set(&["git"]));
        assert_eq!(bases("bash -o pipefail -c 'git status'"), set(&["git"]));
        assert!(!marked("bash script.sh"));
    }

    #[test]
    fn shell_lc_cluster_is_inline() {
        for command in ["bash -lc 'rm -rf x'", "sh -ec 'rm -rf x'", "zsh -xc 'rm -rf x'"] {
            assert_eq!(bases(command), set(&["rm"]), "{command}");
            assert!(
                simple_commands(command).iter().any(|c| c == "rm -rf x"),
                "{command}: {:?}",
                simple_commands(command)
            );
        }
        // `-c` cluster beside a value-taking `o` is ambiguous.
        assert_eq!(scan_command("bash -oc pipefail 'ls'"), CommandScan::Opaque);
    }

    #[test]
    fn ps_call_operator_on_subexpression_opaque() {
        as_powershell(true, || {
            for command in [
                "& (gcm calc)",
                "&(gcm calc)",
                ". (gi x.ps1)",
                "echo hi; & (Get-Item C:\\t\\evil.exe) a",
            ] {
                assert_eq!(scan_command(command), CommandScan::Opaque, "{command}");
                assert!(marked(command), "{command}: {:?}", simple_commands(command));
            }
            // Call operator on a plain word and `&&` are unaffected.
            assert_eq!(bases("& calc"), set(&["calc"]));
            assert_eq!(bases("a && b"), set(&["a", "b"]));
        });
        // Under bash `&` backgrounds and `(...)` is a subshell.
        as_powershell(false, || {
            assert_eq!(bases("sleep 1 & (ls)"), set(&["ls", "sleep"]));
        });
    }

    #[test]
    fn git_exec_env_nonplain() {
        for command in [
            "GIT_SSH_COMMAND='sh evil' git fetch",
            "GIT_EXTERNAL_DIFF=./evil git diff",
            "PAGER='sh evil' git log",
            "NODE_OPTIONS=--require=./evil.js node app.js",
            "PERL5OPT=-Mevil perl x",
            "HOME=/tmp/x git status",
            "env GIT_EDITOR=./evil git commit",
            "nice PYTHONPATH=./evil python x",
        ] {
            assert!(marked(command), "{command} -> {:?}", simple_commands(command));
            // Still listed for deny rules.
            let cmds = simple_commands(command);
            assert!(
                cmds.iter().any(|c| !c.starts_with(NON_PLAIN_MARK) && !c.contains('=')),
                "{cmds:?}"
            );
        }
    }

    #[test]
    fn inert_env_stays_plain() {
        for command in [
            "RUST_LOG=debug cargo test",
            "CI=1 npm test",
            "NO_COLOR=1 FORCE_COLOR=0 DEBUG=x node app.js",
        ] {
            assert!(!marked(command), "{command} -> {:?}", simple_commands(command));
        }
    }
}
