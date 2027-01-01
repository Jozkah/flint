//! Process-group-aware shell spawning and whole-tree termination for the `bash`
//! tool. Every command runs as its own process-group leader so a timeout,
//! cancel, or app shutdown can reap the entire descendant tree, not just the
//! top-level shell. Without this, any command that spawns children (a build, a
//! `foo &`, a pipeline) leaks orphans when the run is torn down.
//!
//! It is also where a shell is *chosen*, and where what is known about that
//! choice is kept honest. A shell has a location (which is a fact about a path,
//! never a deduction from a failure), a command language (which decides whether
//! a given command can be run at all), and a probe result (which is the only
//! thing that establishes it can start under the sandbox in force).

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::{Mutex, OnceLock};

use tokio::process::{Child, Command};

/// The command language a shell actually speaks.
///
/// Carried rather than inferred from the description, because the point of
/// having it is to stop a POSIX command string being handed to something that
/// will mis-execute it. `cmd` given `rm -rf build && echo done` does not fail
/// cleanly: it runs whatever `rm` is on `PATH`, ignores the flags it does not
/// know, and reads `&&` as its own operator.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellFlavor {
    /// POSIX `sh`/`bash` semantics.
    Posix,
    /// Windows PowerShell or PowerShell 7.
    PowerShell,
    /// `cmd.exe`.
    Cmd,
}

impl ShellFlavor {
    pub fn as_str(self) -> &'static str {
        match self {
            ShellFlavor::Posix => "posix",
            ShellFlavor::PowerShell => "powershell",
            ShellFlavor::Cmd => "cmd",
        }
    }
}

/// How to invoke the host shell. `program` + `args` are fixed; the command
/// string is appended as the final argv element, or piped to stdin when
/// `via_stdin` is set (legacy WSL `bash.exe`, which cannot take `-c`).
/// `description` names the shell for the model (e.g. git-bash vs `cmd`), so it
/// can adapt command syntax instead of assuming POSIX.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ShellConfig {
    pub program: PathBuf,
    pub args: Vec<String>,
    pub via_stdin: bool,
    /// A short human-readable name of the resolved shell, for the model.
    pub description: &'static str,
    /// The command language this shell will apply to the command string.
    pub flavor: ShellFlavor,
}

/// The Windows PowerShell 5.1 syntax rules a model trips over first, stated in
/// the system prompt before any command fails: the same rules the `bash` tool's
/// own note and [`chaining_unavailable_error`] give after the fact.
pub const POWERSHELL_SYNTAX_NOTE: &str = "Windows PowerShell 5.1 syntax: chain with `;` \
(or `a; if ($?) { b }` to stop on failure), never `&&`/`||`; read env vars as `$env:NAME`; \
discard output with `2>$null`, not `2>nul`. To run multi-line code, save it to a file and run \
the file (e.g. write `script.py`, then `python script.py`); never paste multi-line code into \
`python -c \"...\"` or `-Command`, where the first newline ends the command and the following \
lines run as separate shell commands (the usual cause of `'import' is not recognized`). `wmic` \
is removed on current Windows (24H2 and later) -- use `Get-CimInstance` instead.";

/// The shell a command gets in an AppContainer: the first that is not POSIX.
/// Git Bash is built on the MSYS2 runtime, which cannot initialise there.
pub fn appcontainer_shell() -> Option<ShellConfig> {
    candidates().into_iter().find(|c| c.flavor != ShellFlavor::Posix)
}

/// Resolved shell for this process, computed once. Prefers a real `bash`
/// (matching the tool's name and documented guidance) and falls back to a
/// POSIX `sh`/`cmd` only when no bash is found.
///
/// This is the *unconfined* preference. A sandboxed run must go through
/// [`super::jail::select_shell`] instead, because a shell that starts fine on
/// its own can still be unable to start inside a container -- and the only way
/// to know is to try it.
pub fn shell() -> &'static ShellConfig {
    static SHELL: OnceLock<ShellConfig> = OnceLock::new();
    SHELL.get_or_init(|| {
        candidates()
            .into_iter()
            .next()
            .unwrap_or_else(|| c("/bin/sh", &["-c"], "sh", ShellFlavor::Posix))
    })
}

fn c(program: &str, args: &[&str], description: &'static str, flavor: ShellFlavor) -> ShellConfig {
    ShellConfig {
        program: PathBuf::from(program),
        args: args.iter().map(|s| s.to_string()).collect(),
        via_stdin: false,
        description,
        flavor,
    }
}

fn at(
    program: PathBuf,
    args: &[&str],
    description: &'static str,
    flavor: ShellFlavor,
) -> ShellConfig {
    ShellConfig {
        program,
        args: args.iter().map(|s| s.to_string()).collect(),
        via_stdin: false,
        description,
        flavor,
    }
}

/// The shell named by `JAN_AGENT_SHELL`, when it names something real.
///
/// Assumed POSIX, because that is what the setting has always meant and what
/// the tool's command strings are written in. A user pointing it at
/// `powershell.exe` gets PowerShell, and the flavor says so.
fn configured_shell() -> Option<ShellConfig> {
    let path = PathBuf::from(crate::compat_env::var_os("AGENT_SHELL")?);
    if !path.exists() {
        return None;
    }
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().to_lowercase())
        .unwrap_or_default();
    Some(
        if name.starts_with("powershell") || name.starts_with("pwsh") {
            at(
                path,
                &["-NoProfile", "-NonInteractive", "-Command"],
                "custom powershell",
                ShellFlavor::PowerShell,
            )
        } else if name.starts_with("cmd") {
            at(path, &["/C"], "custom cmd", ShellFlavor::Cmd)
        } else {
            at(path, &["-c"], "custom", ShellFlavor::Posix)
        },
    )
}

/// Every shell this host could run a command with, best first.
///
/// A list rather than a single answer, because "best" depends on something
/// this function cannot know: whether the shell can start under the sandbox the
/// run will use. The caller probes down the list.
pub fn candidates() -> Vec<ShellConfig> {
    let mut out = Vec::new();
    if let Some(configured) = configured_shell() {
        out.push(configured);
    }
    #[cfg(unix)]
    {
        // Prefer the bash on `PATH` over the fixed `/bin/bash`: on NixOS the
        // shell lives only at a Nix-store path resolved via `which`, so a
        // hardcoded `/bin/bash` does not exist there and the fixed path would be
        // wrong.
        // `/bin/bash` stays as the fallback for systems where `which` is absent
        // or `PATH` is degenerate but `/bin/bash` is real (e.g. cron); `/bin/sh`
        // is the guaranteed-POSIX last resort.
        if let Some(p) = which("bash") {
            out.push(at(p, &["-c"], "bash", ShellFlavor::Posix));
        }
        if Path::new("/bin/bash").exists() {
            out.push(c("/bin/bash", &["-c"], "bash", ShellFlavor::Posix));
        }
        out.push(c("/bin/sh", &["-c"], "sh", ShellFlavor::Posix));
    }
    #[cfg(windows)]
    {
        // Prefer a real bash before ever falling back to PowerShell or cmd, so
        // POSIX command syntax keeps working. Check the standard git-bash/msys
        // install locations under the well-known program dirs first, then `bash`
        // on PATH.
        for var in ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"] {
            if let Some(base) = std::env::var_os(var) {
                let git_bash = PathBuf::from(base).join("Git").join("bin").join("bash.exe");
                if git_bash.exists() && !out.iter().any(|s| s.program == git_bash) {
                    out.push(at(git_bash, &["-c"], "git-bash", ShellFlavor::Posix));
                }
            }
        }
        if let Some(p) = which("bash") {
            // The WSL launcher is the shim at System32\bash.exe; it rejects
            // `-c`, so the command must be piped to `bash -s` on stdin. Only
            // that exact location is treated as WSL, so a real bash that merely
            // lives under a directory named `system32` is not misrouted to
            // stdin one-shot mode.
            let is_wsl = p
                .file_name()
                .and_then(|n| n.to_str())
                .map(|n| n.eq_ignore_ascii_case("bash.exe"))
                .unwrap_or(false)
                && p.parent()
                    .and_then(|d| d.file_name())
                    .and_then(|n| n.to_str())
                    .map(|n| n.eq_ignore_ascii_case("System32"))
                    .unwrap_or(false);
            if !out.iter().any(|s| s.program == p) {
                out.push(if is_wsl {
                    ShellConfig {
                        program: p,
                        args: vec!["-s".to_string()],
                        via_stdin: true,
                        description: "wsl bash",
                        flavor: ShellFlavor::Posix,
                    }
                } else {
                    at(p, &["-c"], "bash", ShellFlavor::Posix)
                });
            }
        }
        // PowerShell and cmd are not bash and are never silently substituted for
        // it -- a command that needs POSIX semantics is refused rather than
        // reinterpreted (see [`requires_posix_shell`]). They are here so a
        // shell-neutral command still runs on a host where bash cannot, which
        // on Windows includes every sandboxed run: the MSYS2 runtime Git Bash
        // is built on cannot initialise inside an AppContainer.
        for candidate in ["pwsh.exe", "powershell.exe"] {
            if let Some(p) = which(candidate) {
                if !out.iter().any(|s| s.program == p) {
                    out.push(at(
                        p,
                        &["-NoProfile", "-NonInteractive", "-Command"],
                        "powershell",
                        ShellFlavor::PowerShell,
                    ));
                }
            }
        }
        let cmd = std::env::var_os("ComSpec")
            .map(PathBuf::from)
            .filter(|p| p.exists())
            .unwrap_or_else(|| PathBuf::from("cmd.exe"));
        out.push(at(cmd, &["/C"], "cmd", ShellFlavor::Cmd));
    }
    out
}

/// Where a shell was found, said accurately.
///
/// This type exists because a generic process-start failure was once reported
/// as "a shell installed under your user profile is unreadable to the sandbox"
/// for a `bash.exe` sitting in `C:\Program Files\Git\bin`. A location is a fact
/// about a path. It is never inferred from a failure.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum ShellOrigin {
    /// Named by `JAN_AGENT_SHELL`.
    Configured,
    /// Under `%ProgramFiles%`, `%ProgramFiles(x86)%` or `%ProgramW6432%`.
    SystemInstall,
    /// Under the user's own profile, which an AppContainer cannot read.
    UserInstall,
    /// Under `%SystemRoot%` -- `cmd.exe`, `powershell.exe`, the WSL launcher.
    WindowsSystem,
    /// Shipped next to the Jan binary.
    Bundled,
    /// A real path matching none of the above.
    Elsewhere,
}

impl ShellOrigin {
    pub fn as_str(self) -> &'static str {
        match self {
            ShellOrigin::Configured => "configured",
            ShellOrigin::SystemInstall => "system-install",
            ShellOrigin::UserInstall => "user-install",
            ShellOrigin::WindowsSystem => "windows-system",
            ShellOrigin::Bundled => "bundled",
            ShellOrigin::Elsewhere => "elsewhere",
        }
    }
}

/// The directories that decide a shell's origin. Passed in rather than read
/// from the process, so the classification is testable without a real profile.
#[derive(Debug, Clone, Default)]
pub struct OriginRoots {
    pub program_files: Vec<PathBuf>,
    pub user_profile: Vec<PathBuf>,
    pub system_root: Option<PathBuf>,
    pub bundled: Option<PathBuf>,
}

impl OriginRoots {
    /// The roots of the machine this is running on.
    pub fn from_host() -> Self {
        let var = |name: &str| std::env::var_os(name).map(PathBuf::from);
        Self {
            program_files: ["ProgramFiles", "ProgramFiles(x86)", "ProgramW6432"]
                .into_iter()
                .filter_map(var)
                .collect(),
            user_profile: ["USERPROFILE", "LOCALAPPDATA", "APPDATA"]
                .into_iter()
                .filter_map(var)
                .collect(),
            system_root: var("SystemRoot").or_else(|| var("windir")),
            bundled: std::env::current_exe()
                .ok()
                .and_then(|exe| exe.parent().map(Path::to_path_buf)),
        }
    }
}

/// Case-insensitive component-wise prefix test, which is the only correct one
/// for Windows paths and harmless elsewhere. Whole components are compared so
/// `C:\Users\me2` is not read as living under `C:\Users\me`.
fn under(path: &Path, root: &Path) -> bool {
    if root.as_os_str().is_empty() {
        return false;
    }
    let mut walker = path.components();
    for component in root.components() {
        match walker.next() {
            Some(mine)
                if mine
                    .as_os_str()
                    .to_string_lossy()
                    .eq_ignore_ascii_case(&component.as_os_str().to_string_lossy()) => {}
            _ => return false,
        }
    }
    true
}

/// Classify where a shell lives. Ordered so the most specific answer wins: a
/// program directory is checked before the profile, because on a machine where
/// the two overlap the sandbox-relevant fact is the program directory.
pub fn classify_origin(program: &Path, configured: bool, roots: &OriginRoots) -> ShellOrigin {
    if configured {
        return ShellOrigin::Configured;
    }
    if roots.program_files.iter().any(|r| under(program, r)) {
        return ShellOrigin::SystemInstall;
    }
    if roots
        .system_root
        .as_ref()
        .is_some_and(|r| under(program, r))
    {
        return ShellOrigin::WindowsSystem;
    }
    if roots.user_profile.iter().any(|r| under(program, r)) {
        return ShellOrigin::UserInstall;
    }
    if roots.bundled.as_ref().is_some_and(|r| under(program, r)) {
        return ShellOrigin::Bundled;
    }
    ShellOrigin::Elsewhere
}

/// What a probe found out about one shell.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ProbeOutcome {
    /// The shell started, ran a harmless command and exited cleanly.
    Usable,
    /// The shell exists but could not be started under the policy in force.
    /// The string is what was reported, not a guess at why.
    Unusable { reason: String },
    /// Nothing exists at that path.
    Missing,
    /// No sandbox backend could confine this shell, so it was never tried.
    NoSandbox,
}

impl ProbeOutcome {
    pub fn usable(&self) -> bool {
        matches!(self, ProbeOutcome::Usable)
    }

    pub fn as_str(&self) -> &'static str {
        match self {
            ProbeOutcome::Usable => "usable",
            ProbeOutcome::Unusable { .. } => "unusable",
            ProbeOutcome::Missing => "missing",
            ProbeOutcome::NoSandbox => "no-sandbox",
        }
    }
}

/// A shell, where it came from, and whether it works here. This is what a
/// readiness view renders and what a diagnostics copy contains.
#[derive(Debug, Clone)]
pub struct ShellReport {
    pub cfg: ShellConfig,
    pub origin: ShellOrigin,
    pub outcome: ProbeOutcome,
}

/// The command a probe runs. Harmless in every shell this module knows about,
/// writes nothing, and exits immediately.
pub const PROBE_COMMAND: &str = "exit 0";

/// Constructs that only a POSIX shell will execute correctly.
///
/// Deliberately short. The cost of a false positive is a clear refusal naming
/// bash; the cost of a false negative is `cmd` quietly doing something else
/// with the user's command. Only constructs with no compatible reading in
/// PowerShell or `cmd` are listed. `|` is absent because all three pipe.
///
/// `&&` and `||` are handled separately by [`requires_and_or_chaining`], not
/// listed here: `cmd`, PowerShell 7+ (`pwsh`) and POSIX shells all accept them,
/// but *Windows PowerShell 5.1* (`powershell.exe`, the Desktop edition that is
/// the sandbox fallback on Windows) does not -- it fails to parse with "token
/// '&&' is not a valid statement separator in this version". Refusing them only
/// on that one shell, rather than everywhere, keeps them working where they are
/// valid.
const POSIX_ONLY: &[(&str, &str)] = &[
    ("$(", "command substitution `$(...)`"),
    ("${", "parameter expansion `${...}`"),
    ("<<", "a heredoc"),
    ("2>&1", "POSIX descriptor redirection"),
    ("&>", "POSIX descriptor redirection"),
    ("export ", "`export`"),
    ("xargs", "`xargs`"),
    ("#!/", "a shebang"),
];

/// The POSIX construct a command depends on, or `None` when it would run the
/// same anywhere. Used to refuse rather than reinterpret.
pub fn requires_posix_shell(command: &str) -> Option<&'static str> {
    // A closed backtick pair is command substitution. A lone backtick is more
    // often quoting inside a message, and in PowerShell it is the escape
    // character, so it is not on its own evidence of anything.
    if command.matches('`').count() >= 2 {
        return Some("command substitution with backticks");
    }
    POSIX_ONLY
        .iter()
        .find(|(needle, _)| command.contains(needle))
        .map(|(_, what)| *what)
}

/// Constructs from [`POSIX_ONLY`] that PowerShell also parses, with a meaning
/// close enough that refusing them only blocks valid commands: `$(...)` is a
/// PowerShell subexpression, `${name}` a braced variable, `2>&1` merges the
/// error stream exactly as in POSIX, and a backtick pair is two escapes.
const POWERSHELL_VALID: &[&str] = &["$(", "${", "2>&1"];

/// [`requires_posix_shell`] as seen by the shell that will actually run the
/// command. PowerShell accepts `$(...)`, `${...}`, `2>&1` (and `*>&1`,
/// `2>$null`, which were never listed) and uses the backtick as its escape
/// character, so none of those is evidence of a bash-only command there.
pub fn requires_posix_shell_for(command: &str, flavor: ShellFlavor) -> Option<&'static str> {
    if flavor != ShellFlavor::PowerShell {
        return requires_posix_shell(command);
    }
    POSIX_ONLY
        .iter()
        .filter(|(needle, _)| !POWERSHELL_VALID.contains(needle))
        .find(|(needle, _)| command.contains(needle))
        .map(|(_, what)| *what)
}

/// The reason a POSIX shell was rejected, cut to one sentence when it is the
/// long Git Bash / MSYS2 loader explanation: the refusal is about the command,
/// and the paragraph on AppContainer internals only buried the actionable part.
fn short_posix_reason(why: &str) -> String {
    if why.contains("STATUS_DLL_INIT_FAILED") || why.contains("MSYS") {
        "Git Bash (MSYS2) cannot start inside the Windows sandbox (STATUS_DLL_INIT_FAILED)."
            .to_string()
    } else {
        why.to_string()
    }
}

/// The refusal handed back when a command needs a POSIX shell and none can run.
///
/// Structured and actionable on purpose: it names the construct, the shell that
/// is available instead, and why the POSIX one is not being used. It never
/// silently re-runs the command through another interpreter.
pub fn posix_unavailable_error(construct: &str, available: &ShellConfig, why: &str) -> String {
    let why = short_posix_reason(why);
    format!(
        "ERROR: this command needs a POSIX shell -- it uses {construct} -- and none is \
         available here.\n\
         Available shell: {} ({} syntax).\n\
         Why a POSIX shell is not being used: {why}\n\
         Do one of: rewrite the command in {} syntax, or use the read/ls/find/grep \
         tools, which do not need a shell.",
        available.description,
        available.flavor.as_str(),
        available.flavor.as_str()
    )
}

/// The exact alternative to a heredoc fed to an interpreter
/// (`python - <<'EOF' ... EOF`, `node <<EOF`): write the script to a file and
/// run that. `None` when the heredoc does not feed a known interpreter, where
/// the generic refusal already says what to do.
pub fn heredoc_script_hint(command: &str) -> Option<String> {
    let at = command.find("<<")?;
    let head = &command[..at];
    let program = head.split_whitespace().next()?;
    let stem = program
        .rsplit(['/', '\\'])
        .next()
        .unwrap_or(program)
        .to_ascii_lowercase();
    let (ext, run) = match stem.trim_end_matches(".exe") {
        "python" | "python3" | "py" => ("py", program),
        "node" => ("js", program),
        "ruby" => ("rb", program),
        "perl" => ("pl", program),
        _ => return None,
    };
    Some(format!(
        "Instead: put the script body in a file with the `write` tool (e.g. \
         `script.{ext}`), then run it with `bash` as `{run} script.{ext}`."
    ))
}

/// Whether this shell accepts the `&&` / `||` command-chaining operators.
///
/// True for POSIX shells and `cmd.exe`, and for PowerShell **7+** (`pwsh`),
/// which gained the operators in 6.0. False only for *Windows PowerShell 5.1*
/// (`powershell.exe`, the Desktop edition), whose parser rejects them outright.
/// The two PowerShells share [`ShellFlavor::PowerShell`], so they are told apart
/// here by the executable's file stem: `pwsh` is always 6/7+, `powershell` is
/// Windows PowerShell. A custom shell pointed at `pwsh` via `JAN_AGENT_SHELL`
/// is likewise treated as chaining-capable.
pub fn supports_and_or_chaining(cfg: &ShellConfig) -> bool {
    match cfg.flavor {
        ShellFlavor::Posix | ShellFlavor::Cmd => true,
        ShellFlavor::PowerShell => cfg
            .program
            .file_stem()
            .and_then(|s| s.to_str())
            .map(|stem| stem.to_ascii_lowercase().starts_with("pwsh"))
            .unwrap_or(false),
    }
}

/// Whether `cfg` runs Windows PowerShell 5.1 and not PowerShell 7, also once the sandbox
/// has wrapped it: its helper gets the shell as an argument.
pub fn is_windows_powershell(cfg: &ShellConfig) -> bool {
    let pwsh = |path: &Path| path.file_stem().is_some_and(|stem| stem.to_string_lossy().to_ascii_lowercase().starts_with("pwsh"));
    cfg.flavor == ShellFlavor::PowerShell && !pwsh(&cfg.program) && !cfg.args.iter().any(|arg| pwsh(Path::new(arg)))
}

/// The chaining operator a command relies on at the top level (`&&` or `||`),
/// or `None` when it uses neither there.
///
/// Only occurrences *outside* single and double quotes count: `echo "a && b"`
/// is one argument, not a chain, and must not be refused. Detection only --
/// the command string is never rewritten, so quoting, escaping and the
/// short-circuit semantics of a real chain are left exactly as written. A lone
/// `&` (background) or single `|` (pipe) is not a chain and is ignored; the
/// operator must be doubled.
pub fn requires_and_or_chaining(command: &str) -> Option<&'static str> {
    let bytes = command.as_bytes();
    let mut in_single = false;
    let mut in_double = false;
    let mut i = 0;
    while i < bytes.len() {
        let b = bytes[i];
        match b {
            b'\'' if !in_double => in_single = !in_single,
            b'"' if !in_single => in_double = !in_double,
            b'&' | b'|' if !in_single && !in_double && i + 1 < bytes.len() && bytes[i + 1] == b => {
                return Some(if b == b'&' { "&&" } else { "||" });
            }
            _ => {}
        }
        i += 1;
    }
    None
}

/// The refusal handed back when a command chains with `&&`/`||` but the only
/// shell available is Windows PowerShell 5.1, which cannot parse them.
///
/// Actionable on purpose: it names the operator and the shell, and gives the
/// PowerShell-valid alternatives. `;` is offered but flagged as *not*
/// short-circuiting, because silently treating `a && b` as `a; b` would run `b`
/// even after `a` failed -- a change of meaning the caller must make
/// deliberately, not one this tool makes for them.
pub fn chaining_unavailable_error(operator: &str, available: &ShellConfig) -> String {
    let conditional = if operator == "&&" {
        "run the next command only on success"
    } else {
        "run the next command only on failure"
    };
    format!(
        "ERROR: `{operator}` is not valid in {} -- Windows PowerShell 5.1 rejects `&&` and \
         `||` with \"token '{operator}' is not a valid statement separator in this version\".\n\
         Rewrite for PowerShell: sequence unconditionally with `;` (note: `;` always runs the \
         next command, it does NOT stop on failure like `{operator}`), or to {conditional} use \
         `command1; if ($?) {{ command2 }}`. The read/ls/find/grep tools need no shell at all.",
        available.description,
    )
}

/// Locate an executable on PATH, in this process, so the current directory is
/// never searched (`where.exe` looks there first, so a cloned repository could
/// plant the shell the agent runs in). Relative and empty PATH entries are
/// skipped. Also used by [`super::jail`] to find `bwrap` on distros with no FHS
/// paths (NixOS keeps it only at a Nix-store path).
pub(crate) fn which(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH")?;
    let pathext = std::env::var("PATHEXT").unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_string());
    super::host_tools::locate_on_host(name, &path, &pathext)
}

/// Spawn `command` in `cwd` using the resolved shell, as a new process group,
/// with stdout/stderr piped and `kill_on_drop` armed. The returned child's pid
/// is registered so [`kill_all`] can reap it on shutdown; the caller must
/// [`unregister`] it once the command finishes. The child inherits only the
/// minimal environment in `SANDBOX_ENV_ALLOW`, never the full host environment.
///
/// The full host environment leaks secrets to any `bash` call -- `JAN_API_KEY`,
/// `OPENAI_API_KEY`, `ANTHROPIC_AUTH_TOKEN`, `SSH_AUTH_SOCK`, the relocated
/// `JAN_DATA_FOLDER` -- so the shell is launched with only what a command needs
/// to run at all. Applied here, the one choke point all backends (bubblewrap,
/// seatbelt, and the Windows AppContainer helper) funnel through.
pub const SANDBOX_ENV_ALLOW: &[&str] = &[
    "PATH",
    "HOME",
    "USERPROFILE",
    "TMPDIR",
    "TMP",
    "TEMP",
    "LANG",
    "TERM",
    // Windows processes (cmd, and the cygwin/git-bash and MSYS runtimes) need
    // the system location keys to find system DLLs, `cmd.exe` itself, and run
    // `.bat`/`.cmd` helpers. Harmless no-ops on unix, where none are set.
    "SystemRoot",
    "windir",
    "ComSpec",
    "PATHEXT",
    "ProgramFiles",
    "ProgramData",
    // The Windows helper copies these from its own environment when present
    // (`win_env::SYSTEM_PASSTHROUGH`), but this list cleared them before it
    // ran, so a confined shell and a hook never saw them. System locations and
    // platform facts, no user data and no secret.
    "SystemDrive",
    "OS",
    "PROCESSOR_ARCHITECTURE",
    "PROCESSOR_IDENTIFIER",
    "NUMBER_OF_PROCESSORS",
    "ProgramFiles(x86)",
    "ProgramW6432",
    "CommonProgramFiles",
    "CommonProgramFiles(x86)",
    // Windows only, and not for the shell: on Windows the process spawned here
    // is the AppContainer helper, which builds the confined shell's environment
    // itself (`tools::win_env`). `CreateProcessW` resolves the container's own
    // storage -- `%LOCALAPPDATA%\Packages\<moniker>\AC` -- out of the block it
    // is handed, and returns ERROR_ENVVAR_NOT_FOUND (203) with no process
    // created when the name is absent. So the helper needs it to do its job;
    // the shell it starts is given the sandbox's own synthetic profile instead.
    "LOCALAPPDATA",
];

/// Every spelling of "where temporary files go": POSIX tools read `TMPDIR`,
/// Windows ones `TEMP`/`TMP`, and a mixed toolchain (git-bash, MSYS) reads both.
/// All are pointed at the scratch together so no tool falls back to the host.
const TEMP_ENV_KEYS: &[&str] = &["TMPDIR", "TMP", "TEMP"];

/// Bound the resource exhaustion a sandboxed command could otherwise trigger on
/// the host. `bwrap` 0.6.1 (and older) has no `--rlimit`, so instead we clamp the
/// child's soft limits here, before exec, from the one choke point every backend
/// funnels through. Descriptor exhaustion is capped by `NOFILE` and disk fill
/// through the unbounded workspace bind by `FSIZE`.
///
/// `NOFILE` (65536) and `FSIZE` (16 GiB) are deliberately generous (adapted from
/// janhq/jan#8978): toolchains (linkers, node, cargo) routinely want tens of
/// thousands of descriptors, and a debug `cargo test` binary or incremental
/// artifact can pass a gigabyte on its own, so caps that low break ordinary work
/// long before they stop abuse. `FSIZE` is a per-file cap enforced with
/// `SIGXFSZ`, so exceeding it kills the writer. Each target soft limit is bounded
/// by the host's hard limit (read with `getrlimit`), and the hard limit is left
/// at the host's value so a command that genuinely needs more can raise its own
/// soft limit back up.
///
/// `NPROC` is deliberately not set. The kernel charges it to the whole real
/// UID, not to this shell tree, so on a busy workstation unrelated processes
/// use up any Flint-specific allowance and an ordinary tool command fails at
/// `fork()` before it runs. The child inherits the launcher's limit instead
/// (janhq/jan#9140, a follow-up to #8785). A real per-run process bound is a
/// cgroup `pids.max`, not a UID-wide rlimit.
///
/// The bwrap wrapper execs `bwrap` itself, which sets up the namespace and then
/// execs the real shell, so the limits carry over to every descendant. The
/// Windows AppContainer child is limited by its token instead.
#[cfg(unix)]
fn confine_limits(cmd: &mut Command) {
    // `tokio::process::Command::pre_exec` (unix) is the std `pre_exec`; the call
    // below is what mounts the limits.
    // SAFETY: `pre_exec` runs in the forked child before exec. Only async-signal-
    // safe calls are allowed; `getrlimit`/`setrlimit` are. Errors fall back to the
    // parent's values and are ignored (best effort), so a kernel that refuses a
    // limit cannot wedge a launch.
    unsafe {
        cmd.pre_exec(|| {
            for (resource, limit) in [
                (nix::libc::RLIMIT_NOFILE, 65536_u64),
                (nix::libc::RLIMIT_FSIZE, 16_u64 * 1024 * 1024 * 1024),
            ] {
                let mut r = nix::libc::rlimit {
                    rlim_cur: 0,
                    rlim_max: 0,
                };
                if nix::libc::getrlimit(resource, &mut r) != 0 {
                    continue;
                }
                // Never exceed the host's hard limit; setrlimit would refuse.
                // The hard limit itself is left untouched.
                let ceiling = if r.rlim_max == nix::libc::RLIM_INFINITY {
                    limit
                } else {
                    limit.min(r.rlim_max)
                };
                r.rlim_cur = ceiling;
                // Best effort: a setrlimit failure is intentionally ignored so a
                // kernel that refuses a limit cannot wedge the launch.
                let _ = nix::libc::setrlimit(resource, &r);
            }
            Ok(())
        });
    }
}

/// `powershell`/`pwsh` as the model calls them, run in this shell.
///
/// Inside the AppContainer a child PowerShell does not start where its
/// parent is: it lands on a drive root the container can see (`I:\` on the
/// development machine), because it cannot walk the ancestors of the
/// workspace to adopt it. `powershell -File .\check.ps1` then wrote its
/// relative `progress.log` to that drive root and failed with "The device is
/// not ready" while the call still exited 0. These functions take the usual
/// `-File`/`-Command`/positional forms and run the script or command in the
/// current shell, at the workspace location. `-File` takes the bare name of a
/// script, which `&` does not; the execution policy is that of the shell
/// ([`POWERSHELL_RUN_SCRIPTS`]). A bare call with nothing to run still starts
/// the real executable.
const NESTED_SHELL: &str = r#"function global:__JanNestedShell {
  $file = $null; $cmd = $null; $rest = @(); $i = 0
  while ($i -lt $args.Count) {
    $a = [string]$args[$i]
    if ($a -match '^-(NoProfile|nop|NoLogo|NonInteractive|noni|Sta|Mta)$') { }
    elseif ($a -match '^-(ExecutionPolicy|ep|exec|WindowStyle|w|OutputFormat|of|InputFormat|if)$') { $i++ }
    elseif ($a -match '^-(File|f)$') { $file = [string]$args[$i + 1]; if ($i + 2 -lt $args.Count) { $rest = $args[($i + 2)..($args.Count - 1)] }; break }
    elseif ($a -match '^-(Command|c)$') { if ($i + 1 -lt $args.Count) { $cmd = ($args[($i + 1)..($args.Count - 1)] | ForEach-Object { [string]$_ }) -join ' ' }; break }
    else { $cmd = ($args[$i..($args.Count - 1)] | ForEach-Object { [string]$_ }) -join ' '; break }
    $i++
  }
  if ($file) {
    if ($file -notmatch '[\\/:]') { $file = ".\$file" }
    $quoted = $rest | ForEach-Object { $s = [string]$_; if ($s -match '^-[A-Za-z]' -or $s -notmatch "[\s']") { $s } else { "'" + ($s -replace "'", "''") + "'" } }
    $global:LASTEXITCODE = 0
    Invoke-Expression ("& '" + ($file -replace "'", "''") + "' " + ($quoted -join ' '))
    if ($global:LASTEXITCODE) { Write-Error "$file exited with code $global:LASTEXITCODE" }
    return
  }
  if ($cmd) { $global:LASTEXITCODE = 0; Invoke-Expression $cmd; if ($global:LASTEXITCODE) { Write-Error "command exited with code $global:LASTEXITCODE" }; return }
  & (Get-Command powershell.exe -CommandType Application | Select-Object -First 1).Source @args
}
foreach ($n in 'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe') { Set-Item -Path "function:global:$n" -Value ${function:__JanNestedShell} }"#;

/// Windows PowerShell 5.1 cannot autoload its inbox modules inside the
/// AppContainer (`Write-Output` is "not recognized" although `Import-Module`
/// of the same module succeeds), so the core ones are imported explicitly.
pub(crate) const POWERSHELL_CORE_MODULES: &str = "Microsoft.PowerShell.Management,      Microsoft.PowerShell.Utility, Microsoft.PowerShell.Security, Microsoft.PowerShell.Archive";

/// The assemblies behind the Management, Utility and Security cmdlets on
/// PowerShell 7, as a PowerShell array literal. pwsh finds an inbox module
/// through the `C:` drive, which an AppContainer whose token cannot open the
/// drive root never gets, so nothing autoloads and `Write-Output` is "not
/// recognized"; a cmdlet assembly loads without that lookup. Archive has no
/// assembly, so it is not here.
pub(crate) const POWERSHELL_CORE_ASSEMBLIES: &str = "'Microsoft.PowerShell.Commands.Management.dll',      'Microsoft.PowerShell.Commands.Utility.dll', 'Microsoft.PowerShell.Security.dll'";

/// Leaves out the folders of PowerShell 7, which a program started from there
/// inherits and hands on: its modules carry the names of the older one's, and
/// each command began with "The following error occurred while loading the
/// extended type data file".
const POWERSHELL_OWN_MODULES: &str = r"$env:PSModulePath = ($env:PSModulePath -split ';' -notmatch '\\PowerShell\\') -join ';'";

/// First line of the PowerShell script: makes the inbox cmdlets available
/// before anything else (even `New-PSDrive`) runs. 5.1 imports the core
/// modules, and says nothing of what a locked-down PowerShell refuses them;
/// pwsh 7 autoloads when its token can open the `C:` drive root, and
/// only when it did not (no `Write-Output`) loads the cmdlet assemblies
/// directly, reporting a failed load on stderr. That restores everything but
/// `Expand-Archive`/`Compress-Archive`, which are a script module there.
fn powershell_core_prelude() -> String {
    format!(
        "if ($PSVersionTable.PSVersion.Major -lt 6) {{ {POWERSHELL_OWN_MODULES}; Import-Module {POWERSHELL_CORE_MODULES} -ErrorAction SilentlyContinue 2>$null }}
         elseif (-not (Get-Command Write-Output -ErrorAction SilentlyContinue)) {{ foreach ($dll in {POWERSHELL_CORE_ASSEMBLIES}) {{ try {{ Import-Module -Assembly ([System.Reflection.Assembly]::LoadFrom([System.IO.Path]::Combine($PSHOME, $dll))) -ErrorAction Stop }} catch {{ [Console]::Error.WriteLine('jan: could not load ' + $dll + ': ' + $_.Exception.Message) }} }} }}
"
    )
}

/// The command as the shell should receive it, starting where it is meant to.
///
/// Windows PowerShell inside an AppContainer does not take its location from
/// the process's working directory: measured on Windows 11, it starts at a
/// drive root the container can see (`G:\` on the development machine) while
/// `cmd` in the same container starts in the workspace. A command with a
/// relative path then read or wrote somewhere other than the workspace the
/// model was told about.
///
/// `Set-Location` straight into the workspace is refused there ("Access is
/// denied"): PowerShell checks each ancestor of the path, and the container
/// may not look at its parents. So the workspace is mounted as a drive of its
/// own, whose root is the one directory the container can see, and the shell
/// moves to it. The path is quoted as a PowerShell literal (see
/// [`ps_literal`]). The process's own working directory is already the
/// workspace, so native programs the command runs are unaffected.
///
/// Three more things are set up for PowerShell, each for a failure seen in
/// real runs:
///
/// - `[Environment]::CurrentDirectory` and `$env:JAN_WORKSPACE` are set to the
///   workspace path. A nested `powershell -File x.ps1` does not inherit the
///   parent's PSDrive location; it starts from the process's .NET current
///   directory, which inside the container had become a drive root (`I:\`),
///   so the script's relative paths missed. `JAN_WORKSPACE` gives a script an
///   absolute path to the same place.
/// - The user command is compiled on its own, as the first line of a script
///   block, so PowerShell's "At line:N char:M" positions refer to the command
///   the model wrote rather than to a line that begins with this prologue.
///   It is dot-sourced, so variables and functions behave as if typed at the
///   top level.
/// - The exit status is honest. `powershell -Command` exits 0 whenever the
///   *last* statement succeeded, so a command whose earlier statement threw
///   ("Exception calling ...", a method on `$null`) reported success. The
///   command is now failed when either
///     * `$?` is false after its last statement (as before, and as
///       `-Command` itself decides), or
///     * a statement- or script-terminating error occurred anywhere in it.
///
///   The second is read from `$Error`, which is empty when the command starts
///   (what the lines before it looked for and did not find is no error of its
///   own): records whose origin is not a cmdlet or native program, unless the script dealt
///   with them itself ([`POWERSHELL_VERDICT`]). Non-terminating cmdlet
///   errors are deliberately *not* counted -- they include those silenced
///   with `-ErrorAction SilentlyContinue` (still recorded in `$Error`, with
///   `$?` false for that statement only), which are used exactly when a
///   missing item is an expected answer, e.g. `Get-Command x -EA
///   SilentlyContinue; ...`; [`POWERSHELL_QUIET`] is about one that comes
///   last. Native stderr redirected with `2>&1` becomes an
///   error record from the native program and is not counted either; the
///   program's exit code speaks for it: `git push`, `cargo` and
///   `python -m unittest` all print ordinary text there. So the command also
///   fails when a program wrote such a record *and* the last program run
///   exited with an error (`go vet ./... 2>&1; "done"`). A failing native
///   program's own exit code is kept when it is the reason.
///
///   Such a record also turns `$?` false, whatever the program's exit code, so
///   `$?` is not believed when the newest record is a program's and the last
///   program run exited 0.
/// - The command's output is printed by an `Out-Default` of its own, which is
///   done before the script ends. PowerShell holds a table back for a moment
///   to see how wide its columns get, and `exit` drops what is held: a command
///   ending in `| Select-Object Name` returned nothing, its errors included.
/// - What it and the programs it starts write is UTF-8, and so are files (see
///   [`POWERSHELL_UTF8`] and [`POWERSHELL_FILES_UTF8`]).
pub(crate) fn located(flavor: ShellFlavor, command: &str, cwd: &Path) -> String {
    located_in(flavor, command, 0, cwd)
}

/// [`located`] for a command of which `parts` are in [`LONG_COMMAND_ENV`].
fn located_in(flavor: ShellFlavor, command: &str, parts: usize, cwd: &Path) -> String {
    let parts = &LONG_COMMAND_ENV[..parts];
    match flavor {
        ShellFlavor::PowerShell => {
            let ws = ps_literal(&without_verbatim_prefix(&cwd.to_string_lossy()));
            let body = if parts.is_empty() {
                format!("'{}'", ps_literal(&format!("{command}\n$global:__JanOk = $?")))
            } else {
                let all: String = parts.iter().map(|name| format!("$env:{name} + ")).collect();
                format!("{all}\"`n\" + '$global:__JanOk = $?'; Remove-Item Env:JAN_COMMAND_*")
            };
            let nested = NESTED_SHELL;
            let web = POWERSHELL_WEB_DEFAULTS;
            let here = POWERSHELL_REAL_LOCATION;
            let cd = POWERSHELL_WORKSPACE_CD;
            let shims = POWERSHELL_CMD_SHIMS;
            let files = POWERSHELL_WORKSPACE_FILE_CMDS;
            let prelude = powershell_core_prelude();
            let quiet = selection_rule(POWERSHELL_QUIET).replace("@WS@", &ws);
            let encodings = if runspaces(command) { "" } else { POWERSHELL_FILES_UTF8 };
            // Constrained language mode allows neither what follows nor the
            // script block the command is compiled in, so it runs plainly.
            let constrained = format!(
                "if ($ExecutionContext.SessionState.LanguageMode -ne 'FullLanguage') {{ $__jb = $Error.Count\n\
                 Invoke-Expression $__JanBody | Out-Default; {POWERSHELL_CUT_SHORT}\n\
                 {POWERSHELL_VERDICT_LOCKED}\n\
                 {quiet}\n\
                 {POWERSHELL_EXIT} }}"
            );
            format!(
                "{prelude}{POWERSHELL_RUN_SCRIPTS}; $__JanBody = {body}; $null = New-PSDrive -Name JanWorkspace -PSProvider FileSystem -Root '{ws}' -Scope Global; \
                 Set-Location JanWorkspace:\\; $env:JAN_WORKSPACE = '{ws}'; $global:__JanOk = $true\n\
                 {constrained}\n\
                 {POWERSHELL_UTF8}\n\
                 {encodings}\n\
                 [Environment]::CurrentDirectory = '{ws}'\n\
                 {web}\n\
                 {here}\n\
                 {cd}\n\
                 {shims}\n\
                 {files}\n\
                 {nested}\n\
                 $Error.Clear(); . ([scriptblock]::Create($__JanBody)) | Out-Default; {POWERSHELL_CUT_SHORT}\n\
                 {POWERSHELL_VERDICT}\n\
                 if (-not $global:__JanOk -and $LASTEXITCODE -eq 0 -and $Error.Count -and \
                 $Error[0] -is [System.Management.Automation.ErrorRecord] -and \
                 $Error[0].InvocationInfo.MyCommand -is [System.Management.Automation.ApplicationInfo]) {{ $global:__JanOk = $true }}\n\
                 $global:__JanStderr = @($Error | Where-Object {{ $_ -is [System.Management.Automation.ErrorRecord] -and \
                 $_.InvocationInfo.MyCommand -is [System.Management.Automation.ApplicationInfo] }}).Count\n\
                 {quiet}\n\
                 {POWERSHELL_EXIT}"
            )
        }
        ShellFlavor::Cmd => format!("{CMD_UTF8}{command}"),
        ShellFlavor::Posix if parts.is_empty() => command.to_string(),
        ShellFlavor::Posix => {
            format!("eval \"unset {}\n${}\"", parts.join(" "), parts.join("$"))
        }
    }
}

/// Whether a PowerShell command runs something in a second runspace. The methods of a
/// class run in the one that defined it, which waits for the other meanwhile: reading
/// a file there with [`POWERSHELL_FILES_UTF8`] never came to an end.
fn runspaces(command: &str) -> bool {
    let command = command.to_ascii_lowercase();
    ["runspace", "[powershell]", "automation.powershell]", "threadjob"].iter().any(|word| command.contains(word))
}

/// Where a shell of Windows finds a command that is too long for its command line.
/// The bash of Git for Windows cuts an argument after 8,191 bytes and says nothing:
/// what was to be written ended in the middle. Windows itself takes 32,767 characters
/// for a line, and as many for one variable.
pub(crate) const LONG_COMMAND_ENV: [&str; 12] = [
    "JAN_COMMAND_0",
    "JAN_COMMAND_1",
    "JAN_COMMAND_2",
    "JAN_COMMAND_3",
    "JAN_COMMAND_4",
    "JAN_COMMAND_5",
    "JAN_COMMAND_6",
    "JAN_COMMAND_7",
    "JAN_COMMAND_8",
    "JAN_COMMAND_9",
    "JAN_COMMAND_10",
    "JAN_COMMAND_11",
];

/// The parts of `command` for [`LONG_COMMAND_ENV`]; none where it can go into the
/// line, or is too long for these as well.
fn long_command_parts(command: &str) -> Vec<&str> {
    const LINE: usize = 6_000;
    const PART: usize = 30_000;
    let mut parts = Vec::new();
    let mut rest = command;
    while cfg!(windows) && command.len() > LINE && !rest.is_empty() {
        let end = (0..=rest.len().min(PART)).rev().find(|i| rest.is_char_boundary(*i));
        let (part, more) = rest.split_at(end.unwrap_or(rest.len()));
        parts.push(part);
        rest = more;
    }
    if parts.len() > LONG_COMMAND_ENV.len() { Vec::new() } else { parts }
}

/// A Windows console starts in the system's old code page, and that is what
/// PowerShell, `cmd` and most programs write to a pipe. Read as UTF-8, "Größe" was
/// broken and a letter the code page does not have was a `?`. `$OutputEncoding` is
/// what PowerShell pipes into a program: ASCII in 5.1.
const POWERSHELL_UTF8: &str = "try { [Console]::OutputEncoding = $OutputEncoding = \
     [Text.UTF8Encoding]::new($false) } catch { }";

/// What PowerShell 5.1 takes for the encoding of a file that does not say it, and
/// writes: UTF-8, as PowerShell 7 does. It was the old code page for `Get-Content`
/// and `Set-Content`, UTF-16 for `>` and ASCII for `Export-Csv`: "Größe" was not
/// found in a file that has it, and letters the code page lacks were written as `?`.
///
/// A file that is no UTF-8 is still read in the old code page, and what is written
/// after it is too, so `(Get-Content a.ini) -replace ... | Set-Content a.ini` leaves it
/// as it was. A cmdlet does not say which file it is about; hence the last text file
/// that was read decides. (Those that write open a reader as well, and read nothing.)
/// The scripts and modules that PowerShell reads for itself do not count: it looks
/// through them for a command it does not know, and one in the old code page made the
/// next new file one of those.
/// The first 1,024 letters decide whether the code page has them all; one further on
/// that it lacks is a `?`, as in 5.1.
///
/// The first letters that are not English decide. `$m` bytes that are UTF-8 give
/// fewer characters and no more bytes back; one that is not becomes a replacement
/// character, which has three. A letter cut off by the end of a block of 1,024 bytes
/// waits for the next; a shorter block is the file's last, and there it is no UTF-8.
/// (Nobody tells the decoder of the end. A file that fills its last block and has its
/// only such letter there, in the old code page, loses it.)
///
/// PowerShell keeps its default in a field of its own; without that nothing changes.
/// Not for a command with [`runspaces`] of its own. A class answers only on the thread
/// it was made on, and PowerShell reads the type files of a module on several, for
/// which that one waits: `Resolve-DnsName` and `Get-ScheduledTask` never came to an
/// end. .NET has a setting for how many it takes.
const POWERSHELL_FILES_UTF8: &str = r#"if ($PSVersionTable.PSVersion.Major -lt 6) { try {
$__jf = [psobject].Assembly.GetType('System.Management.Automation.ClrFacade').GetField('_defaultEncoding', 'NonPublic, Static')
[Threading.Tasks.Parallel].GetField('s_defaultParallelOptions', 'NonPublic, Static').GetValue($null).MaxDegreeOfParallelism = 1
$__jf.SetValue($null, (& ([scriptblock]::Create(@'
class JanText : Text.UTF8Encoding {
static [Text.Encoding] $Old = [Text.Encoding]::Default
static [Text.Encoding] $Plain = [Text.UTF8Encoding]::new($false)
static [bool] $IsOld = $false
JanText() : base($false) { }
[int] GetMaxCharCount([int]$n) { return $n + 8 }
[Text.Decoder] GetDecoder() { return [JanTextDecoder]::new() }
[Text.Encoder] GetEncoder() { return [JanTextEncoder]::new() }
}
class JanTextDecoder : Text.Decoder {
[Text.Decoder] $By
[byte[]] $Held = [byte[]]::new(0)
[bool] $Begun = $false
[bool] $Counts = $true
[void] Say([bool]$old) { if ($this.Counts) { [JanText]::IsOld = $old } }
[int] GetCharCount([byte[]]$b, [int]$i, [int]$n) { return $n + 8 }
[int] GetChars([byte[]]$b, [int]$i, [int]$n, [char[]]$c, [int]$at) {
if ($this.By) { return $this.By.GetChars($b, $i, $n, $c, $at) }
if (-not $this.Begun) { $this.Begun = $true; $this.Counts = -not [Diagnostics.StackTrace]::new().ToString().Contains('.ReadScript'); $this.Say($false) }
$m = $n + $this.Held.Length
if ($this.Held.Length) { $a = [byte[]]::new($m); [Buffer]::BlockCopy($this.Held, 0, $a, 0, $this.Held.Length); [Buffer]::BlockCopy($b, $i, $a, $this.Held.Length, $n); $b = $a; $i = 0 }
$t = [char[]]::new($m + 1)
$k = [JanText]::Plain.GetDecoder().GetChars($b, $i, $m, $t, 0, $false)
$good = [JanText]::Plain.GetByteCount($t, 0, $k)
if ($good -le $m -and $k -lt $good) { $this.By = [JanText]::Plain.GetDecoder(); $this.Say($false) }
elseif ($good -gt $m -or ($k -lt $m -and $n -lt 1024)) { $this.By = [JanText]::Old.GetDecoder(); $this.Say([Array]::IndexOf($b, [byte]0, $i, $m) -lt 0) }
if ($this.By) { return $this.By.GetChars($b, $i, $m, $c, $at) }
$rest = [byte[]]::new($m - $k); [Buffer]::BlockCopy($b, $i + $k, $rest, 0, $m - $k); $this.Held = $rest
[Array]::Copy($t, 0, $c, $at, $k)
return $k
}
}
class JanTextEncoder : Text.Encoder {
[Text.Encoder] $By = [JanText]::Plain.GetEncoder()
[bool] $Sure = -not [JanText]::IsOld
[void] Judge([char[]]$c, [int]$i, [int]$n) {
if ($this.Sure -or [JanText]::Plain.GetByteCount($c, $i, $n) -eq $n) { return }
$this.Sure = $true
$t = [string]::new($c, $i, $n)
if ([string]::Equals([JanText]::Old.GetString([JanText]::Old.GetBytes($t)), $t, [StringComparison]::Ordinal)) { $this.By = [JanText]::Old.GetEncoder() }
}
[int] GetByteCount([char[]]$c, [int]$i, [int]$n, [bool]$end) { $this.Judge($c, $i, $n); return $this.By.GetByteCount($c, $i, $n, $end) }
[int] GetBytes([char[]]$c, [int]$i, [int]$n, [byte[]]$b, [int]$at, [bool]$end) { $this.Judge($c, $i, $n); return $this.By.GetBytes($c, $i, $n, $b, $at, $end) }
}
[JanText]::new()
'@))))
foreach ($__jf in 'Out-File','Export-Csv','Import-Csv','Select-String') { $global:PSDefaultParameterValues["${__jf}:Encoding"] = 'Default' }
} catch { } }"#;

/// The same for `cmd`. `chcp` says something, and `>nul` is refused where the null
/// device refuses the sandbox, so a loop that does nothing swallows it.
const CMD_UTF8: &str = "(for /f %_ in ('chcp 65001') do @cd .) & ";

/// Follows the line that runs a command. That line only fails when the command
/// did not run to its end: it does not parse, or it cut a table off and went on
/// to the next one, which `Out-Default` cannot print.
const POWERSHELL_CUT_SHORT: &str = "if (-not $?) { $global:__JanOk = $false }";

/// Lets a script start by its path, as the agent writes and runs them all the time.
/// Windows allows none by default. In the sandbox a policy that asks where a script
/// comes from cannot find out, and each one ended in "AuthorizationManager check
/// failed". A policy that an administrator set still comes first.
const POWERSHELL_RUN_SCRIPTS: &str = "$env:PSExecutionPolicyPreference = 'Bypass'";

/// Counts the errors that ended a statement and that nobody dealt with, in
/// `__JanThrown`; see [`located`]. `$Error` also has those that the script dealt with,
/// and PowerShell does not say which they are, so the script is read (`__jw`): the
/// command at the place of an error may have silenced it (`-ErrorAction
/// SilentlyContinue`, `2>$null`), or the place is in a `try` that has a `catch`, be it
/// through a function. `try { $tcp.Connect($at, 3000); 'open' } catch { 'closed' }`
/// answered "closed" and was reported as failed. A program that is missing is no
/// answer, however quietly it was called, and nor is one whose module cannot be loaded.
///
/// An error that a function writes is no more than one of a cmdlet, and many commands
/// of Windows are functions: `Get-NetTCPConnection`, `Get-ScheduledTask`. Only
/// `Write-Error` in one is the script's own word that it failed. Where such a function
/// crashes the question was not answered, whatever the script makes of it: in the
/// sandbox `Get-NetTCPConnection` cannot ask Windows, and "free" was wrong. When it was
/// called silently (`__jq`), the error is said here.
///
/// The stack of an error names lines, not columns, and comes in the language of
/// Windows. Its last entry is this script. An error may come from a loop a hundred
/// times, so what was found for a place is kept.
const POWERSHELL_VERDICT: &str = r#"$global:__JanThrown = 0; $__jt = @{}; $__jk = @{}
$__jn = @($Error | Where-Object { $_ -is [Management.Automation.ErrorRecord] })
$__jp = { param($p) if (-not $__jt.ContainsKey("$p")) {
    $a = if ($p) { [Management.Automation.Language.Parser]::ParseFile($p, [ref]$null, [ref]$null) } else { [Management.Automation.Language.Parser]::ParseInput($__JanBody, [ref]$null, [ref]$null) }
    $__jt["$p"] = @($a.FindAll({ $args[0] -is [Management.Automation.Language.CommandAst] -or ($args[0] -is [Management.Automation.Language.TryStatementAst] -and $args[0].CatchClauses.Count) }, $true)) }
  $__jt["$p"] }
$__js = '-(ea|erroraction)[\s:]+[''"]?(silentlycontinue|ignore|0|4)\b'
$__jf = { param($e) foreach ($f in @($e.ScriptStackTrace -split "`n" | Select-Object -SkipLast 1)) {
    if ($f -match '(\d+)\D*$') { $m = [int]$Matches[1]; @{ Line = $m; File = $(if ($f -match '[a-z]:\\[^<>|"*?]+\.psm?1') { $Matches[0] }) } } } }
$__jw = { param($e)
  $asks = $e.FullyQualifiedErrorId -notin 'CommandNotFoundException', 'CouldNotAutoloadMatchingModule'
  if ($asks -and $ErrorActionPreference -match '^(SilentlyContinue|Ignore)$') { return $true }
  $i = $e.InvocationInfo; $l = $i.ScriptLineNumber; $o = $i.OffsetInLine; $seen = $false
  foreach ($n in & $__jp $i.ScriptName) {
    if ($n -is [Management.Automation.Language.TryStatementAst]) {
      $b = $n.Body.Extent
      if (($l -gt $b.StartLineNumber -or ($l -eq $b.StartLineNumber -and $o -ge $b.StartColumnNumber)) -and ($l -lt $b.EndLineNumber -or ($l -eq $b.EndLineNumber -and $o -lt $b.EndColumnNumber))) { return $true }
    } elseif ($asks -and $n.Extent.StartLineNumber -eq $l -and $n.Extent.StartColumnNumber -eq $o) {
      if ($n.Extent.Text -match $__js) { return $true }
      for ($x = $n; $x; $x = $x.Parent) { foreach ($r in $x.Redirections) { if ($r -is [Management.Automation.Language.FileRedirectionAst] -and $r.FromStream -match 'Error|All') { return $true } } }
    }
  }
  foreach ($f in & $__jf $e) {
    if (-not $seen) { $seen = $true; if ($f.Line -eq $l) { continue } }
    foreach ($n in & $__jp $f.File) { if ($n -is [Management.Automation.Language.TryStatementAst] -and $n.Body.Extent.StartLineNumber -le $f.Line -and $n.Body.Extent.EndLineNumber -ge $f.Line) { return $true } }
  }
  $false }
$__jq = { param($e)
  foreach ($f in @(& $__jf $e | Select-Object -Skip 1)) { foreach ($n in & $__jp $f.File) { if ($n -is [Management.Automation.Language.CommandAst] -and $n.Extent.StartLineNumber -le $f.Line -and $n.Extent.EndLineNumber -ge $f.Line -and $n.Extent.Text -match $__js) { return $true } } }
  $ErrorActionPreference -match '^(SilentlyContinue|Ignore)$' }
$__jh = { param($e) $i = $e.InvocationInfo; $k = "$($i.ScriptName)|$($i.ScriptLineNumber)|$($i.OffsetInLine)|$($e.ScriptStackTrace)"
  if (-not $__jk.ContainsKey($k)) { $__jk[$k] = try { & $__jw $e } catch { $false } }
  $__jk[$k] }
$__jx = @($__jn | Where-Object { $m = $_.InvocationInfo.MyCommand
  $m -isnot [Management.Automation.CmdletInfo] -and $m -isnot [Management.Automation.ApplicationInfo] -and ($m -isnot [Management.Automation.FunctionInfo] -or $_.CategoryInfo.Activity -eq 'Write-Error') -and -not (& $__jh $_) })
$global:__JanThrown = $__jx.Count
if ($__jx.Count -and (& $__jq $__jx[0])) { [Console]::Error.WriteLine($__jx[0].ToString()) }
$__jy = { [Console]::Error.WriteLine($args[0]) }"#;

/// [`POWERSHELL_VERDICT`] for a PowerShell that is locked down. Nothing may parse a
/// script there, so it is read as text: the command at the place of an error, up to
/// where it ends, and the `try` blocks that a `catch` follows. `__jl` has where each
/// line begins. An error in a script file is not looked into.
const POWERSHELL_VERDICT_LOCKED: &str = r##"$__jn = @($Error | Select-Object -First ($Error.Count - $__jb) | Where-Object { $_.InvocationInfo })
$__jq = '''(?:[^'']|'''')*''|"(?:[^"`]|`.|"")*"'
$__jt = @([regex]::Matches($__JanBody, '(?is)\btry\s*(\{(?>' + $__jq + '|#[^\n]*|[^{}''"#]|(?<d>\{)|(?<-d>\}))*(?(d)(?!))\})\s*catch\b') | ForEach-Object { $_.Groups[1] })
$__jl = @(0); foreach ($__l in $__JanBody -split "`n") { $__jl += $__jl[-1] + $__l.Length + 1 }
$__jh = { param($e) $i = $e.InvocationInfo; $o = $__jl[$i.ScriptLineNumber - 1] + $i.OffsetInLine - 1
  if ($i.ScriptName -or $o -lt 0 -or $o -ge $__JanBody.Length) { return $false }
  if ($e.FullyQualifiedErrorId -notin 'CommandNotFoundException', 'CouldNotAutoloadMatchingModule') {
    if ($ErrorActionPreference -match '^(SilentlyContinue|Ignore)$') { return $true }
    if ($__JanBody.Substring($o) -match ('(?s)^(?>' + $__jq + '|`\r?\n|`.|\{(?>[^{}]+|(?<d>\{)|(?<-d>\}))*(?(d)(?!))\}|[^;|\r\n''"`{}])+') -and $Matches[0] -match '-(ea|erroraction)[\s:]+[''"]?(silentlycontinue|ignore|0|4)\b|2>\s*\$null') { return $true }
  }
  foreach ($t in $__jt) { if ($o -ge $t.Index -and $o -lt $t.Index + $t.Length) { return $true } }
  foreach ($f in @($e.ScriptStackTrace -split "`n" | Select-Object -Skip 1 | Select-Object -SkipLast 1)) {
    if ($f -match '(\d+)\D*$') { $m = [int]$Matches[1]; foreach ($t in $__jt) { if ($m -lt $__jl.Count -and $__jl[$m - 1] -lt $t.Index + $t.Length -and $__jl[$m] -gt $t.Index) { return $true } } } }
  $false }
$global:__JanThrown = @($__jn | Where-Object { $m = $_.InvocationInfo.MyCommand.CommandType
  $m -notmatch 'Cmdlet|Application' -and ($m -ne 'Function' -or $_.CategoryInfo.Activity -eq 'Write-Error') -and -not (& $__jh $_) }).Count
$__jy = { $args[0] | Out-Default }"##;

/// What a command that ends in an error the script dealt with is worth. `$?` is false
/// after `Get-Process java -ErrorAction SilentlyContinue` when none runs, and the call
/// failed without a word, although it asked for just that. What is not there is an
/// answer; anything else (no access, say) is a failure, and says why. So is a missing
/// path or drive elsewhere: the sandbox may only hide it. `Ignore` leaves no error.
/// Follows either verdict, so it keeps to what a locked-down PowerShell allows.
/// First of all comes [`selection_rule`].
const POWERSHELL_QUIET: &str = r#"if ($LASTEXITCODE -eq -1 -and $__JanBody -match '@SELECTION@') { $global:LASTEXITCODE = 0; $global:__JanOk = $true; & $__jy '@CUT@' }
$__jo = { param($e) $t = [string]$e.TargetObject
  $e.FullyQualifiedErrorId -like 'DriveNotFound*' -or ($e.FullyQualifiedErrorId -like 'PathNotFound*' -and $t -match '^([a-z]:|\\)' -and $t -notmatch ('^' + [regex]::Escape('@WS@'))) }
if (-not $global:__JanOk -and -not $global:__JanThrown -and -not $LASTEXITCODE) {
  $__je = $__jn | Select-Object -First 1
  if (-not $__je) { $global:__JanOk = $true }
  elseif (& $__jh $__je) { if ($__je.CategoryInfo.Category -eq 'ObjectNotFound' -and -not (& $__jo $__je)) { $global:__JanOk = $true } else { & $__jy "$__je" } } }"#;

/// `cargo build 2>&1 | Select-Object -First 40` ends the program as soon as it has its
/// lines, and PowerShell gives it the exit code -1. That is no failure, and neither
/// does it say that the build went well. Puts the pattern for such a command and the
/// note into a script.
pub(crate) fn selection_rule(script: &str) -> String {
    script
        .replace("@SELECTION@", r"(?is)\|\s*select(-object)?\s[^|;]*-(f|fi|fir|firs|first|i|in|ind|inde|index)\b")
        .replace(
            "@CUT@",
            "[shell: the selection ended the program as soon as it had its lines, so it is not known whether it would have succeeded.]",
        )
}

/// Ends a command with the status it earned; see [`located`].
const POWERSHELL_EXIT: &str = "if ($global:__JanThrown -or -not $global:__JanOk) \
     { if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1 }; \
     if ($LASTEXITCODE -and $global:__JanStderr) { exit $LASTEXITCODE }; exit 0";

/// Names the place a command is in by its real path.
///
/// `$PWD`, `Get-Location` and `Resolve-Path` gave the `JanWorkspace:` drive.
/// PowerShell's own commands follow it and nothing else does, so a path joined
/// to it failed in .NET ("The given path's format is not supported"), `node`,
/// `git` and every other program. Text with the members a location has is what
/// all of them take. `__JanHere` renews `$PWD`, which PowerShell sets anew
/// whenever the location changes; `__JanFull` makes a full path of one that is
/// relative to where the command is, or on a drive of ours.
pub(crate) const POWERSHELL_REAL_LOCATION: &str = r#"function global:Get-Location {
  foreach ($__l in @(Microsoft.PowerShell.Management\Get-Location @args)) {
    if ($__l -is [System.Management.Automation.PathInfo] -and $__l.Drive -and $__l.Drive.Name -match '^Jan(Workspace|Dir\d+)$') {
      $__p = $__l.ProviderPath; if ($__p.Length -gt 3) { $__p = $__p.TrimEnd('\') }
      Add-Member -InputObject $__p -PassThru -NotePropertyMembers @{ Path = $__p; ProviderPath = $__p; Drive = $__l.Drive; Provider = $__l.Provider }
    } else { $__l }
  }
}
function global:__JanHere { $global:PWD = Get-Location }
function global:__JanFull($__v) {
  if ($__v -isnot [string] -or $__v.Length -eq 0) { return $__v }
  if ($__v -match '^Jan(Workspace|Dir\d+):') { return $ExecutionContext.SessionState.Path.GetUnresolvedProviderPathFromPSPath($__v) }
  $__h = $ExecutionContext.SessionState.Path.CurrentLocation
  if ($__v.IndexOf(':') -ge 0 -or $__v -match '^[\\/~]' -or $__h.Provider.Name -ne 'FileSystem') { return $__v }
  $__h.ProviderPath.TrimEnd('\') + '\' + $__v.Replace('/', '\')
}
Update-TypeData -TypeName System.Management.Automation.PathInfo -MemberName Path -MemberType ScriptProperty -Force -Value {
  if ($this.Drive -and $this.Drive.Name -match '^Jan(Workspace|Dir\d+)$') { $this.ProviderPath } else { $this.PSBase.Path } }
Set-Item -Path Function:global:Pop-Location -Value { Microsoft.PowerShell.Management\Pop-Location @args; __JanHere }
__JanHere"#;

/// Sends `Set-Location`/`Push-Location` (and `cd`, `sl`, `chdir`, `pushd`) to
/// the workspace's full path through the `JanWorkspace:` drive instead.
///
/// In an AppContainer, PowerShell checks every folder above a location it is
/// asked to enter, and the sandbox may not look at those, so
/// `Set-Location C:\...\sessions\<id>` failed with "Access is denied" in the
/// agent's own workspace. The drive reaches the same folder without walking
/// its parents. Only arguments under `$env:JAN_WORKSPACE` change (the next
/// character after the workspace path must be a separator or the end, so a
/// sibling `...\sessions\abc` is not mistaken for `...\sessions\ab`);
/// everything else, parameter names included, is passed to the real cmdlet as given.
///
/// Inside the container the same walk refused an attached project folder
/// (`Set-Location C:\tmp\repo; npm test` -> "Access is denied", RQA-008), so an
/// existing absolute folder outside the workspace is entered through a drive of
/// its own as well.
pub(crate) const POWERSHELL_WORKSPACE_CD: &str = "foreach ($__jc in 'Set-Location','Push-Location') { \
     Set-Item -Path \"Function:global:$__jc\" -Value ([scriptblock]::Create(\
     'for ($i = 0; $i -lt $args.Count; $i++) { $a = $args[$i]; \
     if ($a -is [string] -and $env:JAN_WORKSPACE) { $n = $a.Replace(''/'', ''\\''); \
     if ($n.StartsWith($env:JAN_WORKSPACE, [StringComparison]::OrdinalIgnoreCase) -and \
     ($n.Length -eq $env:JAN_WORKSPACE.Length -or $n[$env:JAN_WORKSPACE.Length] -eq [char]92 \
     -or $env:JAN_WORKSPACE.EndsWith([string][char]92))) { \
     $args[$i] = ''JanWorkspace:\\'' + $n.Substring($env:JAN_WORKSPACE.Length).TrimStart(''\\'') } \
     elseif ($env:FLINT_SANDBOX -eq ''appcontainer'' -and [IO.Path]::IsPathRooted($n) -and $n -notmatch ''^[A-Za-z]+:$'' -and [IO.Directory]::Exists($n)) { \
     $d = ''JanDir'' + [Math]::Abs($n.ToLowerInvariant().GetHashCode()); \
     if (-not (Get-PSDrive -Name $d -ErrorAction SilentlyContinue)) { \
     $null = New-PSDrive -Name $d -PSProvider FileSystem -Root $n -Scope Global }; \
     $args[$i] = $d + '':\\'' } } }; \
     Microsoft.PowerShell.Management\\' + $__jc + ' @args; __JanHere')) }";

/// Makes the web commands a model reaches for behave in Windows PowerShell 5.1.
///
/// There `curl` is an alias of `Invoke-WebRequest`, so `curl -s URL` fails on
/// its parameters, and `Invoke-WebRequest` without `-UseBasicParsing` goes
/// through the Internet Explorer engine, which can stop on a security prompt no
/// one will answer: the tool call then sat on "Working..." until it timed out.
/// `curl` now reaches the real `curl.exe` when Windows ships one, and
/// `Invoke-WebRequest` uses basic parsing with the progress bar off.
pub(crate) const POWERSHELL_WEB_DEFAULTS: &str = "if (Get-Command curl.exe -CommandType Application -ErrorAction SilentlyContinue) \
     { Remove-Item Alias:curl -Force -ErrorAction SilentlyContinue }; \
     $global:ProgressPreference = 'SilentlyContinue'; \
     $global:PSDefaultParameterValues['Invoke-WebRequest:UseBasicParsing'] = $true";

/// `Rename-Item`, `Remove-Item` and `Move-Item` given a relative path, or one
/// on the `JanWorkspace:` drive, fail with "Access is denied" in the
/// AppContainer, because the provider reaches the file through the drive; the
/// same call with the full path succeeds, as do the .NET methods. The path is
/// sent to the cmdlet as a full one, from where the command is at that moment:
/// after `cd build` it is `build` that `Remove-Item *` empties. What is piped to one
/// goes on to the cmdlet, a name as a full path as well. Any other
/// drive-qualified, rooted or `~` path, and every other parameter, go through
/// as given.
pub(crate) const POWERSHELL_WORKSPACE_FILE_CMDS: &str = r#"foreach ($__jf in 'Rename-Item','Remove-Item','Move-Item') { Set-Item -Path "Function:global:$__jf" -Value ([scriptblock]::Create(@'
$__cmd = $MyInvocation.MyCommand.Name
$__switches = @('force','recurse','whatif','confirm','passthru','usetransaction')
$__pathNames = @('path','literalpath','destination')
$__named = @{}
$__positional = New-Object System.Collections.ArrayList
$__pos = 0
for ($__i = 0; $__i -lt $args.Count; $__i++) {
  $__a = $args[$__i]
  if ($__a -is [string] -and $__a.Length -gt 1 -and $__a.StartsWith('-') -and -not [char]::IsDigit($__a[1])) {
    $__n = $__a.Substring(1).TrimEnd(':')
    if ($__switches -contains $__n.ToLowerInvariant() -or ($__i + 1) -ge $args.Count) { $__named[$__n] = $true }
    else {
      $__i++
      $__v = $args[$__i]
      if ($__pathNames -contains $__n.ToLowerInvariant()) { if ($__v -is [array]) { $__v = @($__v | ForEach-Object { __JanFull $_ }) } else { $__v = __JanFull $__v } }
      $__named[$__n] = $__v
    }
  } else {
    if ($__cmd -eq 'Remove-Item' -or $__pos -eq 0 -or ($__cmd -eq 'Move-Item' -and $__pos -eq 1)) { $__a = __JanFull $__a }
    [void]$__positional.Add($__a)
    $__pos++
  }
}
$__real = 'Microsoft.PowerShell.Management\' + $__cmd
if ($MyInvocation.ExpectingInput) { $input | ForEach-Object { if ($_ -is [string]) { __JanFull $_ } else { $_ } } | & $__real @__positional @__named }
else { & $__real @__positional @__named }
'@)) }"#;


/// PowerShell prefers npm.ps1/npx.ps1 over their .cmd launchers. AppContainer
/// rejects those scripts during AuthorizationManager checks; the .cmd launchers
/// invoke the same Node CLI without PowerShell's script policy.
///
/// Aliases, not functions: `$?` is true after any function, so a failed
/// `npm test` came back as `[exit 0]`, and a function never sees the `--` of
/// `npm run build -- --mode x`.
pub(crate) const POWERSHELL_CMD_SHIMS: &str = "foreach ($__jn in 'npm','npx','corepack','pnpm','yarn') { \
     if (Get-Command ($__jn + '.cmd') -CommandType Application -ErrorAction SilentlyContinue) { \
     Set-Alias -Name $__jn -Value ($__jn + '.cmd') -Scope Global -Force } }";

/// A canonicalized Windows path without its verbatim `\\?\` prefix.
///
/// Windows PowerShell 5.1 can set its location to a `\\?\C:\...` drive root
/// and run scripts there, but creating a new file under it fails ("An object
/// at the specified path progress.log does not exist"). A managed worktree
/// arrives canonicalized, so a script run from it could not write a single
/// relative file. `\\?\UNC\server\share` becomes `\\server\share`.
pub(crate) fn without_verbatim_prefix(path: &str) -> String {
    if let Some(rest) = path.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{rest}")
    } else if let Some(rest) = path.strip_prefix(r"\\?\") {
        rest.to_string()
    } else {
        path.to_string()
    }
}

/// Remove the PowerShell prologue from an error message that quotes it.
///
/// A parse error in the command is reported against the wrapper line that
/// compiles it, and PowerShell echoes that line with its "At line" position
/// and `~~~` marker. Those lines name `JanWorkspace`, `__Jan` variables and
/// `[scriptblock]::Create`, none of which the model wrote; left in, it tried
/// to "fix" them. The parse error's own message, which points into the
/// command, is kept. The drive in a path is replaced by `workspace`, the
/// folder it stands for.
pub(crate) fn strip_prologue(output: &str, workspace: &str) -> String {
    const MARKERS: &[&str] = &["__Jan", "JanWorkspace -PSProvider", "[scriptblock]::Create("];
    let lines: Vec<&str> = output.split('\n').collect();
    let mut drop = vec![false; lines.len()];
    for (i, line) in lines.iter().enumerate() {
        if !MARKERS.iter().any(|m| line.contains(m)) {
            continue;
        }
        drop[i] = true;
        if i > 0 && lines[i - 1].trim_start().starts_with("At line:") {
            drop[i - 1] = true;
        }
        if let Some(next) = lines.get(i + 1) {
            let t = next.trim();
            if t.starts_with('+') && t[1..].trim().chars().all(|c| c == '~' || c == ' ') {
                drop[i + 1] = true;
            }
        }
    }
    let kept: Vec<&str> = lines.iter().zip(drop).filter(|(_, d)| !d).map(|(l, _)| *l).collect();
    let workspace = without_verbatim_prefix(workspace);
    kept.join("\n").replace("JanWorkspace:\\", &format!("{}\\", workspace.trim_end_matches('\\')))
}

/// Text to put between single quotes in a PowerShell command.
///
/// PowerShell ends a single-quoted string on `'` and also on the typographic
/// quotes U+2018 to U+201B, so a folder named `Bob’s project` ended the
/// literal early -- every command failed to parse, and a folder named to do
/// so could run a command nobody approved. Each of them is doubled, which is
/// how PowerShell escapes any of the five inside a literal.
pub(crate) fn ps_literal(text: &str) -> String {
    let mut out = String::with_capacity(text.len() + 2);
    for c in text.chars() {
        out.push(c);
        if matches!(c, '\'' | '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}') {
            out.push(c);
        }
    }
    out
}

/// Lines in which files are piped to a command that changes them, and what is there after.
#[cfg(all(test, windows))]
pub(crate) const PIPED_FILE_COMMANDS: [(&str, &str); 6] = [
    ("'x' > a.log; 'x' > b.log; Get-ChildItem *.log | Remove-Item; @(Get-ChildItem).Count", "0"),
    ("'x' > c1.log; mkdir sub | Out-Null; 'x' > sub/c2.log; Get-ChildItem -Recurse -Filter *.log | Remove-Item -Force; @(Get-ChildItem -Recurse -File).Count; Remove-Item sub", "0"),
    ("'x' > d1.txt; 'x' > d2.txt; Get-ChildItem d?.txt | Rename-Item -NewName { $_.Name -replace 'txt', 'md' }; (Get-ChildItem -Name) -join ','; Remove-Item *.md", "d1.md,d2.md"),
    ("'x' > e.txt; mkdir out | Out-Null; Get-ChildItem *.txt | Move-Item -Destination out; (Get-ChildItem -Recurse -File -Name) -join ','; Remove-Item out -Recurse", r"out\e.txt"),
    ("'x' > f1.txt; 'x' > f2.txt; 'f1.txt', 'f2.txt' | Remove-Item; @(Get-ChildItem).Count", "0"),
    ("'x' > g.txt; mkdir in | Out-Null; cd in; 'x' > h.txt; '../g.txt' | Move-Item -Destination .; (Get-ChildItem -Name) -join ','; cd ..; Remove-Item in -Recurse", "g.txt,h.txt"),
];

#[cfg(test)]
mod located_tests {
    use super::*;

    #[test]
    fn the_script_makes_inbox_cmdlets_available_before_anything_else() {
        let script = located(ShellFlavor::PowerShell, "Write-Output hi", Path::new(r"C:\ws"));
        assert!(
            script.starts_with(&format!(
                "if ($PSVersionTable.PSVersion.Major -lt 6) {{ {POWERSHELL_OWN_MODULES}; Import-Module Microsoft.PowerShell.Management,"
            )),
            "5.1 imports the core modules it cannot autoload in the sandbox"
        );
        let load = script.find("elseif (-not (Get-Command Write-Output").expect("pwsh 7 fallback");
        assert!(script[load..].contains("Import-Module -Assembly"));
        assert!(script[load..].contains("Microsoft.PowerShell.Commands.Management.dll"));
        let drive = script.find("New-PSDrive").unwrap();
        assert!(load < drive, "cmdlets load before New-PSDrive needs them");
    }

    #[test]
    fn verbatim_prefix_is_dropped() {
        assert_eq!(without_verbatim_prefix(r"\\?\C:\a\b"), r"C:\a\b");
        assert_eq!(without_verbatim_prefix(r"\\?\UNC\srv\share\x"), r"\\srv\share\x");
        assert_eq!(without_verbatim_prefix(r"C:\a"), r"C:\a");
    }

    /// The same run from a canonicalized (`\\?\`) workspace, which is how a
    /// managed worktree arrives: the relative write must still land.
    #[cfg(windows)]
    #[test]
    fn nested_powershell_writes_under_a_verbatim_workspace() {
        let dir = std::env::temp_dir().join(format!("jan-verbatim-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        let dir = dir.canonicalize().unwrap();
        assert!(dir.to_string_lossy().starts_with(r"\\?\"));
        std::fs::write(dir.join("s.ps1"), "Add-Content -Path progress.log -Value ok\n").unwrap();
        let script = located(
            ShellFlavor::PowerShell,
            "powershell -NoProfile -ExecutionPolicy Bypass -File .\\s.ps1",
            &dir,
        );
        let status = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .current_dir(&dir)
            .status()
            .unwrap();
        let log = std::fs::read_to_string(dir.join("progress.log")).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(log.trim(), "ok");
        assert_eq!(status.code(), Some(0));
    }

    /// A folder that merely starts with the workspace's name (`ab` vs `abc`)
    /// is not inside it: `Set-Location` there must reach the real folder, not
    /// be rewritten to a path under the `JanWorkspace:` drive.
    #[cfg(windows)]
    #[test]
    fn a_sibling_that_shares_the_workspace_prefix_is_not_rewritten() {
        let base = std::env::temp_dir().join(format!("jan-sib-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let ws = base.join("ab");
        let sibling = base.join("abc").join("x");
        std::fs::create_dir_all(&ws).unwrap();
        std::fs::create_dir_all(&sibling).unwrap();
        let script = located(
            ShellFlavor::PowerShell,
            &format!("Set-Location '{}'; (Get-Location).Path", sibling.display()),
            &ws,
        );
        let out = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .current_dir(&ws)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        let _ = std::fs::remove_dir_all(&base);
        assert!(
            text.trim().to_lowercase().ends_with(r"abc\x"),
            "got: {text} / {}",
            String::from_utf8_lossy(&out.stderr)
        );
        assert_eq!(out.status.code(), Some(0));
    }

    #[test]
    fn package_manager_shims_cover_pnpm_and_yarn() {
        for name in ["npm", "npx", "corepack", "pnpm", "yarn"] {
            assert!(POWERSHELL_CMD_SHIMS.contains(&format!("'{name}'")), "{name}");
        }
    }

    /// `npm` is `npm.cmd` as if that had been typed: a failing script fails the
    /// command, and `--` arrives with what follows it.
    #[cfg(windows)]
    #[test]
    fn a_failing_package_script_fails_the_command() {
        let dir = std::env::temp_dir().join(format!("jan-npm-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        for name in ["npm", "npx", "corepack", "pnpm", "yarn"] {
            std::fs::write(dir.join(format!("{name}.cmd")), "@echo got %*\r\n@exit /b 3\r\n").unwrap();
        }
        let path = format!("{};{}", dir.display(), std::env::var("PATH").unwrap());
        let run = |command: &str| {
            let out = std::process::Command::new("powershell.exe")
                .args(["-NoProfile", "-NonInteractive", "-Command"])
                .arg(located(ShellFlavor::PowerShell, command, &dir))
                .env("PATH", &path)
                .current_dir(&dir)
                .output()
                .unwrap();
            (out.status.code(), String::from_utf8_lossy(&out.stdout).trim().replace("\r\n", "|"))
        };
        let ran = [
            run("npm test"),
            run("npm run build -- --mode 'a b'"),
            run("yarn build; pnpm lint"),
            // The last statement decides, as it does after any program.
            run("npx tsc; 'done'"),
            run("npm test; if ($?) { 'passed' } else { \"failed: $LASTEXITCODE\" }"),
        ];
        let _ = std::fs::remove_dir_all(&dir);
        let told = |code: i32, text: &str| (Some(code), text.to_string());
        assert_eq!(ran, [
            told(3, "got test"),
            told(3, "got run build -- --mode \"a b\""),
            told(3, "got build|got lint"),
            told(0, "got tsc|done"),
            told(0, "got test|failed: 3"),
        ]);
    }

    /// `curl` in Windows PowerShell reaches the real curl.exe, not the
    /// `Invoke-WebRequest` alias, which failed on `curl -s URL` in the app.
    #[cfg(windows)]
    #[test]
    fn powershell_curl_is_the_real_curl() {
        let windir = std::env::var("SystemRoot").unwrap_or_else(|_| r"C:\Windows".into());
        if !std::path::Path::new(&windir).join(r"System32\curl.exe").exists() {
            return; // Windows builds before 1803 ship no curl.exe
        }
        let dir = std::env::temp_dir();
        let script = located(ShellFlavor::PowerShell, "curl --version", &dir);
        let out = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .current_dir(&dir)
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(text.starts_with("curl "), "got: {text}");
        assert_eq!(out.status.code(), Some(0));
    }

    /// A nested `powershell -File` runs at the workspace: its relative write
    /// lands there, its parameters arrive, and its exit code is the call's.
    #[cfg(windows)]
    #[test]
    fn nested_powershell_file_runs_at_the_workspace() {
        let dir = std::env::temp_dir().join(format!("jan-nested-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(
            dir.join("s.ps1"),
            "param([int]$Stages = 3, [string]$Name = 'x')\n\
             Add-Content -Path progress.log -Value \"ok $Stages $Name\"\n\
             exit 4\n",
        )
        .unwrap();
        let script = located(
            ShellFlavor::PowerShell,
            "powershell -NoProfile -ExecutionPolicy Bypass -File .\\s.ps1 -Stages 2 -Name 'a b'",
            &dir,
        );
        let status = std::process::Command::new("powershell.exe")
            .args(["-NoProfile", "-NonInteractive", "-Command", &script])
            .current_dir(&dir)
            .status()
            .unwrap();
        let log = std::fs::read_to_string(dir.join("progress.log")).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(log.trim(), "ok 2 a b");
        assert_eq!(status.code(), Some(4));
    }

    #[test]
    fn prologue_echoes_are_stripped_and_the_rest_kept() {
        let out = "At line:1 char:15\n+ Write-Output (1 +\n+               ~~~\nMissing expression.\n\
                   At line:2 char:1\n+ . ([scriptblock]::Create('Write-Output (1 +\n+ ~~~~~~~~~\n\
                   + $global:__JanOk = $?\n+ ~\n[exit 1]";
        let s = strip_prologue(out, "C:\\ws");
        assert!(!s.contains("__Jan") && !s.contains("scriptblock"), "{s}");
        assert!(s.contains("+ Write-Output (1 +") && s.contains("Missing expression."), "{s}");
        assert!(s.contains("At line:1 char:15") && !s.contains("At line:2"), "{s}");
        assert!(s.ends_with("[exit 1]"), "{s}");
        assert_eq!(strip_prologue("plain\n[exit 0]", "C:\\ws"), "plain\n[exit 0]");
    }

    /// Runs `command` through the real wrapper in unsandboxed Windows
    /// PowerShell, which parses it exactly as the sandboxed one does.
    #[cfg(windows)]
    fn run_wrapped(command: &str) -> (i32, String, String) {
        run_script(|ws| located(ShellFlavor::PowerShell, command, ws))
    }

    /// Runs what `script` makes of a workspace of its own in Windows PowerShell.
    #[cfg(windows)]
    fn run_script(script: impl Fn(&Path) -> String) -> (i32, String, String) {
        run_script_with(script, |_| {})
    }

    #[cfg(windows)]
    fn run_script_with(
        script: impl Fn(&Path) -> String,
        prepare: impl Fn(&mut std::process::Command),
    ) -> (i32, String, String) {
        let ws = crate::test_temp_root().join(format!(
            "jan-wrapped-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        std::fs::create_dir_all(&ws).unwrap();
        let mut shell = std::process::Command::new("powershell");
        shell.args(["-NoProfile", "-NonInteractive", "-Command"]).arg(script(&ws)).current_dir(&ws);
        prepare(&mut shell);
        let out = shell.output().expect("powershell runs");
        let _ = std::fs::remove_dir_all(&ws);
        (
            out.status.code().unwrap_or(-1),
            String::from_utf8_lossy(&out.stdout).to_string(),
            String::from_utf8_lossy(&out.stderr).to_string(),
        )
    }

    /// Windows shells write in the console's old code page unless told otherwise:
    /// "Größe" arrived as "Gr\u{fffd}\u{fffd}e", and letters that code page does not
    /// have, a Cyrillic file name for one, as question marks.
    #[cfg(windows)]
    #[test]
    fn letters_come_out_as_they_are() {
        let (code, out, err) = run_wrapped(
            "Write-Output 'Größe ✓ Привет'; cmd /c 'echo zwei Größen'; 'drei Größen ✓' | findstr drei; \
             Set-Content 'Übung Привет.txt' x; Get-ChildItem -Name",
        );
        for said in ["Größe ✓ Привет", "zwei Größen", "drei Größen ✓", "Übung Привет.txt"] {
            assert!(out.contains(said), "{said}: {out} / {err}");
        }
        assert_eq!((code, err.as_str()), (0, ""), "{out}");
        assert!(run_wrapped("Get-Item 'nicht größer'").2.contains("nicht größer"));

        let dir = tempfile::tempdir().unwrap();
        let shell = |flavor, program: &str, args: &[&str], command: &str, cwd: Option<&Path>| {
            let cfg = ShellConfig {
                program: program.into(),
                args: args.iter().map(|a| a.to_string()).collect(),
                via_stdin: false,
                flavor,
                description: "test",
            };
            let mut cmd = std::process::Command::new(program);
            shell_line(&mut cmd, &cfg, command, cwd, true);
            let out = cmd.current_dir(dir.path()).output().unwrap();
            (out.status.code(), String::from_utf8_lossy(&out.stdout).into_owned())
        };
        let chained = "echo Größe ✓ && cmd /c exit 3 || (echo \"q u\" & dir /b & exit 4)";
        std::fs::write(dir.path().join("Übung Привет.txt"), "x").unwrap();
        let (code, out) = shell(ShellFlavor::Cmd, "cmd", &["/C"], chained, Some(dir.path()));
        assert_eq!(out.replace("\r\n", "\n"), "Größe ✓ \n\"q u\" \nÜbung Привет.txt\n");
        assert_eq!(code, Some(4));
        // A supervised job starts without the prologue.
        let job = shell(ShellFlavor::PowerShell, "powershell", &["-NoProfile", "-Command"], "'Größe ✓'; exit 5", None);
        assert_eq!((job.0, job.1.trim()), (Some(5), "Größe ✓"));
    }

    /// A method of a PowerShell class runs in the runspace that defined it, and that one
    /// waits for the other: reading a file there took for ever.
    #[cfg(windows)]
    #[tokio::test]
    async fn files_can_be_read_in_another_runspace() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("f.txt"), "there").unwrap();
        let cfg = ShellConfig {
            program: "powershell".into(),
            args: ["-NoProfile", "-NonInteractive", "-Command"].map(String::from).to_vec(),
            via_stdin: false,
            flavor: ShellFlavor::PowerShell,
            description: "test",
        };
        for command in [
            "[powershell]::Create().AddScript(\"Get-Content '$PWD\\f.txt'\").Invoke()",
            "$p = [RunspaceFactory]::CreateRunspacePool(1, 2); $p.Open(); $s = [PowerShell]::Create(); $s.RunspacePool = $p; \
             [void]$s.AddScript(\"Get-Content '$PWD\\f.txt'\"); $s.EndInvoke($s.BeginInvoke())",
        ] {
            let child = spawn(&cfg, command, dir.path(), None).await.unwrap();
            let pid = child.id().unwrap();
            // PowerShell looks for a command in every module of the PC: 20 seconds on
            // GitHub's, which has 264 and keeps the list of them in a place of its own.
            let out = tokio::time::timeout(std::time::Duration::from_secs(120), child.wait_with_output()).await;
            kill_tree(pid);
            let out = out.unwrap_or_else(|_| panic!("it never came back: {command}")).unwrap();
            assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "there", "{}", String::from_utf8_lossy(&out.stderr));
        }
    }

    /// The bash of Git for Windows cut a command after 8,191 characters and said
    /// nothing: a file written with `cat > f <<'EOF'` ended in the middle, what came
    /// after it was not run, and all that was "exit 0". PowerShell could not be
    /// started at all: "The filename or extension is too long".
    #[cfg(windows)]
    #[tokio::test]
    async fn a_long_command_is_run_whole() {
        let dir = tempfile::tempdir().unwrap();
        let text = "Zeile ✓ it's \"one\" $HOME `x`\n".repeat(3_000);
        for cfg in candidates() {
            let command = match cfg.flavor {
                ShellFlavor::Posix => format!("cat > t.txt <<'EOF'\n{text}EOF\necho \"end [$1$#]\"; env | grep -c JAN_COMMAND; exit 3"),
                ShellFlavor::PowerShell => format!(
                    "Set-Content t.txt @'\n{text}'@ -NoNewline; \"end [$args]\"; @(Get-ChildItem Env:JAN_COMMAND*).Count; exit 3"
                ),
                ShellFlavor::Cmd => continue,
            };
            let child = spawn(&cfg, &command, dir.path(), None).await.unwrap_or_else(|e| panic!("{cfg:?}: {e}"));
            let out = child.wait_with_output().await.unwrap();
            let (said, err) = (String::from_utf8_lossy(&out.stdout), String::from_utf8_lossy(&out.stderr));
            assert_eq!(said.replace("\r\n", "\n"), "end [0]\n0\n".replace("[0]", if cfg.flavor == ShellFlavor::Posix { "[0]" } else { "[]" }), "{cfg:?}: {err}");
            assert_eq!(out.status.code(), Some(3), "{cfg:?}");
            let written = std::fs::read_to_string(dir.path().join("t.txt")).unwrap();
            let whole = if cfg.flavor == ShellFlavor::Posix { text.as_str() } else { text.trim_end() };
            assert!(written == whole, "{cfg:?}: {} of {} bytes", written.len(), whole.len());
        }
    }

    /// PowerShell 5.1 reads a UTF-8 file as if it were in the old code page and
    /// writes that, UTF-16 or ASCII: `Set-Content` made question marks of Cyrillic
    /// text, and `-replace` did not find "Größe" in a file that has it.
    #[cfg(windows)]
    #[test]
    fn files_are_read_and_written_as_utf8() {
        // The letter is in the code page of a western Windows only; elsewhere that
        // half says nothing.
        let bytes = "([IO.File]::ReadAllBytes($p) | ForEach-Object { $_.ToString('x2') }) -join ''";
        let show = |file: &str| format!("$p = Join-Path $env:JAN_WORKSPACE '{file}'; {bytes}");
        let utf8 = |text: &str| text.bytes().map(|b| format!("{b:02x}")).collect::<String>();
        let put = "[IO.File]::WriteAllText((Join-Path $env:JAN_WORKSPACE 'a.txt'), \"Größe Привет`nzwei`n\")";
        let ran = |command: String| {
            let (code, out, err) = run_wrapped(&command);
            assert_eq!((code, err.as_str()), (0, ""), "{command}: {out}");
            out.replace("\r\n", "\n").trim().to_string()
        };

        assert_eq!(ran(format!("{put}; Get-Content a.txt; Get-Content a.txt -Tail 1; (Get-Content a.txt -Raw).Length")), "Größe Привет\nzwei\nzwei\n18");
        assert_eq!(
            ran(format!("{put}; (Get-Content a.txt) -replace 'Größe', 'Maß' | Set-Content a.txt; Add-Content a.txt 'ü'; {}", show("a.txt"))),
            utf8("Maß Привет\r\nzwei\r\nü\r\n")
        );
        assert_eq!(ran(format!("'Größe ✓' > b.txt; 'ü' | Out-File b.txt -Append; {}", show("b.txt"))), utf8("Größe ✓\r\nü\r\n"));
        assert_eq!(ran(format!("Set-Content c.txt 'plain'; {}", show("c.txt"))), utf8("plain\r\n"));
        assert_eq!(
            ran("[pscustomobject]@{ Name = 'Jörg Ж' } | Export-Csv d.csv -NoTypeInformation; (Import-Csv d.csv).Name; Get-Content d.csv | Select-String Ж".into()),
            "Jörg Ж\n\n\"Jörg Ж\""
        );
        // What says its encoding is read by that, and one that is asked for is kept.
        assert_eq!(ran("Set-Content e.txt 'Größe' -Encoding Unicode; Get-Content e.txt; (Get-Item e.txt).Length".into()), "Größe\n16");

        // A file of the old code page stays one.
        let old = "$o = [Text.Encoding]::Default; if ($o.IsSingleByte -and $o.GetString($o.GetBytes('ß')) -eq 'ß') { \
                   $p = Join-Path $env:JAN_WORKSPACE 'f.txt'; [IO.File]::WriteAllBytes($p, $o.GetBytes('Straße' + \"`r`n\")); \
                   Get-Content f.txt; (Get-Content f.txt) -replace 'Str', 'Tr' | Set-Content f.txt; $o.GetString([IO.File]::ReadAllBytes($p)); \
                   Select-String -Path f.txt -Pattern 'aße' -Quiet; Set-Content g.txt 'Größe ✓'; Get-Content g.txt } else { 'other' }";
        let said = ran(old.into());
        assert!(said == "other" || said == "Straße\nTraße\n\nTrue\nGröße ✓", "{said}");

        // The rest is about the letters of a western Windows.
        if said == "other" {
            return;
        }
        let bytes = |name: &str, code: &str| format!("[IO.File]::WriteAllBytes((Join-Path $env:JAN_WORKSPACE '{name}'), $o.GetBytes({code}))");
        let o = "$o = [Text.Encoding]::Default";
        // It ends in its only letter, or the first one stands at the end of a block.
        assert_eq!(ran(format!("{o}; {}; Get-Content h.txt; (Get-Content h.txt -Raw).Length", bytes("h.txt", "'café'"))), "café\n4");
        assert_eq!(
            ran(format!("{o}; {}; $t = Get-Content i.txt -Raw; $t.Length; $t.Substring(1022)", bytes("i.txt", "('x' * 1023) + 'éà und ü'"))),
            "1031\nxéà und ü"
        );
        let split = "[IO.File]::WriteAllText((Join-Path $env:JAN_WORKSPACE 'j.txt'), ('x' * 1023) + 'éà und ✓')";
        assert_eq!(ran(format!("{split}; $t = Get-Content j.txt -Raw; $t.Length; $t.Substring(1022)")), "1031\nxéà und ✓");
        // What is written after it is alike, however often: a list made line by line,
        // and a file with its backup.
        let old = |text: &str| text.chars().map(|c| format!("{:02x}", c as u32)).collect::<String>();
        let list = format!("{o}; {}; foreach ($n in (Get-Content q.txt)) {{ \"$n;1\" >> r.csv }}; {}", bytes("q.txt", "\"ä`nö`nü`n\""), show("r.csv"));
        assert_eq!(ran(list), old("ä;1\r\nö;1\r\nü;1\r\n"));
        let backup = format!(
            "{o}; {}; $t = Get-Content s.ini; $t | Set-Content s.bak; $t -replace 'ä','ö' | Set-Content s.ini; {}; {}",
            bytes("s.ini", "'ä'"),
            show("s.bak"),
            show("s.ini")
        );
        assert_eq!(ran(backup), format!("{}\n{}", old("ä\r\n"), old("ö\r\n")));
        // A picture says nothing about the next file, and the next file read decides anew.
        let picture = "[IO.File]::WriteAllBytes((Join-Path $env:JAN_WORKSPACE 'k.png'), [byte[]](0x89, 0x50, 0, 0xE4, 0x20, 0xF6))";
        let written = |file: &str| show(file);
        assert_eq!(ran(format!("{picture}; $null = Get-Content k.png; Set-Content l.txt 'Größe'; {}", written("l.txt"))), utf8("Größe\r\n"));
        assert_eq!(
            ran(format!("{o}; {}; {put}; $null = Get-Content h.txt; $null = Get-Content a.txt; Set-Content n.txt 'ü'; {}", bytes("h.txt", "'café'"), written("n.txt"))),
            utf8("ü\r\n")
        );
        // What the old code page lacks makes a file one in UTF-8.
        assert_eq!(
            ran(format!("{o}; {}; $null = Get-Content h.txt; Set-Content p.txt 'ü✓'; {}", bytes("h.txt", "'café'"), written("p.txt"))),
            utf8("ü✓\r\n")
        );
    }

    /// PowerShell reads the modules it looks through for a command. One that is in the
    /// old code page decided how the next file was written.
    #[cfg(windows)]
    #[test]
    fn a_module_does_not_decide_how_files_are_written() {
        let base = crate::test_temp_root().join(format!("jan-old-module-{}", std::process::id()));
        // "ü" is 0xFC in the old code page.
        for (name, author) in [("JanOld", &b"M\xFCller"[..]), ("JanNew", "Müller".as_bytes())] {
            std::fs::create_dir_all(base.join(name)).unwrap();
            let text = [b"# ", author, format!("\nfunction Get-{name} {{ 'found' }}\n").as_bytes()].concat();
            std::fs::write(base.join(name).join(format!("{name}.psm1")), text).unwrap();
        }
        let bytes = "([IO.File]::ReadAllBytes((Join-Path $env:JAN_WORKSPACE 'b.txt')) | ForEach-Object { $_.ToString('x2') }) -join ''";
        let ran = |command: &str| {
            let modules = base.display();
            let (code, out, err) = run_wrapped(&format!("$env:PSModulePath = '{modules};' + $env:PSModulePath; {command}; {bytes}"));
            assert_eq!((code, err.as_str()), (0, ""), "{command}: {out}");
            out.replace("\r\n", "\n").trim().to_string()
        };
        assert_eq!(ran("Get-JanOld; Set-Content b.txt 'ü'"), "found\nc3bc0d0a");
        // Nor does one in UTF-8 change a file that is in the old code page.
        if run_wrapped("[Text.Encoding]::Default.IsSingleByte").1.trim() == "True" {
            let old = "[IO.File]::WriteAllBytes((Join-Path $env:JAN_WORKSPACE 'a.txt'), [byte[]](0xFC, 13, 10)); $t = Get-Content a.txt";
            assert_eq!(ran(&format!("{old}; Get-JanNew; $t | Set-Content b.txt")), "found\nfc0d0a");
        }
        let _ = std::fs::remove_dir_all(&base);
    }

    /// Where a policy locks PowerShell down (App Control, AppLocker), or its temp
    /// folder cannot be written, it runs in constrained language mode. Nothing of
    /// the prologue can be set up there: the command was never run, and its result
    /// said `[exit 0]`.
    #[cfg(windows)]
    #[test]
    fn a_locked_down_powershell_still_runs_the_command() {
        let locked = |command: &str| {
            run_script(|ws| {
                format!(
                    "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n{}",
                    located(ShellFlavor::PowerShell, command, ws)
                )
            })
        };
        let (code, out, err) = locked("Set-Content a.txt 'it''s'; Get-Content a.txt; cmd /c echo native");
        assert!(out.contains("it's") && out.contains("native"), "{out} / {err}");
        assert_eq!((code, err.as_str()), (0, ""), "{out}");
        let (code, out, err) = locked("Set-Content b.txt x; Get-Item b.txt | Select-Object Name,Length");
        assert!(out.contains("b.txt"), "{out:?} / {err}");
        assert_eq!(code, 0, "{out} / {err}");

        assert_eq!(locked("cmd /c exit 3").0, 3);
        assert_eq!(locked("Get-Item nothere.txt").0, 1);
        // What the policy forbids is a failure too, whatever comes after it.
        let (code, out, err) = locked("[IO.File]::ReadAllText('x'); 'after'");
        assert!(out.contains("after") && err.contains("language mode"), "{out} / {err}");
        assert_eq!(code, 1, "{out} / {err}");
        // So is any other statement that threw, and a command that is none.
        for broken in ["1/0; 'after'", "Write-Output (1 +", "Write-Output 'open"] {
            let (code, out, err) = locked(broken);
            assert!(!err.is_empty(), "{broken}: {out}");
            assert_eq!(code, 1, "{broken}: {out} / {err}");
        }
        assert_eq!(locked("Get-Command no-such-thing-jan -ErrorAction SilentlyContinue; 'ok'").0, 0);
    }

    /// `cargo build 2>&1 | Select-Object -First 40` ends the program once it has its
    /// lines. PowerShell gives it the exit code -1 then, and the command had failed.
    #[cfg(windows)]
    #[test]
    fn a_program_that_a_selection_cut_off_has_not_failed() {
        let locked = "$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n";
        for before in ["", locked] {
            let run = |command: &str| run_script(|ws| before.to_string() + &located(ShellFlavor::PowerShell, command, ws));
            for select in ["Select-Object -First 2", "select -f 2", "Select-Object -Index 0,1"] {
                let (code, out, err) = run(&format!("cmd /c \"for /l %i in (1,1,3000) do @echo %i\" | {select}"));
                assert_eq!(code, 0, "{select}: {out} / {err}");
                assert!(out.starts_with("1\r\n2\r\n") && !out.contains("3000"), "{select}: {out}");
                assert!((out + &err).contains("ended the program"), "{select}: {err}");
            }
            // What the program says itself counts, and so does -1 without a selection.
            assert_eq!(run("cmd /c \"echo a& exit 3\" | Select-Object -First 5").0, 3);
            assert_eq!(run("cmd /c \"exit -1\"").0, -1);
        }
    }

    /// Windows takes 32,767 characters, and a quote is one more on the way there.
    #[cfg(windows)]
    #[test]
    fn the_longest_command_in_a_line_fits_in_it() {
        for quote in ['\'', '"'] {
            let command: String = std::iter::repeat_n(quote, 200_000).collect();
            let line = (0..command.len()).rev().find(|n| long_command_parts(&command[..*n]).is_empty()).unwrap();
            let script = located(ShellFlavor::PowerShell, &command[..line], Path::new(r"C:\Users\someone\AppData\Roaming\Flint\data\agent-workspace\sessions\x"));
            let sent = script.len() + script.matches('"').count();
            assert!(sent < 32_000, "{line} times {quote}: {sent}");
        }
    }

    /// The command is there, but its module cannot be loaded: nothing was asked.
    #[cfg(windows)]
    const BROKEN_MODULE: &str = "$null = mkdir mods\\JanBroken; \
        Set-Content mods\\JanBroken\\JanBroken.psd1 \"@{ ModuleVersion = '1.0'; PowerShellVersion = '99.0'; FunctionsToExport = 'Get-JanBroken' }\"; \
        $env:PSModulePath += \";$PWD\\mods\"; if (Get-JanBroken -EA 0) { 'taken' } else { 'free' }";

    /// The answers of [`an_error_that_the_script_dealt_with_is_an_answer`], where the
    /// script can only be read as text.
    #[cfg(windows)]
    #[test]
    fn a_locked_down_powershell_knows_what_the_script_dealt_with() {
        let locked = |command: &str| {
            run_script(|ws| {
                let script = located(ShellFlavor::PowerShell, command, ws);
                format!("$ExecutionContext.SessionState.LanguageMode = 'ConstrainedLanguage'\n{script}")
            })
        };
        for (command, answer) in [
            ("Get-Process -Name no-such-one-jan -ErrorAction SilentlyContinue | Select-Object Id", ""),
            ("Get-Process no-such-one-jan `\n  -ErrorAction SilentlyContinue |\n  Select-Object Id", ""),
            ("Get-Command no-such-jan -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source", ""),
            ("Get-Item nothere.txt -ErrorAction Ignore", ""),
            ("Get-Item nothere.txt 2>$null", ""),
            ("if (Get-Item nothere.txt -EA 0) { 'taken' } else { 'free' }", "free"),
            ("try { throw 'on purpose' } catch { 'caught' }", "caught"),
            ("$n = 1\ntry { \"a brace { in $n\"; # and } here\n  if ($n) { [IO.File]::ReadAllText('x') } } catch { 'caught' }", "a brace { in 1\r\ncaught"),
            ("function read { nosuch-jan }\ntry { read } catch { 'caught' }", "caught"),
        ] {
            let (code, out, err) = locked(command);
            assert_eq!((code, out.trim(), err.as_str()), (0, answer, ""), "{command}");
        }
        for (command, why) in [
            ("Get-Item nothere.txt", "nothere.txt"),
            ("Get-Item a.txt -ErrorAction SilentlyContinue; Get-Item nothere.txt", "nothere.txt"),
            ("Get-ChildItem 'C:\\System Volume Information' -ErrorAction SilentlyContinue", "denied"),
            ("Get-Item 'C:\\no-such-folder-jan\\a.txt' -ErrorAction SilentlyContinue", "no-such-folder-jan"),
            ("try { throw 'on purpose' } catch { }", "on purpose"),
            ("try { 1 } catch { }; nosuch-jan; 'after'", "nosuch-jan"),
            ("try { throw 'a' } catch { nosuch-jan }; 'after'", "nosuch-jan"),
            (BROKEN_MODULE, "Get-JanBroken"),
        ] {
            let (code, out, err) = locked(command);
            assert_eq!(code, 1, "{command}: {out} / {err}");
            assert!(out.contains(why) || err.contains(why), "{command}: {out} / {err}");
        }
    }

    /// A model joins a path to the place it is in and gives it to whatever
    /// comes next: .NET, `node`, `git`. Only PowerShell's own commands know the
    /// drive the shell works from.
    #[cfg(windows)]
    #[test]
    fn the_location_is_a_path_that_every_program_understands() {
        let (code, out, err) = run_wrapped(
            "Set-Content a.txt one; $null = mkdir sub; Set-Content sub\\b.txt two; $read = { param($p) \"<$([IO.File]::ReadAllText($p).Trim())>\" }; \
             & $read (Join-Path $PWD 'a.txt'); & $read (Join-Path (Get-Location) 'a.txt'); & $read \"$PWD\\a.txt\"; & $read \"$(Get-Location)\\a.txt\"; \
             & $read ($PWD.Path + '\\a.txt'); & $read ((Get-Location).Path + '\\a.txt'); & $read ((pwd).ProviderPath + '\\a.txt'); & $read (Resolve-Path a.txt).Path; \
             cmd /c type \"$PWD\\a.txt\"; \
             cd sub; & $read \"$PWD\\b.txt\"; cd ..; & $read \"$PWD\\a.txt\"; Push-Location sub; & $read (Join-Path $PWD 'b.txt'); Pop-Location; & $read \"$PWD\\a.txt\"; \
             Get-Location; $PWD; Resolve-Path sub",
        );
        assert_eq!(code, 0, "{out} / {err}");
        assert_eq!((out.matches("<one>").count(), out.matches("<two>").count()), (10, 2), "{out} / {err}");
        assert!(out.contains("one\r\n") && !out.contains("JanWorkspace") && err.is_empty(), "{out} / {err}");
        // What the commands of the location promise otherwise is as it was.
        let (code, out, err) = run_wrapped(
            "cd HKCU:\\Software; \"$PWD\"; (Get-Location).Path; cd C:\\; \"$PWD\"; Resolve-Path nothere-jan; \"ok=$?\"; (Get-Location -PSProvider Registry).Path",
        );
        assert_eq!(out.matches("HKCU:\\Software").count(), 3, "{out} / {err}");
        assert!(out.contains("\r\nC:\\\r\n") && out.contains("ok=False"), "{out} / {err}");
        assert_ne!(code, 99);
    }

    /// `cd build; Remove-Item * -Recurse` empties `build`, not the workspace.
    #[cfg(windows)]
    #[test]
    fn the_file_commands_act_where_the_command_has_gone_to() {
        let (code, out, err) = run_wrapped(
            "$all = { (Get-ChildItem -Recurse -Name | Sort-Object) -join ',' }; Set-Content a.txt top; $null = mkdir sub\\deep; 'a','b','c' | % { Set-Content sub\\$_.txt sub }; \
             cd sub; Remove-Item a.txt; Move-Item b.txt deep; Rename-Item c.txt d.txt; Move-Item d.txt ..\\up.txt; cd ..; & $all; Get-Content a.txt; \
             Push-Location sub; Remove-Item * -Recurse -Force; Pop-Location; & $all; Remove-Item up.txt; & $all; \
             cd HKCU:\\; Remove-Item nothere-jan -ErrorAction SilentlyContinue; cd JanWorkspace:\\; & $all",
        );
        assert_eq!(code, 0, "{out} / {err}");
        let lines: Vec<&str> = out.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
        assert_eq!(lines, ["a.txt,sub,sub\\deep,sub\\deep\\b.txt,up.txt", "top", "a.txt,sub,up.txt", "a.txt,sub", "a.txt,sub"], "{err}");
    }

    /// The same for the three commands that take a relative path as a full one:
    /// `-WhatIf` names the path they were given.
    #[cfg(windows)]
    #[test]
    fn a_path_on_the_drive_reaches_the_file_commands_as_a_full_one() {
        let (code, out, err) = run_wrapped(
            "Set-Content a.txt one; Remove-Item -LiteralPath (Join-Path (Get-Location) 'a.txt') -WhatIf; Remove-Item JanWorkspace:\\a.txt -WhatIf; \
             Move-Item 'JanWorkspace:\\a.txt' 'JanWorkspace:/b.txt'; Rename-Item -Path \"$PWD\\b.txt\" -NewName c.txt; Get-ChildItem -Name; \
             $global:__JanSeen = @('JanWorkspace:\\x\\y.txt', 'JanWorkspace:', 'janworkspace:\\', 'x', 'C:\\z' | ForEach-Object { __JanFull $_ }); $global:__JanSeen -replace [regex]::Escape($env:JAN_WORKSPACE), '<ws>'",
        );
        assert_eq!(code, 0, "{out} / {err}");
        assert!(out.contains("c.txt") && !out.contains("a.txt\r\nc.txt"), "{out} / {err}");
        assert!(out.contains("<ws>\\x\\y.txt\r\n<ws>\\\r\n<ws>\\\r\n<ws>\\x\r\nC:\\z"), "{out} / {err}");
        // And no message names the drive.
        let (_, out, err) = run_wrapped("Get-Content nothere.txt; Get-Item sub\\x");
        let shown = strip_prologue(&err, r"\\?\C:\my ws");
        assert!(err.contains("JanWorkspace:\\nothere.txt") && !shown.contains("JanWorkspace"), "{out} / {err}");
        assert!(shown.contains("'C:\\my ws\\nothere.txt'") && shown.contains("C:\\my ws\\sub\\x"), "{shown}");
    }

    /// b6343e27/3a6cdcf3: entering the workspace by its full path goes through
    /// the `JanWorkspace:` drive, and other paths and parameters are unchanged.
    #[cfg(windows)]
    #[test]
    fn entering_the_workspace_by_its_full_path_uses_the_drive() {
        let (code, out, err) = run_wrapped(
            "Set-Location -Path $env:JAN_WORKSPACE; $ExecutionContext.SessionState.Path.CurrentLocation.Drive.Name; \
             Push-Location ($env:JAN_WORKSPACE.Replace('\\', '/')); Pop-Location; \
             cd C:\\; (Get-Location).Path",
        );
        assert_eq!(code, 0, "{out} / {err}");
        assert!(out.contains("JanWorkspace"), "{out}");
        assert!(out.trim_end().ends_with("C:\\"), "{out}");
    }

    /// RQA-008: in the container an attached folder outside the workspace is
    /// entered through a drive too, and a native program started there runs in
    /// that folder. Outside the container nothing changes.
    #[cfg(windows)]
    #[test]
    fn entering_an_outside_folder_in_the_container_uses_a_drive() {
        let other = crate::test_temp_root().join(format!("jan-outside-{}", std::process::id()));
        std::fs::create_dir_all(&other).unwrap();
        let ws = crate::test_temp_root().join(format!("jan-ws-outside-{}", std::process::id()));
        std::fs::create_dir_all(&ws).unwrap();
        let shown = other.display().to_string();
        let command = format!("Set-Location '{shown}'; $ExecutionContext.SessionState.Path.CurrentLocation.Drive.Name; \"<$PWD>\"; cmd /c cd");
        let run = |marker: bool| {
            let mut cmd = std::process::Command::new("powershell");
            cmd.args(["-NoProfile", "-NonInteractive", "-Command"])
                .arg(located(ShellFlavor::PowerShell, &command, &ws))
                .current_dir(&ws);
            if marker {
                cmd.env("FLINT_SANDBOX", "appcontainer");
            } else {
                cmd.env_remove("FLINT_SANDBOX");
            }
            let out = cmd.output().expect("powershell runs");
            (out.status.code(), String::from_utf8_lossy(&out.stdout).to_string())
        };
        let (code, inside) = run(true);
        let (_, outside) = run(false);
        let _ = std::fs::remove_dir_all(&other);
        let _ = std::fs::remove_dir_all(&ws);
        assert_eq!(code, Some(0), "{inside}");
        assert!(inside.contains("JanDir"), "{inside}");
        assert!(inside.to_lowercase().contains(&format!("<{}>", shown.to_lowercase())), "{inside}");
        assert!(inside.to_lowercase().contains(&shown.to_lowercase()), "native cwd: {inside}");
        assert!(!outside.contains("JanDir"), "{outside}");
    }

    /// A relative path given to Rename-Item, Remove-Item and Move-Item reaches
    /// the cmdlet as a full one (the sandboxed provider refused the relative
    /// form); switches, other parameters and rooted paths are untouched.
    #[cfg(windows)]
    #[test]
    fn relative_rename_remove_and_move_work_through_the_wrapper() {
        let (code, out, err) = run_wrapped(
            "New-Item a.txt -ItemType File -Value x | Out-Null; \
             Rename-Item a.txt b.txt; \
             Rename-Item -Path b.txt -NewName c.txt -Force; \
             Move-Item c.txt d.txt; \
             New-Item -ItemType Directory sub | Out-Null; \
             Move-Item d.txt sub/e.txt; \
             Remove-Item -LiteralPath sub/e.txt -Force; \
             Remove-Item sub -Recurse; \
             (Get-ChildItem -Force | Measure-Object).Count; \
             Remove-Item nothere.txt -ErrorAction SilentlyContinue; 'done'",
        );
        assert_eq!(code, 0, "{out} / {err}");
        assert!(out.contains("0") && out.trim_end().ends_with("done"), "{out} / {err}");
    }


    /// A program that prints ordinary text on stderr (`git`, `cargo`,
    /// `python -m unittest`) becomes an error record under `2>&1`. Its exit
    /// code decides, so a passing test run is not reported as a failed one.
    #[cfg(windows)]
    #[test]
    fn text_on_stderr_is_a_failure_only_when_the_program_failed() {
        let program = |code: i32| format!("cmd /c \"echo Ran 1 test 1>&2& exit {code}\" 2>&1; \"exit=$LASTEXITCODE\"");
        let (code, out, err) = run_wrapped(&program(0));
        let shown = format!("{out}{err}\n[exit 0]");
        assert!(shown.contains("NativeCommandError") && out.contains("exit=0"), "{shown}");
        assert_eq!(code, 0, "{shown}");
        assert!(crate::tools::host_tools::masked_failure(&shown).is_none(), "{shown}");

        let (code, out, err) = run_wrapped(&program(3));
        assert!(out.contains("exit=3"), "{out} / {err}");
        assert_eq!(code, 3, "{out} / {err}");

        // As the last statement too, where `$?` is false for the text alone.
        for tail in ["2>&1", "2>&1 | Out-String", "2>$null"] {
            let last = |code: i32| format!("cmd /c \"echo Ran 1 test 1>&2& exit {code}\" {tail}");
            let (code, out, err) = run_wrapped(&last(0));
            assert_eq!(code, 0, "{tail}: {out} / {err}");
            let (code, out, err) = run_wrapped(&last(3));
            assert_eq!(code, 3, "{tail}: {out} / {err}");
        }
        // A cmdlet that failed after the program is still a failure.
        let (code, out, err) = run_wrapped(
            "cmd /c \"echo note 1>&2& exit 0\" 2>&1; Get-Item Z:\\nope\\x -ErrorAction SilentlyContinue",
        );
        assert_eq!(code, 1, "{out} / {err}");

        // Without any text on stderr an exit code can be an answer (`findstr`
        // found nothing), and the last statement still decides.
        let (code, out, err) = run_wrapped("cmd /c \"exit 1\"; 'none'");
        assert_eq!(code, 0, "{out} / {err}");
    }

    #[cfg(windows)]
    #[test]
    fn a_statement_that_threw_fails_the_command_even_if_later_ones_succeed() {
        let (code, out, err) = run_wrapped("[IO.File]::ReadAllText('Z:\\nope\\x'); Write-Output after");
        assert_ne!(code, 0, "{out} / {err}");
        // Statement-terminating: the rest still ran, as it would natively.
        assert!(out.contains("after"), "{out}");
        // The position refers to the command, not to the prologue.
        assert!(err.contains("At line:1 char:1"), "{err}");
        assert!(!err.contains("JanWorkspace"), "{err}");
    }

    #[cfg(windows)]
    #[test]
    fn exit_status_follows_the_last_statement_and_native_codes() {
        assert_eq!(run_wrapped("Write-Output fine").0, 0);
        assert_eq!(run_wrapped("cmd /c exit 3").0, 3);
        assert_eq!(run_wrapped("exit 7").0, 7);
        assert_ne!(run_wrapped("Write-Output a; throw 'boom'; Write-Output b").0, 0);
        // A silenced lookup followed by more work is an answer, not a failure.
        assert_eq!(
            run_wrapped("Get-Command no-such-thing-jan -ErrorAction SilentlyContinue; Write-Output ok").0,
            0
        );
        // Quotes in the command survive the literal it is compiled from.
        let (code, out, _) = run_wrapped("Write-Output \"it's\"; Write-Output 'a''b'");
        assert_eq!(code, 0);
        assert!(out.contains("it's") && out.contains("a'b"), "{out}");
    }

    /// "Is it still running?", "is the port taken?", "is the file there yet?": what is
    /// not there is the answer to a script that asks quietly or catches the error. Such
    /// answers came back as `[exit 1]`, mostly without a word, and three of them ended a
    /// run as a loop.
    #[cfg(windows)]
    #[test]
    fn an_error_that_the_script_dealt_with_is_an_answer() {
        for (command, answer) in [
            ("Get-Process -Name no-such-one-jan -ErrorAction SilentlyContinue | Select-Object Id,CPU", ""),
            ("Get-Process -Name no-such-one-jan -EA 0", ""),
            ("Get-Process no-such-one-jan `\n  -ErrorAction SilentlyContinue |\n  Select-Object Id", ""),
            ("foreach ($name in 'no-a-jan','no-b-jan') { Get-Process $name -ea silentlycontinue }", ""),
            ("Get-Command no-such-jan -ErrorAction SilentlyContinue | Select-Object -ExpandProperty Source", ""),
            ("Get-Item nothere.txt -ErrorAction Ignore", ""),
            ("Get-Item nothere.txt -ErrorAction:SilentlyContinue", ""),
            ("Get-Item nothere.txt 2>$null", ""),
            ("& { Get-Item nothere.txt } 2>$null", ""),
            ("$ErrorActionPreference = 'SilentlyContinue'; Get-Item nothere.txt", ""),
            ("Get-Service no-such-service-jan -ErrorAction 'SilentlyContinue'", ""),
            ("try { Get-Item nothere.txt -ErrorAction Stop } catch { }", ""),
            // Many commands of Windows are functions.
            ("Get-NetTCPConnection -LocalPort 59999 -ErrorAction SilentlyContinue", ""),
            ("if (Get-NetTCPConnection -LocalPort 59999 -EA 0) { 'taken' } else { 'free' }", "free"),
            // Caught, in the script or through a function of it.
            ("try { [IO.File]::ReadAllText('nothere') } catch { 'caught' }", "caught"),
            ("try { throw 'on purpose' } catch { 'caught' }", "caught"),
            ("try { nosuch-jan } catch { 'caught' }", "caught"),
            ("try { Write-Error 'bad' -ErrorAction Stop } catch { 'caught' }", "caught"),
            ("function read { [IO.File]::ReadAllText('nothere') }\ntry { read } catch { 'caught' }", "caught"),
            ("1..300 | ForEach-Object { try { [int]::Parse('x') } catch { } }; 'done'", "done"),
            ("Set-Content s.ps1 \"try { [IO.File]::ReadAllText('nothere') } catch { 'caught' }\"; .\\s.ps1", "caught"),
        ] {
            let (code, out, err) = run_wrapped(command);
            assert_eq!((code, out.trim(), err.as_str()), (0, answer, ""), "{command}");
        }
        // It is a failure, and says why, when nobody dealt with it, when nothing could
        // be looked up, and where the sandbox may only hide what is there.
        for (command, why) in [
            ("Get-Item nothere.txt", "nothere.txt"),
            ("Get-Process -Name no-such-one-jan", "no-such-one-jan"),
            ("Remove-Item old.txt -ErrorAction SilentlyContinue; Get-Content nothere.txt", "nothere.txt"),
            ("Get-ChildItem 'C:\\System Volume Information' -ErrorAction SilentlyContinue", "denied"),
            ("Get-Item 'C:\\no-such-folder-jan\\a.txt' -ErrorAction SilentlyContinue", "no-such-folder-jan"),
            ("Get-Item 'Q:\\a.txt' -ErrorAction SilentlyContinue", "Q"),
            ("try { throw 'on purpose' } catch { }", "on purpose"),
            ("try { 1 } catch { }; [IO.File]::ReadAllText('nothere'); 'after'", "nothere"),
            ("try { throw 'a' } catch { [IO.File]::ReadAllText('nothere') }; 'after'", "nothere"),
            ("try { [IO.File]::ReadAllText('nothere') } finally { 'after' }", "nothere"),
            ("function check { Write-Error 'bad input' }; check; 'after'", "bad input"),
            ("nosuch-jan 2>$null", "nosuch-jan"),
            ("function ask { [CmdletBinding()]param() [IO.File]::ReadAllText('nothere') }\nif (ask -ErrorAction SilentlyContinue) { 'yes' } else { 'no' }", "nothere"),
            ("$ErrorActionPreference = 'SilentlyContinue'; nosuch-jan; 'after'", "nosuch-jan"),
            ("[IO.File]::ReadAllText('nothere'); Get-Item nothere.txt -EA 0", "nothere"),
            (BROKEN_MODULE, "Get-JanBroken"),
        ] {
            let (code, out, err) = run_wrapped(command);
            assert_eq!(code, 1, "{command}: {out} / {err}");
            assert!(err.contains(why), "{command}: {out} / {err}");
        }
        assert_eq!(run_wrapped("cmd /c exit 3; Get-Item nothere.txt -ErrorAction SilentlyContinue").0, 3);
    }

    /// Where npm, yarn and others are missing, looking for them left errors behind that
    /// were taken for the command's own.
    #[cfg(windows)]
    #[test]
    fn a_command_starts_without_the_errors_of_its_wrapper() {
        let system = std::env::var("SystemRoot").unwrap() + r"\System32";
        for (command, answer) in [("$Error.Count", "0"), ("Get-Item nothere.txt -ErrorAction Ignore", "")] {
            let (code, out, err) = run_script_with(
                |ws| located(ShellFlavor::PowerShell, command, ws),
                |shell| {
                    shell.env("PATH", format!(r"{system};{system}\WindowsPowerShell\v1.0"));
                },
            );
            assert_eq!((code, out.trim(), err.as_str()), (0, answer, ""), "{command}");
        }
    }

    /// Started from PowerShell 7, the terminal version hands on that one's modules, and
    /// each command of the older PowerShell began with what is wrong with them for it.
    #[cfg(windows)]
    #[test]
    fn modules_of_powershell_7_are_not_for_the_older_one() {
        let base = crate::test_temp_root().join(format!("jan-modules-{}", std::process::id()));
        let seven = base.join(r"PowerShell\7\Modules");
        let module = seven.join("Microsoft.PowerShell.Security");
        std::fs::create_dir_all(&module).unwrap();
        std::fs::write(module.join("Microsoft.PowerShell.Security.psm1"), "[Console]::Error.WriteLine('wrong module')").unwrap();
        let own = std::env::var("SystemRoot").unwrap() + r"\System32\WindowsPowerShell\v1.0\Modules";
        let (code, out, err) = run_script_with(
            |ws| located(ShellFlavor::PowerShell, "(Get-Module Microsoft.PowerShell.Security).Path -like '*v1.0*'", ws),
            |shell| {
                shell.env("PSModulePath", format!("{};{own}", seven.display()));
            },
        );
        let _ = std::fs::remove_dir_all(&base);
        assert_eq!((code, out.trim(), err.as_str()), (0, "True", ""));
    }

    /// PowerShell reads the type files of a module on several threads, and what makes
    /// files UTF-8 answered on one: `Resolve-DnsName` never came back.
    #[cfg(windows)]
    #[test]
    fn modules_with_several_type_files_load() {
        let (done, result) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            done.send(run_wrapped("Import-Module DnsClient, ScheduledTasks; (Get-Command Resolve-DnsName).Name"))
        });
        let (code, out, err) = result.recv_timeout(std::time::Duration::from_secs(60)).expect("PowerShell hangs");
        assert_eq!((code, out.trim(), err.as_str()), (0, "Resolve-DnsName", ""));
    }

    /// The commands that Flint stands in for take what is piped to them:
    /// `Get-ChildItem *.log | Remove-Item` deleted nothing.
    #[cfg(windows)]
    #[test]
    fn files_can_be_piped_to_the_commands_that_change_them() {
        for (command, answer) in PIPED_FILE_COMMANDS {
            let (code, out, err) = run_wrapped(command);
            assert_eq!((code, out.trim().replace("\r\n", " "), err.as_str()), (0, answer.to_string(), ""), "{command}");
        }
    }

    /// PowerShell holds a table back for a moment to see how wide its columns
    /// get, and `exit` threw away what it held: a command that ended in
    /// `| Select-Object Name` came back empty, with exit code 0.
    #[cfg(windows)]
    #[test]
    fn a_table_a_command_ends_in_reaches_the_model() {
        for command in [
            "Set-Content one.txt two; Get-Item one.txt | Select-Object Name,Length",
            "[pscustomobject]@{name='one.txt'}",
            "'{\"name\":\"one.txt\"}' | ConvertFrom-Json",
        ] {
            let (code, out, err) = run_wrapped(command);
            assert!(out.contains("one.txt"), "{command}: {out:?} / {err}");
            assert_eq!(code, 0, "{command}: {out} / {err}");
        }
        // So did the text behind it, and the error that says what went wrong.
        let (code, out, err) = run_wrapped("[pscustomobject]@{a='one'}; 'after'; Get-Item nothere.txt");
        assert!(out.contains("one") && out.contains("after"), "{out:?} / {err}");
        assert!(err.contains("nothere.txt"), "{err:?}");
        assert_eq!(code, 1, "{out} / {err}");
        let (code, out, _) = run_wrapped("[pscustomobject]@{a='one'}; cmd /c exit 3");
        assert!(out.contains("one"), "{out:?}");
        assert_eq!(code, 3, "{out}");
    }

    /// PowerShell gives up on a command that cuts a table off and goes on to
    /// another one. What came after was not run, so it did not succeed.
    #[cfg(windows)]
    #[test]
    fn a_command_that_its_output_ended_has_failed() {
        for cut in ["-First 3", "-Last 3", "-Skip 3"] {
            let table = "1..9 | ForEach-Object { [pscustomobject]@{n=$_} } | Format-Table n";
            let (code, out, err) = run_wrapped(&format!("{table} | Select-Object {cut}; {table}; Set-Content after.txt x; 'after'"));
            assert!(!out.contains("after"), "{cut}: {out} / {err}");
            assert!(err.contains("not in the correct sequence"), "{cut}: {err}");
            assert_eq!(code, 1, "{cut}: {out} / {err}");
        }
        // One that went on after an error is judged by its last statement.
        for fine in [
            "Get-Item nothere.txt; 'ok'",
            "Get-Item nothere.txt 2>&1 | Out-Null; 'ok'",
            "cmd /c exit 1; 'ok'",
            "cmd /c \"echo note 1>&2\"; 'ok'",
            "1..3 | ForEach-Object { if ($_ -eq 2) { Get-Item nothere.txt }; $_ }; 'ok'",
            "1..9 | Select-Object -First 2; 'ok'; return",
            "Get-ChildItem | Sort-Object Name | Select-Object -First 1 | Format-Table Name; 'ok'",
        ] {
            let (code, out, err) = run_wrapped(fine);
            assert_eq!(code, 0, "{fine}: {out} / {err}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn nested_processes_see_the_workspace_as_current_directory() {
        let (code, out, err) = run_wrapped(
            "[Environment]::CurrentDirectory; $env:JAN_WORKSPACE",
        );
        assert_eq!(code, 0, "{err}");
        let lines: Vec<&str> = out.lines().map(str::trim).filter(|l| !l.is_empty()).collect();
        assert_eq!(lines.len(), 2, "{out}");
        assert!(lines[0].contains("jan-wrapped-"), "{out}");
        assert_eq!(lines[0], lines[1], "{out}");
    }

    #[test]
    fn every_quote_powershell_honours_is_doubled() {
        assert_eq!(ps_literal("a'b"), "a''b");
        for q in ['\u{2018}', '\u{2019}', '\u{201A}', '\u{201B}'] {
            assert_eq!(ps_literal(&format!("x{q}y")), format!("x{q}{q}y"));
        }
        assert_eq!(ps_literal("plain \"text\""), "plain \"text\"");
    }

    /// A workspace whose name closes a PowerShell literal runs nothing, and
    /// the command still starts inside it. Unsandboxed PowerShell parses the
    /// prefix exactly as the sandboxed one does.
    #[cfg(windows)]
    #[test]
    fn a_folder_named_to_close_the_literal_runs_nothing() {
        let root = std::env::temp_dir().join(format!(
            "jan-located-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&root);
        let ws = root.join("Bob\u{2019}; Write-Output INJECTED; \u{2019}x");
        std::fs::create_dir_all(&ws).unwrap();
        let out = std::process::Command::new("powershell")
            .args(["-NoProfile", "-NonInteractive", "-Command"])
            .arg(located(
                ShellFlavor::PowerShell,
                "Write-Output ('at:' + (Get-Item .).FullName)",
                &ws,
            ))
            .current_dir(&ws)
            .output()
            .expect("powershell runs");
        let text = String::from_utf8_lossy(&out.stdout).to_string();
        let _ = std::fs::remove_dir_all(&root);
        assert!(
            !text.lines().any(|l| l.trim() == "INJECTED"),
            "the folder name ran a command: {text}"
        );
        assert!(
            text.contains("at:") && text.contains("Write-Output INJECTED"),
            "the command did not start in the workspace: {text} / {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }
}

/// The shell's arguments for running `command`: shared by the agent's shell and
/// supervised jobs, so both quote the same way (F5x4-010). With `cwd` the
/// command is wrapped to start there; `inline` false leaves the command for
/// stdin.
///
/// `cmd.exe` does not parse its command line with C-runtime quote rules, so
/// std's cooked `.arg` (which escapes inner quotes as `\"`) mangles any
/// command that contains quotes -- a chained `cd "path with spaces" && ...`
/// arrives with broken quoting and the command fails. cmd is handed a raw
/// line instead: `/S /C "<command>"`, where `/S` makes cmd strip exactly the
/// outer quote pair and run the remainder verbatim, so inner quoting, `&&`
/// short-circuiting and exit codes are all preserved. Every other shell uses
/// C-runtime rules, where cooked `.arg` is correct.
pub(crate) fn shell_line(
    cmd: &mut std::process::Command,
    cfg: &ShellConfig,
    command: &str,
    cwd: Option<&Path>,
    inline: bool,
) {
    // `cmd` says itself that a line is too long, and takes none from a variable.
    let parts = match (cfg.flavor, cwd) {
        (ShellFlavor::Cmd, _) | (ShellFlavor::PowerShell, None) => Vec::new(),
        _ if !inline => Vec::new(),
        _ => long_command_parts(command),
    };
    cmd.envs(LONG_COMMAND_ENV.iter().zip(&parts));
    let line = || match cwd {
        Some(cwd) => located_in(cfg.flavor, command, parts.len(), cwd),
        None if cfg.flavor == ShellFlavor::PowerShell => format!("{POWERSHELL_UTF8}\n{command}"),
        None => located_in(cfg.flavor, command, parts.len(), Path::new("")),
    };
    #[cfg(windows)]
    if cfg.flavor == ShellFlavor::Cmd && inline {
        use std::os::windows::process::CommandExt;
        cmd.raw_arg("/S").raw_arg("/C").raw_arg(format!("\"{}\"", line()));
        return;
    }
    cmd.args(&cfg.args);
    if inline {
        cmd.arg(line());
    }
}

pub async fn spawn(
    cfg: &ShellConfig,
    command: &str,
    cwd: &Path,
    scratch: Option<&Path>,
) -> std::io::Result<Child> {
    spawn_as(cfg, command, cwd, scratch, false, false).await
}

/// [`spawn`], optionally leaving the child's stdin open as a pipe the caller
/// writes to (`child.stdin`). Without it stdin is the null device, so a
/// command that reads it sees end-of-file at once. A shell that takes its
/// command on stdin (`via_stdin`) always gets a pipe, but it is closed after
/// the command is written, so `keep_stdin` does not apply to it.
///
/// For output that is read as one text: on Unix stderr goes into the stdout
/// pipe, in the order it was written. Read from two pipes, a program's errors
/// land in the middle of its lines (`wc0 total` and then `: a.txt: No such
/// file`) or after everything that came later.
pub async fn spawn_with_stdin(
    cfg: &ShellConfig,
    command: &str,
    cwd: &Path,
    scratch: Option<&Path>,
    keep_stdin: bool,
) -> std::io::Result<Child> {
    spawn_as(cfg, command, cwd, scratch, keep_stdin, true).await
}

async fn spawn_as(
    cfg: &ShellConfig,
    command: &str,
    cwd: &Path,
    scratch: Option<&Path>,
    keep_stdin: bool,
    #[cfg_attr(not(unix), allow(unused_variables))] one_stream: bool,
) -> std::io::Result<Child> {
    let mut cmd = Command::new(&cfg.program);
    // Strip every inherited variable, then re-add only the allowlist so the
    // sandboxed process holds no host secrets regardless of which backend wraps
    // it. `current_dir` on the workspace keeps relative work correct.
    cmd.env_clear();
    for key in SANDBOX_ENV_ALLOW {
        // `host_env_var` drops AppImage mount entries from `PATH`, so the
        // shell does not resolve the bundle's tools ahead of the host's.
        if let Some(val) = jan_process::host_env_var(key) {
            cmd.env(key, val);
        }
    }
    // Nothing may stop to ask a question: there is no one to answer it.
    for (key, val) in super::win_env::NON_INTERACTIVE_ENV {
        cmd.env(key, val);
    }
    // Point the shell's temp env at the session scratch, overriding the host
    // values the allowlist just copied in. Without this a command that writes
    // through `mktemp`/`$TMPDIR` lands in the host temp dir -- unreachable to
    // the filesystem tools, and on the backends that confine by path, not
    // writable at all. `scratch` is the path the sandbox exposes, the host
    // path under every backend (see `jail::scratch_env_path`).
    if let Some(scratch) = scratch {
        for key in TEMP_ENV_KEYS {
            cmd.env(key, scratch);
        }
    }
    shell_line(cmd.as_std_mut(), cfg, command, Some(cwd), !cfg.via_stdin);
    cmd.current_dir(cwd)
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .stdin(if cfg.via_stdin || keep_stdin {
            Stdio::piped()
        } else {
            Stdio::null()
        })
        .kill_on_drop(true);
    set_process_group(&mut cmd);
    #[cfg(unix)]
    confine_limits(&mut cmd);
    #[cfg(unix)]
    if one_stream {
        stderr_into_stdout(&mut cmd);
    }

    let mut child = cmd.spawn()?;

    if cfg.via_stdin {
        if let Some(mut stdin) = child.stdin.take() {
            use tokio::io::AsyncWriteExt;
            let _ = stdin.write_all(command.as_bytes()).await;
            let _ = stdin.write_all(b"\n").await;
            let _ = stdin.shutdown().await;
        }
    }

    if let Some(pid) = child.id() {
        register(pid);
    }
    Ok(child)
}

#[cfg(unix)]
fn set_process_group(cmd: &mut Command) {
    detach_from_terminal(cmd);
}

/// Start the child in a new session (`setsid`), so it leads a new process group
/// (pgid == pid, which [`kill_tree`] relies on) **and** has no controlling
/// terminal (janhq/jan#9517).
///
/// A new process group alone (`process_group(0)`) is not enough when Flint
/// runs in a terminal: the child stays in Flint's session, so anything it
/// starts can open `/dev/tty` and make itself the terminal's foreground group
/// with `tcsetpgrp`. Once it exits, the foreground points at a dead group and
/// the TUI's next read stops Flint with SIGTTIN (`suspended (tty input)`).
/// Without a controlling terminal, opening `/dev/tty` fails, so a tool that
/// prompts there fails fast instead of stopping or hanging.
///
/// This replaces `process_group(0)` rather than adding to it: std applies the
/// process group before the `pre_exec` hooks, and `setsid` refuses (EPERM) in
/// a process that already leads a group.
#[cfg(unix)]
pub fn detach_from_terminal(cmd: &mut Command) {
    // SAFETY: runs in the forked child before exec; `setsid` is
    // async-signal-safe. It only fails in a process that already leads a
    // group, which a freshly forked child never does; failing the spawn then
    // is better than silently sharing Flint's terminal.
    unsafe {
        cmd.pre_exec(|| {
            if nix::libc::setsid() == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

/// Point the child's stderr at its stdout. Its own stderr pipe then has no
/// writer, so whoever reads it sees the end at once.
#[cfg(unix)]
fn stderr_into_stdout(cmd: &mut Command) {
    // SAFETY: runs in the forked child before exec, after its stdio is in
    // place; `dup2` is async-signal-safe.
    unsafe {
        cmd.pre_exec(|| {
            if nix::libc::dup2(nix::libc::STDOUT_FILENO, nix::libc::STDERR_FILENO) == -1 {
                return Err(std::io::Error::last_os_error());
            }
            Ok(())
        });
    }
}

#[cfg(windows)]
fn set_process_group(cmd: &mut Command) {
    // Own process group, and a console with no window: the shell's stdio is
    // piped, and without the flag every spawn (bash/cmd/powershell, including
    // the AppContainer helper re-exec) flashes a visible console window.
    use jan_process::CommandConsole;
    cmd.background_in_new_group();
}

/// What happened when a process tree was signalled.
///
/// Reported rather than swallowed: a caller that tells the user "stopped"
/// because it *asked* the OS to stop something has told the user nothing. The
/// distinction that matters most is [`Gone`](KillOutcome::Gone) — the process
/// had already exited, so there was nothing to kill and nothing went wrong.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum KillOutcome {
    /// The signal reached the process tree.
    Signalled,
    /// No such process: it had already exited. Not a failure.
    Gone,
    /// The OS refused. The string is safe to show: it names the failure, never
    /// a path or an environment value.
    Failed(String),
}

impl KillOutcome {
    /// Did this leave the process stopped, one way or another?
    pub fn stopped(&self) -> bool {
        matches!(self, KillOutcome::Signalled | KillOutcome::Gone)
    }
}

/// Kill the tree of a child this process still holds.
///
/// A pid alone can be recycled once its process is reaped, and `killpg` on a
/// recycled pid would signal an unrelated group. A held, unreaped `Child`
/// pins its pid (a zombie keeps it reserved), so this checks `try_wait` first:
/// a child that already exited is `Gone` and nothing is signalled. Prefer this
/// to [`kill_tree`] wherever the `Child` is at hand.
pub fn kill_tree_child(child: &mut std::process::Child) -> KillOutcome {
    match child.try_wait() {
        Ok(Some(_)) => KillOutcome::Gone,
        Ok(None) => kill_tree(child.id()),
        Err(e) => KillOutcome::Failed(e.to_string()),
    }
}

/// Kill the process `pid` and every descendant it spawned.
///
/// Unix: the pid is also its process-group id (see [`spawn`]), so the group is
/// signalled first and the lone process only as a fallback — a group that has
/// already gone reports `Gone` rather than being retried pointlessly.
#[cfg(unix)]
pub fn kill_tree(pid: u32) -> KillOutcome {
    use nix::errno::Errno;
    use nix::sys::signal::{kill, killpg, Signal};
    use nix::unistd::Pid;

    // `killpg(1)` is `kill(-1)`: SIGKILL to every process this user may signal,
    // including the app, its terminal and a CI runner. No job is ever pid 0 or 1.
    if pid <= 1 {
        return KillOutcome::Failed("refusing to signal pid 0 or 1".into());
    }
    // Above i32::MAX is no process id at all: nothing to signal.
    if pid > i32::MAX as u32 {
        return KillOutcome::Gone;
    }
    let target = Pid::from_raw(pid as i32);
    match killpg(target, Signal::SIGKILL) {
        Ok(()) => KillOutcome::Signalled,
        // No such process group. The leader may still exist without one (it
        // was never made a group leader, or the group has already gone while
        // the leader lingers as a zombie), so try the process itself.
        Err(Errno::ESRCH) => match kill(target, Signal::SIGKILL) {
            Ok(()) => KillOutcome::Signalled,
            Err(Errno::ESRCH) => KillOutcome::Gone,
            Err(Errno::EPERM) => KillOutcome::Failed("not permitted to signal this process".into()),
            Err(e) => KillOutcome::Failed(e.desc().to_string()),
        },
        Err(Errno::EPERM) => {
            KillOutcome::Failed("not permitted to signal this process group".into())
        }
        Err(e) => KillOutcome::Failed(e.desc().to_string()),
    }
}

/// Kill the process `pid` and every descendant it spawned.
///
/// Windows has no process groups a signal can reach across, so the tree is
/// walked here, from a kernel process snapshot, and each member terminated by
/// handle. This used to shell out to `taskkill /T`, which asks WMI for the
/// tree: on a machine where the WMI service had stopped answering, every kill
/// -- including of a pid that did not exist -- came back "the timeout period
/// expired", so the Stop button could not stop anything. The snapshot needs no
/// service at all.
///
/// The outcome is the root's: [`Gone`](KillOutcome::Gone) when it had already
/// exited, a failure when the OS refused it. Descendants are best effort --
/// one that exits or refuses on its own does not undo the kill that mattered.
#[cfg(windows)]
pub fn kill_tree(pid: u32) -> KillOutcome {
    use windows_sys::Win32::Foundation::{GetLastError, WAIT_OBJECT_0};
    use windows_sys::Win32::System::Threading::{TerminateProcess, WaitForSingleObject};

    let root = match win_tree::Owned::open(pid) {
        Ok(root) => root,
        Err(error) => return classify_open_error(error),
    };
    // Every descendant is opened before anything is terminated: a handle pins
    // the process it names, so a pid recycled mid-kill can never be hit.
    let tree = win_tree::descendants(&root);

    // SAFETY: `root.handle` is a live handle held by `root` (opened with PROCESS_TERMINATE) until it drops.
    let outcome = if unsafe { TerminateProcess(root.handle, 1) } != 0 {
        KillOutcome::Signalled
    } else {
        // SAFETY: GetLastError only reads the calling thread's last-error value.
        let error = unsafe { GetLastError() };
        // Terminating a process that has already exited fails too, with
        // "access denied"; tell that apart from a real refusal.
        // SAFETY: `root.handle` is live (held by `root`) and was opened with PROCESS_SYNCHRONIZE.
        if unsafe { WaitForSingleObject(root.handle, 0) } == WAIT_OBJECT_0 {
            KillOutcome::Gone
        } else {
            classify_open_error(error)
        }
    };
    let mut tree = tree;
    for member in &tree {
        // SAFETY: `member.handle` is live for as long as `tree` holds the member.
        unsafe { TerminateProcess(member.handle, 1) };
    }
    // Anything a member started while a pass ran, as `kill_descendants` does:
    // a few sweeps, each also from the members already ended (their children
    // no longer chain back to the root).
    for _ in 0..3 {
        let mut late: Vec<win_tree::Owned> = Vec::new();
        for parent in std::iter::once(&root).chain(tree.iter()) {
            for found in win_tree::descendants(parent) {
                if !tree.iter().chain(late.iter()).any(|m| m.pid == found.pid && m.created == found.created) {
                    late.push(found);
                }
            }
        }
        if late.is_empty() {
            break;
        }
        for member in &late {
            // SAFETY: `member.handle` is live for as long as `late` holds the member.
            unsafe { TerminateProcess(member.handle, 1) };
        }
        tree.extend(late);
    }
    outcome
}

/// Kill every descendant of `root`, leaving `root` itself running, and report
/// how many were signalled.
///
/// For a process that is stopping a run of its own: the future that spawned a
/// shell is dropped, but a shell's own children (a `sleep`, a build) belong to
/// no group the dropped future still holds. Best effort, like the descendants
/// half of [`kill_tree`].
#[cfg(windows)]
pub fn kill_descendants(root: u32) -> usize {
    use windows_sys::Win32::System::Threading::TerminateProcess;
    let Ok(root) = win_tree::Owned::open(root) else { return 0 };
    let mut killed = 0;
    // A second pass takes what the first pass's victims started meanwhile.
    for _ in 0..3 {
        let tree = win_tree::descendants(&root);
        if tree.is_empty() {
            break;
        }
        for member in &tree {
            // SAFETY: `member.handle` is live for as long as `tree` holds the member.
            if unsafe { TerminateProcess(member.handle, 1) } != 0 {
                killed += 1;
            }
        }
    }
    killed
}

/// See the Windows version. Found with `pgrep -P`, present on Linux and macOS.
#[cfg(unix)]
pub fn kill_descendants(root: u32) -> usize {
    use nix::sys::signal::{kill, Signal};
    use nix::unistd::Pid;

    fn children(pid: u32) -> Vec<u32> {
        std::process::Command::new("pgrep")
            .args(["-P", &pid.to_string()])
            .output()
            .map(|o| {
                String::from_utf8_lossy(&o.stdout)
                    .lines()
                    .filter_map(|l| l.trim().parse().ok())
                    .collect()
            })
            .unwrap_or_default()
    }
    let mut all: Vec<u32> = Vec::new();
    let mut frontier = vec![root];
    while let Some(p) = frontier.pop() {
        for c in children(p) {
            if !all.contains(&c) {
                all.push(c);
                frontier.push(c);
            }
        }
    }
    // Leaves first would be gentler, but SIGKILL has no cleanup to order.
    all.iter().filter(|p| kill(Pid::from_raw(**p as i32), Signal::SIGKILL).is_ok()).count()
}

/// When the process holding `pid` was created, or `None` if nothing does.
///
/// Opened for query only: asking which process something *is* must not require
/// the right to end it, and a durable job record checks pids that may by then
/// belong to strangers -- that check is exactly what stops one of them being
/// mistaken for ours (AH-101).
#[cfg(windows)]
pub(crate) fn creation_time_of_pid(pid: u32) -> Option<u64> {
    use windows_sys::Win32::Foundation::{CloseHandle, FILETIME};
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };
    // SAFETY: OpenProcess takes plain values; the handle is checked for null below.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
    if handle.is_null() {
        return None;
    }
    let zero = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
    // SAFETY: `handle` is non-null (checked above); the four out-pointers are locals.
    let ok = unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) };
    // SAFETY: `handle` was opened above and is not used after this close.
    unsafe { CloseHandle(handle) };
    if ok == 0 {
        return None;
    }
    let ticks = (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime);
    (ticks != 0).then_some(ticks)
}

/// Whether the process holding `pid` has already ended, or `None` if nothing
/// can be asked about that pid.
///
/// Needed beside the creation time: Windows keeps an ended process's record
/// -- creation time included -- for as long as anything holds a handle to it,
/// so a matching creation time alone reads a process that is gone as alive.
#[cfg(windows)]
pub(crate) fn has_exited_pid(pid: u32) -> Option<bool> {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_OBJECT_0, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, WaitForSingleObject, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
    };
    // SAFETY: OpenProcess takes plain values; the handle is checked for null below.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE, 0, pid) };
    if handle.is_null() {
        return None;
    }
    // SAFETY: `handle` is non-null and opened with PROCESS_SYNCHRONIZE; a zero timeout never blocks.
    let waited = unsafe { WaitForSingleObject(handle, 0) };
    // SAFETY: `handle` was opened above and is not used after this close.
    unsafe { CloseHandle(handle) };
    match waited {
        WAIT_OBJECT_0 => Some(true),
        WAIT_TIMEOUT => Some(false),
        _ => None,
    }
}

/// Whether the process holding `pid` has already ended, or `None` if unknown.
/// A zombie -- ended, not yet reaped -- has ended.
#[cfg(not(windows))]
pub(crate) fn has_exited_pid(pid: u32) -> Option<bool> {
    let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).ok()?;
    let state = stat.rsplit_once(')')?.1.split_whitespace().next()?;
    Some(matches!(state, "Z" | "X" | "x"))
}

/// When `handle`'s process was created, as a FILETIME count. `None` if unknown.
#[cfg(all(windows, test))]
pub(crate) fn creation_time(handle: windows_sys::Win32::Foundation::HANDLE) -> Option<u64> {
    use windows_sys::Win32::Foundation::FILETIME;
    use windows_sys::Win32::System::Threading::GetProcessTimes;
    let zero = FILETIME {
        dwLowDateTime: 0,
        dwHighDateTime: 0,
    };
    let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
    // SAFETY: the four out-pointers are locals; an invalid `handle` only makes the call fail.
    let ok = unsafe { GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user) };
    (ok != 0).then_some(((created.dwHighDateTime as u64) << 32) | created.dwLowDateTime as u64)
}

/// Every live descendant of `root`, found from one process snapshot.
///
/// A process is a child of an ancestor only if its recorded parent id is the
/// ancestor's *and* it was created no earlier than the ancestor was -- the
/// check that keeps a recycled parent id from adopting a stranger. With no
/// creation time for the root, nothing is claimed as a descendant.
#[cfg(all(windows, test))]
pub(crate) fn descendants_of(root: u32, root_created: Option<u64>) -> Vec<u32> {
    use windows_sys::Win32::Foundation::{CloseHandle, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION};

    let Some(root_created) = root_created else {
        return Vec::new();
    };
    // SAFETY: takes plain values; the result is checked against INVALID_HANDLE_VALUE below.
    let snapshot = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
    if snapshot == INVALID_HANDLE_VALUE {
        return Vec::new();
    }
    let mut pairs: Vec<(u32, u32)> = Vec::new();
    // SAFETY: PROCESSENTRY32W is a plain C struct; all-zero is valid and dwSize is set next.
    let mut entry: PROCESSENTRY32W = unsafe { std::mem::zeroed() };
    entry.dwSize = std::mem::size_of::<PROCESSENTRY32W>() as u32;
    // SAFETY: `snapshot` is valid (checked above) and `entry` has dwSize set.
    let mut more = unsafe { Process32FirstW(snapshot, &mut entry) } != 0;
    while more {
        pairs.push((entry.th32ProcessID, entry.th32ParentProcessID));
        // SAFETY: `snapshot` is valid (checked above) and `entry` has dwSize set.
        more = unsafe { Process32NextW(snapshot, &mut entry) } != 0;
    }
    // SAFETY: `snapshot` was created above and is not used after this close.
    unsafe { CloseHandle(snapshot) };

    let created_at = |pid: u32| -> Option<u64> {
        // SAFETY: OpenProcess takes plain values; the handle is checked for null below.
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return None;
        }
        let at = creation_time(handle);
        // SAFETY: `handle` was opened above and is not used after this close.
        unsafe { CloseHandle(handle) };
        at
    };

    let mut found = Vec::new();
    let mut frontier = vec![(root, root_created)];
    while let Some((parent, parent_created)) = frontier.pop() {
        for &(pid, ppid) in &pairs {
            if ppid != parent || pid == parent || pid == root || found.contains(&pid) {
                continue;
            }
            match created_at(pid) {
                Some(at) if at >= parent_created => {
                    found.push(pid);
                    frontier.push((pid, at));
                }
                _ => {}
            }
        }
    }
    found
}

/// What a Win32 error from opening or terminating the root means.
///
/// Split out from [`kill_tree`] so every outcome can be tested without aiming
/// a kill at a process that refuses one: the only such processes are System
/// and Idle, which no test should be targeting on a developer's machine.
#[cfg(windows)]
fn classify_open_error(error: u32) -> KillOutcome {
    use windows_sys::Win32::Foundation::{ERROR_ACCESS_DENIED, ERROR_INVALID_PARAMETER};

    match error {
        // No process has that id: the command had already finished, which is
        // the outcome the caller wanted.
        ERROR_INVALID_PARAMETER => KillOutcome::Gone,
        ERROR_ACCESS_DENIED => KillOutcome::Failed("access is denied".to_string()),
        other => KillOutcome::Failed(format!("the process could not be stopped (error {other})")),
    }
}

/// The process tree under a root, read from a Toolhelp snapshot.
#[cfg(windows)]
mod win_tree {
    use windows_sys::Win32::Foundation::{
        CloseHandle, GetLastError, FILETIME, HANDLE, INVALID_HANDLE_VALUE,
    };
    use windows_sys::Win32::System::Diagnostics::ToolHelp::{
        CreateToolhelp32Snapshot, Process32FirstW, Process32NextW, PROCESSENTRY32W,
        TH32CS_SNAPPROCESS,
    };
    use windows_sys::Win32::System::Threading::{
        GetProcessTimes, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION, PROCESS_SYNCHRONIZE,
        PROCESS_TERMINATE,
    };

    /// An open process handle, closed on drop.
    pub struct Owned {
        pub pid: u32,
        pub handle: HANDLE,
        /// Creation time, as 100ns ticks.
        pub created: u64,
    }

    impl Owned {
        /// Open `pid` for termination, or return the Win32 error.
        pub fn open(pid: u32) -> Result<Owned, u32> {
            // SAFETY: OpenProcess takes plain values; the handle is checked for null below.
            let handle = unsafe {
                OpenProcess(
                    PROCESS_TERMINATE | PROCESS_QUERY_LIMITED_INFORMATION | PROCESS_SYNCHRONIZE,
                    0,
                    pid,
                )
            };
            if handle.is_null() {
                // SAFETY: GetLastError only reads the calling thread's last-error value.
                return Err(unsafe { GetLastError() });
            }
            let zero = FILETIME {
                dwLowDateTime: 0,
                dwHighDateTime: 0,
            };
            let (mut created, mut exited, mut kernel, mut user) = (zero, zero, zero, zero);
            // SAFETY: `handle` is non-null (checked above); the four out-pointers are locals.
            let created = if unsafe {
                GetProcessTimes(handle, &mut created, &mut exited, &mut kernel, &mut user)
            } != 0
            {
                (u64::from(created.dwHighDateTime) << 32) | u64::from(created.dwLowDateTime)
            } else {
                0
            };
            Ok(Owned {
                pid,
                handle,
                created,
            })
        }
    }

    impl Drop for Owned {
        fn drop(&mut self) {
            // SAFETY: `self.handle` was opened in `Owned::open`, is owned by this value and closed only here.
            unsafe { CloseHandle(self.handle) };
        }
    }

    /// Every running `(pid, parent pid)` pair. Empty when no snapshot could be
    /// taken, which leaves the root to be killed on its own.
    fn snapshot() -> Vec<(u32, u32)> {
        // SAFETY: takes plain values; the result is checked against INVALID_HANDLE_VALUE below.
        let snap = unsafe { CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0) };
        if snap == INVALID_HANDLE_VALUE {
            return Vec::new();
        }
        let mut entry = PROCESSENTRY32W {
            dwSize: std::mem::size_of::<PROCESSENTRY32W>() as u32,
            ..Default::default()
        };
        let mut pairs = Vec::new();
        // SAFETY: `snap` is valid (checked above) and `entry` has dwSize set.
        let mut more = unsafe { Process32FirstW(snap, &mut entry) } != 0;
        while more {
            pairs.push((entry.th32ProcessID, entry.th32ParentProcessID));
            // SAFETY: `snap` is valid (checked above) and `entry` has dwSize set.
            more = unsafe { Process32NextW(snap, &mut entry) } != 0;
        }
        // SAFETY: `snap` was created above and is not used after this close.
        unsafe { CloseHandle(snap) };
        pairs
    }

    /// Every descendant of `root`, opened.
    ///
    /// A parent pid is only a number, and Windows recycles them: a process
    /// whose parent died long ago can name a pid that now belongs to `root`.
    /// A real child is created after its parent, so one created earlier is
    /// someone else's orphan and is left alone.
    pub fn descendants(root: &Owned) -> Vec<Owned> {
        let pairs = snapshot();
        let mut found: Vec<Owned> = Vec::new();
        let mut frontier: Vec<(u32, u64)> = vec![(root.pid, root.created)];
        while let Some((parent, parent_created)) = frontier.pop() {
            for &(pid, ppid) in &pairs {
                if ppid != parent || pid == parent || pid == root.pid {
                    continue;
                }
                if found.iter().any(|f| f.pid == pid) {
                    continue;
                }
                let Ok(child) = Owned::open(pid) else {
                    continue;
                };
                if child.created < parent_created {
                    continue;
                }
                frontier.push((child.pid, child.created));
                found.push(child);
            }
        }
        found
    }
}

fn running() -> &'static Mutex<HashSet<u32>> {
    static RUNNING: OnceLock<Mutex<HashSet<u32>>> = OnceLock::new();
    RUNNING.get_or_init(|| Mutex::new(HashSet::new()))
}

pub fn register(pid: u32) {
    running().lock().unwrap().insert(pid);
}

pub fn unregister(pid: u32) {
    running().lock().unwrap().remove(&pid);
}

/// Reap every still-running bash command. Called on app shutdown so no shell
/// tree outlives the process that spawned it.
pub fn kill_all() {
    let pids: Vec<u32> = running().lock().unwrap().drain().collect();
    for pid in pids {
        // Shutdown is best effort: there is nobody left to tell.
        let _ = kill_tree(pid);
    }
    // The agent's browser sessions are processes too.
    crate::browser::session::close_all();
}

#[cfg(test)]
mod env_allowlist_tests {
    use super::*;

    /// Windows-native processes (cmd, plus the cygwin/git-bash and MSYS
    /// runtimes) need the system-location keys to find DLLs and `cmd.exe`
    /// itself. These are the keys the ticket adds; assert they stay present so
    /// a bare Windows box can actually run a command.
    #[test]
    fn allowlist_has_windows_system_keys() {
        for key in [
            "SystemRoot",
            "windir",
            "ComSpec",
            "PATHEXT",
            "ProgramFiles",
            "ProgramData",
        ] {
            assert!(
                SANDBOX_ENV_ALLOW.contains(&key),
                "missing {key} in SANDBOX_ENV_ALLOW"
            );
        }
    }
}

/// Windows-only behaviour of `kill_tree`, which walks the process tree itself
/// rather than signalling a process group. Compiled and run only on Windows —
/// a unix test asserting these would prove nothing about them.
#[cfg(all(test, windows))]
mod windows_tests {
    use super::*;

    fn tmp() -> PathBuf {
        std::env::temp_dir()
    }

    /// A command that waits, in whatever language the resolved shell speaks.
    ///
    /// `timeout /t 300` is a `cmd` builtin, and the shell here is whichever one
    /// `shell()` resolved -- on a machine with Git for Windows that is bash,
    /// which runs `timeout` as its own coreutil, rejects the arguments and
    /// exits immediately. The process was then already gone by the time the
    /// kill was attempted, so the test proved nothing about killing.
    fn wait_command() -> &'static str {
        match shell().flavor {
            ShellFlavor::Posix => "sleep 300",
            ShellFlavor::PowerShell => "Start-Sleep -Seconds 300",
            ShellFlavor::Cmd => "timeout /t 300 /nobreak",
        }
    }

    /// Is `pid` a running process? Asked of the OS directly, not of `taskkill`.
    fn alive(pid: u32) -> bool {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        // SAFETY: OpenProcess takes plain values; the handle is checked for null below.
        let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if handle.is_null() {
            return false;
        }
        let mut code = 0u32;
        // SAFETY: `handle` is non-null (checked above) and `code` is a local out-pointer.
        let ok = unsafe { GetExitCodeProcess(handle, &mut code) } != 0;
        // SAFETY: `handle` was opened above and is not used after this close.
        unsafe { CloseHandle(handle) };
        ok && code == 259
    }

    fn ping(seconds: u32) -> std::process::Child {
        std::process::Command::new("ping")
            .args(["-n", &seconds.to_string(), "127.0.0.1"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("ping starts")
    }

    /// The tree is stopped and the kill reports it, promptly.
    ///
    /// Spawned directly rather than through [`spawn`], which registers the pid
    /// in the process-wide table `kill_all` reaps from. Sharing that table with
    /// every other test in the binary meant this one's process could be gone
    /// before the kill it is testing, and the failure looked like `kill_tree`
    /// misreporting rather than like a test racing its neighbours.
    ///
    /// Bounded in time because the `taskkill` this replaced took about a
    /// minute on some hosts and then reported failure.
    #[tokio::test]
    async fn kills_a_running_command_and_reports_it() {
        let cfg = shell();
        let mut command = Command::new(&cfg.program);
        command
            .args(&cfg.args)
            .arg(wait_command())
            .current_dir(tmp())
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .kill_on_drop(true);
        // In its own process group, as `spawn` puts every real command. Left
        // in the test runner's group it shared the console with every other
        // process there, and a console control event aimed at that group --
        // from any concurrently running test binary on the same console --
        // ended the shell before the kill, which then correctly reported
        // `Gone`.
        set_process_group(&mut command);
        let mut child = command.spawn().unwrap();
        let pid = child.id().unwrap();

        let started = std::time::Instant::now();
        assert_eq!(kill_tree(pid), KillOutcome::Signalled);
        assert!(started.elapsed() < std::time::Duration::from_secs(5));
        let _ = tokio::time::timeout(std::time::Duration::from_secs(10), child.wait()).await;
        assert!(!alive(pid), "the process is still running");
    }

    /// Whether `pid` still names a running process.
    fn running(pid: u32) -> bool {
        use windows_sys::Win32::Foundation::WAIT_TIMEOUT;
        use windows_sys::Win32::System::Threading::WaitForSingleObject;
        match win_tree::Owned::open(pid) {
            // SAFETY: `p.handle` is live while `p` is in scope; a zero timeout never blocks.
            Ok(p) => (unsafe { WaitForSingleObject(p.handle, 0) }) == WAIT_TIMEOUT,
            Err(_) => false,
        }
    }

    /// The grandchild is what `taskkill /T` existed for and what a plain
    /// terminate would leave running: `cmd` starts `ping`, and killing `cmd`
    /// has to take `ping` with it.
    #[test]
    fn kills_the_whole_tree_not_just_the_root() {
        let mut child = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "ping -n 300 127.0.0.1 >NUL"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let root = win_tree::Owned::open(child.id()).unwrap();
        let mut grandchild = None;
        for _ in 0..100 {
            if let Some(found) = win_tree::descendants(&root).into_iter().next() {
                grandchild = Some(found.pid);
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let grandchild = grandchild.expect("cmd never started ping");
        // Held open so the pid cannot be recycled while it is being checked.
        let pinned = win_tree::Owned::open(grandchild).unwrap();

        assert_eq!(kill_tree(child.id()), KillOutcome::Signalled);
        let _ = child.wait();
        let mut gone = false;
        for _ in 0..100 {
            use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
            use windows_sys::Win32::System::Threading::WaitForSingleObject;
            // SAFETY: `pinned.handle` is live while `pinned` is in scope; a zero timeout never blocks.
            if unsafe { WaitForSingleObject(pinned.handle, 0) } == WAIT_OBJECT_0 {
                gone = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        assert!(gone, "the grandchild outlived the tree kill");
        drop(root);
    }

    /// An already-reaped child is never signalled through its stale pid.
    #[test]
    fn kill_tree_child_does_not_signal_an_exited_child() {
        #[cfg(windows)]
        let mut c = std::process::Command::new("cmd");
        #[cfg(windows)]
        c.args(["/C", "exit 0"]);
        #[cfg(not(windows))]
        let mut c = std::process::Command::new("true");
        let mut child = c.spawn().unwrap();
        child.wait().unwrap();
        assert_eq!(kill_tree_child(&mut child), KillOutcome::Gone);
    }

    /// A pid no process has is not a failure: there was nothing left to kill.
    #[test]
    fn a_pid_that_does_not_exist_reports_gone() {
        assert_eq!(kill_tree(u32::MAX - 7), KillOutcome::Gone);
    }

    /// A grandchild goes with its parent: `cmd` runs `ping` as a child, and
    /// killing `cmd` stops `ping` too.
    #[test]
    fn kills_the_whole_tree() {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        let mut parent = std::process::Command::new("cmd")
            .args(["/c", "ping -n 60 127.0.0.1 >nul"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .expect("cmd starts");
        let pid = parent.id();
        // SAFETY: OpenProcess takes plain values; a null result is tolerated by creation_time and CloseHandle.
        let root = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        let created = creation_time(root);
        // SAFETY: `root` was opened above (or is null, which CloseHandle rejects harmlessly) and is not used after this.
        unsafe { CloseHandle(root) };
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        let children = loop {
            let found = descendants_of(pid, created);
            if !found.is_empty() || std::time::Instant::now() > deadline {
                break found;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        };
        assert!(!children.is_empty(), "cmd never started ping");

        assert_eq!(kill_tree(pid), KillOutcome::Signalled);
        let _ = parent.wait();
        std::thread::sleep(std::time::Duration::from_millis(200));
        for child in children {
            assert!(!alive(child), "descendant {child} survived its parent");
        }
    }

    /// Killing one tree leaves a process outside it running.
    #[test]
    fn an_unrelated_process_is_left_alone() {
        let mut target = ping(60);
        let mut bystander = ping(60);
        assert_eq!(kill_tree(target.id()), KillOutcome::Signalled);
        let _ = target.wait();
        assert!(alive(bystander.id()), "a process outside the tree was killed");
        let _ = bystander.kill();
        let _ = bystander.wait();
    }

    /// A process that exited while its parent still holds it -- the state a
    /// finished command is in until it is collected -- is gone, not refused,
    /// even though terminating it fails with "access denied".
    #[test]
    fn a_process_that_already_exited_reports_gone() {
        let mut child = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "exit 0"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let pid = child.id();
        // Exited, but `child` keeps its handle, so the pid is still this one.
        let _ = child.try_wait();
        for _ in 0..100 {
            if !running(pid) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert_eq!(kill_tree(pid), KillOutcome::Gone);
        let _ = child.wait();
    }

    /// A refusal is a failure that says why, and names no path. Tested through
    /// the classifier rather than by refusing a real kill: the only processes
    /// that refuse are System and Idle, and no test should aim a kill at them.
    #[test]
    fn a_refusal_is_reported_as_a_failure_with_a_reason() {
        use windows_sys::Win32::Foundation::ERROR_ACCESS_DENIED;
        match classify_open_error(ERROR_ACCESS_DENIED) {
            KillOutcome::Failed(reason) => {
                assert_eq!(reason, "access is denied");
                assert!(!reason.contains('\\'), "{reason}");
            }
            other => panic!("access denied is a refusal, got {other:?}"),
        }
        match classify_open_error(1234) {
            KillOutcome::Failed(reason) => assert!(reason.contains("1234"), "{reason}"),
            other => panic!("an unknown error is a failure, got {other:?}"),
        }
    }

    #[test]
    fn no_such_process_is_classified_as_gone() {
        use windows_sys::Win32::Foundation::ERROR_INVALID_PARAMETER;
        assert_eq!(
            classify_open_error(ERROR_INVALID_PARAMETER),
            KillOutcome::Gone
        );
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use tokio::io::AsyncBufReadExt;

    fn tmp() -> PathBuf {
        std::env::temp_dir()
    }

    fn alive(pid: i32) -> bool {
        use nix::sys::signal::kill;
        use nix::unistd::Pid;
        kill(Pid::from_raw(pid), None).is_ok()
    }

    #[test]
    fn resolves_a_bash_like_shell() {
        let cfg = shell();
        assert!(cfg.program.exists(), "resolved shell must exist: {cfg:?}");
        assert!(!cfg.args.is_empty());
    }

    #[tokio::test]
    async fn runs_a_command_and_captures_stdout() {
        let child = spawn(shell(), "echo hello", &tmp(), None).await.unwrap();
        let pid = child.id().unwrap();
        let out = child.wait_with_output().await.unwrap();
        unregister(pid);
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "hello");
    }

    /// `mktemp`, `pytest`, `cargo` and friends write to `$TMPDIR`, so the scratch
    /// is only useful if it is what the shell's temp env names. All three
    /// spellings are set: POSIX tools read `TMPDIR`, Windows ones `TEMP`/`TMP`.
    #[tokio::test]
    async fn temp_env_points_at_the_scratch_when_one_is_given() {
        let scratch = tmp().join("jan_proc_scratch_env");
        std::fs::create_dir_all(&scratch).unwrap();
        let child = spawn(
            shell(),
            "echo \"$TMPDIR $TMP $TEMP\"",
            &tmp(),
            Some(&scratch),
        )
        .await
        .unwrap();
        let pid = child.id().unwrap();
        let out = child.wait_with_output().await.unwrap();
        unregister(pid);
        let s = scratch.to_string_lossy();
        assert_eq!(
            String::from_utf8_lossy(&out.stdout).trim(),
            format!("{s} {s} {s}")
        );
        let _ = std::fs::remove_dir_all(&scratch);
    }

    /// With no scratch the shell keeps whatever the host allowlist passed
    /// through, rather than being handed an empty temp dir.
    #[tokio::test]
    async fn temp_env_is_left_alone_without_a_scratch() {
        let child = spawn(shell(), "echo ${TMPDIR:-unset}", &tmp(), None)
            .await
            .unwrap();
        let pid = child.id().unwrap();
        let out = child.wait_with_output().await.unwrap();
        unregister(pid);
        let expected = std::env::var("TMPDIR").unwrap_or_else(|_| "unset".to_string());
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), expected);
    }

    /// janhq/jan#9517: the child leads its own session and process group, so
    /// `kill_tree` still reaches the whole tree and the child is outside
    /// Flint's session, unable to take Flint's terminal.
    #[tokio::test]
    async fn spawned_child_leads_its_own_session() {
        use nix::unistd::{getpgid, getsid, Pid};
        let mut child = spawn(shell(), "sleep 30", &tmp(), None).await.unwrap();
        let pid = Pid::from_raw(child.id().unwrap() as i32);
        let (sid, pgid) = (getsid(Some(pid)), getpgid(Some(pid)));
        kill_tree(pid.as_raw() as u32);
        let _ = child.wait().await;
        unregister(pid.as_raw() as u32);
        assert_eq!(sid.unwrap(), pid, "child must lead a new session");
        assert_eq!(pgid.unwrap(), pid, "child must lead its process group");
        assert_ne!(sid.unwrap(), getsid(None).unwrap());
    }

    /// Without a controlling terminal the child cannot open `/dev/tty`. Only
    /// meaningful when the test runner has a terminal; without one it passes
    /// either way, and `spawned_child_leads_its_own_session` is the guard.
    #[tokio::test]
    async fn spawned_child_cannot_open_the_terminal() {
        let child = spawn(
            shell(),
            "if (: </dev/tty) 2>/dev/null; then echo opened; else echo denied; fi",
            &tmp(),
            None,
        )
        .await
        .unwrap();
        let pid = child.id().unwrap();
        let out = child.wait_with_output().await.unwrap();
        unregister(pid);
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "denied");
    }

    #[tokio::test]
    async fn kill_tree_reaps_backgrounded_grandchild() {
        // The shell backgrounds a long sleeper, prints its pid, then waits on
        // it. Killing the group must take down that grandchild too.
        let mut child = spawn(shell(), "sleep 300 & echo $! ; wait", &tmp(), None)
            .await
            .unwrap();
        let leader = child.id().unwrap();
        let stdout = child.stdout.take().unwrap();
        let mut lines = tokio::io::BufReader::new(stdout).lines();
        let first = tokio::time::timeout(std::time::Duration::from_secs(5), lines.next_line())
            .await
            .unwrap()
            .unwrap()
            .unwrap();
        let grandchild: i32 = first.trim().parse().unwrap();
        assert!(alive(grandchild), "grandchild should be running");

        assert_eq!(kill_tree(leader), KillOutcome::Signalled);
        let _ = tokio::time::timeout(std::time::Duration::from_secs(5), child.wait()).await;
        unregister(leader);

        // Give the kernel a moment to tear the group down.
        for _ in 0..50 {
            if !alive(grandchild) {
                break;
            }
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
        }
        assert!(
            !alive(grandchild),
            "grandchild must be reaped by group kill"
        );
    }

    /// A pid nothing owns is not a failure: there is nothing left to kill.
    #[test]
    fn killing_a_pid_that_does_not_exist_reports_gone() {
        // Above the default pid_max on Linux and outside the range macOS
        // hands out, so nothing can be occupying it.
        assert_eq!(kill_tree(u32::MAX - 7), KillOutcome::Gone);
    }

    /// The OS refusing is a failure, and must be reported as one rather than
    /// reported as a kill. pid 1 exists on every unix and an unprivileged
    /// process may not signal it.
    #[test]
    fn killing_a_process_group_we_may_not_signal_reports_why() {
        match kill_tree(1) {
            KillOutcome::Failed(reason) => {
                assert!(!reason.is_empty(), "a refusal must say why");
                assert!(
                    !reason.contains('/'),
                    "the reason is shown to the user and must name no path: {reason}"
                );
            }
            // Running as root, where signalling init is permitted. Accept
            // rather than assert a refusal the OS did not make.
            other => assert!(
                // SAFETY: geteuid is always safe; it reads the calling
                // process's own effective uid and cannot fail.
                unsafe { nix::libc::geteuid() } == 0,
                "expected a refusal as an unprivileged user, got {other:?}"
            ),
        }
    }

    #[test]
    fn register_and_unregister_track_pids() {
        // A pid outside any real range: exercising the registry only, never
        // signalling a live process (kill_all is shutdown-only and would reap
        // other tests' children if called under the parallel harness).
        let fake = u32::MAX - 1;
        register(fake);
        assert!(running().lock().unwrap().contains(&fake));
        unregister(fake);
        assert!(!running().lock().unwrap().contains(&fake));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn confine_limits_caps_the_child_process_count() {
        // The rlimit mounting must actually reach the spawned child: NOFILE and
        // FSIZE are raised to their targets, bounded by the host's hard limit.
        let child = spawn(shell(), "exit 0", &tmp(), None).await.unwrap();
        let pid = child.id().unwrap();
        child.wait_with_output().await.unwrap();
        unregister(pid);

        // Spawn a shell that reports its own soft limits; confine_limits raises
        // each to the target, bounded by whatever hard limit the host allows.
        // `ulimit -f` reports FSIZE in 1024-byte blocks, `-n` a raw count.
        for (name, flag, resource, target, unit) in [
            ("NOFILE", "-n", nix::libc::RLIMIT_NOFILE, 65536_u64, 1_u64),
            (
                "FSIZE",
                "-f",
                nix::libc::RLIMIT_FSIZE,
                16 * 1024 * 1024 * 1024,
                1024,
            ),
        ] {
            let cmd = format!("ulimit {flag}");
            let child = spawn(shell(), &cmd, &tmp(), None).await.unwrap();
            let pid = child.id().unwrap();
            let out = child.wait_with_output().await.unwrap();
            unregister(pid);
            let val = String::from_utf8_lossy(&out.stdout).trim().to_string();

            let mut host = nix::libc::rlimit {
                rlim_cur: 0,
                rlim_max: 0,
            };
            // SAFETY: reads the calling process's own limit into a local.
            unsafe {
                nix::libc::getrlimit(resource, &mut host);
            }
            let want = if host.rlim_max == nix::libc::RLIM_INFINITY {
                target
            } else {
                target.min(host.rlim_max)
            };
            assert_eq!(
                val,
                (want / unit).to_string(),
                "{name} soft limit should be raised to the target, got: {val}"
            );
        }
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn confine_limits_preserves_the_launcher_process_limit() {
        // NPROC counts every process owned by the real UID, so a Flint-specific
        // value lets unrelated workstation activity starve one tool shell. The
        // child must see exactly what the launcher has.
        let mut launcher = nix::libc::rlimit {
            rlim_cur: 0,
            rlim_max: 0,
        };
        // SAFETY: reads the test process's own limit into a local value.
        assert_eq!(
            unsafe { nix::libc::getrlimit(nix::libc::RLIMIT_NPROC, &mut launcher) },
            0
        );

        let child = spawn(shell(), "ulimit -u", &tmp(), None).await.unwrap();
        let pid = child.id().unwrap();
        let out = child.wait_with_output().await.unwrap();
        unregister(pid);
        let actual = String::from_utf8_lossy(&out.stdout).trim().to_string();

        let expected = if launcher.rlim_cur == nix::libc::RLIM_INFINITY {
            "unlimited".to_string()
        } else {
            launcher.rlim_cur.to_string()
        };
        assert_eq!(
            actual, expected,
            "NPROC soft limit should be inherited from the launcher, got: {actual}"
        );
    }
}

/// Where a shell lives is a fact about its path. These tests exist because it
/// used to be a deduction from a failure -- a `bash.exe` in `C:\Program Files`
/// was reported to users as "installed under your user profile".
#[cfg(test)]
mod origin_tests {
    use super::*;

    fn roots() -> OriginRoots {
        OriginRoots {
            program_files: vec![
                PathBuf::from(r"C:\Program Files"),
                PathBuf::from(r"C:\Program Files (x86)"),
            ],
            user_profile: vec![
                PathBuf::from(r"C:\Users\me"),
                PathBuf::from(r"C:\Users\me\AppData\Local"),
            ],
            system_root: Some(PathBuf::from(r"C:\Windows")),
            bundled: Some(PathBuf::from(r"C:\Program Files\Jan")),
        }
    }

    fn origin(path: &str) -> ShellOrigin {
        classify_origin(Path::new(path), false, &roots())
    }

    #[test]
    #[cfg_attr(not(windows), ignore = "exercises Windows paths and programs")]
    fn git_under_program_files_is_a_system_install() {
        assert_eq!(
            origin(r"C:\Program Files\Git\bin\bash.exe"),
            ShellOrigin::SystemInstall
        );
        // Windows paths are case-insensitive, and the classification has to be
        // too or the same install reads differently depending on who typed it.
        assert_eq!(
            origin(r"c:\program files\git\bin\bash.exe"),
            ShellOrigin::SystemInstall
        );
        assert_eq!(
            origin(r"C:\Program Files (x86)\Git\bin\bash.exe"),
            ShellOrigin::SystemInstall
        );
    }

    #[test]
    #[cfg_attr(not(windows), ignore = "exercises Windows paths and programs")]
    fn git_under_the_profile_is_a_user_install() {
        assert_eq!(
            origin(r"C:\Users\me\AppData\Local\Programs\Git\bin\bash.exe"),
            ShellOrigin::UserInstall
        );
    }

    #[test]
    fn a_sibling_directory_is_not_the_profile() {
        // `C:\Users\me2` starts with `C:\Users\me` as a string and is a
        // different user's directory.
        assert_eq!(
            origin(r"C:\Users\me2\tools\bash.exe"),
            ShellOrigin::Elsewhere
        );
    }

    #[test]
    #[cfg_attr(not(windows), ignore = "exercises Windows paths and programs")]
    fn the_windows_shells_are_windows_system() {
        assert_eq!(
            origin(r"C:\Windows\System32\cmd.exe"),
            ShellOrigin::WindowsSystem
        );
        assert_eq!(
            origin(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"),
            ShellOrigin::WindowsSystem
        );
    }

    #[test]
    fn an_explicit_setting_outranks_the_path() {
        assert_eq!(
            classify_origin(Path::new(r"C:\Users\me\my-shell.exe"), true, &roots()),
            ShellOrigin::Configured
        );
    }

    #[test]
    fn an_unknown_location_is_said_to_be_unknown() {
        assert_eq!(origin(r"D:\tools\busybox\sh.exe"), ShellOrigin::Elsewhere);
    }
}

/// A command written for bash must be refused rather than reinterpreted. `cmd`
/// handed `foo $(bar)` does not fail cleanly -- it runs something else.
#[cfg(test)]
mod posix_tests {
    use super::*;

    #[test]
    fn posix_only_constructs_are_recognised() {
        for command in [
            "echo $(date)",
            "echo ${HOME}",
            "cat <<EOF\nhi\nEOF",
            "build 2>&1 | tee log",
            "ls | xargs rm",
            "export FOO=1 && run",
            "echo `date`",
        ] {
            assert!(
                requires_posix_shell(command).is_some(),
                "not recognised: {command}"
            );
        }
    }

    #[test]
    fn shell_neutral_commands_are_left_alone() {
        for command in [
            "git status",
            "npm run build",
            "echo hello",
            "cargo test --lib",
            // A single backtick is PowerShell's escape character and is not on
            // its own evidence of command substitution.
            "echo a`b",
        ] {
            assert_eq!(
                requires_posix_shell(command),
                None,
                "wrongly refused: {command}"
            );
        }
    }

    #[test]
    fn powershell_syntax_is_not_mistaken_for_posix() {
        for command in [
            "git status 2>&1",
            "npm test *>&1",
            "Remove-Item x 2>$null",
            "Write-Output $(Get-Date)",
            "Write-Output ${env:PATH}",
            "Write-Output \"a`tb`n\"",
        ] {
            assert_eq!(
                requires_posix_shell_for(command, ShellFlavor::PowerShell),
                None,
                "wrongly refused for PowerShell: {command}"
            );
        }
        // Still bash-only in PowerShell.
        for command in ["cat <<EOF\nhi\nEOF", "export FOO=1", "ls | xargs rm"] {
            assert!(requires_posix_shell_for(command, ShellFlavor::PowerShell).is_some(), "{command}");
        }
        // cmd keeps the full list.
        assert!(requires_posix_shell_for("echo $(date)", ShellFlavor::Cmd).is_some());
    }

    #[test]
    fn a_heredoc_fed_to_an_interpreter_names_the_file_alternative() {
        let hint = heredoc_script_hint("python - <<'EOF'\nprint(1)\nEOF").unwrap();
        assert!(hint.contains("`write` tool"), "{hint}");
        assert!(hint.contains("`python script.py`"), "{hint}");
        let hint = heredoc_script_hint("node <<EOF\nconsole.log(1)\nEOF").unwrap();
        assert!(hint.contains("`node script.js`"), "{hint}");
        let hint = heredoc_script_hint("C:\\Python311\\python.exe - <<EOF\nEOF").unwrap();
        assert!(hint.contains("script.py"), "{hint}");
        assert!(heredoc_script_hint("cat <<EOF > a.txt\nhi\nEOF").is_none());
        assert!(heredoc_script_hint("python check.py").is_none());
    }

    #[test]
    fn the_msys_startup_paragraph_is_cut_to_one_sentence() {
        let cmd = c("cmd.exe", &["/C"], "cmd", ShellFlavor::Cmd);
        let long = "bash.exe could not start in the sandbox: The program started and then its \
                    runtime failed to initialise (STATUS_DLL_INIT_FAILED). Git Bash and the other \
                    MSYS2 programs shipped with Git for Windows cannot initialise.";
        let message = posix_unavailable_error("a heredoc", &cmd, long);
        assert!(message.contains("Git Bash (MSYS2) cannot start inside the Windows sandbox"), "{message}");
        assert!(!message.contains("shipped with Git for Windows"), "{message}");
    }

    #[test]
    fn the_refusal_names_the_construct_the_shell_and_the_reason() {
        let cmd = c("cmd.exe", &["/C"], "cmd", ShellFlavor::Cmd);
        let message = posix_unavailable_error(
            "command substitution `$(...)`",
            &cmd,
            "C:\\Program Files\\Git\\bin\\bash.exe could not start in the sandbox: \
             the MSYS2 runtime cannot initialise inside an AppContainer",
        );
        assert!(message.starts_with("ERROR:"), "{message}");
        assert!(message.contains("command substitution"), "{message}");
        assert!(message.contains("cmd"), "{message}");
        assert!(message.contains("MSYS2"), "{message}");
        // It must never suggest the shell is missing when it is installed.
        assert!(!message.contains("not installed"), "{message}");
    }

    #[test]
    fn every_candidate_declares_the_language_it_speaks() {
        for shell in candidates() {
            match shell.flavor {
                ShellFlavor::Cmd => assert!(shell.args.iter().any(|a| a == "/C"), "{shell:?}"),
                ShellFlavor::PowerShell => {
                    assert!(shell.args.iter().any(|a| a == "-Command"), "{shell:?}")
                }
                ShellFlavor::Posix => assert!(
                    shell.args.iter().any(|a| a == "-c" || a == "-s"),
                    "{shell:?}"
                ),
            }
        }
    }
}

/// `&&`/`||` reach Windows PowerShell 5.1 as a parse error, never a clean
/// failure, so a chained command is refused on that shell alone -- and left to
/// run everywhere the operators are valid (`cmd`, `pwsh` 7+, POSIX). These
/// tests pin both halves: what counts as a chain, and which shells accept one.
#[cfg(test)]
mod chaining_tests {
    use super::*;

    fn ps(program: &str) -> ShellConfig {
        at(
            PathBuf::from(program),
            &["-NoProfile", "-NonInteractive", "-Command"],
            "powershell",
            ShellFlavor::PowerShell,
        )
    }

    #[test]
    fn top_level_chains_are_recognised() {
        assert_eq!(requires_and_or_chaining("git add . && git commit"), Some("&&"));
        assert_eq!(requires_and_or_chaining("cargo build || echo failed"), Some("||"));
        // A build-then-test chain, the exact shape the screenshot showed failing.
        assert_eq!(
            requires_and_or_chaining("npm ci && npm run build && npm test"),
            Some("&&")
        );
    }

    #[test]
    fn a_path_with_spaces_still_reveals_the_chain() {
        // The quoted path is one argument; the `&&` after it is a real chain and
        // must be seen despite the spaces and quotes before it.
        assert_eq!(
            requires_and_or_chaining("ls \"C:\\Program Files\" && echo done"),
            Some("&&")
        );
    }

    #[test]
    fn operators_inside_quotes_are_not_a_chain() {
        // A literal `&&`/`||` inside an argument is data, not a chain, and must
        // not be refused -- refusing it would break a valid single command.
        assert_eq!(requires_and_or_chaining("echo \"a && b\""), None);
        assert_eq!(requires_and_or_chaining("echo 'x || y'"), None);
        assert_eq!(requires_and_or_chaining("grep \"foo && bar\" file.txt"), None);
        assert_eq!(
            requires_and_or_chaining("git commit -m \"fix: a && b\""),
            None
        );
    }

    #[test]
    fn single_ampersand_or_pipe_is_not_a_chain() {
        // Background `&` and a single pipe `|` are not the doubled chaining
        // operators and must be left alone.
        assert_eq!(requires_and_or_chaining("sleep 1 & echo hi"), None);
        assert_eq!(requires_and_or_chaining("cat file | grep x"), None);
        assert_eq!(requires_and_or_chaining("git status"), None);
    }

    #[test]
    #[cfg_attr(not(windows), ignore = "exercises Windows paths and programs")]
    fn windows_powershell_5_cannot_chain_but_pwsh_and_cmd_can() {
        // Windows PowerShell 5.1: no chaining.
        assert!(!supports_and_or_chaining(&ps("powershell.exe")));
        assert!(!supports_and_or_chaining(&ps(
            r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe"
        )));
        // PowerShell 7+ (`pwsh`): chaining since 6.0.
        assert!(supports_and_or_chaining(&ps("pwsh.exe")));
        assert!(supports_and_or_chaining(&ps(r"C:\Program Files\PowerShell\7\pwsh.exe")));
        // cmd and POSIX both chain.
        assert!(supports_and_or_chaining(&c("cmd.exe", &["/C"], "cmd", ShellFlavor::Cmd)));
        assert!(supports_and_or_chaining(&c("/bin/bash", &["-c"], "bash", ShellFlavor::Posix)));
    }

    #[test]
    fn the_refusal_names_the_operator_the_shell_and_a_valid_rewrite() {
        let msg = chaining_unavailable_error("&&", &ps("powershell.exe"));
        assert!(msg.starts_with("ERROR:"), "{msg}");
        assert!(msg.contains("&&"), "{msg}");
        assert!(msg.contains("powershell"), "{msg}");
        // Offers the PowerShell-valid alternatives.
        assert!(msg.contains(';'), "{msg}");
        assert!(msg.contains("if ($?)"), "{msg}");
        // Warns that `;` does not short-circuit, so the caller is not misled
        // into a change of meaning.
        assert!(msg.to_lowercase().contains("does not stop on failure"), "{msg}");
        // `||` gets its own conditional wording.
        let or = chaining_unavailable_error("||", &ps("powershell.exe"));
        assert!(or.contains("only on failure"), "{or}");
    }

    /// End-to-end proof of the fix's execution path: the representative command
    /// `cd "path with spaces" && <second>` runs the second command through the
    /// chaining-capable shell the selector falls back to (`cmd`), starting in
    /// the spaced directory -- and does *not* run the second command when the
    /// `cd` fails. This is what the pure refusal could not deliver: the original
    /// workflow now succeeds, with quoting, spaces, short-circuit and exit codes
    /// all preserved. `cmd` is spawned exactly as the selector wraps it.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_chained_cd_into_a_spaced_path_runs_end_to_end_on_cmd() {
        let cfg = c("cmd.exe", &["/C"], "cmd", ShellFlavor::Cmd);
        assert!(supports_and_or_chaining(&cfg), "cmd must be chaining-capable");
        let base = std::env::temp_dir().join(format!("jan chain test {}", std::process::id()));
        let spaced = base.join("dir with spaces");
        std::fs::create_dir_all(&spaced).unwrap();

        // Success: cd into the spaced path, then the second command runs, and it
        // runs *in* that directory (cmd's `cd` with no args echoes the cwd).
        let ok = format!("cd \"{}\" && echo MARKER_OK && cd", spaced.display());
        let child = spawn(&cfg, &ok, &std::env::temp_dir(), None).await.unwrap();
        let pid = child.id().unwrap();
        let out = child.wait_with_output().await.unwrap();
        unregister(pid);
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(text.contains("MARKER_OK"), "second command did not run: {text}");
        assert!(
            text.contains("dir with spaces"),
            "second command did not run in the spaced dir: {text}"
        );
        assert!(out.status.success(), "a successful chain must exit 0: {:?}", out.status);

        // Failure propagation: cd into a missing spaced path fails, so the second
        // command must not run, and the chain's exit code is non-zero.
        let missing = base.join("no such directory here");
        let bad = format!("cd \"{}\" && echo MARKER_SHOULD_NOT_RUN", missing.display());
        let child = spawn(&cfg, &bad, &std::env::temp_dir(), None).await.unwrap();
        let pid = child.id().unwrap();
        let out = child.wait_with_output().await.unwrap();
        unregister(pid);
        let text = String::from_utf8_lossy(&out.stdout);
        assert!(
            !text.contains("MARKER_SHOULD_NOT_RUN"),
            "second command ran after the first failed: {text}"
        );
        assert!(!out.status.success(), "a chain whose first command fails must not exit 0");

        let _ = std::fs::remove_dir_all(&base);
    }

    /// Failure propagation is the whole point of `&&`: the second command must
    /// not run when the first fails. Proven on `cmd`, a chaining-capable shell
    /// that is always present on Windows, so the semantics we refuse to silently
    /// drop are shown to be real.
    #[cfg(windows)]
    #[tokio::test]
    async fn cmd_short_circuits_a_failed_chain() {
        let cfg = c("cmd.exe", &["/C"], "cmd", ShellFlavor::Cmd);
        // `exit /b 1` fails, so `echo RAN` after `&&` must not execute.
        let child = spawn(&cfg, "cmd /c exit /b 1 && echo RAN", &std::env::temp_dir(), None)
            .await
            .unwrap();
        let pid = child.id().unwrap();
        let out = child.wait_with_output().await.unwrap();
        unregister(pid);
        assert!(
            !String::from_utf8_lossy(&out.stdout).contains("RAN"),
            "the second command ran after the first failed: {}",
            String::from_utf8_lossy(&out.stdout)
        );
    }
}

#[cfg(all(test, windows))]
mod descendant_tests {
    use super::*;
    use std::process::Stdio;

    /// The shell a stopped run leaves behind: `cmd` is the root, `ping` the
    /// sleeping grandchild. Killing the root's descendants takes `ping` and
    /// leaves nothing waiting out its 300 seconds.
    #[test]
    fn kill_descendants_takes_the_sleeping_child() {
        let mut shell = std::process::Command::new("cmd.exe")
            .args(["/d", "/c", "ping -n 300 127.0.0.1 >NUL"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        let root = win_tree::Owned::open(shell.id()).unwrap();
        let mut sleeper = None;
        for _ in 0..100 {
            if let Some(found) = win_tree::descendants(&root).into_iter().next() {
                sleeper = Some(found);
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let sleeper = sleeper.expect("cmd never started ping");
        assert!(kill_descendants(shell.id()) >= 1);
        let mut gone = false;
        for _ in 0..100 {
            use windows_sys::Win32::Foundation::WAIT_OBJECT_0;
            use windows_sys::Win32::System::Threading::WaitForSingleObject;
            // SAFETY: `sleeper.handle` is live while `sleeper` is in scope; a zero timeout never blocks.
            if unsafe { WaitForSingleObject(sleeper.handle, 0) } == WAIT_OBJECT_0 {
                gone = true;
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(50));
        }
        let _ = shell.kill();
        let _ = shell.wait();
        assert!(gone, "the sleeping child outlived kill_descendants");
    }
}

#[cfg(all(test, unix))]
mod descendant_tests {
    use super::*;
    use std::process::Stdio;

    #[test]
    fn kill_descendants_takes_the_sleeping_child() {
        let mut shell = std::process::Command::new("sh")
            .args(["-c", "sleep 300 & wait"])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap();
        std::thread::sleep(std::time::Duration::from_millis(300));
        assert!(kill_descendants(shell.id()) >= 1);
        // The shell's `wait` returns once its child is gone.
        let _ = shell.wait().unwrap();
    }
}

#[cfg(test)]
mod which_tests {
    use super::*;

    // Both tests change the process cwd.
    static CWD: std::sync::Mutex<()> = std::sync::Mutex::new(());

    #[cfg(windows)]
    #[test]
    fn which_ignores_cwd_planted_exe() {
        let _guard = CWD.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!("jan_which_cwd_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        std::fs::write(dir.join("jan_planted_tool.exe"), b"MZ").unwrap();
        let prev = std::env::current_dir().unwrap();
        std::env::set_current_dir(&dir).unwrap();
        let found = which("jan_planted_tool");
        std::env::set_current_dir(prev).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(found, None);
    }

    #[test]
    fn which_skips_relative_path_entries() {
        let _guard = CWD.lock().unwrap_or_else(|e| e.into_inner());
        let dir = std::env::temp_dir().join(format!("jan_which_rel_{}", std::process::id()));
        std::fs::create_dir_all(&dir).unwrap();
        let name = if cfg!(windows) { "jan_rel_tool.exe" } else { "jan_rel_tool" };
        std::fs::write(dir.join(name), b"x").unwrap();
        let joined = std::env::join_paths([PathBuf::from("."), PathBuf::new()]).unwrap();
        let prev = std::env::current_dir().unwrap();
        std::env::set_current_dir(&dir).unwrap();
        let found = super::super::host_tools::locate_on_host("jan_rel_tool", &joined, ".EXE");
        std::env::set_current_dir(prev).unwrap();
        let _ = std::fs::remove_dir_all(&dir);
        assert_eq!(found, None);
    }
}
