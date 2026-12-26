//! Free space on the volume a download or an install writes to.
//!
//! The operating system is asked about the destination itself. Matching the
//! path against the list of mounted disks answers for the wrong disk when a
//! folder above it is a link or a junction to another drive, and finds none at
//! all for a network path (`\\server\share`). The list is only the fallback.

use std::io;
use std::path::{Path, PathBuf};

/// The deepest folder on `path` that exists: a model's own folder is only
/// created by its first download.
fn nearest_existing_dir(path: &Path) -> Option<&Path> {
    path.ancestors()
        .find(|dir| !dir.as_os_str().is_empty() && dir.is_dir())
}

/// Bytes this process may still write on the volume that holds `path`, which
/// need not exist yet. `None` when that cannot be told, so the caller skips
/// its check. Blocking: a dead network mount can hang it, see
/// [`crate::system::run_bounded`].
pub fn free_space(path: &Path) -> Option<u64> {
    let dir = nearest_existing_dir(path)?;
    match query_free_space(dir) {
        Ok(free) => Some(with_purgeable_space(dir, free)),
        Err(error) => {
            log::debug!("free-space query for {} failed: {error}", dir.display());
            listed_free_space(dir)
        }
    }
}

/// `statvfs` leaves out the space APFS frees on demand (caches, local Time
/// Machine snapshots), which Finder and the disk list count as free. The larger
/// figure keeps a Mac from refusing a download it would make room for.
#[cfg(target_os = "macos")]
fn with_purgeable_space(dir: &Path, free: u64) -> u64 {
    listed_free_space(dir).map_or(free, |listed| listed.max(free))
}

#[cfg(not(target_os = "macos"))]
fn with_purgeable_space(_dir: &Path, free: u64) -> u64 {
    free
}

#[cfg(unix)]
fn query_free_space(dir: &Path) -> io::Result<u64> {
    use std::os::unix::ffi::OsStrExt;

    let c_path = std::ffi::CString::new(dir.as_os_str().as_bytes())?;
    // SAFETY: `statvfs` is plain old data, so all-zero is a valid value.
    let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
    // SAFETY: `c_path` is NUL-terminated and outlives the call; `stat` is
    // valid and exclusively borrowed.
    if unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) } != 0 {
        return Err(io::Error::last_os_error());
    }
    // The field widths differ per platform.
    #[allow(clippy::unnecessary_cast)]
    let (unit, available, blocks) = (
        stat.f_frsize as u64,
        stat.f_bavail as u64,
        stat.f_blocks as u64,
    );
    if blocks == 0 {
        // Some network and FUSE file systems report no sizes at all.
        return Err(io::Error::other("the file system reports no size"));
    }
    Ok(available.saturating_mul(unit))
}

#[cfg(windows)]
fn query_free_space(dir: &Path) -> io::Result<u64> {
    use std::os::windows::ffi::OsStrExt;
    use windows_sys::Win32::Storage::FileSystem::GetDiskFreeSpaceExW;

    // The root of a network share is only accepted with its trailing
    // separator, and every other folder is accepted with one too.
    let mut text = dir.as_os_str().to_os_string();
    if !text.to_string_lossy().ends_with(['\\', '/']) {
        text.push("\\");
    }
    let wide: Vec<u16> = text.encode_wide().chain(Some(0)).collect();
    let mut free_to_caller = 0u64;
    // SAFETY: `wide` is NUL-terminated and outlives the call, the out-pointer
    // is a live `u64`, and the other two out-parameters are optional.
    let ok = unsafe {
        GetDiskFreeSpaceExW(
            wide.as_ptr(),
            &mut free_to_caller,
            std::ptr::null_mut(),
            std::ptr::null_mut(),
        )
    };
    if ok == 0 {
        return Err(io::Error::last_os_error());
    }
    Ok(free_to_caller)
}

fn listed_free_space(dir: &Path) -> Option<u64> {
    let dir = std::fs::canonicalize(dir).unwrap_or_else(|_| dir.to_path_buf());
    let mounts: Vec<(PathBuf, u64)> = sysinfo::Disks::new_with_refreshed_list()
        .list()
        .iter()
        .map(|disk| (disk.mount_point().to_path_buf(), disk.available_space()))
        .collect();
    free_space_on(&dir, &mounts)
}

fn normalize_for_mount_match(path: &Path) -> PathBuf {
    let text = path.to_string_lossy();
    let text = text.strip_prefix(r"\\?\").unwrap_or(&text);
    #[cfg(windows)]
    let text = text.to_lowercase();
    PathBuf::from(text.to_string())
}

/// Free bytes of the disk that holds `path`: the mount with the longest prefix
/// of it.
fn free_space_on(path: &Path, mounts: &[(PathBuf, u64)]) -> Option<u64> {
    let target = normalize_for_mount_match(path);
    mounts
        .iter()
        .filter(|(mount, _)| target.starts_with(normalize_for_mount_match(mount)))
        .max_by_key(|(mount, _)| normalize_for_mount_match(mount).components().count())
        .map(|(_, free)| *free)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_folder_that_does_not_exist_yet_is_measured_at_its_nearest_parent() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("models/org/name/file.gguf.part");
        assert_eq!(nearest_existing_dir(&missing), Some(dir.path()));
        assert!(free_space(&missing).is_some_and(|free| free > 0));
    }

    #[test]
    fn a_relative_path_with_no_existing_folder_is_not_measured() {
        assert_eq!(free_space(Path::new("no-such-folder/a.part")), None);
    }

    /// `/dev/shm` is a disk of its own on Linux. A folder that links there has
    /// that disk's room, whatever disk the link itself is on.
    #[cfg(target_os = "linux")]
    #[test]
    fn a_linked_folder_is_measured_on_the_disk_it_links_to() {
        let size_of = |path: &Path| {
            let c_path = std::ffi::CString::new(path.to_str().unwrap()).unwrap();
            let mut stat: libc::statvfs = unsafe { std::mem::zeroed() };
            assert_eq!(unsafe { libc::statvfs(c_path.as_ptr(), &mut stat) }, 0);
            (
                stat.f_blocks as u64 * stat.f_frsize as u64,
                stat.f_bavail as u64 * stat.f_frsize as u64,
            )
        };
        let dir = tempfile::tempdir().unwrap();
        let shm = Path::new("/dev/shm");
        if !shm.is_dir() || size_of(shm).0 == size_of(dir.path()).0 {
            eprintln!("skipped: no second disk to link to");
            return;
        }
        let link = dir.path().join("models");
        std::os::unix::fs::symlink(shm, &link).unwrap();

        let here = free_space(dir.path()).unwrap();
        let there = size_of(shm).1;
        let linked = free_space(&link.join("org/file.part")).unwrap();
        assert!(
            linked.abs_diff(there) < here.abs_diff(there),
            "measured {linked}, the linked disk has {there} and the link's own has {here}"
        );
    }

    #[test]
    fn the_most_specific_mount_is_used() {
        let (root, data, inside, outside) = if cfg!(windows) {
            (
                "C:\\",
                "C:\\Data",
                "C:\\Data\\models\\a.part",
                "C:\\Users\\a.part",
            )
        } else {
            ("/", "/data", "/data/models/a.part", "/home/a.part")
        };
        let mounts = vec![(PathBuf::from(root), 100), (PathBuf::from(data), 7)];
        assert_eq!(free_space_on(Path::new(inside), &mounts), Some(7));
        assert_eq!(free_space_on(Path::new(outside), &mounts), Some(100));
        assert_eq!(free_space_on(Path::new("relative/a.part"), &mounts), None);
    }

    #[test]
    fn a_mount_is_not_matched_by_a_folder_that_only_starts_with_its_name() {
        let mounts = vec![(PathBuf::from("/"), 100), (PathBuf::from("/data"), 7)];
        if cfg!(unix) {
            assert_eq!(
                free_space_on(Path::new("/database/a.part"), &mounts),
                Some(100)
            );
        }
    }
}
