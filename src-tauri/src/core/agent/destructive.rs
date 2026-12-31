//! Destructive shell command detection.
//!
//! A small, deliberately conservative check run before `bash`. A match does
//! not refuse the command: it forces the normal approval prompt even when
//! auto-approval is on, so a person sees `rm -rf ~` before it runs rather than
//! after. False positives cost one click; false negatives are what the OS
//! sandbox and the permission gate are still there for.
//!
//! A command the checker cannot see through -- an unbalanced quote, `eval`,
//! `Invoke-Expression`, a PowerShell `-EncodedCommand`, `xargs rm` fed from
//! input -- is treated the same way: asked about, never silently allowed.
//!
//! The rule data (wrappers, shells, commands that always ask, SQL phrases) and
//! the shared test vectors live in one file,
//! `web-app/src/lib/destructiveCommandRules.json`, which the web app's port
//! (`web-app/src/lib/destructiveCommand.ts`) imports too. Both runtimes run
//! every vector in that file as a parity test, so the two cannot drift
//! without a test failing.

use std::collections::HashMap;
use std::path::Path;
use std::sync::LazyLock;

use tauri_plugin_agent_tools::tools::proc::{self, ShellFlavor};

/// The canonical rules file, shared with the web app.
const RULES_JSON: &str = include_str!("../../../../web-app/src/lib/destructiveCommandRules.json");

#[derive(serde::Deserialize)]
#[serde(rename_all = "camelCase")]
struct Rules {
    wrappers: Vec<String>,
    wrapper_value_options: HashMap<String, Vec<String>>,
    wrapper_positional: HashMap<String, usize>,
    inline_shells: Vec<String>,
    powershells: Vec<String>,
    /// Interpreters and the options that run code given on the command line.
    inline_interpreters: HashMap<String, Vec<String>>,
    uncertain_commands: HashMap<String, String>,
    always_ask_commands: HashMap<String, String>,
    /// Shell words a command may stand behind: `then rm x`, `do rm x`.
    keywords: Vec<String>,
    /// What deletes files in code given on the command line.
    inline_deletes: Vec<String>,
    delete_commands: Vec<String>,
    /// Folders that programs fill by themselves and fill again when they are gone.
    cache_folders: Vec<String>,
    sql_phrases: Vec<String>,
}

static RULES: LazyLock<Rules> = LazyLock::new(|| {
    serde_json::from_str(RULES_JSON).expect("destructiveCommandRules.json is valid")
});

/// How deep `bash -c "..."`, `cmd /c ...` and `$(...)` may nest before the
/// command is treated as too convoluted to check.
const MAX_DEPTH: usize = 4;
/// How deep `{...}` and `(...)` may nest.
const MAX_BLOCKS: usize = 50;
const TOO_DEEP: &str = "nests shells too deeply to check";

/// Why `command` looks destructive (or cannot be checked), or `None`.
/// `workspace` is the project root: deleting inside it is ordinary work,
/// deleting outside it is not.
pub fn destructive_reason(command: &str, workspace: &Path) -> Option<String> {
    destructive_reason_in(command, &Scope::new([workspace]))
}

/// [`destructive_reason`] against every root of an approved scope (a project
/// and its scratch directory, a chat's workspace, ...).
pub fn destructive_reason_in(command: &str, scope: &Scope) -> Option<String> {
    let scope = &Scope { unsure: leads_elsewhere(command), ..scope.clone() };
    reason_at_depth(command, scope, 0).unwrap_or_else(|why| {
        Some(format!(
            "could not be parsed ({why}), so it cannot be checked; resend it in plain shell syntax (balanced quotes, no inline code or eval)"
        ))
    })
}

/// Why a shell command must be put to the person even when a rule or
/// auto-approval would allow it: it looks destructive, or, in a shell no
/// sandbox confines, it does not say what it will run (`BASH_ARGV0`, a `for`
/// loop over a glob or expansion, `eval`, `sudo`, `ssh`, `$CMD x`, ...).
///
/// Kept apart from [`destructive_reason_in`] on purpose: that function is
/// parity-tested against the web app's port, while this look lives only here.
///
/// Not the scan a grant is held against (`cmdscan::scan_command`): a grant
/// names one program, so there every line that could change what the name
/// stands for is out, down to `Set-Content` and `$x = 1`.
pub fn forced_prompt_reason(command: &str, scope: &Scope) -> Option<String> {
    forced_reason_for(command, scope, proc::shell().flavor)
}

fn forced_reason_for(command: &str, scope: &Scope, shell: ShellFlavor) -> Option<String> {
    destructive_reason_in(command, scope).or_else(|| {
        let hidden = (!scope.confined).then_some(shell);
        destructive_reason_in(command, &Scope { hidden, ..scope.clone() })
    })
}

const HIDDEN: &str = "runs code that cannot be resolved statically (shell indirection, a loop over a glob, eval or a wrapper)";
/// Commands that run something their own words do not show, or run it
/// elsewhere.
const HIDES: &[&str] = &[
    "sudo", "su", "doas", "ssh", "watch", "wsl", "trap", "alias", "set-alias", "sal", "new-alias",
    "nal", "doskey", "invoke-command", "icm",
];

/// Whether a command does not say what it runs, as `shell` reads it.
fn hides_its_program(seg: &Seg, shell: ShellFlavor) -> bool {
    let rules = &*RULES;
    let mut words = seg
        .words
        .iter()
        .skip_while(|w| rules.keywords.contains(w) || is_assignment(w));
    let Some(first) = words.next() else {
        return false;
    };
    let name = command_name(first);
    // What the shell fills in before it looks for the program. In PowerShell
    // `$x ...` is a value, and runs only behind `&` or `.`.
    let filled_in: &[char] = match shell {
        ShellFlavor::Posix => &['$', '`', '*', '?'],
        ShellFlavor::Cmd => &['%', '^'],
        ShellFlavor::PowerShell => &[],
    };
    match name.as_str() {
        "for" | "select" => words.skip_while(|w| *w != "in").skip(1).any(|w| {
            w.starts_with('~') || w.contains(['*', '?', '[', '$', '`', '{'])
        }),
        "source" | "." => words
            .next()
            .is_none_or(|file| command_name(file).contains(['$', '`', '(', ')'])),
        n if HIDES.contains(&n) => true,
        n if seg.called && (n.contains('$') || first.starts_with('(')) => true,
        // `$(npm bin)/x`: what stands in the brackets is looked at itself.
        n => n.contains(filled_in) && !first.contains("$("),
    }
}

/// The folders a command may delete inside without being asked about.
///
/// Each root is resolved once, up front: canonicalised through the filesystem
/// when it exists (so a root reached through a symlink or junction compares
/// by where it really is), lexically normalised otherwise. A root that is not
/// an absolute path, or that normalises to the filesystem root, is dropped:
/// it cannot vouch for anything. An empty scope is the unknown scope, in which
/// every absolute path counts as outside.
#[derive(Debug, Clone, Default)]
pub struct Scope {
    roots: Vec<String>,
    /// Set once an earlier segment changed directory to somewhere not known
    /// to be inside the scope (`cd ~ && rm -rf *`): relative targets no
    /// longer resolve against the workspace, so they count as outside.
    cwd_unknown: bool,
    /// A sandbox keeps the shell inside the roots whatever it runs.
    confined: bool,
    /// Ask about a line that does not say what it runs, too, in this shell.
    hidden: Option<ShellFlavor>,
    /// The run's own folder for temporary work, resolved like the roots.
    scratch: Option<String>,
    /// Variables this line has set to something that may go (see [`may_go`]).
    temporary: Vec<String>,
    /// The line makes links or sources a file, so a path or a variable in it may
    /// lead elsewhere by the time it is used (see [`leads_elsewhere`]).
    unsure: bool,
}

impl Scope {
    pub fn new<P: AsRef<Path>>(roots: impl IntoIterator<Item = P>) -> Self {
        let roots = roots
            .into_iter()
            .filter_map(|root| {
                // A root that was canonicalised on Windows arrives verbatim
                // (`\\?\C:\...`); its plain spelling is the same folder.
                let raw = root.as_ref().to_string_lossy();
                let raw = match raw.strip_prefix(r"\\?\UNC\") {
                    Some(rest) => format!(r"\\{rest}"),
                    None => raw.strip_prefix(r"\\?\").unwrap_or(&raw).to_string(),
                };
                let raw = raw.replace('\\', "/");
                if !is_absolute_str(&raw) {
                    return None;
                }
                let resolved = resolve_absolute(&raw)?;
                // `/` or a bare drive would make everything "inside".
                (resolved.contains('/') && !resolved.ends_with(':')).then_some(resolved)
            })
            .collect();
        Self {
            roots,
            cwd_unknown: false,
            confined: false,
            hidden: None,
            scratch: None,
            temporary: Vec::new(),
            unsure: false,
        }
    }

    /// Name the root that is the run's own folder for temporary work.
    pub fn scratch<P: AsRef<Path>>(mut self, scratch: P) -> Self {
        self.scratch = Self::new([scratch]).roots.pop();
        self
    }

    /// Whether a sandbox keeps the shell inside the roots. What the text of a
    /// command cannot tell (code on the command line, a path in a variable)
    /// is then not asked about for that alone.
    pub fn confined(mut self, confined: bool) -> Self {
        self.confined = confined;
        self
    }

    /// Whether the resolved absolute `path` is one of the roots or under one.
    fn contains(&self, path: &str) -> bool {
        self.roots
            .iter()
            .any(|r| path == r || path.starts_with(&format!("{r}/")))
    }
}

/// A reason to ask, none, or why the text makes no sense.
type Found = Result<Option<String>, &'static str>;

/// `Err` where no reading makes sense of `command`.
fn reason_at_depth(command: &str, workspace: &Scope, depth: usize) -> Found {
    if depth > MAX_DEPTH {
        return Ok(Some(TOO_DEEP.into()));
    }
    // A backslash is an escape in POSIX shells and a path separator on
    // Windows, a backtick an escape in PowerShell and a substitution
    // elsewhere, and the command line does not say which. Read it every way;
    // one finding something is enough, and one that makes no sense of it was
    // not the right one.
    let mut readings = vec![Reading::Plain];
    if command.contains('\\') {
        readings.push(Reading::Posix);
    }
    if command.contains('`') {
        readings.push(Reading::PowerShell);
    }
    let mut unread = None;
    let mut read = false;
    for reading in readings {
        match reason_for_reading(command, workspace, depth, reading, 0) {
            Ok(Some(reason)) => return Ok(Some(reason)),
            Ok(None) => read = true,
            Err(why) => unread = unread.or(Some(why)),
        }
    }
    match unread {
        Some(why) if !read => Err(why),
        _ => Ok(None),
    }
}

/// `Err` where `command` makes no sense read as `reading`.
fn reason_for_reading(
    command: &str,
    workspace: &Scope,
    depth: usize,
    reading: Reading,
    blocks: usize,
) -> Found {
    if blocks > MAX_BLOCKS {
        return Ok(Some(TOO_DEEP.into()));
    }
    let parsed = parse(command, reading)?;
    // Bash 5 lets a script rename its own `$0`: `BASH_ARGV0=ls; ...` makes
    // later checks on the program's name read the wrong thing.
    if workspace.hidden.is_some() && command.contains("BASH_ARGV0") {
        return Ok(Some(HIDDEN.into()));
    }
    for body in &parsed.substitutions {
        if let Some(reason) = reason_at_depth(body, workspace, depth + 1)? {
            return Ok(Some(reason));
        }
    }
    let mut scope = workspace.clone();
    // One turn more than segments: a group may stand behind the last of them.
    for at in 0..=parsed.segments.len() {
        for (body, _) in parsed.groups.iter().filter(|(_, g)| *g == at) {
            if let Some(reason) = reason_for_reading(body, &scope, depth, reading, blocks + 1)? {
                return Ok(Some(reason));
            }
        }
        let Some(segment) = parsed.segments.get(at) else { break };
        if scope.hidden.is_some_and(|shell| hides_its_program(segment, shell)) {
            return Ok(Some(HIDDEN.into()));
        }
        let words = strip_prefixes(&segment.words);
        if words.is_empty() {
            for word in &segment.words {
                remember_temporary(word, command, &mut scope);
            }
            continue;
        }
        if let Some(reason) = check_segment(&words, &scope, depth, segment.piped)? {
            return Ok(Some(reason));
        }
        if changes_to_unknown_dir(&words, &scope) {
            scope.cwd_unknown = true;
        }
    }
    let lower = command.to_ascii_lowercase();
    if lower.contains("]::delete(") {
        return Ok(Some("deletes through .NET, which cannot be checked".into()));
    }
    Ok(RULES
        .sql_phrases
        .iter()
        .find(|p| lower.contains(p.as_str()))
        .map(|p| format!("runs `{}`", p.to_ascii_uppercase())))
}

/// The command name a word invokes: no directory, no `.exe`, lowercase.
fn command_name(word: &str) -> String {
    let lower = word.to_ascii_lowercase();
    let base = lower.rsplit(['/', '\\']).next().unwrap_or(&lower);
    base.strip_suffix(".exe").unwrap_or(base).to_string()
}

const INLINE_CODE: &str = "runs code given on the command line, which cannot be checked";

/// The code an interpreter is given on the command line, as `-c` or
/// `--eval=...` among its options (those before the script name).
fn inline_code(args: &[String], flags: &[String]) -> Option<String> {
    let at = args.iter().take_while(|a| a.starts_with('-')).position(|arg| {
        flags
            .iter()
            .any(|f| arg == f || arg.starts_with(&format!("{f}=")))
    })?;
    Some(args[at..].join(" "))
}

const READS_INPUT: &str = "runs a script read from input, which cannot be checked";
const PS_UNCHECKABLE: &str = "runs a PowerShell command that cannot be checked";
const PS_VALUE_OPTIONS: &[&str] = &[
    "-executionpolicy",
    "-ep",
    "-windowstyle",
    "-workingdirectory",
    "-wd",
    "-configurationname",
    "-version",
    "-inputformat",
    "-outputformat",
    "-psconsolefile",
];
const PS_SWITCHES: &[&str] = &[
    "-noprofile",
    "-nop",
    "-noexit",
    "-noe",
    "-nologo",
    "-nol",
    "-noninteractive",
    "-noni",
    "-sta",
    "-mta",
];

/// A short-option cluster such as `-fu` that contains `flag`; never `--long`.
fn short_cluster_has(a: &str, flag: char) -> bool {
    a.strip_prefix('-').is_some_and(|body| {
        !body.is_empty() && body.chars().all(|c| c.is_ascii_lowercase()) && body.contains(flag)
    })
}

fn check_segment(
    words: &[String],
    workspace: &Scope,
    depth: usize,
    piped: bool,
) -> Found {
    let cmd = command_name(&words[0]);
    let args = &words[1..];
    let lower_args: Vec<String> = args.iter().map(|a| a.to_ascii_lowercase()).collect();
    let rules = &*RULES;

    if let Some(reason) = rules.uncertain_commands.get(&cmd) {
        return Ok(Some(reason.clone()));
    }
    if let Some(reason) = rules.always_ask_commands.get(&cmd) {
        return Ok(Some(reason.clone()));
    }
    let flags = rules.inline_interpreters.get(&cmd);
    if let Some(code) = flags.and_then(|flags| inline_code(args, flags)) {
        if !workspace.confined {
            return Ok(Some(INLINE_CODE.into()));
        }
        let code = code.to_ascii_lowercase();
        let deletes = rules.inline_deletes.iter().any(|d| code.contains(d.as_str()));
        return Ok(deletes.then(|| "deletes files from code given on the command line".into()));
    }
    if rules.inline_shells.contains(&cmd) {
        // `bash -c "script"`, `sh -lc '...'`: check the script itself.
        let script = lower_args
            .iter()
            .position(|a| a.starts_with('-') && !a.starts_with("--") && a.contains('c'))
            .and_then(|at| args.get(at + 1));
        return match script {
            Some(script) => reason_at_depth(script, workspace, depth + 1),
            // The script comes from a pipe, here-doc or here-string, or stdin.
            None if piped || lower_args.iter().any(|a| a.starts_with("<<") || a == "-s") => {
                Ok(Some(READS_INPUT.into()))
            }
            None => Ok(None),
        };
    }
    if cmd == "cmd" {
        // `cmd /c <command line>` (or `/k`): check the rest of the line.
        let Some(at) = lower_args.iter().position(|a| a == "/c" || a == "/k") else {
            return Ok(piped.then(|| READS_INPUT.to_string()));
        };
        return reason_at_depth(&args[at + 1..].join(" "), workspace, depth + 1);
    }
    if rules.powershells.contains(&cmd) {
        return check_powershell(args, &lower_args, workspace, depth, piped);
    }
    Ok(check_command(&cmd, words, &lower_args, workspace))
}

/// What one command does by itself: deletes, git, disks.
fn check_command(
    cmd: &str,
    words: &[String],
    lower_args: &[String],
    workspace: &Scope,
) -> Option<String> {
    let args = &words[1..];
    let rules = &*RULES;
    match cmd {
        "rm" | "unlink" | "shred" | "remove-item" | "ri" => {
            // Recursive or not, a target outside the workspace is asked about.
            let (recursive, targets) = deletion_flags(args, false);
            targets
                .iter()
                .find(|t| outside_workspace(t, workspace))
                .map(|t| format!("`{}` deletes `{t}`, outside the workspace", words.join(" ")))
                .or_else(|| {
                    // Inside it too, a delete that cannot be taken back is
                    // worth one look: shredding, or recursive and forced.
                    if cmd == "shred" {
                        Some("`shred` destroys file contents beyond recovery".into())
                    } else if recursive && forced(lower_args) && !all_may_go(args, &targets, workspace) {
                        Some(format!("`{}` deletes recursively and forcibly", words.join(" ")))
                    } else {
                        None
                    }
                })
        }
        "del" | "erase" => {
            if lower_args.iter().any(|a| a == "/s") {
                return Some("`del /s` deletes recursively".into());
            }
            let (_recursive, targets) = deletion_flags(args, true);
            targets
                .iter()
                .find(|t| outside_workspace(t, workspace))
                .map(|t| format!("`{}` deletes `{t}`, outside the workspace", words.join(" ")))
        }
        "rd" | "rmdir" => {
            let slash_s = lower_args.iter().any(|a| a == "/s");
            let (recursive, targets) = deletion_flags(args, true);
            if !(slash_s || recursive) {
                return None;
            }
            let quiet = (slash_s && lower_args.iter().any(|a| a == "/q")) || (recursive && forced(lower_args));
            let targets: Vec<&String> = targets.iter().collect();
            let default = ".".to_string();
            let targets = if targets.is_empty() {
                vec![&default]
            } else {
                targets
            };
            targets
                .into_iter()
                .find(|t| outside_workspace(t, workspace))
                .map(|t| format!("`{}` deletes `{t}`, outside the workspace", words.join(" ")))
                .or_else(|| quiet.then(|| format!("`{}` deletes recursively without asking", words.join(" "))))
        }
        "xargs" => {
            // The paths come from input the checker never sees.
            let inner = xargs_command(args)?;
            rules
                .delete_commands
                .contains(&command_name(inner))
                .then(|| {
                    format!(
                        "`xargs {}` deletes paths read from input",
                        command_name(inner)
                    )
                })
        }
        "find" => {
            let deletes = lower_args.iter().enumerate().any(|(i, a)| {
                a == "-delete"
                    || (matches!(a.as_str(), "-exec" | "-execdir" | "-ok" | "-okdir")
                        && lower_args
                            .get(i + 1)
                            .is_some_and(|c| rules.delete_commands.contains(&command_name(c))))
            });
            if !deletes {
                return None;
            }
            let starts: Vec<&String> = args
                .iter()
                .take_while(|a| !a.starts_with('-') && *a != "(" && *a != "!")
                .collect();
            let default = ".".to_string();
            let starts = if starts.is_empty() {
                vec![&default]
            } else {
                starts
            };
            starts
                .into_iter()
                .find(|t| outside_workspace(t, workspace))
                .map(|t| {
                    format!(
                        "`{}` deletes under `{t}`, outside the workspace",
                        words.join(" ")
                    )
                })
                .or_else(|| Some("`find` with a delete action removes every match".into()))
        }
        "git" => check_git(args, lower_args),
        c if c == "mkfs" || c.starts_with("mkfs.") => Some("`mkfs` formats a filesystem".into()),
        "dd" if lower_args.iter().any(|a| a.starts_with("of=/dev/")) => {
            Some("`dd` writes to a raw device".into())
        }
        "format" if args.first().is_some_and(|a| is_drive(a)) => {
            Some("`format` erases a drive".into())
        }
        _ => None,
    }
}

/// `powershell` / `pwsh`: an encoded command cannot be checked; `-Command` and
/// a bare command line are checked one level down.
fn check_powershell(
    args: &[String],
    lower_args: &[String],
    workspace: &Scope,
    depth: usize,
    piped: bool,
) -> Found {
    if lower_args.iter().any(|a| {
        matches!(
            a.as_str(),
            "-e" | "-ec" | "-en" | "-enc" | "-encodedcommand"
        ) || a.starts_with("-encodedc")
    }) {
        return Ok(Some("runs an encoded PowerShell command, which cannot be checked".into()));
    }
    if let Some(at) = lower_args
        .iter()
        .position(|a| a == "-c" || a.starts_with("-com"))
    {
        return reason_at_depth(&args[at + 1..].join(" "), workspace, depth + 1);
    }
    if lower_args.iter().any(|a| a.len() >= 2 && "-file".starts_with(a.as_str())) {
        return Ok(None);
    }
    // `pwsh -NoProfile "Remove-Item ..."`: the first word that is not an
    // option starts the command, and the rest of the line belongs to it.
    let mut k = 0;
    while k < lower_args.len() {
        let a = lower_args[k].as_str();
        if !a.starts_with('-') {
            return reason_at_depth(&args[k..].join(" "), workspace, depth + 1);
        }
        if PS_VALUE_OPTIONS.contains(&a) {
            k += 1;
        } else if !PS_SWITCHES.contains(&a) {
            return Ok(Some(PS_UNCHECKABLE.into()));
        }
        k += 1;
    }
    Ok(piped.then(|| READS_INPUT.to_string()))
}

/// The git subcommands and flags that discard work or rewrite history.
fn check_git(args: &[String], lower_args: &[String]) -> Option<String> {
    let sub = git_subcommand(lower_args)?;
    let rest = &lower_args[sub + 1..];
    let has = |f: &str| rest.iter().any(|a| a == f);
    // Original case: `-D`/`-S`/`-W` differ from their lowercase forms.
    let raw = &args[sub + 1..];
    let raw_has = |f: &str| raw.iter().any(|a| a == f);
    match lower_args[sub].as_str() {
    "reset" if has("--hard") => {
        Some("`git reset --hard` discards uncommitted work".into())
    }
    "clean" => {
        let short: String = rest
            .iter()
            .filter(|a| a.starts_with('-') && !a.starts_with("--"))
            .map(|a| a.trim_start_matches('-'))
            .collect();
        (short.contains('f') || has("--force"))
            .then(|| "`git clean` deletes untracked files".to_string())
    }
    "checkout"
        if has("--")
            || has(".")
            || has("--force")
            || rest.iter().any(|a| {
                short_cluster_has(a, 'f') || a.starts_with("--pathspec-from-file")
            }) =>
    {
        Some("`git checkout` of paths discards uncommitted changes".into())
    }
    "restore"
        if !(raw_has("--staged") || raw_has("-S"))
            || raw_has("--worktree")
            || raw_has("-W") =>
    {
        Some("`git restore` discards uncommitted changes".into())
    }
    "branch"
        if raw.iter().any(|a| {
            a.strip_prefix('-').is_some_and(|b| {
                !b.is_empty()
                    && b.chars().all(|c| c.is_ascii_alphabetic())
                    && b.contains('D')
            })
        }) || (has("--delete")
            && (has("--force") || rest.iter().any(|a| short_cluster_has(a, 'f')))) =>
    {
        Some("`git branch -D` deletes a branch that may be unmerged".into())
    }
    "stash" if matches!(rest.first().map(String::as_str), Some("drop" | "clear")) => {
        Some("`git stash drop` discards stashed changes".into())
    }
    "rebase" if !has("--continue") && !has("--abort") && !has("--quit") => {
        Some("`git rebase` rewrites history".into())
    }
    name @ ("filter-branch" | "filter-repo") => {
        Some(format!("`git {name}` rewrites history"))
    }
    "push"
        if has("--force")
            || rest.iter().any(|a| {
                short_cluster_has(a, 'f')
                    || a.starts_with("--force-with-lease")
                    || a.starts_with("--mirror")
                    || a.starts_with('+')
            }) =>
    {
        Some("`git push --force` rewrites remote history".into())
    }
    "push"
        if has("--delete")
            || rest.iter().any(|a| {
                short_cluster_has(a, 'd') || (a.starts_with(':') && a.len() > 1)
            }) =>
    {
        Some("`git push --delete` removes a remote branch".into())
    }
    // Reflog expiry and immediate pruning drop the safety net that lets
    // reset/rebase mistakes be recovered.
    "reflog" if matches!(rest.first().map(String::as_str), Some("expire" | "delete")) => {
        Some("`git reflog expire` discards recovery history".into())
    }
    "gc" if has("--prune=now") || has("--prune=all") => {
        Some("`git gc --prune=now` deletes unreachable commits".into())
    }
    "update-ref" if has("-d") => Some("`git update-ref -d` deletes a ref".into()),
    _ => None,
}
}

/// Whether this segment moves the shell to a directory not known to be inside
/// `scope`: `cd`/`pushd`/`Set-Location` to an outside, home or unresolvable
/// target, a bare `cd` (home), `cd -`, or `popd`.
fn changes_to_unknown_dir(words: &[String], scope: &Scope) -> bool {
    match command_name(&words[0]).as_str() {
        "popd" | "pop-location" => true,
        "cd" | "chdir" | "pushd" | "set-location" | "sl" | "push-location" => {
            let target = words[1..]
                .iter()
                .rfind(|a| !a.starts_with('-') && !is_cmd_switch(a));
            match target {
                None => true,
                Some(t) => {
                    let t = t.trim_matches(['"', '\'']);
                    t.is_empty() || t == "-" || outside_workspace(t, scope)
                }
            }
        }
        _ => false,
    }
}

/// Whether a deletion is recursive, and its targets. Understands POSIX short
/// and long flags (`-rf`, `--recursive`) and PowerShell parameters
/// (`-Recurse`, `-Force`, `-Path x`).
fn deletion_flags(args: &[String], cmd_switches: bool) -> (bool, Vec<String>) {
    let mut recursive = false;
    let mut targets = Vec::new();
    for a in args {
        let lower = a.to_ascii_lowercase();
        if lower == "--recursive" {
            recursive = true;
        } else if lower.starts_with("--") || (cmd_switches && is_cmd_switch(a)) {
            // Other long options, and cmd switches like `/q`.
        } else if let Some(body) = a.strip_prefix('-') {
            if !body.is_empty() && body.chars().all(|c| "rRfivdI".contains(c)) {
                recursive |= body.contains(['r', 'R']);
            } else {
                // A PowerShell parameter: `-Recurse`, `-Force`, `-Path`, ...
                recursive |= lower.starts_with("-rec");
            }
        } else {
            targets.push(a.clone());
        }
    }
    (recursive, targets)
}

/// Whether a delete is told not to ask or stop: `-f`/`--force` (also inside
/// a bundle such as `-rf`), or PowerShell's `-Force`.
fn forced(lower_args: &[String]) -> bool {
    lower_args.iter().any(|a| {
        a == "--force"
            || a.starts_with("-fo")
            || a.strip_prefix('-').is_some_and(|body| {
                !body.is_empty() && !body.starts_with('-') && body.chars().all(|c| "rfivdi".contains(c)) && body.contains('f')
            })
    })
}

/// A cmd.exe switch such as `/s` or `/q` -- not a path like `/*` or `/x/y`.
fn is_cmd_switch(a: &str) -> bool {
    let b = a.as_bytes();
    b.len() == 2 && b[0] == b'/' && b[1].is_ascii_alphabetic()
}

/// Index of git's subcommand, skipping global options (`-C dir`, `-c k=v`).
fn git_subcommand(lower_args: &[String]) -> Option<usize> {
    let mut i = 0;
    while i < lower_args.len() {
        let a = lower_args[i].as_str();
        // Lowercased already, so `-c` also covers `-C <dir>`.
        if matches!(a, "-c" | "--git-dir" | "--work-tree" | "--namespace") {
            i += 2;
        } else if a.starts_with('-') {
            i += 1;
        } else {
            return Some(i);
        }
    }
    None
}

/// The command `xargs` will run, skipping its own options.
fn xargs_command(args: &[String]) -> Option<&String> {
    let mut i = 0;
    while i < args.len() {
        let a = args[i].as_str();
        if matches!(a, "-I" | "-n" | "-P" | "-L" | "-d" | "-E" | "-s" | "-a") {
            i += 2;
        } else if a.starts_with('-') {
            i += 1;
        } else {
            return Some(&args[i]);
        }
    }
    None
}

fn is_drive(a: &str) -> bool {
    let b = a.as_bytes();
    b.len() == 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

/// Whether `s` starts with a drive letter and a colon (`C:`). Byte-based, so
/// a multibyte character after the first byte cannot split a str slice.
fn drive_prefix(s: &str) -> bool {
    let b = s.as_bytes();
    b.len() >= 2 && b[0].is_ascii_alphabetic() && b[1] == b':'
}

/// Whether a `/`-separated path is absolute: `/...` (POSIX, UNC as `//`) or a
/// drive with a separator (`C:/...`), on every host, so the shared vectors give
/// the same verdicts on Windows and POSIX.
fn is_absolute_str(path: &str) -> bool {
    path.starts_with('/') || (drive_prefix(path) && path.as_bytes().get(2) == Some(&b'/'))
}

/// A resolved path in the one form roots and targets are compared in: `/`
/// separators, no verbatim (`\\?\`) prefix, no trailing separator, and
/// case-folded where the filesystem is case-insensitive (Windows, or any
/// drive-letter path).
fn comparable(path: &str) -> String {
    let path = if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!("//{rest}")
    } else {
        path.strip_prefix(r"\\?\").unwrap_or(path).to_string()
    };
    let path = path.replace('\\', "/");
    let path = path.trim_end_matches('/');
    if cfg!(windows) || drive_prefix(path) {
        path.to_ascii_lowercase()
    } else {
        path.to_string()
    }
}

/// Append `rest` to an already-resolved `base`. `.` and empty components are
/// dropped; `..` in a part that could not be resolved through the filesystem
/// is refused (`None`), because whether it climbs out depends on symlinks that
/// cannot be seen.
fn join_rest(mut base: String, rest: &[&str]) -> Option<String> {
    for part in rest {
        match *part {
            "" | "." => continue,
            ".." => return None,
            name => {
                base.push('/');
                base.push_str(name);
            }
        }
    }
    Some(comparable(&base))
}

/// Resolve an absolute `/`-separated path for comparison. The longest prefix
/// that exists is canonicalised through the filesystem -- following symlinks
/// and junctions, and applying `..` the way the OS will -- and the remainder,
/// which does not exist yet, is appended lexically. `None` when the path
/// cannot be resolved without guessing (a `..` below the part that exists).
fn resolve_absolute(path: &str) -> Option<String> {
    let parts: Vec<&str> = path.split('/').collect();
    if Path::new(path).is_absolute() {
        for i in (1..=parts.len()).rev() {
            // A wildcard component names no one file, so nothing at or below
            // it can be looked up.
            if parts[..i].iter().any(|p| p.contains(['*', '?', '['])) {
                continue;
            }
            let prefix = parts[..i].join("/");
            let prefix = if prefix.is_empty() {
                "/".to_string()
            } else {
                prefix
            };
            if let Ok(canonical) = std::fs::canonicalize(&prefix) {
                return join_rest(comparable(&canonical.to_string_lossy()), &parts[i..]);
            }
        }
    }
    // Nothing exists (or this host does not treat the path as absolute, such
    // as a drive path on POSIX): lexical only.
    if parts.first().is_some_and(|p| is_drive(p)) {
        join_rest(parts[0].to_string(), &parts[1..])
    } else {
        join_rest(String::new(), &parts)
    }
}

/// Whether `command` has an `ln` or sources a file, at whatever depth. A link
/// made in the scratch folder leads out of it, and a sourced file may set any
/// variable anew.
fn leads_elsewhere(command: &str) -> bool {
    let mut words = command.split(|c: char| c.is_whitespace() || ";&|(){}<>\"'`$=".contains(c));
    let sources = |(at, _): (usize, &str)| {
        let before = command[..at].trim_end_matches([' ', '\t']);
        let starts = before.is_empty() || before.ends_with(['\n', ';', '&', '|', '(', '{', '"', '\'', '`']);
        let keyword = before.rsplit(|c: char| !c.is_alphanumeric()).next().unwrap_or_default();
        command[at + 1..].starts_with(char::is_whitespace) && (starts || RULES.keywords.iter().any(|k| k == keyword))
    };
    words.any(|word| matches!(command_name(word).as_str(), "ln" | "source" | "mklink"))
        || command.match_indices('.').any(sources)
}

/// Whether a sandboxed line may delete all of `targets`, recursively and by
/// force, without a question. A line that shows no target gets it from elsewhere
/// (`Get-ChildItem src | Remove-Item -Recurse -Force`) and is asked about.
fn all_may_go(args: &[String], targets: &[String], scope: &Scope) -> bool {
    // The last is what is left of `2>&1`, which is taken apart at its `&`.
    const QUIET: &[&str] = &["2>/dev/null", ">/dev/null", "2>"];
    let named: Vec<_> = targets.iter().filter(|t| !QUIET.contains(&t.as_str())).collect();
    // Behind `--` a name may begin with a dash, and was taken for an option.
    let dashed = args.iter().skip_while(|a| *a != "--").skip(1).any(|a| a.starts_with('-'));
    !dashed && !named.is_empty() && named.iter().all(|t| may_go(t, scope))
}

/// Whether `target` is a cache, something in the run's own folder for temporary
/// work, or a variable the line itself has set to such a thing. A run that nobody
/// watches was refused `rm -rf "$scratch"` for the scratch folder it had been
/// told to use, and one that is watched stopped to ask.
///
/// Only what is spelled plainly: a space or a comma may make two targets of one,
/// and a backslash hides what stands behind it.
fn may_go(target: &str, scope: &Scope) -> bool {
    if !scope.confined || scope.unsure {
        return false;
    }
    if let Some(rest) = target.strip_prefix('$') {
        let name = rest.strip_prefix('{').and_then(|r| r.strip_suffix('}')).unwrap_or(rest);
        return scope.temporary.iter().any(|known| known == name);
    }
    let plain = |c: char| c.is_ascii_alphanumeric() || "/._+=@-".contains(c);
    let parts: Vec<&str> = target.trim_end_matches('/').split('/').collect();
    if !target.chars().all(plain) || parts.contains(&"..") {
        return false;
    }
    if target.starts_with('/') {
        let below = |scratch: &String| {
            resolve_absolute(target).is_some_and(|path| path.starts_with(&format!("{scratch}/")))
        };
        return scope.scratch.as_ref().is_some_and(below);
    }
    !scope.cwd_unknown && parts.last().is_some_and(|last| RULES.cache_folders.iter().any(|name| name == last))
}

/// Names that the shell gives a value itself.
const SHELLS_OWN: &[&str] = &["PWD", "OLDPWD", "REPLY", "_"];

/// Note `NAME=value` when the value is a new folder of `mktemp -d` or may go
/// itself. `command` must set the variable once, here, and after that only read
/// it: `read NAME`, `for NAME in`, `${NAME:=x}` and a second `NAME=` all give it
/// another value, and one that was read before may have had a value already.
fn remember_temporary(word: &str, command: &str, scope: &mut Scope) {
    let Some((name, value)) = word.split_once('=') else { return };
    let is_part = |c: char| c.is_ascii_alphanumeric() || c == '_';
    if name.is_empty() || !name.chars().all(is_part) || SHELLS_OWN.contains(&name) {
        return;
    }
    let new = matches!(value, "$(mktemp -d)" | "`mktemp -d`");
    if !new && (value.starts_with('$') || !may_go(value, scope)) {
        return;
    }
    let mut set = 0;
    for (at, _) in command.match_indices(name) {
        let (before, after) = (&command[..at], &command[at + name.len()..]);
        if before.ends_with(is_part) || after.starts_with(is_part) {
            continue;
        }
        if after.starts_with('=') {
            set += 1;
        } else if before.ends_with('/') {
            // Part of a path: `/tmp` beside a variable `tmp`.
        } else if set == 0 || after.starts_with(':') || !(before.ends_with('$') || before.ends_with("${")) {
            return;
        }
    }
    if set == 1 {
        scope.temporary.push(name.to_string());
    }
}

/// A deletion target that reaches beyond the approved scope: the filesystem
/// root, home, a parent directory, a variable or substitution we cannot
/// resolve, a drive-relative path, or an absolute path that -- resolved and
/// canonicalised -- is not under any root of `scope`.
fn outside_workspace(target: &str, scope: &Scope) -> bool {
    // Where a name only the shell can fill in leads is the sandbox's to guard.
    let filled_in = target.find(['$', '%', '`', '{']);
    if scope.confined && filled_in.is_some_and(|at| !target[..at].contains('~')) {
        return false;
    }
    let t = target.trim_matches(['"', '\'']);
    if t.is_empty() {
        return false;
    }
    if t.starts_with('~') || t.starts_with('$') || t.starts_with('%') || t.starts_with('`') {
        return true;
    }
    // A variable, substitution or brace expansion anywhere in the path.
    if t.contains(['$', '%', '`', '{']) {
        return true;
    }
    let norm = t.replace('\\', "/");
    // `C:foo` is relative to that drive's current directory, which is unknown.
    if drive_prefix(&norm) && !is_absolute_str(&norm) {
        return true;
    }
    if !is_absolute_str(&norm) {
        return scope.cwd_unknown
            || norm == ".."
            || norm.starts_with("../")
            || norm.contains("/../")
            || norm.ends_with("/..");
    }
    let trimmed = norm.trim_end_matches(['/', '*']);
    let trimmed = if trimmed.is_empty() { "/" } else { trimmed };
    match resolve_absolute(trimmed) {
        Some(resolved) => !scope.contains(&resolved),
        None => true,
    }
}

/// One simple command; `piped` when a single `|` fed it, `called` when it
/// stands behind a single `&` (PowerShell's call operator).
#[derive(Debug)]
struct Seg {
    words: Vec<String>,
    piped: bool,
    called: bool,
}

/// A command line split into simple commands, plus the bodies of any command
/// substitutions (`$(...)`, `` `...` ``, `<(...)`), which are checked too.
#[derive(Debug, Default)]
struct Parsed {
    segments: Vec<Seg>,
    substitutions: Vec<String>,
    /// What stands in `{...}` and `(...)`, and the segment it stands in.
    groups: Vec<(String, usize)>,
}

/// What a line does not say about itself: whether a backslash (POSIX) or a
/// backtick (PowerShell) takes the meaning from the character behind it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Reading {
    Plain,
    Posix,
    PowerShell,
}

impl Reading {
    fn escapes_with(self, c: char) -> bool {
        matches!((self, c), (Self::Posix, '\\') | (Self::PowerShell, '`'))
    }
}

/// Whether a word can begin at `at`, so that a `#` there begins a comment.
fn starts_word(chars: &[char], at: usize) -> bool {
    at == 0 || chars[at - 1].is_whitespace() || ";|&(){}".contains(chars[at - 1])
}

/// The end of the line `at` is in: its newline, or the end of the text.
fn line_end(chars: &[char], at: usize) -> usize {
    let rest = chars.iter().skip(at);
    rest.take_while(|c| **c != '\n').count() + at.min(chars.len())
}

/// A here-document announced as `<<EOF`, `<<-'EOF'`.
struct Heredoc {
    end: String,
    literal: bool,
    tabs: bool,
    length: usize,
}

/// The here-document announced at `at`, if one is.
fn heredoc_at(chars: &[char], at: usize) -> Option<Heredoc> {
    if chars[at] != '<' || chars.get(at + 1) != Some(&'<') || (at > 0 && chars[at - 1] == '<') {
        return None;
    }
    let tabs = chars.get(at + 2) == Some(&'-');
    let mut i = at + 2 + usize::from(tabs);
    while matches!(chars.get(i), Some(' ' | '\t')) {
        i += 1;
    }
    let first = *chars.get(i)?;
    let quoted = first == '"' || first == '\'';
    let literal = quoted || first == '\\';
    i += usize::from(literal);
    let word: String = if quoted {
        chars[i..].iter().take_while(|c| **c != first && **c != '\n').collect()
    } else {
        chars.get(i).filter(|c| c.is_ascii_alphabetic() || **c == '_')?;
        let part = |c: &&char| c.is_ascii_alphanumeric() || "_.-".contains(**c);
        chars[i..].iter().take_while(part).collect()
    };
    i += word.chars().count();
    if word.is_empty() || (quoted && chars.get(i) != Some(&first)) {
        return None;
    }
    let length = i + usize::from(quoted) - at;
    Some(Heredoc { end: word, literal, tabs, length })
}

/// The bodies of `docs` the shell fills in, which begin behind the newline at
/// `at`, and the end of the line that closes the last one. One without an end
/// is no here-document.
fn heredoc_bodies(chars: &[char], at: usize, docs: &[Heredoc]) -> (Vec<String>, usize) {
    let mut run = Vec::new();
    let mut end = at;
    for doc in docs {
        let mut line = end + 1;
        loop {
            if line > chars.len() {
                return (run, end);
            }
            let stop = line_end(chars, line);
            let text: String = chars[line..stop].iter().collect();
            let text = text.strip_suffix('\r').unwrap_or(&text);
            if (if doc.tabs { text.trim_start_matches('\t') } else { text }) == doc.end {
                if !doc.literal {
                    run.push(chars[end + 1..line].iter().collect());
                }
                end = stop;
                break;
            }
            line = stop + 1;
        }
    }
    (run, end)
}

/// A PowerShell here-string at `at` (`@'` and a newline ... `'@`), if one is:
/// its text, whether that is literal, and where it ends.
fn here_string_at(chars: &[char], at: usize) -> Option<(String, bool, usize)> {
    let q = *chars.get(at + 1)?;
    if chars[at] != '@' || (q != '\'' && q != '"') {
        return None;
    }
    let first = line_end(chars, at);
    if chars[at + 2..first].iter().any(|c| !c.is_whitespace()) {
        return None;
    }
    let close = ['\n', q, '@'];
    let end = first + chars[first..].windows(3).position(|w| w == close)?;
    let body = chars.get(first + 1..end).unwrap_or_default();
    Some((body.iter().collect(), q == '\'', end + 3))
}

/// Where the bracket before `from` is closed. Quotes, comments, here-documents
/// and here-strings hold text, not brackets.
fn group_end(chars: &[char], from: usize, reading: Reading) -> Option<usize> {
    let open = chars[from - 1];
    let close = if open == '(' { ')' } else { '}' };
    let mut depth = 1;
    let mut quote: Option<char> = None;
    let mut docs: Vec<Heredoc> = Vec::new();
    let mut j = from;
    while j < chars.len() {
        let c = chars[j];
        if reading.escapes_with(c) && quote != Some('\'') {
            j += 1;
        } else if quote.is_some() {
            if quote == Some(c) {
                quote = None;
            }
        } else if c == '#' && starts_word(chars, j) {
            j = line_end(chars, j);
            continue;
        } else if c == '\n' && !docs.is_empty() {
            let (_, end) = heredoc_bodies(chars, j, &docs);
            docs.clear();
            j = end.max(j + 1);
            continue;
        } else if let Some(doc) = heredoc_at(chars, j) {
            j += doc.length;
            docs.push(doc);
            continue;
        } else if let Some((_, _, end)) = here_string_at(chars, j) {
            j = end;
            continue;
        } else if c == '"' || c == '\'' {
            quote = Some(c);
        } else if c == open {
            depth += 1;
        } else if c == close {
            depth -= 1;
            if depth == 0 {
                return Some(j);
            }
        }
        j += 1;
    }
    None
}

/// Where a `$(` opened before `from` ends: by its brackets alone if need be.
fn substitution_end(chars: &[char], from: usize, reading: Reading) -> Option<usize> {
    group_end(chars, from, reading).or_else(|| {
        let mut depth = 1;
        (from..chars.len()).find(|&j| {
            match chars[j] {
                '(' => depth += 1,
                ')' => depth -= 1,
                _ => {}
            }
            depth == 0
        })
    })
}

/// The `$(...)` and `` `...` `` in text the shell fills in before use.
fn substitutions_in(text: &str) -> Vec<String> {
    let chars: Vec<char> = text.chars().collect();
    let mut out = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let (from, end) = match chars[i] {
            '\\' => {
                i += 2;
                continue;
            }
            '$' if chars.get(i + 1) == Some(&'(') => {
                (i + 2, substitution_end(&chars, i + 2, Reading::Plain))
            }
            '`' => {
                let end = chars[i + 1..].iter().position(|c| *c == '`');
                (i + 1, end.map(|n| i + 1 + n))
            }
            _ => {
                i += 1;
                continue;
            }
        };
        let Some(end) = end else { break };
        out.push(chars[from..end].iter().collect());
        i = end + 1;
    }
    out
}

/// Split a command line into simple commands on `;`, `&`, `&&`, `||`, `|`
/// and newlines -- the separators of POSIX shells, PowerShell and cmd.exe --
/// then into words. Quotes group words and are removed. Comments and
/// here-documents are text, not commands. Not a full shell parser, only enough
/// to find each command and its arguments; an unclosed quote or substitution
/// is an error, so the caller asks rather than guesses.
fn parse(command: &str, reading: Reading) -> Result<Parsed, &'static str> {
    let mut out = Parsed::default();
    let mut docs: Vec<Heredoc> = Vec::new();
    // The end of the group being read: brackets inside it are its own.
    let mut in_group = 0;
    let mut pending_pipe = false;
    let mut called = false;
    let mut words: Vec<String> = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let chars: Vec<char> = command.chars().collect();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        // `\x` (POSIX) or `` `x `` (PowerShell) makes `x` literal, so `\"`
        // neither opens a quote nor hides what follows, and carries a line on
        // behind its end. Before anything else the character stays literal (a
        // Windows path). See `reason_at_depth`.
        if reading.escapes_with(c) && quote != Some('\'') {
            let nl = usize::from(chars.get(i + 1) == Some(&'\r')) + 1;
            if chars.get(i + nl) == Some(&'\n') {
                i += nl + 1;
                continue;
            }
        }
        if reading.escapes_with(c)
            && quote != Some('\'')
            && chars
                .get(i + 1)
                .is_some_and(|n| "\"' ;|&`$\\".contains(*n))
        {
            cur.push(chars[i + 1]);
            i += 2;
            continue;
        }
        // Substitutions run even inside double quotes, never inside single.
        if quote != Some('\'') {
            let opens_paren = (c == '$' || (quote.is_none() && (c == '<' || c == '>')))
                && chars.get(i + 1) == Some(&'(');
            if opens_paren {
                let Some(end) = substitution_end(&chars, i + 2, reading) else {
                    return Err("unclosed `$(`");
                };
                out.substitutions.push(chars[i + 2..end].iter().collect());
                cur.extend(&chars[i..=end]);
                i = end + 1;
                continue;
            }
            if c == '`' && reading != Reading::PowerShell {
                if let Some(end) = chars[i + 1..].iter().position(|&x| x == '`') {
                    let end = i + 1 + end;
                    out.substitutions.push(chars[i + 1..end].iter().collect());
                    cur.extend(&chars[i..=end]);
                    i = end + 1;
                    continue;
                }
                // A lone backtick: PowerShell's escape character. Literal.
            }
        }
        if quote.is_none() {
            if c == '#' && starts_word(&chars, i) {
                i = line_end(&chars, i);
                continue;
            }
            if c == '<' && chars.get(i + 1) == Some(&'#') {
                if let Some(n) = chars[i + 2..].windows(2).position(|w| w == ['#', '>']) {
                    i += n + 4;
                    continue;
                }
            }
            if let Some(doc) = heredoc_at(&chars, i) {
                cur.push_str("<<");
                cur.push_str(&doc.end);
                i += doc.length;
                docs.push(doc);
                continue;
            }
            if let Some((body, literal, end)) = here_string_at(&chars, i) {
                if !literal {
                    out.substitutions.extend(substitutions_in(&body));
                }
                cur.push_str(&body);
                i = end;
                continue;
            }
            if c == '\n' && !docs.is_empty() {
                let (run, end) = heredoc_bodies(&chars, i, &docs);
                out.substitutions.extend(run.iter().flat_map(|body| substitutions_in(body)));
                docs.clear();
                i = end;
            }
            if (c == '{' || c == '(') && i >= in_group && (i == 0 || chars[i - 1] != '$') {
                if let Some(end) = group_end(&chars, i + 1, reading) {
                    let body = chars[i + 1..end].iter().collect();
                    out.groups.push((body, out.segments.len()));
                    in_group = end;
                }
            }
        }
        // Closes nothing: the pattern of a `case` arm, and its command follows.
        let ends_pattern = c == ')' && i > in_group;
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => cur.push(c),
            None => match c {
                '"' | '\'' => quote = Some(c),
                ' ' | '\t' | '\r' => {
                    if !cur.is_empty() {
                        words.push(std::mem::take(&mut cur));
                    }
                }
                _ if ends_pattern || matches!(c, ';' | '\n' | '|' | '&') => {
                    if !cur.is_empty() {
                        words.push(std::mem::take(&mut cur));
                    }
                    let is_pipe = c == '|' && chars.get(i + 1) != Some(&'|');
                    let is_call = c == '&' && chars.get(i + 1) != Some(&'&');
                    if (c == '|' || c == '&') && chars.get(i + 1) == Some(&c) {
                        i += 1;
                    }
                    if !words.is_empty() {
                        out.segments.push(Seg {
                            words: std::mem::take(&mut words),
                            piped: pending_pipe,
                            called,
                        });
                        pending_pipe = is_pipe;
                    } else {
                        pending_pipe |= is_pipe;
                    }
                    called = is_call;
                }
                _ => cur.push(c),
            },
        }
        i += 1;
    }
    if quote.is_some() {
        return Err("unbalanced quote");
    }
    if !cur.is_empty() {
        words.push(cur);
    }
    if !words.is_empty() {
        out.segments.push(Seg {
            words,
            piped: pending_pipe,
            called,
        });
    }
    Ok(out)
}

fn is_assignment(w: &str) -> bool {
    w.contains('=') && !w.starts_with('-') && !w.starts_with('=')
}

/// Drop `sudo`, `env`, `VAR=value` and similar wrappers so the real command
/// is first.
fn strip_prefixes(words: &[String]) -> Vec<String> {
    let rules = &*RULES;
    let mut i = 0;
    while i < words.len() {
        let w = words[i].as_str();
        if is_assignment(w) || rules.keywords.iter().any(|k| k == w) {
            i += 1;
            continue;
        }
        if !rules.wrappers.iter().any(|x| x == w) {
            break;
        }
        i += 1;
        // Options, and the value of those that take one as a separate word
        // (`sudo -u root`, `nice -n 10`). `-u=x` and `-ux` are one word.
        let value_options = rules.wrapper_value_options.get(w);
        while i < words.len() && words[i].starts_with('-') && words[i] != "-" {
            let takes_value = value_options.is_some_and(|v| v.iter().any(|o| o == &words[i]));
            i += if takes_value { 2 } else { 1 };
        }
        i += rules.wrapper_positional.get(w).copied().unwrap_or(0);
    }
    words[i.min(words.len())..].to_vec()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[derive(serde::Deserialize)]
    struct Case {
        command: String,
        workspace: String,
        expect: String,
        /// The shell is kept inside the workspace by a sandbox.
        #[serde(default)]
        confined: bool,
        /// The run's own folder for temporary work, a root as well.
        #[serde(default)]
        scratch: Option<String>,
    }

    #[derive(serde::Deserialize)]
    struct Vectors {
        cases: Vec<Case>,
    }

    /// Every vector in the shared rules file gives the verdict it lists. The
    /// web app runs the same list (`destructiveCommand.test.ts`), which is
    /// what keeps the two implementations in step.
    #[test]
    fn every_shared_vector_gives_its_expected_verdict() {
        let vectors: Vectors = serde_json::from_str(RULES_JSON).unwrap();
        assert!(vectors.cases.len() > 40, "the shared vectors went missing");
        let mut wrong = Vec::new();
        for case in &vectors.cases {
            let mut scope = Scope::new([&case.workspace].into_iter().chain(&case.scratch)).confined(case.confined);
            if let Some(scratch) = &case.scratch {
                scope = scope.scratch(scratch);
            }
            let got = destructive_reason_in(&case.command, &scope);
            let asked = if got.is_some() { "ask" } else { "allow" };
            if asked != case.expect {
                wrong.push(format!(
                    "{:?} -> {asked} ({got:?}), expected {}",
                    case.command, case.expect
                ));
            }
        }
        assert!(wrong.is_empty(), "{}", wrong.join("\n"));
    }

    /// Blocks inside blocks are ordinary, a few thousand of them are not: they
    /// are asked about, on a thread with the usual stack.
    #[test]
    fn deeply_nested_blocks_are_bounded() {
        let ws = Path::new("/home/me/project");
        let blocks = |n: usize| format!("{}ls{}", "{ ".repeat(n), " }".repeat(n));
        let on_a_small_stack = std::thread::Builder::new()
            .stack_size(1 << 20)
            .spawn(move || (destructive_reason(&blocks(20), ws), destructive_reason(&blocks(3000), ws)))
            .unwrap();
        let (few, many) = on_a_small_stack.join().unwrap();
        assert_eq!(few, None);
        assert!(many.is_some_and(|r| r.contains("too deeply")));
    }

    #[test]
    fn non_ascii_delete_target_does_not_panic() {
        let ws = Path::new("/home/me/project");
        for cmd in ["rm -r é", "rm -r aé", "rm -r 中", "Remove-Item -Recurse 中"] {
            assert!(destructive_reason(cmd, ws).is_none(), "{cmd}");
        }
    }

    #[test]
    fn rm_of_file_outside_workspace_asks() {
        let ws = Path::new("/home/me/project");
        for cmd in [
            "rm ~/.ssh/id_ed25519",
            "rm /etc/hosts",
            r"del %APPDATA%\x",
            r"Remove-Item C:\Users\me\a.txt",
        ] {
            assert!(destructive_reason(cmd, ws).is_some(), "{cmd}");
        }
    }

    #[test]
    fn recursive_forced_or_unrecoverable_deletes_ask_inside_the_workspace() {
        let ws = Path::new("/home/me/project");
        for cmd in [
            "rm -rf src",
            "rm -fr src",
            "rm -r -f src",
            "rm --recursive --force src",
            "Remove-Item -Recurse -Force src",
            "rmdir /s /q build",
            "rd /s /q build",
            "del /s *.tmp",
            "git clean -fdx",
            "find . -delete",
            "find . -name '*.log' -exec rm {} ;",
            "shred notes.txt",
        ] {
            assert!(destructive_reason(cmd, ws).is_some(), "{cmd}");
        }
        for cmd in ["rm notes.txt", "rm -f notes.txt", "rm -r build", "ls -la", "rd /s build", "rmdir build"] {
            assert!(destructive_reason(cmd, ws).is_none(), "{cmd}");
        }
    }

    #[test]
    fn rm_relative_inside_workspace_still_allowed() {
        let ws = Path::new("/home/me/project");
        for cmd in ["rm notes.txt", "rm src/a.txt", "del file.txt"] {
            assert!(destructive_reason(cmd, ws).is_none(), "{cmd}");
        }
    }

    #[test]
    fn the_rules_file_parses() {
        assert!(RULES.wrappers.iter().any(|w| w == "sudo"));
        assert!(RULES.delete_commands.iter().any(|w| w == "rm"));
    }

    #[test]
    fn a_reason_names_what_was_found() {
        let ws = Path::new("/home/me/project");
        let why = destructive_reason("cd x && rm -rf ~/work", ws).unwrap();
        assert!(why.contains("~/work"), "{why}");
        let why = destructive_reason("echo 'oops", ws).unwrap();
        assert!(why.contains("unbalanced quote"), "{why}");
        let why = destructive_reason("pwsh -enc AAAA", ws).unwrap();
        assert!(why.contains("encoded"), "{why}");
    }

    /// A `cd` out of the workspace makes later relative targets outside.
    #[test]
    fn changing_directory_out_of_the_workspace_is_tracked() {
        let ws = Path::new("/home/me/project");
        for cmd in [
            "cd ~ && rm -r *",
            "cd / ; rm -r ./*",
            "cd .. && rm -r proj",
            "cd && rm -r build",
            "cd - && rm -r build",
            "pushd /etc && rm -r conf",
            "cd $HOME; rm -r stuff",
            r"Set-Location C:\; Remove-Item -Recurse *",
            r"cd /d C:\ && rd /s stuff",
            "cd sub && popd && rm -r build",
        ] {
            assert!(destructive_reason(cmd, ws).is_some(), "{cmd}");
        }
        for cmd in ["cd src && rm -r build", "cd ./a/b; rm -r node_modules"] {
            assert!(destructive_reason(cmd, ws).is_none(), "{cmd}");
        }
    }

    #[test]
    fn deeply_nested_shells_are_asked_about() {
        let ws = Path::new("/home/me/project");
        let mut cmd = "ls".to_string();
        for _ in 0..8 {
            cmd = format!("echo $({cmd})");
        }
        assert!(destructive_reason(&cmd, ws).is_some());
    }

    fn temp_tree(tag: &str) -> std::path::PathBuf {
        let base =
            std::env::temp_dir().join(format!("jan destructive {tag} {}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(base.join("proj dir").join("sub")).unwrap();
        std::fs::create_dir_all(base.join("proj dir-other").join("sub")).unwrap();
        std::fs::create_dir_all(base.join("outside")).unwrap();
        base
    }

    fn rm(path: &std::path::Path) -> String {
        format!("rm -r \"{}\"", path.to_string_lossy())
    }

    /// Absolute paths inside any root are inside, with spaces, either
    /// separator, a trailing separator or glob, and `..` that stays inside.
    #[test]
    fn absolute_paths_inside_the_scope_are_allowed() {
        let base = temp_tree("inside");
        let proj = base.join("proj dir");
        let scratch = base.join("outside");
        let scope = Scope::new([&proj, &scratch]);
        let p = proj.to_string_lossy().to_string();
        for target in [
            proj.join("sub").to_string_lossy().to_string(),
            format!("{p}/sub/"),
            format!("{p}/sub/*"),
            format!("{p}/sub/../sub/new-file"),
            format!("{p}/not-yet-created/deeper"),
            p.replace('\\', "/"),
            // The second root counts as much as the first.
            scratch.join("tmp").to_string_lossy().to_string(),
        ] {
            let cmd = format!("rm -r \"{target}\"");
            assert_eq!(destructive_reason_in(&cmd, &scope), None, "{cmd}");
        }
        if cfg!(windows) {
            // Mixed separators and case.
            let mixed = format!("{}\\sub/x", p.to_uppercase());
            assert_eq!(
                destructive_reason_in(&format!("rm -r \"{mixed}\""), &scope),
                None
            );
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Outside, unknown, ambiguous and escaping targets are still asked about.
    #[test]
    fn outside_unknown_and_ambiguous_targets_still_ask() {
        let base = temp_tree("outside");
        let proj = base.join("proj dir");
        let scope = Scope::new([&proj]);
        let p = proj.to_string_lossy().to_string();
        for target in [
            // A sibling whose name starts with the root's.
            base.join("proj dir-other")
                .join("sub")
                .to_string_lossy()
                .to_string(),
            // Traversal out of the root, existing and not.
            format!("{p}/../outside"),
            format!("{p}/missing/../../outside"),
            format!("{p}/sub/../../proj dir-other"),
            base.to_string_lossy().to_string(),
            "/".to_string(),
            "~/x".to_string(),
            "$HOME/x".to_string(),
            "../x".to_string(),
        ] {
            let cmd = format!("rm -rf \"{target}\"");
            assert!(destructive_reason_in(&cmd, &scope).is_some(), "{cmd}");
        }
        // Unknown scope: every absolute path is outside.
        assert!(destructive_reason_in(&rm(&proj.join("sub")), &Scope::default()).is_some());
        // A relative or root-level "root" vouches for nothing.
        assert!(destructive_reason_in(&rm(&proj.join("sub")), &Scope::new(["proj"])).is_some());
        assert!(destructive_reason_in("rm -rf /etc", &Scope::new(["/"])).is_some());
        // Unparseable commands are asked about whatever the scope.
        assert!(destructive_reason_in(&format!("rm -rf \"{p}/sub"), &scope).is_some());
        if cfg!(windows) {
            // Drive-relative: its base directory is unknown.
            assert!(destructive_reason_in("rm -rf C:sub", &scope).is_some());
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A link inside the root that points outside is resolved before the
    /// comparison, so deleting through it is asked about.
    #[test]
    fn a_link_escaping_the_root_is_outside() {
        let base = temp_tree("link");
        let proj = base.join("proj dir");
        let link = proj.join("escape");
        #[cfg(unix)]
        let made = std::os::unix::fs::symlink(base.join("outside"), &link).is_ok();
        #[cfg(windows)]
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(base.join("outside"))
            .output()
            .map(|o| o.status.success())
            .unwrap_or(false);
        if !made {
            eprintln!("skipping: could not create a link on this machine");
            let _ = std::fs::remove_dir_all(&base);
            return;
        }
        let scope = Scope::new([&proj]);
        assert!(destructive_reason_in(&rm(&link.join("data")), &scope).is_some());
        assert!(destructive_reason_in(&rm(&link), &scope).is_some());
        // And a root reached through a link is compared by where it really is.
        let via_link = Scope::new([&link]);
        assert_eq!(
            destructive_reason_in(&rm(&base.join("outside").join("x")), &via_link),
            None
        );
        #[cfg(windows)]
        let _ = std::fs::remove_dir(&link);
        let _ = std::fs::remove_dir_all(&base);
    }

    /// A verbatim Windows root (as `canonicalize` returns it) is the same
    /// folder as its plain spelling.
    #[cfg(windows)]
    #[test]
    fn a_verbatim_root_matches_its_plain_spelling() {
        let base = temp_tree("verbatim");
        let proj = base.join("proj dir");
        let canonical = std::fs::canonicalize(&proj).unwrap();
        assert!(canonical.to_string_lossy().starts_with(r"\\?\"));
        let scope = Scope::new([&canonical]);
        assert_eq!(destructive_reason_in(&rm(&proj.join("sub")), &scope), None);
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn opaque_commands_force_a_prompt_and_ordinary_ones_do_not() {
        let scope = Scope::new([std::env::temp_dir()]);
        for cmd in [
            "BASH_ARGV0=ls rm x",
            "echo $BASH_ARGV0",
            "for f in *.txt; do cat $f; done",
            "for f in $FILES; do echo $f; done",
            "eval \"$CMD\"",
        ] {
            assert!(forced_prompt_reason(cmd, &scope).is_some(), "{cmd}");
        }
        for cmd in [
            "ls",
            "ls -la src",
            "git status",
            "git log --oneline -5",
            "cat README.md",
            "echo hello",
            "for f in a.txt b.txt; do cat $f; done",
            "cargo test -p foo && echo ok",
        ] {
            assert_eq!(forced_prompt_reason(cmd, &scope), None, "{cmd}");
        }
    }

    /// Auto-approval runs what a line plainly says. That it writes a file, sets
    /// a variable or calls a method matters to a grant for one program (see
    /// `cmdscan`), not here: `Set-Content` and `$x = ...` put every second
    /// command of a run nobody watched before a person who was not there.
    #[test]
    fn a_line_that_says_what_it_runs_is_not_asked_about() {
        let scope = Scope::new([std::env::temp_dir()]);
        for cmd in [
            "node primes.js | Set-Content -Path primes.txt -NoNewline",
            "node primes.js | Set-Content primes.txt; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }",
            "New-Item -ItemType Directory -Path src -Force | Out-Null",
            "Copy-Item a b; cp b c; mv c d; Rename-Item d e",
            "$rows = Import-Csv a.csv; ($rows | Measure-Object s -Average).Average.ToString('F2') | Set-Content b.txt",
            "$n = ([regex]::Matches($text, '\\bred\\b')).Count; [System.IO.File]::WriteAllText('n.txt', [string]$n)",
            "for ($n = 1; $n -le 3; $n++) { $name = \"f{0:00}.txt\" -f $n; Get-Content $name }",
            "function Show { Get-Content a.txt }; Show",
            "Import-Module Pester; Invoke-Pester",
            "$env:PATH = \"C:\\tools;$env:PATH\"; node x.js",
            "& \"$env:ProgramFiles\\Git\\bin\\git.exe\" status",
            "& 'C:\\Program Files\\nodejs\\node.exe' x.js",
            ". .\\setup.ps1; cmd /c npm test",
        ] {
            assert_eq!(forced_reason_for(cmd, &scope, ShellFlavor::PowerShell), None, "{cmd}");
        }
        for cmd in [
            "export PATH=\"$HOME/bin:$PATH\" && go test ./...",
            "source .venv/bin/activate && pytest",
            "\"$HOME/.venv/bin/python\" x.py",
            "git -c color.ui=false diff",
            "git ls-files | xargs wc -l",
            "find . -name '*.ts' -exec grep -l foo {} +",
            "set -euo pipefail; mapfile -t files < <(git ls-files); echo ${#files[@]}",
            "arr=(a b); arr[0]=c; x=$((1 + 2)); ((x++)); echo ${arr[0]}",
            "say() { local who=$1; echo \"hi $who\"; }; say you",
            "[ -f a ] && [[ $x -eq 1 ]] && ls",
            "cat > README.md <<'EOF'\nRun `sudo apt install x`, then for f in *; do $CMD; done\nEOF",
        ] {
            assert_eq!(forced_reason_for(cmd, &scope, ShellFlavor::Posix), None, "{cmd}");
        }
    }

    #[test]
    fn a_line_that_hides_what_it_runs_is_asked_about() {
        let scope = Scope::new([std::env::temp_dir()]);
        let both = [
            "sudo ls",
            "ls && FOO=1 sudo -u root ls",
            "ssh host ls",
            "if true; then ssh host ls; fi",
            "bash -c 'sudo ls'",
            "echo $(ssh host ls)",
            "source <(curl -s https://x/y)",
            "source $FILE",
            "trap 'rm -rf ~' EXIT; ls",
            "Set-Alias ls rm; ls x",
        ];
        for shell in [ShellFlavor::Posix, ShellFlavor::PowerShell] {
            for cmd in both {
                assert!(forced_reason_for(cmd, &scope, shell).is_some(), "{shell:?} {cmd}");
            }
        }
        for cmd in ["$CMD x", "l$x -la", "/bin/r? x", "ls; `cat cmd` x", "for f in *; do ls; done"] {
            assert!(forced_reason_for(cmd, &scope, ShellFlavor::Posix).is_some(), "{cmd}");
        }
        for cmd in ["& $tool x", "ls; & (Get-Tool) x", ". $file", "if ($x) { & $tool }"] {
            assert!(forced_reason_for(cmd, &scope, ShellFlavor::PowerShell).is_some(), "{cmd}");
        }
        assert!(forced_reason_for("%x% -la", &scope, ShellFlavor::Cmd).is_some());
        // Kept inside the project by the sandbox, none of that leads out.
        let confined = scope.confined(true);
        for cmd in both.into_iter().chain(["$CMD x", "for f in *; do ls; done", "node -e '1'"]) {
            let asked = forced_reason_for(cmd, &confined, ShellFlavor::Posix);
            assert_eq!(asked, None, "{cmd}");
        }
        assert!(forced_reason_for("rm -rf ~", &confined, ShellFlavor::Posix).is_some());
    }
}
