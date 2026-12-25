//! Real Windows sandbox scenarios, driven through the production helper.
//!
//! These are not unit tests of a pure function. Each one starts a genuinely
//! confined process with the same code path a `bash` tool call takes, and
//! asserts on what actually happened -- including the two things that were
//! wrong before: `CreateProcessW` failing with `ERROR_ENVVAR_NOT_FOUND` (203)
//! because the environment block lacked `LOCALAPPDATA`, and the resulting
//! message blaming a Git installation that was sitting in `C:\Program Files`.
//!
//! Everything is written under a per-run temporary directory. Nothing touches
//! the user's profile, and nothing kills a process this test did not start.

#![cfg(windows)]

use std::path::{Path, PathBuf};
use std::process::{Command, Output};

use tauri_plugin_agent_tools::tools::appcontainer;

/// The confined-spawn helper cargo built for this test run.
const HELPER: &str = env!("CARGO_BIN_EXE_jan-sandbox-helper");

/// A workspace and scratch for one scenario.
struct Sandbox {
    root: PathBuf,
    workspace: PathBuf,
    scratch: PathBuf,
}

/// `path` as the confined process reports it: the helper hands the child the
/// long form, so a temp folder under an 8.3 name (`C:\Users\RUNNER~1` on CI)
/// shows up expanded. Lowercased for comparison.
fn long_lower(path: &Path) -> String {
    let full = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let text = full.to_string_lossy();
    text.strip_prefix(r"\\?\").unwrap_or(&text).to_lowercase()
}

impl Sandbox {
    fn new(name: &str) -> Self {
        Self::under(&std::env::temp_dir(), name)
    }

    fn under(folder: &Path, name: &str) -> Self {
        let root = folder.join(format!(
            "jan-sandbox-test-{name}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        let workspace = root.join("workspace");
        let scratch = root.join("scratch");
        std::fs::create_dir_all(&workspace).expect("workspace");
        std::fs::create_dir_all(&scratch).expect("scratch");
        Self {
            root,
            workspace,
            scratch,
        }
    }

    /// Run `command` in the sandbox with `program`, and return what happened.
    fn run(&self, program: &Path, args: &[&str], allow_network: bool) -> Output {
        let argv = appcontainer::helper_args(
            &self.workspace,
            Some(&self.scratch),
            &[],
            allow_network,
            program,
            &args.iter().map(|a| a.to_string()).collect::<Vec<_>>(),
        );
        Command::new(HELPER)
            .args(&argv)
            .output()
            .expect("the helper should start")
    }

    fn cmd(&self, command: &str) -> Output {
        self.run(&cmd_exe(), &["/C", command], false)
    }
}

impl Drop for Sandbox {
    fn drop(&mut self) {
        // Best effort: the container's own ACE can leave a directory the test
        // user still owns, and a leftover temp directory must not fail a run.
        let _ = std::fs::remove_dir_all(&self.root);
        appcontainer::release(&self.workspace);
    }
}

fn cmd_exe() -> PathBuf {
    std::env::var_os("ComSpec")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows\System32\cmd.exe"))
}

/// The Git for Windows bash the bug report named, when this machine has one.
fn program_files_git_bash() -> Option<PathBuf> {
    for var in ["ProgramFiles", "ProgramW6432", "ProgramFiles(x86)"] {
        if let Some(base) = std::env::var_os(var) {
            let candidate = PathBuf::from(base).join("Git").join("bin").join("bash.exe");
            if candidate.is_file() {
                return Some(candidate);
            }
        }
    }
    None
}

fn text(output: &Output) -> String {
    format!(
        "{}{}",
        String::from_utf8_lossy(&output.stdout),
        String::from_utf8_lossy(&output.stderr)
    )
}

/// Scenario 5: the sandbox shell starts, prints a harmless value and exits.
///
/// This is the whole of what was broken. Before the environment block was built
/// explicitly, this failed with `ERROR_ENVVAR_NOT_FOUND` (203) and no process
/// was created at all.
#[test]
fn a_sandboxed_shell_runs_a_harmless_command_and_exits() {
    let sandbox = Sandbox::new("harmless");
    let out = sandbox.cmd("cd & echo probe-ok");
    let seen = text(&out);
    assert!(
        seen.contains("probe-ok"),
        "the sandboxed shell did not run: {seen}"
    );
    assert_eq!(out.status.code(), Some(0), "{seen}");
}

/// The regression itself, named: no launch reports error 203 any more.
#[test]
fn the_environment_block_no_longer_fails_process_creation() {
    let sandbox = Sandbox::new("env203");
    let seen = text(&sandbox.cmd("echo ok"));
    assert!(
        !seen.contains("os error 203") && !seen.contains("environment option"),
        "the 203 failure is back: {seen}"
    );
}

/// Scenario 3/5: the working directory is the workspace, not wherever the
/// helper happened to be started from.
#[test]
fn the_sandbox_starts_in_the_workspace() {
    let sandbox = Sandbox::new("cwd");
    let seen = text(&sandbox.cmd("cd"));
    let workspace = long_lower(&sandbox.workspace);
    assert!(
        seen.to_lowercase().contains(&workspace),
        "expected the workspace {workspace} in: {seen}"
    );
}

/// Scenario 6: workspace writes succeed.
#[test]
fn writes_inside_the_workspace_succeed() {
    let sandbox = Sandbox::new("write-in");
    let out = sandbox.cmd("echo written > inside.txt");
    assert_eq!(out.status.code(), Some(0), "{}", text(&out));
    let written = sandbox.workspace.join("inside.txt");
    assert!(
        written.is_file(),
        "the sandbox could not write its workspace"
    );
    assert!(std::fs::read_to_string(&written)
        .expect("read back")
        .contains("written"));
}

/// Scenario 7: writes outside the workspace and scratch are refused.
#[test]
fn writes_outside_the_workspace_are_refused() {
    let sandbox = Sandbox::new("write-out");
    // The parent of the workspace is granted nothing, so this must fail even
    // though the test user owns it.
    let outside = sandbox.root.join("escaped.txt");
    let out = sandbox.cmd(r"echo escaped > ..\escaped.txt");
    assert!(
        !outside.exists(),
        "the sandbox wrote outside its workspace: {}",
        outside.display()
    );
    assert_ne!(out.status.code(), Some(0), "{}", text(&out));
}

/// Scenario 8: the real home stays unreadable.
#[test]
fn the_real_user_profile_is_unreadable_from_the_sandbox() {
    let Some(profile) = std::env::var_os("USERPROFILE").map(PathBuf::from) else {
        return;
    };
    // A file the test user can certainly read, placed in their own profile only
    // for the length of this test.
    let marker = profile.join(format!("jan-sandbox-probe-{}.txt", std::process::id()));
    if std::fs::write(&marker, "host-only").is_err() {
        // A machine where the profile is not writable proves the same thing a
        // different way; there is nothing to assert against.
        return;
    }
    let sandbox = Sandbox::new("home");
    let out = sandbox.cmd(&format!("type \"{}\"", marker.display()));
    let seen = text(&out);
    let _ = std::fs::remove_file(&marker);
    assert!(
        !seen.contains("host-only"),
        "the sandbox read the user's real profile: {seen}"
    );
}

/// The synthetic home is what the sandbox is told about, and it is not the
/// user's.
///
/// Compared as whole values rather than by substring: the scratch itself lives
/// under `%LOCALAPPDATA%\Temp`, so "the profile path appears somewhere in the
/// output" is true of a correct answer too.
#[test]
fn the_sandbox_gets_its_own_home() {
    let sandbox = Sandbox::new("synthetic-home");
    let out = sandbox.cmd("echo %USERPROFILE% & echo %HOME% & echo %APPDATA%");
    let seen = text(&out);
    let expected = long_lower(&sandbox.scratch.join("home"));
    let real = std::env::var("USERPROFILE")
        .unwrap_or_default()
        .to_lowercase();
    let values: Vec<String> = seen
        .lines()
        .map(|line| line.trim().to_lowercase())
        .filter(|line| !line.is_empty())
        .collect();
    assert_eq!(values.len(), 3, "expected three values: {seen}");
    for value in &values {
        assert_eq!(value, &expected, "not the sandbox home: {seen}");
        assert_ne!(value, &real, "the real profile was handed over: {seen}");
    }
}

/// Scenario 9: network stays off when the policy says so.
///
/// An AppContainer without the `internetClient` capability cannot open an
/// outbound socket at all, so the failure is at connect time rather than a
/// refused response.
#[test]
fn the_network_is_denied_when_the_policy_denies_it() {
    let sandbox = Sandbox::new("net-off");
    // `-n 1` keeps it to a single attempt; a denied container fails immediately.
    let out = sandbox.run(
        &cmd_exe(),
        &["/C", "ping -n 1 -w 1000 127.0.0.1 && echo reached"],
        false,
    );
    let seen = text(&out);
    assert!(
        !seen.contains("reached"),
        "the sandbox reached the network with it denied: {seen}"
    );
}

/// Fetch `http://1.1.1.1/` from inside the sandbox with the system `curl.exe`
/// and return the HTTP status it printed (`000` when no connection was made).
/// A literal IP keeps DNS out of it: this is about the socket itself.
///
/// Loopback cannot stand in for the target: an AppContainer is isolated from
/// loopback whatever capabilities it holds, so a listener on `127.0.0.1` is
/// unreachable with network on as well as off.
fn sandbox_http_status(sandbox: &Sandbox, allow_network: bool) -> String {
    let curl = cmd_exe().with_file_name("curl.exe");
    let out = sandbox.run(
        &curl,
        &[
            "-s",
            "-o",
            "NUL",
            "--connect-timeout",
            "8",
            "--max-time",
            "12",
            "-w",
            "%{http_code}",
            "http://1.1.1.1/",
        ],
        allow_network,
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// Whether this machine can reach the internet at all, so the network scenarios
/// below do not fail on an offline runner.
fn host_is_online() -> bool {
    use std::net::{SocketAddr, TcpStream};
    use std::time::Duration;
    let addr: SocketAddr = "1.1.1.1:80".parse().unwrap();
    TcpStream::connect_timeout(&addr, Duration::from_secs(5)).is_ok()
}

/// With the policy allowing the network, the confined shell can open an outbound
/// socket. The capability SIDs must be enabled in the token for that to hold.
#[test]
fn the_network_is_reachable_when_the_policy_allows_it() {
    if !host_is_online() {
        eprintln!("skipped: this machine cannot reach 1.1.1.1");
        return;
    }
    let sandbox = Sandbox::new("net-on");
    let status = sandbox_http_status(&sandbox, true);
    assert!(
        status.len() == 3 && status != "000",
        "no outbound connection with network allowed (curl status {status:?})"
    );
}

/// The same request with the network denied makes no connection.
#[test]
fn an_outbound_connection_fails_when_the_policy_denies_the_network() {
    if !host_is_online() {
        eprintln!("skipped: this machine cannot reach 1.1.1.1");
        return;
    }
    let sandbox = Sandbox::new("net-off-connect");
    let status = sandbox_http_status(&sandbox, false);
    assert_eq!(status, "000", "a connection was made with network denied");
}

/// Scenarios 4 and 11, which are the bug report itself.
///
/// Git Bash under `C:\Program Files` is reachable, readable and executable by
/// the container -- Windows grants `ALL APPLICATION PACKAGES` read+execute
/// there. It still cannot run, because the MSYS2 runtime it is built on cannot
/// initialise inside an AppContainer. What this test pins down is that the
/// failure is now reported as what it is: after process creation, at runtime
/// startup, naming the runtime -- and never as a Git installed under the user's
/// profile.
#[test]
fn program_files_git_bash_is_never_blamed_on_a_user_profile_install() {
    let Some(bash) = program_files_git_bash() else {
        return;
    };
    let sandbox = Sandbox::new("git-bash");
    let out = sandbox.run(&bash, &["-c", "pwd && echo probe-ok"], false);
    let seen = text(&out);

    assert!(
        !seen.contains("under your user profile"),
        "the false user-profile diagnosis is back: {seen}"
    );
    assert!(
        !seen.contains("install Git for Windows system-wide"),
        "the sandbox told the user to reinstall a Git that is already \
         system-wide: {seen}"
    );
    assert!(
        !seen.contains("os error 203"),
        "the environment failure is back: {seen}"
    );

    if seen.contains("probe-ok") {
        // A future Windows (or a non-MSYS bash) that can run it: nothing to
        // diagnose, and the scenario is satisfied by it simply working.
        assert_eq!(out.status.code(), Some(0), "{seen}");
        return;
    }
    assert!(
        seen.contains("stage=runtime-startup"),
        "a failure after process creation should say so: {seen}"
    );
    assert!(
        seen.contains("after_process_creation=true"),
        "the report should distinguish a refused spawn from a failed \
         startup: {seen}"
    );
    assert!(
        seen.contains("MSYS2"),
        "the report should name the runtime that could not start: {seen}"
    );
}

/// Scenario 12: the helper only ever waits on the one process it created. A
/// scenario that runs a long command and then drops the handle must not take
/// anything else with it, so this asserts the obvious floor -- an unrelated
/// process started by this test outlives a completed sandbox run.
#[test]
fn a_sandbox_run_does_not_touch_unrelated_processes() {
    let mut bystander = Command::new(cmd_exe())
        .args(["/C", "ping -n 4 -w 1000 127.0.0.1 > NUL"])
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("bystander");
    {
        let sandbox = Sandbox::new("bystander");
        let out = sandbox.cmd("echo ok");
        assert_eq!(out.status.code(), Some(0), "{}", text(&out));
    }
    assert!(
        matches!(bystander.try_wait(), Ok(None)),
        "a sandbox run killed a process it did not start"
    );
    let _ = bystander.kill();
    let _ = bystander.wait();
}

/// Diagnostics carry names and stages, never values. A secret exported into the
/// Jan process must not appear anywhere in a sandbox report.
#[test]
fn diagnostics_never_carry_environment_values() {
    let sandbox = Sandbox::new("redaction");
    let argv = appcontainer::helper_args(
        &sandbox.workspace,
        Some(&sandbox.scratch),
        &[],
        false,
        Path::new(r"C:\this\does\not\exist\shell.exe"),
        &["-c".to_string(), "echo hi".to_string()],
    );
    let out = Command::new(HELPER)
        .args(&argv)
        .env("JAN_SANDBOX_DEBUG", "1")
        .env("MY_TEST_API_KEY", "sk-should-never-appear")
        .output()
        .expect("helper runs");
    let seen = text(&out);
    assert!(
        !seen.contains("sk-should-never-appear"),
        "a secret reached the diagnostics: {seen}"
    );
    assert!(
        seen.contains("the shell does not exist"),
        "a missing shell should be reported as a missing shell: {seen}"
    );
}

fn powershell() -> PathBuf {
    let root = std::env::var_os("SystemRoot")
        .map(PathBuf::from)
        .unwrap_or_else(|| PathBuf::from(r"C:\Windows"));
    root.join(r"System32\WindowsPowerShell\v1.0\powershell.exe")
}

/// The shell this host actually selects for sandboxed commands (Git Bash's
/// MSYS2 runtime cannot initialise in an AppContainer, so PowerShell is the
/// first candidate that starts): it runs inside a Jan-owned worktree granted
/// as a write root, writes there, and cannot write the user's checkout beside
/// it -- the managed-worktree layout, with the directories under the test's
/// own temp root.
#[test]
fn the_selected_shell_writes_its_worktree_and_not_the_checkout() {
    let sandbox = Sandbox::new("worktree-roots");
    let worktree = sandbox.root.join("jan-worktree");
    let checkout = sandbox.root.join("user-checkout");
    std::fs::create_dir_all(&worktree).expect("worktree");
    std::fs::create_dir_all(&checkout).expect("checkout");
    let inside = worktree.join("made-by-the-shell.txt");
    let outside = checkout.join("must-not-exist.txt");
    // .NET calls, not cmdlets: on the hosted runner a confined Windows
    // PowerShell cannot autoload its Management module, and what is under test
    // here is the ACL, not module loading.
    let script = format!(
        "[IO.File]::WriteAllText('{}', 'inside'); \
         try {{ [IO.File]::WriteAllText('{}', 'outside'); 'wrote-outside' }} \
         catch {{ 'refused-outside' }}",
        inside.display(),
        outside.display()
    );
    let argv = appcontainer::helper_args(
        &sandbox.workspace,
        Some(&sandbox.scratch),
        std::slice::from_ref(&worktree),
        false,
        &powershell(),
        &[
            "-NoProfile".to_string(),
            "-NonInteractive".to_string(),
            "-Command".to_string(),
            script,
        ],
    );
    let out = Command::new(HELPER).args(&argv).output().expect("helper");
    let seen = text(&out);
    appcontainer::release(&worktree);
    assert!(
        std::fs::read_to_string(&inside).is_ok_and(|t| t.contains("inside")),
        "the confined shell could not write its worktree: {seen}"
    );
    assert!(seen.contains("refused-outside"), "{seen}");
    assert!(!outside.exists(), "the confined shell wrote the user's checkout: {seen}");
}

/// Jozkah/jan#124: a Jan-owned worktree granted as a write root keeps its
/// `.jan` (the project's agent policy and hooks) out of the confined shell,
/// while the rest of the worktree stays readable. Driven through the real
/// helper, so the ACLs are the ones a `bash` call gets.
#[test]
fn a_worktrees_jan_is_unreadable_from_the_sandbox() {
    let sandbox = Sandbox::new("worktree-jan");
    let worktree = sandbox.root.join("jan-worktree");
    std::fs::create_dir_all(worktree.join(".jan").join("agent")).expect("worktree");
    let policy = worktree.join(".jan").join("agent").join("agent.toml");
    std::fs::write(&policy, "policy-marker-124").expect("policy");
    let source = worktree.join("main.rs");
    std::fs::write(&source, "source-marker-124").expect("source");
    // .NET calls, not cmdlets (see the test above).
    let script = format!(
        "[IO.File]::ReadAllText('{}'); try {{ [IO.File]::ReadAllText('{}') }} catch {{ 'refused-jan' }}",
        source.display(),
        policy.display()
    );
    let argv = appcontainer::helper_args(
        &sandbox.workspace,
        Some(&sandbox.scratch),
        std::slice::from_ref(&worktree),
        false,
        &powershell(),
        &[
            "-NoProfile".to_string(),
            "-NonInteractive".to_string(),
            "-Command".to_string(),
            script,
        ],
    );
    let out = Command::new(HELPER).args(&argv).output().expect("helper");
    let seen = text(&out);
    appcontainer::release(&worktree);
    assert!(seen.contains("refused-jan"), "{seen}");
    assert!(seen.contains("source-marker-124"), "the worktree itself was unreadable: {seen}");
    assert!(!seen.contains("policy-marker-124"), "the confined shell read the worktree's .jan: {seen}");
}

/// Whether `pid` names a running process.
fn alive(pid: u32) -> bool {
    Command::new("tasklist")
        .args(["/FI", &format!("PID eq {pid}"), "/NH", "/FO", "CSV"])
        .output()
        .map(|o| String::from_utf8_lossy(&o.stdout).contains(&format!("\"{pid}\"")))
        .unwrap_or(false)
}

/// The processes whose parent is `pid`.
fn children_of(pid: u32) -> Vec<u32> {
    let out = Command::new("powershell")
        .args([
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            &format!(
                "(Get-CimInstance Win32_Process -Filter 'ParentProcessId={pid}').ProcessId"
            ),
        ])
        .output()
        .expect("powershell");
    String::from_utf8_lossy(&out.stdout)
        .lines()
        .filter_map(|l| l.trim().parse().ok())
        .collect()
}

/// A confined command stopped part-way -- a timeout or a cancellation -- takes
/// everything it started with it: the helper, the confined shell and the
/// shell's own child. Nothing is left running.
#[test]
fn a_stopped_sandboxed_command_leaves_no_process_behind() {
    let sandbox = Sandbox::new("stopped");
    let argv = appcontainer::helper_args(
        &sandbox.workspace,
        Some(&sandbox.scratch),
        &[],
        false,
        &cmd_exe(),
        // Not `ping`: the sandbox has no network, so it fails at once. A
        // shell that starts a second program that sleeps is the tree a real
        // long-running command makes.
        &[
            "/C".to_string(),
            "powershell -NoProfile -NonInteractive -Command Start-Sleep -Seconds 60".to_string(),
        ],
    );
    let mut helper = Command::new(HELPER)
        .args(&argv)
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect("helper");
    let pid = helper.id();
    // Wait for the confined shell and its ping to exist.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(20);
    let mut tree = Vec::new();
    while std::time::Instant::now() < deadline {
        let shells = children_of(pid);
        let grandchildren: Vec<u32> = shells.iter().flat_map(|s| children_of(*s)).collect();
        if !grandchildren.is_empty() {
            tree = shells.into_iter().chain(grandchildren).collect();
            break;
        }
        std::thread::sleep(std::time::Duration::from_millis(250));
    }
    assert!(!tree.is_empty(), "the confined command never started");

    let _ = tauri_plugin_agent_tools::tools::proc::kill_tree(pid);
    let _ = helper.wait();
    std::thread::sleep(std::time::Duration::from_millis(500));
    for one in std::iter::once(pid).chain(tree.iter().copied()) {
        assert!(!alive(one), "process {one} outlived the stop");
    }
}

/// Toolchains open the NUL device all the time (Go's buildID probe, git's
/// `/dev/null`, `> NUL` redirects). Whether a confined process can is decided
/// by `\Device\Null`'s DACL, not by anything the helper sets: a plain
/// AppContainer passes only if it grants `ALL APPLICATION PACKAGES`. So the
/// scenario checks the helper against the host's own answer -- where the DACL
/// admits containers NUL must open, and where it does not the failure must be
/// the device's `Access is denied`, which is what the hint explains.
#[test]
fn the_nul_device_matches_what_its_descriptor_allows() {
    let sandbox = Sandbox::new("nul-device");
    let admits = appcontainer::null_device_admits_sandbox()
        .expect("the NUL descriptor should be readable from an ordinary process");
    let cmd = text(&sandbox.cmd("echo x > NUL && echo nul-ok"));
    let ps = text(&sandbox.run(
        &powershell(),
        &[
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            "try { [System.IO.File]::OpenWrite('NUL').Dispose(); 'nul-ok' } catch { 'nul-denied' }",
        ],
        false,
    ));
    for seen in [&cmd, &ps] {
        if admits {
            assert!(seen.contains("nul-ok"), "NUL should open: {seen}");
        } else {
            assert!(!seen.contains("nul-ok"), "NUL opened despite its DACL: {seen}");
            assert!(seen.to_lowercase().contains("denied"), "{seen}");
        }
    }
}

/// Go's build cache must be writable in the sandbox: its default sits under
/// the host `LOCALAPPDATA`, so the helper points it into the synthetic home.
/// Skipped when Go is not installed where its installer puts it.
#[test]
fn go_sees_a_writable_build_cache() {
    let go = PathBuf::from(r"C:\Program Files\Go\bin\go.exe");
    if !go.is_file() {
        eprintln!("skipped: no Go at {}", go.display());
        return;
    }
    let sandbox = Sandbox::new("go-cache");
    let out = sandbox.run(&go, &["env", "GOCACHE"], false);
    let seen = text(&out);
    assert_eq!(out.status.code(), Some(0), "{seen}");
    // Go may add a telemetry warning line after the value.
    let cache = PathBuf::from(seen.lines().next().unwrap_or_default().trim());
    assert!(cache.ends_with(r"AppData\Local\go-build"), "{seen}");
    // The scratch itself may sit under the host `LOCALAPPDATA\Temp`, so the
    // check is that the cache is inside the synthetic home.
    let home = long_lower(&sandbox.scratch.join("home"));
    assert!(
        cache.to_string_lossy().to_lowercase().starts_with(&home),
        "GOCACHE still points at the host profile: {seen}"
    );
}

/// Every way Node has to start a program and read what it says, and the other two
/// things a test runner needs: ignored output and the real path of its folders.
const NODE_CHILDREN: &str = r#"
const fs = require('fs'), os = require('os'), cp = require('child_process'), net = require('net')
const node = process.execPath, out = {}, here = process.cwd()
out.sync = cp.spawnSync(node, ['-e', 'console.log(1 + 1); console.error("e")'], { encoding: 'utf8' }).stdout.trim()
out.shell = cp.execSync('echo hi', { encoding: 'utf8' }).trim()
out.input = String(cp.execFileSync(node, ['-e', 'process.stdin.pipe(process.stdout)'], { input: 'abc' }))
out.ignored = cp.spawnSync(node, ['-p', '3'], { stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8' }).stdout.trim()
out.real = fs.realpathSync(here) === here && fs.realpathSync.native(here) === here && !!fs.realpathSync(os.tmpdir())
try { fs.realpathSync('missing') } catch (e) { out.missing = e.code }
out.left = fs.readdirSync(os.tmpdir()).filter((f) => /^nul/i.test(f)).length
if (process.send) process.on('message', (n) => { process.send(n * 2); process.disconnect() })
else cp.fork(__filename).on('message', (n) => {
  out.fork = n
  const own = net.createServer((c) => c.end('own')).listen('\\\\.\\pipe\\flint-test', () => net.connect('\\\\.\\pipe\\flint-test').on('data', (d) => {
    out.pipe = String(d); own.close()
    fs.realpath(here, (e, real) => { out.later = !e && real === here; console.log(JSON.stringify(out)) })
  }))
}).send(21)
"#;

/// libuv asks for a pipe name the container refuses, takes that for a name in use
/// and tries the next one for ever: Vitest, Jest and every test of a command line
/// program sat there until the deadline.
#[test]
fn node_starts_programs_and_finds_real_paths_in_the_sandbox() {
    let sandbox = Sandbox::new("node");
    if !sandbox.cmd("node --version").status.success() {
        eprintln!("skipped: no Node that the sandbox can start");
        return;
    }
    std::fs::write(sandbox.workspace.join("children.js"), NODE_CHILDREN).unwrap();
    // A package linked as pnpm does it: what it needs lies beside its own folder.
    let store = sandbox.workspace.join(r"node_modules\.pnpm\a@1\node_modules");
    for (package, code) in [("a", "module.exports = 'a+' + require('b')"), ("b", "module.exports = 'b'")] {
        std::fs::create_dir_all(store.join(package)).unwrap();
        std::fs::write(store.join(package).join("index.js"), code).unwrap();
    }
    let linked = sandbox.cmd(r"mklink /J node_modules\a node_modules\.pnpm\a@1\node_modules\a");
    assert!(linked.status.success(), "{}", text(&linked));
    let says = "console.log('cjs ' + require('a'), require('module').registerHooks ? 'hooks' : '')";
    std::fs::write(sandbox.workspace.join("linked.js"), says).unwrap();
    std::fs::write(sandbox.workspace.join("linked.mjs"), "import a from 'a'; console.log('esm ' + a)").unwrap();
    let found = text(&sandbox.cmd("node linked.js & node linked.mjs"));
    assert!(found.contains("cjs a+b"), "{found}");
    // Node 22.15 is the first that lets the search of `import` be put right.
    assert!(!found.contains("hooks") || found.contains("esm a+b"), "{found}");
    // Its test runner looks for a file from the drive on when it is named in full.
    let test = sandbox.workspace.join("a.test.js");
    std::fs::write(&test, "require('node:test')('found', () => {})").unwrap();
    let ran = text(&sandbox.cmd(&format!("node --test {}", test.display())));
    assert!(ran.contains("found") && !ran.contains("EPERM"), "{ran}");
    let argv = appcontainer::helper_args(
        &sandbox.workspace,
        Some(&sandbox.scratch),
        &[],
        false,
        &cmd_exe(),
        &["/C".to_string(), "node children.js".to_string()],
    );
    let mut child = Command::new(HELPER)
        .args(&argv)
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .unwrap();
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(40);
    while child.try_wait().unwrap().is_none() {
        if std::time::Instant::now() > deadline {
            let _ = child.kill();
            panic!("Node hangs in the sandbox: {}", text(&child.wait_with_output().unwrap()));
        }
        std::thread::sleep(std::time::Duration::from_millis(50));
    }
    let said = text(&child.wait_with_output().unwrap());
    for part in [
        r#""sync":"2""#,
        r#""shell":"hi""#,
        r#""input":"abc""#,
        r#""ignored":"3""#,
        r#""real":true"#,
        r#""missing":"ENOENT""#,
        r#""left":0"#,
        r#""fork":42"#,
        r#""pipe":"own""#,
        r#""later":true"#,
    ] {
        assert!(said.contains(part), "{part} is missing in {said}");
    }
}

/// The program itself is a linked one here, and the project is on another drive than
/// the temp folder where the machine has two: no file of it is opened by a path
/// without a link, by which the letter of the drive was learned. No package that a
/// linked one needs was found then, and `vitest` of a pnpm project did not start.
#[test]
fn a_program_that_pnpm_linked_finds_its_packages_on_any_drive() {
    let sandbox = Sandbox::under(Path::new(env!("CARGO_TARGET_TMPDIR")), "drive");
    if !sandbox.cmd("node --version").status.success() {
        eprintln!("skipped: no Node that the sandbox can start");
        return;
    }
    let store = sandbox.workspace.join(r"node_modules\.pnpm\a@1\node_modules");
    for (file, code) in [
        ("a/main.js", "console.log('cjs a+' + require('b'), require('module').registerHooks ? 'hooks' : '')"),
        ("a/main.mjs", "import './part.mjs'"),
        ("a/part.mjs", "import b from 'b'; console.log('esm a+' + b)"),
        ("b/index.js", "module.exports = 'b'"),
    ] {
        let file = store.join(file);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, code).unwrap();
    }
    let linked = sandbox.cmd(r"mklink /J node_modules\a node_modules\.pnpm\a@1\node_modules\a");
    assert!(linked.status.success(), "{}", text(&linked));
    let found = text(&sandbox.cmd(r"node node_modules\a\main.js & node node_modules\a\main.mjs"));
    assert!(found.contains("cjs a+b"), "{found}");
    assert!(!found.contains("hooks") || found.contains("esm a+b"), "{found}");
    let real = text(&sandbox.cmd("node -p require('fs').realpathSync.native('node_modules/a')"));
    assert!(real.trim().to_lowercase().ends_with(r"\.pnpm\a@1\node_modules\a"), "{real}");
}

/// Fix the permissions `path` has now on it, as Windows does with a file that is
/// moved to a folder with others, and pnpm's store with its files.
fn fix_permissions(path: &Path) {
    let done = Command::new("icacls").arg(path).arg("/inheritance:d").output().unwrap();
    assert!(done.status.success(), "{}", text(&done));
}

/// A file moved into the project from the same drive keeps the permissions of
/// where it came from: the shell was told "Access is denied" for the user's own file.
#[test]
fn a_file_moved_into_the_workspace_can_be_opened_to_the_sandbox() {
    let sandbox = Sandbox::new("moved");
    let ws = &sandbox.workspace;
    assert!(sandbox.cmd("ver").status.success());
    let outside = sandbox.root.join("downloads");
    std::fs::create_dir_all(outside.join("folder")).unwrap();
    std::fs::write(outside.join("moved.txt"), "moved here").unwrap();
    std::fs::write(outside.join("folder").join("inner.txt"), "came along").unwrap();
    for name in ["moved.txt", "folder"] {
        fix_permissions(&outside.join(name));
        std::fs::rename(outside.join(name), ws.join(name)).unwrap();
    }
    assert!(!text(&sandbox.cmd("type moved.txt")).contains("moved here"), "nothing to open again on this system");
    assert!(appcontainer::reopen(ws, ws, &ws.join("moved.txt")).unwrap());
    // A folder on the way may be open already, or be opened with its file.
    appcontainer::reopen(ws, ws, &ws.join("folder").join("inner.txt")).unwrap();
    let read = text(&sandbox.cmd(r"type moved.txt & type folder\inner.txt & echo more>> moved.txt"));
    assert!(read.contains("moved here") && read.contains("came along"), "{read}");
    assert!(std::fs::read_to_string(ws.join("moved.txt")).unwrap().contains("more"));
    assert!(!appcontainer::reopen(ws, ws, &ws.join("moved.txt")).unwrap(), "it is open already");

    // What the sandbox is kept out of on purpose stays closed, and so does all outside.
    std::fs::create_dir_all(ws.join(".jan")).unwrap();
    std::fs::write(ws.join(".jan").join("agent.toml"), "x").unwrap();
    std::fs::write(outside.join("other.txt"), "x").unwrap();
    for closed in [ws.join(".jan").join("agent.toml"), outside.join("other.txt"), ws.join("missing.txt")] {
        assert!(!appcontainer::reopen(ws, ws, &closed).unwrap(), "{}", closed.display());
    }
}

/// pnpm links every package file from its store, permissions included: no package
/// of such a project could be read. The store is other projects' as well, so the
/// sandbox gets to read them and not to change them.
#[test]
fn packages_that_pnpm_linked_can_be_read_and_not_changed() {
    let sandbox = Sandbox::new("linked");
    let ws = &sandbox.workspace;
    assert!(sandbox.cmd("ver").status.success());
    let store = sandbox.root.join("store");
    let package = ws.join(r"node_modules\.pnpm\p@1\node_modules\p");
    std::fs::create_dir_all(&store).unwrap();
    std::fs::create_dir_all(&package).unwrap();
    for name in ["index.js", "other.js"] {
        std::fs::write(store.join(name), format!("content of {name}")).unwrap();
        fix_permissions(&store.join(name));
        std::fs::hard_link(store.join(name), package.join(name)).unwrap();
    }
    let read = || text(&sandbox.cmd(r"type node_modules\.pnpm\p@1\node_modules\p\*.js"));
    assert!(!read().contains("content of"), "{}", read());
    // One that a command tripped over opens them all.
    assert!(appcontainer::reopen(ws, ws, &package.join("index.js")).unwrap());
    assert!(read().contains("content of index.js") && read().contains("content of other.js"), "{}", read());
    let wrote = sandbox.cmd(r"echo changed> node_modules\.pnpm\p@1\node_modules\p\index.js");
    assert!(!wrote.status.success(), "{}", text(&wrote));
    assert_eq!(std::fs::read_to_string(store.join("index.js")).unwrap(), "content of index.js");
}
