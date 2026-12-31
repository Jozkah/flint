//! The user takes over the agent's browser: who has control, what their mouse
//! and keys become, and what the agent is told afterwards.
//!
//! The panel shows a picture of the page. While the user has control, what they
//! do on that picture goes to the confined browser as input, and nowhere else:
//! the page is still never loaded in Flint's own window. The browser keeps the
//! rules it was started with, for an address the user types as well.
//!
//! The agent's calls wait meanwhile. Afterwards it goes on from the page as the
//! user left it: looking works at once, but a click or an address it chose for
//! the page from before is not carried out (`Session::agents_turn`).
//!
//! What the user types is not kept. It is in no notice and in no answer to the
//! agent; what the page logs, asks or requests in that time is not recorded for
//! the agent either; a field the user typed into is reported as filled in,
//! without its text (`typed`), and dotted out in the agent's screenshots; and an
//! address is given to it without its query, where a form can have put it.

use std::collections::HashSet;
use std::future::Future;
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use tokio::sync::{watch, Notify};

use super::confine::{local_origin, Origin};
use super::keys;
use super::session::{self, Page, Session, MAX_TABS};

/// The browser of a user who has control is closed after this long without them
/// doing anything: longer than the agent's own limit, because a person reads,
/// looks something up or is called away.
pub const USER_IDLE_SECS: u64 = 60 * 60;
/// The most events one message from the panel may carry.
const MAX_EVENTS: usize = 256;
/// The longest text pasted in one go.
const MAX_PASTE_CHARS: usize = 1_000_000;
/// The longest list offered to the user.
const MAX_LIST: usize = 500;
/// How long what a page logged may be on its way here after its other answers.
const LOGGED: Duration = Duration::from_millis(150);
/// How long the page may take to answer before going on without it.
const PAGE_ANSWER: Duration = Duration::from_millis(1_500);

/// Why something the user asked for was not done. The panel words it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
#[serde(tag = "code", rename_all = "camelCase")]
pub enum Refusal {
    /// The browser is gone.
    Ended,
    /// The agent has control.
    NotInControl,
    NotAnAddress,
    /// Not a page this browser may load. `allowed` names what it may.
    Outside { allowed: Vec<String> },
    /// Nothing answers there.
    Unreachable,
    TooManyTabs { most: usize },
    /// Downloads are off in this browser.
    Download,
    /// The browser did not do it.
    Failed,
}

/// The last thing the page tried that this browser does not do, for the panel.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct Refused {
    /// Counts up, so the same refusal twice is seen as two.
    pub seq: u64,
    pub why: Refusal,
}

/// What the page wants from the user before it goes on. Shown by the panel as
/// plain text; the words are the page's.
#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(tag = "kind", rename_all = "camelCase")]
pub enum Prompt {
    /// An alert, a confirm or a prompt; `text` is what a prompt suggests. `seq`
    /// counts up, so one that follows another is seen as a new one.
    Dialog { seq: u64, dialog: String, message: String, text: String },
    /// The options of a dropdown list and where it is on the picture (fractions).
    /// The browser draws its own list too, but DevTools input never reaches it.
    List { x: f64, y: f64, width: f64, height: f64, options: Vec<ListOption> },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ListOption {
    pub label: String,
    #[serde(default)]
    pub group: String,
    #[serde(default)]
    pub disabled: bool,
    #[serde(default)]
    pub selected: bool,
}

/// One thing the user did on the picture. `x` and `y` are fractions of it, so
/// the panel needs to know nothing about the size of the page.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum UserInput {
    Move { x: f64, y: f64, #[serde(default)] buttons: u8, #[serde(default)] mods: u8 },
    Down { x: f64, y: f64, button: u8, #[serde(default)] clicks: u8, #[serde(default)] mods: u8 },
    Up { x: f64, y: f64, button: u8, #[serde(default)] clicks: u8, #[serde(default)] mods: u8 },
    Wheel { x: f64, y: f64, dx: f64, dy: f64, #[serde(default)] mods: u8 },
    KeyDown {
        key: String,
        #[serde(default)]
        code: String,
        #[serde(default)]
        vk: i64,
        /// The character it types, if it types one.
        #[serde(default)]
        text: Option<String>,
        #[serde(default)]
        repeat: bool,
        #[serde(default)]
        mods: u8,
    },
    KeyUp { key: String, #[serde(default)] code: String, #[serde(default)] vk: i64, #[serde(default)] mods: u8 },
    /// Text that no single key makes: pasted, or composed (IME).
    Text { text: String },
}

/// One thing the user did with the window around the page.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "camelCase")]
pub enum UserAction {
    Go { url: String },
    Back,
    Forward,
    Reload,
    NewTab,
    SwitchTab { id: String },
    CloseTab { id: String },
    /// The answer to a [`Prompt::Dialog`].
    Answer { accept: bool, #[serde(default)] text: Option<String> },
    /// The choice from a [`Prompt::List`]; none puts it away.
    Pick { #[serde(default)] index: Option<usize> },
    /// The selected text, for the clipboard; `cut` also removes it.
    Copy { #[serde(default)] cut: bool },
}

// --- whose turn it is ------------------------------------------------------------

/// Who has control of one browser, and who waits for it.
pub(super) struct Hand {
    user: watch::Sender<bool>,
    /// The user did something, and the agent has not seen the page since.
    touched: AtomicBool,
    /// The tabs (DevTools sessions) they did it in and the agent has not seen since.
    in_tabs: Mutex<HashSet<String>>,
    /// When the user last handed back a page they did something with (ms since
    /// 1970). What the agent chose before that was meant for another page.
    handed_back_at: AtomicU64,
    waiting: AtomicUsize,
    /// The run ended while the user had control: the browser goes once they
    /// hand it back.
    run_over: AtomicBool,
    /// Told whenever the panel's view of all this changes.
    news: Arc<Notify>,
}

impl Hand {
    pub(super) fn new(news: Arc<Notify>) -> Self {
        Hand {
            user: watch::Sender::new(false),
            touched: AtomicBool::new(false),
            in_tabs: Mutex::default(),
            handed_back_at: AtomicU64::new(0),
            waiting: AtomicUsize::new(0),
            run_over: AtomicBool::new(false),
            news,
        }
    }

    pub(super) fn with_user(&self) -> bool {
        *self.user.borrow()
    }

    pub(super) fn waiting(&self) -> bool {
        self.waiting.load(Ordering::SeqCst) > 0
    }

    /// Whether this changed who has control.
    pub(super) fn give(&self, to_user: bool) -> bool {
        let changed = self.user.send_if_modified(|user| std::mem::replace(user, to_user) != to_user);
        if changed {
            self.news.notify_one();
        }
        changed
    }

    fn in_tabs(&self) -> std::sync::MutexGuard<'_, HashSet<String>> {
        self.in_tabs.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// The user did something, with `tab` in front.
    fn touch(&self, tab: String) {
        self.touched.store(true, Ordering::SeqCst);
        self.in_tabs().insert(tab);
    }

    fn touched(&self) -> bool {
        self.touched.load(Ordering::SeqCst)
    }

    /// Whether the user had control, and did something, at any time since `began` (ms).
    pub(super) fn was_with_user_since(&self, began: u64) -> bool {
        self.handed_back_at.load(Ordering::SeqCst) > began
    }

    /// Whether the agent, with `tab` in front, has yet to see what the user left.
    fn unseen(&self, tab: &str) -> bool {
        self.touched() || self.in_tabs().contains(tab)
    }

    /// The agent has got a snapshot of the whole page in `tab`, asked for at
    /// `began` (ms). Until then nothing it does there is carried out: one message
    /// of it can hold several calls, and not only the first of them was chosen for
    /// the page from before.
    pub(super) fn page_seen(&self, tab: &str, began: u64) {
        if !self.with_user() && self.handed_back_at.load(Ordering::SeqCst) <= began {
            self.touched.store(false, Ordering::SeqCst);
            self.in_tabs().remove(tab);
        }
    }

    /// The run is over. True when the browser may go now; false when the user
    /// is still using it, and it goes once they hand it back.
    pub(super) fn may_go_with_the_run(&self) -> bool {
        if !self.with_user() {
            return true;
        }
        self.run_over.store(true, Ordering::SeqCst);
        false
    }

    /// Wait while the user has control. Counted, so the panel can say that the
    /// agent is waiting; a call that is dropped meanwhile is counted out.
    async fn until_the_agents_turn(&self) {
        let mut user = self.user.subscribe();
        if !*user.borrow_and_update() {
            return;
        }
        struct Waiting<'a>(&'a Hand);
        impl Drop for Waiting<'_> {
            fn drop(&mut self) {
                self.0.waiting.fetch_sub(1, Ordering::SeqCst);
                self.0.news.notify_one();
            }
        }
        // A run wants this browser: it does not go with the one before.
        self.run_over.store(false, Ordering::SeqCst);
        self.waiting.fetch_add(1, Ordering::SeqCst);
        self.news.notify_one();
        let _waiting = Waiting(self);
        let _ = user.wait_for(|user| !user).await;
    }
}

/// What the user did that the page is not done with yet: a busy page takes in
/// what was typed a good while later.
#[derive(Clone)]
pub(super) struct Inputs(Arc<watch::Sender<usize>>);

impl Default for Inputs {
    fn default() -> Self {
        Inputs(Arc::new(watch::Sender::new(0)))
    }
}

/// Some of it, counted for as long as this is there.
struct Batch(Inputs);

impl Drop for Batch {
    fn drop(&mut self) {
        self.0 .0.send_modify(|n| *n -= 1);
    }
}

impl Batch {
    /// `answers` come when the page is done with the input they belong to.
    fn over_with(self, answers: Vec<impl Future<Output = Result<Value, String>> + Send + 'static>) {
        tokio::spawn(async move {
            futures_util::future::join_all(answers).await;
            drop(self);
        });
    }
}

impl Inputs {
    fn batch(&self) -> Batch {
        self.0.send_modify(|n| *n += 1);
        Batch(self.clone())
    }

    async fn all_done(&self) {
        let _ = self.0.subscribe().wait_for(|n| *n == 0).await;
    }
}

/// Said before what a looking call returns, until the agent has seen the page.
const PAGE_FROM_THE_USER: &str = "The user had control of the browser and has handed it back. This is the page as they left it.\n";
/// The answer to a call that was chosen for the page from before.
const NOT_RUN: &str = "Not run: the user had control of the browser and has handed it back. The page may have changed, so what you chose before may not fit any more. Call snapshot to see the page as they left it, and go on from there.";

/// Whether the call only looks. Such a call is right on any page; every other
/// one was chosen for the page the agent last saw.
fn only_looks(args: &Value) -> bool {
    let s = |k: &str| args.get(k).and_then(Value::as_str).map(|v| v.trim().to_ascii_lowercase());
    match s("action").as_deref() {
        Some("snapshot" | "screenshot" | "console" | "wait" | "scroll" | "close") => true,
        Some("tab") => matches!(s("op").as_deref(), None | Some("list")),
        _ => false,
    }
}

/// How a call goes on once it is the agent's turn.
pub(super) enum Turn<'a> {
    /// Run it. The text goes before its answer.
    Go(tokio::sync::MutexGuard<'a, Page>, &'static str),
    /// Do not; this is the answer.
    Answered(String),
}

impl Session {
    /// The agent's turn at the page, once the user does not have control.
    ///
    /// The user may have sent a form or gone somewhere else, and an element can
    /// still be there with another meaning (a second "Pay" would pay twice). So
    /// what the agent chose before the user did something is not carried out.
    pub(super) async fn agents_turn(&self, args: &Value) -> Turn<'_> {
        let page = loop {
            self.ctl.hand.until_the_agents_turn().await;
            self.mains.hands.caught_up().await;
            if self.ctl.is_closed() {
                return Turn::Answered(self.ended());
            }
            let page = self.page.lock().await;
            // Taken over while an earlier call still had the page.
            if !self.ctl.hand.with_user() {
                break page;
            }
        };
        self.ctl.touch();
        if !self.ctl.hand.unseen(&page.session()) {
            return Turn::Go(page, "");
        }
        if only_looks(args) {
            return Turn::Go(page, PAGE_FROM_THE_USER);
        }
        Turn::Answered(self.where_the_page_is(&page, NOT_RUN).await)
    }

    /// An action that was under way when the user took over: its answer would
    /// say what they are doing, so it waits for them as well. One that was
    /// `cut_short` by it is said to be that, though the user did nothing then.
    pub(super) async fn finish_after_the_user(&self, cut_short: bool) -> Option<String> {
        if !self.ctl.hand.with_user() && !cut_short {
            return None;
        }
        self.ctl.hand.until_the_agents_turn().await;
        if self.ctl.is_closed() {
            return Some(self.ended());
        }
        if !self.ctl.hand.touched() && !cut_short {
            return None;
        }
        let page = self.page.lock().await;
        Some(
            self.where_the_page_is(
                &page,
                "The user took over the browser while this was running and has handed it back. Call snapshot to see the page as they left it, and go on from there.",
            )
            .await,
        )
    }
}

/// For a surface that puts a call to the user before it runs: waits while they
/// have control, so nobody is asked about a page they are in the middle of
/// using. The text to answer the agent with when the call is not to run any
/// more; it need not be asked about then. `chosen_at`: when the agent made up its
/// mind, in ms since 1970. A call can come after a look at the page and still be
/// older than the page.
pub async fn turn(key: &str, args: &Value, chosen_at: Option<u64>) -> Option<String> {
    let session = session::find(key).filter(|s| !s.ctl.is_closed())?;
    if only_looks(args) {
        return None;
    }
    let hand = &session.ctl.hand;
    let too_old = || chosen_at.is_some_and(|at| at < hand.handed_back_at.load(Ordering::SeqCst));
    if !hand.with_user() && !hand.unseen(&session.by_hand.session()) && !too_old() {
        return None;
    }
    let said = match session.agents_turn(args).await {
        Turn::Go(page, _) if too_old() => Some(session.where_the_page_is(&page, NOT_RUN).await),
        Turn::Go(..) => None,
        Turn::Answered(said) => Some(said),
    };
    said
}

// --- the user's side -------------------------------------------------------------

fn live(key: &str) -> Result<Arc<Session>, Refusal> {
    session::find(key).filter(|s| !s.ctl.is_closed()).ok_or(Refusal::Ended)
}

fn in_control(key: &str) -> Result<Arc<Session>, Refusal> {
    let session = live(key)?;
    if !session.ctl.hand.with_user() {
        return Err(Refusal::NotInControl);
    }
    session.ctl.touch();
    Ok(session)
}

/// The user takes the browser of the run `key` over. The agent's calls wait
/// from here on.
pub async fn take_over(key: &str) -> Result<(), Refusal> {
    let session = live(key)?;
    session.ctl.touch();
    if !session.ctl.hand.with_user() {
        session.mains.hands.begin();
    }
    if !session.ctl.hand.give(true) {
        return Ok(());
    }
    // A window the page opens becomes a tab, as in any browser; the run's own
    // choice comes back with the agent.
    session.popups_for_agent.store(session.mains.popups(), Ordering::SeqCst);
    session.mains.set_popups(true);
    Ok(())
}

/// The user hands the browser back, and the agent goes on from the page in
/// front. A browser whose run ended meanwhile is closed.
pub async fn hand_back(key: &str) -> Result<(), Refusal> {
    let session = live(key)?;
    if !session.ctl.hand.with_user() {
        return Ok(());
    }
    session.ctl.touch();
    session.drop_prompt().await;
    if session.ctl.hand.touched() {
        session.after_the_user.store(true, Ordering::SeqCst);
        let now = SystemTime::now().duration_since(UNIX_EPOCH).unwrap_or_default();
        session.ctl.hand.handed_back_at.store(now.as_millis() as u64, Ordering::SeqCst);
    }
    session.mains.set_popups(session.popups_for_agent.load(Ordering::SeqCst));
    if session.ctl.hand.run_over.swap(false, Ordering::SeqCst) && !session.ctl.hand.waiting() {
        session.close_with("the run ended");
        return Ok(());
    }
    session.ctl.hand.give(false);
    // The page can answer the "no" above with a question of its own, which came
    // while nobody but the user was there to be asked.
    session.drop_prompt().await;
    // What was typed counts as the user's until the page has taken all of it in.
    if let Some(number) = session.mains.hands.under_way() {
        let mut pages: Vec<String> = session.ctl.hand.in_tabs().iter().cloned().collect();
        pages.extend(session.subframes.lock().map(|f| f.clone()).unwrap_or_default());
        tokio::spawn(async move {
            session.inputs.all_done().await;
            // What a page logs about it comes on another way, and can be behind.
            for page in pages {
                let _ = session.cdp.call("Runtime.evaluate", json!({ "expression": "1" }), Some(&page)).await;
            }
            tokio::time::sleep(LOGGED).await;
            session.mains.hands.end(number);
        });
    }
    Ok(())
}

/// What the user did on the picture, in order.
pub async fn user_input(key: &str, events: Vec<UserInput>) -> Result<(), Refusal> {
    let session = in_control(key)?;
    let batch = session.inputs.batch();
    let size = session.view_size().await;
    let mut answers = Vec::new();
    let mut done = Ok(());
    for event in events.into_iter().take(MAX_EVENTS) {
        // Handed back while the page was asked something: the rest is not sent.
        if !session.ctl.hand.with_user() {
            done = Err(Refusal::NotInControl);
            break;
        }
        match &event {
            UserInput::Down { x, y, button: 0, .. } => {
                session.ctl.hand.touch(session.by_hand.session());
                // The click that opens a list is kept from the page: it would
                // open the browser's own list, which cannot be clicked in.
                if session.offer_list(*x, *y, size).await {
                    session.list_click.store(true, Ordering::SeqCst);
                    continue;
                }
                if !session.ctl.hand.with_user() {
                    done = Err(Refusal::NotInControl);
                    break;
                }
            }
            UserInput::Up { button: 0, .. } if session.list_click.swap(false, Ordering::SeqCst) => continue,
            UserInput::Move { buttons: 0, .. } | UserInput::Up { .. } | UserInput::KeyUp { .. } => {}
            _ => session.ctl.hand.touch(session.by_hand.session()),
        }
        if let Some((method, params)) = event.command(size) {
            // In order and without waiting: the browser answers a key press only
            // when the page is done with it, and the next one must not wait.
            answers.push(session.cdp.send(method, params, Some(&session.by_hand.session())));
        }
    }
    batch.over_with(answers);
    done
}

/// What the user did with the window around the page. `Copy` returns the text.
pub async fn user_do(key: &str, action: UserAction) -> Result<Option<String>, Refusal> {
    let session = in_control(key)?;
    let page = &session.by_hand;
    session.ctl.hand.touch(page.session());
    match action {
        UserAction::Go { url } => session.go(&url).await?,
        UserAction::Back => session.go_in_history(-1).await?,
        UserAction::Forward => session.go_in_history(1).await?,
        UserAction::Reload => {
            page.call("Page.reload", json!({})).await.map_err(|_| Refusal::Failed)?;
        }
        UserAction::NewTab => session.blank_tab().await?,
        UserAction::SwitchTab { id } => {
            if !session.show_tab(&id).await {
                return Err(Refusal::Failed);
            }
        }
        UserAction::CloseTab { id } => {
            let tabs = session.tab_count();
            // The last one leaves an empty tab: this browser is the agent's,
            // and goes with its run.
            if tabs <= 1 {
                session.blank_tab().await?;
            }
            if !session.drop_tab(&id).await {
                return Err(Refusal::Failed);
            }
        }
        UserAction::Answer { accept, text } => session.answer(accept, text.as_deref()).await,
        UserAction::Pick { index } => {
            session.set_prompt(None);
            if let Some(i) = index {
                page.helper("pick", &[json!(i)]).await.map_err(|_| Refusal::Failed)?;
            }
        }
        UserAction::Copy { cut } => {
            let text = page.helper("selection", &[]).await.map_err(|_| Refusal::Failed)?;
            let text = text.as_str().unwrap_or_default().to_string();
            if cut && !text.is_empty() {
                let key = keys::parse("Delete").ok_or(Refusal::Failed)?;
                page.key(&key).await.map_err(|_| Refusal::Failed)?;
            }
            return Ok(Some(text));
        }
    }
    session.news.notify_one();
    Ok(None)
}

impl Session {
    /// Load an address the user typed. The rules are the agent's: a page on
    /// this machine, of an origin this browser was started for. Another one
    /// would need a new browser, and the pages open in this one would be lost.
    async fn go(&self, raw: &str) -> Result<(), Refusal> {
        let raw = raw.trim();
        if url::Url::parse(raw).is_err() {
            return Err(Refusal::NotAnAddress);
        }
        let outside = || Refusal::Outside { allowed: self.policy.allowed().iter().map(Origin::serialize).collect() };
        let (url, _) = local_origin(raw).map_err(|_| outside())?;
        if !self.policy.permits(url.as_str()) {
            return Err(outside());
        }
        match self.by_hand.call("Page.navigate", json!({ "url": url.as_str() })).await {
            // A page that takes long is still loading; the window shows that.
            Err(_) if !self.ctl.is_closed() => Ok(()),
            Err(_) => Err(Refusal::Ended),
            Ok(r) => match r["errorText"].as_str().unwrap_or_default() {
                // Aborted: answered with nothing to show, or sent on elsewhere.
                "" | "net::ERR_ABORTED" => Ok(()),
                e if e.contains("BLOCKED_BY_CLIENT") => Err(outside()),
                e if e.contains("CONNECTION") || e.contains("EMPTY_RESPONSE") || e.contains("PROXY") => Err(Refusal::Unreachable),
                _ => Err(Refusal::Failed),
            },
        }
    }

    async fn go_in_history(&self, delta: i64) -> Result<(), Refusal> {
        // Nothing there: the button was a moment behind. Nothing to say.
        let Ok(entry) = self.history(&self.by_hand, delta).await else { return Ok(()) };
        if !self.policy.permits(entry["url"].as_str().unwrap_or_default()) {
            return Ok(());
        }
        self.by_hand
            .call("Page.navigateToHistoryEntry", json!({ "entryId": entry["id"] }))
            .await
            .map(|_| ())
            .map_err(|_| Refusal::Failed)
    }

    /// An empty tab in front, confined like the others before it loads anything.
    async fn blank_tab(&self) -> Result<(), Refusal> {
        if self.tab_count() >= MAX_TABS {
            return Err(Refusal::TooManyTabs { most: MAX_TABS });
        }
        self.add_tab(&self.by_hand).await.map(|_| ()).map_err(|_| Refusal::Failed)
    }

    /// The size of the page on the picture, in the page's own pixels.
    async fn view_size(&self) -> (f64, f64) {
        if let Some(size) = self.view.lock().ok().and_then(|v| *v) {
            return size;
        }
        let pos = self.by_hand.helper("pos", &[]).await.unwrap_or(Value::Null);
        match (pos["vw"].as_f64(), pos["vh"].as_f64()) {
            (Some(w), Some(h)) if w > 0.0 && h > 0.0 => {
                if let Ok(mut v) = self.view.lock() {
                    *v = Some((w, h));
                }
                (w, h)
            }
            _ => (1280.0, 720.0),
        }
    }

    /// Offer the options when the user pressed on a dropdown list. Whether they did.
    async fn offer_list(&self, x: f64, y: f64, (w, h): (f64, f64)) -> bool {
        #[derive(Deserialize)]
        struct Found {
            x: f64,
            y: f64,
            width: f64,
            height: f64,
            options: Vec<ListOption>,
        }
        let at = [json!(fraction(x) * w), json!(fraction(y) * h), json!(MAX_LIST)];
        let found = match tokio::time::timeout(PAGE_ANSWER, self.by_hand.helper("listAt", &at)).await {
            Ok(Ok(v)) if !v.is_null() => serde_json::from_value::<Found>(v).ok(),
            _ => None,
        };
        let had_list = matches!(self.prompt(), Some(Prompt::List { .. }));
        match found.filter(|_| self.ctl.hand.with_user()) {
            Some(f) => {
                self.set_prompt(Some(Prompt::List { x: f.x, y: f.y, width: f.width, height: f.height, options: f.options }));
                true
            }
            None => {
                if had_list {
                    self.set_prompt(None);
                }
                false
            }
        }
    }

    async fn answer(&self, accept: bool, text: Option<&str>) {
        let Some(tab) = self.dialog_tab() else { return };
        self.set_prompt(None);
        let mut p = json!({ "accept": accept });
        if let Some(t) = text.filter(|_| accept) {
            p["promptText"] = json!(t.chars().take(MAX_PASTE_CHARS).collect::<String>());
        }
        let _ = tokio::time::timeout(PAGE_ANSWER, self.cdp.call("Page.handleJavaScriptDialog", p, Some(&tab))).await;
    }

    /// Nothing may be left waiting for the user once they are gone: a question
    /// is answered with no (an alert has only one answer), a list is put away.
    async fn drop_prompt(&self) {
        match self.prompt() {
            Some(Prompt::Dialog { dialog, .. }) => self.answer(dialog == "alert", None).await,
            Some(Prompt::List { .. }) => self.set_prompt(None),
            None => {}
        }
    }
}

// --- input -----------------------------------------------------------------------

fn fraction(v: f64) -> f64 {
    if v.is_finite() { v.clamp(0.0, 1.0) } else { 0.0 }
}

fn button_name(button: u8) -> &'static str {
    match button {
        0 => "left",
        1 => "middle",
        2 => "right",
        3 => "back",
        4 => "forward",
        _ => "none",
    }
}

/// A key's name, short enough to be one.
fn short(s: &str) -> String {
    s.chars().take(32).collect()
}

impl UserInput {
    /// The DevTools command for it on a page of this size; none for something
    /// that is no input (an empty text).
    fn command(&self, (w, h): (f64, f64)) -> Option<(&'static str, Value)> {
        // The last pixel is inside the page; the full width is just outside.
        let at = |x: f64, y: f64| ((fraction(x) * w).min(w - 1.0).max(0.0), (fraction(y) * h).min(h - 1.0).max(0.0));
        let mouse = |kind: &str, x: f64, y: f64, mods: u8| {
            let (x, y) = at(x, y);
            json!({ "type": kind, "x": x, "y": y, "modifiers": mods & 15, "pointerType": "mouse" })
        };
        let key = |kind: &str, key: &str, code: &str, vk: i64, mods: u8| {
            json!({ "type": kind, "key": short(key), "code": short(code), "windowsVirtualKeyCode": vk.clamp(0, 255), "modifiers": mods & 15 })
        };
        Some(match self {
            UserInput::Move { x, y, buttons, mods } => {
                let mut p = mouse("mouseMoved", *x, *y, *mods);
                p["buttons"] = json!(buttons & 31);
                p["button"] = json!(if buttons & 1 != 0 { "left" } else { "none" });
                ("Input.dispatchMouseEvent", p)
            }
            UserInput::Down { x, y, button, clicks, mods } | UserInput::Up { x, y, button, clicks, mods } => {
                let down = matches!(self, UserInput::Down { .. });
                let mut p = mouse(if down { "mousePressed" } else { "mouseReleased" }, *x, *y, *mods);
                p["button"] = json!(button_name(*button));
                p["clickCount"] = json!((*clicks).clamp(1, 3));
                ("Input.dispatchMouseEvent", p)
            }
            UserInput::Wheel { x, y, dx, dy, mods } => {
                let step = |d: f64| if d.is_finite() { d.clamp(-3_000.0, 3_000.0) } else { 0.0 };
                let mut p = mouse("mouseWheel", *x, *y, *mods);
                p["deltaX"] = json!(step(*dx));
                p["deltaY"] = json!(step(*dy));
                ("Input.dispatchMouseEvent", p)
            }
            UserInput::KeyDown { key: name, code, vk, text, repeat, mods } => {
                let text = text.as_deref().filter(|t| !t.is_empty() && t.chars().count() <= 8);
                let mut p = key(if text.is_some() { "keyDown" } else { "rawKeyDown" }, name, code, *vk, *mods);
                if let Some(t) = text {
                    p["text"] = json!(t);
                    p["unmodifiedText"] = json!(t);
                }
                if *repeat {
                    p["autoRepeat"] = json!(true);
                }
                let commands = keys::commands(name, i64::from(*mods));
                if !commands.is_empty() {
                    p["commands"] = json!(commands);
                }
                ("Input.dispatchKeyEvent", p)
            }
            UserInput::KeyUp { key: name, code, vk, mods } => ("Input.dispatchKeyEvent", key("keyUp", name, code, *vk, *mods)),
            UserInput::Text { text } => {
                let text: String = text.chars().take(MAX_PASTE_CHARS).collect();
                if text.is_empty() {
                    return None;
                }
                ("Input.insertText", json!({ "text": text }))
            }
        })
    }
}

/// What a script in the page returns, whoever has control.
#[cfg(test)]
pub async fn evaluate_for_test(key: &str, js: &str) -> Value {
    let session = session::find(key).expect("a browser");
    let r = session
        .by_hand
        .call("Runtime.evaluate", json!({ "expression": js, "returnByValue": true, "awaitPromise": true }))
        .await
        .unwrap_or_else(|e| panic!("{js}: {e}"));
    assert!(r.get("exceptionDetails").is_none(), "{js}: {r}");
    r["result"]["value"].clone()
}

#[cfg(test)]
mod tests {
    use super::*;

    const SIZE: (f64, f64) = (1000.0, 500.0);

    fn sent(event: UserInput) -> Value {
        event.command(SIZE).expect("a command").1
    }

    #[test]
    fn a_place_on_the_picture_becomes_a_place_on_the_page() {
        let p = sent(UserInput::Down { x: 0.25, y: 0.5, button: 0, clicks: 2, mods: 8 });
        assert_eq!((p["x"].as_f64(), p["y"].as_f64()), (Some(250.0), Some(250.0)));
        assert_eq!((p["type"].as_str(), p["button"].as_str(), p["clickCount"].as_i64()), (Some("mousePressed"), Some("left"), Some(2)));
        assert_eq!(p["modifiers"], 8);
        // Never outside the page, whatever the panel sends.
        for (x, y) in [(1.0, 1.0), (7.0, 9.0), (f64::INFINITY, f64::NAN), (-3.0, -1.0)] {
            let p = sent(UserInput::Move { x, y, buttons: 0, mods: 0 });
            let (px, py) = (p["x"].as_f64().unwrap(), p["y"].as_f64().unwrap());
            assert!((0.0..=999.0).contains(&px) && (0.0..=499.0).contains(&py), "{x},{y} -> {px},{py}");
        }
    }

    #[test]
    fn dragging_and_scrolling_say_which_button_and_how_far() {
        let p = sent(UserInput::Move { x: 0.0, y: 0.0, buttons: 1, mods: 0 });
        assert_eq!((p["button"].as_str(), p["buttons"].as_i64()), (Some("left"), Some(1)));
        assert_eq!(sent(UserInput::Up { x: 0.0, y: 0.0, button: 2, clicks: 0, mods: 0 })["button"], "right");
        assert_eq!(sent(UserInput::Up { x: 0.0, y: 0.0, button: 2, clicks: 0, mods: 0 })["clickCount"], 1);
        let p = sent(UserInput::Wheel { x: 0.5, y: 0.5, dx: f64::NAN, dy: 1e9, mods: 0 });
        assert_eq!((p["deltaX"].as_f64(), p["deltaY"].as_f64()), (Some(0.0), Some(3_000.0)));
    }

    #[test]
    fn a_key_types_its_character_and_a_shortcut_only_acts() {
        let a = sent(UserInput::KeyDown { key: "a".into(), code: "KeyA".into(), vk: 65, text: Some("a".into()), repeat: false, mods: 0 });
        assert_eq!((a["type"].as_str(), a["text"].as_str()), (Some("keyDown"), Some("a")));
        let all = sent(UserInput::KeyDown { key: "a".into(), code: "KeyA".into(), vk: 65, text: None, repeat: true, mods: 2 });
        assert_eq!((all["type"].as_str(), &all["commands"]), (Some("rawKeyDown"), &json!(["selectAll"])));
        assert_eq!(all["autoRepeat"], true);
        assert!(all.get("text").is_none());
        assert_eq!(sent(UserInput::Text { text: "日本".into() })["text"], "日本");
        assert!(UserInput::Text { text: String::new() }.command(SIZE).is_none());
        let long = sent(UserInput::Text { text: "x".repeat(MAX_PASTE_CHARS + 5) });
        assert_eq!(long["text"].as_str().unwrap().len(), MAX_PASTE_CHARS);
    }

    #[test]
    fn the_panels_messages_are_read() {
        let read = |v: Value| serde_json::from_value::<UserInput>(v).unwrap();
        assert_eq!(read(json!({ "type": "move", "x": 0.5, "y": 0.5 })), UserInput::Move { x: 0.5, y: 0.5, buttons: 0, mods: 0 });
        assert_eq!(
            read(json!({ "type": "keyDown", "key": "Enter", "code": "Enter", "vk": 13, "text": "\r" })),
            UserInput::KeyDown { key: "Enter".into(), code: "Enter".into(), vk: 13, text: Some("\r".into()), repeat: false, mods: 0 }
        );
        let act = |v: Value| serde_json::from_value::<UserAction>(v).unwrap();
        assert_eq!(act(json!({ "type": "switchTab", "id": "t2" })), UserAction::SwitchTab { id: "t2".into() });
        assert_eq!(act(json!({ "type": "newTab" })), UserAction::NewTab);
        assert_eq!(act(json!({ "type": "pick" })), UserAction::Pick { index: None });
        assert_eq!(serde_json::to_value(Refusal::TooManyTabs { most: 8 }).unwrap(), json!({ "code": "tooManyTabs", "most": 8 }));
        assert_eq!(serde_json::to_value(Refusal::NotInControl).unwrap(), json!({ "code": "notInControl" }));
    }

    #[test]
    fn looking_is_right_on_any_page_and_everything_else_was_meant_for_one() {
        for a in ["snapshot", "screenshot", "console", "wait", "scroll", "close", " Snapshot "] {
            assert!(only_looks(&json!({ "action": a })), "{a}");
        }
        assert!(only_looks(&json!({ "action": "tab" })) && only_looks(&json!({ "action": "tab", "op": "list" })));
        for a in ["open", "click", "type", "press", "select", "back", "reload", "evaluate", "upload", "download", "nonsense"] {
            assert!(!only_looks(&json!({ "action": a })), "{a}");
        }
        assert!(!only_looks(&json!({ "action": "tab", "op": "close" })) && !only_looks(&json!({})));
    }

    #[tokio::test]
    async fn waiting_is_counted_and_a_dropped_call_is_counted_out() {
        let news = Arc::new(Notify::new());
        let hand = Arc::new(Hand::new(news.clone()));
        hand.until_the_agents_turn().await;
        assert!(!hand.waiting(), "nobody has it: no waiting");
        assert!(hand.give(true) && !hand.give(true), "said once");
        let call = tokio::spawn({
            let hand = hand.clone();
            async move { hand.until_the_agents_turn().await }
        });
        while !hand.waiting() {
            tokio::task::yield_now().await;
        }
        call.abort();
        let _ = call.await;
        assert!(!hand.waiting(), "a stopped call does not wait any more");
        // The run ends meanwhile; the browser goes later, unless a run wants it.
        assert!(!hand.may_go_with_the_run());
        assert!(hand.run_over.load(Ordering::SeqCst));
        let call = tokio::spawn({
            let hand = hand.clone();
            async move { hand.until_the_agents_turn().await }
        });
        while !hand.waiting() {
            tokio::task::yield_now().await;
        }
        assert!(!hand.run_over.load(Ordering::SeqCst));
        hand.give(false);
        tokio::time::timeout(Duration::from_secs(5), call).await.expect("the wait ends").unwrap();
        assert!(!hand.waiting() && hand.may_go_with_the_run());
    }
}
