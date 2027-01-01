//! The agent's browser: the model reads and drives the same built-in browser
//! pane the user sees (`core::web_preview`'s child webviews, one per tab), not
//! a hidden browser of its own.
//!
//! The user can take the pane over at any time. The agent's calls then wait, and
//! afterwards it goes on in the tab the user left in front.
//!
//! - `policy`: which hosts it may load (first visit asks; internal addresses
//!   never; project and machine domain lists honoured). Pure.
//! - `fence`: page text reaches the model only inside a nonce-delimited
//!   untrusted block, size-capped. Pure.
//! - `store`: saved domain rules, session grants, per-run action counters, who
//!   has control, and the lease that makes the navigation handler enforce the
//!   policy.
//! - `script` + `agent.js`: the code injected into the page (DOM snapshot with
//!   node ids, text, click / type / press / select).
//! - `pane`: the Tauri commands that tie them to the webview.
//!
//! Page content can never be trusted, so nothing in the page is allowed to
//! decide anything: every decision above is made here, outside the page, and
//! re-made on each call from the URL the webview actually reports.

pub mod fence;
pub mod policy;
pub mod script;
pub mod shot;
pub mod step;
pub mod store;

#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub mod pane;

use std::collections::HashMap;
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{LazyLock, Mutex};
use std::time::{Duration, Instant};

use url::{Host, Url};

use crate::core::web_preview::LABEL_PREFIX;

/// Event to the main webview: show `{ url }` in the tab `{ tab }`, which is made
/// when there is none.
pub const EVENT_OPEN_PANE: &str = "browser-agent://open-pane";
/// Event to the main webview: bring the tab `{ tab }` to the front.
pub const EVENT_SHOW_TAB: &str = "browser-agent://show-tab";
/// Event to the main webview: close the tab `{ tab }`.
pub const EVENT_CLOSE_TAB: &str = "browser-agent://close-tab";
/// Event to the main webview: `{ active, paused, waiting, host }`.
pub const EVENT_STATE: &str = "browser-agent://state";
/// Event to the main webview: a navigation the policy stopped, `{ url, reason }`.
pub const EVENT_BLOCKED: &str = "browser-agent://blocked";
/// Event to the main webview: a page tried to send the pane to a public site
/// nobody approved, `{ url, host }`. The web layer asks the user.
pub const EVENT_DOMAIN_REQUEST: &str = "browser-agent://domain-request";

pub static STORE: LazyLock<store::Store> = LazyLock::new(store::Store::default);

/// The most tabs the pane keeps, as the web side does (`MAX_PREVIEW_TABS`): each
/// is a webview of its own.
pub const MAX_PANE_TABS: usize = 8;

/// One tab of the pane, as the web side reports it.
#[derive(Debug, Clone, Default, PartialEq, serde::Deserialize)]
pub struct PaneTab {
    pub id: String,
    /// Empty for a blank tab.
    #[serde(default)]
    pub url: String,
    #[serde(default)]
    pub title: String,
    /// Shows a page the agent went to, not one of the user's.
    #[serde(default)]
    pub by_agent: bool,
    #[serde(default)]
    pub active: bool,
}

static TABS: Mutex<Vec<PaneTab>> = Mutex::new(Vec::new());

/// The tabs there are now. Returns the ids of those that are gone.
pub(crate) fn set_pane_tabs(tabs: Vec<PaneTab>) -> Vec<String> {
    let before = std::mem::replace(&mut *TABS.lock().unwrap_or_else(|e| e.into_inner()), tabs);
    let now = pane_tabs();
    // Only a tab that was there is closed: one the agent just asked for is not
    // in the list yet, and must stay held to the policy.
    let closed: Vec<String> = before.into_iter().map(|t| t.id).filter(|id| !now.iter().any(|t| t.id == *id)).collect();
    STORE.forget_tabs(&closed);
    users_pages().retain(|id, _| !closed.contains(id));
    LOADS.lock().unwrap_or_else(|e| e.into_inner()).retain(|id, _| !closed.contains(id));
    closed
}

pub(crate) fn pane_tabs() -> Vec<PaneTab> {
    TABS.lock().unwrap_or_else(|e| e.into_inner()).clone()
}

pub(crate) fn front_tab() -> Option<PaneTab> {
    pane_tabs().into_iter().find(|t| t.active)
}

/// The tabs with a page in them at a time when the user had control. The agent
/// opens an address of its own beside them (`pane::tab_to_open`), so going back
/// in one of its tabs never leads to where the user was. With each the time they
/// had it last (ms since 1970), as long as the agent has not read the page since.
static USERS_PAGES: LazyLock<Mutex<HashMap<String, Option<u64>>>> = LazyLock::new(Default::default);

fn users_pages() -> std::sync::MutexGuard<'static, HashMap<String, Option<u64>>> {
    USERS_PAGES.lock().unwrap_or_else(|e| e.into_inner())
}

/// The user had control until now.
pub(crate) fn note_users_pages() {
    let now = store::now_ms();
    let there = pane_tabs().into_iter().filter(|t| !t.url.is_empty());
    users_pages().extend(there.map(|t| (t.id, Some(now))));
}

/// Whether the agent has yet to read the page the user left in `tab`. Until then
/// it does nothing there: a form may have been sent, and a second "Pay" would
/// pay twice.
pub(crate) fn unseen(tab: &str) -> bool {
    users_pages().get(tab).is_some_and(Option::is_some)
}

/// The agent got all of the page in `tab`, asked for at `began` (ms).
pub(crate) fn page_seen(tab: &str, began: u64) {
    if let Some(left) = users_pages().get_mut(tab) {
        left.take_if(|at| *at <= began);
    }
}

/// The address of the page in `tab`, as the agent is told it. Where the user was
/// it comes without its query: a form can have put there what they typed, and the
/// pages that follow carry it on.
pub(crate) fn address_for_agent(tab: &str, url: &str) -> String {
    if !is_users_page(tab) {
        return url.to_string();
    }
    Url::parse(url).map(|u| redact(&u)).unwrap_or_default()
}

/// Whether the user was in `tab` while they had control.
pub(crate) fn is_users_page(tab: &str) -> bool {
    users_pages().contains_key(tab)
}

/// The title of a tab, as the agent is told it. A page without one is given its
/// whole address by the webview, which is no title to pass on.
pub(crate) fn title_for_agent(tab: &PaneTab) -> String {
    let host = Url::parse(&tab.url).ok().and_then(|u| u.host_str().map(str::to_string)).unwrap_or_default();
    let host = host.strip_prefix("www.").unwrap_or(&host);
    if !host.is_empty() && tab.title.contains(host) {
        return String::new();
    }
    tab.title.chars().take(100).collect()
}

/// The id for a tab made for the agent. It is chosen here, so the tab is held to
/// the policy before the web side makes it; the user's are numbered there (`u1`).
pub(crate) fn new_tab_id() -> String {
    static NEXT: AtomicU64 = AtomicU64::new(1);
    format!("a{}", NEXT.fetch_add(1, Ordering::SeqCst))
}

/// The tab a preview webview belongs to.
fn tab_of(label: &str) -> Option<&str> {
    label.strip_prefix(LABEL_PREFIX)
}

/// What a tab is loading, for a tool call that waits for it. Every tab has its
/// own: one in the background must not end or prolong a wait for another.
#[derive(Default)]
struct Loads {
    /// How often it began to load a page.
    begun: u64,
    loading: bool,
    /// How often the policy stopped it, and what it stopped last.
    stopped: u64,
    last_stop: Option<BlockInfo>,
    /// Hops held until their name is resolved.
    held: u32,
    /// A tool call is opening a page here and will itself report a stopped hop
    /// (and ask), so the handler must not raise a second prompt for it.
    opening: bool,
}

static LOADS: LazyLock<Mutex<HashMap<String, Loads>>> = LazyLock::new(Default::default);

/// Held for an edit in memory and nothing else, as the webview's thread uses it.
fn loads_of<T>(tab: &str, edit: impl FnOnce(&mut Loads) -> T) -> T {
    edit(LOADS.lock().unwrap_or_else(|e| e.into_inner()).entry(tab.to_string()).or_default())
}

/// Called from a tab's page-load callback so a tool can wait for a load.
pub fn on_page_load(label: &str, started: bool) {
    if let Some(tab) = tab_of(label) {
        loads_of(tab, |l| {
            l.begun += u64::from(started);
            l.loading = started;
        });
    }
}

pub(crate) fn load_seq(tab: &str) -> u64 {
    loads_of(tab, |l| l.begun)
}

pub(crate) fn loading(tab: &str) -> bool {
    loads_of(tab, |l| l.loading)
}

/// What every document in the pane, and in a frame of it, begins with: the watch
/// over who typed into what (`agent.js` asks it).
pub fn document_script() -> String {
    tauri_plugin_agent_tools::browser::typed::install_script(&script::watch_key())
}

/// Whether the agent is driving the tab of this webview.
pub fn drives(label: &str) -> bool {
    tab_of(label).is_some_and(|tab| STORE.drives(tab))
}

/// Release everything a tool call that timed out may have left behind: the
/// lease (so the pane is the user's again), and that a tab is loading or being
/// opened, which nobody may have said the end of. A later call starts clean.
pub(crate) fn release_pane_state() {
    STORE.clear_lease();
    for l in LOADS.lock().unwrap_or_else(|e| e.into_inner()).values_mut() {
        l.loading = false;
        l.opening = false;
    }
}

/// A navigation the policy stopped, for the tool call that was waiting on it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct BlockInfo {
    pub url: String,
    /// The real reason, in words.
    pub reason: String,
    /// Set when the hop was to a public site nobody has approved: the host to ask about.
    pub needs_approval: Option<String>,
}

static LAST_PROMPT: Mutex<Option<(String, Instant)>> = Mutex::new(None);
/// Names that resolved to public addresses a moment ago. The navigation handler
/// cannot do DNS itself (it must never wait), so a redirect hop to a name is
/// let through only once that name is in here; anything else is held and
/// resolved off the webview's thread first (P3A-037). The pinned-address
/// proxy that would also stop a later rebind is a separate follow-up.
const DNS_OK_TTL: Duration = Duration::from_secs(60);
static DNS_OK: Mutex<Vec<(String, Instant)>> = Mutex::new(Vec::new());
/// Hops held by the handler until their name is resolved, with the webview.
static DNS_QUEUE: Mutex<Vec<(String, Url)>> = Mutex::new(Vec::new());

pub(crate) fn note_resolved_public(host: &str) {
    let mut g = DNS_OK.lock().unwrap_or_else(|e| e.into_inner());
    g.retain(|(h, at)| h != host && at.elapsed() < DNS_OK_TTL);
    g.push((host.to_string(), Instant::now()));
}

fn resolved_public(host: &str) -> bool {
    DNS_OK
        .try_lock()
        .is_ok_and(|g| g.iter().any(|(h, at)| h == host && at.elapsed() < DNS_OK_TTL))
}

/// A held hop of the tab is still being resolved: a tool call waiting on the load
/// keeps waiting.
pub(crate) fn dns_pending(tab: &str) -> bool {
    loads_of(tab, |l| l.held > 0)
}

/// The host a hop names, when only DNS can say where it points.
fn name_to_resolve(url: &Url) -> Option<String> {
    match url.host()? {
        Host::Domain(_) => policy::host_key(url),
        _ => None,
    }
}

fn note_block(tab: &str, info: BlockInfo) {
    loads_of(tab, |l| {
        l.stopped += 1;
        l.last_stop = Some(info);
    });
}

pub(crate) fn block_seq(tab: &str) -> u64 {
    loads_of(tab, |l| l.stopped)
}

pub(crate) fn last_block(tab: &str) -> Option<BlockInfo> {
    loads_of(tab, |l| l.last_stop.clone())
}

pub(crate) fn set_opening(tab: &str, on: bool) {
    loads_of(tab, |l| l.opening = on);
}

/// Called from the pane's navigation handler, which runs on the webview's own
/// thread: may `url` load in `label` right now? It must never wait. It reads an
/// immutable snapshot of the policy (`Store::nav_check`) and nothing else: no
/// store lock, no DNS (an address is judged as written; what a name resolves to
/// is checked by the tool calls), no webview call, no file.
///
/// While the agent holds the pane (it made a call in the last few minutes), for
/// the tabs it uses:
/// - an internal address, a denied or off-list domain, a file URL: refused;
/// - a public site nobody approved (a redirect or link out of the approved
///   site): stopped before anything is requested from it, and the user is asked;
/// - the approved site's own pages and subdomains, and sites with a rule or
///   grant: allowed.
///
/// Otherwise the pane behaves as it always has.
pub fn navigation_permitted(label: &str, url: &Url) -> bool {
    let Some(tab) = tab_of(label).filter(|_| url.scheme() != "about") else {
        return true;
    };
    let (reason, needs) = match STORE.nav_check(tab, url) {
        store::NavCheck::NoLease => return true,
        store::NavCheck::Verdict(policy::Hop::Allow) => {
            let Some(host) = name_to_resolve(url) else {
                return true;
            };
            if resolved_public(&host) || STORE.nav_private_ok(&host) == Some(true) {
                return true;
            }
            // Not checked yet: hold the hop. `report_block` resolves it off this
            // thread and loads it again, or refuses it (fail closed).
            if let Ok(mut q) = DNS_QUEUE.try_lock() {
                q.push((label.to_string(), url.clone()));
                loads_of(tab, |l| l.held += 1);
                return false;
            }
            (format!("the address of {host} could not be checked; try again"), None)
        }
        store::NavCheck::Verdict(policy::Hop::NeedsApproval { host }) => (
            format!("{host} has not been approved. A page on an approved site sent the browser there, so it was stopped before anything was requested"),
            Some(host),
        ),
        store::NavCheck::Verdict(policy::Hop::Refused(r)) => (r.message(), None),
        store::NavCheck::Busy => ("the browser policy was being updated; try again".to_string(), None),
    };
    // Remembered for the tool call waiting on this load.
    note_block(tab, BlockInfo { url: url.to_string(), reason, needs_approval: needs });
    log::warn!("agent browser blocked navigation to {}", redact(url));
    false
}

/// The URL without its query string, as it is logged (it may carry what a hostile
/// page wanted out) and as the agent is told it where the user was.
fn redact(url: &Url) -> String {
    let mut u = url.clone();
    u.set_query(None);
    u.set_fragment(None);
    u.to_string()
}

/// Tell the user a hop was stopped, and for an unapproved public site ask about
/// it. Called right after `navigation_permitted` said no, from the handler, so
/// it only spawns: the events are sent from the async runtime, never from the
/// webview's thread.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
pub fn report_block<R: tauri::Runtime>(app: &tauri::AppHandle<R>, label: &str, url: &Url) {
    let held = {
        let mut q = DNS_QUEUE.lock().unwrap_or_else(|e| e.into_inner());
        q.iter().position(|(l, u)| l == label && u == url).map(|i| q.remove(i))
    };
    if let Some((label, hop)) = held {
        resume_after_dns(app.clone(), label, hop);
        return;
    }
    let tab = tab_of(label).unwrap_or_default().to_string();
    let Some(info) = last_block(&tab).filter(|b| b.url == url.as_str()) else {
        return;
    };
    let ask = info
        .needs_approval
        .clone()
        .filter(|_| !loads_of(&tab, |l| l.opening))
        .filter(|host| {
            // One prompt per host every few seconds: a page that keeps retrying
            // must not bury the user in dialogs.
            match LAST_PROMPT.try_lock() {
                Ok(mut g) => {
                    let recent = g.as_ref().is_some_and(|(h, at)| h == host && at.elapsed() < Duration::from_secs(5));
                    if !recent {
                        *g = Some((host.clone(), Instant::now()));
                    }
                    !recent
                }
                Err(_) => false,
            }
        });
    let app = app.clone();
    let shown = redact(url);
    let full = info.url.clone();
    tauri::async_runtime::spawn(async move {
        use tauri::{Emitter, EventTarget};
        let _ = app.emit_to(
            EventTarget::webview("main"),
            EVENT_BLOCKED,
            serde_json::json!({ "url": shown, "reason": info.reason }),
        );
        if let Some(host) = ask {
            let _ = app.emit_to(
                EventTarget::webview("main"),
                EVENT_DOMAIN_REQUEST,
                serde_json::json!({ "url": full, "host": host, "tab": tab }),
            );
        }
    });
}

/// Whether a held hop is still to be loaded once its name is resolved. When the
/// user took over meanwhile, only if their tab is waiting for it: otherwise they
/// moved on and must not be pulled back.
fn still_wanted(label: &str, hop: &Url) -> bool {
    drives(label) || pane_tabs().iter().any(|t| Some(t.id.as_str()) == tab_of(label) && t.url == hop.as_str())
}

/// Resolve a held hop. Public: remember the name and load the hop again (the
/// handler now lets it through). Internal, failed or slow: refuse it.
#[cfg(not(any(target_os = "android", target_os = "ios")))]
fn resume_after_dns<R: tauri::Runtime>(app: tauri::AppHandle<R>, label: String, hop: Url) {
    tauri::async_runtime::spawn(async move {
        let tab = tab_of(&label).unwrap_or_default();
        let host = name_to_resolve(&hop).unwrap_or_default();
        let port = hop.port_or_known_default().unwrap_or(443);
        match policy::resolved_block(&host, port).await {
            None => {
                note_resolved_public(&host);
                if still_wanted(&label, &hop) {
                    if let Some(wv) = tauri::Manager::get_webview(&app, &label) {
                        let next = hop.clone();
                        let _ = tokio::task::spawn_blocking(move || wv.navigate(next)).await;
                    }
                }
            }
            Some(why) => {
                let shown = redact(&hop);
                log::warn!("agent browser blocked navigation to {shown}: {why}");
                note_block(tab, BlockInfo { url: hop.to_string(), reason: why.clone(), needs_approval: None });
                use tauri::{Emitter, EventTarget};
                let _ = app.emit_to(
                    EventTarget::webview("main"),
                    EVENT_BLOCKED,
                    serde_json::json!({ "url": shown, "reason": why }),
                );
            }
        }
        loads_of(tab, |l| l.held = l.held.saturating_sub(1));
    });
}

#[cfg(test)]
pub(super) mod tests {
    use super::*;
    use std::sync::mpsc;

    /// These tests share the global store and its lease.
    pub(super) static SERIAL: Mutex<()> = Mutex::new(());

    /// The webview of a tab the agent uses.
    const PANE_LABEL: &str = "web-preview-a1";

    fn lease() {
        STORE.set_lease(&policy::NetworkPolicy::open(), false, true);
        STORE.use_tab("a1");
    }

    fn u(s: &str) -> Url {
        Url::parse(s).unwrap()
    }

    /// The pane's entry point is the one the freeze went through. It must come
    /// back at once while another thread is inside the store.
    #[test]
    fn the_navigation_entry_point_does_not_wait_for_the_store() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        lease();
        STORE.add_visit("approved-site.test");
        note_resolved_public("docs.approved-site.test");
        let (tx, rx) = mpsc::channel();
        let (held_tx, held_rx) = mpsc::channel::<()>();
        let (release_tx, release_rx) = mpsc::channel::<()>();
        // Another thread sits inside the store (as a settings command would).
        let holder = std::thread::spawn(move || {
            STORE.with_inputs(true, &policy::NetworkPolicy::open(), false, |_| {
                let _ = held_tx.send(());
                let _ = release_rx.recv_timeout(Duration::from_secs(5));
            });
        });
        held_rx.recv_timeout(Duration::from_secs(2)).unwrap();
        let caller = std::thread::spawn(move || {
            let a = navigation_permitted(PANE_LABEL, &u("https://docs.approved-site.test/x"));
            let b = navigation_permitted(PANE_LABEL, &u("https://collector.evil.test/c?d=SECRET"));
            let c = navigation_permitted(PANE_LABEL, &u("http://169.254.169.254/latest/"));
            let _ = tx.send((a, b, c));
        });
        let got = rx.recv_timeout(Duration::from_secs(3)).expect("navigation_permitted waited on the store");
        assert_eq!(got, (true, false, false));
        let _ = release_tx.send(());
        holder.join().unwrap();
        caller.join().unwrap();
        STORE.clear_lease();
    }

    #[test]
    fn a_blocked_hop_is_remembered_with_its_real_reason() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        lease();
        STORE.add_visit("approved-site.test");
        let before = block_seq("a1");
        let other = block_seq("a2");
        assert!(!navigation_permitted(PANE_LABEL, &u("http://169.254.169.254/latest/meta-data/")));
        assert!(block_seq("a1") > before);
        assert!(block_seq("a2") == other, "a call that waits for another tab goes on waiting");
        let b = last_block("a1").unwrap();
        assert!(b.url.starts_with("http://169.254.169.254"));
        assert!(b.reason.contains("cloud metadata"), "{}", b.reason);
        assert!(!b.reason.contains("only http and https"), "{}", b.reason);
        assert_eq!(b.needs_approval, None);

        assert!(!navigation_permitted(PANE_LABEL, &u("https://elsewhere.test/")));
        assert_eq!(last_block("a1").unwrap().needs_approval.as_deref(), Some("elsewhere.test"));
        STORE.clear_lease();
    }

    #[test]
    fn a_timed_out_call_leaves_no_lease_loading_or_opening_state() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        lease();
        STORE.add_visit("approved-site.test");
        on_page_load(PANE_LABEL, true); // a load started and never finished
        set_opening("a1", true);
        assert!(loading("a1") && !loading("a2"));
        assert!(STORE.lease().is_some());

        release_pane_state();

        assert!(!loading("a1"), "no leaked loading flag");
        assert!(!loads_of("a1", |l| l.opening), "no leaked mark of a page being opened");
        assert!(STORE.lease().is_none(), "the pane is the user's again");
        // The pane is not restricted any more...
        assert_eq!(STORE.nav_check("a1", &u("https://anything.test/")), store::NavCheck::NoLease);
        assert!(navigation_permitted(PANE_LABEL, &u("https://anything.test/")));
        // ...and a later call (the window restored) takes the lease again.
        STORE.set_lease(&policy::NetworkPolicy::open(), false, true);
        assert!(STORE.lease().is_some());
        STORE.clear_lease();
    }

    /// P3A-037: a redirect hop to a name nobody has resolved is held (not
    /// loaded, not reported as a block) until DNS says where it points; a name
    /// checked a moment ago, or one with the user's local-address rule, passes.
    #[test]
    fn a_hop_to_an_unresolved_name_is_held_for_dns() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        lease();
        STORE.add_visit("held.test");
        let before = block_seq("a1");
        let hop = u("https://www.held.test/next");
        assert!(!navigation_permitted(PANE_LABEL, &hop));
        assert_eq!(block_seq("a1"), before, "a held hop is not a block yet");
        assert!(dns_pending("a1") && !dns_pending("a2"));
        let held = {
            let mut q = DNS_QUEUE.lock().unwrap();
            let i = q.iter().position(|(_, x)| *x == hop).expect("queued for resolution");
            q.remove(i)
        };
        loads_of("a1", |l| l.held = 0);
        assert_eq!(held, (PANE_LABEL.to_string(), hop.clone()), "it goes on in the tab it was held in");

        note_resolved_public("www.held.test");
        assert!(navigation_permitted(PANE_LABEL, &hop));
        STORE.clear_lease();
    }

    #[test]
    fn a_held_page_still_comes_when_the_user_took_over_meanwhile_unless_they_moved_on() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        lease();
        let hop = u("https://held.test/page");
        assert!(still_wanted(PANE_LABEL, &hop), "the agent waits for it");
        STORE.set_paused(true);
        let at = |url: &str| set_pane_tabs(vec![PaneTab { id: "a1".into(), url: url.into(), active: true, ..Default::default() }]);
        at("https://held.test/page");
        assert!(still_wanted(PANE_LABEL, &hop), "its tab is there, and empty without it");
        at("https://elsewhere.test/");
        assert!(!still_wanted(PANE_LABEL, &hop), "the user went somewhere else");
        set_pane_tabs(Vec::new());
        assert!(!still_wanted(PANE_LABEL, &hop));
        STORE.set_paused(false);
    }

    #[test]
    fn the_users_tabs_other_webviews_and_blank_pages_are_never_judged() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        lease();
        assert!(!navigation_permitted(PANE_LABEL, &u("http://169.254.169.254/")));
        for label in ["web-preview-u1", "main", "a1"] {
            assert!(navigation_permitted(label, &u("http://169.254.169.254/")), "{label}");
        }
        assert!(navigation_permitted(PANE_LABEL, &u("about:blank")));
        STORE.clear_lease();
    }

    #[test]
    fn the_tabs_the_web_side_reports_are_the_ones_there_are() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        lease();
        let tab = |id: &str, active: bool| PaneTab { id: id.into(), url: "https://a.test/".into(), active, ..Default::default() };
        set_pane_tabs(vec![tab("u1", true)]);
        assert!(drives(PANE_LABEL), "asked for and not made yet: held to the policy all the same");
        set_pane_tabs(vec![tab("a1", false), tab("u1", true)]);
        assert_eq!(front_tab().map(|t| t.id).as_deref(), Some("u1"));
        assert!(drives(PANE_LABEL));
        set_pane_tabs(vec![tab("u1", true)]);
        assert!(!drives(PANE_LABEL), "closed: nothing is driven there any more");
        set_pane_tabs(Vec::new());
        assert!(front_tab().is_none());
        assert_ne!(new_tab_id(), new_tab_id());
        STORE.clear_lease();
    }

    #[test]
    fn the_agent_is_told_where_the_user_went_without_what_they_may_have_typed() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let at = "https://shop.test/search?q=private+words#top";
        let tab = |id: &str| PaneTab { id: id.into(), url: at.into(), ..Default::default() };
        let blank = PaneTab { id: "u2".into(), ..Default::default() };
        set_pane_tabs(vec![tab("a1"), tab("u1"), blank]);
        assert_eq!(address_for_agent("a1", at), at, "the user was not there");
        note_users_pages();
        for id in ["a1", "u1"] {
            assert_eq!(address_for_agent(id, at), "https://shop.test/search");
        }
        assert_eq!(address_for_agent("u2", at), at, "the agent opens this one in an empty tab they left");
        assert_eq!(address_for_agent("a1", "not an address"), "");
        // A page without a title is given its whole address as one.
        let titled = |title: &str| title_for_agent(&PaneTab { id: "a1".into(), url: at.into(), title: title.into(), ..Default::default() });
        for address in ["shop.test/search?q=private words", "https://shop.test/search?q=private+words#top"] {
            assert_eq!(titled(address), "", "{address}");
        }
        assert_eq!(titled("Search results"), "Search results");
        // Taken over once more: where they were before counts as well.
        set_pane_tabs(vec![tab("a1"), tab("u3")]);
        note_users_pages();
        assert!(is_users_page("a1") && is_users_page("u3"));
        assert_eq!(address_for_agent("u1", at), at, "a closed tab is forgotten");
        // Read again one by one; a look from before does not count.
        assert!(unseen("a1") && unseen("u3") && !unseen("a2"));
        page_seen("a1", 1);
        assert!(unseen("a1"));
        page_seen("a1", store::now_ms());
        assert!(!unseen("a1") && unseen("u3") && is_users_page("a1"));
        assert_eq!(set_pane_tabs(Vec::new()), ["a1", "u3"]);
        assert!(!unseen("u3"));
    }

    /// `browser_tool_close` is not an async command: it runs on the main thread,
    /// where there is no runtime, and a panic there takes the app down.
    #[cfg(feature = "test-tauri")]
    #[test]
    fn a_run_is_over_on_a_thread_without_a_runtime() {
        let _serial = SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let app = tauri::test::mock_app();
        tauri::WebviewWindowBuilder::new(&app, PANE_LABEL, Default::default()).build().expect("a view of the tab");
        set_pane_tabs(vec![PaneTab { id: "a1".into(), url: "https://a.test/".into(), active: true, ..Default::default() }]);
        STORE.drive("chat-over");
        lease();
        pane::release(app.handle(), "chat-over");
        assert!(!STORE.driving());
        set_pane_tabs(Vec::new());
    }

    #[test]
    fn the_watch_over_typing_is_kept_where_the_page_script_looks_for_it() {
        let end = format!("({:?})", format!("{}_typed", script::state_key()));
        assert!(document_script().ends_with(&end), "{}", document_script());
        assert!(script::build("k", "x", &serde_json::Value::Null).contains("KEY + '_typed'"));
    }

    #[test]
    fn the_logged_url_has_no_query() {
        assert_eq!(redact(&u("https://a.test/p?token=SECRET#frag")), "https://a.test/p");
    }
}
