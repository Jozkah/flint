//! Device tokens, the paired-device store, one-time pairing, and per-IP rate
//! limits. Tauri-free, so every rule here is unit-tested without an app.
//!
//! A device token is shown to the phone exactly once. Only its SHA-256 is kept
//! on disk: a copy of `devices.json` (a backup, a synced data folder) must not
//! be enough to drive the desktop. SHA-256 rather than a slow KDF because the
//! token is 256 random bits, not a password -- there is nothing to brute-force.

use std::collections::{HashMap, VecDeque};
use std::net::IpAddr;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant, SystemTime, UNIX_EPOCH};

use base64::engine::general_purpose::URL_SAFE_NO_PAD;
use base64::Engine;
use rand::{Rng, RngCore};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};

/// How long a pairing code shown on the desktop stays usable.
pub const PAIRING_TTL: Duration = Duration::from_secs(5 * 60);
/// Digits of the code a person types into a browser that has no link to open.
pub const TYPED_CODE_DIGITS: usize = 8;
/// Wrong typed codes, from any address, before the typed code stops working.
/// The limits per address do not cover this: one machine can have many. Five
/// tries in 10^8 leave a guess a 1 in 20 million chance, and the person at the
/// computer still has to confirm it.
pub const TYPED_CODE_TRIES: u32 = 5;
/// How long a claimed code waits for the user to click Confirm, and then for
/// the phone to collect its token.
pub const CONFIRM_TTL: Duration = Duration::from_secs(2 * 60);
/// How long an approved pairing can be polled again after the token was
/// handed out, so a lost response can be retried.
pub const APPROVED_POLL_GRACE: Duration = Duration::from_secs(30);
/// Longest device name kept; anything longer is cut, not rejected.
pub const MAX_DEVICE_NAME_CHARS: usize = 64;

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// `n` random bytes from the OS-seeded CSPRNG, base64url without padding.
pub fn random_b64(n: usize) -> String {
    let mut bytes = vec![0u8; n];
    rand::thread_rng().fill_bytes(&mut bytes);
    URL_SAFE_NO_PAD.encode(bytes)
}

/// A fresh device token: 32 random bytes, base64url.
pub fn generate_token() -> String {
    random_b64(32)
}

/// Hex SHA-256 of a token, the only form of it that is stored.
pub fn hash_token(token: &str) -> String {
    hex::encode(Sha256::digest(token.as_bytes()))
}

/// Compares every byte whatever the first difference is, so response time
/// says nothing about how much of a guess was right.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    a.iter().zip(b).fold(0u8, |acc, (x, y)| acc | (x ^ y)) == 0
}

/// The 6-digit number both screens show so the user can see that the phone
/// asking is the one they are looking at. Random and drawn when a phone
/// claims the code, so someone who only saw the QR code cannot know it ahead
/// of time: the phone shows it after claiming, the desktop dialog shows the
/// same one, and the user compares the two.
pub fn confirmation_number() -> String {
    // 32 random bits modulo 10^6: the bias (under 0.03%) is irrelevant for a
    // number that is compared by eye, not a secret.
    let n = rand::thread_rng().next_u32() % 1_000_000;
    format!("{n:06}")
}

/// A fresh code to type. Digits, because they are typed alike on every
/// keyboard layout and on a phone's number pad.
fn typed_code() -> String {
    let n = rand::thread_rng().gen_range(0..10u32.pow(TYPED_CODE_DIGITS as u32));
    format!("{n:0width$}", width = TYPED_CODE_DIGITS)
}

/// The digits of a typed code, however they were spaced. `None` for anything
/// that cannot be one.
fn read_typed_code(raw: &str) -> Option<String> {
    let digits: String = raw
        .chars()
        .filter(|c| !c.is_whitespace() && *c != '-')
        .collect();
    (digits.len() == TYPED_CODE_DIGITS && digits.bytes().all(|b| b.is_ascii_digit()))
        .then_some(digits)
}

/// Trims, drops control characters and caps the length. An empty result gets
/// a neutral name rather than an error: the user sees and confirms it anyway.
pub fn clean_device_name(raw: &str) -> String {
    let cleaned: String = raw
        .chars()
        .filter(|c| !c.is_control())
        .take(MAX_DEVICE_NAME_CHARS)
        .collect();
    let cleaned = cleaned.trim().to_string();
    if cleaned.is_empty() {
        "Phone".to_string()
    } else {
        cleaned
    }
}

// ---------------------------------------------------------------------------
// Paired devices
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct Device {
    pub id: String,
    pub name: String,
    /// Hex SHA-256 of the device token. Never sent to the frontend.
    pub token_hash: String,
    pub paired_at: u64,
    pub last_seen: Option<u64>,
    /// Web Push subscription and switches; dropped with the device.
    #[serde(default)]
    pub push: super::push::DevicePush,
}

/// What the desktop UI is shown about a device: no hash.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct DeviceInfo {
    pub id: String,
    pub name: String,
    pub paired_at: u64,
    pub last_seen: Option<u64>,
    pub connected: bool,
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct DeviceFile {
    devices: Vec<Device>,
}

/// `last_seen` is written back at most this often, so a busy phone does not
/// rewrite the file on every request.
const LAST_SEEN_PERSIST_EVERY_MS: u64 = 60_000;

/// A device not seen for this long is no longer accepted; it stays listed so
/// the user can unpair it.
pub const DEVICE_IDLE_EXPIRY_MS: u64 = 90 * 24 * 60 * 60 * 1000;
/// Most devices that can be paired at once.
pub const MAX_DEVICES: usize = 16;

#[derive(Debug)]
pub struct DeviceStore {
    path: Option<PathBuf>,
    devices: Vec<Device>,
    /// `last_seen` changed since the file was last written; a background
    /// flush writes it, so the request path never touches the disk.
    dirty: bool,
}

impl DeviceStore {
    /// An in-memory store, for tests.
    pub fn in_memory() -> Self {
        Self {
            path: None,
            devices: Vec::new(),
            dirty: false,
        }
    }

    /// Loads `path`. A missing or unreadable file is an empty store: the
    /// worst outcome is re-pairing, never a phone that stays trusted by
    /// accident.
    pub fn load(path: PathBuf) -> Self {
        let mut devices = read_json_or_quarantine::<DeviceFile>(&path)
            .map(|f| f.devices)
            .unwrap_or_default();
        // A device from before `last_seen` was kept counts as seen now, so
        // the upgrade does not lock it out.
        let now = now_ms();
        for d in devices.iter_mut().filter(|d| d.last_seen.is_none()) {
            d.last_seen = Some(now);
        }
        Self {
            path: Some(path),
            devices,
            dirty: false,
        }
    }

    /// Serialized file content and its path when `last_seen` changes are
    /// waiting to be written. The caller writes it after releasing the lock.
    pub fn take_dirty_snapshot(&mut self) -> Option<(PathBuf, Vec<u8>)> {
        if !self.dirty {
            return None;
        }
        let path = self.path.clone()?;
        let file = DeviceFile {
            devices: self.devices.clone(),
        };
        let bytes = serde_json::to_vec_pretty(&file).ok()?;
        self.dirty = false;
        Some((path, bytes))
    }

    fn save(&mut self) {
        self.dirty = false;
        let Some(path) = &self.path else { return };
        let file = DeviceFile {
            devices: self.devices.clone(),
        };
        if let Err(e) = write_private_json(path, &file) {
            log::warn!("remote: could not save paired devices: {e}");
        }
    }

    pub fn list(&self) -> &[Device] {
        &self.devices
    }

    /// Adds a device and returns the token to hand to the phone once.
    pub fn add(&mut self, name: &str) -> (Device, String) {
        let token = generate_token();
        let device = Device {
            id: uuid::Uuid::new_v4().to_string(),
            name: clean_device_name(name),
            token_hash: hash_token(&token),
            paired_at: now_ms(),
            last_seen: None,
            push: Default::default(),
        };
        self.devices.push(device.clone());
        self.save();
        (device, token)
    }

    /// The device a presented token belongs to. Every stored hash is compared,
    /// match or not, so the time taken does not depend on where it matched.
    pub fn verify(&self, token: &str) -> Option<Device> {
        self.verify_at(token, now_ms())
    }

    /// [`Self::verify`] at a given time: a device idle for longer than
    /// [`DEVICE_IDLE_EXPIRY_MS`] is not accepted.
    pub fn verify_at(&self, token: &str, now: u64) -> Option<Device> {
        let presented = hash_token(token);
        let mut found = None;
        for d in &self.devices {
            if constant_time_eq(presented.as_bytes(), d.token_hash.as_bytes()) {
                found = Some(d);
            }
        }
        found
            .filter(|d| {
                let seen = d.last_seen.unwrap_or(d.paired_at);
                now.saturating_sub(seen) <= DEVICE_IDLE_EXPIRY_MS
            })
            .cloned()
    }

    /// Records activity in memory only; the file is written by the
    /// background flush ([`Self::take_dirty_snapshot`]).
    pub fn touch(&mut self, id: &str, at: u64) {
        if let Some(d) = self.devices.iter_mut().find(|d| d.id == id) {
            if d.last_seen.is_none_or(|prev| {
                at.saturating_sub(prev) >= LAST_SEEN_PERSIST_EVERY_MS
            }) {
                self.dirty = true;
            }
            d.last_seen = Some(at);
        }
    }

    pub fn get(&self, id: &str) -> Option<&Device> {
        self.devices.iter().find(|d| d.id == id)
    }

    /// Changes a device's push setup and saves. False when it is gone.
    pub fn update_push(&mut self, id: &str, f: impl FnOnce(&mut super::push::DevicePush)) -> bool {
        let Some(d) = self.devices.iter_mut().find(|d| d.id == id) else {
            return false;
        };
        f(&mut d.push);
        self.save();
        true
    }

    /// Deletes the device. Returns it so the caller can close its sockets.
    pub fn revoke(&mut self, id: &str) -> Option<Device> {
        let pos = self.devices.iter().position(|d| d.id == id)?;
        let removed = self.devices.remove(pos);
        self.save();
        Some(removed)
    }
}

/// Writes JSON through a temp file and a rename, readable by the owner only
/// on Unix: the file holds token hashes and, for TLS, private keys live beside
/// it.
/// Reads and parses `path`. A missing file is `None` quietly. A file that
/// exists but does not read or parse is logged and renamed to
/// `<name>.corrupt-<ms>` so the next save cannot silently destroy it, then
/// `None`.
pub fn read_json_or_quarantine<T: serde::de::DeserializeOwned>(path: &Path) -> Option<T> {
    let raw = match std::fs::read_to_string(path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return None,
        Err(e) => {
            log::error!("remote: could not read {}: {e}", path.display());
            quarantine(path);
            return None;
        }
    };
    match serde_json::from_str::<T>(&raw) {
        Ok(v) => Some(v),
        Err(e) => {
            log::error!("remote: {} is corrupt ({e}); moving it aside", path.display());
            quarantine(path);
            None
        }
    }
}

/// Moves a bad state file aside (best effort).
pub fn quarantine(path: &Path) {
    let mut name = path.file_name().map(|n| n.to_os_string()).unwrap_or_default();
    name.push(format!(".corrupt-{}", now_ms()));
    let _ = std::fs::rename(path, path.with_file_name(name));
}

pub fn write_private_json<T: Serialize>(path: &Path, value: &T) -> std::io::Result<()> {
    let json = serde_json::to_vec_pretty(value)
        .map_err(|e| std::io::Error::new(std::io::ErrorKind::InvalidData, e))?;
    write_private(path, &json)
}

pub fn write_private(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    // A name of its own per write: two saves of one file at once (a switch
    // flipped twice quickly) shared `x.tmp`, and the second rename then found
    // nothing to move ("os error 2").
    static WRITES: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let tmp = path.with_extension(format!(
        "tmp{}-{}",
        std::process::id(),
        WRITES.fetch_add(1, std::sync::atomic::Ordering::Relaxed)
    ));
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut f = opts.open(&tmp)?;
        f.write_all(bytes)?;
        f.sync_all()?;
    }
    std::fs::rename(&tmp, path).inspect_err(|_| {
        let _ = std::fs::remove_file(&tmp);
    })
}

// ---------------------------------------------------------------------------
// Pairing
// ---------------------------------------------------------------------------

/// The one pairing in progress. Starting another replaces it, so at most one
/// code is ever valid.
#[derive(Debug)]
struct Pairing {
    /// In the QR code and the link.
    code: String,
    /// The short way in, with its own limit on wrong tries.
    typed_code: String,
    typed_misses: u32,
    expires_at: Instant,
    stage: Stage,
}

#[derive(Debug)]
enum Stage {
    /// Shown on the desktop, not yet used.
    Waiting,
    /// A phone used the code; the desktop user has not answered.
    Claimed {
        request_id: String,
        poll_id: String,
        device_name: String,
    },
    /// Confirmed: the token waits for the phone's next poll, once.
    Approved {
        poll_id: String,
        device_id: String,
        token: String,
    },
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PairingStart {
    pub code: String,
    /// [`TYPED_CODE_DIGITS`] digits, to type instead of opening the link.
    pub typed_code: String,
    pub expires_in_ms: u64,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(rename_all = "camelCase")]
pub struct PairingClaim {
    pub request_id: String,
    pub poll_id: String,
    pub device_name: String,
    pub confirm_number: String,
}

#[derive(Debug, Clone, Serialize, PartialEq)]
#[serde(tag = "status", rename_all = "camelCase")]
pub enum PollResult {
    Pending,
    #[serde(rename_all = "camelCase")]
    Approved {
        token: String,
        device_id: String,
    },
    Rejected,
    /// Unknown poll id, expired, or already collected -- deliberately one
    /// answer, so a poll id cannot be probed.
    Expired,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum PairError {
    /// Wrong, expired or already-used code: one answer for all three.
    InvalidCode,
    /// The typed code was guessed at too often; only a new one helps.
    CodeLocked,
    NoSuchRequest,
    /// [`MAX_DEVICES`] phones are already paired.
    TooManyDevices,
}

#[derive(Debug, Default)]
pub struct PairingBook {
    current: Option<Pairing>,
    /// The request last refused, and until when its device may hear so. Kept
    /// apart because the desktop shows the next code right after a refusal.
    refused: Option<(String, Instant)>,
}

impl PairingBook {
    pub fn start(&mut self, now: Instant) -> PairingStart {
        // 16 bytes: unguessable within five minutes at any rate the limiter
        // lets through, and short enough for a QR code a phone reads easily.
        let code = random_b64(16);
        let typed_code = typed_code();
        self.current = Some(Pairing {
            code: code.clone(),
            typed_code: typed_code.clone(),
            typed_misses: 0,
            expires_at: now + PAIRING_TTL,
            stage: Stage::Waiting,
        });
        PairingStart {
            code,
            typed_code,
            expires_in_ms: PAIRING_TTL.as_millis() as u64,
        }
    }

    pub fn cancel(&mut self) {
        self.current = None;
    }

    fn live(&mut self, now: Instant) -> Option<&mut Pairing> {
        if self.current.as_ref().is_some_and(|p| now >= p.expires_at) {
            self.current = None;
        }
        self.current.as_mut()
    }

    /// A device presents the code, from the link or typed. Single use: the
    /// first valid claim moves the pairing on, and any later claim with the
    /// same code fails.
    pub fn claim(
        &mut self,
        code: &str,
        device_name: &str,
        now: Instant,
    ) -> Result<PairingClaim, PairError> {
        let Some(p) = self.live(now) else {
            return Err(PairError::InvalidCode);
        };
        if !matches!(p.stage, Stage::Waiting) {
            return Err(PairError::InvalidCode);
        }
        if !constant_time_eq(code.as_bytes(), p.code.as_bytes()) {
            let typed = read_typed_code(code).ok_or(PairError::InvalidCode)?;
            if p.typed_misses >= TYPED_CODE_TRIES {
                return Err(PairError::CodeLocked);
            }
            if !constant_time_eq(typed.as_bytes(), p.typed_code.as_bytes()) {
                p.typed_misses += 1;
                return Err(if p.typed_misses >= TYPED_CODE_TRIES {
                    PairError::CodeLocked
                } else {
                    PairError::InvalidCode
                });
            }
        }
        let claim = PairingClaim {
            request_id: uuid::Uuid::new_v4().to_string(),
            poll_id: random_b64(24),
            device_name: clean_device_name(device_name),
            confirm_number: confirmation_number(),
        };
        p.stage = Stage::Claimed {
            request_id: claim.request_id.clone(),
            poll_id: claim.poll_id.clone(),
            device_name: claim.device_name.clone(),
        };
        p.expires_at = now + CONFIRM_TTL;
        Ok(claim)
    }

    /// The desktop user's answer. On approval the device is created by
    /// `add_device` and its token parked for the phone's next poll.
    pub fn confirm(
        &mut self,
        request_id: &str,
        approve: bool,
        now: Instant,
        add_device: impl FnOnce(&str) -> (Device, String),
    ) -> Result<Option<Device>, PairError> {
        let Some(p) = self.live(now) else {
            return Err(PairError::NoSuchRequest);
        };
        let Stage::Claimed {
            request_id: rid,
            poll_id,
            device_name,
        } = &p.stage
        else {
            return Err(PairError::NoSuchRequest);
        };
        if rid != request_id {
            return Err(PairError::NoSuchRequest);
        }
        let poll_id = poll_id.clone();
        if approve {
            let (device, token) = add_device(device_name);
            p.expires_at = now + CONFIRM_TTL;
            p.stage = Stage::Approved {
                poll_id,
                device_id: device.id.clone(),
                token,
            };
            Ok(Some(device))
        } else {
            self.refused = Some((poll_id, now + CONFIRM_TTL));
            self.current = None;
            Ok(None)
        }
    }

    /// The phone asks how its request stands. An approved token can be asked
    /// for again for a short while ([`APPROVED_POLL_GRACE`]): the device is
    /// already stored when the phone first asks, and a response lost on a flaky
    /// link must not leave a paired device whose token nobody holds. After the
    /// grace the pairing is gone.
    pub fn poll(&mut self, poll_id: &str, now: Instant) -> PollResult {
        let matches = |id: &str| constant_time_eq(id.as_bytes(), poll_id.as_bytes());
        if self
            .refused
            .as_ref()
            .is_some_and(|(id, until)| now < *until && matches(id))
        {
            self.refused = None;
            return PollResult::Rejected;
        }
        let Some(p) = self.live(now) else {
            return PollResult::Expired;
        };
        match &p.stage {
            Stage::Claimed { poll_id: id, .. } if matches(id) => PollResult::Pending,
            Stage::Approved {
                poll_id: id,
                device_id,
                token,
            } if matches(id) => {
                let result = PollResult::Approved {
                    token: token.clone(),
                    device_id: device_id.clone(),
                };
                p.expires_at = now + APPROVED_POLL_GRACE;
                result
            }
            _ => PollResult::Expired,
        }
    }

    /// Whether any pairing (in any stage) is still live. A poll that comes in
    /// when nothing is live is a late poll after expiry, not a probe.
    pub fn any_live(&mut self, now: Instant) -> bool {
        self.live(now).is_some()
    }

    /// Whether a code is currently shown and unused, for the status view.
    pub fn is_waiting(&mut self, now: Instant) -> bool {
        self.live(now)
            .is_some_and(|p| matches!(p.stage, Stage::Waiting))
    }
}

// ---------------------------------------------------------------------------
// Rate limiting
// ---------------------------------------------------------------------------

/// A sliding-window counter per client IP.
#[derive(Debug)]
pub struct RateLimiter {
    limit: usize,
    window: Duration,
    hits: HashMap<IpAddr, VecDeque<Instant>>,
}

impl RateLimiter {
    pub fn new(limit: usize, window: Duration) -> Self {
        Self {
            limit,
            window,
            hits: HashMap::new(),
        }
    }

    fn prune(&mut self, ip: IpAddr, now: Instant) -> usize {
        let window = self.window;
        let q = self.hits.entry(ip).or_default();
        while q.front().is_some_and(|t| now.duration_since(*t) >= window) {
            q.pop_front();
        }
        q.len()
    }

    /// Whether `ip` is over its limit, without counting this call.
    pub fn is_blocked(&mut self, ip: IpAddr, now: Instant) -> bool {
        let n = self.prune(ip, now);
        if n == 0 {
            self.hits.remove(&ip);
        }
        n >= self.limit
    }

    /// Counts one event and says whether it was still within the limit.
    pub fn hit(&mut self, ip: IpAddr, now: Instant) -> bool {
        let n = self.prune(ip, now);
        if n >= self.limit {
            return false;
        }
        self.hits.entry(ip).or_default().push_back(now);
        // An address that is never seen again is never pruned by its own
        // calls, so a spread of sources would grow the table without end.
        if self.hits.len() > MAX_TRACKED_IPS {
            let window = self.window;
            self.hits
                .retain(|_, q| q.back().is_some_and(|t| now.duration_since(*t) < window));
        }
        true
    }
}

/// Addresses a limiter tracks before it sweeps out the idle ones.
const MAX_TRACKED_IPS: usize = 4096;
