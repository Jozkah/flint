//! Hand a link or a file to the desktop's own launcher.
//!
//! The opener plugin starts `xdg-open` with the app's environment and throws
//! its output away. Inside an AppImage that environment points at the bundle's
//! libraries (and may put a bundled `xdg-open` first on `PATH`), so the browser
//! it starts can fail while the plugin still reports success: a click that does
//! nothing (AtomicBot-ai/Atomic-Chat#488). There the launcher is started here,
//! with the host's environment; everywhere else the plugin does it, as before.

use std::process::{Command, Stdio};

use tauri::{AppHandle, Runtime};
use tauri_plugin_opener::OpenerExt;

/// The schemes the opener plugin lets a link in the page open.
const LINK_SCHEMES: &[&str] = &["http", "https", "mailto", "tel"];

/// Open a url in the user's default application. `Ok` means a launcher was
/// started, not that a window appeared.
pub fn open_url<R: Runtime>(app: &AppHandle<R>, url: &str) -> Result<(), String> {
    if jan_process::appimage::appdir().is_some() {
        return start_launcher(&["xdg-open", "gio open"], url);
    }
    app.opener().open_url(url, None::<&str>).map_err(|e| e.to_string())
}

/// Open a file or folder in the user's default application.
pub fn open_path<R: Runtime>(app: &AppHandle<R>, path: &str) -> Result<(), String> {
    if jan_process::appimage::appdir().is_some() {
        return start_launcher(&["xdg-open", "gio open"], path);
    }
    app.opener().open_path(path, None::<&str>).map_err(|e| e.to_string())
}

/// The page's way to [`open_url`]. A link can be written by a model, so only
/// what the plugin's own command accepts is opened.
#[tauri::command]
pub async fn open_external_url<R: Runtime>(app: AppHandle<R>, url: String) -> Result<(), String> {
    open_url(&app, &checked_link(&url)?)
}

/// `url` as parsed, which always starts with its scheme and so can never be
/// read as a launcher option.
fn checked_link(url: &str) -> Result<String, String> {
    let parsed = url::Url::parse(url).map_err(|e| format!("not a valid url: {e}"))?;
    if !LINK_SCHEMES.contains(&parsed.scheme()) {
        return Err(format!("refusing to open a {}: link", parsed.scheme()));
    }
    Ok(parsed.to_string())
}

/// Start the first launcher that is installed, without waiting for it: some
/// `xdg-open` back ends run for as long as the browser does.
fn start_launcher(launchers: &[&str], target: &str) -> Result<(), String> {
    for launcher in launchers {
        let mut words = launcher.split(' ');
        let program = words.next().unwrap_or_default().to_string();
        let mut command = Command::new(&program);
        jan_process::HostProcessEnv::host_env(&mut command);
        command
            .args(words)
            .arg(target)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => continue,
            Err(e) => return Err(format!("{program} could not start: {e}")),
        };
        // Reaped, and a failure leaves a trace. Never the target: a sign-in
        // link carries a one-time code.
        std::thread::spawn(move || match child.wait() {
            Ok(status) if !status.success() => log::warn!("{program} could not open a link: {status}"),
            Ok(_) => {}
            Err(e) => log::warn!("lost track of {program}: {e}"),
        });
        return Ok(());
    }
    Err(format!("none of these is installed: {}", launchers.join(", ")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_links_the_plugin_would_open_are_opened() {
        for link in ["https://a.example/x?y=1&z=2", "http://a.example/", "mailto:a@b.example", "tel:+15550100"] {
            assert_eq!(checked_link(link).as_deref(), Ok(link));
        }
        for link in ["file:///etc/passwd", "javascript:alert(1)", "smb://host/x", "--help", "/etc/passwd", ""] {
            assert!(checked_link(link).is_err(), "{link}");
        }
    }

    #[test]
    fn a_missing_launcher_is_an_error_not_a_silent_success() {
        let error = start_launcher(&["flint-no-such-launcher", "flint-nor-this open"], "https://a.example/")
            .expect_err("nothing was started");
        assert!(error.contains("flint-no-such-launcher"), "{error}");
    }

    #[cfg(target_os = "linux")]
    #[test]
    fn the_next_launcher_is_used_when_the_first_is_missing() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let seen = dir.path().join("seen");
        let script = dir.path().join("launcher");
        std::fs::write(&script, format!("#!/bin/sh\necho \"$1 $2\" > '{}'\n", seen.display())).unwrap();
        std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
        let second = format!("{} open", script.display());
        start_launcher(&["flint-no-such-launcher", &second], "https://a.example/?b=1&c=2").unwrap();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !std::fs::read_to_string(&seen).is_ok_and(|s| s.ends_with('\n')) {
            assert!(std::time::Instant::now() < deadline, "the launcher never ran");
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
        assert_eq!(std::fs::read_to_string(&seen).unwrap(), "open https://a.example/?b=1&c=2\n");
    }
}
