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

/// What takes the place of `[exit 1]` for [`answered_no`].
pub const ANSWERED_NO: &str = "(exit 1 without output: nothing was found, the answer is no. This is not an error.)";

/// Whether `out`, all that a command left, is the "no" of a question: `grep` without a
/// hit, `test -f` for a file that is not there. They say it by the exit code 1. It counted
/// as a failed command, and a run that searches a lot was ended for its failures.
///
/// After `&&` the 1 may come from before, so there every other command has to be a
/// question as well, or one that says why it fails. After `;` it is that of the last.
pub fn answered_no(command: &str, out: &str) -> bool {
    if out.trim() != "[exit 1]" {
        return false;
    }
    let base = |word: &str| {
        let name = word.trim_matches(['\'', '"']).rsplit(['/', '\\']).next().unwrap_or_default().to_ascii_lowercase();
        name.strip_suffix(".exe").map(str::to_string).unwrap_or(name)
    };
    let asks = |command: &str| {
        matches!(
            command.split_whitespace().next().map(base).as_deref(),
            Some("grep" | "egrep" | "fgrep" | "zgrep" | "rg" | "ag" | "ack" | "findstr" | "pgrep" | "pidof" | "which" | "test" | "[" | "[[")
        )
    };
    // The scan takes `command` for a wrapper and gives the name behind it.
    let last_part = command.rsplit(['&', '|', ';', '\n']).next().unwrap_or_default().trim();
    let looks_up = last_part.starts_with("command -v ") || last_part.starts_with("command -V ");
    let says_why = |command: &str| matches!(command.split_whitespace().next(), Some("cd" | "pushd" | "echo" | "export"));
    let commands = super::cmdscan::simple_commands(command);
    let Some((last, before)) = commands.split_last() else { return false };
    let chained = command.contains("&&") || command.contains("||");
    (looks_up || asks(last)) && (!chained || before.iter().all(|c| asks(c) || says_why(c)))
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
        for command in [
            "grep -rn zzz src",
            "cd src && grep zzz a.txt",
            "cat a.txt | grep zzz",
            "/usr/bin/grep 'a;b' a.txt",
            "rg zzz",
            "findstr /s zzz *.txt",
            "Get-Content a.txt | findstr.exe zzz",
            "test -f a.txt",
            "[ -d dist ] && grep zzz dist/a.js",
            "command -v pnpm",
            "which pnpm",
            "pgrep node",
            "'one' > a.log; findstr zzz a.log",
            "node build.js\ngrep zzz dist/a.js",
        ] {
            assert!(answered_no(command, "[exit 1]\n"), "{command}");
            assert!(!answered_no(command, "[exit 2]"), "{command}");
            assert!(!answered_no(command, "grep: a.txt: No such file or directory\n[exit 1]"), "{command}");
        }
        // Here the 1 may be that of another program, or means something else.
        for command in ["npm run build >/dev/null 2>&1 && grep zzz dist/a.js", "node check.js", "grep zzz a.txt; exit 1", "command ls", "false", ""] {
            assert!(!answered_no(command, "[exit 1]"), "{command}");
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
