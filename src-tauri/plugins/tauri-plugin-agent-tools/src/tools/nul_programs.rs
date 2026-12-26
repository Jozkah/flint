//! Programs known to open Windows' null device themselves.
//!
//! On a machine whose `\Device\Null` refuses AppContainers (see
//! [`super::appcontainer::null_device_admits_sandbox`]), a program that opens
//! NUL on its own -- Go's toolchain, git, ripgrep -- fails inside the sandbox whatever
//! the command says. Running it only to watch it fail wastes the call and can
//! half-run a `&&` chain, so a sandboxed `bash` command naming one of them is
//! not run at all: it is answered with the same null-device refusal a failed
//! run would get, which offers the user to run it outside the sandbox.
//!
//! The list is [`DEFAULT_NUL_PROGRAMS`] plus whatever a project adds with
//! `[tools].nul_programs` in its agent.toml.

use std::ops::Range;
use std::path::PathBuf;

/// Programs that open NUL themselves on every run.
pub const DEFAULT_NUL_PROGRAMS: &[&str] = &["go", "git", "rg"];

/// The first program in `command` that is known to open NUL, as named in
/// the list (lowercase, no directory or extension). Every segment of a chain
/// (`&&`, `||`, `;`, `|`, `&`, a newline) counts, leading `NAME=value`
/// assignments and an `env` prefix are skipped, and a quoted path such as
/// `"C:\Go\bin\go.exe"` is reduced to its program name.
pub fn opens_null_device(command: &str, extra: &[String]) -> Option<String> {
    segments(command).into_iter().find_map(|segment| {
        let program = program_of(&segment)?;
        let listed = DEFAULT_NUL_PROGRAMS.iter().any(|p| *p == program)
            || extra.iter().any(|p| normalize(p) == program);
        listed.then_some(program)
    })
}

/// One step of a command that can be served without the sandbox's null device.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Piece {
    /// Run in the sandbox as written.
    Shell(String),
    /// A read-only `git` call: run by the host's git (the `git` tool's path),
    /// which asks nothing because it only reads.
    Git {
        args: Vec<String>,
        /// The folder that `cd <dir>` and `git -C <dir>` name, as written. The
        /// caller checks it like the `git` tool's `cwd` before anything runs there.
        dir: Option<String>,
        /// What reads its output.
        pipe: Option<Pipe>,
    },
}

/// The rest of `git ... | Select-Object -First 5`, for a shell in the sandbox.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Pipe {
    /// The `cd`s that came before, a line for each.
    pub moves: String,
    pub into: String,
}

/// Split a command that sequences its steps with `;` or newlines into pieces
/// when its only NUL-opening steps are plain read-only git calls
/// (`git status`, `git log --oneline -3`, `git diff | Select-Object -First 5`).
/// Such a command used to be refused up front so the user was asked to run it
/// outside the sandbox; it is pure reading, so the git steps go to the host's
/// git and the rest runs in the sandbox. A plain `cd` before one is followed.
/// `None` when any NUL-opening step is not such a call (a write, a remote, a
/// redirection, a substitution), or when what comes after one needs something
/// that only the shell before it has. That keeps the ask.
pub fn split_for_host_git(command: &str, extra: &[String]) -> Option<Vec<Piece>> {
    let mut split = Split { command, ..Default::default() };
    // Where the `cd`s so far lead to, `None` once the text does not tell.
    let mut folder = Some(PathBuf::new());
    for step in cut(command, false)? {
        let text = command[step.clone()].trim();
        if opens_null_device(text, extra).is_none() {
            match plain_move(text) {
                Some(to) => folder = folder.map(|f| f.join(to)),
                None if may_move(text) => folder = None,
                None => {}
            }
            if !text.is_empty() {
                split.open.push(step);
            }
            continue;
        }
        let goes_on = command[..step.start].trim_end().ends_with(['|', ',', '=', '+', '&'])
            || command[step.end..].trim_start_matches([';', '\n', '\r', ' ']).starts_with('|');
        if goes_on {
            return None;
        }
        let (args, named, into) = plain_git_read(text, extra)?;
        let mut dir = folder.clone()?;
        dir.extend(named);
        split.close()?;
        let pipe = match into {
            Some(into) if needs_earlier(&into, &split.earlier) => return None,
            into => into.map(|into| Pipe { moves: split.moves.clone(), into }),
        };
        let dir = (!dir.as_os_str().is_empty()).then(|| dir.to_string_lossy().into_owned());
        split.pieces.push(Piece::Git { args, dir, pipe });
    }
    split.close()?;
    split.pieces.iter().any(|p| matches!(p, Piece::Git { .. })).then_some(split.pieces)
}

#[derive(Default)]
struct Split<'a> {
    command: &'a str,
    pieces: Vec<Piece>,
    /// The shell steps since the last git step.
    open: Vec<Range<usize>>,
    /// What the shells before that ran.
    earlier: String,
    /// The `cd`s so far, for a shell that starts after a git step.
    moves: String,
}

impl Split<'_> {
    /// Make the open steps one piece, as they were written, unless they only move
    /// about. `None` when they need what an earlier shell had.
    fn close(&mut self) -> Option<()> {
        let steps = std::mem::take(&mut self.open);
        let texts: Vec<&str> = steps.iter().map(|s| self.command[s.clone()].trim()).collect();
        if texts.iter().any(|t| !only_moves(t) && !t.starts_with('#')) {
            let text = self.command[steps.first()?.start..steps.last()?.end].trim();
            if !self.pieces.is_empty() && needs_earlier(text, &self.earlier) {
                return None;
            }
            self.pieces.push(Piece::Shell(format!("{}{text}", self.moves)));
            self.earlier.push_str(text);
            self.earlier.push('\n');
        }
        for t in texts.iter().filter(|t| only_moves(t)) {
            // On a line of its own: a comment may end it.
            self.moves.push_str(t);
            self.moves.push('\n');
        }
        Some(())
    }
}

/// Where the steps of a PowerShell command stand: cut at `;` and line ends that
/// are outside quotes, brackets and comments. With `inner` at every sign that
/// starts a command, brackets and pipes included. `None` where that cannot be
/// told (a here-string, a bracket that stays open).
fn cut(command: &str, inner: bool) -> Option<Vec<Range<usize>>> {
    let mut out = Vec::new();
    let (mut from, mut depth, mut before) = (0, 0usize, '\n');
    let mut chars = command.char_indices().peekable();
    while let Some((at, c)) = chars.next() {
        match c {
            '`' => {
                chars.next();
            }
            '\'' | '"' => {
                if before == '@' {
                    return None;
                }
                loop {
                    let (_, q) = chars.next()?;
                    if q == c {
                        break;
                    }
                    if c == '"' && q == '`' {
                        chars.next();
                    } else if c == '"' && q == '$' && chars.peek().is_some_and(|(_, n)| *n == '(') {
                        return None;
                    }
                }
            }
            '#' if before == '<' => return None,
            '#' if before.is_whitespace() || matches!(before, ';' | '{' | '(' | '}' | ')') => {
                while chars.peek().is_some_and(|(_, n)| *n != '\n') {
                    chars.next();
                }
            }
            '{' | '(' => depth += 1,
            '}' | ')' => depth = depth.checked_sub(1)?,
            _ => {}
        }
        let ends = matches!(c, ';' | '\n' | '\r') && (inner || depth == 0)
            || inner && matches!(c, '|' | '&' | '{' | '}' | '(' | ')');
        if ends {
            out.push(from..at);
            from = at + 1;
        }
        before = c;
    }
    out.push(from..command.len());
    (depth == 0).then_some(out)
}

/// The words of one plain command, quotes removed, without what only sends its
/// errors away. `None` when a part of it is more than plain text.
fn plain_words(step: &str) -> Option<Vec<String>> {
    let mut out = Vec::new();
    let mut chars = step.trim().chars().peekable();
    while chars.peek().is_some() {
        while chars.next_if(|c| c.is_whitespace()).is_some() {}
        let (mut word, mut raw, mut odd) = (String::new(), String::new(), false);
        while let Some(c) = chars.next_if(|c| !c.is_whitespace()) {
            raw.push(c);
            if c != '\'' && c != '"' {
                odd |= "&|<>$`(){}".contains(c);
                word.push(c);
                continue;
            }
            loop {
                let q = chars.next()?;
                raw.push(q);
                if q == c {
                    break;
                }
                odd |= c == '"' && matches!(q, '$' | '`');
                word.push(q);
            }
        }
        if raw.starts_with('#') {
            break;
        }
        if raw.is_empty() || matches!(raw.as_str(), "2>&1" | "2>$null" | "2>/dev/null" | "2>nul") {
            continue;
        }
        if odd {
            return None;
        }
        out.push(word);
    }
    Some(out)
}

/// The folder a plain `cd <dir>` goes to.
fn plain_move(step: &str) -> Option<String> {
    let mut words = plain_words(step)?;
    let verb = words.first()?.to_ascii_lowercase();
    if !matches!(verb.as_str(), "cd" | "chdir" | "sl" | "set-location" | "pushd" | "push-location") {
        return None;
    }
    let literal = words.get(1).is_some_and(|w| w.eq_ignore_ascii_case("-literalpath"));
    if literal || words.get(1).is_some_and(|w| w.eq_ignore_ascii_case("-path")) {
        words.remove(1);
    }
    let [_, to] = words.as_slice() else { return None };
    // `cd F:` and `cd F:sub` go to where that drive was left last.
    let drive = to.as_bytes().get(1) == Some(&b':') && !matches!(to.as_bytes().get(2), Some(b'/' | b'\\'));
    let special = to.is_empty() || to.starts_with(['-', '+', '~']) || (!literal && to.contains(['*', '?', '[']));
    (!drive && !special).then(|| to.clone())
}

/// A step that only changes the folder, wherever it leads.
fn only_moves(step: &str) -> bool {
    plain_move(step).is_some() || matches!(step.to_ascii_lowercase().as_str(), "popd" | "pop-location")
}

/// Whether a step moves the shell or sets its environment anywhere in it.
fn may_move(step: &str) -> bool {
    cut(step, true).is_none_or(|parts| parts.into_iter().any(|p| changes_cwd_or_env(&step[p])))
}

/// A plain `git <read>`: its arguments, the folder of its `-C`, and what it is
/// piped into.
fn plain_git_read(step: &str, extra: &[String]) -> Option<(Vec<String>, Option<String>, Option<String>)> {
    let outside_quotes = |text: &str, wanted: &dyn Fn(usize, char) -> bool| {
        let mut quote = None;
        text.char_indices().find(|(at, c)| {
            match quote {
                Some(q) if q == *c => quote = None,
                None if matches!(c, '\'' | '"') => quote = Some(*c),
                _ => {}
            }
            quote.is_none() && wanted(*at, *c)
        })
    };
    let comment = |at: usize, c: char| c == '#' && step[..at].ends_with(char::is_whitespace);
    let step = outside_quotes(step, &comment).map_or(step, |(at, _)| step[..at].trim_end());
    let pipe = outside_quotes(step, &|_, c| c == '|');
    let (call, into) = match pipe {
        Some((at, _)) => (&step[..at], Some(step[at + 1..].trim().to_string())),
        None => (step, None),
    };
    if let Some(into) = &into {
        // A program in there that opens NUL would fail, and `&&` and `||` judge a
        // command that is no longer in the same line.
        let fits = !into.is_empty()
            && !into.starts_with('|')
            && !into.contains("||")
            && !into.contains(['&', '\n'])
            && cut(into, true)?.into_iter().all(|p| opens_null_device(&into[p], extra).is_none());
        if !fits {
            return None;
        }
    }
    let mut args = plain_words(call)?;
    if args.is_empty() || normalize(&args.remove(0)) != "git" || args.iter().any(|a| a.starts_with("--output")) {
        return None;
    }
    // `git -C <dir> status` is the same read, aimed at a folder.
    let named = if args.len() > 1 && args[0] == "-C" { args.drain(..2).nth(1) } else { None };
    if super::git_tool::path_pattern(&args).is_some() {
        return None;
    }
    let plan = super::git_tool::plan("git", &args).ok()?;
    let reads = plan.class == super::git_tool::GitClass::Read && plan.destructive.is_none() && !plan.reaches_remote;
    reads.then_some((args, named, into))
}

/// Whether `text`, run in a shell of its own, would miss something: a variable it
/// does not set, how a program before it ended, or what `earlier` steps defined,
/// switched or stopped.
fn needs_earlier(text: &str, earlier: &str) -> bool {
    const LASTING: &[&str] = &[
        "function", "filter", "class", "enum", "using", "import-module", "ipmo", "add-type", "set-alias",
        "new-alias", "sal", "nal", "set-variable", "new-variable", "sv", "nv", "set-strictmode",
        "set-psdebug", "new-psdrive", "trap", "exit", "return", "throw", "break", "continue", "alias", "eval",
        "start-job", "start-transcript", "register-objectevent",
    ];
    const SETTINGS: &[&str] =
        &["preference", "$global:", "$script:", "$psdefaultparametervalues", "outputencoding", "inputencoding"];
    let lower = earlier.to_ascii_lowercase();
    let lasts = cut(earlier, true).is_none_or(|parts| {
        parts.into_iter().any(|p| {
            let first = earlier[p.clone()].split_whitespace().next().unwrap_or_default().to_ascii_lowercase();
            LASTING.contains(&first.as_str()) || (changes_cwd_or_env(&earlier[p.clone()]) && !only_moves(earlier[p].trim()))
        })
    });
    lasts
        || SETTINGS.iter().any(|s| lower.contains(s))
        || variables(text).any(|(name, set)| !set && !matches!(name.as_str(), "?" | "lastexitcode"))
        || asks_how_it_ended(text)
}

/// Whether `text` asks how a program ended before it has started one itself.
fn asks_how_it_ended(text: &str) -> bool {
    for step in cut(text, false).unwrap_or_default() {
        let step = text[step].trim();
        if variables(step).any(|(name, _)| matches!(name.as_str(), "?" | "lastexitcode")) {
            return true;
        }
        if starts_a_program(step) {
            return false;
        }
    }
    false
}

/// Whether a step is a call of a program, and none of PowerShell's own.
fn starts_a_program(step: &str) -> bool {
    const VERBS: &[&str] = &[
        "add", "clear", "compare", "convertfrom", "convertto", "copy", "export", "foreach", "format", "get", "group",
        "import", "invoke", "join", "measure", "move", "new", "out", "pop", "push", "read", "remove", "rename",
        "resolve", "select", "set", "sort", "split", "start", "stop", "tee", "test", "wait", "where", "write",
    ];
    const OWN: &[&str] = &[
        "echo", "ls", "dir", "cat", "type", "cd", "pwd", "cp", "copy", "mv", "move", "rm", "del", "ri", "gc", "gci",
        "gi", "sls", "select", "where", "sort", "measure", "tee", "write", "sleep", "clear", "cls", "mkdir", "md",
        "rd", "rmdir", "ni", "sc", "ac", "if", "foreach", "for", "while", "do", "switch", "try", "param",
    ];
    let word = step.trim_start_matches(['&', ' ']).split_whitespace().next().unwrap_or_default().to_ascii_lowercase();
    let own = OWN.contains(&word.as_str()) || word.split_once('-').is_some_and(|(verb, _)| VERBS.contains(&verb));
    !own && word.starts_with(|c: char| c.is_ascii_alphabetic() || matches!(c, '.' | '"' | '\'')) && !step.starts_with(['"', '\''])
}

/// The variables of a PowerShell text in the order it names them first, each with
/// whether that is where it is set. Those every shell has are left out.
fn variables(text: &str) -> impl Iterator<Item = (String, bool)> + '_ {
    const OWN: &[&str] = &[
        "_", "psitem", "null", "true", "false", "pwd", "home", "matches", "psversiontable", "host", "pid",
        "error", "args", "input", "this", "foreach", "switch",
    ];
    let mut seen: Vec<String> = Vec::new();
    text.char_indices().filter(|(_, c)| *c == '$').filter_map(move |(at, _)| {
        let rest = text[at + 1..].trim_start_matches('{');
        let end = rest.find(|c: char| !(c.is_alphanumeric() || matches!(c, '_' | ':' | '?'))).unwrap_or(rest.len());
        let name = rest[..end].trim_end_matches(':').to_ascii_lowercase();
        if name.is_empty() || name.starts_with("env:") || OWN.contains(&name.as_str()) || seen.contains(&name) {
            return None;
        }
        seen.push(name.clone());
        let next = rest[end..].trim_start_matches('}').trim_start();
        let set = next.starts_with('=') || next.get(..3).is_some_and(|w| w.eq_ignore_ascii_case("in "));
        Some((name, set))
    })
}

/// Whether a shell step moves the working directory or sets the environment.
fn changes_cwd_or_env(step: &str) -> bool {
    let t = step.trim();
    let first = t.split_whitespace().next().unwrap_or_default().to_ascii_lowercase();
    if matches!(
        first.as_str(),
        "cd" | "chdir" | "pushd" | "popd" | "set-location" | "sl" | "push-location" | "pop-location"
            | "export" | "set" | "setx" | "unset" | "source" | "." | "set-item"
    ) {
        return true;
    }
    if t.to_ascii_lowercase().contains("$env:") {
        return true;
    }
    // `NAME=value` as the first word.
    first
        .split_once('=')
        .is_some_and(|(n, _)| !n.is_empty() && n.chars().all(|c| c.is_ascii_alphanumeric() || c == '_'))
}

/// What the model gets instead of a run. Carries the null-device refusal
/// (and its retry tag), so the surface offers the unsandboxed retry exactly as
/// it does after a failed run.
pub fn not_run_refusal(program: &str) -> String {
    format!(
        "ERROR: this command was not run in the sandbox: `{program}` opens Windows' null \
         device (NUL), which refuses sandboxed programs on this machine, so it would fail \
         there. The user is being asked to approve running it outside the sandbox.{}",
        super::jail::NULL_DEVICE_REFUSED_HINT
    )
}

/// `go`, `Go.EXE`, `C:\Go\bin\go.exe` and `/usr/bin/go` are all `go`.
fn normalize(program: &str) -> String {
    let name = program
        .trim()
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or_default()
        .to_ascii_lowercase();
    for ext in [".exe", ".cmd", ".bat", ".com"] {
        if let Some(stem) = name.strip_suffix(ext) {
            if !stem.is_empty() {
                return stem.to_string();
            }
        }
    }
    name
}

/// Split on the shell's command separators, outside quotes.
fn segments(command: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    for c in command.chars() {
        match quote {
            Some(q) => {
                // A substitution runs inside double quotes too (F5x4-011).
                if q == '"' && (c == '`' || (c == '(' && current.ends_with('$'))) {
                    out.push(std::mem::take(&mut current));
                    continue;
                }
                current.push(c);
                if c == q {
                    quote = None;
                }
            }
            None => match c {
                '\'' | '"' => {
                    quote = Some(c);
                    current.push(c);
                }
                // `$(...)` and backticks run their own command: split so the
                // program inside is judged, not just the word before it.
                '&' | '|' | ';' | '\n' | '\r' | '`' | ')' => {
                    out.push(std::mem::take(&mut current));
                }
                '(' if current.ends_with('$') => {
                    out.push(std::mem::take(&mut current));
                }
                _ => current.push(c),
            },
        }
    }
    out.push(current);
    out.retain(|s| !s.trim().is_empty());
    out
}

/// Words of one segment, with quotes removed.
fn words(segment: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut current = String::new();
    let mut quote: Option<char> = None;
    let mut started = false;
    for c in segment.chars() {
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => current.push(c),
            None if c == '\'' || c == '"' => {
                quote = Some(c);
                started = true;
            }
            None if c.is_whitespace() => {
                if started || !current.is_empty() {
                    out.push(std::mem::take(&mut current));
                    started = false;
                }
            }
            None => current.push(c),
        }
    }
    if started || !current.is_empty() {
        out.push(current);
    }
    out
}

fn is_assignment(word: &str) -> bool {
    let Some((name, _)) = word.split_once('=') else {
        return false;
    };
    let mut chars = name.chars();
    chars
        .next()
        .is_some_and(|c| c.is_ascii_alphabetic() || c == '_')
        && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// The program a segment runs, normalized.
fn program_of(segment: &str) -> Option<String> {
    let trimmed = segment.trim_start().trim_start_matches(['(', '{', ' ', '\t']);
    let mut rest = words(trimmed).into_iter();
    loop {
        let word = rest.next()?;
        if is_assignment(&word) {
            continue;
        }
        let program = normalize(&word);
        // A loop or `case` header names no program; the body's own segments do.
        if matches!(program.as_str(), "for" | "select" | "case") {
            return None;
        }
        // Keywords that lead into the command proper: `do go build`, `! git x`.
        if matches!(program.as_str(), "do" | "then" | "else" | "elif" | "if" | "while" | "until" | "!") {
            continue;
        }
        // `env A=b go build`: the program is after env's own assignments.
        if program == "env" || program.is_empty() {
            continue;
        }
        return Some(program);
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::Path;

    fn hit(command: &str) -> Option<String> {
        opens_null_device(command, &[])
    }

    #[test]
    fn substitutions_and_loop_bodies_are_judged_by_their_program() {
        assert_eq!(hit("echo $(git rev-parse HEAD)"), Some("git".into()));
        assert_eq!(hit("echo `git rev-parse HEAD`"), Some("git".into()));
        assert_eq!(hit("echo \"v=$(go version)\""), Some("go".into()));
        assert_eq!(hit("for f in `git ls-files`; do echo $f; done"), Some("git".into()));
        assert_eq!(hit("for f in a b; do go vet $f; done"), Some("go".into()));
        assert_eq!(hit("if git diff --quiet; then echo ok; fi"), Some("git".into()));
        assert_eq!(hit("echo $(date)"), None);
        assert_eq!(hit("for f in a b; do echo $f; done"), None);
        assert_eq!(hit("for git in a b; do echo $git; done"), None, "a loop variable is not a program");
    }

    #[test]
    fn a_plain_program_is_recognised() {
        assert_eq!(hit("go build ./..."), Some("go".into()));
        assert_eq!(hit("git status"), Some("git".into()));
        assert_eq!(hit("  git   log -1"), Some("git".into()));
        assert_eq!(hit("cargo build"), None);
        assert_eq!(hit("echo go git"), None, "only the program counts, not arguments");
        assert_eq!(hit("gofmt -l ."), None);
        assert_eq!(hit("goimports -w ."), None);
        assert_eq!(hit(""), None);
    }

    #[test]
    fn leading_assignments_and_env_are_skipped() {
        assert_eq!(hit("GOOS=linux GOARCH=amd64 go build"), Some("go".into()));
        assert_eq!(hit("env CGO_ENABLED=0 go test"), Some("go".into()));
        assert_eq!(hit("A='x y' git diff"), Some("git".into()));
        assert_eq!(hit("FOO=bar"), None);
    }

    #[test]
    fn any_segment_of_a_chain_counts() {
        assert_eq!(hit("cd src && go vet ./..."), Some("go".into()));
        assert_eq!(hit("ls; git status"), Some("git".into()));
        assert_eq!(hit("cat x | git hash-object --stdin"), Some("git".into()));
        assert_eq!(hit("make || go build"), Some("go".into()));
        assert_eq!(hit("echo a\ngo run ."), Some("go".into()));
        assert_eq!(hit("(cd x; git pull)"), Some("git".into()));
        assert_eq!(hit("echo 'a && go build'"), None, "separators inside quotes");
        assert_eq!(hit("npm test 2>&1 | tee out.txt"), None);
    }

    #[test]
    fn quoted_and_absolute_paths_are_reduced_to_the_program() {
        assert_eq!(hit(r#""C:\Go\bin\go.exe" build"#), Some("go".into()));
        assert_eq!(hit(r#"& "C:\Program Files\Git\cmd\git.exe" status"#), Some("git".into()));
        assert_eq!(hit("/usr/local/go/bin/go version"), Some("go".into()));
        assert_eq!(hit("GIT.EXE status"), Some("git".into()));
        assert_eq!(hit(r"C:\tools\git.cmd fetch"), Some("git".into()));
    }

    #[test]
    fn a_configured_program_counts_too() {
        let extra = vec!["Bazel".to_string(), r"C:\bin\protoc.exe".to_string()];
        assert_eq!(opens_null_device("bazel build //...", &extra), Some("bazel".into()));
        assert_eq!(opens_null_device("protoc --version", &extra), Some("protoc".into()));
        assert_eq!(opens_null_device("cargo build", &extra), None);
    }

    #[test]
    fn read_only_git_steps_are_split_off_for_the_host() {
        let got = split_for_host_git(
            "ls -R src test 2>&1; echo ---; git status --short; git log --oneline -3",
            &[],
        )
        .unwrap();
        assert_eq!(
            got,
            [shell("ls -R src test 2>&1; echo ---"), git("status --short", None), git("log --oneline -3", None)]
        );
        assert!(split_for_host_git("git diff 2>&1\ngit branch", &[]).is_some());
    }

    fn shell(text: &str) -> Piece {
        Piece::Shell(text.into())
    }

    fn git(args: &str, dir: Option<&str>) -> Piece {
        Piece::Git { args: args.split(' ').map(String::from).collect(), dir: dir.map(String::from), pipe: None }
    }

    fn piped(args: &str, dir: Option<&str>, moves: &str, into: &str) -> Piece {
        let Piece::Git { args, dir, .. } = git(args, dir) else { unreachable!() };
        Piece::Git { args, dir, pipe: Some(Pipe { moves: moves.into(), into: into.into() }) }
    }

    fn cut_up(command: &str) -> Vec<Piece> {
        split_for_host_git(command, &[]).unwrap_or_else(|| panic!("asks: {command}"))
    }

    /// `cd "<project>"; git status --short` is how models look at a project, and
    /// it stopped the run for an approval every time.
    #[test]
    fn a_read_after_a_plain_cd_runs_in_that_folder() {
        assert_eq!(
            cut_up(r#"cd "F:\work\kit Größe 021"; git status --short"#),
            [git("status --short", Some(r"F:\work\kit Größe 021"))]
        );
        assert_eq!(
            cut_up("cd sub; npm test; git status; ls"),
            [shell("cd sub; npm test"), git("status", Some("sub")), shell("cd sub\nls")]
        );
        let below = Path::new("a b").join("c").to_string_lossy().into_owned();
        assert_eq!(cut_up("Set-Location -LiteralPath 'a b'\ngit -C c log -1"), [git("log -1", Some(&below))]);
        assert_eq!(
            cut_up("Push-Location x; git status; Pop-Location; ls"),
            [git("status", Some("x")), shell("Push-Location x\nPop-Location; ls")]
        );
        assert_eq!(cut_up("# the state\ngit status # now | then"), [git("status", None)]);
        // What follows is not part of the comment.
        assert_eq!(
            cut_up("cd web # the front\ngit status\nnpm test"),
            [git("status", Some("web")), shell("cd web # the front\nnpm test")]
        );
    }

    /// Every step had a shell of its own: a variable was gone in the next one,
    /// and a block over several lines was cut into halves that do not parse.
    #[test]
    fn steps_that_belong_together_stay_in_one_shell() {
        assert_eq!(cut_up("$n = 5; Write-Output $n; git status"), [shell("$n = 5; Write-Output $n"), git("status", None)]);
        assert_eq!(cut_up("git status; $n = 5; Write-Output $n"), [git("status", None), shell("$n = 5; Write-Output $n")]);
        let block = "if (Test-Path src) {\n  Get-ChildItem src # it's here\n}";
        assert_eq!(cut_up(&format!("{block}\ngit status")), [shell(block), git("status", None)]);
        let wrote = "Set-Content a.txt 'x' -Encoding utf8";
        assert_eq!(cut_up(&format!("{wrote}; git status; Get-Content a.txt")), [shell(wrote), git("status", None), shell("Get-Content a.txt")]);
        let last = "npm test; exit $LASTEXITCODE";
        assert_eq!(cut_up(&format!("git status; {last}")), [git("status", None), shell(last)]);
    }

    /// The shell after a git step is a new one. What needs the old one is asked
    /// about, and then runs whole.
    #[test]
    fn a_later_step_that_needs_an_earlier_one_keeps_the_ask() {
        for c in [
            "$n = 5; git status; Write-Output $n",
            "$n = 5; git diff | Select-String $n",
            "git diff --quiet; if ($LASTEXITCODE -ne 0) { 'changed' }",
            "git diff --quiet; $?",
            "git diff --quiet; 'checked'; Write-Output x; if ($LASTEXITCODE) { exit 1 }",
            "Start-Job { npm test }; git status; Get-Job",
            "function f { 1 }; git status; f",
            "Import-Module x; git status; Get-X",
            "npm test; if ($LASTEXITCODE -ne 0) { exit 1 }; git status; npm run deploy",
            "$ErrorActionPreference = 'Stop'; npm test; git status; npm run deploy",
            "Get-ChildItem |\ngit status",
            "git log\n| Select-Object -First 2",
            "if (1) { git status",
            "Write-Output @'\ngit status\n'@",
        ] {
            assert_eq!(split_for_host_git(c, &[]), None, "{c}");
        }
        assert!(split_for_host_git("npm test; if ($LASTEXITCODE -ne 0) { exit 1 }; git status", &[]).is_some());
    }

    #[test]
    fn what_a_read_is_piped_into_stays_in_the_sandbox() {
        assert_eq!(cut_up("git diff HEAD~1 | Select-Object -First 50"), [piped("diff HEAD~1", None, "", "Select-Object -First 50")]);
        assert_eq!(
            cut_up(r#"cd sub; git log "--format=%h|%s" | Out-String | Write-Output"#),
            [piped("log --format=%h|%s", Some("sub"), "cd sub\n", "Out-String | Write-Output")]
        );
        for c in ["git diff | git apply --stat", "git log | head && npm test", "git ls-files | % { git blame $_ }", "git log |"] {
            assert_eq!(split_for_host_git(c, &[]), None, "{c}");
        }
    }

    #[test]
    fn errors_sent_away_and_quoted_signs_do_not_keep_the_ask() {
        assert_eq!(
            cut_up("git show a:b 2>$null; git -C . rev-parse --show-toplevel 2>$null; ls src 2>$null"),
            [git("show a:b", None), git("rev-parse --show-toplevel", Some(".")), shell("ls src 2>$null")]
        );
        for c in ["git log '--format=%h (%an)' -3", "git grep -n -E '^(<<<|>>>).*' -- . 'app/[id]/a.ts'", "git log --grep 'a.*b' -3", "git show ':/fix.*'"] {
            assert!(split_for_host_git(c, &[]).is_some(), "{c}");
        }
        // The host's git takes a pattern for the name of one file, and finds none.
        for c in ["git ls-files '*.ts'", "git grep foo -- '*.ts'", "git diff -- . ':!a.json'", "git log -3 *.rs", "git grep -e foo *.ts"] {
            assert_eq!(split_for_host_git(c, &[]), None, "{c}");
        }
        for c in ["git show $rev", "git log \"--format=$f\"", "git show (x)", "git show stash@{0}"] {
            assert_eq!(split_for_host_git(c, &[]), None, "{c}");
        }
    }

    /// The form models write by habit. It is the same pure reading, only aimed
    /// at a folder, yet every such command stopped the run for an approval.
    #[test]
    fn a_read_in_a_named_folder_is_split_off_too() {
        let got = split_for_host_git(
            r#"git -C "C:\work\my repo" status --short; git -C repo log -3 --oneline"#,
            &[],
        )
        .unwrap();
        assert_eq!(
            got,
            vec![
                git("status --short", Some(r"C:\work\my repo")),
                git("log -3 --oneline", Some("repo")),
            ]
        );
    }

    #[test]
    fn a_folder_or_environment_that_cannot_be_told_keeps_the_ask() {
        for c in [
            "cd $dir; git status",
            "cd -; git status",
            "cd ~; git status",
            "cd a b; git status",
            "cd F:; git status",
            "cd a*; git status",
            "if (1) { cd sub }; git status",
            "Push-Location x; Pop-Location; git status",
            "export GIT_DIR=x; git status",
            "$env:GIT_DIR='x'; git status",
            "GIT_DIR=x; git status",
        ] {
            assert!(split_for_host_git(c, &[]).is_none(), "{c}");
        }
        assert!(split_for_host_git("git status; cd sub", &[]).is_some());
    }

    #[test]
    fn anything_that_writes_or_chains_keeps_the_ask() {
        for c in [
            "git -C repo commit -m x",
            "git -C repo fetch origin",
            "git -C repo -C other status",
            "git -C $ws status",
            "git -C repo",
            "git -C",
            "git add . && git commit -m x",
            "git status; git commit -m x",
            "git push origin main",
            "git diff > out.txt",
            "go build; git status",
            "git reset --hard",
            "echo $(git rev-parse HEAD)",
        ] {
            assert!(split_for_host_git(c, &[]).is_none(), "{c}");
        }
    }

    #[test]
    fn the_refusal_offers_the_retry_and_says_nothing_ran() {
        let text = not_run_refusal("go");
        assert!(text.starts_with("ERROR"), "{text}");
        assert!(text.contains("was not run in the sandbox"), "{text}");
        assert!(text.contains("being asked to approve"), "{text}");
        assert!(text.contains(super::super::jail::NULL_DEVICE_RETRY_TAG), "{text}");
    }
}
