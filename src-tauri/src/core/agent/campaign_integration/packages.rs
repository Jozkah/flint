//! The packages installed in the user's checkout, lent to a campaign's copy of
//! the project for as long as Flint runs a check there.
//!
//! A copy is a fresh checkout: what Git ignores is not in it, `node_modules`
//! above all, so a check of a project with packages could never pass there.
//! Installing them is no way out, since that runs what an agent may have put
//! into `package.json`.
//!
//! Each package is a link to the user's folder; the folder around the links is
//! the copy's own. An install that runs inside the check replaces or removes
//! links there and never reaches the user's packages. The stores of pnpm and
//! bun are not lent for the same reason: an install would clear them out.

use std::collections::BTreeSet;
use std::fs;
use std::path::{Path, PathBuf};

use serde_json::Value;

use crate::core::agent::worktree;

const PACKAGES: &str = "node_modules";

/// The `node_modules` folders made in the copy. They go when this is dropped.
pub(super) struct Lent(Vec<PathBuf>);

impl Drop for Lent {
    fn drop(&mut self) {
        for folder in &self.0 {
            let _ = fs::remove_dir_all(folder);
        }
    }
}

/// Lend `copy` what is installed in `checkout`, wherever the copy has a
/// `package.json` and no packages of its own.
pub(super) fn lend(checkout: &Path, copy: &Path) -> Lent {
    let mut lent = Lent(Vec::new());
    let (Ok(real_checkout), Ok(real_copy)) = (checkout.canonicalize(), copy.canonicalize()) else {
        return lent;
    };
    let lender = Lender { checkout: real_checkout, copy: real_copy };
    for folder in manifest_folders(copy) {
        let (from, to) = (checkout.join(&folder).join(PACKAGES), copy.join(&folder).join(PACKAGES));
        // A folder in the copy can be a link that leads out of it.
        let inside = copy.join(&folder).canonicalize().is_ok_and(|p| p.starts_with(&lender.copy));
        if inside && from.is_dir() && fs::create_dir(&to).is_ok() {
            lender.lend_entries(&from, &to);
            lent.0.push(to);
        }
    }
    lent
}

struct Lender {
    checkout: PathBuf,
    copy: PathBuf,
}

impl Lender {
    fn lend_entries(&self, from: &Path, to: &Path) {
        for entry in fs::read_dir(from).into_iter().flatten().flatten() {
            let (source, place) = (entry.path(), to.join(entry.file_name()));
            match entry.file_name().to_string_lossy().as_ref() {
                ".bin" => copy_programs(&source, &place),
                // yarn runs no script without it.
                ".yarn-state.yml" => {
                    let _ = fs::copy(&source, &place);
                }
                // The stores, and caches that tools write to.
                name if name.starts_with('.') => {}
                name if name.starts_with('@') => {
                    if fs::create_dir(&place).is_ok() {
                        self.lend_entries(&source, &place);
                    }
                }
                _ => self.lend_package(&source, &place),
            }
        }
    }

    fn lend_package(&self, source: &Path, place: &Path) {
        let Ok(real) = source.canonicalize() else { return };
        if !real.is_dir() {
            return;
        }
        // A part of the project itself (a workspace) is linked into its own
        // `node_modules`. The check is about the part as the copy has it.
        let own = real
            .strip_prefix(&self.checkout)
            .ok()
            .filter(|part| !part.components().any(|c| c.as_os_str() == PACKAGES))
            .map(|part| self.copy.join(part))
            .filter(|part| part.is_dir());
        let _ = worktree::link_dir(own.as_deref().unwrap_or(source), place);
    }
}

/// The programs packages bring. They name their package by a relative path, so
/// they work beside the links; as copies, because an install writes new ones.
fn copy_programs(from: &Path, to: &Path) {
    if fs::create_dir(to).is_err() {
        return;
    }
    for entry in fs::read_dir(from).into_iter().flatten().flatten() {
        let place = to.join(entry.file_name());
        #[cfg(unix)]
        if let Ok(target) = fs::read_link(entry.path()) {
            let _ = std::os::unix::fs::symlink(target, place);
            continue;
        }
        let _ = fs::copy(entry.path(), place);
    }
}

/// The folders of `copy` with a `package.json`, relative to it.
fn manifest_folders(copy: &Path) -> Vec<PathBuf> {
    let wanted = ["ls-files", "-z", "--cached", "--others", "--exclude-standard", "--", ":(glob)**/package.json"];
    worktree::run(copy, &wanted)
        .unwrap_or_default()
        .split('\0')
        .filter_map(|file| Path::new(file).parent().map(Path::to_path_buf))
        .collect()
}

/// Packages the copy asks for that are not there: any the project itself names,
/// and in its other `package.json` files the ones the branch added. (A sample
/// project kept for a test names packages that nobody ever installs.)
pub(super) fn missing(checkout: &Path, copy: &Path) -> Vec<String> {
    // Yarn's Plug'n'Play keeps packages elsewhere.
    if copy.join(".pnp.cjs").is_file() {
        return Vec::new();
    }
    let mut missing = BTreeSet::new();
    for folder in manifest_folders(copy) {
        let known = match folder.as_os_str().is_empty() {
            true => BTreeSet::new(),
            false => dependencies(&checkout.join(&folder)),
        };
        missing.extend(dependencies(&copy.join(&folder)).difference(&known).filter(|name| {
            !folder.ancestors().any(|up| copy.join(up).join(PACKAGES).join(name.as_str()).exists())
        }).cloned());
    }
    missing.into_iter().collect()
}

fn dependencies(folder: &Path) -> BTreeSet<String> {
    let manifest = fs::read_to_string(folder.join("package.json")).unwrap_or_default();
    let manifest: Value = serde_json::from_str(&manifest).unwrap_or_default();
    ["dependencies", "devDependencies"]
        .iter()
        .filter_map(|kind| manifest.get(kind)?.as_object())
        .flat_map(|named| named.keys().cloned())
        .collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn write(root: &Path, file: &str, text: &str) {
        let path = root.join(file);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn read(root: &Path, file: &str) -> String {
        fs::read_to_string(root.join(file)).unwrap_or_else(|e| format!("{file}: {e}"))
    }

    struct Fx {
        base: tempfile::TempDir,
        checkout: PathBuf,
        copy: PathBuf,
    }

    /// A project of two parts with its packages installed, and a copy of it as
    /// Git makes one: without them.
    fn fixture() -> Fx {
        let base = tempfile::tempdir().unwrap();
        let (checkout, copy) = (base.path().join("checkout"), base.path().join("copy"));
        write(&checkout, ".gitignore", "node_modules\n");
        write(&checkout, "package.json", r#"{"dependencies":{"tiny":"1","@p/part":"*"},"devDependencies":{"@s/tool":"1"}}"#);
        write(&checkout, "part/package.json", r#"{"dependencies":{"nested":"1"}}"#);
        write(&checkout, "part/index.js", "the part in the checkout");
        write(&checkout, "sample/package.json", r#"{"dependencies":{"never-installed":"1"}}"#);
        let run = |args: &[&str]| worktree::run(&checkout, args).unwrap();
        run(&["init", "-q", "-b", "main"]);
        run(&["add", "-A"]);
        run(&["commit", "-q", "-m", "base"]);
        run(&["worktree", "add", "-q", "-b", "work", &copy.to_string_lossy()]);

        for (file, text) in [
            ("node_modules/tiny/index.js", "tiny"),
            ("node_modules/@s/tool/index.js", "tool"),
            ("node_modules/.bin/tool", "runs ../@s/tool"),
            ("node_modules/.yarn-state.yml", "state"),
            ("node_modules/.package-lock.json", "{}"),
            ("node_modules/.pnpm/tiny@1/index.js", "tiny"),
            ("node_modules/.cache/x", "x"),
            ("part/node_modules/nested/index.js", "nested"),
        ] {
            write(&checkout, file, text);
        }
        fs::create_dir_all(checkout.join("node_modules/@p")).unwrap();
        worktree::link_folder(&checkout.join("part"), &checkout.join("node_modules/@p/part"));
        Fx { base, checkout, copy }
    }

    fn users_packages(f: &Fx) -> Vec<String> {
        ["tiny/index.js", "@s/tool/index.js", ".bin/tool", ".pnpm/tiny@1/index.js", "@p/part/index.js"]
            .iter()
            .map(|file| read(&f.checkout.join(PACKAGES), file))
            .collect()
    }

    #[test]
    fn a_copy_has_what_is_installed_for_as_long_as_it_is_lent() {
        let f = fixture();
        let before = users_packages(&f);
        write(&f.copy, "part/index.js", "the part on the branch");
        let lent = lend(&f.checkout, &f.copy);
        let there = f.copy.join(PACKAGES);
        assert_eq!(read(&there, "tiny/index.js"), "tiny");
        assert_eq!(read(&there, "@s/tool/index.js"), "tool");
        assert_eq!(read(&there, ".bin/tool"), "runs ../@s/tool");
        assert_eq!(read(&there, ".yarn-state.yml"), "state");
        assert_eq!(read(&f.copy, "part/node_modules/nested/index.js"), "nested");
        assert_eq!(read(&there, "@p/part/index.js"), "the part on the branch", "not the checkout's");
        for kept_back in [".pnpm", ".cache", ".package-lock.json"] {
            assert!(!there.join(kept_back).exists(), "{kept_back}");
        }
        drop(lent);
        assert!(!there.exists() && !f.copy.join("part").join(PACKAGES).exists());
        assert_eq!(users_packages(&f), before);
        assert_eq!(read(&f.copy, "part/index.js"), "the part on the branch");
    }

    /// `npm ci` empties `node_modules` entry by entry; every one of them puts
    /// packages and programs of its own there.
    #[test]
    fn an_install_in_the_copy_does_not_reach_the_users_packages() {
        let f = fixture();
        let before = users_packages(&f);
        let lent = lend(&f.checkout, &f.copy);
        let there = f.copy.join(PACKAGES);
        for entry in fs::read_dir(&there).unwrap().flatten() {
            if entry.path().is_dir() && entry.file_name() != ".bin" {
                fs::remove_dir_all(entry.path()).unwrap();
            }
        }
        write(&there, "tiny/index.js", "tiny 2");
        write(&there, ".bin/tool", "another tool");
        write(&there, ".bin/new", "new");
        write(&there, ".pnpm/tiny@2/index.js", "tiny 2");
        drop(lent);
        assert_eq!(users_packages(&f), before);
        assert!(!f.checkout.join(PACKAGES).join(".bin/new").exists());
        assert!(!f.checkout.join(PACKAGES).join(".pnpm/tiny@2").exists());
        assert!(!there.exists());
    }

    #[test]
    fn packages_the_copy_has_itself_are_left_alone() {
        let f = fixture();
        write(&f.copy, "node_modules/tiny/index.js", "tiny 2");
        drop(lend(&f.checkout, &f.copy));
        assert_eq!(read(&f.copy, "node_modules/tiny/index.js"), "tiny 2");
        assert!(!f.copy.join("node_modules/@s").exists());
    }

    /// Git on Windows lists what is behind a junction as part of the copy.
    #[test]
    fn nothing_is_put_into_a_folder_outside_the_copy() {
        let f = fixture();
        let elsewhere = f.base.path().join("elsewhere");
        write(&elsewhere, "package.json", "{}");
        write(&f.checkout, "linked/node_modules/x/index.js", "x");
        worktree::link_folder(&elsewhere, &f.copy.join("linked"));
        let _lent = lend(&f.checkout, &f.copy);
        assert!(!elsewhere.join(PACKAGES).exists());
    }

    #[test]
    fn a_package_that_is_missing_is_named() {
        let f = fixture();
        let missing_now = || {
            let _lent = lend(&f.checkout, &f.copy);
            missing(&f.checkout, &f.copy)
        };
        assert!(missing_now().is_empty(), "a sample's packages are nobody's loss: {:?}", missing_now());
        // One the user never installed, one the branch added to a part.
        fs::remove_dir_all(f.checkout.join("node_modules/tiny")).unwrap();
        write(&f.copy, "part/package.json", r#"{"dependencies":{"nested":"1","fresh":"1","@s/tool":"1"}}"#);
        assert_eq!(missing_now(), ["fresh", "tiny"]);
        write(&f.copy, ".pnp.cjs", "");
        assert!(missing_now().is_empty(), "Plug'n'Play has no node_modules");
    }
}
