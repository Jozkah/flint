//! The commands that drive the built-in browser pane for an agent.
//!
//! Every tool call arrives here from the web side, which has already shown any
//! prompt the user needed to answer. This file does not trust that: it decides
//! again, from the URL the webview reports, before it touches the page.

use std::time::{Duration, Instant};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tauri::{AppHandle, Emitter, EventTarget, Manager, Runtime, Webview};
use url::Url;

use super::fence;
use super::policy::{self, Decision, DenyReason, NetworkPolicy, Verdict};
use super::script;
use super::shot;
use super::step::{run_step, StepError, WindowState, CALL_BUDGET, PANE_UNRESPONSIVE, STEP_BUDGET, WINDOW_BUDGET};
use super::store::{Scope, DEFAULT_MAX_ACTIONS};
use super::{PaneTab, EVENT_BLOCKED, EVENT_CLOSE_TAB, EVENT_OPEN_PANE, EVENT_SHOW_TAB, EVENT_STATE, MAX_PANE_TABS, STORE};

const MAX_TEXT_ARG: usize = 2_000;
const MAX_VALUE_ARG: usize = 200;
const EVAL_TIMEOUT: Duration = STEP_BUDGET;
const OPEN_PANE_TIMEOUT: Duration = Duration::from_secs(8);
const OPEN_LOAD_TIMEOUT: Duration = Duration::from_secs(25);
const ACTION_LOAD_TIMEOUT: Duration = Duration::from_secs(10);
/// How long the web side may take to show or close a tab.
const TAB_TIMEOUT: Duration = Duration::from_secs(3);
/// How often a page is asked, every 50 ms, whether it shows what a script changed.
const DRAWN_TRIES: usize = 40;
/// How long one wait for the user lasts before the web side looks whether the
/// run still wants to wait.
const HAND_BACK_WAIT: Duration = Duration::from_secs(20);

pub const TOOLS: &[&str] = &["open", "read_text", "snapshot", "screenshot", "scroll", "click", "type", "press", "select", "tabs"];

#[derive(Debug, Clone, Deserialize)]
pub struct CallRequest {
    /// `open`, `read_text`, `snapshot`, `click`, `type`, `press`, `select`.
    pub tool: String,
    /// The conversation or session, to group action counts and grants.
    #[serde(default)]
    pub run_id: String,
    /// The conversation whose run is calling: it has control of the pane until
    /// that run is over (`release`).
    #[serde(default)]
    pub owner: String,
    #[serde(default)]
    pub url: Option<String>,
    /// `open`: beside the page in front, not in its place.
    #[serde(default)]
    pub new_tab: Option<bool>,
    /// `tabs`: `list`, `switch` or `close`.
    #[serde(default)]
    pub op: Option<String>,
    /// `tabs`: the tab to switch to or close.
    #[serde(default)]
    pub tab: Option<String>,
    /// The user took over while this call was under way the first time.
    #[serde(default)]
    pub interrupted: bool,
    /// When the agent made up its mind (ms since 1970). One message of it can
    /// hold several calls, all of them for the page it saw before.
    #[serde(default)]
    pub chosen_at: Option<u64>,
    #[serde(default)]
    pub id: Option<String>,
    #[serde(default)]
    pub text: Option<String>,
    #[serde(default)]
    pub key: Option<String>,
    #[serde(default)]
    pub value: Option<String>,
    #[serde(default)]
    pub clear: Option<bool>,
    #[serde(default)]
    pub max_chars: Option<usize>,
    /// The user confirmed a submit-like action that came back as
    /// `needs_confirmation`.
    #[serde(default)]
    pub confirmed: bool,
    /// The Settings switch for the agent browser.
    #[serde(default)]
    pub enabled: bool,
    /// No user is there to answer a prompt (auto mode, a scheduled run).
    #[serde(default)]
    pub unattended: bool,
    /// Actions this run may take; clamped.
    #[serde(default)]
    pub max_actions: Option<u32>,
    /// The project whose `agent.toml` domain lists apply.
    #[serde(default)]
    pub project_root: Option<String>,
    /// Only check that this action could be taken (the domain is allowed and the
    /// node id is current) and describe its target; do nothing. The web layer
    /// calls this before it asks the user, so a stale id is refused first.
    #[serde(default)]
    pub validate_only: bool,
    /// `scroll`: `up`, `down`, `left` or `right`.
    #[serde(default)]
    pub direction: Option<String>,
    /// `scroll`: `page`, `half` or a pixel count (bounded).
    #[serde(default)]
    pub amount: Option<String>,
    /// Draw the assistant's pointer (Settings; default on).
    #[serde(default)]
    pub pointer: Option<bool>,
    /// Reduce motion: `Some(true)` no glide or pulse, `Some(false)` always,
    /// `None` follow the page's `prefers-reduced-motion`.
    #[serde(default)]
    pub reduce_motion: Option<bool>,
}

/// Longest the host waits on the pointer's glide plus a scroll, so animation
/// can never add more than this to one action.
pub const MAX_MOTION_WAIT_MS: u64 = 900;
/// Most pixels one `browser_scroll` may ask for.
pub const MAX_SCROLL_PX: u32 = 10_000;

/// The pointer settings as the page script reads them.
pub fn pointer_args(pointer: Option<bool>, reduce_motion: Option<bool>) -> Value {
    json!({ "show": pointer.unwrap_or(true), "reduce": reduce_motion })
}

/// A validated `browser_scroll`: which way and how far, or one node to bring
/// into view.
#[derive(Debug, Clone, PartialEq)]
pub struct ScrollSpec {
    pub direction: Option<String>,
    /// `{ kind: "page" | "half" | "px", px }`
    pub amount: Value,
    pub id: Option<String>,
}

pub fn parse_scroll(direction: &Option<String>, amount: &Option<String>, id: &Option<String>) -> Result<ScrollSpec, String> {
    let id = id.as_deref().map(str::trim).filter(|s| !s.is_empty()).map(String::from);
    if let Some(i) = &id {
        if i.chars().count() > 16 {
            return Err("'id' is longer than 16 characters".into());
        }
    }
    let direction = match direction.as_deref().map(|d| d.trim().to_ascii_lowercase()).filter(|d| !d.is_empty()) {
        None => None,
        Some(d) if matches!(d.as_str(), "up" | "down" | "left" | "right") => Some(d),
        Some(_) => return Err("'direction' must be up, down, left or right".into()),
    };
    if direction.is_none() && id.is_none() {
        return Err("give a 'direction' (up, down, left, right) or a node 'id' to bring into view".into());
    }
    let amount = match amount.as_deref().map(|a| a.trim().to_ascii_lowercase()).filter(|a| !a.is_empty()) {
        None => json!({ "kind": "page" }),
        Some(a) if a == "page" => json!({ "kind": "page" }),
        Some(a) if a == "half" => json!({ "kind": "half" }),
        Some(a) => {
            let px: u32 = a
                .trim_end_matches("px")
                .trim()
                .parse()
                .map_err(|_| "'amount' must be page, half, or a number of pixels".to_string())?;
            if px == 0 || px > MAX_SCROLL_PX {
                return Err(format!("'amount' must be between 1 and {MAX_SCROLL_PX} pixels"));
            }
            json!({ "kind": "px", "px": px })
        }
    };
    Ok(ScrollSpec { direction, amount, id })
}

#[derive(Debug, Clone, Serialize, Default)]
pub struct CallResponse {
    /// `ok`, `needs_permission`, `needs_confirmation`, `denied`, `paused` (the
    /// user has control: call again once they do not), `handed_back` (not carried
    /// out, `content` says why), `error`.
    pub status: &'static str,
    /// What the model reads. Page-derived text is inside the fence.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub content: Option<String>,
    /// With `paused`: the call was under way when the user took over.
    #[serde(skip_serializing_if = "std::ops::Not::not")]
    pub started: bool,
    /// The page's full URL (shown in prompts and on the tool card).
    #[serde(skip_serializing_if = "Option::is_none")]
    pub url: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub title: Option<String>,
    /// For `needs_permission`: the host a grant would cover.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub host: Option<String>,
    /// For `needs_confirmation`: the control and why it needs confirming.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub label: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub reason: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub actions_used: Option<u32>,
    /// For `screenshot`: the PNG, base64, for the tool card. Never sent to the model.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub image: Option<String>,
}

impl CallResponse {
    fn ok(content: String, url: &str, title: Option<String>) -> Self {
        Self { status: "ok", content: Some(content), url: Some(url.to_string()), title, ..Default::default() }
    }
    fn error(message: impl Into<String>) -> Self {
        Self { status: "error", reason: Some(message.into()), ..Default::default() }
    }
    fn denied(reason: &DenyReason, url: Option<&str>) -> Self {
        Self { status: "denied", reason: Some(reason.message()), url: url.map(String::from), ..Default::default() }
    }
    fn permission(host: String, url: &str) -> Self {
        Self { status: "needs_permission", host: Some(host), url: Some(url.to_string()), ..Default::default() }
    }
    /// What a tool found on the page at `url`: fenced, because the words are the
    /// page's. `cap`: the most characters of `body`.
    fn found(tab: &str, kind: &str, url: &str, body: &str, cap: usize, title: Option<String>) -> Self {
        Self::ok(fence::fence(kind, &super::address_for_agent(tab, url), body, cap), url, title)
    }
    fn paused() -> Self {
        Self {
            status: "paused",
            reason: Some("The user has control of the browser pane. This waits until they hand it back.".into()),
            ..Default::default()
        }
    }
}

/// Whether a tool needs an element of the page the agent last saw.
fn needs_the_page(req: &CallRequest) -> bool {
    !only_looks(req) && !matches!(req.tool.as_str(), "open" | "tabs")
}

/// Whether a tool only looks at the page. Such a call is right on any page;
/// every other one was chosen for the page the agent last saw.
fn only_looks(req: &CallRequest) -> bool {
    match req.tool.as_str() {
        "read_text" | "snapshot" | "screenshot" | "scroll" => true,
        "tabs" => req.op.as_deref().unwrap_or("list") == "list",
        _ => false,
    }
}

/// Said to the agent until it has read the page the user left.
const PAGE_FROM_THE_USER: &str = "The user had control of the browser pane and has handed it back. This is the page as they left it.\n";

/// The answer to an acting call then. A form may have been sent meanwhile, and a
/// second "Pay" would pay twice.
fn after_the_user(interrupted: bool) -> CallResponse {
    let said = if interrupted {
        "The user took over the browser pane while this was running and has handed it back. Call browser_snapshot to see the page as they left it, and go on from there."
    } else {
        "Not run: the user had control of the browser pane and has handed it back. The page may have changed, so what you chose before may not fit any more. Call browser_snapshot to see the page as they left it, and go on from there."
    };
    CallResponse { status: "handed_back", content: Some(said.into()), ..Default::default() }
}

// --- plumbing ----------------------------------------------------------------

fn ensure_store<R: Runtime>(app: &AppHandle<R>) {
    let dir = crate::core::app::commands::get_jan_data_folder_path(app.clone());
    STORE.open(&dir.join("browser-agent").join("rules.json"));
}

fn emit_to_main<R: Runtime, S: Serialize + Clone>(app: &AppHandle<R>, event: &str, payload: S) {
    let _ = app.emit_to(EventTarget::webview("main"), event, payload);
}

fn emit_state<R: Runtime>(app: &AppHandle<R>, host: Option<String>) {
    emit_to_main(
        app,
        EVENT_STATE,
        json!({ "active": STORE.driving(), "paused": STORE.paused(), "waiting": STORE.waiting(), "host": host }),
    );
}

/// The webview of a tab.
fn tab_view<R: Runtime>(app: &AppHandle<R>, tab: &str) -> Option<Webview<R>> {
    app.get_webview(&crate::core::web_preview::label_for(tab).ok()?)
}

/// The webview in front.
fn pane<R: Runtime>(app: &AppHandle<R>) -> Option<(String, Webview<R>)> {
    let tab = super::front_tab()?;
    tab_view(app, &tab.id).map(|wv| (tab.id, wv))
}

fn network_for(project_root: Option<&str>) -> NetworkPolicy {
    let root = project_root.map(std::path::Path::new);
    tauri_plugin_agent_tools::policy::load(root, Some(true)).network
}

fn same_page(a: &Url, b: &Url) -> bool {
    let mut a = a.clone();
    let mut b = b.clone();
    a.set_fragment(None);
    b.set_fragment(None);
    a == b
}

/// Run the injected script and read what it returns.
async fn eval<R: Runtime>(wv: &Webview<R>, op: &str, mut args: Value) -> Result<Value, String> {
    // What the user typed while they had control stays out of every answer.
    args["hands"] = STORE.hands.for_page();
    let js = script::build(script::state_key(), op, &args);
    let (tx, rx) = tokio::sync::oneshot::channel::<String>();
    let tx = std::sync::Mutex::new(Some(tx));
    // Handing the script to the webview waits on the main thread, which does
    // not answer while the window is minimized: bounded, like the reply below.
    let w = wv.clone();
    let started = run_step(STEP_BUDGET, move || {
        w.eval_with_callback(js, move |raw| {
            if let Some(tx) = tx.lock().ok().and_then(|mut g| g.take()) {
                let _ = tx.send(raw);
            }
        })
    })
    .await;
    match started {
        Ok(Ok(())) => {}
        Ok(Err(e)) => return Err(format!("could not run in the page: {e}")),
        Err(StepError::Timeout) => return Err(PANE_UNRESPONSIVE.to_string()),
        Err(StepError::Failed(m)) => return Err(m),
    }
    let raw = tokio::time::timeout(EVAL_TIMEOUT, rx)
        .await
        .map_err(|_| PANE_UNRESPONSIVE.to_string())?
        .map_err(|_| "the page closed before answering".to_string())?;
    script::parse_result(&raw)
}

/// Wait for a navigation of `tab` that follows an action, then for the page to
/// settle.
async fn settle<R: Runtime>(tab: &str, wv: &Webview<R>, seq0: u64, block0: u64, start_wait: Duration, total: Duration) {
    let t0 = Instant::now();
    // A navigation the policy stopped never starts a load: waiting out the start
    // timeout for it was a six-second stall. It ends the wait at once. So does
    // the user taking over: where the page goes then is theirs.
    let stopped = || super::block_seq(tab) != block0 || STORE.paused();
    while super::load_seq(tab) == seq0 && !stopped() && t0.elapsed() < start_wait {
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    // A hop held for a DNS check is loaded again (or refused) once it resolves.
    while (super::loading(tab) || super::dns_pending(tab)) && !stopped() && t0.elapsed() < total {
        tokio::time::sleep(Duration::from_millis(100)).await;
    }
    while !stopped() && t0.elapsed() < total {
        match eval(wv, "info", json!({})).await {
            Ok(v) if v["ready"] == "complete" => break,
            Ok(_) => tokio::time::sleep(Duration::from_millis(150)).await,
            // The webview is not answering at all: waiting longer only stalls.
            Err(e) if e == PANE_UNRESPONSIVE => break,
            // Mid-navigation the page cannot answer; try again shortly.
            Err(_) => tokio::time::sleep(Duration::from_millis(150)).await,
        }
    }
}

/// What the policy says about the pane's current page, for tools that read or act.
struct Guarded<R: Runtime> {
    tab: String,
    wv: Webview<R>,
    url: Url,
}

enum Gate<R: Runtime> {
    Go(Guarded<R>),
    Stop(CallResponse),
}

fn decide_for(req: &CallRequest, network: &NetworkPolicy, url: &Url) -> Decision {
    STORE.with_inputs(req.enabled, network, req.unattended, |i| policy::decide(url, i))
}

async fn dns_block(url: &Url) -> Option<DenyReason> {
    let host = policy::host_key(url)?;
    if STORE.private_ok(&host) || host.parse::<std::net::IpAddr>().is_ok() {
        return None;
    }
    let port = url.port_or_known_default().unwrap_or(443);
    match policy::resolved_block(&host, port).await {
        Some(why) => Some(DenyReason::Blocked(policy::Block::Private(why))),
        None => {
            // The pane's navigation handler may now let this name through.
            super::note_resolved_public(&host);
            None
        }
    }
}

async fn guard<R: Runtime>(app: &AppHandle<R>, req: &CallRequest, network: &NetworkPolicy) -> Gate<R> {
    let Some((tab, wv)) = pane(app) else {
        // A tab in front without a webview is a blank one.
        return Gate::Stop(CallResponse::error(if super::front_tab().is_some() {
            "The browser pane is empty. Call browser_open with a URL first."
        } else {
            "The browser pane is not open. Call browser_open with a URL first."
        }));
    };
    let url = match pane_url(&wv).await {
        Ok(u) => u,
        Err(e) => return Gate::Stop(CallResponse::error(e)),
    };
    if url.scheme() == "about" {
        return Gate::Stop(CallResponse::error("The browser pane is empty. Call browser_open with a URL first."));
    }
    match decide_for(req, network, &url) {
        Decision::Allow => {}
        Decision::Ask { host } => return Gate::Stop(CallResponse::permission(host, url.as_str())),
        Decision::Deny(reason) => return Gate::Stop(CallResponse::denied(&reason, Some(url.as_str()))),
    }
    if let Some(reason) = dns_block(&url).await {
        return Gate::Stop(CallResponse::denied(&reason, Some(url.as_str())));
    }
    // The page the agent is on is approved: the pane may follow its own links.
    if let Some(host) = policy::host_key(&url) {
        STORE.add_visit(&host);
    }
    Gate::Go(Guarded { tab, wv, url })
}

/// Send the pane to a blank page. Not waited for: it is a clean-up, and a pane
/// that is not answering must not hold the call. Once the user has taken over,
/// the page is theirs, wherever it is.
fn blank<R: Runtime>(wv: &Webview<R>) {
    if STORE.paused() {
        return;
    }
    if let Ok(u) = Url::parse("about:blank") {
        let w = wv.clone();
        drop(tokio::task::spawn_blocking(move || {
            let _ = w.navigate(u);
        }));
    }
}

/// The pane's address, within the step budget.
async fn pane_url<R: Runtime>(wv: &Webview<R>) -> Result<Url, String> {
    let w = wv.clone();
    match run_step(STEP_BUDGET, move || w.url()).await {
        Ok(Ok(u)) => Ok(u),
        Ok(Err(e)) => Err(format!("could not read the pane's address: {e}")),
        Err(StepError::Timeout) => Err(PANE_UNRESPONSIVE.to_string()),
        Err(StepError::Failed(m)) => Err(m),
    }
}

/// Whether the app window that holds the pane is minimized or hidden.
async fn window_state<R: Runtime>(app: &AppHandle<R>) -> WindowState {
    let Some(window) = app.get_window("main") else {
        return WindowState::default();
    };
    let a = window.clone();
    let minimized = run_step(WINDOW_BUDGET, move || a.is_minimized().ok()).await.ok().flatten();
    let b = window;
    let visible = run_step(WINDOW_BUDGET, move || b.is_visible().ok()).await.ok().flatten();
    WindowState { minimized, visible }
}

/// A tool call that ended because the pane did not answer: say why, in the
/// words that fit the window's state. Any other response is left alone.
pub fn explain_unresponsive(mut resp: CallResponse, window: WindowState) -> CallResponse {
    if resp.status == "error" && resp.reason.as_deref() == Some(PANE_UNRESPONSIVE) {
        resp.reason = Some(window.message());
    }
    resp
}

#[allow(clippy::result_large_err)]
fn str_arg(v: &Option<String>, name: &str, max: usize) -> Result<String, CallResponse> {
    match v.as_deref() {
        Some(s) if s.chars().count() <= max => Ok(s.to_string()),
        Some(_) => Err(CallResponse::error(format!("'{name}' is longer than {max} characters"))),
        None => Err(CallResponse::error(format!("'{name}' is required"))),
    }
}

// --- the call ----------------------------------------------------------------

#[tauri::command]
pub async fn browser_agent_call<R: Runtime>(app: AppHandle<R>, request: CallRequest) -> CallResponse {
    let began = super::store::now_ms();
    // Every step that waits on the webview is bounded, and so is the call as a
    // whole: a minimized window used to park the call, the lease and the
    // "loading" flag for good.
    let resp = match tokio::time::timeout(CALL_BUDGET, call_inner(&app, request)).await {
        Ok(resp) => resp,
        Err(_) => CallResponse::error(PANE_UNRESPONSIVE),
    };
    // The user took over meanwhile, and can have handed back since. What this
    // found is a page they were using then, so the agent does not get it: the
    // call is made again afterwards.
    if STORE.paused() || STORE.too_old(began) {
        return CallResponse { started: resp.status != "paused", ..CallResponse::paused() };
    }
    if resp.status == "error" && resp.reason.as_deref() == Some(PANE_UNRESPONSIVE) {
        super::release_pane_state();
        emit_state(&app, None);
        return explain_unresponsive(resp, window_state(&app).await);
    }
    resp
}

async fn call_inner<R: Runtime>(app: &AppHandle<R>, request: CallRequest) -> CallResponse {
    let app = app.clone();
    ensure_store(&app);
    let req = request;
    if !TOOLS.contains(&req.tool.as_str()) {
        return CallResponse::error(format!("unknown browser tool '{}'", req.tool));
    }
    if !req.enabled {
        return CallResponse::denied(&DenyReason::FeatureOff, None);
    }
    if STORE.paused() {
        return CallResponse::paused();
    }
    STORE.hands.caught_up().await;
    // A form may have been sent meanwhile, and a second "Pay" would pay twice:
    // what the agent chose before the user had control is not carried out, and
    // nothing in a page they left before the agent has read it again.
    let began = super::store::now_ms();
    let tab = super::front_tab().map(|t| t.id).unwrap_or_default();
    let from_user = super::unseen(&tab);
    if !only_looks(&req) && (req.chosen_at.is_some_and(|at| STORE.too_old(at)) || (from_user && needs_the_page(&req))) {
        return after_the_user(req.interrupted);
    }
    let looks = only_looks(&req);
    let whole = matches!(req.tool.as_str(), "snapshot" | "read_text") && req.id.as_deref().is_none_or(str::is_empty);
    let mut resp = call_page(&app, req).await;
    if resp.status == "ok" && from_user && looks {
        if let Some(c) = resp.content.as_mut() {
            c.insert_str(0, PAGE_FROM_THE_USER);
        }
    }
    if resp.status == "ok" && whole {
        super::page_seen(&tab, began);
    }
    resp
}

/// A call whose turn it is, on whichever page is in front.
async fn call_page<R: Runtime>(app: &AppHandle<R>, req: CallRequest) -> CallResponse {
    // Said before anything else is asked: no point prompting for a site on a
    // platform that cannot take the picture.
    if req.tool == "screenshot" && cfg!(not(windows)) {
        return CallResponse::error(shot::UNSUPPORTED);
    }
    // The pane cannot answer while the window is minimized or hidden. Said up
    // front, before a lease is taken or anything is opened.
    let window = window_state(app).await;
    if window.unavailable() {
        return CallResponse::error(window.message());
    }
    let network = network_for(req.project_root.as_deref());
    if req.tool == "open" {
        return open(app, &req, &network).await;
    }
    if req.tool == "tabs" {
        return tabs(app, &req, &network).await;
    }
    let Guarded { tab, wv, url } = match guard(app, &req, &network).await {
        Gate::Go(g) => g,
        Gate::Stop(r) => return r,
    };
    take_control(app, &req, &network, &tab, &url);
    match req.tool.as_str() {
        "read_text" => read_text(&req, &tab, &wv, &url).await,
        "snapshot" => snapshot(&tab, &wv, &url).await,
        "screenshot" => screenshot(app, &req, &tab, &wv, &url).await,
        "scroll" => scroll(&req, &tab, wv, url).await,
        _ => act(app, &req, &network, tab, wv, url).await,
    }
}

/// The agent drives `tab` from here on: the navigation handler holds it and the
/// agent's other tabs to the policy, and the user is shown who has control.
fn take_control<R: Runtime>(app: &AppHandle<R>, req: &CallRequest, network: &NetworkPolicy, tab: &str, url: &Url) {
    STORE.drive(&req.owner);
    STORE.set_lease(network, req.unattended, req.enabled);
    for t in super::pane_tabs().iter().filter(|t| t.by_agent) {
        STORE.use_tab(&t.id);
    }
    STORE.use_tab(tab);
    emit_state(app, policy::host_key(url));
}

/// The tab `browser_open` goes to: the one in front when the agent brought the
/// page there or it is blank, and a new one otherwise, so a page of the user's
/// is never replaced. Nor is one of the agent's where the user was: going back
/// would show it. None when there are as many tabs as the pane keeps.
fn tab_to_open(tabs: &[PaneTab], new_tab: bool) -> Option<String> {
    let front = tabs.iter().find(|t| t.active);
    match front {
        Some(t) if t.url.is_empty() || (t.by_agent && !new_tab && !super::is_users_page(&t.id)) => Some(t.id.clone()),
        _ if tabs.len() >= MAX_PANE_TABS => None,
        _ => Some(super::new_tab_id()),
    }
}

/// `browser_tabs`: the agent's own tabs. Of the user's it learns that they are
/// there, and nothing about them.
async fn tabs<R: Runtime>(app: &AppHandle<R>, req: &CallRequest, network: &NetworkPolicy) -> CallResponse {
    let all = super::pane_tabs();
    // A page the user went to in one of them can be on a site it may not read.
    let may_read = |t: &PaneTab| Url::parse(&t.url).is_ok_and(|u| matches!(decide_for(req, network, &u), Decision::Allow));
    let op = req.op.as_deref().unwrap_or("list").trim().to_ascii_lowercase();
    if op == "list" {
        return CallResponse { status: "ok", content: Some(list_tabs(&all, may_read)), ..Default::default() };
    }
    if op != "switch" && op != "close" {
        return CallResponse::error("'op' must be list, switch or close");
    }
    let Some(tab) = req.tab.as_deref().map(str::trim).and_then(|id| all.iter().find(|t| t.id == id && t.by_agent)) else {
        return CallResponse::error("There is no such tab of yours. Call browser_tabs with op \"list\" to see them.");
    };
    let (event, done): (_, fn(&[PaneTab], &str) -> bool) = if op == "switch" {
        (EVENT_SHOW_TAB, |tabs, id| tabs.iter().any(|t| t.id == id && t.active))
    } else {
        (EVENT_CLOSE_TAB, |tabs, id| !tabs.iter().any(|t| t.id == id))
    };
    emit_to_main(app, event, json!({ "tab": tab.id }));
    let t0 = Instant::now();
    while !done(&super::pane_tabs(), &tab.id) {
        if t0.elapsed() > TAB_TIMEOUT {
            return CallResponse::error("The browser pane did not do it. Try again.");
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let said = if op == "switch" {
        STORE.use_tab(&tab.id);
        format!("Switched to tab {}. Node ids from another tab do not work here: call browser_snapshot.", tab.id)
    } else {
        format!("Closed tab {}.\n{}", tab.id, list_tabs(&super::pane_tabs(), may_read))
    };
    CallResponse { status: "ok", content: Some(said), ..Default::default() }
}

fn list_tabs(all: &[PaneTab], may_read: impl Fn(&PaneTab) -> bool) -> String {
    let mut lines = Vec::new();
    for t in all.iter().filter(|t| t.by_agent) {
        let page = if t.url.is_empty() {
            "(blank)".to_string()
        } else if !may_read(t) {
            "(a site that has not been approved)".to_string()
        } else {
            format!("\"{}\" {}", super::title_for_agent(t).replace('"', "'"), super::address_for_agent(&t.id, &t.url))
        };
        lines.push(format!("{} {} {page}", if t.active { "*" } else { "-" }, t.id));
    }
    let users = all.len() - lines.len();
    let mut said = format!("{} tab(s) of yours; * marks the one in front.", lines.len());
    if users > 0 {
        said.push_str(&format!(" {users} more belong(s) to the user."));
    }
    if !lines.is_empty() {
        said.push('\n');
        said.push_str(&fence::fence("tabs", "", &lines.join("\n"), fence::MAX_STATUS_CHARS));
    }
    said
}

async fn open<R: Runtime>(app: &AppHandle<R>, req: &CallRequest, network: &NetworkPolicy) -> CallResponse {
    let raw = match str_arg(&req.url, "url", policy::MAX_URL_LEN) {
        Ok(s) => s,
        Err(r) => return r,
    };
    let target = match Url::parse(raw.trim()) {
        Ok(u) => u,
        Err(e) => return CallResponse::error(format!("not a valid URL: {e}")),
    };
    match decide_for(req, network, &target) {
        Decision::Allow => {}
        Decision::Ask { host } => return CallResponse::permission(host, target.as_str()),
        Decision::Deny(reason) => return CallResponse::denied(&reason, Some(target.as_str())),
    }
    if let Some(reason) = dns_block(&target).await {
        return CallResponse::denied(&reason, Some(target.as_str()));
    }
    if let Some(host) = policy::host_key(&target) {
        STORE.note_visit(&host, Duration::from_secs(60));
        // This site is approved: its own pages and subdomains may load. Any
        // other site its pages redirect to is stopped and asked about.
        STORE.add_visit(&host);
    }
    let Some(tab) = tab_to_open(&super::pane_tabs(), req.new_tab.unwrap_or(false)) else {
        return CallResponse::error(format!(
            "{MAX_PANE_TABS} tabs are open, the most the browser pane keeps. Close one of yours with browser_tabs, or ask the user to close some."
        ));
    };
    // The lease goes up before the pane loads anything, so the navigation
    // handler already enforces the policy on this load and its redirects.
    take_control(app, req, network, &tab, &target);

    // This call reports a blocked hop (and asks) itself; the handler must not
    // raise a second prompt for the same thing.
    struct Opening<'a>(&'a str);
    impl Drop for Opening<'_> {
        fn drop(&mut self) {
            super::set_opening(self.0, false);
        }
    }
    super::set_opening(&tab, true);
    let _opening = Opening(&tab);
    let block0 = super::block_seq(&tab);
    let seq0 = super::load_seq(&tab);
    let mut already_there = false;
    if let Some(existing) = tab_view(app, &tab) {
        match pane_url(&existing).await {
            Ok(u) => already_there = same_page(&u, &target),
            // Slow, not broken: say so.
            Err(e) if e == PANE_UNRESPONSIVE => return CallResponse::error(e),
            // The webview exists but is dead (it cannot be spoken to). Close
            // it so the web side builds a fresh one below.
            Err(_) => {
                let dead = existing.clone();
                let _ = run_step(STEP_BUDGET, move || dead.close()).await;
                for _ in 0..20 {
                    if tab_view(app, &tab).is_none() {
                        break;
                    }
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
        }
    }
    emit_to_main(app, EVENT_OPEN_PANE, json!({ "url": target.as_str(), "tab": tab }));

    // The web side creates the webview when the pane opens; wait for it. If it
    // has not appeared, ask again with `recreate`: the view may have failed to
    // start (WebView2 can refuse at startup) and the web side retries from
    // scratch rather than staying on its fallback.
    let t0 = Instant::now();
    let mut asked_again = 0u32;
    let wv = loop {
        if let Some(w) = tab_view(app, &tab) {
            break w;
        }
        // Taken over, or the run stopped, before there was a page.
        if !STORE.drives(&tab) {
            return CallResponse::error("The browser pane was taken away before the page opened.");
        }
        let waited = t0.elapsed();
        if waited > OPEN_PANE_TIMEOUT {
            return CallResponse::error(
                "The browser pane could not be created: its webview did not start. Close the preview panel and try again; if it keeps failing, restart Flint.",
            );
        }
        if waited > Duration::from_secs(3) * (asked_again + 1) / 1 && asked_again < 2 {
            asked_again += 1;
            emit_to_main(app, EVENT_OPEN_PANE, json!({ "url": target.as_str(), "tab": tab, "recreate": true }));
        }
        tokio::time::sleep(Duration::from_millis(100)).await;
    };
    let start_wait = if already_there { Duration::ZERO } else { Duration::from_secs(6) };
    settle(&tab, &wv, seq0, block0, start_wait, OPEN_LOAD_TIMEOUT).await;

    // A hop was stopped on the way (a redirect out of the approved site, or to
    // an address that is never allowed): say what, and why, rather than judging
    // whatever page the pane is still showing.
    if super::block_seq(&tab) != block0 {
        if let Some(b) = super::last_block(&tab) {
            return match b.needs_approval {
                // Ask about the host it tried to reach. Once approved, opening
                // the same page again follows the redirect.
                Some(host) => CallResponse::permission(host, &b.url),
                None => CallResponse { status: "denied", reason: Some(b.reason), url: Some(b.url), ..Default::default() },
            };
        }
    }

    // Where the page really is now: a redirect may have moved it.
    let now = match pane_url(&wv).await {
        Ok(u) => u,
        Err(e) => return CallResponse::error(e),
    };
    match decide_for(req, network, &now) {
        Decision::Allow => {}
        Decision::Ask { host } => {
            // Redirected to a site nobody approved. Nothing was read from it.
            return CallResponse::permission(host, now.as_str());
        }
        Decision::Deny(reason) => {
            blank(&wv);
            return CallResponse::denied(&reason, Some(now.as_str()));
        }
    }
    if let Some(reason) = dns_block(&now).await {
        blank(&wv);
        return CallResponse::denied(&reason, Some(now.as_str()));
    }
    let info = eval(&wv, "info", json!({})).await.unwrap_or(json!({}));
    let title = info["title"].as_str().unwrap_or("").to_string();
    let redirected = !same_page(&now, &target);
    let tabs = super::pane_tabs().len();
    let place = if tabs > 1 { format!(" in tab {tab}") } else { String::new() };
    let mut body = format!("Opened{place}. Title: {title}\nAddress: {}", super::address_for_agent(&tab, now.as_str()));
    if redirected {
        body.push_str(&format!("\nRedirected from {target}"));
    }
    body.push_str("\nCall browser_read_text to read the page or browser_snapshot to see its controls.");
    CallResponse::found(&tab, "status", now.as_str(), &body, fence::MAX_STATUS_CHARS, Some(title))
}

async fn read_text<R: Runtime>(req: &CallRequest, tab: &str, wv: &Webview<R>, url: &Url) -> CallResponse {
    let max = req.max_chars.unwrap_or(fence::MAX_TEXT_CHARS).clamp(500, fence::MAX_TEXT_CHARS);
    let mut args = json!({ "max": max + 1 });
    if let Some(id) = req.id.as_deref().filter(|s| !s.is_empty()) {
        args["id"] = json!(id);
    }
    match eval(wv, "text", args).await {
        Ok(v) if v["ok"] == true => {
            let title = v["title"].as_str().unwrap_or("").to_string();
            let page = v["url"].as_str().unwrap_or(url.as_str()).to_string();
            let text = v["text"].as_str().unwrap_or("");
            let body = format!("Title: {title}\n\n{}", text.trim());
            CallResponse::found(tab, "text", &page, &body, max, Some(title))
        }
        Ok(v) => script_error(&v),
        Err(e) => CallResponse::error(e),
    }
}

async fn snapshot<R: Runtime>(tab: &str, wv: &Webview<R>, url: &Url) -> CallResponse {
    // Counted over all tabs, so a node id of one is never taken for one of another.
    static TAKEN: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(1);
    let gen = TAKEN.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
    match eval(wv, "snapshot", json!({ "gen": gen, "short": super::is_users_page(tab) })).await {
        Ok(v) if v["ok"] == true => {
            let title = v["title"].as_str().unwrap_or("").to_string();
            let page = v["url"].as_str().unwrap_or(url.as_str()).to_string();
            let tree = v["snapshot"].as_str().unwrap_or("");
            let note = if v["truncated"] == true { "\n(The page is large: this is the first part.)" } else { "" };
            let body = format!(
                "Title: {title}\nNode ids like [3.12] work with browser_click, browser_type, browser_press and browser_select until the page changes or you take another snapshot.\n\n{tree}{note}"
            );
            CallResponse::found(tab, "snapshot", &page, &body, fence::MAX_SNAPSHOT_CHARS, Some(title))
        }
        Ok(v) => script_error(&v),
        Err(e) => CallResponse::error(e),
    }
}

async fn screenshot<R: Runtime>(app: &AppHandle<R>, req: &CallRequest, tab: &str, wv: &Webview<R>, url: &Url) -> CallResponse {
    // The picture is saved, and a model can be able to look at a file: what the
    // user typed is not to be read on it.
    let dots = super::is_users_page(tab);
    if dots {
        let mut drawn = eval(wv, "dots", json!({ "on": true })).await;
        for _ in 0..DRAWN_TRIES {
            if !matches!(&drawn, Ok(v) if v["drawn"] == false) {
                break;
            }
            tokio::time::sleep(Duration::from_millis(50)).await;
            drawn = eval(wv, "drawn", json!({})).await;
        }
        match drawn {
            Ok(v) if v["drawn"] == true => {}
            Ok(v) if v["ok"] == false => return script_error(&v),
            Ok(_) => return CallResponse::error("The page could not be prepared for a picture. Try again."),
            Err(e) => return CallResponse::error(e),
        }
    }
    let png = shot::capture(wv).await;
    if dots {
        let _ = eval(wv, "dots", json!({ "on": false })).await;
    }
    let png = match png {
        Ok(b) => b,
        Err(e) => return CallResponse::error(e.message()),
    };
    let shot = match shot::validate(png) {
        Ok(s) => s,
        Err(why) => return CallResponse::error(format!("could not capture the browser pane: {why}")),
    };
    let dir = crate::core::app::commands::get_jan_data_folder_path(app.clone())
        .join("browser-agent")
        .join("screenshots");
    let run = if req.run_id.is_empty() { "default" } else { req.run_id.as_str() };
    let path = match shot::save(&dir, run, &shot) {
        Ok(p) => p,
        Err(e) => return CallResponse::error(format!("could not save the screenshot: {e}")),
    };
    // The picture is page content, like the text: fenced, and it does not go
    // to the model (the desktop tool pipeline carries text). The user sees it
    // on the tool card.
    let body = format!(
        "Screenshot of the browser pane, {}x{} pixels, {} KiB, saved to {}.
The user can see it on the tool card. This tool does not show you the pixels; use browser_snapshot or browser_read_text for the page's content.",
        shot.width,
        shot.height,
        shot.png.len() / 1024,
        path.display()
    );
    use base64::Engine as _;
    let mut resp = CallResponse::found(tab, "screenshot", url.as_str(), &body, fence::MAX_STATUS_CHARS, None);
    resp.image = Some(base64::engine::general_purpose::STANDARD.encode(&shot.png));
    resp
}

fn script_error(v: &Value) -> CallResponse {
    CallResponse::error(v["error"].as_str().unwrap_or("the page refused the operation").to_string())
}

async fn act<R: Runtime>(app: &AppHandle<R>, req: &CallRequest, network: &NetworkPolicy, tab: String, wv: Webview<R>, url: Url) -> CallResponse {
    let mut args = json!({ "confirmed": req.confirmed, "pointer": pointer_args(req.pointer, req.reduce_motion) });
    match req.tool.as_str() {
        "click" => match str_arg(&req.id, "id", 16) {
            Ok(id) => args["id"] = json!(id),
            Err(r) => return r,
        },
        "type" => {
            match str_arg(&req.id, "id", 16) {
                Ok(id) => args["id"] = json!(id),
                Err(r) => return r,
            }
            match str_arg(&req.text, "text", MAX_TEXT_ARG) {
                Ok(t) => args["text"] = json!(t),
                Err(r) => return r,
            }
            if let Some(c) = req.clear {
                args["clear"] = json!(c);
            }
        }
        "press" => {
            match str_arg(&req.key, "key", 16) {
                Ok(k) => args["key"] = json!(k),
                Err(r) => return r,
            }
            if let Some(id) = req.id.as_deref().filter(|s| !s.is_empty()) {
                args["id"] = json!(id);
            }
        }
        "select" => {
            match str_arg(&req.id, "id", 16) {
                Ok(id) => args["id"] = json!(id),
                Err(r) => return r,
            }
            match str_arg(&req.value, "value", MAX_VALUE_ARG) {
                Ok(v) => args["value"] = json!(v),
                Err(r) => return r,
            }
        }
        _ => return CallResponse::error("unsupported action"),
    }

    // A dry run first: it validates the node id and says whether the control
    // is submit-like, without doing anything. A submit-like one is reported
    // back before it happens and costs no action; the web side asks the user
    // and calls again with `confirmed`.
    let mut dry = args.clone();
    dry["dry"] = json!(true);
    let label = match eval(&wv, &req.tool, dry).await {
        Ok(v) if v["needs_confirm"] == true => {
            if req.validate_only {
                return validated(v["label"].as_str(), &url);
            }
            return confirmation(&v, &url);
        }
        Ok(v) if v["ok"] == true => v["label"].as_str().map(String::from),
        Ok(v) => return script_error(&v),
        Err(e) => return CallResponse::error(e),
    };
    if req.validate_only {
        return validated(label.as_deref(), &url);
    }
    let cap = req.max_actions.unwrap_or(DEFAULT_MAX_ACTIONS);
    let run = if req.run_id.is_empty() { "default" } else { req.run_id.as_str() };
    let used = match STORE.take_action(run, cap) {
        Ok(n) => n,
        Err(n) => {
            return CallResponse::error(format!(
                "This run has used its {n} browser actions. Stop here and tell the user where you got to; they can continue in a new request."
            ));
        }
    };

    // Everything that decides whether this may happen -- the domain, the user's
    // approval, the confirmation of a submit-like control, the action cap -- is
    // behind us. Only now does the pointer move, and the host waits for it.
    let has_target = req.tool != "press" || req.id.as_deref().is_some_and(|s| !s.is_empty());
    if has_target && req.pointer.unwrap_or(true) {
        let mut mv = json!({ "pointer": pointer_args(req.pointer, req.reduce_motion) });
        if let Some(id) = args.get("id") {
            mv["id"] = id.clone();
        }
        match eval(&wv, "move", mv).await {
            Ok(v) if v["ok"] == true => {
                let wait = v["wait"].as_u64().unwrap_or(0).min(MAX_MOTION_WAIT_MS);
                if wait > 0 {
                    tokio::time::sleep(Duration::from_millis(wait)).await;
                }
            }
            Ok(v) => return script_error(&v),
            Err(e) => return CallResponse::error(e),
        }
    }

    // The user took over while the pointer was on its way.
    if STORE.paused() {
        return CallResponse::paused();
    }
    let block0 = super::block_seq(&tab);
    let seq0 = super::load_seq(&tab);
    let result = match eval(&wv, &req.tool, args).await {
        Ok(v) if v["needs_confirm"] == true => return confirmation(&v, &url),
        Ok(v) if v["ok"] == true => v,
        Ok(v) => return script_error(&v),
        Err(e) => return CallResponse::error(e),
    };
    settle(&tab, &wv, seq0, block0, Duration::from_millis(700), ACTION_LOAD_TIMEOUT).await;

    // Where the page is after the action: it may have moved anywhere.
    let now = pane_url(&wv).await.unwrap_or_else(|_| url.clone());
    let info = eval(&wv, "info", json!({})).await.unwrap_or(json!({}));
    let title = info["title"].as_str().unwrap_or("").to_string();
    let what = match req.tool.as_str() {
        "click" => format!("Clicked \"{}\".", result["clicked"].as_str().unwrap_or("")),
        "type" => format!("Typed {} characters into \"{}\".", result["typed"], result["field"].as_str().unwrap_or("")),
        "press" => format!("Pressed {}.", result["pressed"].as_str().unwrap_or("")),
        _ => format!("Selected \"{}\".", result["selected"].as_str().unwrap_or("")),
    };
    let mut body = format!("{what}
Page now: {title}
Address: {}
Actions used this run: {used} of {}", super::address_for_agent(&tab, now.as_str()), cap.clamp(1, super::store::MAX_ACTIONS_CEILING));
    match decide_for(req, network, &now) {
        Decision::Allow => {}
        Decision::Ask { host } => {
            body.push_str(&format!(
                "
The page moved to {host}, which has not been approved. The next browser tool call will ask the user."
            ));
        }
        Decision::Deny(reason) => {
            blank(&wv);
            emit_to_main(app, EVENT_BLOCKED, json!({ "url": now.as_str(), "reason": reason.message() }));
            return CallResponse::denied(&reason, Some(now.as_str()));
        }
    }
    let mut resp = CallResponse::found(&tab, "status", now.as_str(), &body, fence::MAX_STATUS_CHARS, Some(title));
    resp.actions_used = Some(used);
    resp
}

/// The answer to `validate_only`: the action could be taken, on this control.
fn validated(label: Option<&str>, url: &Url) -> CallResponse {
    CallResponse {
        status: "ok",
        content: Some(String::new()),
        url: Some(url.to_string()),
        label: label.filter(|l| !l.is_empty()).map(String::from),
        ..Default::default()
    }
}

fn confirmation(v: &Value, url: &Url) -> CallResponse {
    CallResponse {
        status: "needs_confirmation",
        label: v["label"].as_str().map(String::from),
        reason: v["reason"].as_str().map(String::from),
        url: Some(url.to_string()),
        ..Default::default()
    }
}

// --- grants, rules, control ---------------------------------------------------

#[derive(Debug, Serialize)]
pub struct StateView {
    pub active: bool,
    pub paused: bool,
}

#[tauri::command]
pub async fn browser_agent_status() -> StateView {
    StateView { active: STORE.driving(), paused: STORE.paused() }
}

/// The pane's tabs changed. The web side makes and closes them; the tool calls
/// act on the one in front.
#[tauri::command]
pub async fn browser_agent_tabs<R: Runtime>(app: AppHandle<R>, tabs: Vec<PaneTab>) {
    for closed in super::set_pane_tabs(tabs) {
        // The web side has closed its page as well, unless it lost sight of it.
        if let Some(wv) = tab_view(&app, &closed) {
            let _ = wv.close();
        }
    }
}

/// A call of the conversation `owner` waits for the user to hand the pane back.
/// Answers after a while even if they have not (false), so a run that was
/// stopped does not wait for good.
#[tauri::command]
pub async fn browser_agent_wait<R: Runtime>(app: AppHandle<R>, owner: String) -> bool {
    let wait = STORE.until_handed_back(&owner, HAND_BACK_WAIT);
    tokio::pin!(wait);
    // Said once it is counted: the pill then tells the user that Flint waits.
    let early = tokio::select! {
        biased;
        done = &mut wait => Some(done),
        _ = std::future::ready(()) => None,
    };
    emit_state(&app, None);
    let done = match early {
        Some(done) => done,
        None => wait.await,
    };
    // The run asks again at once if it still wants to wait; if it does not, the
    // pill stops saying so.
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(if done { 0 } else { 1_000 })).await;
        emit_state(&app, None);
    });
    done
}

/// The run of the conversation `owner` is over: the pane is the user's again.
pub fn release<R: Runtime>(app: &AppHandle<R>, owner: &str) {
    let by_hand = STORE.paused();
    if STORE.release(owner) {
        if by_hand && !STORE.paused() {
            the_user_is_done(app);
        }
        pointer_mode(app, "remove");
        emit_state(app, None);
    }
}

/// The user does not have control any more. What was typed counts as theirs
/// until every page has taken in what they did: a busy one does so much later.
fn the_user_is_done<R: Runtime>(app: &AppHandle<R>) {
    super::note_users_pages();
    let Some(number) = STORE.hands.under_way() else { return };
    let app = app.clone();
    tauri::async_runtime::spawn(async move {
        for tab in super::pane_tabs() {
            while let Some(wv) = tab_view(&app, &tab.id) {
                // An error is an answer too: the page went, and its fields with it.
                if !matches!(eval(&wv, "info", json!({})).await, Err(e) if e == PANE_UNRESPONSIVE) {
                    break;
                }
            }
        }
        STORE.hands.end(number);
    });
}

/// Run a script in a page without waiting for it: a page that hangs must not
/// hold up the caller, which can be a command on the main thread. That one has
/// no runtime of its own, so the app's is asked and not Tokio's.
fn run_aside<R: Runtime>(wv: Webview<R>, js: String) {
    drop(tauri::async_runtime::spawn_blocking(move || {
        let _ = wv.eval(js);
    }));
}

/// The user answered the domain prompt. `scope` is `once`, `session` or `always`.
#[tauri::command]
pub async fn browser_agent_grant<R: Runtime>(app: AppHandle<R>, pattern: String, scope: String) -> Result<String, String> {
    ensure_store(&app);
    let scope = Scope::parse(&scope).ok_or_else(|| "scope must be once, session or always".to_string())?;
    STORE.grant(&pattern, scope)
}

/// The user chose "never" for a site.
#[tauri::command]
pub async fn browser_agent_block<R: Runtime>(app: AppHandle<R>, pattern: String) -> Result<policy::DomainRule, String> {
    ensure_store(&app);
    STORE.rule_set(&pattern, Verdict::Deny, false)
}

#[tauri::command]
pub async fn browser_agent_rules<R: Runtime>(app: AppHandle<R>) -> Vec<policy::DomainRule> {
    ensure_store(&app);
    STORE.rules()
}

/// Why the saved rules could not be loaded (the file was moved aside), or None.
/// While set, the agent browser denies every site.
#[tauri::command]
pub async fn browser_agent_rules_damage<R: Runtime>(app: AppHandle<R>) -> Option<String> {
    ensure_store(&app);
    STORE.damaged()
}

/// The user has seen the damage report: rules work again, from an empty set.
#[tauri::command]
pub async fn browser_agent_rules_acknowledge_damage<R: Runtime>(app: AppHandle<R>) {
    ensure_store(&app);
    STORE.acknowledge_damage();
}

#[tauri::command]
pub async fn browser_agent_rule_set<R: Runtime>(
    app: AppHandle<R>,
    pattern: String,
    verdict: String,
    private_ok: Option<bool>,
) -> Result<policy::DomainRule, String> {
    ensure_store(&app);
    let verdict = match verdict.as_str() {
        "allow" => Verdict::Allow,
        "deny" => Verdict::Deny,
        _ => return Err("verdict must be allow or deny".into()),
    };
    STORE.rule_set(&pattern, verdict, private_ok.unwrap_or(false))
}

#[tauri::command]
pub async fn browser_agent_rule_remove<R: Runtime>(app: AppHandle<R>, pattern: String) -> Result<bool, String> {
    ensure_store(&app);
    STORE.rule_remove(&pattern)
}

/// The grants that are not saved (this session, this visit), with their age.
#[tauri::command]
pub async fn browser_agent_grants() -> Vec<super::store::GrantView> {
    STORE.grants()
}

/// Forget the "this session" and "once" grants.
#[tauri::command]
pub async fn browser_agent_clear_grants() {
    STORE.clear_session_grants();
}

/// The user took the browser over: calls wait until `resume`.
#[tauri::command]
pub async fn browser_agent_stop<R: Runtime>(app: AppHandle<R>) {
    STORE.set_paused(true);
    pointer_mode(&app, "hide");
    emit_state(&app, None);
}

/// The user hands it back: the agent goes on in the tab in front.
#[tauri::command]
pub async fn browser_agent_resume<R: Runtime>(app: AppHandle<R>) {
    if STORE.paused() {
        the_user_is_done(&app);
    }
    STORE.set_paused(false);
    pointer_mode(&app, "show");
    emit_state(&app, None);
}

/// Hide, show or remove the pointer on the pane, without waiting for an answer.
fn pointer_mode<R: Runtime>(app: &AppHandle<R>, mode: &str) {
    if let Some((_, wv)) = pane(app) {
        run_aside(wv, script::build(script::state_key(), "pointer", &json!({ "mode": mode })));
    }
}

/// `browser_scroll`: wheel-like scrolling with the pointer hovering where a
/// wheel would act. It is a read-like action (no approval beyond the domain
/// prompt that got us here) and counts toward the run's action cap.
async fn scroll<R: Runtime>(req: &CallRequest, tab: &str, wv: Webview<R>, url: Url) -> CallResponse {
    let spec = match parse_scroll(&req.direction, &req.amount, &req.id) {
        Ok(s) => s,
        Err(e) => return CallResponse::error(e),
    };
    let mut args = json!({ "amount": spec.amount, "pointer": pointer_args(req.pointer, req.reduce_motion) });
    if let Some(d) = &spec.direction {
        args["direction"] = json!(d);
    }
    if let Some(i) = &spec.id {
        args["id"] = json!(i);
    }
    let mut dry = args.clone();
    dry["dry"] = json!(true);
    match eval(&wv, "scroll", dry).await {
        Ok(v) if v["ok"] == true => {}
        Ok(v) => return script_error(&v),
        Err(e) => return CallResponse::error(e),
    }
    let cap = req.max_actions.unwrap_or(DEFAULT_MAX_ACTIONS);
    let run = if req.run_id.is_empty() { "default" } else { req.run_id.as_str() };
    let used = match STORE.take_action(run, cap) {
        Ok(n) => n,
        Err(n) => {
            return CallResponse::error(format!(
                "This run has used its {n} browser actions. Stop here and tell the user where you got to; they can continue in a new request."
            ));
        }
    };
    let wait = match eval(&wv, "scroll", args).await {
        Ok(v) if v["ok"] == true => v["wait"].as_u64().unwrap_or(0).min(MAX_MOTION_WAIT_MS),
        Ok(v) => return script_error(&v),
        Err(e) => return CallResponse::error(e),
    };
    if wait > 0 {
        tokio::time::sleep(Duration::from_millis(wait)).await;
    }
    let mut info_args = json!({});
    if let Some(d) = &spec.direction {
        info_args["direction"] = json!(d);
    }
    if let Some(i) = &spec.id {
        info_args["id"] = json!(i);
    }
    let info = match eval(&wv, "scrollinfo", info_args).await {
        Ok(v) if v["ok"] == true => v,
        Ok(v) => return script_error(&v),
        Err(e) => return CallResponse::error(e),
    };
    let more = |d: &str| if info["more"][d] == true { "yes" } else { "no" };
    let what = match (&spec.direction, &spec.id) {
        (Some(d), _) => format!("Scrolled {d}."),
        (None, _) => "Brought the element into view.".to_string(),
    };
    let mut body = format!(
        "{what}\nScroll position: x={}, y={} (the {} can scroll to x={}, y={}).\nMore content: above {}, below {}, left {}, right {}.",
        info["x"], info["y"], info["scrolled"].as_str().unwrap_or("page"), info["max_x"], info["max_y"],
        more("up"), more("down"), more("left"), more("right"),
    );
    if info["target_visible"] == false {
        body.push_str("\nThe element is still not fully in view.");
    }
    body.push_str(&format!("\nActions used this run: {used} of {}", cap.clamp(1, super::store::MAX_ACTIONS_CEILING)));
    let page = info["url"].as_str().unwrap_or(url.as_str()).to_string();
    let mut resp = CallResponse::found(tab, "status", &page, &body, fence::MAX_STATUS_CHARS, None);
    resp.actions_used = Some(used);
    resp
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(v: &str) -> Option<String> {
        Some(v.to_string())
    }

    fn tab(id: &str, url: &str, by_agent: bool, active: bool) -> PaneTab {
        PaneTab { id: id.into(), url: url.into(), title: format!("Title {id}"), by_agent, active }
    }

    #[test]
    fn a_page_of_the_users_is_never_replaced() {
        let _serial = crate::core::browser_agent::tests::SERIAL.lock().unwrap_or_else(|e| e.into_inner());
        let new = |id: Option<String>| id.is_some_and(|i| i.starts_with('a') && i != "a900");
        assert!(new(tab_to_open(&[], false)), "nothing open yet");
        let users = [tab("u1", "http://localhost:5173/", false, true)];
        assert!(new(tab_to_open(&users, false)) && new(tab_to_open(&users, true)));
        // In its own tab it goes on, unless it asks for another.
        let own = [tab("u1", "https://a.test/", false, false), tab("a900", "https://b.test/", true, true)];
        assert_eq!(tab_to_open(&own, false).as_deref(), Some("a900"));
        assert!(new(tab_to_open(&own, true)));
        // The user was in it: going back from there would show where.
        crate::core::browser_agent::set_pane_tabs(own.to_vec());
        crate::core::browser_agent::note_users_pages();
        assert!(new(tab_to_open(&own, false)));
        crate::core::browser_agent::set_pane_tabs(Vec::new());
        // A blank tab is there to be used, whoever opened it.
        assert_eq!(tab_to_open(&[tab("u2", "", false, true)], true).as_deref(), Some("u2"));
        // Full: only its own tab is left to it.
        let mut full: Vec<_> = (0..MAX_PANE_TABS).map(|i| tab(&format!("u{i}"), "https://a.test/", false, i == 0)).collect();
        assert_eq!(tab_to_open(&full, false), None);
        full[0].by_agent = true;
        assert_eq!(tab_to_open(&full, false).as_deref(), Some("u0"));
        assert_eq!(tab_to_open(&full, true), None);
    }

    #[test]
    fn the_agent_learns_nothing_about_the_users_tabs() {
        let said = list_tabs(&[
            tab("a1", "https://a.test/", true, false),
            tab("u1", "https://bank.test/account?id=7", false, true),
            tab("a2", "", true, false),
            tab("a3", "https://private.test/plans", true, false),
        ], |t| t.id != "a3");
        assert!(said.starts_with("3 tab(s) of yours") && said.contains("1 more belong(s) to the user"), "{said}");
        assert!(said.contains("- a1 \"Title a1\" https://a.test/") && said.contains("- a2 (blank)"), "{said}");
        assert!(said.contains("- a3 (a site that has not been approved)") && !said.contains("Title a3") && !said.contains("private.test"), "{said}");
        assert!(!said.contains("bank.test") && !said.contains("Title u1") && !said.contains("u1"), "{said}");
        let fence_at = said.find("<untrusted_web_content").expect("titles are the page's words");
        assert!(!said[..fence_at].contains("Title"), "{said}");
    }

    #[test]
    fn after_the_user_looking_goes_on_and_acting_is_answered() {
        let req = |tool: &str, op: Option<&str>| CallRequest { tool: tool.into(), op: op.map(String::from), ..serde_json::from_str("{\"tool\":\"x\"}").unwrap() };
        for tool in ["read_text", "snapshot", "screenshot", "scroll", "tabs"] {
            assert!(only_looks(&req(tool, None)), "{tool}");
        }
        for tool in ["open", "click", "type", "press", "select"] {
            assert!(!only_looks(&req(tool, None)), "{tool}");
        }
        assert!(only_looks(&req("tabs", Some("list"))) && !only_looks(&req("tabs", Some("close"))));
        // The page the user left can be one the agent may not read: it must be
        // able to go somewhere else without having looked at it.
        assert!(needs_the_page(&req("click", None)) && !needs_the_page(&req("open", None)) && !needs_the_page(&req("tabs", Some("close"))));
        let not_run = after_the_user(false);
        assert_eq!(not_run.status, "handed_back");
        assert!(not_run.content.as_deref().unwrap().starts_with("Not run:"));
        // It may have been done when the user took over, so it does not say it was not.
        assert!(!after_the_user(true).content.unwrap().contains("Not run"));
    }

    #[test]
    fn pointer_flags_reach_the_script() {
        assert_eq!(pointer_args(None, None), json!({ "show": true, "reduce": null }));
        assert_eq!(pointer_args(Some(false), Some(true)), json!({ "show": false, "reduce": true }));
        assert_eq!(pointer_args(Some(true), Some(false)), json!({ "show": true, "reduce": false }));
    }

    #[test]
    fn a_request_without_the_flags_draws_the_pointer_and_follows_the_system() {
        let req: CallRequest = serde_json::from_str(r#"{"tool":"click"}"#).unwrap();
        assert_eq!(req.pointer, None);
        assert_eq!(req.reduce_motion, None);
        assert_eq!(pointer_args(req.pointer, req.reduce_motion), json!({ "show": true, "reduce": null }));
        let req: CallRequest =
            serde_json::from_str(r#"{"tool":"click","pointer":false,"reduce_motion":true}"#).unwrap();
        assert_eq!(pointer_args(req.pointer, req.reduce_motion), json!({ "show": false, "reduce": true }));
    }

    #[test]
    #[allow(clippy::assertions_on_constants)]
    fn motion_never_adds_more_than_the_cap() {
        assert!(MAX_MOTION_WAIT_MS <= 900);
        assert_eq!(10_000u64.min(MAX_MOTION_WAIT_MS), 900);
    }

    #[test]
    fn scroll_needs_a_direction_or_a_node() {
        assert!(parse_scroll(&None, &None, &None).is_err());
        assert!(parse_scroll(&s("  "), &None, &s("")).is_err());
        let by_node = parse_scroll(&None, &None, &s("3.12")).unwrap();
        assert_eq!(by_node.id.as_deref(), Some("3.12"));
        assert_eq!(by_node.direction, None);
    }

    #[test]
    fn scroll_directions_are_a_closed_set() {
        for d in ["up", "DOWN", " Left ", "right"] {
            assert!(parse_scroll(&s(d), &None, &None).is_ok(), "{d}");
        }
        for d in ["diagonal", "top", "forward", "up; rm"] {
            assert!(parse_scroll(&s(d), &None, &None).is_err(), "{d}");
        }
    }

    #[test]
    fn scroll_amounts_are_bounded() {
        let ok = |a: &str| parse_scroll(&s("down"), &s(a), &None).unwrap().amount;
        assert_eq!(ok("page"), json!({ "kind": "page" }));
        assert_eq!(ok("HALF"), json!({ "kind": "half" }));
        assert_eq!(ok("250"), json!({ "kind": "px", "px": 250 }));
        assert_eq!(ok("250px"), json!({ "kind": "px", "px": 250 }));
        assert_eq!(ok("1"), json!({ "kind": "px", "px": 1 }));
        assert_eq!(ok(&MAX_SCROLL_PX.to_string()), json!({ "kind": "px", "px": MAX_SCROLL_PX }));
        // Default is a page.
        assert_eq!(parse_scroll(&s("down"), &None, &None).unwrap().amount, json!({ "kind": "page" }));
        for bad in ["0", "-5", "10001", "99999999999", "1e3", "lots", "2.5", "--"] {
            assert!(parse_scroll(&s("down"), &s(bad), &None).is_err(), "{bad}");
        }
    }

    #[test]
    fn scroll_ids_are_length_limited() {
        assert!(parse_scroll(&None, &None, &s(&"9".repeat(17))).is_err());
        assert!(parse_scroll(&None, &None, &s(&"9".repeat(16))).is_ok());
    }

    #[test]
    fn a_validation_describes_its_target_and_does_nothing_else() {
        let url = Url::parse("https://shop.test/cart?id=7").unwrap();
        let v = validated(Some("Add to cart"), &url);
        assert_eq!(v.status, "ok");
        assert_eq!(v.content.as_deref(), Some(""));
        assert_eq!(v.label.as_deref(), Some("Add to cart"));
        assert_eq!(v.url.as_deref(), Some("https://shop.test/cart?id=7"));
        // An empty label (a keypress with no target) is left out.
        assert_eq!(validated(Some(""), &url).label, None);
        assert_eq!(validated(None, &url).label, None);
        // And it is off unless asked for.
        let req: CallRequest = serde_json::from_str(r#"{"tool":"click"}"#).unwrap();
        assert!(!req.validate_only);
        let req: CallRequest = serde_json::from_str(r#"{"tool":"click","validate_only":true}"#).unwrap();
        assert!(req.validate_only);
    }

    #[test]
    fn an_unresponsive_pane_is_explained_by_the_window_state() {
        let timed_out = || CallResponse::error(PANE_UNRESPONSIVE);
        let minimized = explain_unresponsive(timed_out(), WindowState { minimized: Some(true), visible: Some(true) });
        assert_eq!(minimized.status, "error");
        assert!(minimized.reason.as_deref().unwrap().contains("minimized"), "{:?}", minimized.reason);
        assert!(minimized.reason.as_deref().unwrap().contains("Restore the Flint window"));
        let unknown = explain_unresponsive(timed_out(), WindowState::default());
        assert!(unknown.reason.as_deref().unwrap().contains("hidden or minimized"));
        // Other errors, and successful answers, keep their own words.
        let other = explain_unresponsive(CallResponse::error("stale node"), WindowState { minimized: Some(true), visible: None });
        assert_eq!(other.reason.as_deref(), Some("stale node"));
        let ok = explain_unresponsive(CallResponse::ok("x".into(), "https://a.test/", None), WindowState::default());
        assert_eq!(ok.status, "ok");
    }

    #[test]
    fn the_budgets_are_bounded() {
        assert!(STEP_BUDGET <= Duration::from_secs(10));
        assert!(CALL_BUDGET > STEP_BUDGET);
        assert!(CALL_BUDGET <= Duration::from_secs(90));
    }

    #[test]
    fn the_scroll_tool_is_a_known_tool() {
        assert!(TOOLS.contains(&"scroll"));
        assert!(TOOLS.contains(&"screenshot"));
        assert!(TOOLS.contains(&"tabs"));
    }
}
