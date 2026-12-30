//! Why a shell command failed, classified before anything is said about it.
//!
//! The sandbox hint used to be appended whenever a failed command's output
//! contained a denial-looking phrase. On Windows PowerShell that misfired on
//! the commonest mistake a model makes there: writing cmd's `2>nul`. PowerShell
//! reads `nul` as a file name, opens `\\.\nul` to write it, and reports "Access
//! to the path '\\.\nul' is denied". Told the sandbox had refused, the model
//! concluded its sandbox forbade what it wanted and gave up, when the fix was
//! `2>$null`.
//!
//! So a failure is classified first, from the command as well as its output,
//! and only a failure the sandbox actually caused gets the sandbox hint. Only
//! a file-access denial is something `request_access` can fix; syntax errors,
//! missing commands, missing paths, device files and network refusals are not.

use super::proc::ShellFlavor;

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum FailureClass {
    /// cmd's `nul` redirection used in PowerShell. Carries the construct seen.
    CmdNulRedirect(String),
    /// A write to or open of a device path (`\\.\...`, `/dev/...`) failed.
    DeviceFile,
    /// The program does not exist in this shell.
    MissingCommand,
    /// A path the command named does not exist.
    NotFound,
    /// Outbound network was refused or name resolution failed.
    Network,
    /// A file or folder could not be read or written: what the sandbox does.
    FileAccessDenied,
    /// Nothing recognizable.
    Other,
}

/// Every cmd-style `nul` redirection in `command`, outside quotes: `>nul`,
/// `2>nul`, `1>nul`, `>>nul`, `2>>NUL`, `*>nul`, with or without a space.
pub fn cmd_nul_redirects(command: &str) -> Vec<String> {
    let chars: Vec<char> = command.chars().collect();
    let mut found = Vec::new();
    let mut quote: Option<char> = None;
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        match quote {
            Some(q) if c == q => quote = None,
            Some(_) => {}
            None if c == '\'' || c == '"' => quote = Some(c),
            None if c == '>' => {
                // The descriptor digit (or `*`) directly before `>`.
                let start = if i > 0 && (chars[i - 1].is_ascii_digit() || chars[i - 1] == '*') {
                    i - 1
                } else {
                    i
                };
                let mut j = i + 1;
                if j < chars.len() && chars[j] == '>' {
                    j += 1;
                }
                while j < chars.len() && chars[j] == ' ' {
                    j += 1;
                }
                let word_end = (j..chars.len())
                    .find(|&k| {
                        let ch = chars[k];
                        ch.is_whitespace() || matches!(ch, ';' | '|' | '&' | ')' | '}')
                    })
                    .unwrap_or(chars.len());
                let word: String = chars[j..word_end].iter().collect();
                if word.eq_ignore_ascii_case("nul") || word.eq_ignore_ascii_case("nul:") {
                    let text: String = chars[start..word_end].iter().collect();
                    found.push(text.split_whitespace().collect::<Vec<_>>().join(""));
                }
                i = word_end.max(i + 1);
                continue;
            }
            None => {}
        }
        i += 1;
    }
    found
}

/// The PowerShell spelling of a cmd `nul` redirection.
pub fn powershell_equivalent(construct: &str) -> String {
    let lower = construct.to_ascii_lowercase();
    let head = lower.trim_end_matches(':').trim_end_matches("nul");
    // `>>` appends to a file; to `$null` it is the same as `>`.
    let head = head.replace(">>", ">");
    match head.as_str() {
        ">" | "1>" => "| Out-Null  (or >$null)".to_string(),
        "*>" => "*>$null".to_string(),
        other => format!("{other}$null"),
    }
}

/// The refusal returned instead of running a PowerShell command that uses
/// cmd's `nul`. Structured so the model can fix the command in one step.
pub fn cmd_nul_refusal(constructs: &[String]) -> String {
    let fixes: Vec<String> = constructs
        .iter()
        .map(|c| format!("`{c}` -> `{}`", powershell_equivalent(c)))
        .collect();
    format!(
        "ERROR [shell_syntax]: this command uses cmd.exe redirection to `nul` ({}), but \
         commands here run in PowerShell. In PowerShell `nul` is not the null device: it \
         is treated as a file name and the redirect fails with \"Access to the path \
         '\\\\.\\nul' is denied\". That is a syntax problem, not a sandbox restriction. \
         Nothing was run.\n\
         Fix: {}. Then run the command again.",
        constructs.join(", "),
        fixes.join("; ")
    )
}

/// The output of a command whose exit code of 1 is an answer, with the answer in words
/// in place of `[exit 1]`; `None` where the command failed.
///
/// `grep` without a hit, `test -f` for a file that is not there and `diff` for files that
/// are not the same end like that. They counted as failed commands, and a run that
/// searches a lot was ended for its failures.
///
/// Alone and after `;` the 1 is that of the last command. In a chain it may come from any,
/// so there every one has to be a question, or something that says why it fails.
///
/// `own_programs` is set where the sandbox hides the programs of the computer: that
/// `pgrep` finds none is no answer about those.
pub fn answered(command: &str, out: &str, flavor: ShellFlavor, own_programs: bool) -> Option<String> {
    const NOTHING: &str = "nothing was found, the answer is no";
    let said = out.trim().strip_suffix("[exit 1]")?.trim_end();
    // The scan takes `command` for a wrapper and gives the name behind it.
    let text = command.replace("command -v ", "which ");
    // `! grep` turns the answer around.
    if text.split([';', '|', '&', '\n']).any(|part| part.trim_start().starts_with('!')) {
        return None;
    }
    let program = |command: &str| {
        let word = command.split_whitespace().next().unwrap_or_default().trim_matches(['\'', '"']);
        let name = word.rsplit(['/', '\\']).next().unwrap_or_default().to_ascii_lowercase();
        name.strip_suffix(".exe").map(str::to_string).unwrap_or(name)
    };
    let says = |command: &str| match program(command).as_str() {
        "grep" | "egrep" | "fgrep" | "zgrep" | "rg" | "ag" | "ack" | "findstr" | "which" => Some(NOTHING),
        "pgrep" | "pidof" | "lsof" | "fuser" => Some(NOTHING),
        "nc" if command.split_whitespace().any(|word| word.starts_with('-') && word.contains('z')) => Some(NOTHING),
        "test" | "[" | "[[" => Some("the answer is no"),
        "diff" | "cmp" => Some("the two are different"),
        "git" => super::git_tool::exit_one_says(command),
        _ => None,
    };
    let fails_aloud = |command: &str| {
        matches!(
            program(command).as_str(),
            "cd" | "pushd" | "echo" | "printf" | "export" | "cat" | "ls" | "find" | "head" | "tail" | "sort" | "wc" | "ps" | "ss" | "netstat"
        )
    };
    let commands = super::cmdscan::simple_commands(&text);
    let chained = ["&&", "||", "set -", "pipefail"].iter().any(|link| text.contains(link));
    let (asked, answer) = if chained {
        if !commands.iter().all(|c| says(c).is_some() || fails_aloud(c)) {
            return None;
        }
        commands.iter().rev().find_map(|c| Some((program(c), says(c)?)))?
    } else {
        let last = commands.last()?;
        (program(last), says(last)?)
    };
    // What was printed may be the reason of a failure. PowerShell also ends with 1 for an
    // error before the last command, and `lsof` for one of its own.
    if !said.is_empty() {
        let lower = said.to_lowercase();
        let complains = ["no such file", "denied", "not permitted", "not found", "cannot ", "can't ", "invalid ", "usage:"].iter().any(|w| lower.contains(w));
        let conclusive = !chained && !matches!(asked.as_str(), "lsof" | "fuser");
        if flavor == ShellFlavor::PowerShell || (complains && !conclusive) {
            return None;
        }
    }
    let looks_at_programs =
        |command: &String| matches!(program(command).as_str(), "ps" | "pgrep" | "pidof" | "lsof" | "fuser" | "ss" | "netstat" | "nc");
    let answer = if own_programs && commands.iter().any(looks_at_programs) {
        "nothing was found, but a command here may only see the programs and ports of its own sandbox. Ask about those of the computer with the host_query tool"
    } else {
        answer
    };
    Some(if said.is_empty() {
        format!("(exit 1 without output: {answer}. This is not an error.)")
    } else {
        // Whose exit code it is: with `npm test; grep zzz a.txt` not that of the tests.
        format!("{said}\n(exit 1 of `{asked}`: {answer}. This is not an error.)")
    })
}

/// Programs that are given code, data or a pattern as an argument.
const TAKES_TEXT: &[&str] = &[
    "node", "deno", "bun", "python", "python3", "py", "ruby", "perl", "php", "git", "gh", "rg", "grep", "findstr", "sed",
    "awk", "jq", "curl", "docker", "kubectl", "sqlite3", "psql", "ssh", "wsl", "npx",
];

/// What to say when `command` hands a program an argument with double quotes in it.
/// Windows PowerShell takes them out: `node -e 'require("fs")'` runs `require(fs)`, and
/// `rg 'name="x"'` looks for `name=x` without a word. With `\"` one gets through.
/// PowerShell 7 hands them on.
pub fn lost_quotes_note(command: &str) -> Option<String> {
    for line in super::cmdscan::simple_commands(command) {
        let Some(words) = crate::resource::split_words(&line) else { continue };
        let Some((program, arguments)) = words.split_first() else { continue };
        let name = program.rsplit(['/', '\\']).next().unwrap_or(program).to_ascii_lowercase();
        // `curl` alone is `Invoke-WebRequest` there, which keeps them.
        let program = name.strip_suffix(".exe").unwrap_or(&name);
        if !TAKES_TEXT.contains(&program) || name == "curl" {
            continue;
        }
        for argument in arguments {
            let Some(at) = argument.char_indices().find(|&(i, c)| c == '"' && !argument[..i].ends_with('\\')).map(|(i, _)| i) else {
                continue;
            };
            let inside: String = argument[at + 1..].chars().take_while(|&c| c != '"' && c != '\n').take(40).collect();
            let end = if argument[at + 1 + inside.len()..].starts_with('"') { "\"" } else { "" };
            return Some(format!(
                "\n[shell: Windows PowerShell takes the double quotes out of the arguments of a program: `\"{inside}{end}` reached \
                 {program} as `{inside}`. Put a backslash before each, as in '{{\\\"a\\\":1}}', or use single quotes inside \
                 double ones, as in node -e \"require('fs')\", or save the text to a file and pass that.]"
            ));
        }
    }
    None
}

const MISSING_COMMAND: &[&str] = &[
    "is not recognized as the name of a cmdlet",
    "is not recognized as a name of a cmdlet",
    "is not recognized as an internal or external command",
    "command not found",
    "commandnotfoundexception",
];

const NOT_FOUND: &[&str] = &[
    "cannot find path",
    "because it does not exist",
    "no such file or directory",
    "the system cannot find the path specified",
    "the system cannot find the file specified",
    "could not find a part of the path",
    "itemnotfoundexception",
    "pathnotfound",
];

const NETWORK: &[&str] = &[
    "network is unreachable",
    "temporary failure in name resolution",
    "could not resolve host",
    "name or service not known",
    "forbidden by its access permissions",
    "no such host is known",
    "attempt was made to access a socket",
    "unable to connect to the remote server",
    "the remote name could not be resolved",
    "connection refused",
];

const FILE_DENIED: &[&str] = &[
    "operation not permitted",
    "permission denied",
    "access is denied",
    "read-only file system",
    "not permitted",
    "unauthorizedaccessexception",
    "access to the path",
    "bwrap:",
    "sandbox",
    "seccomp",
    "landlock",
    "the requested operation requires elevation",
];

/// Device paths a denial may name. A denial on one of these is never about a
/// folder the user could grant.
fn names_device(lower: &str) -> bool {
    lower.contains(r"'\\.\")
        || lower.contains(r"\\.\nul")
        || lower.contains("/dev/null")
        || lower.contains("'/dev/")
        || lower.contains(r"\\.\pipe")
        // A program that opens the null device by its DOS name: Go prints
        // `open NUL: Access is denied.`, .NET and others quote it.
        || lower.contains("open nul:")
        || lower.contains("nul: access is denied")
        || lower.contains("'nul'")
        || lower.contains("\"nul\"")
}

/// Classify a failed command's output. `command` matters: the same "access
/// denied" means different things after `2>nul` in PowerShell and after
/// `cat ~/.ssh/config`.
pub fn classify(command: &str, output: &str, flavor: ShellFlavor) -> FailureClass {
    let lower = output.to_lowercase();
    if flavor == ShellFlavor::PowerShell {
        let redirects = cmd_nul_redirects(command);
        if !redirects.is_empty() {
            return FailureClass::CmdNulRedirect(redirects.join(", "));
        }
        if lower.contains(r"\\.\nul") {
            return FailureClass::CmdNulRedirect("nul".to_string());
        }
    }
    if names_device(&lower) {
        return FailureClass::DeviceFile;
    }
    if MISSING_COMMAND.iter().any(|m| lower.contains(m)) {
        return FailureClass::MissingCommand;
    }
    if NETWORK.iter().any(|m| lower.contains(m)) {
        return FailureClass::Network;
    }
    // A denial beats "not found": a sandboxed read of a hidden home can print
    // both, and the denial is the cause.
    if FILE_DENIED.iter().any(|m| lower.contains(m)) {
        return FailureClass::FileAccessDenied;
    }
    if NOT_FOUND.iter().any(|m| lower.contains(m)) {
        return FailureClass::NotFound;
    }
    FailureClass::Other
}

/// `out` without `denied`, the system's words for a refusal, where they come from the
/// start file that npm writes for a program: it sends the output of one `goto` to
/// NUL, which some machines refuse to the sandbox, and runs the program all the same.
///
/// Only as the first word of a script or of `npx`, where neither a command of cmd's
/// own nor the program can have said it, and not where nothing came after it in a
/// command that failed: that program was not started.
pub fn without_start_file_denials(command: &str, out: &str, denied: &str) -> String {
    let lines: Vec<&str> = out.split('\n').collect();
    let own_words = |line: &str| {
        let line = line.trim();
        !line.is_empty() && line != denied && !NOT_OF_THE_PROGRAM.iter().any(|start| line.starts_with(start))
    };
    let failed = !out.trim_end().ends_with("[exit 0]");
    // Until the first line of its output, a package runner speaks for the program.
    let mut starts = command.split(|c: char| !c.is_ascii_alphanumeric()).any(|word| PACKAGE_RUNNERS.contains(&word));
    let mut kept = Vec::with_capacity(lines.len());
    for (at, line) in lines.iter().enumerate() {
        let said = line.trim();
        if said == denied && starts && (!failed || lines[at + 1..].iter().any(|later| own_words(later))) {
            continue;
        }
        if !said.is_empty() {
            let script = said.strip_prefix("> ").or_else(|| said.strip_prefix("$ "));
            starts = script.is_some_and(|script| {
                let first = script.split_whitespace().next().unwrap_or_default().to_ascii_lowercase();
                !CMD_COMMANDS.contains(&first.as_str())
            });
        }
        kept.push(*line);
    }
    kept.join("\n")
}

const PACKAGE_RUNNERS: [&str; 5] = ["npm", "npx", "pnpm", "yarn", "bunx"];

/// How the lines start that Flint and the package runners add to a program's output.
const NOT_OF_THE_PROGRAM: [&str; 6] = ["[exit", "[sandbox", "npm error", "npm ERR!", "error Command", "info Visit"];

/// Commands of cmd itself that can be refused.
const CMD_COMMANDS: [&str; 18] = [
    "call", "cd", "chdir", "copy", "del", "echo", "erase", "for", "if", "md", "mkdir", "mklink", "move", "rd", "ren",
    "rename", "rmdir", "type",
];

/// A one-line identity for the shell, prefixed to non-POSIX output so the
/// model writes the next command in the right syntax.
pub fn shell_banner(flavor: ShellFlavor, description: &str) -> Option<String> {
    match flavor {
        ShellFlavor::PowerShell => Some(format!(
            "[shell: PowerShell ({description}). Use PowerShell syntax: `2>$null` / `| Out-Null` \
             to discard output (not cmd's `2>nul`), `$env:NAME` for variables, `;` to chain.]\n"
        )),
        _ => None,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn finds_every_cmd_nul_spelling() {
        assert_eq!(cmd_nul_redirects("findstr x f 2>nul"), vec!["2>nul"]);
        assert_eq!(cmd_nul_redirects("dir >nul"), vec![">nul"]);
        assert_eq!(cmd_nul_redirects("dir 1>NUL"), vec!["1>NUL"]);
        assert_eq!(cmd_nul_redirects("dir 2>> nul; ls"), vec!["2>>nul"]);
        assert_eq!(cmd_nul_redirects("x *>nul"), vec!["*>nul"]);
        assert_eq!(cmd_nul_redirects("a 2>nul; b >nul").len(), 2);
    }

    #[test]
    fn leaves_powershell_null_and_quoted_text_alone() {
        assert!(cmd_nul_redirects("ls C:\\x 2>$null").is_empty());
        assert!(cmd_nul_redirects("ls | Out-Null").is_empty());
        assert!(cmd_nul_redirects("echo '2>nul'").is_empty());
        assert!(cmd_nul_redirects("echo \"a >nul b\"").is_empty());
        assert!(cmd_nul_redirects("cat file > null.txt").is_empty());
        assert!(cmd_nul_redirects("cat file > nullable").is_empty());
    }

    #[test]
    fn suggests_the_exact_powershell_form() {
        assert_eq!(powershell_equivalent("2>nul"), "2>$null");
        assert_eq!(powershell_equivalent("2>>nul"), "2>$null");
        assert_eq!(powershell_equivalent("*>nul"), "*>$null");
        assert!(powershell_equivalent(">nul").contains("Out-Null"));
        let r = cmd_nul_refusal(&["2>nul".to_string()]);
        assert!(r.contains("`2>$null`"));
        assert!(r.contains("not a sandbox restriction"));
        assert!(r.contains("Nothing was run"));
    }

    /// The exact output from the report that started this.
    const REPORTED: &str = "out-file : Access to the path '\\\\.\\nul' is denied.\n\
        At line:1 char:218\n    + CategoryInfo : OpenError: (:) [Out-File], UnauthorizedAccessException\n[exit 1]";

    #[test]
    fn powershell_nul_denial_is_syntax_not_sandbox() {
        let class = classify(
            "findstr /S /I \"caveman\" C:\\x\\settings.json 2>nul; ls C:\\x 2>$null",
            REPORTED,
            ShellFlavor::PowerShell,
        );
        assert_eq!(class, FailureClass::CmdNulRedirect("2>nul".to_string()));
        // Even when the command text is not available, the device path says it.
        assert_eq!(
            classify("", REPORTED, ShellFlavor::PowerShell),
            FailureClass::CmdNulRedirect("nul".to_string())
        );
        // Under any other shell a `\\.\` denial is a device error, still not
        // something to grant.
        assert_eq!(classify("", REPORTED, ShellFlavor::Cmd), FailureClass::DeviceFile);
    }

    #[test]
    fn genuine_file_denials_stay_sandbox_denials() {
        let ps = "Get-Content : Access to the path 'C:\\Users\\me\\notes.txt' is denied.\n\
                  + CategoryInfo : PermissionDenied: (...) UnauthorizedAccessException\n[exit 1]";
        assert_eq!(
            classify("Get-Content C:\\Users\\me\\notes.txt", ps, ShellFlavor::PowerShell),
            FailureClass::FileAccessDenied
        );
        assert_eq!(
            classify("cat /home/me/x", "cat: /home/me/x: Permission denied\n[exit 1]", ShellFlavor::Posix),
            FailureClass::FileAccessDenied
        );
    }

    /// npm's start file for `vitest` says it on this line and runs the program all
    /// the same. A plain failing test was put down to the sandbox because of it.
    #[test]
    fn what_npms_start_files_say_about_nul_is_left_out() {
        let clean = |command: &str, out: &str| without_start_file_denials(command, out, "Access is denied.");
        let test = "\n> shop@1.0.0 test\n> vitest run\n\nAccess is denied.\n\n RUN  v5\n 1 failed\n[exit 1]";
        assert_eq!(clean("npm test", test), test.replace("Access is denied.\n", ""));
        assert_eq!(classify("npm test", &clean("npm test", test), ShellFlavor::PowerShell), FailureClass::Other);
        // Two programs in one script, and one that has nothing to say.
        let two = "> a@1 build\r\n> tsc -b && vite build\r\n\r\nAccess is denied.\r\nAccess is denied.\r\nbuilt\r\n[exit 0]";
        assert!(!clean("cd x; npm run build", two).contains("denied"));
        assert_eq!(clean("npm run check", "> a@1 check\n> tsc\n\nAccess is denied.\n[exit 0]"), "> a@1 check\n> tsc\n\n[exit 0]");
        assert_eq!(clean("npx vitest run", "Access is denied.\n RUN  v5\n[exit 1]"), " RUN  v5\n[exit 1]");
        assert_eq!(clean("yarn test", "$ jest\nAccess is denied.\nPASS\n[exit 0]"), "$ jest\nPASS\n[exit 0]");
    }

    #[test]
    fn a_denial_that_ended_the_command_is_kept() {
        for (command, out) in [
            // What cmd's own commands say, and a program that could not be started.
            ("npm run build", "> a@1 build\n> mkdir dist && vite build\n\nAccess is denied.\nnpm error code 1\n[exit 1]"),
            ("npm run build", "> a@1 build\n> DEL old && vite build\n\nAccess is denied.\nbuilt\n[exit 0]"),
            ("npm start", "> a@1 start\n> node server.js\n\nAccess is denied.\nnpm error code 1\nnpm error path x\n[exit 1]"),
            ("npm start", "> a@1 start\n> node server.js\n\nAccess is denied.\n[exit 1]"),
            // Later in the output it is the program's own, and so without npm.
            ("npm test", "> a@1 test\n> jest\n\ncopying\nAccess is denied.\nPASS\n[exit 1]"),
            ("npm test", "> a@1 test\n> jest\n\nopen x: Access is denied.\nPASS\n[exit 1]"),
            ("cmd /c copy a b", "Access is denied.\n        0 file(s) copied.\n[exit 1]"),
        ] {
            assert_eq!(without_start_file_denials(command, out, "Access is denied."), out);
        }
    }

    #[test]
    fn a_search_without_a_hit_is_an_answer() {
        let answer = |command: &str, out: &str| answered(command, out, ShellFlavor::Posix, false);
        for (command, said, says) in [
            ("grep -rn zzz src", "", "nothing was found"),
            ("grep -c zzz a.txt", "0", "nothing was found"),
            ("cd src && cat a.txt | grep zzz", "", "nothing was found"),
            ("npm run build; grep zzz dist/a.js", "built in 3 s, 2 files not found", "exit 1 of `grep`: nothing was found"),
            ("/usr/bin/grep 'a;b' a.txt", "", "nothing was found"),
            ("git grep zzz", "", "nothing was found"),
            ("rg zzz", "", "nothing was found"),
            ("which pnpm", "", "nothing was found"),
            ("command -v pnpm && echo there", "", "nothing was found"),
            ("lsof -ti:3000", "", "nothing was found"),
            ("nc -z localhost 3000", "", "nothing was found"),
            ("[ -f a.txt ] && echo there", "", "the answer is no"),
            ("[ -d dist ] && echo built; [ -f yarn.lock ] && echo yarn", "built", "the answer is no"),
            ("[ ! -f a.txt ]", "", "the answer is no"),
            ("diff a.txt b.txt", "2c2\n< not found\n---\n> three", "are different"),
            ("cd app && diff -u a.txt b.txt", "--- a.txt\n+++ b.txt", "are different"),
            ("cmp -s a.txt b.txt", "", "are different"),
            ("cd app && git diff --quiet && echo same", "", "there are changes"),
            ("git merge-base --is-ancestor a b", "", "not an ancestor"),
        ] {
            let text = answer(command, &format!("{said}\n[exit 1]\n")).unwrap_or_default();
            assert!(text.starts_with(said) && text.contains(says) && text.contains("not an error") && !text.contains("[exit"), "{command}: {text}");
            assert_eq!(answer(command, "[exit 2]"), None, "{command}");
        }
        // Here the 1 may be that of another program, or means something else.
        for (command, said) in [
            ("npm run build >/dev/null 2>&1 && grep zzz dist/a.js", ""),
            ("npm test && diff a.txt b.txt", "1 failed"),
            ("set -e; npm test; grep zzz a.txt", "1 failed"),
            ("cd nothere && diff a.txt b.txt", "bash: cd: nothere: No such file or directory"),
            ("! grep -q one a.txt", ""),
            ("lsof -i :x", "lsof: unacceptable port specification in: -i :x\nusage: [-?abhlnNoOPRtUvVX]"),
            ("node check.js", ""),
            ("grep zzz a.txt; exit 1", ""),
            ("command ls", ""),
            ("git commit -qm x", ""),
            ("false", ""),
            ("", ""),
        ] {
            assert_eq!(answer(command, &format!("{said}\n[exit 1]")), None, "{command}");
        }
    }

    /// PowerShell ends with 1 for its own errors as well, so there it has to be silent.
    #[test]
    fn a_search_in_powershell_is_an_answer_when_it_is_silent() {
        let answer = |command: &str, out: &str| answered(command, out, ShellFlavor::PowerShell, false);
        for command in ["findstr /s zzz *.txt", "Get-Content a.txt | findstr.exe zzz", "'one' > a.log; findstr zzz a.log"] {
            assert!(answer(command, "[exit 1]").is_some_and(|text| text.contains("nothing was found")), "{command}");
            assert_eq!(answer(command, "nosuch : The term 'nosuch' is not recognized\n[exit 1]"), None, "{command}");
        }
    }

    /// The sandbox of Linux and macOS hides the programs of the computer: "no" would be
    /// wrong for those.
    #[test]
    fn a_look_at_the_programs_of_the_sandbox_says_so() {
        for command in ["pgrep node", "ps aux | grep node | grep -v grep", "lsof -ti:3000", "ss -ltnp | grep 3000"] {
            let text = answered(command, "[exit 1]", ShellFlavor::Posix, true).unwrap_or_default();
            assert!(text.contains("its own sandbox") && text.contains("host_query") && !text.contains("answer is no"), "{command}: {text}");
        }
        assert!(answered("grep zzz a.txt", "[exit 1]", ShellFlavor::Posix, true).unwrap().contains("the answer is no"));
    }

    /// `node -e 'require("fs")'` runs `require(fs)` in Windows PowerShell.
    #[test]
    fn double_quotes_that_a_program_does_not_get_are_named() {
        for (command, lost, arrived) in [
            (r#"node -e 'const fs=require("fs"); fs.statSync(".")'"#, r#"`"fs"`"#, "`fs`"),
            (r#"cd app; python -c 'print("a b")'"#, r#"`"a b"`"#, "`a b`"),
            (r#"curl.exe -d '{"a":1}' http://localhost:3000"#, r#"`"a"`"#, "`a`"),
            (r#"git commit -m 'fix "x" and y' 2>&1 | Select-Object -First 3"#, r#"`"x"`"#, "`x`"),
            (r#"Get-Content a.txt | rg.exe 'name="x"'"#, r#"`"x"`"#, "`x`"),
            (r#"& 'C:\Program Files\nodejs\node.exe' -p '"one'"#, r#"`"one`"#, "`one`"),
        ] {
            let note = lost_quotes_note(command).unwrap_or_default();
            assert!(note.contains(lost) && note.contains(arrived), "{command}: {note}");
        }
        for command in [
            r#"node -e "console.log('a')""#,
            r#"node -e '{\"a\":1}'"#,
            r#"Write-Output 'say "hi"'; echo 'say "hi"'"#,
            r#"'{"a":1}' | node read.js"#,
            r#"curl -Uri 'http://localhost/?q="x"'"#,
            r#"$node = 'say "hi"'"#,
            "node build.js",
            "",
        ] {
            assert_eq!(lost_quotes_note(command), None, "{command}");
        }
    }

    #[test]
    fn other_failures_are_not_access_problems() {
        assert_eq!(
            classify("foo", "foo : The term 'foo' is not recognized as the name of a cmdlet", ShellFlavor::PowerShell),
            FailureClass::MissingCommand
        );
        // PowerShell 7 says "a name".
        assert_eq!(
            classify("foo", "foo: The term 'foo' is not recognized as a name of a cmdlet", ShellFlavor::PowerShell),
            FailureClass::MissingCommand
        );
        assert_eq!(
            classify("ls C:\\nope", "ls : Cannot find path 'C:\\nope' because it does not exist.", ShellFlavor::PowerShell),
            FailureClass::NotFound
        );
        assert_eq!(
            classify("curl x", "curl: (6) Could not resolve host: x", ShellFlavor::Posix),
            FailureClass::Network
        );
        assert_eq!(
            classify("x > /dev/null", "bash: /dev/null: Permission denied", ShellFlavor::Posix),
            FailureClass::DeviceFile
        );
        // The live Go report: a device denial, not a folder to grant.
        for flavor in [ShellFlavor::PowerShell, ShellFlavor::Cmd] {
            assert_eq!(
                classify(
                    "go test ./...",
                    "go: error obtaining buildID for go tool compile: open NUL: Access is denied.",
                    flavor,
                ),
                FailureClass::DeviceFile
            );
        }
        // A file merely named like the device is still a file.
        assert_eq!(
            classify("type nullable.txt", "Access is denied.", ShellFlavor::Cmd),
            FailureClass::FileAccessDenied
        );
        assert_eq!(classify("x", "test failed: 3 assertions", ShellFlavor::Posix), FailureClass::Other);
    }

    #[test]
    fn banner_names_powershell_only() {
        assert!(shell_banner(ShellFlavor::PowerShell, "powershell").unwrap().contains("2>$null"));
        assert!(shell_banner(ShellFlavor::Posix, "bash").is_none());
    }
}
