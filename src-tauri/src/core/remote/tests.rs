use std::net::{IpAddr, Ipv4Addr, SocketAddr};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde_json::{json, Value};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::Message;

use super::auth::*;
use super::config::*;
use super::hub::*;
use super::server;
use super::static_files::{self, StaticError};

const IP: IpAddr = IpAddr::V4(Ipv4Addr::new(100, 64, 0, 9));

#[derive(Default)]
struct Recorder {
    rpcs: Mutex<Vec<RpcRequestEvent>>,
    pairings: Mutex<Vec<PairingRequestEvent>>,
    window: bool,
}

impl Frontend for Recorder {
    fn rpc(&self, req: &RpcRequestEvent) -> bool {
        self.rpcs.lock().unwrap().push(req.clone());
        self.window
    }
    fn pairing_request(&self, req: &PairingRequestEvent) {
        self.pairings.lock().unwrap().push(req.clone());
    }
    fn devices_changed(&self) {}
}

fn hub_with(cfg: RemoteConfig) -> (Arc<RemoteHub>, Arc<Recorder>) {
    let rec = Arc::new(Recorder {
        window: true,
        ..Default::default()
    });
    let hub = Arc::new(RemoteHub::new(
        cfg,
        DeviceStore::in_memory(),
        rec.clone(),
        None,
    ));
    (hub, rec)
}

fn hub() -> (Arc<RemoteHub>, Arc<Recorder>) {
    hub_with(RemoteConfig::default())
}

/// Pairs a device end to end through the hub and returns its token.
fn pair(hub: &RemoteHub, name: &str) -> (String, String) {
    let start = hub.start_pairing();
    let claim = hub.claim_pairing(IP, &start.code, name).unwrap();
    let device = hub
        .confirm_pairing(&claim.request_id, true)
        .unwrap()
        .unwrap();
    match hub.poll_pairing(IP, &claim.poll_id) {
        PollResult::Approved { token, device_id } => {
            assert_eq!(device_id, device.id);
            (token, device.id)
        }
        other => panic!("expected approval, got {other:?}"),
    }
}

// -- tokens -------------------------------------------------------------------

#[test]
fn tokens_are_32_random_bytes_base64url() {
    let a = generate_token();
    let b = generate_token();
    assert_ne!(a, b);
    assert_eq!(a.len(), 43); // 32 bytes, unpadded base64url
    assert!(a
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_'));
}

#[test]
fn only_the_hash_is_stored_and_verification_uses_it() {
    let mut store = DeviceStore::in_memory();
    let (device, token) = store.add("Pixel 9");
    assert_eq!(device.token_hash, hash_token(&token));
    assert_ne!(device.token_hash, token);
    assert_eq!(store.verify(&token).map(|d| d.id), Some(device.id));
    assert!(store.verify("not-a-token").is_none());
    assert!(store.verify("").is_none());
}

#[test]
fn a_corrupt_device_file_is_moved_aside_not_overwritten() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("devices.json");
    std::fs::write(&path, "{ not json").unwrap();
    let store = DeviceStore::load(path.clone());
    assert!(store.list().is_empty());
    assert!(!path.exists());
    let kept: Vec<_> = std::fs::read_dir(dir.path())
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name().to_string_lossy().starts_with("devices.json.corrupt-"))
        .collect();
    assert_eq!(kept.len(), 1);
}

#[test]
fn a_corrupt_vapid_file_is_never_replaced() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("vapid.json");
    std::fs::write(&path, "garbage").unwrap();
    assert!(super::push::VapidKey::load_or_create(&path).is_err());
    assert_eq!(std::fs::read_to_string(&path).unwrap(), "garbage");
}

#[test]
fn stored_file_has_no_token() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("devices.json");
    let mut store = DeviceStore::load(path.clone());
    let (_, token) = store.add("Phone");
    let raw = std::fs::read_to_string(&path).unwrap();
    assert!(!raw.contains(&token));
    assert!(raw.contains(&hash_token(&token)));
    // And it loads back.
    assert!(DeviceStore::load(path).verify(&token).is_some());
}

#[test]
fn constant_time_eq_basics() {
    assert!(constant_time_eq(b"abc", b"abc"));
    assert!(!constant_time_eq(b"abc", b"abd"));
    assert!(!constant_time_eq(b"abc", b"abcd"));
}

#[test]
fn device_names_are_cleaned() {
    assert_eq!(clean_device_name("  Pixel\u{7} 9 \n"), "Pixel 9");
    assert_eq!(clean_device_name(""), "Phone");
    assert_eq!(
        clean_device_name(&"x".repeat(200)).chars().count(),
        MAX_DEVICE_NAME_CHARS
    );
}

// -- pairing ------------------------------------------------------------------

#[test]
fn confirmation_number_is_six_digits_and_not_derived_from_the_code() {
    let n = confirmation_number();
    assert_eq!(n.len(), 6);
    assert!(n.chars().all(|c| c.is_ascii_digit()));
    // Random: 20 draws all equal would be a 1-in-10^114 event.
    assert!((0..20).any(|_| confirmation_number() != n));
}

#[test]
fn pairing_code_expires() {
    let mut book = PairingBook::default();
    let t0 = Instant::now();
    let start = book.start(t0);
    assert_eq!(
        book.claim(&start.code, "p", t0 + PAIRING_TTL + Duration::from_secs(1)),
        Err(PairError::InvalidCode)
    );
}

#[test]
fn pairing_code_is_single_use() {
    let mut book = PairingBook::default();
    let t0 = Instant::now();
    let start = book.start(t0);
    assert!(book.claim(&start.code, "first", t0).is_ok());
    assert_eq!(
        book.claim(&start.code, "second", t0),
        Err(PairError::InvalidCode)
    );
}

#[test]
fn wrong_code_is_refused_and_does_not_consume_the_real_one() {
    let mut book = PairingBook::default();
    let t0 = Instant::now();
    let start = book.start(t0);
    assert_eq!(book.claim("guess", "p", t0), Err(PairError::InvalidCode));
    assert!(book.claim(&start.code, "p", t0).is_ok());
}

#[test]
fn a_new_code_replaces_the_old_one() {
    let mut book = PairingBook::default();
    let t0 = Instant::now();
    let old = book.start(t0);
    let _new = book.start(t0);
    assert_eq!(book.claim(&old.code, "p", t0), Err(PairError::InvalidCode));
}

/// A typed code that is not `code`.
fn wrong(code: &str) -> String {
    let first = if code.starts_with('0') { '1' } else { '0' };
    format!("{first}{}", &code[1..])
}

#[test]
fn a_typed_code_pairs_however_it_is_spaced() {
    let t0 = Instant::now();
    for write in [
        |c: &str| c.to_string(),
        |c: &str| format!(" {} {} ", &c[..4], &c[4..]),
        |c: &str| format!("{}-{}", &c[..4], &c[4..]),
    ] {
        let mut book = PairingBook::default();
        let start = book.start(t0);
        assert_eq!(start.typed_code.len(), TYPED_CODE_DIGITS);
        assert!(start.typed_code.chars().all(|c| c.is_ascii_digit()));
        assert!(book.claim(&write(&start.typed_code), "Laptop", t0).is_ok());
        // One pairing, two ways in: neither works a second time.
        assert_eq!(
            book.claim(&start.typed_code, "p", t0),
            Err(PairError::InvalidCode)
        );
        assert_eq!(
            book.claim(&start.code, "p", t0),
            Err(PairError::InvalidCode)
        );
    }
}

#[test]
fn a_typed_code_expires_and_dies_with_a_used_link() {
    let mut book = PairingBook::default();
    let t0 = Instant::now();
    let late = book.start(t0);
    assert_eq!(
        book.claim(
            &late.typed_code,
            "p",
            t0 + PAIRING_TTL + Duration::from_secs(1)
        ),
        Err(PairError::InvalidCode)
    );
    let used = book.start(t0);
    assert!(book.claim(&used.code, "phone", t0).is_ok());
    assert_eq!(
        book.claim(&used.typed_code, "p", t0),
        Err(PairError::InvalidCode)
    );
}

#[test]
fn wrong_typed_codes_lock_the_typed_code_only() {
    let mut book = PairingBook::default();
    let t0 = Instant::now();
    let start = book.start(t0);
    for _ in 1..TYPED_CODE_TRIES {
        assert_eq!(
            book.claim(&wrong(&start.typed_code), "p", t0),
            Err(PairError::InvalidCode)
        );
    }
    assert_eq!(
        book.claim(&wrong(&start.typed_code), "p", t0),
        Err(PairError::CodeLocked)
    );
    // The right one no longer helps either, but the link still does.
    assert_eq!(
        book.claim(&start.typed_code, "p", t0),
        Err(PairError::CodeLocked)
    );
    assert!(book.claim(&start.code, "phone", t0).is_ok());
    // A new code starts over.
    let next = book.start(t0);
    assert!(book.claim(&next.typed_code, "Laptop", t0).is_ok());
}

#[test]
fn what_cannot_be_a_typed_code_uses_up_no_try() {
    let mut book = PairingBook::default();
    let t0 = Instant::now();
    let start = book.start(t0);
    for _ in 0..TYPED_CODE_TRIES * 2 {
        for junk in ["", "1234567", "123456789", "1234567a", "guess"] {
            assert_eq!(book.claim(junk, "p", t0), Err(PairError::InvalidCode));
        }
    }
    assert!(book.claim(&start.typed_code, "Laptop", t0).is_ok());
}

#[test]
fn many_addresses_share_one_limit_on_typed_codes() {
    let (hub, rec) = hub();
    let start = hub.start_pairing();
    for n in 1..=TYPED_CODE_TRIES {
        let ip = IpAddr::from([192, 168, 1, n as u8]);
        let _ = hub.claim_pairing(ip, &wrong(&start.typed_code), "p");
    }
    assert_eq!(
        hub.claim_pairing(IP, &start.typed_code, "p").unwrap_err(),
        ClaimError::CodeLocked
    );
    assert!(rec.pairings.lock().unwrap().is_empty());
}

#[test]
fn nothing_is_issued_until_the_desktop_confirms() {
    let mut book = PairingBook::default();
    let t0 = Instant::now();
    let start = book.start(t0);
    let claim = book.claim(&start.code, "Pixel", t0).unwrap();
    assert_eq!(claim.confirm_number.len(), 6);
    assert_eq!(book.poll(&claim.poll_id, t0), PollResult::Pending);
    // A wrong poll id learns nothing.
    assert_eq!(book.poll("other", t0), PollResult::Expired);
    let mut store = DeviceStore::in_memory();
    let device = book
        .confirm(&claim.request_id, true, t0, |n| store.add(n))
        .unwrap()
        .unwrap();
    assert_eq!(device.name, "Pixel");
    let token = match book.poll(&claim.poll_id, t0) {
        PollResult::Approved { token, .. } => token,
        other => panic!("{other:?}"),
    };
    assert!(store.verify(&token).is_some());
    // A lost response can be retried for a short while, with the same token,
    // and after that the pairing is gone.
    match book.poll(&claim.poll_id, t0) {
        PollResult::Approved { token: again, .. } => assert_eq!(again, token),
        other => panic!("{other:?}"),
    }
    assert_eq!(
        book.poll(&claim.poll_id, t0 + APPROVED_POLL_GRACE + Duration::from_secs(1)),
        PollResult::Expired
    );
}

#[test]
fn a_refused_device_hears_it_even_when_a_new_code_is_out() {
    let mut book = PairingBook::default();
    let t0 = Instant::now();
    let start = book.start(t0);
    let claim = book.claim(&start.code, "Laptop", t0).unwrap();
    let nobody = |_: &str| -> (Device, String) { panic!("no device for a refusal") };
    assert!(book
        .confirm(&claim.request_id, false, t0, nobody)
        .unwrap()
        .is_none());
    // The desktop shows the next code at once, before the page has asked.
    let next = book.start(t0);
    assert_eq!(book.poll(&claim.poll_id, t0), PollResult::Rejected);
    assert_eq!(book.poll(&claim.poll_id, t0), PollResult::Expired);
    // Hearing about the old request leaves the new code alone.
    assert!(book.claim(&next.typed_code, "Laptop", t0).is_ok());
}

#[test]
fn rejected_pairing_issues_nothing() {
    let mut book = PairingBook::default();
    let t0 = Instant::now();
    let start = book.start(t0);
    let claim = book.claim(&start.code, "p", t0).unwrap();
    let mut added = false;
    assert_eq!(
        book.confirm(&claim.request_id, false, t0, |n| {
            added = true;
            DeviceStore::in_memory().add(n)
        }),
        Ok(None)
    );
    assert!(!added);
    assert_eq!(book.poll(&claim.poll_id, t0), PollResult::Rejected);
}

#[test]
fn unconfirmed_claim_expires() {
    let mut book = PairingBook::default();
    let t0 = Instant::now();
    let start = book.start(t0);
    let claim = book.claim(&start.code, "p", t0).unwrap();
    let late = t0 + CONFIRM_TTL + Duration::from_secs(1);
    assert_eq!(
        book.confirm(&claim.request_id, true, late, |n| DeviceStore::in_memory()
            .add(n)),
        Err(PairError::NoSuchRequest)
    );
}

#[test]
fn confirm_with_wrong_request_id_fails() {
    let mut book = PairingBook::default();
    let t0 = Instant::now();
    let start = book.start(t0);
    book.claim(&start.code, "p", t0).unwrap();
    assert_eq!(
        book.confirm("nope", true, t0, |n| DeviceStore::in_memory().add(n)),
        Err(PairError::NoSuchRequest)
    );
}

#[test]
fn hub_pairing_notifies_the_window() {
    let (hub, rec) = hub();
    let (token, _) = pair(&hub, "Pixel 9");
    let seen = rec.pairings.lock().unwrap();
    assert_eq!(seen.len(), 1);
    assert_eq!(seen[0].device_name, "Pixel 9");
    assert!(hub.authenticate(Some(&token), IP).is_some());
}

// -- revoke / auth ------------------------------------------------------------

#[test]
fn revoked_token_stops_working() {
    let (hub, _) = hub();
    let (token, id) = pair(&hub, "p");
    let mut rx = hub.subscribe_revocations();
    assert!(hub.revoke(&id));
    assert_eq!(rx.try_recv().unwrap(), id);
    assert!(hub.authenticate(Some(&token), IP).is_none());
    assert!(!hub.revoke(&id));
}

#[test]
fn repeated_auth_failures_block_the_ip() {
    let (hub, _) = hub();
    let other: IpAddr = "100.64.0.10".parse().unwrap();
    for _ in 0..AUTH_FAIL_LIMIT {
        assert!(!hub.is_blocked(IP));
        hub.authenticate(Some("wrong"), IP);
    }
    assert!(hub.is_blocked(IP));
    assert!(!hub.is_blocked(other));
}

// -- rate limit ---------------------------------------------------------------

#[test]
fn rate_limiter_window_slides() {
    let mut rl = RateLimiter::new(3, Duration::from_secs(10));
    let t0 = Instant::now();
    assert!(rl.hit(IP, t0));
    assert!(rl.hit(IP, t0));
    assert!(rl.hit(IP, t0));
    assert!(!rl.hit(IP, t0));
    assert!(rl.is_blocked(IP, t0));
    assert!(rl.hit(IP, t0 + Duration::from_secs(10)));
}

#[test]
fn pairing_attempts_are_rate_limited() {
    let (hub, _) = hub();
    hub.start_pairing();
    for _ in 0..PAIR_LIMIT {
        assert_eq!(
            hub.claim_pairing(IP, "guess", "p").unwrap_err(),
            ClaimError::InvalidCode
        );
    }
    assert_eq!(
        hub.claim_pairing(IP, "guess", "p").unwrap_err(),
        ClaimError::RateLimited
    );
}

// -- policy / rpc -------------------------------------------------------------

#[test]
fn method_names_are_validated() {
    assert!(valid_method("sessions.list"));
    assert!(valid_method("status"));
    assert!(!valid_method(""));
    assert!(!valid_method("Sessions"));
    assert!(!valid_method("a/b"));
    assert!(!valid_method(&"a".repeat(65)));
}

#[test]
fn approvals_policy_is_enforced() {
    let mut cfg = RemoteConfig::default();
    let once = json!({ "scope": "once" });
    let always = json!({ "scope": "always" });
    assert!(check_policy("sessions.list", &always, &cfg).is_ok());
    assert!(check_policy("approvals.respond", &once, &cfg).is_ok());
    assert!(check_policy("approvals.respond", &always, &cfg).is_err());
    assert!(check_policy("approvals.alwaysAllow", &once, &cfg).is_err());
    cfg.allow_always_allow = true;
    assert!(check_policy("approvals.respond", &always, &cfg).is_ok());
    cfg.allow_approvals = false;
    assert!(check_policy("approvals.respond", &once, &cfg).is_err());
    assert!(check_policy("approvals.list", &Value::Null, &cfg).is_err());
}

#[test]
fn bypass_mode_needs_both_approval_switches() {
    let mut cfg = RemoteConfig::default();
    let send = json!({ "id": "s1", "mode": "bypass" });
    let set = json!({ "scope": "cowork", "id": "s1", "mode": "Bypass" });
    let ask = json!({ "scope": "cowork", "id": "s1", "mode": "ask" });
    cfg.allow_approvals = true;
    cfg.allow_always_allow = false;
    assert!(check_policy("cowork.send", &send, &cfg).is_err());
    assert!(check_policy("settings.set", &set, &cfg).is_err());
    assert!(check_policy("settings.set", &ask, &cfg).is_ok());
    cfg.allow_always_allow = true;
    assert!(check_policy("cowork.send", &send, &cfg).is_ok());
    cfg.allow_approvals = false;
    assert!(check_policy("settings.set", &set, &cfg).is_err());
}

#[tokio::test]
async fn rpc_round_trips_through_the_window() {
    let (hub, rec) = hub();
    let (token, _) = pair(&hub, "p");
    let device = hub.authenticate(Some(&token), IP).unwrap();
    let h = hub.clone();
    let call = tokio::spawn(async move { h.rpc(&device, "status", json!({})).await });
    // Wait for the window to be asked.
    let id = loop {
        if let Some(r) = rec.rpcs.lock().unwrap().first() {
            break r.id.clone();
        }
        tokio::task::yield_now().await;
    };
    assert!(hub.respond(&id, Ok(json!({ "ok": 1 }))));
    assert_eq!(call.await.unwrap().unwrap().unwrap(), json!({ "ok": 1 }));
    // A second answer finds nothing waiting.
    assert!(!hub.respond(&id, Ok(Value::Null)));
}

#[tokio::test]
async fn rpc_times_out_and_forbidden_never_reaches_the_window() {
    let (hub, rec) = hub();
    let (token, _) = pair(&hub, "p");
    let device = hub.authenticate(Some(&token), IP).unwrap();
    let r = hub
        .rpc_with_timeout(&device, "status", json!({}), Duration::from_millis(20))
        .await;
    assert_eq!(r.unwrap_err(), RpcReject::Timeout);
    let n = rec.rpcs.lock().unwrap().len();
    let r = hub
        .rpc(&device, "approvals.respond", json!({ "scope": "always" }))
        .await;
    assert!(matches!(r, Err(RpcReject::Forbidden(_))));
    assert_eq!(rec.rpcs.lock().unwrap().len(), n);
}

// -- static files -------------------------------------------------------------

#[test]
fn static_paths_cannot_escape_the_root() {
    for bad in [
        "../secret",
        "a/../../b",
        "%2e%2e/x",
        "..%2fx",
        "a\\..\\b",
        "C:/x",
        "%00",
        "%zz",
    ] {
        assert_eq!(
            static_files::sanitize(bad),
            Err(StaticError::Forbidden),
            "{bad}"
        );
    }
    assert_eq!(
        static_files::sanitize("a/./b.js").unwrap(),
        std::path::PathBuf::from("a/b.js")
    );
}

#[test]
fn static_resolve_serves_inside_root_and_falls_back_to_index() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("m");
    std::fs::create_dir_all(root.join("assets")).unwrap();
    std::fs::write(root.join("index.html"), "<html>").unwrap();
    std::fs::write(root.join("assets/app.js"), "x").unwrap();
    std::fs::write(dir.path().join("secret.txt"), "s").unwrap();
    let real_root = root.canonicalize().unwrap();
    assert_eq!(
        static_files::resolve(&root, "assets/app.js").unwrap(),
        real_root.join("assets/app.js")
    );
    assert_eq!(
        static_files::resolve(&root, "").unwrap(),
        real_root.join("index.html")
    );
    assert_eq!(
        static_files::resolve(&root, "chat/123").unwrap(),
        real_root.join("index.html")
    );
    assert_eq!(
        static_files::resolve(&root, "missing.js"),
        Err(StaticError::NotFound)
    );
    assert_eq!(
        static_files::resolve(&root, "../secret.txt"),
        Err(StaticError::Forbidden)
    );
    #[cfg(unix)]
    {
        std::os::unix::fs::symlink(dir.path().join("secret.txt"), root.join("link.txt")).unwrap();
        assert_eq!(
            static_files::resolve(&root, "link.txt"),
            Err(StaticError::Forbidden)
        );
    }
}

#[test]
fn content_types() {
    use std::path::Path;
    assert_eq!(
        static_files::content_type(Path::new("a.JS")),
        "text/javascript; charset=utf-8"
    );
    assert_eq!(
        static_files::content_type(Path::new("a.svg")),
        "image/svg+xml"
    );
    assert_eq!(
        static_files::content_type(Path::new("a")),
        "application/octet-stream"
    );
}

// -- interface / transport ----------------------------------------------------

#[test]
fn tailscale_range() {
    assert!(is_tailscale_ip("100.64.0.1".parse().unwrap()));
    assert!(is_tailscale_ip("100.127.255.254".parse().unwrap()));
    assert!(!is_tailscale_ip("100.128.0.1".parse().unwrap()));
    assert!(!is_tailscale_ip("100.63.0.1".parse().unwrap()));
    assert!(is_private_lan_ip("192.168.1.2".parse().unwrap()));
    assert!(is_private_lan_ip("10.0.0.2".parse().unwrap()));
    assert!(!is_private_lan_ip("8.8.8.8".parse().unwrap()));
    assert!(!is_private_lan_ip("100.64.0.1".parse().unwrap()));
}

#[test]
fn bind_address_selection_never_widens() {
    let ts = Some("100.101.1.2".parse().unwrap());
    let lan = Some("192.168.1.20".parse().unwrap());
    assert_eq!(
        select_bind_ip(Interface::Tailscale, ts, lan),
        Ok("100.101.1.2".parse().unwrap())
    );
    assert_eq!(
        select_bind_ip(Interface::Lan, ts, lan),
        Ok("192.168.1.20".parse().unwrap())
    );
    assert_eq!(
        select_bind_ip(Interface::Localhost, None, None),
        Ok(Ipv4Addr::LOCALHOST)
    );
    assert!(select_bind_ip(Interface::Tailscale, None, lan).is_err());
    assert!(select_bind_ip(Interface::Lan, ts, None).is_err());
    // A detected address outside the interface's range is refused.
    assert!(select_bind_ip(Interface::Tailscale, lan, lan).is_err());
    assert!(select_bind_ip(
        Interface::Lan,
        Some("8.8.8.8".parse().unwrap()),
        Some("8.8.8.8".parse().unwrap())
    )
    .is_err());
    assert!(select_bind_ip(Interface::Lan, None, Some(Ipv4Addr::UNSPECIFIED)).is_err());
}

#[test]
fn transport_plan() {
    assert_eq!(
        plan_tls(Interface::Lan, false, false),
        TlsSource::SelfSigned
    );
    assert_eq!(plan_tls(Interface::Lan, true, false), TlsSource::Custom);
    assert_eq!(
        plan_tls(Interface::Tailscale, false, true),
        TlsSource::Tailscale
    );
    assert_eq!(
        plan_tls(Interface::Tailscale, false, false),
        TlsSource::None
    );
    assert_eq!(
        plan_tls(Interface::Localhost, false, false),
        TlsSource::None
    );
}

#[test]
fn config_defaults_and_validation() {
    let cfg = RemoteConfig::default();
    assert!(!cfg.enabled);
    assert_eq!(cfg.port, DEFAULT_PORT);
    assert!(!cfg.allow_always_allow);
    assert!(cfg.validate().is_ok());
    assert!(RemoteConfig {
        port: 80,
        ..cfg.clone()
    }
    .validate()
    .is_err());
    assert!(RemoteConfig {
        cert_path: Some("a".into()),
        ..cfg.clone()
    }
    .validate()
    .is_err());
}

#[test]
fn self_signed_certificate_is_reused_for_the_same_address() {
    let dir = tempfile::tempdir().unwrap();
    let a = super::tls::self_signed(dir.path(), "192.168.1.20", None).unwrap();
    let b = super::tls::self_signed(dir.path(), "192.168.1.20", None).unwrap();
    assert_eq!(a.fingerprint, b.fingerprint);
    assert_eq!(a.fingerprint.split(':').count(), 32);
    let c = super::tls::self_signed(dir.path(), "192.168.1.21", None).unwrap();
    assert_ne!(a.fingerprint, c.fingerprint);
    // A custom host name is part of what the certificate is for.
    let d = super::tls::self_signed(dir.path(), "192.168.1.21", Some("flint.home")).unwrap();
    assert_ne!(c.fingerprint, d.fingerprint);
    let e = super::tls::self_signed(dir.path(), "192.168.1.21", Some("flint.home")).unwrap();
    assert_eq!(d.fingerprint, e.fingerprint);
}

/// The host's allow-list is exactly the protocol's method table: a method
/// missing here would break the phone, an extra one would reach the window
/// without being part of the protocol.
#[test]
fn phone_methods_match_the_protocol_table() {
    let table = std::fs::read_to_string(
        std::path::Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("../web-app/src/lib/remote/protocolRequests.ts"),
    )
    .expect("the remote protocol table");
    let body = table
        .split("export type RemoteMethods = {")
        .nth(1)
        .and_then(|rest| rest.split("\n}").next())
        .expect("the RemoteMethods block");
    let mut listed: Vec<String> = body
        .lines()
        .filter_map(|line| {
            let rest = line.strip_prefix("  ")?;
            if rest.starts_with(' ') || rest.starts_with('/') || rest.starts_with('*') {
                return None;
            }
            let key = rest.split(':').next()?.trim().trim_matches('\'');
            valid_method(key).then(|| key.to_string())
        })
        .collect();
    listed.sort();
    assert!(listed.len() > 40, "parsed too few methods: {listed:?}");
    let mine: Vec<String> = PHONE_METHODS.iter().map(|m| m.to_string()).collect();
    assert_eq!(mine, listed);
    let mut sorted = mine.clone();
    sorted.sort();
    assert_eq!(mine, sorted, "PHONE_METHODS must stay sorted for binary search");
}

#[tokio::test]
async fn a_method_outside_the_protocol_never_reaches_the_window() {
    assert!(phone_callable("chat.send"));
    assert!(phone_callable("status"));
    assert!(!phone_callable("permissions.grant"));
    assert!(!phone_callable("settings.setPermissionMode"));
    let (hub, rec) = hub();
    let (token, _) = pair(&hub, "p");
    let device = hub.authenticate(Some(&token), IP).unwrap();
    let refused = hub.rpc(&device, "permissions.grant", json!({})).await;
    assert_eq!(refused.unwrap_err(), RpcReject::BadMethod);
    assert!(rec.rpcs.lock().unwrap().is_empty(), "the window saw a refused call");
}

#[test]
fn self_signed_certificate_is_bounded_and_replaced_near_its_end() {
    use super::tls::{self_signed_at, self_signed_expiry, SELF_SIGNED_VALIDITY_DAYS};
    let dir = tempfile::tempdir().unwrap();
    let day = chrono::Duration::days(1);
    let t0 = chrono::Utc::now();
    let a = self_signed_at(dir.path(), "192.168.1.20", None, t0).unwrap();
    let expiry = self_signed_expiry(dir.path()).unwrap();
    assert!(expiry <= t0 + day * SELF_SIGNED_VALIDITY_DAYS as i32 + day);
    assert!(expiry > t0 + day * 365);
    assert!(SELF_SIGNED_VALIDITY_DAYS <= 825, "Apple refuses longer server certificates");

    // Kept for most of its life, so a trusting phone keeps trusting it.
    let b = self_signed_at(dir.path(), "192.168.1.20", None, t0 + day * 300).unwrap();
    assert_eq!(a.fingerprint, b.fingerprint);
    // Replaced once inside the renewal window, then kept again.
    let c = self_signed_at(dir.path(), "192.168.1.20", None, expiry - day * 10).unwrap();
    assert_ne!(a.fingerprint, c.fingerprint);
    assert!(self_signed_expiry(dir.path()).unwrap() > expiry + day * 300);
    let d = self_signed_at(dir.path(), "192.168.1.20", None, expiry - day * 9).unwrap();
    assert_eq!(c.fingerprint, d.fingerprint);
}

/// A certificate made before expiry dates were recorded counts from the day
/// it was written, so an upgrade does not replace a recent one at once.
#[test]
fn a_certificate_without_a_recorded_expiry_counts_from_when_it_was_made() {
    use super::tls::{self_signed_at, self_signed_expiry, SELF_SIGNED_VALIDITY_DAYS};
    let dir = tempfile::tempdir().unwrap();
    let now = chrono::Utc::now();
    let a = self_signed_at(dir.path(), "10.0.0.2", None, now).unwrap();
    std::fs::remove_file(dir.path().join("lan-cert.expires")).unwrap();
    let derived = self_signed_expiry(dir.path()).unwrap();
    let made = derived - chrono::Duration::days(SELF_SIGNED_VALIDITY_DAYS);
    assert!((made - now).num_minutes().abs() < 5, "{made} vs {now}");
    let b = self_signed_at(dir.path(), "10.0.0.2", None, now).unwrap();
    assert_eq!(a.fingerprint, b.fingerprint);

    // One written long ago is replaced.
    let old = std::time::SystemTime::now() - std::time::Duration::from_secs(400 * 24 * 3600);
    std::fs::File::options()
        .write(true)
        .open(dir.path().join("lan-cert.pem"))
        .unwrap()
        .set_modified(old)
        .unwrap();
    let c = self_signed_at(dir.path(), "10.0.0.2", None, now).unwrap();
    assert_ne!(a.fingerprint, c.fingerprint);
    assert!(dir.path().join("lan-cert.expires").exists());
}

#[test]
fn custom_host_name_is_normalized_and_validated() {
    let with = |h: &str| RemoteConfig {
        custom_host: Some(h.into()),
        ..RemoteConfig::default()
    };
    assert_eq!(RemoteConfig::default().custom_host(), None);
    assert_eq!(with("   ").custom_host(), None);
    assert!(with("   ").validate().is_ok());
    assert_eq!(
        with(" Flint.Example.com ").custom_host().as_deref(),
        Some("flint.example.com")
    );
    for ok in ["flint.example.com", "desk", "my-pc.tailnet.ts.net", "192.168.1.20"] {
        assert!(with(ok).validate().is_ok(), "{ok}");
    }
    for bad in [
        "http://flint.example.com",
        "flint.example.com:1340",
        "flint.example.com/m",
        "flint example.com",
        "-flint.example.com",
        "flint..example.com",
        "user@flint.example.com",
    ] {
        assert!(with(bad).validate().is_err(), "{bad}");
    }
}

#[test]
fn listener_accepts_the_custom_host_name_and_nothing_else() {
    let l = server::Listener::new(
        true,
        "100.64.0.2:1340".parse().unwrap(),
        &["desk.tailnet.ts.net".to_string(), "Flint.Example.com".to_string()],
    );
    for host in ["100.64.0.2:1340", "desk.tailnet.ts.net:1340", "flint.example.com:1340"] {
        assert!(l.hosts.contains(host), "{host}");
    }
    assert!(!l.hosts.contains("evil.example.com:1340"));
    assert!(!l.hosts.contains("flint.example.com"));
}

#[test]
fn gzip_is_used_only_when_the_browser_takes_it() {
    for (header, yes) in [
        ("gzip, deflate, br", true),
        ("br;q=1.0, GZIP;q=0.8", true),
        ("", false),
        ("br, deflate", false),
        ("gzip;q=0", false),
        ("gzip; q=0.0, br", false),
        ("x-gzip-like", false),
    ] {
        assert_eq!(static_files::accepts_gzip(header), yes, "{header:?}");
    }
}

// -- HTTP server --------------------------------------------------------------

async fn serve(hub: Arc<RemoteHub>) -> (server::RunningServer, SocketAddr) {
    let s = server::start(hub, "127.0.0.1:0".parse().unwrap(), None, Vec::new())
        .await
        .unwrap();
    let addr = s.addr;
    (s, addr)
}

fn client() -> reqwest::Client {
    reqwest::Client::builder().no_proxy().build().unwrap()
}

#[tokio::test]
async fn http_requires_a_token_and_the_right_host_and_origin() {
    let (hub, _) = hub();
    let (token, _) = pair(&hub, "Pixel");
    let (srv, addr) = serve(hub.clone()).await;
    let base = format!("http://{addr}/remote/v1");
    let c = client();

    let r = c.get(format!("{base}/me")).send().await.unwrap();
    assert_eq!(r.status(), 401);
    let r = c
        .get(format!("{base}/me"))
        .bearer_auth("wrong")
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 401);
    let r = c
        .get(format!("{base}/me"))
        .bearer_auth(&token)
        .send()
        .await
        .unwrap();
    assert_eq!(r.status(), 200);
    assert_eq!(r.json::<Value>().await.unwrap()["name"], "Pixel");
    assert_eq!(
        c.get(format!("{base}/me"))
            .bearer_auth(&token)
            .header("host", "evil.example:1340")
            .send()
            .await
            .unwrap()
            .status(),
        421
    );
    assert_eq!(
        c.get(format!("{base}/me"))
            .bearer_auth(&token)
            .header("origin", "http://evil.example")
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    assert_eq!(
        c.get(format!("{base}/me"))
            .bearer_auth(&token)
            .header("origin", format!("http://{addr}"))
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    // The query string is never a credential.
    assert_eq!(
        c.get(format!("{base}/me?token={token}"))
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    // Placeholder page and traversal.
    let r = c.get(format!("http://{addr}/m/")).send().await.unwrap();
    assert_eq!(r.status(), 200);
    assert!(r.headers()["content-type"]
        .to_str()
        .unwrap()
        .starts_with("text/html"));
    assert_eq!(
        c.get(format!("http://{addr}/m/..%2fsecret"))
            .send()
            .await
            .unwrap()
            .status(),
        403
    );
    // Unpair self.
    assert_eq!(
        c.delete(format!("{base}/me"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    assert_eq!(
        c.get(format!("{base}/me"))
            .bearer_auth(&token)
            .send()
            .await
            .unwrap()
            .status(),
        401
    );
    srv.stop();
}

#[tokio::test]
async fn page_files_are_packed_and_kept_by_the_browser() {
    use std::io::Read;
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("mobile");
    std::fs::create_dir_all(root.join("assets")).unwrap();
    std::fs::create_dir_all(root.join("images")).unwrap();
    let script = "export const word = 'lighthouse';\n".repeat(500);
    std::fs::write(root.join("index.html"), "<!doctype html>".repeat(200)).unwrap();
    std::fs::write(root.join("sw.js"), &script).unwrap();
    std::fs::write(root.join("assets/app-Ab12Cd34.js"), &script).unwrap();
    std::fs::write(root.join("assets/tiny-Ab12Cd34.js"), "1").unwrap();
    std::fs::write(root.join("assets/font-Ab12Cd34.woff2"), vec![7u8; 4000]).unwrap();
    std::fs::write(root.join("images/mark.png"), vec![7u8; 4000]).unwrap();
    let (cfg, rec) = (RemoteConfig::default(), Arc::new(Recorder::default()));
    let hub = Arc::new(
        RemoteHub::new(cfg, DeviceStore::in_memory(), rec, None).with_static_dirs(vec![root]),
    );
    let (srv, addr) = serve(hub).await;
    let get = |path: &str, encoding: &'static str| {
        let req = client()
            .get(format!("http://{addr}/m/{path}"))
            .header("accept-encoding", encoding);
        async move { req.send().await.unwrap() }
    };
    let head = |r: &reqwest::Response, name: &str| {
        r.headers()
            .get(name)
            .map(|v| v.to_str().unwrap().to_string())
    };

    // Text is packed for a browser that takes it, and is the same file.
    let r = get("assets/app-Ab12Cd34.js", "gzip, deflate, br").await;
    assert_eq!(head(&r, "content-encoding").as_deref(), Some("gzip"));
    assert_eq!(head(&r, "vary").as_deref(), Some("accept-encoding"));
    assert!(head(&r, "content-type")
        .unwrap()
        .starts_with("text/javascript"));
    // Its name changes with its content, so the browser never asks again.
    assert_eq!(
        head(&r, "cache-control").as_deref(),
        Some("public, max-age=31536000, immutable")
    );
    let packed = r.bytes().await.unwrap();
    assert!(packed.len() < script.len() / 10, "{}", packed.len());
    let mut text = String::new();
    flate2::read::GzDecoder::new(&packed[..])
        .read_to_string(&mut text)
        .unwrap();
    assert_eq!(text, script);

    // Anyone else gets it as it is, and a cache in between is told so.
    let r = get("assets/app-Ab12Cd34.js", "identity").await;
    assert_eq!(head(&r, "content-encoding"), None);
    assert_eq!(head(&r, "vary").as_deref(), Some("accept-encoding"));
    assert_eq!(r.text().await.unwrap(), script);

    // Nothing to win: too small, or packed already.
    for path in [
        "assets/tiny-Ab12Cd34.js",
        "assets/font-Ab12Cd34.woff2",
        "images/mark.png",
    ] {
        let r = get(path, "gzip").await;
        assert_eq!(head(&r, "content-encoding"), None, "{path}");
    }

    // Same name, new content after an update: these are asked for again.
    for (path, kept) in [
        ("", "no-store"),
        ("chat/12", "no-store"),
        ("sw.js", "no-store"),
        ("images/mark.png", "public, max-age=3600"),
    ] {
        let r = get(path, "gzip").await;
        assert_eq!(head(&r, "cache-control").as_deref(), Some(kept), "{path}");
    }
    srv.stop();
}

#[tokio::test]
async fn http_pairing_flow() {
    let (hub, rec) = hub();
    let (srv, addr) = serve(hub.clone()).await;
    let base = format!("http://{addr}/remote/v1");
    let c = client();
    let start = hub.start_pairing();
    let r: Value = c
        .post(format!("{base}/pair"))
        .json(&json!({ "code": start.code, "deviceName": "Pixel" }))
        .send()
        .await
        .unwrap()
        .json()
        .await
        .unwrap();
    assert_eq!(r["confirmNumber"].as_str().unwrap().len(), 6);
    let poll = r["pollId"].as_str().unwrap().to_string();
    let status = |poll: String| {
        let c = c.clone();
        let base = base.clone();
        async move {
            c.get(format!("{base}/pair/status"))
                .header("x-flint-pairing", poll)
                .send()
                .await
                .unwrap()
                .json::<Value>()
                .await
                .unwrap()
        }
    };
    assert_eq!(status(poll.clone()).await["status"], "pending");
    let req = rec.pairings.lock().unwrap()[0].clone();
    hub.confirm_pairing(&req.request_id, true).unwrap();
    let approved = status(poll.clone()).await;
    assert_eq!(approved["status"], "approved");
    let token = approved["token"].as_str().unwrap();
    assert_eq!(
        c.get(format!("{base}/me"))
            .bearer_auth(token)
            .send()
            .await
            .unwrap()
            .status(),
        200
    );
    // Reusing the code fails.
    let again = c
        .post(format!("{base}/pair"))
        .json(&json!({ "code": start.code, "deviceName": "Other" }))
        .send()
        .await
        .unwrap();
    assert_eq!(again.status(), 401);
    srv.stop();
}

#[tokio::test]
async fn http_pairing_with_a_typed_code() {
    let (hub, rec) = hub();
    let (srv, addr) = serve(hub.clone()).await;
    let base = format!("http://{addr}/remote/v1");
    let c = client();
    let post = |code: String| {
        c.post(format!("{base}/pair"))
            .json(&json!({ "code": code, "deviceName": "Laptop" }))
            .send()
    };
    let start = hub.start_pairing();
    for n in 1..=TYPED_CODE_TRIES {
        let r = post(wrong(&start.typed_code)).await.unwrap();
        assert_eq!(r.status(), 401);
        let body: Value = r.json().await.unwrap();
        let want = if n < TYPED_CODE_TRIES {
            "invalid_code"
        } else {
            "code_locked"
        };
        assert_eq!(body["error"]["code"], want);
        assert!(body.get("computerName").is_none());
    }
    let start = hub.start_pairing();
    let r: Value = post(start.typed_code).await.unwrap().json().await.unwrap();
    assert_eq!(r["status"], "pending");
    // A typed code brings no name along, unlike the link.
    assert_eq!(r["computerName"].as_str(), computer_name().as_deref());
    assert_eq!(rec.pairings.lock().unwrap()[0].device_name, "Laptop");
    srv.stop();
}

#[tokio::test]
async fn websocket_auth_events_and_revocation() {
    let (hub, _) = hub();
    let (token, id) = pair(&hub, "Pixel");
    let (srv, addr) = serve(hub.clone()).await;
    let url = format!("ws://{addr}/remote/v1/events");

    // A bad subprotocol token is refused before the upgrade.
    let mut bad = url.clone().into_client_request().unwrap();
    bad.headers_mut().insert(
        "sec-websocket-protocol",
        "flint-remote.v1, flint-auth.wrong".parse().unwrap(),
    );
    assert!(tokio_tungstenite::connect_async(bad).await.is_err());

    // First-message auth.
    let (mut ws, _) = tokio_tungstenite::connect_async(url.clone()).await.unwrap();
    ws.send(Message::Text(
        json!({ "type": "auth", "token": token }).to_string().into(),
    ))
    .await
    .unwrap();
    let ready: Value = match ws.next().await.unwrap().unwrap() {
        Message::Text(t) => serde_json::from_str(&t).unwrap(),
        m => panic!("{m:?}"),
    };
    assert_eq!(ready["type"], "ready");
    ws.send(Message::Text(
        json!({ "type": "subscribe", "topics": ["t1"] })
            .to_string()
            .into(),
    ))
    .await
    .unwrap();
    // Let the subscription land before emitting.
    ws.send(Message::Text(json!({ "type": "ping" }).to_string().into()))
        .await
        .unwrap();
    let _pong = ws.next().await;

    hub.emit(OutboundEvent {
        topic: Some("t2".into()),
        event: json!({ "type": "hidden" }),
    });
    hub.emit(OutboundEvent {
        topic: Some("t1".into()),
        event: json!({ "type": "shown" }),
    });
    let ev: Value = match ws.next().await.unwrap().unwrap() {
        Message::Text(t) => serde_json::from_str(&t).unwrap(),
        m => panic!("{m:?}"),
    };
    assert_eq!(ev["event"]["type"], "shown");
    assert!(hub.list_devices()[0].connected);

    // Revoking closes the socket now.
    hub.revoke(&id);
    let closed = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match ws.next().await {
                Some(Ok(Message::Close(_))) | None | Some(Err(_)) => break,
                _ => {}
            }
        }
    })
    .await;
    assert!(closed.is_ok());
    srv.stop();
}

#[tokio::test]
async fn websocket_subprotocol_auth() {
    let (hub, _) = hub();
    let (token, _) = pair(&hub, "Pixel");
    let (srv, addr) = serve(hub.clone()).await;
    let mut req = format!("ws://{addr}/remote/v1/events")
        .into_client_request()
        .unwrap();
    req.headers_mut().insert(
        "sec-websocket-protocol",
        format!("flint-remote.v1, flint-auth.{token}")
            .parse()
            .unwrap(),
    );
    let (mut ws, resp) = tokio_tungstenite::connect_async(req).await.unwrap();
    assert_eq!(resp.headers()["sec-websocket-protocol"], "flint-remote.v1");
    let first = ws.next().await.unwrap().unwrap();
    assert!(first.to_text().unwrap().contains("ready"));
    srv.stop();
}

#[test]
fn pairing_url_carries_code_and_name_in_the_fragment() {
    use super::commands::pairing_url;
    assert_eq!(
        pairing_url("https://desk.tailnet.ts.net:1340", "abc123", None),
        "https://desk.tailnet.ts.net:1340/m/#pair=abc123"
    );
    assert_eq!(
        pairing_url("http://100.64.0.2:1340", "abc123", Some("Jo's Desk PC")),
        "http://100.64.0.2:1340/m/#pair=abc123&name=Jo%27s+Desk+PC"
    );
}

/// The phone app is looked up when a phone asks. Deciding once at start left an
/// install whose files arrived a moment later (an update replacing them)
/// serving the placeholder until the next restart.
#[test]
fn phone_app_is_found_when_it_appears_after_start() {
    use super::commands::phone_app_dirs;
    let tmp = tempfile::tempdir().unwrap();
    let dirs = phone_app_dirs(&[tmp.path().to_path_buf(), tmp.path().to_path_buf()]);
    assert_eq!(
        dirs,
        vec![tmp.path().join("resources").join("mobile"), tmp.path().join("mobile")]
    );
    let hub = RemoteHub::new(
        RemoteConfig::default(),
        DeviceStore::in_memory(),
        Arc::new(Recorder::default()),
        None,
    )
    .with_static_dirs(dirs.clone());
    assert_eq!(hub.phone_app_root(), None);
    assert_eq!(hub.phone_app_candidates(), dirs);
    // The flat layout, then the bundled one, which wins.
    std::fs::create_dir_all(&dirs[1]).unwrap();
    std::fs::write(dirs[1].join("index.html"), "<!doctype html>").unwrap();
    assert_eq!(hub.phone_app_root(), Some(&dirs[1]));
    std::fs::create_dir_all(&dirs[0]).unwrap();
    std::fs::write(dirs[0].join("index.html"), "<!doctype html>").unwrap();
    assert_eq!(hub.phone_app_root(), Some(&dirs[0]));
    // Gone again (an update in progress): the placeholder, not a stale path.
    std::fs::remove_file(dirs[0].join("index.html")).unwrap();
    std::fs::remove_file(dirs[1].join("index.html")).unwrap();
    assert_eq!(hub.phone_app_root(), None);
}

#[test]
fn rpc_target_names_what_a_call_acts_on() {
    assert_eq!(rpc_target(&json!({"kind": "chat", "id": "t1", "text": "secret"})).as_deref(), Some("chat:t1"));
    assert_eq!(rpc_target(&json!({"requestId": "r9", "decision": "allow"})).as_deref(), Some("request:r9"));
    assert_eq!(rpc_target(&json!({"all": true})).as_deref(), Some("all"));
    assert_eq!(rpc_target(&json!({"key": "webSearch", "value": true})).as_deref(), Some("setting:webSearch"));
    assert_eq!(rpc_target(&json!({"scope": "cowork", "id": "s1"})).as_deref(), Some("cowork:s1"));
    assert_eq!(rpc_target(&json!({"id": "room1", "text": "hi"})).as_deref(), Some("room1"));
    assert_eq!(rpc_target(&json!({"new": true, "text": "hi"})).as_deref(), Some("new"));
    assert_eq!(rpc_target(&json!({"text": "hi"})), None);
    let long = "x".repeat(200);
    assert_eq!(rpc_target(&json!({"id": long})).map(|t| t.len()), Some(80));
}

#[test]
fn concurrent_saves_of_one_file_all_succeed() {
    // Two saves of the same file at once used to share one temp name, so the
    // second rename failed with "os error 2" on a fresh data folder.
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("fresh").join("config.json");
    let handles: Vec<_> = (0..16)
        .map(|i| {
            let path = path.clone();
            std::thread::spawn(move || write_private(&path, format!("{{\"n\":{i}}}").as_bytes()))
        })
        .collect();
    for h in handles {
        h.join().unwrap().expect("every save lands");
    }
    assert!(std::fs::read_to_string(&path).unwrap().starts_with("{\"n\":"));
    let leftovers: Vec<_> = std::fs::read_dir(path.parent().unwrap())
        .unwrap()
        .filter_map(|e| e.ok())
        .filter(|e| e.file_name() != "config.json")
        .collect();
    assert!(leftovers.is_empty(), "temp files left: {leftovers:?}");
}


// -- device expiry, cap, write-behind -----------------------------------------

#[test]
fn device_idle_expired_is_rejected() {
    let mut store = DeviceStore::in_memory();
    let (device, token) = store.add("Pixel");
    store.touch(&device.id, 1_000);
    assert!(store.verify_at(&token, 1_000 + DEVICE_IDLE_EXPIRY_MS).is_some());
    assert!(store
        .verify_at(&token, 1_000 + DEVICE_IDLE_EXPIRY_MS + 1)
        .is_none());
    // Seen again: the clock restarts.
    store.touch(&device.id, 1_000 + DEVICE_IDLE_EXPIRY_MS);
    assert!(store
        .verify_at(&token, 1_000 + DEVICE_IDLE_EXPIRY_MS + 1)
        .is_some());
}

#[test]
fn device_cap_enforced_on_pair() {
    let hub = RemoteHub::new(
        Default::default(),
        DeviceStore::in_memory(),
        Arc::new(Recorder::default()),
        None,
    );
    for i in 0..MAX_DEVICES {
        let start = hub.start_pairing();
        let claim = hub
            .claim_pairing(
                IpAddr::V4(Ipv4Addr::new(100, 64, 1, i as u8)),
                &start.code,
                &format!("p{i}"),
            )
            .unwrap();
        assert!(hub.confirm_pairing(&claim.request_id, true).unwrap().is_some());
    }
    let start = hub.start_pairing();
    let claim = hub.claim_pairing(IP, &start.code, "one too many").unwrap();
    assert_eq!(
        hub.confirm_pairing(&claim.request_id, true),
        Err(PairError::TooManyDevices)
    );
    assert_eq!(hub.list_devices().len(), MAX_DEVICES);
}

#[test]
fn touch_does_not_write_under_lock() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("devices.json");
    let mut store = DeviceStore::load(path.clone());
    let (device, _) = store.add("Phone");
    let before = std::fs::read_to_string(&path).unwrap();
    store.touch(&device.id, now_ms() + 120_000);
    assert_eq!(std::fs::read_to_string(&path).unwrap(), before);
    assert!(store.take_dirty_snapshot().is_some());
    assert!(store.take_dirty_snapshot().is_none());
}

#[test]
fn devices_json_survives_flush_roundtrip() {
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("devices.json");
    let mut store = DeviceStore::load(path.clone());
    let (device, token) = store.add("Phone");
    let seen = now_ms() + 120_000;
    store.touch(&device.id, seen);
    let (p, bytes) = store.take_dirty_snapshot().unwrap();
    write_private(&p, &bytes).unwrap();
    let loaded = DeviceStore::load(path);
    assert_eq!(loaded.get(&device.id).unwrap().last_seen, Some(seen));
    assert!(loaded.verify(&token).is_some());
}

#[test]
fn late_polls_after_pairing_ends_do_not_ban_the_ip() {
    let (hub, _) = hub();
    for _ in 0..(crate::core::remote::hub::AUTH_FAIL_LIMIT * 3) {
        assert_eq!(hub.poll_pairing(IP, "gone"), PollResult::Expired);
    }
    assert!(!hub.is_blocked(IP));
}

#[test]
fn wrong_poll_ids_against_a_live_pairing_still_count() {
    let (hub, _) = hub();
    let _start = hub.start_pairing();
    for _ in 0..(crate::core::remote::hub::AUTH_FAIL_LIMIT + 1) {
        let _ = hub.poll_pairing(IP, "guess");
    }
    assert!(hub.is_blocked(IP));
}
