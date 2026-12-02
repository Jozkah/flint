//! "Check" for the custom llama-server setting.
//!
//! Runs the user's binary with `--version` and `--list-devices`, so Settings
//! can show which llama.cpp build it is and which GPUs it sees before the
//! engine is switched to it. The binary goes through the same native
//! confirmation as `start_engine` ([`super::custom_exe::CustomExeGate`]), so a
//! check cannot run a program the user has not approved, and an approval here
//! carries over to starting it.

use serde::Serialize;

use super::commands::EngineDevice;

/// What a custom llama-server reported about itself.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct CustomServerCheck {
    /// The approved file, for display.
    pub path: String,
    /// llama.cpp's build number (`version: 12921 (08dc1cea9)`), when printed.
    pub build_number: Option<u32>,
    /// The short commit from the same line.
    pub commit: Option<String>,
    /// `built with ...`: compiler and target.
    pub built_with: Option<String>,
    /// The devices from `--list-devices`. Empty when it lists none (CPU only).
    pub devices: Vec<EngineDevice>,
    /// Why the device list could not be read, if it could not.
    pub devices_error: Option<String>,
}

/// Reads `version: <build> (<commit>)` and `built with <...>` from
/// `llama-server --version` output (llama.cpp prints it to stderr).
pub fn parse_version(text: &str) -> (Option<u32>, Option<String>, Option<String>) {
    let mut build = None;
    let mut commit = None;
    let mut built_with = None;
    for line in text.lines().map(str::trim) {
        if let Some(rest) = line.strip_prefix("version:") {
            let rest = rest.trim();
            let (num, tail) = rest.split_once(' ').unwrap_or((rest, ""));
            build = num.parse().ok();
            commit = tail
                .trim()
                .strip_prefix('(')
                .and_then(|t| t.strip_suffix(')'))
                .map(str::to_string)
                .filter(|c| !c.is_empty());
        } else if let Some(rest) = line.strip_prefix("built with ") {
            built_with = Some(rest.trim().to_string());
        }
    }
    (build, commit, built_with)
}

/// Reads stock llama-server's `--list-devices` text:
/// `  ROCm0: AMD Radeon RX 7900 XTX (24560 MiB, 24000 MiB free)`.
pub fn parse_device_lines(text: &str) -> Vec<EngineDevice> {
    text.lines()
        .filter_map(|line| {
            let line = line.trim();
            let (id, rest) = line.split_once(": ")?;
            if id.is_empty() || id.contains(' ') {
                return None;
            }
            let open = rest.rfind(" (")?;
            let name = rest[..open].trim();
            let inner = rest[open + 2..].strip_suffix(')')?;
            let (total, free) = inner.split_once(", ")?;
            let mem = total.strip_suffix(" MiB")?.trim().parse().ok()?;
            let free = free.strip_suffix(" MiB free")?.trim().parse().ok()?;
            Some(EngineDevice {
                id: id.to_string(),
                name: name.to_string(),
                mem,
                free,
            })
        })
        .collect()
}

#[cfg(feature = "tauri")]
async fn run(exe: &std::path::Path, arg: &str) -> Result<(bool, String), String> {
    let mut cmd = tokio::process::Command::new(exe);
    cmd.arg(arg);
    super::worker::pin_cwd(&mut cmd, exe);
    cmd.stdin(std::process::Stdio::null());
    cmd.stdout(std::process::Stdio::piped());
    cmd.stderr(std::process::Stdio::piped());
    // A driver that hangs while probing must not keep the process alive.
    cmd.kill_on_drop(true);
    jan_utils::system::setup_windows_process_flags(&mut cmd);
    let out = tokio::time::timeout(std::time::Duration::from_secs(30), cmd.output())
        .await
        .map_err(|_| format!("{arg} did not finish within 30 seconds"))?
        .map_err(|e| format!("could not run it: {e}"))?;
    let mut text = String::from_utf8_lossy(&out.stdout).into_owned();
    text.push('\n');
    text.push_str(&String::from_utf8_lossy(&out.stderr));
    Ok((out.status.success(), text))
}

/// Last non-empty line, for an error that names what the program said.
#[cfg(feature = "tauri")]
fn last_line(text: &str) -> &str {
    text.lines()
        .map(str::trim)
        .rev()
        .find(|l| !l.is_empty())
        .unwrap_or("")
}

#[cfg(feature = "tauri")]
#[tauri::command]
pub async fn check_custom_server(
    state: tauri::State<'_, std::sync::Arc<crate::state::LlamacppState>>,
    path: String,
) -> Result<CustomServerCheck, String> {
    let exe = state
        .custom_exe
        .authorize(std::path::Path::new(path.trim()))
        .await?;
    let (ok, text) = run(&exe, "--version").await?;
    let (build_number, commit, built_with) = parse_version(&text);
    if build_number.is_none() {
        let said = last_line(&text);
        return Err(if ok || said.is_empty() {
            "This file did not report a llama.cpp version. Choose a llama-server binary."
                .to_string()
        } else {
            format!("This file did not report a llama.cpp version: {said}")
        });
    }
    let (devices, devices_error) = match run(&exe, "--list-devices").await {
        Ok((true, text)) => (parse_device_lines(&text), None),
        Ok((false, text)) => (Vec::new(), Some(last_line(&text).to_string())),
        Err(e) => (Vec::new(), Some(e)),
    };
    Ok(CustomServerCheck {
        path: super::custom_exe::display_path(&exe),
        build_number,
        commit,
        built_with,
        devices,
        devices_error,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn reads_the_version_and_build_lines() {
        let text = "ggml_cuda_init: found 1 ROCm devices\nversion: 12921 (08dc1cea9)\nbuilt with Clang 19.0.0 for x86_64-pc-linux-gnu\n";
        let (b, c, w) = parse_version(text);
        assert_eq!(b, Some(12921));
        assert_eq!(c.as_deref(), Some("08dc1cea9"));
        assert_eq!(w.as_deref(), Some("Clang 19.0.0 for x86_64-pc-linux-gnu"));
    }

    #[test]
    fn a_program_that_is_not_llama_server_has_no_version() {
        assert_eq!(parse_version("usage: foo [options]\n"), (None, None, None));
    }

    #[test]
    fn reads_stock_list_devices_output() {
        let text = "ggml_vulkan: Found 1 Vulkan devices:\nAvailable devices:\n  ROCm0: AMD Radeon RX 7900 XTX (24560 MiB, 24000 MiB free)\n  Vulkan0: AMD Radeon (TM) Graphics (512 MiB, 400 MiB free)\n";
        let d = parse_device_lines(text);
        assert_eq!(d.len(), 2);
        assert_eq!(d[0].id, "ROCm0");
        assert_eq!(d[0].name, "AMD Radeon RX 7900 XTX");
        assert_eq!((d[0].mem, d[0].free), (24560, 24000));
        assert_eq!(d[1].name, "AMD Radeon (TM) Graphics");
    }

    #[test]
    fn a_cpu_only_build_lists_no_devices() {
        assert!(parse_device_lines("Available devices:\n").is_empty());
    }
}
