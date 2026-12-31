//! Crash-safe file replacement shared by every writer that must never leave a
//! user's file half-written.
//!
//! [`write_atomic`] writes the new bytes to a unique sibling temp file, flushes
//! them to disk, gives the temp file the mode the replaced file had, and only
//! then renames it over the target. A crash at any point leaves the target
//! holding either its old content or the full new content, never a prefix of
//! either, and an edit never silently turns an executable script into a plain
//! file (Jozkah/jan#39, #36).
//!
//! The one exception is a disk too busy to flush in time, see [`flush`].

use std::fs::{File, OpenOptions};
use std::io::Write;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{mpsc, Mutex};
use std::time::{Duration, Instant};

static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// How long a writer waits for the disk.
const PATIENCE: Duration = Duration::from_secs(2);
/// How long nobody waits for it again after that.
const LEFT_ALONE: Duration = Duration::from_secs(30);

/// Have `file` on the disk before going on, unless the disk is too busy for it.
///
/// A flush waits for everything else that is being written. Beside a build it
/// took up to two minutes for a file of a few lines; the tool that wrote it had
/// been stopped by its own time limit by then, and its model was told that there
/// was no result. A run flushes some thirty times, so after one long wait none
/// waits for a while. The data is with the system all the same and is written
/// when the disk gets to it: only a power cut in just those seconds loses it.
pub fn flush(file: &File) -> std::io::Result<()> {
    static BUSY_UNTIL: Mutex<Option<Instant>> = Mutex::new(None);
    let file = file.try_clone()?;
    flush_with(move || file.sync_all(), PATIENCE, &BUSY_UNTIL)
}

fn flush_with(
    sync: impl FnOnce() -> std::io::Result<()> + Send + 'static,
    patience: Duration,
    busy_until: &Mutex<Option<Instant>>,
) -> std::io::Result<()> {
    let busy = || busy_until.lock().unwrap_or_else(|e| e.into_inner());
    if busy().is_some_and(|until| Instant::now() < until) {
        return Ok(());
    }
    let (done, answer) = mpsc::channel();
    std::thread::Builder::new().name("flush".into()).spawn(move || {
        let _ = done.send(sync());
    })?;
    match answer.recv_timeout(patience) {
        Ok(result) => result,
        Err(_) => {
            log::warn!("the disk is busy: not waiting for it for {} s", LEFT_ALONE.as_secs());
            *busy() = Some(Instant::now() + LEFT_ALONE);
            Ok(())
        }
    }
}

/// A temp path next to `path`, unique within this process and across
/// processes, so two concurrent writers of the same file never share (and
/// clobber) one temp file.
pub(crate) fn temp_sibling(path: &Path) -> PathBuf {
    let name = path
        .file_name()
        .map(|n| n.to_string_lossy().into_owned())
        .unwrap_or_else(|| "file".to_string());
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let temp = format!(".{name}.tmp-{}-{seq}", std::process::id());
    match path.parent() {
        Some(parent) => parent.join(temp),
        None => PathBuf::from(temp),
    }
}

/// Replace `path` with `bytes` atomically, keeping the permission bits of the
/// file being replaced. A file that does not exist yet gets the platform
/// default mode.
pub fn write_atomic(path: &Path, bytes: &[u8]) -> Result<(), String> {
    write_atomic_with_mode(path, bytes, None)
}

/// [`write_atomic`] for a record that is only good to have, such as the diff of
/// a call: it does not wait for the disk at all.
pub fn write_atomic_record(path: &Path, bytes: &[u8]) -> Result<(), String> {
    replace(path, bytes, None, |_| Ok(()))
}

/// [`write_atomic`], with `new_mode` (Unix permission bits) applied when the
/// target does not exist yet. On other platforms `new_mode` is ignored.
pub fn write_atomic_with_mode(
    path: &Path,
    bytes: &[u8],
    new_mode: Option<u32>,
) -> Result<(), String> {
    replace(path, bytes, new_mode, flush)
}

fn replace(
    path: &Path,
    bytes: &[u8],
    new_mode: Option<u32>,
    settle: fn(&File) -> std::io::Result<()>,
) -> Result<(), String> {
    // A symlink at `path` is written through: the link stays a link and the
    // temp file lands beside the real file. A dangling link is an error
    // rather than a silent replacement of the link by a plain file. Callers
    // that confine writes to a root check the link target themselves.
    let resolved;
    let path = match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_symlink() => {
            resolved = std::fs::canonicalize(path)
                .map_err(|e| format!("{} is a link that cannot be followed: {e}", path.display()))?;
            resolved.as_path()
        }
        _ => path,
    };
    if let Some(parent) = path.parent() {
        if !parent.as_os_str().is_empty() {
            std::fs::create_dir_all(parent).map_err(|e| e.to_string())?;
        }
    }
    let existing = std::fs::metadata(path).ok().map(|m| m.permissions());
    let temp = temp_sibling(path);
    let result = (|| -> std::io::Result<()> {
        let mut options = OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            // Create the temp file already restricted, so a private file is
            // never briefly readable by others under a looser mode.
            let mode = match (&existing, new_mode) {
                (Some(perms), _) => {
                    use std::os::unix::fs::PermissionsExt;
                    perms.mode() & 0o7777
                }
                (None, Some(mode)) => mode,
                (None, None) => 0o666,
            };
            options.mode(mode & 0o777);
        }
        let mut file = options.open(&temp)?;
        file.write_all(bytes)?;
        settle(&file)?;
        drop(file);
        #[cfg(unix)]
        {
            // `mode()` above is filtered by the umask; set the exact bits the
            // replaced file had (including setuid/setgid/sticky), or the
            // requested private mode for a new file.
            use std::os::unix::fs::PermissionsExt;
            let exact = match (&existing, new_mode) {
                (Some(perms), _) => Some(perms.mode() & 0o7777),
                (None, Some(mode)) => Some(mode),
                (None, None) => None,
            };
            if let Some(mode) = exact {
                std::fs::set_permissions(&temp, std::fs::Permissions::from_mode(mode))?;
            }
        }
        #[cfg(not(unix))]
        let _ = (&existing, new_mode);
        replace_file(&temp, path)?;
        sync_parent(path, settle);
        Ok(())
    })();
    if let Err(e) = result {
        let _ = std::fs::remove_file(&temp);
        return Err(e.to_string());
    }
    Ok(())
}

/// Move `temp` over `path`. On Windows an existing target goes through
/// `ReplaceFileW`, which keeps its ACL and attributes; if that is refused
/// (some network shares) the plain rename is the fallback.
fn replace_file(temp: &Path, path: &Path) -> std::io::Result<()> {
    #[cfg(windows)]
    {
        use std::os::windows::ffi::OsStrExt;
        if path.exists() {
            let wide = |p: &Path| -> Vec<u16> { p.as_os_str().encode_wide().chain(Some(0)).collect() };
            let (to, from) = (wide(path), wide(temp));
            // SAFETY: both buffers are NUL-terminated and outlive the call;
            // the optional pointers are null.
            let ok = unsafe {
                windows_sys::Win32::Storage::FileSystem::ReplaceFileW(
                    to.as_ptr(),
                    from.as_ptr(),
                    std::ptr::null(),
                    0,
                    std::ptr::null(),
                    std::ptr::null(),
                )
            };
            if ok != 0 {
                return Ok(());
            }
        }
    }
    std::fs::rename(temp, path)
}

/// Flush the directory entry so the rename survives a power cut (unix only;
/// best effort).
fn sync_parent(path: &Path, settle: fn(&File) -> std::io::Result<()>) {
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        let parent = if parent.as_os_str().is_empty() { Path::new(".") } else { parent };
        if let Ok(dir) = std::fs::File::open(parent) {
            let _ = settle(&dir);
        }
    }
    #[cfg(not(unix))]
    let _ = (path, settle);
}

/// [`write_atomic`] for files holding secrets (API keys, tokens): on Unix the
/// result is always mode `0600`, whatever the replaced file had, and the bytes
/// never sit at any path under a looser mode. A key cannot be made again, so this
/// one waits for the disk however long it takes.
pub fn write_atomic_private(path: &Path, bytes: &[u8]) -> Result<(), String> {
    #[cfg(unix)]
    {
        // Tighten an existing loose file first, so its mode is what the
        // replacement inherits.
        use std::os::unix::fs::PermissionsExt;
        if path.exists() {
            let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
        }
    }
    replace(path, bytes, Some(0o600), File::sync_all)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_busy_disk_is_not_waited_for_long_and_then_left_alone() {
        let busy = Mutex::new(None);
        let (never, held) = mpsc::channel::<()>();
        let began = Instant::now();
        // A flush that does not come back while the test runs.
        flush_with(move || held.recv().map_err(std::io::Error::other), Duration::from_millis(50), &busy).unwrap();
        assert!(began.elapsed() < Duration::from_secs(5));
        // The next one is not even begun.
        flush_with(|| panic!("the disk was not left alone"), PATIENCE, &busy).unwrap();
        // Later it is asked again, and what it says counts.
        *busy.lock().unwrap() = Some(Instant::now());
        let refused = flush_with(|| Err(std::io::ErrorKind::PermissionDenied.into()), PATIENCE, &busy);
        assert_eq!(refused.unwrap_err().kind(), std::io::ErrorKind::PermissionDenied);
        drop(never);
    }

    #[test]
    fn a_record_replaces_a_file_whole() {
        let dir = tempdir();
        let path = dir.path().join("call.diff");
        write_atomic_record(&path, b"a long first one").unwrap();
        write_atomic_record(&path, b"second").unwrap();
        assert_eq!(std::fs::read(&path).unwrap(), b"second");
        assert_eq!(std::fs::read_dir(dir.path()).unwrap().count(), 1, "no temp file left");
    }

    /// A fresh directory under the system temp dir, removed on drop.
    struct TempDir(PathBuf);
    impl TempDir {
        fn path(&self) -> &Path {
            &self.0
        }
    }
    impl Drop for TempDir {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }
    fn tempdir() -> TempDir {
        let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
        let dir = std::env::temp_dir().join(format!(
            "atomic-file-test-{}-{seq}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ));
        std::fs::create_dir_all(&dir).unwrap();
        TempDir(dir)
    }

    fn leftovers(dir: &Path) -> Vec<String> {
        std::fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".tmp-"))
            .collect()
    }

    #[test]
    fn replaces_content_and_leaves_no_temp_file() {
        let dir = tempdir();
        let target = dir.path().join("a.txt");
        std::fs::write(&target, b"old content that is longer").unwrap();
        write_atomic(&target, b"new").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        assert!(leftovers(dir.path()).is_empty());
    }

    #[test]
    fn creates_missing_file_and_parents() {
        let dir = tempdir();
        let target = dir.path().join("sub/dir/b.txt");
        write_atomic(&target, b"hi").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"hi");
    }

    #[cfg(unix)]
    #[test]
    fn keeps_the_executable_bit_of_the_replaced_file() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir();
        let target = dir.path().join("build.sh");
        std::fs::write(&target, b"#!/bin/sh\n").unwrap();
        std::fs::set_permissions(&target, std::fs::Permissions::from_mode(0o755)).unwrap();
        write_atomic(&target, b"#!/bin/sh\necho hi\n").unwrap();
        let mode = std::fs::metadata(&target).unwrap().permissions().mode() & 0o7777;
        assert_eq!(mode, 0o755);
    }

    #[cfg(unix)]
    #[test]
    fn private_write_is_0600_for_new_and_existing_files() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempdir();
        let fresh = dir.path().join("config.toml");
        write_atomic_private(&fresh, b"k = 1\n").unwrap();
        assert_eq!(
            std::fs::metadata(&fresh).unwrap().permissions().mode() & 0o777,
            0o600
        );
        let loose = dir.path().join("loose.toml");
        std::fs::write(&loose, b"x").unwrap();
        std::fs::set_permissions(&loose, std::fs::Permissions::from_mode(0o644)).unwrap();
        write_atomic_private(&loose, b"y").unwrap();
        assert_eq!(
            std::fs::metadata(&loose).unwrap().permissions().mode() & 0o777,
            0o600
        );
    }

    #[cfg(unix)]
    #[test]
    fn write_atomic_follows_symlink_target() {
        let dir = tempdir();
        let real = dir.path().join("real.txt");
        let link = dir.path().join("link.txt");
        std::fs::write(&real, b"old").unwrap();
        std::os::unix::fs::symlink(&real, &link).unwrap();
        write_atomic(&link, b"new").unwrap();
        assert!(std::fs::symlink_metadata(&link).unwrap().file_type().is_symlink());
        assert_eq!(std::fs::read(&real).unwrap(), b"new");
        assert!(leftovers(dir.path()).is_empty());
    }

    #[test]
    fn write_atomic_keeps_mode() {
        let dir = tempdir();
        let target = dir.path().join("m.txt");
        std::fs::write(&target, b"old").unwrap();
        let mut perms = std::fs::metadata(&target).unwrap().permissions();
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            perms.set_mode(0o640);
        }
        #[cfg(not(unix))]
        perms.set_readonly(false);
        std::fs::set_permissions(&target, perms.clone()).unwrap();
        write_atomic(&target, b"new").unwrap();
        assert_eq!(std::fs::read(&target).unwrap(), b"new");
        let after = std::fs::metadata(&target).unwrap().permissions();
        #[cfg(unix)]
        {
            // `Permissions` equality compares the raw st_mode, which for a file
            // read back includes the file-type bits (0o100000); only the
            // permission bits are the point here.
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(after.mode() & 0o777, perms.mode() & 0o777);
        }
        #[cfg(not(unix))]
        assert_eq!(after, perms);
    }

    #[test]
    fn concurrent_writers_do_not_share_a_temp_file() {
        let dir = tempdir();
        let target = dir.path().join("race.txt");
        let handles: Vec<_> = (0..8)
            .map(|i| {
                let target = target.clone();
                std::thread::spawn(move || {
                    let body = vec![b'a' + i as u8; 4096];
                    // A rename can lose to a concurrent one on Windows; only
                    // the content check below matters.
                    let _ = write_atomic(&target, &body);
                })
            })
            .collect();
        for h in handles {
            h.join().unwrap();
        }
        let body = std::fs::read(&target).unwrap();
        assert_eq!(body.len(), 4096);
        assert!(body.iter().all(|b| *b == body[0]), "content was interleaved");
    }
}
