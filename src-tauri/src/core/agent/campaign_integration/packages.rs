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
//! links there. Not every one does: yarn goes through them for a package inside
//! a package, and a generator writes where its own code is. A check that runs
//! one ([`changes_packages`]) is lent nothing. The stores of pnpm and bun are
//! never lent, because an install would clear them out.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::{Path, PathBuf};
use std::sync::LazyLock;

use regex::Regex;
use serde_json::Value;

use crate::core::agent::worktree;
use crate::core::migration::lock::pid_alive;

const PACKAGES: &str = "node_modules";

/// In a folder that is lent: the process that made it. One that ended before the
/// check did has left the folder behind.
const LENT_BY: &str = ".flint-lent";

/// The `node_modules` folders made in the copy. They go when this is dropped.
pub(super) struct Lent(Vec<PathBuf>);

impl Drop for Lent {
    fn drop(&mut self) {
        for folder in &self.0 {
            take_back(folder);
        }
    }
}

/// The mark goes last: until then the folder is known for what it is.
fn take_back(folder: &Path) {
    for entry in fs::read_dir(folder).into_iter().flatten().flatten() {
        let path = entry.path();
        if entry.file_name() == LENT_BY {
            continue;
        }
        let _ = match entry.file_type() {
            Ok(kind) if kind.is_symlink() => fs::remove_dir(&path).or_else(|_| fs::remove_file(&path)),
            Ok(kind) if kind.is_dir() => fs::remove_dir_all(&path),
            _ => fs::remove_file(&path),
        };
    }
    let _ = fs::remove_dir_all(folder);
}

/// Whether `folder` was lent by a process that is gone, or by this one before.
fn is_left_behind(folder: &Path) -> bool {
    fs::read_to_string(folder.join(LENT_BY)).is_ok_and(|by| {
        by.trim().parse().map_or(true, |pid: u32| pid == std::process::id() || !pid_alive(pid))
    })
}

/// Take back from `copy` what a check that was cut off left there. The agent goes
/// on working in it, and is not to work on the user's packages.
pub(in crate::core::agent) fn tidy(copy: &Path) {
    for folder in manifest_folders(copy) {
        let folder = copy.join(folder).join(PACKAGES);
        if is_left_behind(&folder) {
            take_back(&folder);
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
    let folders = manifest_folders(copy);
    let parts = folders.iter().filter_map(|folder| {
        let folder = copy.join(folder);
        Some((manifest(&folder).get("name")?.as_str()?.to_string(), folder))
    });
    let lender = Lender { checkout: real_checkout, copy: real_copy, parts: parts.collect() };
    for folder in folders {
        let (from, to) = (checkout.join(&folder).join(PACKAGES), copy.join(&folder).join(PACKAGES));
        // A folder in the copy can be a link that leads out of it.
        let inside = copy.join(&folder).canonicalize().is_ok_and(|p| p.starts_with(&lender.copy));
        if !inside || !from.is_dir() {
            continue;
        }
        if is_left_behind(&to) {
            take_back(&to);
        }
        if fs::create_dir(&to).is_err() {
            continue;
        }
        let is_marked = fs::write(to.join(LENT_BY), std::process::id().to_string()).is_ok();
        lent.0.push(to.clone());
        if is_marked {
            lender.lend_entries(&from, &to, "");
        }
    }
    lent
}

struct Lender {
    checkout: PathBuf,
    copy: PathBuf,
    /// Where the copy has each part of the project, by its name.
    parts: BTreeMap<String, PathBuf>,
}

impl Lender {
    /// `scope` is the `@scope/` that `from` is the folder of, if it is one.
    fn lend_entries(&self, from: &Path, to: &Path, scope: &str) {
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
                        self.lend_entries(&source, &place, &format!("{name}/"));
                    }
                }
                name => self.lend_package(&format!("{scope}{name}"), &source, &place),
            }
        }
    }

    fn lend_package(&self, name: &str, source: &Path, place: &Path) {
        let Ok(real) = source.canonicalize() else { return };
        if !real.is_dir() {
            return;
        }
        let part = real.strip_prefix(&self.checkout).ok();
        let part = part.filter(|part| !part.components().any(|c| c.as_os_str() == PACKAGES));
        // A part of the project itself (a workspace) is linked into its own
        // `node_modules`. The check is about the part as the copy has it, wherever
        // that is now, and one that is gone from there is nowhere to be found.
        let from = match part.map(|part| self.copy.join(part)) {
            None => source.to_path_buf(),
            Some(as_before) => match self.parts.get(name) {
                Some(now) => now.clone(),
                None if as_before.is_dir() => as_before,
                None => return,
            },
        };
        let _ = worktree::link_dir(&from, place);
    }
}

/// Commands that change what is installed, in whichever words it is asked for.
static CHANGES: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(concat!(
        r"\b(?:npm|pnpm|yarn|bun)\s+(?:-\S+\s+)*(?:i|install|ci|clean-install|add|remove|rm|uninstall|up|update|upgrade|rebuild|dedupe|link)\b",
        r"|(?:^|[;&|(]\s*)yarn\s*(?:$|[;&|)]|-)",
        r"|\bprisma\s+generate\b|\bpatch-package\b|\belectron-rebuild\b|\bnode-gyp\s+rebuild\b",
    ))
    .ok()
});

/// What runs a script by its name.
static RUNS_SCRIPTS: LazyLock<Option<Regex>> = LazyLock::new(|| {
    Regex::new(r"\b(?:npm|npx|pnpm|yarn|bun|bunx|npm-run-all2?|run-[sp]|turbo|nx|lerna)\b").ok()
});

/// The first line `command` comes to that changes packages, by the scripts of the
/// copy's own `package.json`. A word that is also the name of a script counts as
/// one: better to lend nothing than to have the user's packages changed.
pub(super) fn changes_packages(copy: &Path, command: &str) -> Option<String> {
    let manifest = manifest(copy);
    let script = |name: &str| manifest.get("scripts")?.get(name)?.as_str().map(str::to_string);
    let mut seen = BTreeSet::new();
    let mut lines = vec![command.to_string()];
    while let Some(line) = lines.pop() {
        if CHANGES.as_ref()?.is_match(&line) {
            return Some(line);
        }
        if !RUNS_SCRIPTS.as_ref()?.is_match(&line) {
            continue;
        }
        for word in line.split(|c: char| c.is_whitespace() || "\"'&|;()".contains(c)) {
            for name in [format!("pre{word}"), word.to_string(), format!("post{word}")] {
                lines.extend(script(&name).filter(|_| seen.insert(name)));
            }
        }
    }
    None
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

/// Packages the copy asks for that are not there: any the project itself names, in
/// its folder `own`, and in the other `package.json` files the ones the branch
/// added. (A sample project kept for a test names packages that nobody ever
/// installs.) In a file the branch added, those the check `said` something of.
pub(super) fn missing(checkout: &Path, copy: &Path, own: &Path, said: &str) -> Vec<String> {
    // Yarn's Plug'n'Play keeps packages elsewhere.
    if copy.join(".pnp.cjs").is_file() {
        return Vec::new();
    }
    let mut missing = BTreeSet::new();
    for folder in manifest_folders(copy) {
        let known = match folder == own {
            true => BTreeSet::new(),
            false => dependencies(&checkout.join(&folder)),
        };
        let is_new = !checkout.join(&folder).join("package.json").exists();
        missing.extend(dependencies(&copy.join(&folder)).difference(&known).filter(|name| {
            let is_there = |up: &Path| copy.join(up).join(PACKAGES).join(name.as_str()).exists();
            !folder.ancestors().any(is_there) && (!is_new || names(said, name))
        }).cloned());
    }
    missing.into_iter().collect()
}

/// Whether `said` names the package, and not only one whose name has it in it.
fn names(said: &str, package: &str) -> bool {
    let in_name = |c: char| c.is_ascii_alphanumeric() || "-_.".contains(c);
    said.match_indices(package).any(|(at, _)| {
        !said[..at].ends_with(in_name) && !said[at + package.len()..].starts_with(in_name)
    })
}

fn manifest(folder: &Path) -> Value {
    let text = fs::read_to_string(folder.join("package.json")).unwrap_or_default();
    serde_json::from_str(&text).unwrap_or_default()
}

fn dependencies(folder: &Path) -> BTreeSet<String> {
    let manifest = manifest(folder);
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
        write(&checkout, "part/package.json", r#"{"name":"@p/part","dependencies":{"nested":"1"}}"#);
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

    /// The app was closed or killed while a check ran.
    #[test]
    fn what_a_check_left_behind_is_lent_anew() {
        let f = fixture();
        let before = users_packages(&f);
        let there = f.copy.join(PACKAGES);
        // All of it is there, or half of it: it was at tidying up.
        for half in [false, true] {
            std::mem::forget(lend(&f.checkout, &f.copy));
            if half {
                let tiny = there.join("tiny");
                fs::remove_dir(&tiny).or_else(|_| fs::remove_file(&tiny)).unwrap();
            }
            write(&f.checkout, "node_modules/later/index.js", "later");
            let lent = lend(&f.checkout, &f.copy);
            assert_eq!(read(&there, "tiny/index.js"), "tiny");
            assert_eq!(read(&there, "later/index.js"), "later");
            drop(lent);
            assert!(!there.exists() && !f.copy.join("part").join(PACKAGES).exists());
            assert_eq!(users_packages(&f), before);
        }
    }

    /// The campaign's folder is one part of the repository, and what it uses is
    /// installed there or further up.
    #[test]
    fn a_part_on_its_own_is_lent_what_it_uses_and_missed_by_what_it_names() {
        let f = fixture();
        fs::remove_dir_all(f.checkout.join(PACKAGES)).unwrap();
        let there = f.copy.join("part").join(PACKAGES);
        std::mem::forget(lend(&f.checkout, &f.copy));
        assert_eq!(read(&there, "nested/index.js"), "nested");
        assert!(missing(&f.checkout, &f.copy, Path::new("part"), "").is_empty());
        // What a check that was cut off left is taken back, with nothing at the top.
        tidy(&f.copy);
        assert!(!there.exists());
        assert_eq!(missing(&f.checkout, &f.copy, Path::new("part"), ""), ["nested"]);
        // Further up counts as there.
        fs::create_dir_all(f.copy.join(PACKAGES).join("nested")).unwrap();
        assert!(missing(&f.checkout, &f.copy, Path::new("part"), "").is_empty());
    }

    /// A part of the project that is not in the copy any more was checked as the
    /// user still has it, and passed.
    #[test]
    fn a_part_is_lent_from_where_the_copy_has_it_or_not_at_all() {
        let f = fixture();
        fs::create_dir_all(f.copy.join("libs")).unwrap();
        fs::rename(f.copy.join("part"), f.copy.join("libs/part")).unwrap();
        write(&f.copy, "libs/part/index.js", "the part where it is now");
        let place = f.copy.join(PACKAGES).join("@p/part");
        let lent = lend(&f.checkout, &f.copy);
        assert_eq!(read(&place, "index.js"), "the part where it is now");
        assert_eq!(read(&f.copy, "libs/part/index.js"), "the part where it is now");
        drop(lent);

        fs::remove_dir_all(f.copy.join("libs")).unwrap();
        let _lent = lend(&f.checkout, &f.copy);
        assert!(!place.exists(), "that is the user's");
        assert_eq!(missing(&f.checkout, &f.copy, Path::new(""), ""), ["@p/part"]);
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
            missing(&f.checkout, &f.copy, Path::new(""), "")
        };
        assert!(missing_now().is_empty(), "a sample's packages are nobody's loss: {:?}", missing_now());
        // One the user never installed, one the branch added to a part.
        fs::remove_dir_all(f.checkout.join("node_modules/tiny")).unwrap();
        write(&f.copy, "part/package.json", r#"{"dependencies":{"nested":"1","fresh":"1","@s/tool":"1"}}"#);
        assert_eq!(missing_now(), ["fresh", "tiny"]);
        write(&f.copy, ".pnp.cjs", "");
        assert!(missing_now().is_empty(), "Plug'n'Play has no node_modules");
    }

    /// Nobody installs the packages of a template or a sample. A check that
    /// failed for a fault in the work was excused by one the branch added.
    #[test]
    fn a_new_package_json_lacks_only_what_the_check_did_not_find() {
        let f = fixture();
        write(&f.copy, "templates/app/package.json", r#"{"dependencies":{"react":"1","@s/ui":"1"}}"#);
        let _lent = lend(&f.checkout, &f.copy);
        let lacked = |said: &str| missing(&f.checkout, &f.copy, Path::new(""), said);
        assert!(lacked("AssertionError: 3 != 4 in reactor.test.js").is_empty());
        assert_eq!(lacked("Error: Cannot find module 'react'"), ["react"]);
        assert_eq!(lacked("Cannot find package '@s/ui' imported from templates/app/a.js"), ["@s/ui"]);
    }

    /// An installer of any kind may go through a link and change what the user
    /// has installed.
    #[test]
    fn a_check_that_changes_packages_is_known_beforehand() {
        let f = fixture();
        write(&f.copy, "package.json", r#"{"scripts":{
            "test":"npm run prepare-it && jest", "prepare-it":"yarn install --immutable",
            "build":"prisma generate && next build", "lint":"eslint install/ add.js",
            "pretest:unit":"pnpm add left-pad", "test:unit":"vitest run", "check":"node scripts/ci.js"
        }}"#);
        let changes = |command: &str| changes_packages(&f.copy, command);
        for (command, found) in [
            ("npm test", Some("yarn install --immutable")),
            ("npm run build", Some("prisma generate && next build")),
            ("yarn test:unit", Some("pnpm add left-pad")),
            ("npm ci && node --test", Some("npm ci && node --test")),
            ("yarn && yarn check", Some("yarn && yarn check")),
            ("npm run lint", None),
            ("npm run check", None),
            ("node --test tests/", None),
            ("cargo test", None),
        ] {
            assert_eq!(changes(command).as_deref(), found, "{command}");
        }
    }
}
