//! Persistence for remote-provider API keys.
//!
//! Secrets never touch the settings file or webview storage. The key chain for
//! a provider (primary key + fallbacks) is stored as a JSON array under a stable
//! service/account pair in the OS keyring so an out-of-process consumer
//! (jan CLI) can read it.
//!
//! The Linux Secret Service needs a D-Bus session + an unlocked keyring, which
//! is often absent on headless/CI/SSH boxes. When the keyring is unavailable we
//! fall back to an encrypted, permission-restricted file
//! (`<jan_data>/provider_secrets.enc`, AES-256-GCM, `0600` on unix). The key is
//! derived from a stable per-machine id + an app salt (or, on a machine with no
//! usable id, a random per-install key kept under `~/.jan`): this defeats casual disk
//! or backup inspection, the realistic threat for a headless fallback. It is not
//! proof against an attacker who already has code + disk access on the box (no
//! local-key scheme can be). Keyring failure is never fatal; callers additionally
//! have `--api-key`/env as a last resort.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;

use aes_gcm::aead::rand_core::RngCore;
use aes_gcm::aead::{Aead, AeadCore, KeyInit, OsRng};
use aes_gcm::{Aes256Gcm, Nonce};
use keyring::Entry;
use sha2::{Digest, Sha256};

use crate::core::app::commands::resolve_jan_data_folder;

const KEYRING_SERVICE: &str = "jan-providers";
const SECRETS_FILE_NAME: &str = "provider_secrets.enc";
const SECRETS_INDEX_FILE_NAME: &str = "provider_secrets.index.json";
const INSTALL_KEY_FILE_NAME: &str = "provider_secrets.key";
const NONCE_LEN: usize = 12;

/// Serializes read-modify-write on the fallback file.
static FILE_LOCK: Mutex<()> = Mutex::new(());

/// The one lock for tests that change the process environment Flint resolves
/// its folders and keys from (`JAN_DATA_FOLDER`, `JAN_HOME`, the provider key
/// variables). The environment is one per process and tests run on threads,
/// so every mutator of these variables takes this lock: two locks for one
/// variable is no lock, which is how a `TempSecrets` test and a
/// `with_temp_home` test used to swap each other's `JAN_HOME` mid-run.
///
/// Reentrant, because the helpers nest -- a test holding a `TempSecrets` goes
/// on to call `with_temp_home` -- and a plain mutex would deadlock there.
#[cfg(test)]
pub(crate) static TEST_ENV_LOCK: TestEnvLock = TestEnvLock::new();

#[cfg(test)]
pub(crate) struct TestEnvLock {
    /// The owning thread and how many times it has taken the lock.
    state: Mutex<(Option<std::thread::ThreadId>, usize)>,
    released: std::sync::Condvar,
}

#[cfg(test)]
impl TestEnvLock {
    const fn new() -> Self {
        Self {
            state: Mutex::new((None, 0)),
            released: std::sync::Condvar::new(),
        }
    }

    pub(crate) fn lock(&'static self) -> TestEnvGuard {
        let me = std::thread::current().id();
        let mut state = self.state.lock().unwrap_or_else(|e| e.into_inner());
        loop {
            match state.0 {
                None => {
                    *state = (Some(me), 1);
                    break;
                }
                Some(owner) if owner == me => {
                    state.1 += 1;
                    break;
                }
                Some(_) => {
                    state = self
                        .released
                        .wait(state)
                        .unwrap_or_else(|e| e.into_inner());
                }
            }
        }
        TestEnvGuard {
            lock: self,
            _same_thread: std::marker::PhantomData,
        }
    }
}

/// Held while a test's environment changes are in force. Released on drop,
/// panics included, on the thread that took it.
#[cfg(test)]
pub(crate) struct TestEnvGuard {
    lock: &'static TestEnvLock,
    _same_thread: std::marker::PhantomData<*const ()>,
}

#[cfg(test)]
impl Drop for TestEnvGuard {
    fn drop(&mut self) {
        let mut state = self.lock.state.lock().unwrap_or_else(|e| e.into_inner());
        state.1 -= 1;
        if state.1 == 0 {
            state.0 = None;
            self.lock.released.notify_one();
        }
    }
}
/// Serializes read-modify-write on the presence index. Separate from
/// `FILE_LOCK` because the index is updated around calls that take it.
static INDEX_LOCK: Mutex<()> = Mutex::new(());

/// Lock files guarding the fallback file and the index across processes.
const FILE_XLOCK_NAME: &str = "provider_secrets.enc.lock";
const INDEX_XLOCK_NAME: &str = "provider_secrets.index.lock";
/// A lock file older than this is from a writer that died mid-update.
const XLOCK_STALE: std::time::Duration = std::time::Duration::from_secs(10);
/// How long a writer waits for another process before giving up. Longer
/// than `XLOCK_STALE` so a lock left by a crashed writer is reclaimed inside
/// the wait rather than failing the save.
const XLOCK_WAIT: std::time::Duration = std::time::Duration::from_secs(15);

/// A cross-process lock on one of the secret files.
///
/// The in-process `FILE_LOCK`/`INDEX_LOCK` only serialize threads; the
/// desktop app and `flint` CLI processes share the same data folder and each
/// do a whole-file read-modify-write, so without this the last writer
/// silently dropped the other's change. A `create_new` lock file is portable
/// to every supported toolchain; one left behind by a crashed writer is
/// reclaimed once it is stale.
struct CrossProcessLock {
    path: Option<PathBuf>,
}

impl CrossProcessLock {
    fn acquire(name: &str) -> Result<Self, String> {
        Self::acquire_within(name, XLOCK_WAIT)
    }

    fn acquire_within(name: &str, wait: std::time::Duration) -> Result<Self, String> {
        let path = resolve_jan_data_folder().join(name);
        if let Some(parent) = path.parent() {
            let _ = fs::create_dir_all(parent);
        }
        let started = std::time::Instant::now();
        loop {
            match fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&path)
            {
                Ok(_) => return Ok(Self { path: Some(path) }),
                Err(e) if e.kind() == std::io::ErrorKind::AlreadyExists => {
                    if lock_is_stale(&path) {
                        reclaim_stale_lock(&path);
                        continue;
                    }
                }
                Err(e) => {
                    return Err(format!("Cannot take secrets lock {}: {e}", path.display()));
                }
            }
            if started.elapsed() >= wait {
                // Writing without the lock could interleave with another
                // process's read-modify-write and drop its secret.
                return Err(format!(
                    "Secrets lock {} still held after {:?}",
                    path.display(),
                    wait
                ));
            }
            std::thread::sleep(std::time::Duration::from_millis(10));
        }
    }
}

/// Whether the lock file at `path` is old enough to be from a dead writer.
fn lock_is_stale(path: &std::path::Path) -> bool {
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.elapsed().ok())
        .is_some_and(|age| age >= XLOCK_STALE)
}

/// Remove a stale lock without letting two reclaimers both win.
///
/// Two waiters that both saw the same stale file used to race: A removed it
/// and created a fresh lock, then B removed A's fresh lock and created its
/// own, so both held the lock. The removal now happens under a short-lived
/// `.reclaim` guard (itself a `create_new` file) and staleness is re-checked
/// while holding it, so a lock another waiter just replaced is left alone.
fn reclaim_stale_lock(path: &std::path::Path) {
    let guard_path = path.with_extension("lock.reclaim");
    let got = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&guard_path)
        .is_ok();
    if !got {
        // Another waiter is reclaiming. A guard that outlived any plausible
        // critical section belonged to a crashed reclaimer: clear it so the
        // next pass can proceed.
        let old = fs::metadata(&guard_path)
            .and_then(|m| m.modified())
            .ok()
            .and_then(|t| t.elapsed().ok())
            .is_some_and(|age| age >= XLOCK_STALE * 3);
        if old {
            let _ = fs::remove_file(&guard_path);
        }
        return;
    }
    if lock_is_stale(path) {
        let _ = fs::remove_file(path);
    }
    let _ = fs::remove_file(&guard_path);
}

impl Drop for CrossProcessLock {
    fn drop(&mut self) {
        if let Some(path) = self.path.take() {
            let _ = fs::remove_file(path);
        }
    }
}

/// A staging path no concurrent writer shares: the process id plus a
/// per-process counter. A fixed `.tmp` name let two writers truncate each
/// other's in-flight file before the rename.
fn unique_tmp(path: &std::path::Path, ext: &str) -> PathBuf {
    static SEQ: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let n = SEQ.fetch_add(1, Ordering::Relaxed);
    path.with_extension(format!("{ext}.{}.{n}.tmp", std::process::id()))
}

/// Latched on the first infrastructure-level keyring failure (D-Bus timeout,
/// platform/storage-access failure). Once set, every secret op skips the
/// keyring and goes straight to the encrypted file fallback for the rest of the
/// session -- otherwise each call re-attempts a dead Secret Service, blocking on
/// the D-Bus timeout and re-logging every time. A missing entry (`NoEntry`) is
/// normal and never trips this.
static KEYRING_DOWN: AtomicBool = AtomicBool::new(false);

fn keyring_down() -> bool {
    KEYRING_DOWN.load(Ordering::Relaxed) || file_store_chosen() || !keyring_trusts_this_binary()
}

/// `FLINT_SECRET_STORE=file` (or `JAN_SECRET_STORE`): keep provider keys only
/// in the encrypted file inside the data folder and never touch the OS
/// keyring. For isolated runs (tests, a throwaway data folder), whose keys
/// would otherwise outlive the folder in the user's keyring. Unset, or any
/// other value, keeps the keyring as before.
fn file_store_chosen() -> bool {
    secret_store_is_file(crate::core::compat_env::var("SECRET_STORE").ok().as_deref())
}

/// Whether a stale keyring copy can be removed: the keyring works for this
/// binary, whichever store is chosen. In file mode the keyring is never
/// written or read, but an entry left there from before is still deleted when
/// the key is replaced or removed, so turning file mode off later cannot bring
/// an old or deleted key back.
fn keyring_cleanup_possible() -> bool {
    !KEYRING_DOWN.load(Ordering::Relaxed) && keyring_trusts_this_binary()
}

/// Which copy a read returns when both stores might hold one. The file is
/// written only when the keyring was not used for that write (file mode, or
/// the keyring failing), and a keyring write removes the file copy, so a file
/// copy is always the newer one.
fn newest_copy(file: Vec<String>, keyring: impl FnOnce() -> Option<Vec<String>>) -> Vec<String> {
    if !file.is_empty() {
        return file;
    }
    keyring().unwrap_or_default()
}

fn secret_store_is_file(value: Option<&str>) -> bool {
    value.is_some_and(|v| v.trim().eq_ignore_ascii_case("file"))
}

/// Whether the OS keyring can remember an access grant for this executable.
///
/// A macOS keychain item's ACL names the apps allowed to read it by their code
/// signing identity. An ad-hoc signature (a local `tauri build` with no
/// Developer ID) has no identity the ACL can hold onto, so every read of every
/// item is a fresh "Flint wants to use your confidential information" dialog
/// and "Always Allow" does not stick -- and the app reads one item per provider
/// on every launch. Such a build goes straight to the encrypted file store,
/// which needs no ACL. A build signed with any Apple-issued certificate
/// (Developer ID, App Store, development) satisfies `anchor apple generic` and
/// uses the keychain as before.
#[cfg(not(target_os = "macos"))]
fn keyring_trusts_this_binary() -> bool {
    true
}

#[cfg(target_os = "macos")]
fn keyring_trusts_this_binary() -> bool {
    use std::sync::OnceLock;
    static TRUSTED: OnceLock<bool> = OnceLock::new();
    *TRUSTED.get_or_init(|| {
        use security_framework::os::macos::code_signing::{Flags, SecCode, SecRequirement};
        use std::str::FromStr;
        let signed = match (
            SecCode::for_self(Flags::NONE),
            SecRequirement::from_str("anchor apple generic"),
        ) {
            (Ok(code), Ok(req)) => code.check_validity(Flags::NONE, &req).is_ok(),
            _ => false,
        };
        if !signed {
            log::warn!(
                "This binary is not signed with an Apple-issued certificate; the keychain \
                 cannot remember an access grant for it, so provider secrets use the \
                 encrypted file store instead"
            );
        }
        signed
    })
}

/// Whether an error means the keyring backend itself is unusable (vs. a normal
/// "key not stored" or a usage error on our controlled data).
fn is_infra_failure(err: &keyring::Error) -> bool {
    matches!(
        err,
        keyring::Error::PlatformFailure(_) | keyring::Error::NoStorageAccess(_)
    )
}

/// Trip the latch on the first infrastructure failure and warn exactly once.
fn note_keyring_failure(err: &keyring::Error) {
    if is_infra_failure(err) && !KEYRING_DOWN.swap(true, Ordering::Relaxed) {
        log::warn!(
            "Keyring unavailable ({err}); using encrypted file fallback for the rest of this session"
        );
    }
}

fn keyring_entry(provider: &str) -> keyring::Result<Entry> {
    let chosen = crate::core::compat_env::var("DATA_FOLDER")
        .ok()
        .filter(|f| !f.is_empty())
        .map(PathBuf::from);
    let default = crate::core::app::commands::default_cli_data_folder();
    let service = if crate::core::migration::legacy_guard::keyring_isolated(
        &crate::core::migration::paths::Roots::discover(),
    ) {
        flint_scoped_service(&resolve_jan_data_folder())
    } else {
        keyring_service_for(chosen.as_deref(), &default)
    };
    Entry::new(&service, provider)
}

/// The keyring service a data folder's provider keys live under.
///
/// The keyring is per user, not per data folder, so a folder chosen by
/// `--data-dir` / `FLINT_DATA_FOLDER` (a `flint serve` profile, a harness)
/// gets its own service named after a hash of the canonical folder: it neither
/// reads nor overwrites the desktop app's keys. Without that override, or when
/// it names the default folder, the service stays `jan-providers`, so existing
/// installs keep their keys.
/// A keyring service of Flint's own for `folder`, shared with no JAN install.
fn flint_scoped_service(folder: &std::path::Path) -> String {
    let canon = fs::canonicalize(folder).unwrap_or_else(|_| folder.to_path_buf());
    let digest = Sha256::digest(canon.to_string_lossy().as_bytes());
    let short: String = digest[..6].iter().map(|b| format!("{b:02x}")).collect();
    format!("flint-providers:{short}")
}

fn keyring_service_for(chosen: Option<&std::path::Path>, default: &std::path::Path) -> String {
    let canon = |p: &std::path::Path| fs::canonicalize(p).unwrap_or_else(|_| p.to_path_buf());
    match chosen {
        Some(dir) if canon(dir) != canon(default) => {
            let digest = Sha256::digest(canon(dir).to_string_lossy().as_bytes());
            let short: String = digest[..6].iter().map(|b| format!("{b:02x}")).collect();
            format!("flint-providers:{short}")
        }
        _ => KEYRING_SERVICE.to_string(),
    }
}

fn secrets_file_path() -> PathBuf {
    resolve_jan_data_folder().join(SECRETS_FILE_NAME)
}

/// The id a machine-id lookup produced, if it is one worth keying on. A failed
/// lookup and an empty (or whitespace-only) id are both "no machine id": each
/// would otherwise hash to a key every such install shares.
fn usable_machine_id<E>(lookup: Result<String, E>) -> Option<String> {
    lookup.ok().filter(|id| !id.trim().is_empty())
}

/// The OS machine id. `machine-uid` has no iOS or Android backend, so phones report
/// none and take the random per-install key, the path a failed lookup already uses.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn machine_id() -> Result<String, ()> {
    machine_uid::get().map_err(|_| ())
}

#[cfg(any(target_os = "android", target_os = "ios"))]
fn machine_id() -> Result<String, ()> {
    Err(())
}

/// SHA-256 of the versioned app salt and `material`, the AES-256 key bytes.
fn key_bytes(material: &[u8]) -> [u8; 32] {
    let mut hasher = Sha256::new();
    hasher.update(b"jan-provider-secrets-v1");
    hasher.update(material);
    hasher.finalize().into()
}

fn cipher_from(key: &[u8; 32]) -> Result<Aes256Gcm, String> {
    Aes256Gcm::new_from_slice(key).map_err(|e| e.to_string())
}

/// Where the random per-install key lives: in the data folder, next to the
/// file it unlocks. A headless `flint serve` or a container keeps its data
/// folder on a volume while the home directory is thrown away with the
/// container, so a key under `~` would lock the secrets out on every rebuild.
/// The file is therefore only as private as the data folder's permissions;
/// both files are created owner-only.
fn install_key_path() -> PathBuf {
    resolve_jan_data_folder().join(INSTALL_KEY_FILE_NAME)
}

/// Where older builds kept the random key (only when the machine had no id).
/// Read-only now: a file it encrypted still opens, and the next write moves it
/// to the data-folder key.
fn legacy_home_install_key_path() -> Option<PathBuf> {
    crate::core::app::commands::jan_home_dir()
        .map(|home| home.join(".jan").join(INSTALL_KEY_FILE_NAME))
}

/// Create `path` (which must not exist) and write `bytes`, with mode 0600 from
/// the first instant on unix so there is no world-readable window under a
/// 022 umask. Windows has no mode bits; the file inherits the owner-only ACL
/// of the per-user profile directories these files live under.
fn write_private(path: &std::path::Path, bytes: &[u8]) -> std::io::Result<()> {
    use std::io::Write;
    let mut opts = fs::OpenOptions::new();
    opts.write(true).create_new(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        opts.mode(0o600);
    }
    let mut file = opts.open(path)?;
    file.write_all(bytes)?;
    file.sync_all()
}

/// The random key stored at `path`, if one is there. Never creates it.
fn read_install_key(path: &std::path::Path) -> Option<[u8; 32]> {
    let bytes = fs::read(path).ok()?;
    <[u8; 32]>::try_from(bytes.as_slice()).ok()
}

/// Read the random per-install key, creating it on first use.
fn load_or_create_install_key(path: &std::path::Path) -> Result<[u8; 32], String> {
    if path.exists() {
        if let Some(key) = read_install_key(path) {
            return Ok(key);
        }
        log::warn!(
            "Ignoring malformed provider secrets key file {}; generating a new one",
            path.display()
        );
    }
    let mut key = [0u8; 32];
    OsRng.fill_bytes(&mut key);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let tmp = unique_tmp(path, "key");
    write_private(&tmp, &key).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    restrict_permissions(&path.to_path_buf());
    Ok(key)
}

/// The key every write uses: the random per-install key in the data folder,
/// created on first use. Never the machine id, which any local process can
/// read, and never a constant baked into the source.
fn current_key(install_key: &std::path::Path) -> Result<[u8; 32], String> {
    Ok(key_bytes(&load_or_create_install_key(install_key)?))
}

/// Derive the cipher every write uses.
fn derive_cipher() -> Result<Aes256Gcm, String> {
    cipher_from(&current_key(&install_key_path())?)
}

/// The keys older builds derived when the machine id was missing or empty.
fn legacy_no_machine_id_keys() -> [[u8; 32]; 2] {
    [key_bytes(b"jan-fallback-machine"), key_bytes(b"")]
}

/// Every key a read tries, in order: the current data-folder key (only if it
/// already exists; a read never creates one), then the keys older builds wrote
/// with -- the random key under `~/.jan`, the machine id, the constants. Only
/// the first ever encrypts; a file opened by any later one is re-encrypted
/// under the first on the next write.
fn read_keys(
    install_key: &std::path::Path,
    legacy_home_key: Option<&std::path::Path>,
    machine_id: Option<String>,
) -> Vec<[u8; 32]> {
    let mut keys = Vec::new();
    keys.extend(read_install_key(install_key).map(|k| key_bytes(&k)));
    keys.extend(legacy_home_key.and_then(read_install_key).map(|k| key_bytes(&k)));
    keys.extend(machine_id.map(|id| key_bytes(id.as_bytes())));
    keys.extend(legacy_no_machine_id_keys());
    keys
}

fn read_file_map(path: &PathBuf) -> BTreeMap<String, Vec<String>> {
    try_read_file_map(path).unwrap_or_default()
}

/// `None` when the file exists but cannot be decrypted or parsed (a changed
/// machine id, a damaged file). Absent or empty reads as an empty map.
fn try_read_file_map(path: &PathBuf) -> Option<BTreeMap<String, Vec<String>>> {
    let Ok(bytes) = fs::read(path) else {
        return Some(BTreeMap::new());
    };
    if bytes.len() <= NONCE_LEN {
        return Some(BTreeMap::new());
    }
    let (nonce, ciphertext) = bytes.split_at(NONCE_LEN);
    let keys = read_keys(
        &install_key_path(),
        legacy_home_install_key_path().as_deref(),
        usable_machine_id(machine_id()),
    );
    let plaintext = keys.iter().find_map(|key| {
        cipher_from(key)
            .ok()?
            .decrypt(Nonce::from_slice(nonce), ciphertext)
            .ok()
    });
    let Some(plaintext) = plaintext else {
        log::warn!("Failed to decrypt provider secrets file with any known key");
        return None;
    };
    serde_json::from_slice(&plaintext).ok()
}

/// The map a write starts from. An unreadable file is renamed aside first:
/// writing over it would silently drop every key it holds.
fn read_file_map_for_write(path: &PathBuf) -> Result<BTreeMap<String, Vec<String>>, String> {
    if let Some(map) = try_read_file_map(path) {
        return Ok(map);
    }
    let stamp = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis())
        .unwrap_or(0);
    let aside = path.with_extension(format!("enc.unreadable-{stamp}"));
    fs::rename(path, &aside).map_err(|e| {
        format!("provider secrets file is unreadable and could not be set aside: {e}")
    })?;
    log::warn!("Unreadable provider secrets file moved to {}", aside.display());
    Ok(BTreeMap::new())
}

fn write_file_map_atomic(
    path: &PathBuf,
    map: &BTreeMap<String, Vec<String>>,
) -> Result<(), String> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let plaintext = serde_json::to_vec(map).map_err(|e| e.to_string())?;
    let cipher = derive_cipher()?;
    let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
    let ciphertext = cipher
        .encrypt(&nonce, plaintext.as_ref())
        .map_err(|e| e.to_string())?;
    let mut blob = nonce.to_vec();
    blob.extend_from_slice(&ciphertext);

    let tmp = unique_tmp(path, "enc");
    write_private(&tmp, &blob).map_err(|e| e.to_string())?;
    fs::rename(&tmp, path).map_err(|e| e.to_string())?;
    restrict_permissions(path);
    Ok(())
}

#[cfg(unix)]
fn restrict_permissions(path: &PathBuf) {
    use std::os::unix::fs::PermissionsExt;
    if let Err(err) = fs::set_permissions(path, fs::Permissions::from_mode(0o600)) {
        log::warn!(
            "Failed to restrict permissions on {}: {err}",
            path.display()
        );
    }
}

/// Replace the file's DACL with a protected one that grants full control to
/// the current user only, so inherited entries (an admin group, a shared
/// parent folder) no longer apply.
#[cfg(windows)]
fn restrict_permissions(path: &PathBuf) {
    if let Err(err) = windows_owner_only::apply(path) {
        log::warn!(
            "Failed to restrict permissions on {}: {err}",
            path.display()
        );
    }
}

#[cfg(windows)]
mod windows_owner_only {
    use std::ffi::OsStr;
    use std::os::windows::ffi::OsStrExt;
    use std::path::Path;

    use windows_sys::Win32::Foundation::{CloseHandle, LocalFree, ERROR_SUCCESS, HANDLE};
    use windows_sys::Win32::Security::Authorization::{
        SetEntriesInAclW, SetNamedSecurityInfoW, EXPLICIT_ACCESS_W, NO_MULTIPLE_TRUSTEE,
        SET_ACCESS, SE_FILE_OBJECT, TRUSTEE_IS_SID, TRUSTEE_IS_USER, TRUSTEE_W,
    };
    use windows_sys::Win32::Security::{
        GetTokenInformation, TokenUser, ACL, DACL_SECURITY_INFORMATION, NO_INHERITANCE,
        PROTECTED_DACL_SECURITY_INFORMATION, TOKEN_QUERY, TOKEN_USER,
    };
    use windows_sys::Win32::System::Threading::{GetCurrentProcess, OpenProcessToken};

    /// `GENERIC_ALL`.
    const FULL_CONTROL: u32 = 0x1000_0000;

    /// The current process user's TOKEN_USER in u64 storage (so the struct
    /// read is aligned); the SID it points to lives inside the same buffer.
    fn token_user() -> Result<Vec<u64>, String> {
        let mut token: HANDLE = std::ptr::null_mut();
        // SAFETY: GetCurrentProcess returns a pseudo-handle; `token` is a local out-pointer.
        if unsafe { OpenProcessToken(GetCurrentProcess(), TOKEN_QUERY, &mut token) } == 0 {
            return Err(std::io::Error::last_os_error().to_string());
        }
        let mut len = 0u32;
        // SAFETY: a null buffer with size 0 only asks for the needed length.
        unsafe { GetTokenInformation(token, TokenUser, std::ptr::null_mut(), 0, &mut len) };
        let mut buf = vec![0u64; (len as usize).div_ceil(8).max(1)];
        // SAFETY: `buf` holds at least `len` bytes, the size the previous call reported.
        let ok = unsafe {
            GetTokenInformation(token, TokenUser, buf.as_mut_ptr().cast(), len, &mut len)
        };
        let err = std::io::Error::last_os_error();
        // SAFETY: `token` was opened above and is not used after this.
        unsafe { CloseHandle(token) };
        if ok == 0 {
            return Err(err.to_string());
        }
        Ok(buf)
    }

    pub(super) fn apply(path: &Path) -> Result<(), String> {
        let user = token_user()?;
        // SAFETY: `user` was filled by GetTokenInformation(TokenUser) and is
        // 8-byte aligned, so it starts with a TOKEN_USER whose SID points into
        // the same buffer, which outlives every use of `sid` below.
        let sid = unsafe { (*(user.as_ptr() as *const TOKEN_USER)).User.Sid };
        let access = EXPLICIT_ACCESS_W {
            grfAccessPermissions: FULL_CONTROL,
            grfAccessMode: SET_ACCESS,
            grfInheritance: NO_INHERITANCE,
            Trustee: TRUSTEE_W {
                pMultipleTrustee: std::ptr::null_mut(),
                MultipleTrusteeOperation: NO_MULTIPLE_TRUSTEE,
                TrusteeForm: TRUSTEE_IS_SID,
                TrusteeType: TRUSTEE_IS_USER,
                ptstrName: sid.cast(),
            },
        };
        let mut acl: *mut ACL = std::ptr::null_mut();
        // SAFETY: one valid EXPLICIT_ACCESS_W, no old ACL; the new ACL is freed with LocalFree below.
        let status = unsafe { SetEntriesInAclW(1, &access, std::ptr::null(), &mut acl) };
        if status != ERROR_SUCCESS {
            return Err(std::io::Error::from_raw_os_error(status as i32).to_string());
        }
        let mut name: Vec<u16> = OsStr::new(path)
            .encode_wide()
            .chain(std::iter::once(0))
            .collect();
        // SAFETY: `name` is a NUL-terminated wide string alive for the call; `acl` is the valid ACL built above.
        let status = unsafe {
            SetNamedSecurityInfoW(
                name.as_mut_ptr(),
                SE_FILE_OBJECT,
                DACL_SECURITY_INFORMATION | PROTECTED_DACL_SECURITY_INFORMATION,
                std::ptr::null_mut(),
                std::ptr::null_mut(),
                acl,
                std::ptr::null_mut(),
            )
        };
        // SAFETY: `acl` came from SetEntriesInAclW and is not used after this.
        unsafe { LocalFree(acl.cast()) };
        if status != ERROR_SUCCESS {
            return Err(std::io::Error::from_raw_os_error(status as i32).to_string());
        }
        Ok(())
    }
}

#[cfg(not(any(unix, windows)))]
fn restrict_permissions(_path: &PathBuf) {}

fn secrets_index_path() -> PathBuf {
    resolve_jan_data_folder().join(SECRETS_INDEX_FILE_NAME)
}

fn read_index() -> BTreeSet<String> {
    fs::read(secrets_index_path())
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or_default()
}

fn write_index(names: &BTreeSet<String>) -> Result<(), String> {
    let path = secrets_index_path();
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent).map_err(|e| e.to_string())?;
    }
    let body = serde_json::to_vec(names).map_err(|e| e.to_string())?;
    let tmp = unique_tmp(&path, "json");
    write_private(&tmp, &body).map_err(|e| e.to_string())?;
    fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// Index updates are bookkeeping: a failure must never fail the store/delete
/// that carries the actual secret, so it is logged and swallowed.
fn index_set(provider: &str, present: bool) {
    let Ok(_guard) = INDEX_LOCK.lock() else {
        return;
    };
    let _xlock = match CrossProcessLock::acquire(INDEX_XLOCK_NAME) {
        Ok(l) => l,
        Err(e) => {
            log::warn!("Skipping secrets index update for {provider}: {e}");
            return;
        }
    };
    let mut names = read_index();
    let changed = match present {
        true => names.insert(provider.to_string()),
        false => names.remove(provider),
    };
    if changed {
        if let Err(err) = write_index(&names) {
            log::warn!("Failed to update the provider secret index: {err}");
        }
    }
}

/// Whether a key is stored for `provider`, without reading the key.
///
/// Presence has to be answerable cheaply: on macOS a keychain item's ACL is
/// per-entry and every authorization dialog is labelled with the shared service
/// name, so probing the real store to answer "does this provider have a key"
/// produced one indistinguishable prompt per provider. The index holds provider
/// names only -- never secret material.
///
/// The index is authoritative once written; the encrypted fallback file is
/// consulted as a backstop because reading it is free (no prompt) and it covers
/// installs whose index predates this file. A keyring entry written before the
/// index existed reads as absent until the owning app next stores that key.
pub fn has_stored_key(provider: &str) -> bool {
    read_index().contains(provider) || !file_load(provider).is_empty()
}

fn file_store(provider: &str, keys: &[String]) -> Result<(), String> {
    let _guard = FILE_LOCK.lock().map_err(|e| e.to_string())?;
    let _xlock = CrossProcessLock::acquire(FILE_XLOCK_NAME)?;
    let path = secrets_file_path();
    let mut map = read_file_map_for_write(&path)?;
    map.insert(provider.to_string(), keys.to_vec());
    write_file_map_atomic(&path, &map)
}

fn file_remove(provider: &str) -> Result<(), String> {
    let _guard = FILE_LOCK.lock().map_err(|e| e.to_string())?;
    let _xlock = CrossProcessLock::acquire(FILE_XLOCK_NAME)?;
    let path = secrets_file_path();
    // Nothing readable to remove from: leave an unreadable file as it is.
    let Some(mut map) = try_read_file_map(&path) else {
        return Ok(());
    };
    if map.remove(provider).is_some() {
        return write_file_map_atomic(&path, &map);
    }
    Ok(())
}

fn file_load(provider: &str) -> Vec<String> {
    read_file_map(&secrets_file_path())
        .remove(provider)
        .unwrap_or_default()
}

/// Store (or replace) the full key chain for a provider. An empty chain deletes
/// the entry so we never persist a blank secret. Prefers the OS keyring; on
/// keyring failure, writes the permission-restricted fallback file.
pub fn store_provider_keys(provider: &str, keys: &[String]) -> Result<(), String> {
    if keys.is_empty() {
        return delete_provider_keys(provider);
    }
    let serialized = serde_json::to_string(keys).map_err(|e| e.to_string())?;
    if !keyring_down() {
        match keyring_entry(provider).and_then(|e| e.set_password(&serialized)) {
            Ok(()) => {
                // Keyring is authoritative; drop any stale fallback copy.
                let _ = file_remove(provider);
                index_set(provider, true);
                return Ok(());
            }
            Err(err) => note_keyring_failure(&err),
        }
    }
    let stored = file_store(provider, keys);
    if stored.is_ok() {
        index_set(provider, true);
        // The keyring could not take the new value; a copy it still holds
        // from before is stale, and must not be what a later read finds.
        if keyring_cleanup_possible() {
            let _ = keyring_entry(provider).and_then(|e| e.delete_credential());
        }
    }
    stored
}

/// Remove a provider's stored keys from both the keyring and the fallback file.
/// Missing entries are not an error.
pub fn delete_provider_keys(provider: &str) -> Result<(), String> {
    // Also in file mode: a keyring copy from before must not outlive this.
    if keyring_cleanup_possible() {
        match keyring_entry(provider).and_then(|e| e.delete_credential()) {
            Ok(()) | Err(keyring::Error::NoEntry) => {}
            Err(err) => {
                note_keyring_failure(&err);
                log::warn!("Failed to delete keyring entry for {provider}: {err}");
            }
        }
    }
    let removed = file_remove(provider);
    index_set(provider, false);
    removed
}

/// Delete every secret this app stored: each name in the presence index or in
/// the fallback file, from both the OS keyring and the fallback file, then the
/// index itself. For a full factory reset, which otherwise removed only the
/// fallback file and left every keyring entry to be reloaded on next launch.
///
/// Returns how many names were wiped. Individual failures are logged, never
/// fatal: the reset should remove whatever it can.
pub fn wipe_all_secrets() -> usize {
    let mut names = read_index();
    names.extend(read_file_map(&secrets_file_path()).into_keys());
    for name in &names {
        if let Err(err) = delete_provider_keys(name) {
            log::warn!("Factory reset: failed to delete stored secret {name}: {err}");
        }
    }
    let _guard = INDEX_LOCK.lock();
    match fs::remove_file(secrets_index_path()) {
        Ok(()) => {}
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        Err(e) => log::warn!("Factory reset: failed to remove the secret index: {e}"),
    }
    names.len()
}

/// Read a provider's key chain: keyring first, then the fallback file. Returns
/// an empty vec when neither has it (caller falls back to env/flag).
pub fn load_provider_keys(provider: &str) -> Vec<String> {
    newest_copy(file_load(provider), || {
        if keyring_down() {
            return None;
        }
        match keyring_entry(provider).and_then(|e| e.get_password()) {
            Ok(serialized) => serde_json::from_str::<Vec<String>>(&serialized).ok(),
            Err(keyring::Error::NoEntry) => None,
            Err(err) => {
                note_keyring_failure(&err);
                None
            }
        }
    })
}

/// `auth:*` names hold internal login/credential records (see
/// [`store_secret_record`]); every webview-facing command must never read,
/// overwrite or delete them. Internal callers go through the `*_secret_record`
/// functions, which add the prefix themselves and bypass this guard.
const RESERVED_PREFIX: &str = "auth:";

pub fn reject_reserved_key(key: &str) -> Result<(), String> {
    // Case-insensitive: the Windows credential store compares target names
    // without regard to case, so `AUTH:bedrock-aws` would otherwise reach the
    // reserved `auth:bedrock-aws` entry.
    if key
        .trim()
        .to_ascii_lowercase()
        .starts_with(RESERVED_PREFIX)
    {
        return Err(format!("secret key is reserved: {key}"));
    }
    Ok(())
}

/// The generic secrets the page reads back with `get_secret`: the Hugging Face
/// token (and its migration marker and legacy name), the web search keys, the
/// local API server key, the proxy password, and per-provider header secrets.
/// Anything else, a provider's API key above all, stays on the Rust side
/// (XCUT-004): a page that can read any key can leak any key.
pub fn is_webview_readable_secret(key: &str) -> bool {
    const EXACT: &[&str] = &[
        "general:huggingface-token",
        "general:huggingface-token-migrated",
        "huggingface",
        "exa-api-key",
        "tavily-api-key",
        "brave-api-key",
        "serper-api-key",
        "you-api-key",
        "local-api-server-key",
        "proxy-password",
    ];
    let key = key.trim();
    EXACT.contains(&key) || key.starts_with("provider-headers:")
}

/// [`load_provider_keys`] for webview-facing callers: a reserved name reads as
/// empty, exactly like an absent entry.
pub fn load_provider_keys_guarded(provider: &str) -> Vec<String> {
    if reject_reserved_key(provider).is_err() {
        return Vec::new();
    }
    load_provider_keys(provider)
}

/// Whether a provider has any stored key, without returning one. For UI that
/// only needs to show "configured". Reserved names are always false.
pub fn has_provider_keys_guarded(provider: &str) -> bool {
    !load_provider_keys_guarded(provider).is_empty()
}

/// A provider's key chain for a settings backup. Only the backup export asks
/// for this, and it refuses unless the caller says the user chose to include
/// secrets: the keys leave the credential store for a file.
pub fn export_provider_keys_for_backup(
    provider: &str,
    confirm: bool,
) -> Result<Vec<String>, String> {
    if !confirm {
        return Err("exporting provider keys needs an explicit confirmation".into());
    }
    reject_reserved_key(provider)?;
    Ok(load_provider_keys(provider))
}

/// [`store_provider_keys`] for webview-facing callers; refuses reserved names.
pub fn store_provider_keys_guarded(provider: &str, keys: &[String]) -> Result<(), String> {
    reject_reserved_key(provider)?;
    store_provider_keys(provider, keys)
}

/// [`delete_provider_keys`] for webview-facing callers; refuses reserved names.
pub fn delete_provider_keys_guarded(provider: &str) -> Result<(), String> {
    reject_reserved_key(provider)?;
    delete_provider_keys(provider)
}

/// Store a single generic secret (e.g. the Hugging Face token) under `key`.
/// Empty value deletes it. Backed by the same keyring/encrypted-file store.
#[cfg(not(feature = "cli"))]
#[tauri::command]
pub async fn set_secret(key: String, value: String) -> Result<(), String> {
    reject_reserved_key(&key)?;
    // Keyring/file access is blocking; keep it off the main (UI) thread.
    tauri::async_runtime::spawn_blocking(move || {
        if value.is_empty() {
            delete_provider_keys(&key)
        } else {
            store_provider_keys(&key, std::slice::from_ref(&value))
        }
    })
    .await
    .map_err(|e| e.to_string())?
}

/// Store (or replace) one opaque secret record under `key` (namespaced
/// `auth:<key>` so it can never collide with a provider key chain). Used for
/// versioned login credential bundles; empty values delete the entry.
pub fn store_secret_record(key: &str, value: &str) -> Result<(), String> {
    store_provider_keys(&format!("auth:{key}"), &[value.to_string()])
}

/// Whether a record was stored under `key` and not deleted since, answered
/// without reading it, so also while the keyring cannot be read.
pub fn has_secret_record(key: &str) -> bool {
    has_stored_key(&format!("auth:{key}"))
}

/// Read a secret record stored via [`store_secret_record`]. `None` when absent.
pub fn load_secret_record(key: &str) -> Option<String> {
    load_provider_keys(&format!("auth:{key}"))
        .into_iter()
        .next()
}

/// Like [`load_secret_record`] but a real keyring read error is returned
/// instead of looking like "absent", so read-modify-write callers do not
/// overwrite a record they failed to read. `Ok(None)` means absent.
pub fn try_load_secret_record(key: &str) -> Result<Option<String>, String> {
    let name = format!("auth:{key}");
    // The file copy is the newer one when there is one (see `newest_copy`).
    if let Some(first) = file_load(&name).into_iter().next() {
        return Ok(Some(first));
    }
    if !keyring_down() {
        match keyring_entry(&name).and_then(|e| e.get_password()) {
            Ok(serialized) => {
                if let Ok(keys) = serde_json::from_str::<Vec<String>>(&serialized) {
                    if let Some(first) = keys.into_iter().next() {
                        return Ok(Some(first));
                    }
                }
            }
            Err(keyring::Error::NoEntry) => {}
            Err(err) => {
                note_keyring_failure(&err);
                // An infra failure flips to the file store, which is then
                // authoritative; anything else is a genuine read error.
                if !keyring_down() {
                    return Err(format!("keyring read failed: {err}"));
                }
            }
        }
    }
    Ok(file_load(&name).into_iter().next())
}

/// Remove a secret record stored via [`store_secret_record`]. Missing entries
/// are not an error.
pub fn delete_secret_record(key: &str) -> Result<(), String> {
    delete_provider_keys(&format!("auth:{key}"))
}

/// Force the encrypted-file fallback for the rest of the process. Test-only:
/// lets unit tests exercise the file path without touching the developer's
/// keychain. Every caller is a `cli`-feature test, so the desktop build would
/// otherwise carry it unused.
#[cfg(test)]
pub(crate) fn force_file_secrets() {
    KEYRING_DOWN.store(true, Ordering::Relaxed);
}

/// Remove the stored secrets but not the index that names them, which is what a
/// keyring that cannot be read looks like. Test-only.
#[cfg(test)]
pub(crate) fn lose_file_secrets() {
    fs::remove_file(secrets_file_path()).expect("stored secrets");
}

/// Keep every provider secret in the data folder's encrypted file for the
/// rest of the process, never the OS keyring.
///
/// For the real-WebView harness. The keyring is keyed by provider name alone
/// (`jan-providers` / `<provider>`), not by data folder, so an isolated harness
/// profile still read the developer's real entries and wrote its own test keys
/// beside them in the system credential store.
#[cfg(feature = "cowork-smoke")]
pub fn use_file_secrets_only() {
    KEYRING_DOWN.store(true, Ordering::Relaxed);
}

/// Read a single generic secret stored via `set_secret`. None when absent.
#[cfg(not(feature = "cli"))]
#[tauri::command]
pub async fn get_secret(key: String) -> Option<String> {
    if reject_reserved_key(&key).is_err() || !is_webview_readable_secret(&key) {
        return None;
    }
    tauri::async_runtime::spawn_blocking(move || load_provider_keys(&key).into_iter().next())
        .await
        .ok()
        .flatten()
}

#[cfg(test)]
mod tests {
    use super::*;
    use super::TestEnvGuard;

    #[test]
    fn get_secret_rejects_non_allowlisted_key() {
        assert!(!is_webview_readable_secret("openai"));
        assert!(!is_webview_readable_secret("anthropic"));
        assert!(!is_webview_readable_secret("general:other"));
        assert!(!is_webview_readable_secret(""));
        assert!(is_webview_readable_secret("general:huggingface-token"));
        assert!(is_webview_readable_secret("exa-api-key"));
        assert!(is_webview_readable_secret("provider-headers:openai"));
    }

    // Field order is drop order: `_dir` must be removed and the env restored
    // while the lock is still held, so `_guard` has to be the last field.
    struct TempDataFolder {
        prev_data_folder: Option<String>,
        _dir: tempfile::TempDir,
        _guard: TestEnvGuard,
    }

    impl TempDataFolder {
        fn new() -> Self {
            let guard = TEST_ENV_LOCK.lock();
            let dir = tempfile::tempdir().unwrap();
            let prev_data_folder = std::env::var("JAN_DATA_FOLDER").ok();
            // Portable override: XDG_DATA_HOME only redirects on Linux, so
            // relying on it fails the fallback tests on macOS/Windows.
            std::env::set_var("JAN_DATA_FOLDER", dir.path());
            Self {
                prev_data_folder,
                _dir: dir,
                _guard: guard,
            }
        }
    }

    impl Drop for TempDataFolder {
        fn drop(&mut self) {
            match &self.prev_data_folder {
                Some(v) => std::env::set_var("JAN_DATA_FOLDER", v),
                None => std::env::remove_var("JAN_DATA_FOLDER"),
            }
        }
    }

    #[test]
    fn file_fallback_roundtrip() {
        let _tmp = TempDataFolder::new();
        let provider = "openai";
        assert!(file_load(provider).is_empty());

        let keys = vec!["sk-primary".to_string(), "sk-fallback".to_string()];
        file_store(provider, &keys).unwrap();
        assert_eq!(file_load(provider), keys);

        file_store("anthropic", &["sk-ant".to_string()]).unwrap();
        assert_eq!(file_load(provider), keys);

        file_remove(provider).unwrap();
        assert!(file_load(provider).is_empty());
        assert_eq!(file_load("anthropic"), vec!["sk-ant".to_string()]);
    }

    #[test]
    fn an_undecryptable_file_is_set_aside_not_overwritten() {
        let _tmp = TempDataFolder::new();
        let path = secrets_file_path();
        let junk = vec![7u8; NONCE_LEN + 40];
        fs::write(&path, &junk).unwrap();
        file_remove("openai").unwrap();
        assert_eq!(fs::read(&path).unwrap(), junk, "remove leaves it alone");
        file_store("openai", &["sk-new".to_string()]).unwrap();
        assert_eq!(file_load("openai"), vec!["sk-new".to_string()]);
        let aside = fs::read_dir(path.parent().unwrap())
            .unwrap()
            .flatten()
            .find(|e| e.file_name().to_string_lossy().contains("unreadable"))
            .expect("the old file is kept");
        assert_eq!(fs::read(aside.path()).unwrap(), junk);
    }

    #[test]
    fn only_infra_errors_latch_the_keyring_off() {
        // A missing key is normal churn -> must not disable the keyring.
        assert!(!is_infra_failure(&keyring::Error::NoEntry));
        // Backend-unusable errors (D-Bus timeout surfaces as PlatformFailure) latch.
        assert!(is_infra_failure(&keyring::Error::PlatformFailure(
            Box::new(std::io::Error::other("dbus timeout"))
        )));
        assert!(is_infra_failure(&keyring::Error::NoStorageAccess(
            Box::new(std::io::Error::other("locked"))
        )));
    }

    /// Presence must be answerable from the index alone: `has_stored_key` is
    /// what replaced probing the real store, and probing is exactly the thing
    /// that costs a keychain prompt per provider on macOS.
    #[test]
    fn the_index_answers_presence_without_the_secret() {
        let _tmp = TempDataFolder::new();
        assert!(!has_stored_key("openai"));

        index_set("openai", true);
        assert!(has_stored_key("openai"));
        assert!(!has_stored_key("anthropic"), "presence is per provider");

        // The index carries names, never key material.
        let raw = fs::read_to_string(secrets_index_path()).unwrap();
        assert!(raw.contains("openai"));

        index_set("openai", false);
        assert!(!has_stored_key("openai"));
    }

    /// An install whose keys predate the index still has the encrypted fallback
    /// file, which is free to read, so presence is not silently lost there.
    #[test]
    fn the_fallback_file_backstops_a_missing_index() {
        let _tmp = TempDataFolder::new();
        file_store("openai", &["sk-x".to_string()]).unwrap();
        assert!(
            !secrets_index_path().exists(),
            "no index written by file_store"
        );
        assert!(has_stored_key("openai"));
    }

    /// #138: the General Hugging Face token (`general:huggingface-token`) and
    /// the huggingface provider's key chain (`huggingface`) are separate
    /// entries; writing or clearing one never touches the other.
    #[test]
    fn general_hf_token_and_provider_chain_are_independent() {
        let _tmp = TempDataFolder::new();
        let chain = vec!["hf_provider".to_string(), "hf_fallback".to_string()];
        file_store("huggingface", &chain).unwrap();
        file_store("general:huggingface-token", &["hf_general".to_string()]).unwrap();
        assert_eq!(file_load("huggingface"), chain);
        assert_eq!(
            file_load("general:huggingface-token"),
            vec!["hf_general".to_string()]
        );

        // Clearing the General token leaves the provider chain intact...
        file_remove("general:huggingface-token").unwrap();
        assert!(file_load("general:huggingface-token").is_empty());
        assert_eq!(file_load("huggingface"), chain);

        // ...and removing the provider chain leaves a General token intact.
        file_store("general:huggingface-token", &["hf_general".to_string()]).unwrap();
        file_remove("huggingface").unwrap();
        assert!(file_load("huggingface").is_empty());
        assert_eq!(
            file_load("general:huggingface-token"),
            vec!["hf_general".to_string()]
        );
    }

    #[test]
    fn a_chosen_data_folder_gets_its_own_keyring_service() {
        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let default = tempfile::tempdir().unwrap();
        let sa = keyring_service_for(Some(a.path()), default.path());
        let sb = keyring_service_for(Some(b.path()), default.path());
        assert!(sa.starts_with("flint-providers:"), "{sa}");
        assert_ne!(sa, sb, "two data folders must not share keys");
        assert_eq!(sa, keyring_service_for(Some(a.path()), default.path()));
        // The default folder, chosen or not, keeps the service desktop installs use.
        assert_eq!(keyring_service_for(None, default.path()), "jan-providers");
        assert_eq!(keyring_service_for(Some(default.path()), default.path()), "jan-providers");
    }

    #[test]
    fn a_fresh_start_keyring_service_is_never_the_one_jan_shares() {
        let dir = tempfile::tempdir().unwrap();
        let scoped = flint_scoped_service(dir.path());
        assert!(scoped.starts_with("flint-providers:"), "{scoped}");
        assert_ne!(scoped, KEYRING_SERVICE, "a fresh start must not read JAN's keys");
        assert_eq!(scoped, flint_scoped_service(dir.path()));
    }

    #[test]
    fn a_file_copy_wins_over_an_older_keyring_copy() {
        let k = |v: &str| vec![v.to_string()];
        // Rotated to K2 in file mode while the keyring still held K1.
        assert_eq!(newest_copy(k("K2"), || Some(k("K1"))), k("K2"));
        // Keyring only (default mode): read from it.
        assert_eq!(newest_copy(Vec::new(), || Some(k("K1"))), k("K1"));
        // The keyring is not even asked when the file has the key.
        assert_eq!(newest_copy(k("K2"), || panic!("keyring read")), k("K2"));
        assert!(newest_copy(Vec::new(), || None).is_empty());
    }

    #[test]
    fn only_secret_store_file_skips_the_keyring() {
        assert!(secret_store_is_file(Some("file")));
        assert!(secret_store_is_file(Some(" FILE ")));
        assert!(!secret_store_is_file(None));
        assert!(!secret_store_is_file(Some("")));
        assert!(!secret_store_is_file(Some("keyring")));
    }

    #[test]
    fn file_remove_missing_is_ok() {
        let _tmp = TempDataFolder::new();
        assert!(file_remove("never-stored").is_ok());
    }

    /// The Secret Service backend is async underneath, and `load_provider_keys`
    /// is sync and reached from async CLI paths (`cli::providers`). zbus's
    /// `tokio` `block_on` drives a runtime of its own, which panics when it is
    /// already inside one; the `async-io` feature must be what is selected.
    #[tokio::test]
    async fn keyring_read_survives_being_called_inside_a_runtime() {
        let _tmp = TempDataFolder::new();
        // A prior test may have latched the keyring off, which would skip the
        // very path under test.
        KEYRING_DOWN.store(false, Ordering::Relaxed);
        assert!(load_provider_keys("never-stored-provider").is_empty());
    }

    /// A stored key must persist across reloads (restarts) and only disappear on
    /// an explicit remove — never as a side effect of provider-config churn.
    /// Regression guard for keys being wiped during boot reconciliation.
    #[test]
    fn stored_keys_survive_until_explicit_remove() {
        let _tmp = TempDataFolder::new();
        let provider = "custom-router";
        let keys = vec!["sk-1234".to_string()];
        file_store(provider, &keys).unwrap();

        // Simulate a restart: re-read from disk without any register/unregister.
        assert_eq!(file_load(provider), keys, "key must survive a reload");
        assert_eq!(file_load(provider), keys, "and a second reload");

        // Only an explicit removal clears it.
        file_remove(provider).unwrap();
        assert!(file_load(provider).is_empty());
    }

    #[test]
    fn fallback_file_is_encrypted_at_rest() {
        let _tmp = TempDataFolder::new();
        let secret = "sk-super-secret-value";
        file_store("openai", &[secret.to_string()]).unwrap();
        let bytes = fs::read(secrets_file_path()).unwrap();
        let haystack = String::from_utf8_lossy(&bytes);
        assert!(
            !haystack.contains(secret),
            "secret must not appear in plaintext on disk"
        );
        assert!(
            !haystack.contains("openai"),
            "provider name must not appear in plaintext"
        );
    }

    /// A missing or empty machine id must not key the file with a constant
    /// anyone can recompute from the source (#164).
    #[test]
    fn no_machine_id_never_derives_a_public_key() {
        let _tmp = TempDataFolder::new();
        assert_eq!(usable_machine_id::<()>(Err(())), None);
        assert_eq!(usable_machine_id::<()>(Ok(String::new())), None);
        assert_eq!(usable_machine_id::<()>(Ok(" 	 ".into())), None);
        assert_eq!(usable_machine_id::<()>(Ok("abc".into())), Some("abc".into()));

        let a = tempfile::tempdir().unwrap();
        let b = tempfile::tempdir().unwrap();
        let key_a = current_key(&a.path().join("k")).unwrap();
        let key_b = current_key(&b.path().join("k")).unwrap();
        for legacy in legacy_no_machine_id_keys() {
            assert_ne!(key_a, legacy);
            assert_ne!(key_b, legacy);
        }
        assert_ne!(key_a, key_b, "two installs share no key");
        assert_eq!(
            key_a,
            current_key(&a.path().join("k")).unwrap(),
            "the per-install key is stable across calls"
        );
    }

    /// Run `f` with the home directory pointed at a fresh scratch folder that
    /// is deleted afterwards, the way a container's home goes with it.
    fn with_scratch_home<T>(f: impl FnOnce(&std::path::Path) -> T) -> T {
        let _guard = TEST_ENV_LOCK.lock();
        let home = tempfile::tempdir().unwrap();
        let var = "FLINT_HOME";
        let prev = std::env::var_os(var);
        std::env::set_var(var, home.path());
        let out = f(home.path());
        match prev {
            Some(v) => std::env::set_var(var, v),
            None => std::env::remove_var(var),
        }
        drop(home);
        out
    }

    fn write_blob_with(key: &[u8; 32], map: &BTreeMap<String, Vec<String>>) {
        let cipher = cipher_from(key).unwrap();
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let mut blob = nonce.to_vec();
        blob.extend(
            cipher
                .encrypt(&nonce, serde_json::to_vec(map).unwrap().as_ref())
                .unwrap(),
        );
        fs::write(secrets_file_path(), blob).unwrap();
    }

    fn file_opens_with(key: &[u8; 32]) -> bool {
        let bytes = fs::read(secrets_file_path()).unwrap();
        let (nonce, ciphertext) = bytes.split_at(NONCE_LEN);
        cipher_from(key)
            .unwrap()
            .decrypt(Nonce::from_slice(nonce), ciphertext)
            .is_ok()
    }

    fn one_key_map(provider: &str, key: &str) -> BTreeMap<String, Vec<String>> {
        BTreeMap::from([(provider.to_string(), vec![key.to_string()])])
    }

    /// The machine id is only ever a read key now: the data-folder key comes
    /// first, the machine id after the old `~/.jan` key, the constants last.
    #[test]
    fn the_machine_id_is_a_legacy_read_key_never_the_write_key() {
        let dir = tempfile::tempdir().unwrap();
        let install = dir.path().join("install.key");
        let home = dir.path().join("home.key");
        let no_install = read_keys(&install, Some(&home), Some("machine-abc".into()));
        assert_eq!(no_install[0], key_bytes(b"machine-abc"), "a read never creates the key");
        assert!(!install.exists());

        fs::write(&install, [1u8; 32]).unwrap();
        fs::write(&home, [2u8; 32]).unwrap();
        let keys = read_keys(&install, Some(&home), Some("machine-abc".into()));
        let mut expected = vec![
            key_bytes(&[1u8; 32]),
            key_bytes(&[2u8; 32]),
            key_bytes(b"machine-abc"),
        ];
        expected.extend(legacy_no_machine_id_keys());
        assert_eq!(keys, expected);
        assert_eq!(current_key(&install).unwrap(), keys[0]);
        assert_ne!(current_key(&install).unwrap(), key_bytes(b"machine-abc"));
    }

    /// A file a machine-id build wrote still opens, the next write moves it
    /// to the data-folder key, and a second write leaves the key alone.
    #[test]
    fn a_machine_id_file_still_reads_and_migrates_once() {
        let Some(id) = usable_machine_id(machine_id()) else {
            return;
        };
        let _tmp = TempDataFolder::new();
        let machine_key = key_bytes(id.as_bytes());
        write_blob_with(&machine_key, &one_key_map("openai", "sk-old"));
        assert_eq!(file_load("openai"), vec!["sk-old".to_string()]);
        assert!(!install_key_path().exists(), "reading creates no key");

        file_store("anthropic", &["sk-ant".to_string()]).unwrap();
        let install = fs::read(install_key_path()).expect("the write creates the key");
        assert!(!file_opens_with(&machine_key), "re-encrypted off the machine id");
        assert!(file_opens_with(&current_key(&install_key_path()).unwrap()));
        assert_eq!(file_load("openai"), vec!["sk-old".to_string()]);

        file_store("anthropic", &["sk-ant-2".to_string()]).unwrap();
        assert_eq!(fs::read(install_key_path()).unwrap(), install, "same key reused");
        assert_eq!(file_load("openai"), vec!["sk-old".to_string()]);
        assert_eq!(file_load("anthropic"), vec!["sk-ant-2".to_string()]);
    }

    /// A file an older build keyed with the random key under `~/.jan` opens,
    /// moves to the data-folder key on write, and the home key is not needed
    /// after that.
    #[test]
    fn a_home_key_file_reads_then_moves_into_the_data_folder() {
        let _tmp = TempDataFolder::new();
        with_scratch_home(|_| {
            let home_key_path = legacy_home_install_key_path().unwrap();
            fs::create_dir_all(home_key_path.parent().unwrap()).unwrap();
            fs::write(&home_key_path, [9u8; 32]).unwrap();
            write_blob_with(&key_bytes(&[9u8; 32]), &one_key_map("openai", "sk-home"));
            assert_eq!(file_load("openai"), vec!["sk-home".to_string()]);

            file_store("anthropic", &["sk-ant".to_string()]).unwrap();
            assert!(!file_opens_with(&key_bytes(&[9u8; 32])));
            fs::remove_file(&home_key_path).unwrap();
            assert_eq!(file_load("openai"), vec!["sk-home".to_string()]);
        });
    }

    /// The key travels with the data folder: a container that keeps its data
    /// volume but loses its home directory still opens its secrets.
    #[test]
    fn a_wiped_home_dir_does_not_lock_out_secrets() {
        let _tmp = TempDataFolder::new();
        let first_home = with_scratch_home(|home| {
            file_store("openai", &["sk-keep".to_string()]).unwrap();
            assert!(
                !home.join(".jan").join(INSTALL_KEY_FILE_NAME).exists(),
                "nothing key-related is written under home"
            );
            home.to_path_buf()
        });
        assert!(!first_home.exists(), "the first home is gone");
        with_scratch_home(|_| {
            assert_eq!(file_load("openai"), vec!["sk-keep".to_string()]);
        });
        assert!(install_key_path().starts_with(resolve_jan_data_folder()));
    }

    /// A file an older build encrypted under the constant key still loads.
    #[test]
    fn a_legacy_constant_key_file_still_reads() {
        let _tmp = TempDataFolder::new();
        let path = secrets_file_path();
        let mut map = BTreeMap::new();
        map.insert("openai".to_string(), vec!["sk-old".to_string()]);
        let cipher = cipher_from(&key_bytes(b"jan-fallback-machine")).unwrap();
        let nonce = Aes256Gcm::generate_nonce(&mut OsRng);
        let mut blob = nonce.to_vec();
        blob.extend(
            cipher
                .encrypt(&nonce, serde_json::to_vec(&map).unwrap().as_ref())
                .unwrap(),
        );
        fs::write(&path, blob).unwrap();
        assert_eq!(file_load("openai"), vec!["sk-old".to_string()]);
    }

    /// A writer in another process holds the lock file: an update waits for
    /// it rather than racing its read-modify-write, and a lock abandoned by a
    /// crashed writer is reclaimed (#114).
    #[test]
    fn index_updates_wait_for_another_process_lock() {
        let _tmp = TempDataFolder::new();
        let lock = resolve_jan_data_folder().join(INDEX_XLOCK_NAME);
        fs::write(&lock, b"other process").unwrap();
        let (tx, rx) = std::sync::mpsc::channel();
        // The environment is process-wide, so the writer thread resolves the
        // same temp data folder this test set up.
        let writer = std::thread::spawn(move || {
            index_set("anthropic", true);
            tx.send(()).unwrap();
        });
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(300)).is_err(),
            "the update ran while another process held the lock"
        );
        fs::remove_file(&lock).unwrap();
        rx.recv_timeout(std::time::Duration::from_secs(5))
            .expect("the update proceeds once the lock is released");
        writer.join().unwrap();
        assert!(read_index().contains("anthropic"));
        assert!(!lock.exists(), "the writer releases its own lock");
    }

    /// The staging file is born 0600, not chmod-ed after the fact (H-001).
    #[cfg(unix)]
    #[test]
    fn install_key_tmp_created_0600() {
        use std::os::unix::fs::PermissionsExt;
        let dir = std::env::temp_dir().join(format!("flint-wp-key-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("k.tmp");
        write_private(&p, &[7u8; 32]).unwrap();
        assert_eq!(fs::metadata(&p).unwrap().permissions().mode() & 0o777, 0o600);
        let _ = fs::remove_dir_all(&dir);
    }

    #[cfg(unix)]
    #[test]
    fn secrets_blob_created_0600() {
        use std::os::unix::fs::PermissionsExt;
        let _tmp = TempDataFolder::new();
        file_store("openai", &["sk-x".to_string()]).unwrap();
        let mode = fs::metadata(secrets_file_path()).unwrap().permissions().mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    /// Platform-neutral: staging never overwrites an existing file.
    #[test]
    fn write_private_refuses_existing_file_and_writes_bytes() {
        let dir = std::env::temp_dir().join(format!("flint-wp-neutral-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let p = dir.join("f.tmp");
        write_private(&p, b"abc").unwrap();
        assert_eq!(fs::read(&p).unwrap(), b"abc");
        assert!(write_private(&p, b"zzz").is_err());
        let _ = fs::remove_dir_all(&dir);
    }

    /// A stale lock is reclaimed, and a fresh one (another waiter just
    /// replaced it) is never removed by a late reclaimer (NET-035).
    #[test]
    fn reclaim_leaves_a_fresh_lock_alone_and_removes_a_stale_one() {
        let dir = std::env::temp_dir().join(format!("flint-wp-lock-{}", std::process::id()));
        fs::create_dir_all(&dir).unwrap();
        let lock = dir.join("x.lock");
        fs::write(&lock, b"fresh").unwrap();
        reclaim_stale_lock(&lock);
        assert!(lock.exists(), "a fresh lock must survive a reclaim attempt");
        assert!(!dir.join("x.lock.reclaim").exists(), "guard released");
        let old = std::time::SystemTime::now() - XLOCK_STALE * 2;
        fs::File::options().write(true).open(&lock).unwrap().set_modified(old).unwrap();
        reclaim_stale_lock(&lock);
        assert!(!lock.exists(), "a stale lock is removed");
        let _ = fs::remove_dir_all(&dir);
    }

    /// Many threads contending on one stale lock: never two holders at once.
    #[test]
    fn stale_lock_reclaim_never_yields_two_holders() {
        use std::sync::atomic::AtomicUsize;
        use std::sync::Arc;
        let _tmp = TempDataFolder::new();
        let lock = resolve_jan_data_folder().join("provider_secrets.race.lock");
        fs::write(&lock, b"dead").unwrap();
        let old = std::time::SystemTime::now() - XLOCK_STALE * 2;
        fs::File::options().write(true).open(&lock).unwrap().set_modified(old).unwrap();
        let holders = Arc::new(AtomicUsize::new(0));
        let overlap = Arc::new(AtomicBool::new(false));
        let threads: Vec<_> = (0..8)
            .map(|_| {
                let (h, o) = (holders.clone(), overlap.clone());
                std::thread::spawn(move || {
                    if let Ok(_g) = CrossProcessLock::acquire("provider_secrets.race.lock") {
                        if h.fetch_add(1, Ordering::SeqCst) != 0 {
                            o.store(true, Ordering::SeqCst);
                        }
                        std::thread::sleep(std::time::Duration::from_millis(20));
                        h.fetch_sub(1, Ordering::SeqCst);
                    }
                })
            })
            .collect();
        for t in threads {
            t.join().unwrap();
        }
        assert!(!overlap.load(Ordering::SeqCst), "two holders at once");
    }

    /// A lock held by a live writer past the wait is an error, not a
    /// lockless write.
    #[test]
    fn acquire_times_out_with_an_error_instead_of_going_lockless() {
        use std::sync::Arc;
        let _tmp = TempDataFolder::new();
        let name = "provider_secrets.held.lock";
        let path = resolve_jan_data_folder().join(name);
        fs::write(&path, b"live").unwrap();
        // Keep the holder's mtime fresh so it never looks stale.
        let stop = Arc::new(AtomicBool::new(false));
        let toucher = {
            let (p, s) = (path.clone(), stop.clone());
            std::thread::spawn(move || {
                while !s.load(Ordering::SeqCst) {
                    let _ = fs::File::options()
                        .write(true)
                        .open(&p)
                        .and_then(|f| f.set_modified(std::time::SystemTime::now()));
                    std::thread::sleep(std::time::Duration::from_millis(200));
                }
            })
        };
        let got = CrossProcessLock::acquire_within(name, std::time::Duration::from_secs(1));
        stop.store(true, Ordering::SeqCst);
        toucher.join().unwrap();
        assert!(got.is_err(), "acquired a lock another writer holds");
        assert!(path.exists(), "the live holder's lock was removed");
    }

    #[test]
    fn staging_paths_are_unique_per_writer() {
        let p = PathBuf::from("provider_secrets.index.json");
        assert_ne!(unique_tmp(&p, "json"), unique_tmp(&p, "json"));
    }

    /// A full reset removes every stored secret and the index, so nothing is
    /// reloaded into the freshly reset app (#136).
    #[test]
    fn wipe_all_secrets_removes_every_record_and_the_index() {
        let _tmp = TempDataFolder::new();
        force_file_secrets();
        store_provider_keys("openai", &["sk-a".to_string()]).unwrap();
        store_provider_keys("anthropic", &["sk-b".to_string()]).unwrap();
        store_secret_record("anthropic", "{\"token\":1}").unwrap();
        assert!(secrets_index_path().exists());

        assert_eq!(wipe_all_secrets(), 3);

        for provider in ["openai", "anthropic", "auth:anthropic"] {
            assert!(load_provider_keys(provider).is_empty(), "{provider} survived");
            assert!(!has_stored_key(provider));
        }
        assert_eq!(load_secret_record("anthropic"), None);
        assert!(!secrets_index_path().exists());
    }

    #[cfg(unix)]
    #[test]
    fn fallback_file_is_owner_only() {
        use std::os::unix::fs::PermissionsExt;
        let _tmp = TempDataFolder::new();
        file_store("openai", &["sk-x".to_string()]).unwrap();
        let mode = fs::metadata(secrets_file_path())
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }

    #[cfg(windows)]
    #[test]
    fn fallback_file_is_owner_only() {
        let _tmp = TempDataFolder::new();
        file_store("openai", &["sk-x".to_string()]).unwrap();
        let out = std::process::Command::new("icacls")
            .arg(secrets_file_path())
            .output()
            .unwrap();
        let text = String::from_utf8_lossy(&out.stdout);
        let user = std::env::var("USERNAME").unwrap().to_lowercase();
        let aces: Vec<&str> = text
            .lines()
            .filter(|l| l.contains(":("))
            .collect();
        assert_eq!(aces.len(), 1, "{text}");
        assert!(aces[0].to_lowercase().contains(&user), "{text}");
        assert!(!aces[0].contains("(I)"), "{text}");
    }

    #[test]
    fn webview_commands_reject_reserved_auth_keys() {
        assert!(reject_reserved_key("auth:bedrock-aws").is_err());
        assert!(reject_reserved_key("auth:anything").is_err());
        assert!(reject_reserved_key("AUTH:bedrock-aws").is_err());
        assert!(reject_reserved_key("Auth:Anything").is_err());
        assert!(reject_reserved_key(" auth:x").is_err());
        assert!(reject_reserved_key("huggingface-token").is_ok());
    }

    #[test]
    fn try_load_secret_record_roundtrips_and_reports_absent() {
        let _tmp = TempDataFolder::new();
        force_file_secrets();
        store_secret_record("probe", "v").unwrap();
        assert_eq!(try_load_secret_record("probe").unwrap().as_deref(), Some("v"));
        assert_eq!(try_load_secret_record("absent").unwrap(), None);
        delete_secret_record("probe").unwrap();
    }
}

#[cfg(test)]
mod test_env_lock_tests {
    use super::TEST_ENV_LOCK;

    /// Nested helpers take the lock again on the same thread and must not
    /// deadlock; another thread waits until the outermost guard is gone.
    #[test]
    fn the_env_lock_is_reentrant_and_exclusive_across_threads() {
        let outer = TEST_ENV_LOCK.lock();
        let inner = TEST_ENV_LOCK.lock();
        let (tx, rx) = std::sync::mpsc::channel();
        let waiter = std::thread::spawn(move || {
            let _held = TEST_ENV_LOCK.lock();
            tx.send(()).unwrap();
        });
        drop(inner);
        assert!(
            rx.recv_timeout(std::time::Duration::from_millis(200)).is_err(),
            "another thread took the lock while it was still held"
        );
        drop(outer);
        rx.recv_timeout(std::time::Duration::from_secs(10))
            .expect("the lock is released once the outermost guard drops");
        waiter.join().unwrap();
    }
}
