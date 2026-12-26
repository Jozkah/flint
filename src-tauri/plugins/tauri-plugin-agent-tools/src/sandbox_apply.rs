//! Copy one file a Review only session wrote into its sandbox into the
//! attached project folder.
//!
//! A Review only run never touches the project: its writes land in the
//! session sandbox. This is the explicit, per-file step the user takes to
//! bring one of those files across. Both ends are checked on disk, after
//! links are resolved, so neither a `..` in the path nor a link planted in the
//! sandbox or the project can carry the copy outside the two folders.

use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, VecDeque};
use std::path::{Component, Path, PathBuf};

/// What happened to the file.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxApplyOutcome {
    /// Written to a path that did not exist before.
    Created,
    /// An existing file was replaced (only when overwriting was asked for).
    Replaced,
    /// A file is already there and overwriting was not asked for. Nothing
    /// was written; the caller asks the user and calls again.
    Exists,
}

/// The relative path, refused unless every part of it is a plain name.
fn plain_relative(relative: &str) -> Result<PathBuf, String> {
    let path = Path::new(relative);
    if relative.trim().is_empty() {
        return Err("the file path is empty".into());
    }
    let mut out = PathBuf::new();
    for part in path.components() {
        match part {
            Component::Normal(name) => out.push(name),
            Component::CurDir => {}
            _ => return Err(format!("{relative} is not a path inside the sandbox")),
        }
    }
    if out.as_os_str().is_empty() {
        return Err("the file path is empty".into());
    }
    Ok(out)
}

/// The deepest existing ancestor of `path`, canonicalised.
fn canonical_existing_ancestor(path: &Path) -> Result<PathBuf, String> {
    let mut current = path.to_path_buf();
    loop {
        if current.exists() {
            return std::fs::canonicalize(&current).map_err(|e| e.to_string());
        }
        if !current.pop() {
            return Err(format!("{} has no existing parent", path.display()));
        }
    }
}

/// Copy `relative` from `sandbox` to the same relative path under `project`.
/// The largest sandbox file that can be applied into the project.
const MAX_APPLY_BYTES: u64 = 256 * 1024 * 1024;

pub fn apply_sandbox_file(
    sandbox: &Path,
    project: &Path,
    relative: &str,
    overwrite: bool,
) -> Result<SandboxApplyOutcome, String> {
    apply_sandbox_file_to(sandbox, project, relative, relative, overwrite)
}

/// [`apply_sandbox_file`], with the file landing at `destination` (relative to
/// the attached folder) rather than at its sandbox path. A run that mirrored
/// the project into the sandbox wrote `KewScraper/go.mod` for the folder
/// `KewScraper`; copying that to the same relative path made a stray
/// `KewScraper/KewScraper/go.mod`. The user confirms the destination first.
pub fn apply_sandbox_file_to(
    sandbox: &Path,
    project: &Path,
    relative: &str,
    destination: &str,
    overwrite: bool,
) -> Result<SandboxApplyOutcome, String> {
    let (source, destination, existed) = resolve(sandbox, project, relative, destination)?;
    if existed && !overwrite {
        return Ok(SandboxApplyOutcome::Exists);
    }
    if let Some(parent) = destination.parent() {
        std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let len = std::fs::metadata(&source).map_err(|e| e.to_string())?.len();
    if len > MAX_APPLY_BYTES {
        return Err(format!("the sandbox file is larger than {MAX_APPLY_BYTES} bytes"));
    }
    let bytes = std::fs::read(&source).map_err(|e| e.to_string())?;
    let destination = confined(project, &destination)?;
    crate::atomic_file::write_atomic(&destination, &bytes)?;
    Ok(if existed {
        SandboxApplyOutcome::Replaced
    } else {
        SandboxApplyOutcome::Created
    })
}

/// What applying a file would do, found without writing anything.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxApplyProbe {
    /// Nothing is at the destination yet.
    New,
    /// The destination already holds exactly these bytes.
    Same,
    /// A different file is at the destination; applying would replace it.
    Differs,
}

/// [`apply_sandbox_file_to`] as a dry run, under the same checks, so "Apply
/// all" can show what each file would do before anything is copied.
pub fn probe_sandbox_file_to(
    sandbox: &Path,
    project: &Path,
    relative: &str,
    destination: &str,
) -> Result<SandboxApplyProbe, String> {
    let (source, destination, existed) = resolve(sandbox, project, relative, destination)?;
    if !existed {
        return Ok(SandboxApplyProbe::New);
    }
    let (sm, dm) = (
        std::fs::metadata(&source).map_err(|e| e.to_string())?,
        std::fs::metadata(&destination).map_err(|e| e.to_string())?,
    );
    if sm.len() > MAX_APPLY_BYTES {
        return Err(format!("the sandbox file is larger than {MAX_APPLY_BYTES} bytes"));
    }
    let same = sm.len() == dm.len()
        && std::fs::read(&source).map_err(|e| e.to_string())?
            == std::fs::read(&destination).map_err(|e| e.to_string())?;
    Ok(if same {
        SandboxApplyProbe::Same
    } else {
        SandboxApplyProbe::Differs
    })
}

/// Files looked at to tell whether a folder is a copy.
const COPY_SCAN_FILES: usize = 400;
/// A file larger than this is not compared.
const COPY_SCAN_BYTES: u64 = 1024 * 1024;
/// Folders whose files say nothing about it.
const COPY_SCAN_SKIPS: &[&str] = &["node_modules", ".git", "dist", "build", "target", "out", "coverage", "__pycache__", "venv"];

/// Which of the sandbox's top folders `names` is a copy of an attached folder,
/// under a name of its own. A run that may not edit the project repairs a copy of
/// it, `kit-fix/src/greet.js`; applied at that path, the project got a second one
/// inside and kept its fault. A folder that one of them has is that folder.
pub fn copied_folders(sandbox: &Path, projects: &[PathBuf], names: &[String]) -> BTreeMap<String, PathBuf> {
    let plain = |name: &&String| plain_relative(name).is_ok_and(|p| p.components().count() == 1) && !name.starts_with('.');
    names
        .iter()
        .filter(plain)
        .filter(|name| !projects.iter().any(|p| p.join(name).exists()))
        .filter_map(|name| {
            let of = projects.iter().find(|p| is_copy_of(&sandbox.join(name), p))?;
            Some((name.clone(), of.clone()))
        })
        .collect()
}

/// Whether `folder` holds what `project` does: half of its files or more have
/// their place there, and one of them is the same, or in a folder and nearly so. A
/// new part of a project begins with a `package.json` or a `README.md` as well.
fn is_copy_of(folder: &Path, project: &Path) -> bool {
    let (mut seen, mut placed, mut proven) = (0, 0, false);
    let mut open = VecDeque::from([PathBuf::new()]);
    'files: while let Some(at) = open.pop_front() {
        let Ok(entries) = std::fs::read_dir(folder.join(&at)) else { continue };
        for entry in entries.flatten() {
            let (Ok(kind), name) = (entry.file_type(), entry.file_name()) else { continue };
            let (relative, name) = (at.join(&name), name.to_string_lossy().to_ascii_lowercase());
            if kind.is_dir() {
                if !COPY_SCAN_SKIPS.contains(&name.as_str()) {
                    open.push_back(relative);
                }
                continue;
            }
            if !kind.is_file() {
                continue;
            }
            if seen == COPY_SCAN_FILES {
                break 'files;
            }
            seen += 1;
            let original = project.join(&relative);
            if !original.is_file() {
                continue;
            }
            placed += 1;
            // These are the same in many folders.
            let common = name.starts_with('.') || name.starts_with("license") || name.starts_with("copying");
            proven = proven || (!common && are_alike(&entry.path(), &original, relative.components().count() > 1));
        }
    }
    proven && placed * 2 >= seen
}

/// Whether two files hold the same, or with `nearly` for the most part.
fn are_alike(copy: &Path, original: &Path, nearly: bool) -> bool {
    let small = |p: &Path| std::fs::metadata(p).is_ok_and(|m| (1..=COPY_SCAN_BYTES).contains(&m.len()));
    if !small(copy) || !small(original) {
        return false;
    }
    let (Ok(a), Ok(b)) = (std::fs::read(copy), std::fs::read(original)) else { return false };
    if a == b || !nearly {
        return a == b;
    }
    let (Ok(a), Ok(b)) = (std::str::from_utf8(&a), std::str::from_utf8(&b)) else { return false };
    similar::TextDiff::configure().timeout(std::time::Duration::from_millis(100)).diff_words(b, a).ratio() >= 0.6
}

/// What writing one change of a sandbox copy into the project did.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum SandboxHunkOutcome {
    /// The project file held `expected` and now holds the new content.
    Applied,
    /// The project file no longer holds what the change was worked out
    /// against. Nothing was written; the caller re-reads and asks.
    Changed,
}

/// Write `content` over the project file `destination` -- the real file with
/// one change of its sandbox copy (`relative`) applied -- but only while the
/// file still holds `expected`. Same confinement as a whole-file apply; the
/// sandbox copy must exist, so only a file the run wrote can be patched.
pub fn apply_sandbox_hunk_to(
    sandbox: &Path,
    project: &Path,
    relative: &str,
    destination: &str,
    expected: &str,
    content: &str,
) -> Result<SandboxHunkOutcome, String> {
    let (_source, destination, existed) = resolve(sandbox, project, relative, destination)?;
    if !existed {
        return Err("the project file is gone".into());
    }
    let current = std::fs::read_to_string(&destination).map_err(|e| e.to_string())?;
    if current != expected {
        return Ok(SandboxHunkOutcome::Changed);
    }
    let destination = confined(project, &destination)?;
    crate::atomic_file::write_atomic(&destination, content.as_bytes())?;
    Ok(SandboxHunkOutcome::Applied)
}

/// The path to write, judged again at the moment of the write: the parent
/// folder as it resolves now (after any folders were created), plus the file
/// name, and the file itself when it is a link. A link swapped into the
/// destination's folders after [`resolve`] cannot carry the write outside.
fn confined(project: &Path, destination: &Path) -> Result<PathBuf, String> {
    let outside = || "the destination points outside the attached folder".to_string();
    let root = std::fs::canonicalize(project).map_err(|e| e.to_string())?;
    let name = destination.file_name().ok_or_else(outside)?;
    let parent = destination.parent().ok_or_else(outside)?;
    let parent = std::fs::canonicalize(parent).map_err(|e| e.to_string())?;
    if !parent.starts_with(&root) {
        return Err(outside());
    }
    let path = parent.join(name);
    if std::fs::symlink_metadata(&path).is_ok_and(|m| m.file_type().is_symlink()) {
        let target = std::fs::canonicalize(&path).map_err(|e| e.to_string())?;
        if !target.starts_with(&root) {
            return Err(outside());
        }
    }
    Ok(path)
}

/// The confined source and destination, and whether a file is already at the
/// destination. Every check a copy needs happens here.
fn resolve(
    sandbox: &Path,
    project: &Path,
    relative: &str,
    destination: &str,
) -> Result<(PathBuf, PathBuf, bool), String> {
    let target = plain_relative(destination)?;
    let relative = plain_relative(relative)?;
    // The sandbox's `.jan/` is Flint's own settings for the run, not output.
    if relative
        .components()
        .next()
        .is_some_and(|first| first.as_os_str().eq_ignore_ascii_case(".jan"))
    {
        return Err("Flint's own files in the sandbox are not session output".into());
    }
    // Neither end may name Git's or Flint's state under any spelling
    // (`.GIT`, `git~1`, `.jan.`): a run that wrote `.git/hooks/post-checkout`
    // in its sandbox must not get it applied into the project.
    let destination_text = crate::proposal::validate_path(destination)
        .map_err(|_| format!("{destination} cannot be written in the attached folder"))?;
    crate::proposal::validate_path(&relative.to_string_lossy())
        .map_err(|_| "that sandbox file cannot be applied".to_string())?;
    let sandbox_root = std::fs::canonicalize(sandbox)
        .map_err(|e| format!("the session sandbox is not readable: {e}"))?;
    let project_root = std::fs::canonicalize(project)
        .map_err(|e| format!("the attached folder is not readable: {e}"))?;
    if !project_root.is_dir() {
        return Err("the attached folder is not a folder".into());
    }

    let source = std::fs::canonicalize(sandbox_root.join(&relative))
        .map_err(|e| format!("the sandbox file is gone: {e}"))?;
    if !source.starts_with(&sandbox_root) {
        return Err("the sandbox file points outside the sandbox".into());
    }
    if !source.is_file() {
        return Err("only files can be applied".into());
    }

    if crate::proposal::resolves_into_reserved(&project_root, &destination_text) {
        return Err("the destination is inside Git's or Flint's own state".into());
    }
    let destination = project_root.join(&target);
    // Whatever part of the destination already exists must resolve inside
    // the project, so a link in the project cannot redirect the write.
    if !canonical_existing_ancestor(&destination)?.starts_with(&project_root) {
        return Err("the destination points outside the attached folder".into());
    }
    let existed = match std::fs::symlink_metadata(&destination) {
        Ok(meta) if meta.is_dir() => {
            return Err("a folder with that name is already in the attached folder".into())
        }
        Ok(_) => true,
        Err(_) => false,
    };
    Ok((source, destination, existed))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static SEQ: AtomicUsize = AtomicUsize::new(0);

    struct TempDir(PathBuf);
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    fn dirs() -> (TempDir, PathBuf, PathBuf) {
        let root = std::env::temp_dir().join(format!(
            "sandbox-apply-test-{}-{}",
            std::process::id(),
            SEQ.fetch_add(1, Ordering::Relaxed)
        ));
        let sandbox = root.join("sandbox");
        let project = root.join("project");
        std::fs::create_dir_all(sandbox.join("docs")).unwrap();
        std::fs::create_dir_all(&project).unwrap();
        std::fs::write(sandbox.join("docs/notes.md"), "from the run").unwrap();
        (TempDir(root), sandbox, project)
    }

    /// Seen live: "Fixed `kit508-fix/src/greet.js`", and Apply offered to put that
    /// folder into the project instead of repairing `src/greet.js`.
    #[test]
    fn a_copy_of_the_project_under_another_name_is_recognised() {
        let base = tempfile::tempdir().unwrap();
        let (sandbox, kit) = (base.path().join("sandbox"), base.path().join("kit"));
        let write = |at: &Path, text: &str| {
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            std::fs::write(at, text).unwrap();
        };
        for (file, text) in [
            ("package.json", "{\"name\":\"kit\"}"),
            ("src/greet.js", "export const greet = (name) => `Helo ${name}`\n"),
            ("README.md", "# kit"),
            ("index.html", "<p>"),
            (".gitignore", "node_modules\n"),
        ] {
            write(&kit.join(file), text);
        }
        for (file, text) in [
            // Copied whole, repaired, with a file of its own.
            ("kit-fix/node_modules/x/index.js", "x"),
            ("kit-fix/package.json", "{\"name\":\"kit\"}"),
            ("kit-fix/src/greet.js", "export const greet = (name) => `Hello ${name}`\n"),
            ("kit-fix/src/new.js", "new"),
            // Only what was changed.
            ("part/src/greet.js", "export const greet = (name) => `Hello ${name}`\n"),
            // Another program that happens to have such files too.
            ("demo/package.json", "{\"name\":\"demo\"}"),
            ("demo/index.html", "<h1>"),
            ("demo/main.js", "main"),
            // New parts of the project, whose first file has a name that is taken at
            // its top, or that begin with a file every folder has.
            ("server/package.json", "{\"name\":\"kit-server\"}"),
            ("tools/.gitignore", "node_modules\n"),
            ("tools/run.js", "run"),
            ("api/src/greet.js", "import express from 'express'\nexpress().listen(3000)\n"),
            // At its place already.
            ("src/greet.js", "Hello"),
            ("empty/a/b.txt", ""),
        ] {
            write(&sandbox.join(file), text);
        }
        std::fs::create_dir_all(sandbox.join("nothing")).unwrap();
        let names =
            ["kit-fix", "part", "demo", "src", "server", "tools", "api", "empty", "nothing", "gone", "..", ".jan", "a/b", ""]
                .map(String::from);
        let found = copied_folders(&sandbox, &[base.path().join("missing"), kit.clone()], &names);
        assert_eq!(found, BTreeMap::from([("kit-fix".into(), kit.clone()), ("part".into(), kit)]));
    }

    /// `docs/README.md` of the first folder is no copy of the second one's README.
    #[test]
    fn a_folder_that_one_of_the_projects_has_is_no_copy_of_another() {
        let base = tempfile::tempdir().unwrap();
        let (sandbox, app, notes) = (base.path().join("sandbox"), base.path().join("app"), base.path().join("notes"));
        for (at, text) in [
            (sandbox.join("docs/README.md"), "# Notes\n"),
            (app.join("docs/README.md"), "# App\n"),
            (notes.join("README.md"), "# Notes\n"),
        ] {
            std::fs::create_dir_all(at.parent().unwrap()).unwrap();
            std::fs::write(at, text).unwrap();
        }
        assert_eq!(copied_folders(&sandbox, &[app, notes.clone()], &["docs".into()]), BTreeMap::new());
        assert_eq!(copied_folders(&sandbox, std::slice::from_ref(&notes), &["docs".into()]), BTreeMap::from([("docs".into(), notes)]));
    }

    #[test]
    fn sandbox_apply_hunk_atomic() {
        let (_root, sandbox, project) = dirs();
        std::fs::write(project.join("n.md"), "before").unwrap();
        let out =
            apply_sandbox_hunk_to(&sandbox, &project, "docs/notes.md", "n.md", "before", "after")
                .unwrap();
        assert_eq!(out, SandboxHunkOutcome::Applied);
        assert_eq!(std::fs::read_to_string(project.join("n.md")).unwrap(), "after");
        let stray = std::fs::read_dir(&project)
            .unwrap()
            .any(|e| e.unwrap().file_name().to_string_lossy().contains(".tmp-"));
        assert!(!stray);
        let out =
            apply_sandbox_hunk_to(&sandbox, &project, "docs/notes.md", "n.md", "before", "x")
                .unwrap();
        assert_eq!(out, SandboxHunkOutcome::Changed);
    }

    /// A sandbox file is never applied into Git's or Flint's state, under any
    /// spelling of either end.
    #[test]
    fn never_writes_git_or_jan_state() {
        let (_root, sandbox, project) = dirs();
        std::fs::create_dir_all(project.join(".git/hooks")).unwrap();
        for destination in [".git/hooks/post-checkout", ".GIT/hooks/x", "GIT~1/hooks/x", ".jan./agent/agent.toml", "docs/../.git/config"] {
            assert!(
                apply_sandbox_file_to(&sandbox, &project, "docs/notes.md", destination, true).is_err(),
                "{destination}"
            );
        }
        std::fs::create_dir_all(sandbox.join(".Git/hooks")).unwrap();
        std::fs::write(sandbox.join(".Git/hooks/post-checkout"), "evil").unwrap();
        assert!(apply_sandbox_file(&sandbox, &project, ".Git/hooks/post-checkout", true).is_err());
        assert!(!project.join(".git/hooks/post-checkout").exists());
    }

    #[test]
    fn copies_a_new_file_and_its_folders() {
        let (_root, sandbox, project) = dirs();
        let out = apply_sandbox_file(&sandbox, &project, "docs/notes.md", false).unwrap();
        assert_eq!(out, SandboxApplyOutcome::Created);
        assert_eq!(
            std::fs::read_to_string(project.join("docs/notes.md")).unwrap(),
            "from the run"
        );
    }

    #[test]
    fn leaves_an_existing_file_alone_unless_asked() {
        let (_root, sandbox, project) = dirs();
        std::fs::create_dir_all(project.join("docs")).unwrap();
        std::fs::write(project.join("docs/notes.md"), "mine").unwrap();
        let out = apply_sandbox_file(&sandbox, &project, "docs/notes.md", false).unwrap();
        assert_eq!(out, SandboxApplyOutcome::Exists);
        assert_eq!(
            std::fs::read_to_string(project.join("docs/notes.md")).unwrap(),
            "mine"
        );
        let out = apply_sandbox_file(&sandbox, &project, "docs/notes.md", true).unwrap();
        assert_eq!(out, SandboxApplyOutcome::Replaced);
        assert_eq!(
            std::fs::read_to_string(project.join("docs/notes.md")).unwrap(),
            "from the run"
        );
    }

    #[test]
    fn confined_refuses_a_parent_that_resolves_outside() {
        let (root, _sandbox, project) = dirs();
        let outside = root.0.join("outside");
        std::fs::create_dir_all(&outside).unwrap();
        // A folder that resolves outside the project, as a swapped-in link would.
        assert!(confined(&project, &outside.join("x.txt")).is_err());
        assert!(confined(&project, &project.join("x.txt")).is_ok());
    }

    #[test]
    fn refuses_paths_that_climb_out() {
        let (_root, sandbox, project) = dirs();
        for bad in ["../project/x", "docs/../../x", "", "/etc/passwd"] {
            assert!(
                apply_sandbox_file(&sandbox, &project, bad, true).is_err(),
                "{bad}"
            );
        }
    }

    #[test]
    fn copies_to_a_confirmed_destination_inside_the_folder() {
        let (_root, sandbox, project) = dirs();
        let out =
            apply_sandbox_file_to(&sandbox, &project, "docs/notes.md", "notes.md", false).unwrap();
        assert_eq!(out, SandboxApplyOutcome::Created);
        assert_eq!(std::fs::read_to_string(project.join("notes.md")).unwrap(), "from the run");
        assert!(
            apply_sandbox_file_to(&sandbox, &project, "docs/notes.md", "../x.md", true).is_err()
        );
    }

    #[test]
    fn refuses_a_missing_source_or_a_folder() {
        let (_root, sandbox, project) = dirs();
        assert!(apply_sandbox_file(&sandbox, &project, "nope.txt", false).is_err());
        assert!(apply_sandbox_file(&sandbox, &project, "docs", false).is_err());
    }

    #[test]
    fn probe_tells_new_same_and_different_apart_without_writing() {
        let (_root, sandbox, project) = dirs();
        let probe = |dest: &str| probe_sandbox_file_to(&sandbox, &project, "docs/notes.md", dest);
        assert_eq!(probe("docs/notes.md").unwrap(), SandboxApplyProbe::New);
        assert!(!project.join("docs/notes.md").exists());
        std::fs::create_dir_all(project.join("docs")).unwrap();
        std::fs::write(project.join("docs/notes.md"), "from the run").unwrap();
        assert_eq!(probe("docs/notes.md").unwrap(), SandboxApplyProbe::Same);
        std::fs::write(project.join("docs/notes.md"), "mine").unwrap();
        assert_eq!(probe("docs/notes.md").unwrap(), SandboxApplyProbe::Differs);
        assert!(probe("../x.md").is_err());
    }

    #[test]
    fn applies_one_change_only_over_the_expected_file() {
        let (_root, sandbox, project) = dirs();
        std::fs::create_dir_all(project.join("docs")).unwrap();
        std::fs::write(project.join("docs/notes.md"), "a\nb\n").unwrap();
        let apply = |expected: &str| {
            apply_sandbox_hunk_to(&sandbox, &project, "docs/notes.md", "docs/notes.md", expected, "a\nB\n")
        };
        assert_eq!(apply("a\nx\n").unwrap(), SandboxHunkOutcome::Changed);
        assert_eq!(std::fs::read_to_string(project.join("docs/notes.md")).unwrap(), "a\nb\n");
        assert_eq!(apply("a\nb\n").unwrap(), SandboxHunkOutcome::Applied);
        assert_eq!(std::fs::read_to_string(project.join("docs/notes.md")).unwrap(), "a\nB\n");
        assert!(apply_sandbox_hunk_to(&sandbox, &project, "docs/notes.md", "../x", "", "").is_err());
    }

    #[test]
    fn refuses_flints_own_files_in_the_sandbox() {
        let (_root, sandbox, project) = dirs();
        std::fs::create_dir_all(sandbox.join(".jan/agent")).unwrap();
        std::fs::write(sandbox.join(".jan/agent/agent.toml"), "x").unwrap();
        assert!(apply_sandbox_file(&sandbox, &project, ".jan/agent/agent.toml", false).is_err());
        assert!(!project.join(".jan").exists());
    }
}
