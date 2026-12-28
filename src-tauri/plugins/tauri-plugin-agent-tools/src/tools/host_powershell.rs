//! The `host_powershell` tool: run a PowerShell script as the user, outside the
//! sandbox.
//!
//! The `bash` AppContainer cannot reach most of what PowerShell is used for on
//! Windows: the registry, services, the Event Log, WMI, another program's
//! window, a profile-installed module. The dedicated host tools cover the
//! common reads and a few changes by name. This is the general one, so it is the
//! most trusted tool in the set: a script can do anything the user can.
//!
//! That is why it is shaped the way it is. The gate asks about every call, each
//! time (no grant, mode or "always" covers it), the backend refuses a call the
//! app did not record a person approving, and the question shows the whole
//! script. The script runs non-interactively with no profile, from a folder the
//! run may write to, with a time limit; it is passed in a variable, so no
//! quoting of the script can change what the user was shown. Output is redacted
//! for credentials and bounded.

use std::path::Path;
use std::time::Duration;

use serde_json::Value;

use crate::tools::git_tool::Roots;

const DEFAULT_TIMEOUT_SECS: u64 = 120;
const MAX_TIMEOUT_SECS: u64 = 900;
const MAX_SCRIPT_CHARS: usize = 12_000;
const HEAD_BYTES: usize = 6 * 1024;
const TAIL_BYTES: usize = 40 * 1024;

#[derive(Debug, PartialEq, Eq)]
pub struct Plan {
    pub script: String,
    pub timeout: Duration,
}

impl Plan {
    pub(crate) const LONGEST_SECS: u64 = MAX_TIMEOUT_SECS;
}

pub fn plan(args: &Value) -> Result<Plan, String> {
    let script = args
        .get("script")
        .and_then(Value::as_str)
        .filter(|s| !s.trim().is_empty())
        .ok_or("ERROR: host_powershell needs a 'script'.")?;
    if script.chars().count() > MAX_SCRIPT_CHARS {
        return Err(format!("ERROR: host_powershell takes a script of at most {MAX_SCRIPT_CHARS} characters; put a longer one in a file."));
    }
    if script.contains('\0') {
        return Err("ERROR: a host_powershell script may not contain a NUL character.".into());
    }
    let timeout = match args.get("timeout_secs") {
        None | Some(Value::Null) => DEFAULT_TIMEOUT_SECS,
        Some(v) => v
            .as_u64()
            .ok_or("ERROR: host_powershell 'timeout_secs' must be a whole number.")?
            .clamp(5, MAX_TIMEOUT_SECS),
    };
    Ok(Plan { script: script.to_string(), timeout: Duration::from_secs(timeout) })
}

/// What the user is shown: the complete script that will execute.
pub fn display(plan: &Plan) -> String {
    plan.script.clone()
}

fn trimmed(text: &str) -> String {
    let text = text.trim();
    if text.len() <= HEAD_BYTES + TAIL_BYTES {
        return text.to_string();
    }
    let mut head = HEAD_BYTES;
    while !text.is_char_boundary(head) {
        head -= 1;
    }
    let mut tail = text.len() - TAIL_BYTES;
    while !text.is_char_boundary(tail) {
        tail += 1;
    }
    format!("{}\n[... {} bytes of output left out ...]\n{}", &text[..head], tail - head, &text[tail..])
}

pub async fn run(args: &Value, ctx: &crate::tools::ToolContext<'_>) -> String {
    let plan = match plan(args) {
        Ok(p) => p,
        Err(e) => return e,
    };
    let roots = Roots::from_ctx(ctx);
    let (cwd, note) = match crate::tools::host_build::resolve_start(args.get("cwd").and_then(Value::as_str), &roots) {
        Ok(c) => c,
        Err(e) => return format!("ERROR: host_powershell: {e}"),
    };
    execute(&plan, &cwd).await + &note
}

/// Runs the script in `JAN_SCRIPT` and ends with the status it earned.
///
/// An error of a command or of .NET ends the script, as it did. What a program writes to
/// its error stream does not, as in PowerShell 7: `java -version 2>&1` was cut off after
/// its first line and called failed. So commands get `-ErrorAction Stop` as their
/// default instead of `$ErrorActionPreference`, and a script that begins by setting that
/// to `Stop` is run without it (blanks keep the positions in messages right).
///
/// At the end only the exit code of a program counts. `$?` is also false after
/// `Get-Process x -ErrorAction SilentlyContinue` without a hit, and every script that
/// ended in such a question was called failed. One exit code means nothing, see
/// [`selection_rule`](crate::tools::proc::selection_rule).
///
/// The error is caught before `Out-Default`, which holds a table back for a moment and
/// would lose it. There the lines of a program's error stream become text again: shown
/// as errors, the first one comes with its place in the script and "NativeCommandError".
#[cfg(windows)]
const RUN: &str = r#"[Console]::OutputEncoding = [Text.UTF8Encoding]::new($false)
$ProgressPreference = 'SilentlyContinue'
$PSDefaultParameterValues['*:ErrorAction'] = 'Stop'
$global:__JanScript = $env:JAN_SCRIPT; Remove-Item Env:JAN_SCRIPT
$__m = [regex]::Match($__JanScript, '^\s*\$ErrorActionPreference\s*=\s*[''"]?Stop[''"]?[ \t]*(;|(?=[\r\n]|$))', 'IgnoreCase')
if ($__m.Success) { $__JanScript = ($__m.Value -replace '\S', ' ') + $__JanScript.Substring($__m.Length) }
try { $null = [scriptblock]::Create($__JanScript) } catch { [Console]::Error.WriteLine($_.Exception.InnerException.Message); exit 1 }
$global:__JanOk = $true; $global:__JanSaid = $null
. { try { . ([scriptblock]::Create("$__JanScript`n`$global:__JanOk = `$?")) } catch { $global:__JanSaid = $_.Exception.Message } } | ForEach-Object { if ($_ -is [Management.Automation.ErrorRecord] -and $_.FullyQualifiedErrorId -like 'NativeCommandError*') { $_.ToString() } else { $_ } } | Out-Default
if ($null -ne $__JanSaid) { [Console]::Error.WriteLine($__JanSaid); exit 1 }
if ($LASTEXITCODE -eq -1 -and $__JanScript -match '@SELECTION@') { '@CUT@'; exit 0 }
if (-not $__JanOk -and $LASTEXITCODE) { exit $LASTEXITCODE }
exit 0"#;

#[cfg(windows)]
async fn execute(plan: &Plan, cwd: &Path) -> String {
    use std::process::Stdio;
    let mut cmd = tokio::process::Command::new("powershell.exe");
    // Not `-EncodedCommand`: PowerShell answers that with XML on the error stream.
    cmd.args(["-NoProfile", "-NonInteractive", "-Command", &crate::tools::proc::selection_rule(RUN)])
        .env("JAN_SCRIPT", &plan.script)
        .current_dir(cwd)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true)
        .creation_flags(0x0800_0000);
    match crate::tools::owned::output_with_timeout(&mut cmd, plan.timeout).await {
        Err(_) => format!(
            "ERROR: the script had not finished after {} seconds and was stopped. Run less at once, or raise timeout_secs (up to {MAX_TIMEOUT_SECS}).",
            plan.timeout.as_secs()
        ),
        Ok(Err(e)) => format!("ERROR: could not start PowerShell: {e}"),
        Ok(Ok(out)) => {
            let stdout = String::from_utf8_lossy(&out.stdout);
            let stderr = String::from_utf8_lossy(&out.stderr);
            let mut log = stdout.trim().to_string();
            if !stderr.trim().is_empty() {
                log = format!("{log}\n{}", stderr.trim()).trim().to_string();
            }
            let log = crate::secrets::redact_secrets(&trimmed(&log));
            let code = out.status.code().map_or("none".to_string(), |c| c.to_string());
            if out.status.success() {
                if log.is_empty() { format!("Finished (exit code {code}), no output.") } else { format!("Finished (exit code {code}).\n{log}") }
            } else {
                format!("ERROR: the script failed (exit code {code}).\n{log}")
            }
        }
    }
}

#[cfg(not(windows))]
async fn execute(plan: &Plan, cwd: &Path) -> String {
    let _ = (plan, cwd, TAIL_BYTES, trimmed("").len());
    "ERROR: host_powershell works on Windows only.".to_string()
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn a_script_is_needed_and_bounded() {
        assert!(plan(&json!({ "script": "Get-Date" })).is_ok());
        for bad in [json!({}), json!({ "script": "" }), json!({ "script": "   " }), json!({ "script": "a\0b" }), json!({ "script": "x".repeat(MAX_SCRIPT_CHARS + 1) }), json!({ "script": 5 })] {
            assert!(plan(&bad).is_err(), "{bad}");
        }
        assert!(plan(&json!({ "script": "x".repeat(MAX_SCRIPT_CHARS) })).is_ok());
    }

    #[test]
    fn the_time_limit_is_bounded() {
        assert_eq!(plan(&json!({ "script": "x" })).unwrap().timeout, Duration::from_secs(120));
        assert_eq!(plan(&json!({ "script": "x", "timeout_secs": 99999 })).unwrap().timeout, Duration::from_secs(900));
        assert_eq!(plan(&json!({ "script": "x", "timeout_secs": 1 })).unwrap().timeout, Duration::from_secs(5));
        assert!(plan(&json!({ "script": "x", "timeout_secs": "soon" })).is_err());
    }

    #[test]
    fn the_user_sees_the_whole_script() {
        let short = plan(&json!({ "script": "  Get-Process | Sort CPU  " })).unwrap();
        assert_eq!(display(&short), "  Get-Process | Sort CPU  ");
        let long = plan(&json!({ "script": "x".repeat(2000) })).unwrap();
        assert_eq!(display(&long), "x".repeat(2000));
    }

    /// Seen in real runs: `java -version 2>&1` "failed" after its first line, and so did
    /// every script that ended by asking for a process that was gone.
    #[cfg(windows)]
    #[tokio::test]
    async fn a_script_fails_only_when_something_went_wrong() {
        let dir = std::env::temp_dir();
        let run = |script: &str| {
            let plan = plan(&json!({ "script": script })).unwrap();
            let dir = dir.clone();
            async move { execute(&plan, &dir).await }
        };
        for (script, said) in [
            (r#"cmd /c "echo one 1>&2& echo two 1>&2& exit 0" 2>&1"#, "two"),
            (r#"$ErrorActionPreference = 'Stop'; cmd /c "echo one 1>&2& echo two 1>&2" 2>&1 | Out-String"#, "two"),
            ("'listed'; Get-Process -Name no-such-one-jan -ErrorAction SilentlyContinue | Select-Object Id", "listed"),
            ("'listed'; Get-Item nothere-jan 2>$null -ErrorAction Ignore", "listed"),
            ("try { [IO.File]::ReadAllText('nothere-jan') } catch { 'caught' }", "caught"),
            ("[pscustomobject]@{ step = 'table' }; return", "table"),
            ("function f($n) { $global:kept = $n }; f 5; \"kept=$kept\"", "kept=5"),
        ] {
            let out = run(script).await;
            assert!(out.starts_with("Finished (exit code 0).") && out.contains(said), "{script}: {out}");
            assert!(!out.contains("CLIXML") && !out.contains("_x000D_"), "{script}: {out}");
        }
        let plain = run(r#"cmd /c "echo one 1>&2& echo two 1>&2" 2>&1"#).await.replace(" \r\n", "\n");
        assert_eq!(plain.trim(), "Finished (exit code 0).\none\ntwo");
        let cut = run(r#"cmd /c "for /l %i in (1,1,3000) do @echo %i" | Select-Object -First 1"#).await;
        assert!(cut.starts_with("Finished (exit code 0).\n1") && cut.contains("ended the program"), "{cut}");
        // The longest script, all of it in characters that take the most room.
        let long = format!("'{}'.Length", "\u{1F600}".repeat(MAX_SCRIPT_CHARS - 9));
        assert!(run(&long).await.contains(&(2 * (MAX_SCRIPT_CHARS - 9)).to_string()));
        for (script, said) in [
            (r#"cmd /c "echo broken 1>&2& exit 7" 2>&1"#, "(exit code 7)"),
            ("$ErrorActionPreference = 'Stop'\nGet-Item nothere-jan; 'after'", "nothere-jan"),
            ("Set-Location nothere-jan; 'after'", "nothere-jan"),
            ("[IO.File]::ReadAllText('nothere-jan'); 'after'", "nothere-jan"),
            ("function f { Get-Item nothere-jan; 'after' }; f; 'after'", "nothere-jan"),
            ("nosuch-jan; 'after'", "nosuch-jan"),
            ("Write-Error 'on purpose'; 'after'", "on purpose"),
        ] {
            let out = run(script).await;
            assert!(out.starts_with("ERROR: the script failed (exit code ") && out.contains(said), "{script}: {out}");
            assert!(!out.contains("after"), "{script} went on: {out}");
            assert!(!out.contains("CLIXML") && !out.contains("_x000D_"), "{script}: {out}");
        }
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn runs_a_script_and_reports_output_exit_and_utf8() {
        let dir = std::env::temp_dir();
        let ok = execute(&plan(&json!({ "script": "Write-Output 'olá 日本'; $PWD.Path" })).unwrap(), &dir).await;
        assert!(ok.starts_with("Finished (exit code 0).") && ok.contains("olá 日本"), "{ok}");
        let failed = execute(&plan(&json!({ "script": "Write-Output hi; exit 3" })).unwrap(), &dir).await;
        assert!(failed.starts_with("ERROR: the script failed (exit code 3)."), "{failed}");
        let missing = execute(&plan(&json!({ "script": "Get-Item -LiteralPath 'C:\\flint-file-that-does-not-exist'; Write-Output ok" })).unwrap(), &dir).await;
        assert!(missing.starts_with("ERROR: the script failed"), "{missing}");
        assert!(!missing.contains("CLIXML"), "{missing}");
        // What it had printed until then is there too, a table included.
        let late = execute(&plan(&json!({ "script": "[pscustomobject]@{ step = 'first' }; throw 'second failed'" })).unwrap(), &dir).await;
        assert!(late.starts_with("ERROR: the script failed (exit code 1)."), "{late}");
        assert!(late.contains("first") && late.contains("second failed"), "{late}");
        // A script that does not parse is told so in words.
        let broken = execute(&plan(&json!({ "script": "'a'\n$x = 1 +" })).unwrap(), &dir).await;
        assert!(broken.starts_with("ERROR: the script failed (exit code 1).") && broken.contains("At line:2"), "{broken}");
        assert!(!broken.contains("CLIXML") && !broken.contains("JanOk"), "{broken}");
        let timed = execute(&plan(&json!({ "script": "Start-Sleep 30", "timeout_secs": 5 })).unwrap(), &dir).await;
        assert!(timed.contains("had not finished after 5 seconds"), "{timed}");
    }
}
