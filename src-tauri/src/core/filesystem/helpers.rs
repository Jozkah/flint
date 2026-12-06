use crate::core::app::commands::get_jan_data_folder_path;
use jan_utils::{normalize_file_path, normalize_path};
use std::path::{Path, PathBuf};
use super::grants::{ReadGrants, DENIED_PREFIX};
use tauri::{Manager, Runtime};

pub fn resolve_path<R: Runtime>(app_handle: tauri::AppHandle<R>, path: &str) -> PathBuf {
    let path = if path.starts_with("file:/") || path.starts_with("file:\\") {
        let normalized = normalize_file_path(path);
        let relative_normalized = normalized
            .trim_start_matches(std::path::MAIN_SEPARATOR)
            .trim_start_matches('/')
            .trim_start_matches('\\');
        get_jan_data_folder_path(app_handle).join(relative_normalized)
    } else {
        PathBuf::from(path)
    };

    if path.starts_with("http://") || path.starts_with("https://") {
        path
    } else {
        path.canonicalize().unwrap_or(path)
    }
}

/// True when `path` passes through a credential or browser-profile location.
/// One shared policy with the `asset:` grants and RAG parsing: see
/// `jan_utils::path_policy`. Checked inside every read grant as well.
pub fn is_sensitive_read_path(path: &Path) -> bool {
    jan_utils::path_policy::is_sensitive_path(path)
}

pub(crate) fn is_file_uri(path: &str) -> bool {
    path.starts_with("file:/") || path.starts_with("file:\\")
}

/// Resolve a path for a renderer-initiated read (`exists_sync`, `file_stat`,
/// `read_file_sync`, `readdir_sync`).
///
/// `file:` URIs and relative paths are data-folder paths and must stay inside
/// it. An absolute path must pass [`ReadGrants::allows`]: the data folder, a
/// path the user picked in a dialog, or an ordinary home file. A refusal
/// starts with [`DENIED_PREFIX`] and reads the same whether or not the path
/// exists.
pub fn resolve_read_path(
    jan_data_folder: &Path,
    path: &str,
    grants: &ReadGrants,
) -> Result<PathBuf, String> {
    let denied = || format!("{DENIED_PREFIX}: {path} is not readable");
    let canonical_data = canonical_scope_path(jan_data_folder);
    let canonical = if is_file_uri(path) || !Path::new(path).is_absolute() {
        resolve_path_within_jan_data_folder(jan_data_folder, path)
            .map(|(_, resolved)| resolved)
            .map_err(|_| denied())?
    } else {
        canonical_scope_path(Path::new(path))
    };
    if !grants.allows(&canonical, &canonical_data) {
        return Err(denied());
    }
    Ok(canonical)
}

/// [`resolve_read_path`] against the app's data folder and managed grants.
/// Without managed grants nothing outside the data folder is readable.
pub fn resolve_app_read_path<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
    path: &str,
) -> Result<PathBuf, String> {
    let data = get_jan_data_folder_path(app_handle.clone());
    match app_handle.try_state::<ReadGrants>() {
        Some(grants) => resolve_read_path(&data, path, &grants),
        None => resolve_read_path(&data, path, &ReadGrants::default()),
    }
}

/// The form read grants compare in: symlinks and junctions resolved, the
/// Windows verbatim prefix stripped, `.` and `..` folded. A missing tail is
/// kept lexically under its nearest existing ancestor.
pub fn canonical_scope_path(path: &Path) -> PathBuf {
    normalize_scope_path(canonicalize_for_scope(path))
}

fn resolve_path_input(path: &str, jan_data_folder: &Path) -> PathBuf {
    if path.starts_with("file:/") || path.starts_with("file:\\") {
        let normalized = normalize_file_path(path);
        let relative_normalized = normalized
            .trim_start_matches(std::path::MAIN_SEPARATOR)
            .trim_start_matches('/')
            .trim_start_matches('\\');
        jan_data_folder.join(relative_normalized)
    } else {
        PathBuf::from(path)
    }
}

fn canonicalize_for_scope(path: &Path) -> PathBuf {
    if let Ok(canonical) = path.canonicalize() {
        return canonical;
    }

    let normalized = normalize_path(path);
    let mut current = normalized.clone();

    while !current.exists() {
        let Some(parent) = current.parent() else {
            return normalized;
        };
        current = parent.to_path_buf();
    }

    let Ok(canonical_parent) = current.canonicalize() else {
        return normalized;
    };

    let suffix = normalized
        .strip_prefix(&current)
        .map(|value| value.to_path_buf())
        .unwrap_or_default();

    normalize_path(&canonical_parent.join(suffix))
}

fn normalize_scope_path(path: PathBuf) -> PathBuf {
    #[cfg(windows)]
    {
        let path_str = path.to_string_lossy();
        if let Some(rest) = path_str.strip_prefix(r"\\?\UNC\") {
            return normalize_path(Path::new(&format!(r"\\{rest}")));
        }
        if let Some(stripped) = path_str.strip_prefix(r"\\?\") {
            return normalize_path(Path::new(stripped));
        }
    }

    normalize_path(&path)
}

pub fn resolve_path_within_jan_data_folder(
    jan_data_folder: &Path,
    path: &str,
) -> Result<(PathBuf, PathBuf), String> {
    let canonical_data = normalize_scope_path(canonicalize_for_scope(jan_data_folder));
    let input_path = resolve_path_input(path, jan_data_folder);
    let resolved_path = if input_path.is_absolute() {
        normalize_path(&input_path)
    } else {
        normalize_path(&canonical_data.join(input_path))
    };
    let canonical_path = normalize_scope_path(canonicalize_for_scope(&resolved_path));

    if !canonical_path.starts_with(&canonical_data) {
        return Err(format!(
            "Path {} is outside of Flint data folder {}",
            canonical_path.display(),
            canonical_data.display()
        ));
    }

    Ok((canonical_data, canonical_path))
}

pub fn resolve_app_path_within_jan_data_folder<R: Runtime>(
    app_handle: tauri::AppHandle<R>,
    path: &str,
) -> Result<(PathBuf, PathBuf), String> {
    let jan_data_folder = get_jan_data_folder_path(app_handle);
    resolve_path_within_jan_data_folder(&jan_data_folder, path)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::fs;
    use tempfile::TempDir;

    #[test]
    fn sensitive_read_paths_are_flagged() {
        assert!(is_sensitive_read_path(Path::new("/home/u/.ssh/id_rsa")));
        assert!(is_sensitive_read_path(Path::new(
            "C:/Users/u/AppData/Local/Google/Chrome/User Data/Default/Login Data"
        )));
        assert!(is_sensitive_read_path(Path::new("/d/Flint/provider_secrets.json")));
        assert!(!is_sensitive_read_path(Path::new("/home/u/models/a.gguf")));
    }

    #[test]
    fn relative_path_resolves_inside_data_folder() {
        let tmp = TempDir::new().unwrap();
        let data = tmp.path().to_path_buf();
        fs::create_dir_all(data.join("threads")).unwrap();

        let (root, resolved) =
            resolve_path_within_jan_data_folder(&data, "threads").expect("resolves");
        assert!(resolved.starts_with(&root));
        assert!(resolved.ends_with("threads"));
    }

    #[test]
    fn file_uri_resolves_relative_to_data_folder() {
        let tmp = TempDir::new().unwrap();
        let data = tmp.path().to_path_buf();
        fs::create_dir_all(data.join("models")).unwrap();
        fs::write(data.join("models/info.json"), "{}").unwrap();

        let (root, resolved) =
            resolve_path_within_jan_data_folder(&data, "file://models/info.json")
                .expect("resolves");
        assert!(resolved.starts_with(&root));
        assert!(resolved.ends_with("info.json"));
    }

    #[test]
    fn rejects_parent_traversal_escaping_data_folder() {
        let tmp = TempDir::new().unwrap();
        let data = tmp.path().join("data");
        let outside = tmp.path().join("outside");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "x").unwrap();

        let result = resolve_path_within_jan_data_folder(&data, "../outside/secret.txt");
        assert!(
            result.is_err(),
            "expected escape to be rejected, got {result:?}"
        );
    }

    #[test]
    fn absolute_path_inside_data_folder_is_allowed() {
        let tmp = TempDir::new().unwrap();
        let data = tmp.path().to_path_buf();
        let inner = data.join("sub");
        fs::create_dir_all(&inner).unwrap();
        let absolute = inner.to_string_lossy().to_string();

        let (root, resolved) =
            resolve_path_within_jan_data_folder(&data, &absolute).expect("resolves");
        assert!(resolved.starts_with(&root));
    }

    #[test]
    fn absolute_path_outside_data_folder_is_rejected() {
        let tmp = TempDir::new().unwrap();
        let data = tmp.path().join("data");
        let elsewhere = tmp.path().join("elsewhere");
        fs::create_dir_all(&data).unwrap();
        fs::create_dir_all(&elsewhere).unwrap();

        let result = resolve_path_within_jan_data_folder(&data, &elsewhere.to_string_lossy());
        assert!(result.is_err());
    }

    /// janhq/jan#8374 intake evidence. Models kept on another drive through a
    /// junction under `<data>/llamacpp/models` -- a common way to move large
    /// GGUFs -- resolve outside the data folder, so `read_yaml` refuses every
    /// such `model.yml` and the llama.cpp extension's `list()` skips the model
    /// with only a warning: the files are intact and the model is gone from the
    /// UI. This pins the mechanism; whether to trust links inside the data
    /// folder is a security decision recorded in the ledger, not made here.
    #[cfg(windows)]
    #[test]
    fn a_model_behind_a_junction_resolves_outside_the_data_folder() {
        let tmp = TempDir::new().unwrap();
        let data = tmp.path().join("data");
        let other_drive = tmp.path().join("other-drive-models");
        fs::create_dir_all(data.join("llamacpp")).unwrap();
        fs::create_dir_all(other_drive.join("org").join("model")).unwrap();
        fs::write(other_drive.join("org").join("model").join("model.yml"), "model_path: x.gguf\n")
            .unwrap();
        let link = data.join("llamacpp").join("models");
        // A directory junction needs no elevation, unlike a symlink.
        let made = std::process::Command::new("cmd")
            .args(["/C", "mklink", "/J"])
            .arg(&link)
            .arg(&other_drive)
            .output()
            .unwrap();
        assert!(made.status.success(), "mklink /J failed: {made:?}");

        let lexical = link.join("org").join("model").join("model.yml");
        assert!(lexical.is_file(), "the model is on disk through the junction");
        let result = resolve_path_within_jan_data_folder(&data, &lexical.to_string_lossy());
        assert!(
            result.as_ref().is_err_and(|e| e.contains("outside of Flint data folder")),
            "{result:?}"
        );
        // Remove the junction itself, never what it points at.
        fs::remove_dir(&link).unwrap();
        assert!(other_drive.join("org").join("model").join("model.yml").is_file());
    }

    #[test]
    fn resolves_nonexistent_child_paths_under_data_folder() {
        // Used when creating new files; canonicalize must not fail.
        let tmp = TempDir::new().unwrap();
        let data = tmp.path().to_path_buf();

        let (root, resolved) = resolve_path_within_jan_data_folder(&data, "new/nested/file.txt")
            .expect("resolves nonexistent child");
        assert!(resolved.starts_with(&root));
        assert!(resolved.ends_with("file.txt"));
    }
}
