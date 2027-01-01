//! Tests for taking the agent's browser over, against a REAL installed browser
//! and a tiny local app, like `session_tests` (which owns the shared pieces).

use std::time::Duration;

use serde_json::{json, Value};

use super::session::{self, Activity, Caller, WindowState};
use super::session_tests::{
    act, activity, browser_or_skip, browser_processes_using, caller, install_sink, ref_of, serve, wait_until, watch_everybody, App, GATE,
};
use super::takeover::{self, Prompt, Refusal, UserAction, UserInput};
use crate::lifecycle::{Scope, StopReason};

const SECRET: &str = "hunter2-Zebra";

/// Everything the panel was told about `key`, oldest first.
fn told(key: &str) -> Vec<Activity> {
    activity().into_iter().filter(|a| a.run_id == key).collect()
}

fn state_of(key: &str) -> Option<WindowState> {
    told(key).into_iter().rev().find_map(|a| a.state)
}

async fn wait_for_state(key: &str, what: &str, ok: impl Fn(&WindowState) -> bool) -> WindowState {
    wait_until(what, 10, || state_of(key).is_some_and(|s| ok(&s))).await;
    state_of(key).unwrap()
}

/// Where the middle of `selector` is on the picture, as the panel would send it.
async fn point(c: &Caller, selector: &str) -> (f64, f64) {
    let js = format!(
        "(() => {{ const r = document.querySelector({}).getBoundingClientRect(); return JSON.stringify([(r.left + r.width / 2) / innerWidth, (r.top + r.height / 2) / innerHeight]) }})()",
        json!(selector)
    );
    let v = takeover::evaluate_for_test(&c.key, &js).await;
    let p: [f64; 2] = serde_json::from_str(v.as_str().unwrap_or_default()).unwrap_or_else(|e| panic!("{selector}: {v} {e}"));
    (p[0], p[1])
}

async fn page_says(c: &Caller, js: &str) -> Value {
    takeover::evaluate_for_test(&c.key, js).await
}

async fn user_clicks(c: &Caller, selector: &str) {
    let (x, y) = point(c, selector).await;
    let events = vec![
        UserInput::Move { x, y, buttons: 0, mods: 0 },
        UserInput::Down { x, y, button: 0, clicks: 1, mods: 0 },
        UserInput::Up { x, y, button: 0, clicks: 1, mods: 0 },
    ];
    takeover::user_input(&c.key, events).await.unwrap();
}

async fn user_types(c: &Caller, text: &str) {
    let mut events = Vec::new();
    for ch in text.chars() {
        let vk = ch.to_ascii_uppercase() as i64;
        events.push(UserInput::KeyDown { key: ch.to_string(), code: String::new(), vk, text: Some(ch.to_string()), repeat: false, mods: 0 });
        events.push(UserInput::KeyUp { key: ch.to_string(), code: String::new(), vk, mods: 0 });
    }
    takeover::user_input(&c.key, events).await.unwrap();
}

async fn opened(key: &str) -> (App, Caller) {
    install_sink();
    let app = serve();
    let c = caller(key);
    let r = act(&c, json!({ "action": "open", "url": app.url("/") })).await;
    assert!(r.contains("Opened http://127.0.0.1:"), "{r}");
    (app, c)
}

#[tokio::test]
async fn the_agents_calls_wait_while_the_user_has_control_and_go_on_afterwards() {
    if !browser_or_skip("takeover-wait") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, c) = opened("tk-wait").await;
    takeover::take_over("tk-wait").await.unwrap();
    wait_for_state("tk-wait", "the panel to hear who has control", |s| s.control == "user").await;

    let call = tokio::spawn({
        let c = c.clone();
        async move { act(&c, json!({ "action": "snapshot" })).await }
    });
    wait_for_state("tk-wait", "the panel to hear that the agent waits", |s| s.waiting).await;
    tokio::time::sleep(Duration::from_millis(400)).await;
    assert!(!call.is_finished(), "the agent's call must wait for the user");

    takeover::hand_back("tk-wait").await.unwrap();
    let snap = tokio::time::timeout(Duration::from_secs(10), call).await.expect("the call goes on").unwrap();
    assert!(snap.contains("title: Demo shop"), "{snap}");
    let s = wait_for_state("tk-wait", "the panel to hear it is the agent's again", |s| s.control == "flint").await;
    assert!(!s.waiting);
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn clicks_and_keys_of_the_user_reach_the_page_only_while_they_have_control() {
    if !browser_or_skip("takeover-input") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, c) = opened("tk-input").await;
    // Not taken over: nothing goes through, and the agent is not disturbed.
    let e = takeover::user_input("tk-input", vec![UserInput::Text { text: "x".into() }]).await.unwrap_err();
    assert_eq!(e, Refusal::NotInControl);
    let e = takeover::user_do("tk-input", UserAction::Reload).await.unwrap_err();
    assert_eq!(e, Refusal::NotInControl);

    takeover::take_over("tk-input").await.unwrap();
    user_clicks(&c, "#name").await;
    user_types(&c, "Ada").await;
    takeover::user_input("tk-input", vec![UserInput::Text { text: " Løve".into() }]).await.unwrap();
    user_clicks(&c, "#go").await;
    wait_until_page(&c, "document.getElementById('out').textContent", "Hello Ada Løve").await;

    // Scrolling goes where the pointer is.
    takeover::user_input("tk-input", vec![UserInput::Wheel { x: 0.5, y: 0.8, dx: 0.0, dy: 400.0, mods: 0 }]).await.unwrap();
    wait_until_page(&c, "String(scrollY > 100)", "true").await;

    // Handed back: the user's input is refused again.
    takeover::hand_back("tk-input").await.unwrap();
    assert_eq!(takeover::user_input("tk-input", vec![UserInput::Text { text: "x".into() }]).await.unwrap_err(), Refusal::NotInControl);
    // A browser that is gone says so.
    act(&c, json!({ "action": "close" })).await;
    assert_eq!(takeover::take_over("tk-input").await.unwrap_err(), Refusal::Ended);
}

async fn wait_until_page(c: &Caller, js: &str, want: &str) {
    let until = std::time::Instant::now() + Duration::from_secs(8);
    loop {
        let v = page_says(c, js).await;
        if v.as_str() == Some(want) {
            return;
        }
        assert!(std::time::Instant::now() < until, "{js} is {v}, wanted {want}");
        tokio::time::sleep(Duration::from_millis(60)).await;
    }
}

#[tokio::test]
async fn an_action_chosen_before_the_user_changed_the_page_is_not_run() {
    if !browser_or_skip("takeover-stale") {
        return;
    }
    let _g = GATE.lock().await;
    let (app, c) = opened("tk-stale").await;
    let snap = act(&c, json!({ "action": "snapshot" })).await;
    let greet = ref_of(&snap, "button \"Greet\"");

    // Taken over and nothing done: the agent's plan still fits.
    takeover::take_over("tk-stale").await.unwrap();
    takeover::hand_back("tk-stale").await.unwrap();
    let r = act(&c, json!({ "action": "click", "ref": greet })).await;
    assert!(r.contains("Clicked e"), "{r}");

    // The user types into the page: a click planned before that is not made.
    takeover::take_over("tk-stale").await.unwrap();
    user_clicks(&c, "#name").await;
    user_types(&c, "Ada").await;
    let call = tokio::spawn({
        let (c, greet) = (c.clone(), greet.clone());
        async move { act(&c, json!({ "action": "click", "ref": greet })).await }
    });
    wait_for_state("tk-stale", "the click to wait", |s| s.waiting).await;
    takeover::hand_back("tk-stale").await.unwrap();
    let r = call.await.unwrap();
    assert!(r.starts_with("Not run:") && r.contains("handed it back") && r.contains("snapshot"), "{r}");
    assert!(r.contains("title: Demo shop"), "it says where the page is: {r}");
    assert_eq!(page_says(&c, "document.getElementById('out').textContent").await, json!("Hello "), "the click was not made");
    // One message of the agent can hold several calls: the next one was chosen
    // before as well. Scrolling does not show the agent the page, a snapshot does.
    for args in [json!({ "action": "press", "key": "Enter" }), json!({ "action": "scroll", "direction": "down" }), json!({ "action": "click", "ref": greet })] {
        let r = act(&c, args.clone()).await;
        assert!(r.starts_with(if args["action"] == "scroll" { "The user had control" } else { "Not run:" }), "{args}: {r}");
    }
    assert_eq!(page_says(&c, "document.getElementById('out').textContent").await, json!("Hello "));
    act(&c, json!({ "action": "snapshot" })).await;
    let r = act(&c, json!({ "action": "click", "ref": greet })).await;
    assert!(r.contains("Clicked e"), "{r}");

    // An `open` that waited would throw away the page the user left: not run either.
    takeover::take_over("tk-stale").await.unwrap();
    takeover::user_do("tk-stale", UserAction::Go { url: app.url("/next") }).await.unwrap();
    takeover::hand_back("tk-stale").await.unwrap();
    let r = act(&c, json!({ "action": "open", "url": app.url("/") })).await;
    assert!(r.starts_with("Not run:") && r.contains("/next"), "{r}");
    // Looking goes on, and says that somebody else was here.
    takeover::take_over("tk-stale").await.unwrap();
    user_clicks(&c, "h1").await;
    takeover::hand_back("tk-stale").await.unwrap();
    act(&c, json!({ "action": "snapshot", "ref": "e1" })).await;
    let r = act(&c, json!({ "action": "snapshot" })).await;
    assert!(r.starts_with("The user had control") && r.contains("Next page"), "{r}");
    let r = act(&c, json!({ "action": "snapshot" })).await;
    assert!(!r.contains("The user had control"), "said once: {r}");
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn an_answer_that_was_on_its_way_waits_too_and_describes_the_page_as_the_user_left_it() {
    if !browser_or_skip("takeover-midway") {
        return;
    }
    let _g = GATE.lock().await;
    let (app, c) = opened("tk-midway").await;
    let call = tokio::spawn({
        let c = c.clone();
        async move { act(&c, json!({ "action": "wait", "ms": 700 })).await }
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    takeover::take_over("tk-midway").await.unwrap();
    takeover::user_do("tk-midway", UserAction::Go { url: app.url("/next") }).await.unwrap();
    tokio::time::sleep(Duration::from_millis(900)).await;
    assert!(!call.is_finished(), "its answer would tell the agent what the user is doing");
    takeover::hand_back("tk-midway").await.unwrap();
    let r = call.await.unwrap();
    assert!(r.contains("handed it back") && r.contains("title: Next"), "{r}");
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn every_tab_the_user_was_in_is_to_be_seen_again_before_the_agent_acts_there() {
    if !browser_or_skip("takeover-tabs") {
        return;
    }
    let _g = GATE.lock().await;
    let (app, c) = opened("tk-tabs").await;
    let snap = act(&c, json!({ "action": "snapshot" })).await;
    let greet = ref_of(&snap, "button \"Greet\"");
    act(&c, json!({ "action": "tab", "op": "new", "url": app.url("/next") })).await;
    takeover::take_over("tk-tabs").await.unwrap();
    let tabs = wait_for_state("tk-tabs", "both tabs", |s| s.control == "user" && s.tabs.len() == 2).await.tabs;
    let (first, second) = (tabs[0].id.clone(), tabs[1].id.clone());
    takeover::user_do("tk-tabs", UserAction::SwitchTab { id: first.clone() }).await.unwrap();
    user_clicks(&c, "#go").await;
    takeover::user_do("tk-tabs", UserAction::SwitchTab { id: second }).await.unwrap();
    takeover::hand_back("tk-tabs").await.unwrap();
    // The page in front is seen, and the agent goes on there.
    assert!(act(&c, json!({ "action": "snapshot" })).await.contains("Next page"));
    let r = act(&c, json!({ "action": "tab", "op": "switch", "tab_id": first })).await;
    assert!(r.contains("Switched to tab"), "{r}");
    // In the other one the user pressed the button already.
    let r = act(&c, json!({ "action": "click", "ref": greet })).await;
    assert!(r.starts_with("Not run:"), "{r}");
    assert!(act(&c, json!({ "action": "snapshot" })).await.contains("Demo shop"));
    let r = act(&c, json!({ "action": "click", "ref": greet })).await;
    assert!(r.contains("Clicked e"), "{r}");
    act(&c, json!({ "action": "close" })).await;
}

/// `open` settles for a while on a page with something slow in it.
#[tokio::test]
async fn an_open_that_was_under_way_waits_like_any_other_action() {
    if !browser_or_skip("takeover-open") {
        return;
    }
    let _g = GATE.lock().await;
    let (app, c) = opened("tk-open").await;
    // The second time it is the very first call: there is no page yet to go back to.
    for key in ["tk-open", "tk-first"] {
        let c = if key == "tk-open" { c.clone() } else { caller(key) };
        let call = tokio::spawn({
            let (c, url) = (c.clone(), app.url("/heavy"));
            async move { act(&c, json!({ "action": "open", "url": url })).await }
        });
        wait_until("the browser to be there", 15, || session::is_open(key)).await;
        wait_until_page(&c, "document.title", "Heavy").await;
        takeover::take_over(key).await.unwrap();
        takeover::user_do(key, UserAction::Go { url: format!("{}?name={SECRET}", app.url("/next")) }).await.unwrap();
        tokio::time::sleep(Duration::from_millis(1_200)).await;
        assert!(!call.is_finished(), "{key}: its answer would tell the agent what the user is doing");
        takeover::hand_back(key).await.unwrap();
        let r = call.await.unwrap();
        assert!(r.contains("handed it back") && r.contains("title: Next") && !r.contains(SECRET), "{key}: {r}");
        assert!(session::is_open(key), "the user's page stays");
        act(&c, json!({ "action": "close" })).await;
    }
}

#[tokio::test]
async fn an_action_that_was_cut_short_is_said_to_be_that_though_the_user_did_nothing() {
    if !browser_or_skip("takeover-cut") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, c) = opened("tk-cut").await;
    let snap = act(&c, json!({ "action": "snapshot" })).await;
    // The page is busy for a while, so the click has only looked where to go.
    page_says(&c, "setTimeout(() => { const t = Date.now(); while (Date.now() - t < 700); }, 50), 1").await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    let call = tokio::spawn({
        let (c, args) = (c.clone(), json!({ "action": "click", "ref": ref_of(&snap, "link \"Next page\"") }));
        async move { act(&c, args).await }
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    takeover::take_over("tk-cut").await.unwrap();
    tokio::time::sleep(Duration::from_millis(900)).await;
    takeover::hand_back("tk-cut").await.unwrap();
    let r = call.await.unwrap();
    assert!(r.contains("while this was running") && r.contains("Call snapshot") && !r.contains("ERROR"), "{r}");
    assert!(!r.contains("/next"), "it was not clicked: {r}");
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn the_user_opens_switches_and_closes_tabs() {
    if !browser_or_skip("takeover-tabs") {
        return;
    }
    let _g = GATE.lock().await;
    let (app, c) = opened("tk-tabs").await;
    takeover::take_over("tk-tabs").await.unwrap();
    takeover::user_do("tk-tabs", UserAction::NewTab).await.unwrap();
    let s = wait_for_state("tk-tabs", "a blank tab in front", |s| s.tabs.len() == 2 && s.tabs[1].active).await;
    assert_eq!((s.tabs[1].id.as_str(), s.address.as_str()), ("t2", ""), "a blank tab has no address");
    assert!(!s.can_back);

    takeover::user_do("tk-tabs", UserAction::Go { url: app.url("/next?q=1") }).await.unwrap();
    let s = wait_for_state("tk-tabs", "the new tab's page", |s| s.tabs.get(1).is_some_and(|t| t.title == "Next")).await;
    assert!(s.address.ends_with("/next?q=1"), "the user sees the whole address: {}", s.address);
    assert!(s.can_back && !s.can_forward, "back leads to the start page");
    takeover::user_do("tk-tabs", UserAction::Back).await.unwrap();
    let s = wait_for_state("tk-tabs", "the start page again", |s| s.address.is_empty() && s.can_forward).await;
    assert!(!s.can_back);
    takeover::user_do("tk-tabs", UserAction::Forward).await.unwrap();
    wait_for_state("tk-tabs", "the page again", |s| s.address.contains("/next")).await;

    takeover::user_do("tk-tabs", UserAction::SwitchTab { id: "t1".into() }).await.unwrap();
    wait_for_state("tk-tabs", "the first tab in front", |s| s.tabs[0].active && s.address.ends_with('/')).await;
    takeover::user_do("tk-tabs", UserAction::CloseTab { id: "t1".into() }).await.unwrap();
    wait_for_state("tk-tabs", "one tab left", |s| s.tabs.len() == 1 && s.tabs[0].id == "t2" && s.tabs[0].active).await;
    // Closing the last one leaves an empty tab, not a dead browser.
    takeover::user_do("tk-tabs", UserAction::CloseTab { id: "t2".into() }).await.unwrap();
    wait_for_state("tk-tabs", "an empty tab", |s| s.tabs.len() == 1 && s.tabs[0].id == "t3" && s.address.is_empty()).await;
    assert!(session::is_open("tk-tabs"));

    // There is an end to it.
    for _ in 1..session::MAX_TABS {
        takeover::user_do("tk-tabs", UserAction::NewTab).await.unwrap();
    }
    assert_eq!(
        takeover::user_do("tk-tabs", UserAction::NewTab).await.unwrap_err(),
        Refusal::TooManyTabs { most: session::MAX_TABS }
    );
    // The agent goes on in the tab the user left in front.
    takeover::user_do("tk-tabs", UserAction::Go { url: app.url("/next") }).await.unwrap();
    takeover::hand_back("tk-tabs").await.unwrap();
    let snap = act(&c, json!({ "action": "snapshot" })).await;
    assert!(snap.contains("title: Next") && snap.contains(&format!("of {} open", session::MAX_TABS)), "{snap}");
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn an_address_the_user_types_is_held_to_the_rules_of_this_browser() {
    if !browser_or_skip("takeover-address") {
        return;
    }
    let _g = GATE.lock().await;
    let (app, c) = opened("tk-addr").await;
    let other = serve();
    takeover::take_over("tk-addr").await.unwrap();
    let allowed = vec![format!("http://127.0.0.1:{}", app.port)];
    for url in [
        "https://example.com/".to_string(),
        "http://192.168.1.1/".to_string(),
        "http://169.254.169.254/latest/meta-data/".to_string(),
        "http://[::ffff:10.0.0.1]/".to_string(),
        other.url("/"),
        format!("http://localhost:{}/", app.port),
        "file:///C:/Windows/win.ini".to_string(),
        "data:text/html,<h1>hi".to_string(),
        "chrome://settings".to_string(),
        "javascript:alert(1)".to_string(),
        format!("http://user:pw@127.0.0.1:{}/", app.port),
    ] {
        let e = takeover::user_do("tk-addr", UserAction::Go { url: url.clone() }).await.unwrap_err();
        assert_eq!(e, Refusal::Outside { allowed: allowed.clone() }, "{url}");
    }
    assert_eq!(takeover::user_do("tk-addr", UserAction::Go { url: "not an address".into() }).await.unwrap_err(), Refusal::NotAnAddress);
    assert_eq!(page_says(&c, "document.title").await, json!("Demo shop"), "the page stayed where it was");

    // A link out of the app is stopped as before, and the user is told.
    user_clicks(&c, "a[href^='http://example.com']").await;
    let s = wait_for_state("tk-addr", "the refusal to be shown", |s| s.refused.is_some()).await;
    assert_eq!(s.refused.unwrap().why, Refusal::Outside { allowed: allowed.clone() });
    assert_eq!(page_says(&c, "document.title").await, json!("Demo shop"));

    // A port where nothing answers is said as that.
    drop(app);
    tokio::time::sleep(Duration::from_millis(200)).await;
    let gone = format!("{}/x", allowed[0]);
    assert_eq!(takeover::user_do("tk-addr", UserAction::Go { url: gone }).await.unwrap_err(), Refusal::Unreachable);
    takeover::hand_back("tk-addr").await.unwrap();
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn what_the_user_typed_is_not_passed_to_the_agent_or_the_panels_notices() {
    if !browser_or_skip("takeover-privacy") {
        return;
    }
    let _g = GATE.lock().await;
    let (app, c) = opened("tk-secret").await;
    // A page that repeats what is typed wherever a page can.
    page_says(&c, "document.getElementById('name').addEventListener('input', (e) => { console.error('typed ' + e.target.value); fetch('/api/' + e.target.value) }), 1").await;
    act(&c, json!({ "action": "console" })).await;
    takeover::take_over("tk-secret").await.unwrap();
    user_clicks(&c, "#name").await;
    user_types(&c, SECRET).await;
    wait_until_page(&c, "document.getElementById('name').value", SECRET).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    takeover::hand_back("tk-secret").await.unwrap();

    let snap = act(&c, json!({ "action": "snapshot" })).await;
    assert!(!snap.contains(SECRET), "{snap}");
    assert!(snap.contains("textbox \"Your name\"") && snap.contains("filled in by the user"), "the agent sees that it is filled in: {snap}");
    let console = act(&c, json!({ "action": "console", "all": true })).await;
    assert!(!console.contains(SECRET), "{console}");
    assert!(console.contains("startup-error"), "what came before is still there: {console}");

    // The picture for the agent has dots in that field: two texts of one length look the same in it.
    let field = json!({ "action": "screenshot", "ref": ref_of(&snap, "textbox \"Your name\"") });
    page_says(&c, "document.activeElement.blur(), 1").await;
    let first = session::run(&c, &field).await.image.expect("a picture");
    assert_eq!(page_says(&c, "getComputedStyle(document.getElementById('name')).webkitTextSecurity").await, json!("none"), "the page is as before");
    page_says(&c, &format!("document.getElementById('name').value = '{}', 1", "i".repeat(SECRET.len()))).await;
    let second = session::run(&c, &field).await.image.expect("a picture");
    assert!(first == second, "the text can be read off the picture");

    // What the agent writes over it is its own again, or it would try and try.
    act(&c, json!({ "action": "type", "ref": ref_of(&snap, "textbox \"Your name\""), "text": "Grace" })).await;
    let own = act(&c, json!({ "action": "snapshot" })).await;
    assert!(own.contains("value=\"Grace\"") && !own.contains("filled in by the user"), "{own}");

    // A form sent with GET puts what was typed into the address.
    takeover::take_over("tk-secret").await.unwrap();
    takeover::user_do("tk-secret", UserAction::Go { url: format!("{}?name={SECRET}", app.url("/next")) }).await.unwrap();
    // A page without a title is listed with its whole address as one.
    wait_until_page(&c, "document.title", "Next").await;
    page_says(&c, "document.title = '', 1").await;
    takeover::hand_back("tk-secret").await.unwrap();
    for args in [json!({ "action": "snapshot" }), json!({ "action": "wait", "ms": 10 }), json!({ "action": "tab" }), json!({ "action": "screenshot" })] {
        let r = act(&c, args.clone()).await;
        assert!(r.contains("/next") && !r.contains(SECRET), "{args}: {r}");
    }

    // So can the pages that follow from it: the page changes its address, or the
    // agent sends the form the user filled in.
    page_says(&c, &format!("history.replaceState(null, '', '/next?name={SECRET}&page=2'), 1")).await;
    for args in [json!({ "action": "snapshot" }), json!({ "action": "wait", "ms": 10 })] {
        let r = act(&c, args.clone()).await;
        assert!(r.contains("/next") && !r.contains(SECRET), "{args}: {r}");
    }
    // And the page the user was on is still there to go back to.
    act(&c, json!({ "action": "open", "url": app.url("/") })).await;
    let r = act(&c, json!({ "action": "back" })).await;
    assert!(r.contains("/next") && !r.contains(SECRET), "{r}");

    // After an own step of the agent, its fields read as they always did.
    act(&c, json!({ "action": "open", "url": app.url("/") })).await;
    let snap = act(&c, json!({ "action": "snapshot" })).await;
    act(&c, json!({ "action": "type", "ref": ref_of(&snap, "textbox \"Your name\""), "text": "Grace" })).await;
    assert!(act(&c, json!({ "action": "snapshot" })).await.contains("value=\"Grace\""));

    act(&c, json!({ "action": "close" })).await;
    for a in told("tk-secret") {
        // The address the user is at goes to their own panel and nowhere else.
        let mut shown = a.clone();
        if let Some(s) = shown.state.as_mut() {
            s.address.clear();
        }
        assert!(!format!("{shown:?}").contains(SECRET), "{shown:?}");
    }
}

/// Types into whatever has the focus, and hands back at once.
async fn typed_and_handed_back(c: &Caller, text: &str) {
    user_types(c, text).await;
    takeover::hand_back(&c.key).await.unwrap();
}

#[tokio::test]
async fn what_the_user_typed_stays_theirs_on_a_busy_page_and_when_the_browser_brings_it_back() {
    if !browser_or_skip("takeover-busy") {
        return;
    }
    let _g = GATE.lock().await;
    let (app, c) = opened("tk-busy").await;
    let look = || act(&c, json!({ "action": "snapshot" }));
    // The page is busy when the user takes over, and still is when they are done:
    // it takes in what they typed long after they handed back.
    let busy = "setTimeout(() => { const t = Date.now(); while (Date.now() - t < 1500); }, 100), 1";
    page_says(&c, "document.getElementById('name').focus(), 1").await;
    page_says(&c, busy).await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    takeover::take_over("tk-busy").await.unwrap();
    typed_and_handed_back(&c, SECRET).await;
    let snap = look().await;
    assert_eq!(page_says(&c, "document.getElementById('name').value").await, json!(SECRET), "it did arrive");
    assert!(!snap.contains(SECRET) && snap.contains("filled in by the user"), "{snap}");

    // Going back, a browser fills the form again as it was, without a word.
    takeover::take_over("tk-busy").await.unwrap();
    takeover::user_do("tk-busy", UserAction::Go { url: app.url("/next") }).await.unwrap();
    takeover::hand_back("tk-busy").await.unwrap();
    look().await;
    act(&c, json!({ "action": "back" })).await;
    let snap = look().await;
    assert!(snap.contains("Demo shop") && !snap.contains(SECRET), "{snap}");
    act(&c, json!({ "action": "reload" })).await;
    let snap = look().await;
    assert!(!snap.contains(SECRET), "{snap}");
    // Where the page itself could not be kept, the browser fills in a new one. It
    // keeps none that another window has a hold of.
    page_says(&c, "document.getElementById('go').onclick = () => { window.w = open('/anew') }, 1").await;
    takeover::take_over("tk-busy").await.unwrap();
    user_clicks(&c, "#go").await;
    wait_until_page(&c, "document.title", "Anew").await;
    user_clicks(&c, "#name").await;
    user_types(&c, SECRET).await;
    wait_until_page(&c, "document.getElementById('name').value", SECRET).await;
    page_says(&c, "document.body.className = 'old', 1").await;
    takeover::user_do("tk-busy", UserAction::Go { url: app.url("/next") }).await.unwrap();
    takeover::hand_back("tk-busy").await.unwrap();
    look().await;
    act(&c, json!({ "action": "back" })).await;
    wait_until_page(&c, "document.getElementById('name').value", SECRET).await;
    assert_eq!(page_says(&c, "document.body.className").await, json!(""), "it is a new one");
    let snap = look().await;
    assert!(!snap.contains(SECRET) && snap.contains("filled in by the user"), "{snap}");
    // What the page itself puts into a field can be read, on a page of the user's too.
    page_says(&c, "document.getElementById('name').value = '', document.getElementById('name').value = 'from the page', 1").await;
    act(&c, json!({ "action": "open", "url": app.url("/") })).await;
    page_says(&c, "document.getElementById('name').value = 'from the page', 1").await;
    assert!(look().await.contains("value=\"from the page\""));
    act(&c, json!({ "action": "close" })).await;
}

/// Keeps the page busy for `ms`. The page is asked to directly, so whatever it is
/// asked next has to wait. A timer in the page can go off late, and until then the
/// page answers at once.
async fn page_is_busy(c: &Caller, ms: u64) {
    let c = c.clone();
    tokio::spawn(async move { page_says(&c, &format!("(() => {{ const t = Date.now(); while (Date.now() - t < {ms}); }})()")).await });
    // It goes out before this is over.
    tokio::time::sleep(Duration::from_millis(100)).await;
}

/// The agent's answer may be on its way, or the page's, when control passes over.
#[tokio::test]
async fn what_the_user_typed_is_not_shown_by_a_page_that_is_slow_to_answer() {
    if !browser_or_skip("takeover-slow") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, c) = opened("tk-slow").await;
    page_says(&c, "const n = document.getElementById('name'); n.focus(); n.addEventListener('input', () => console.error('typed ' + n.value)), 1").await;
    act(&c, json!({ "action": "console" })).await;
    // The snapshot is asked for before the user takes over, and made after they typed.
    page_is_busy(&c, 1500).await;
    let look = tokio::spawn({
        let c = c.clone();
        async move { act(&c, json!({ "action": "snapshot" })).await }
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    takeover::take_over("tk-slow").await.unwrap();
    typed_and_handed_back(&c, SECRET).await;
    let r = look.await.unwrap();
    assert!(!r.contains(SECRET) && r.contains("handed it back"), "{r}");
    // What the page has to say about it comes as late.
    wait_until_page(&c, "document.getElementById('name').value", SECRET).await;
    let console = act(&c, json!({ "action": "console", "all": true })).await;
    assert!(!console.contains(SECRET), "{console}");

    // Handed back in the middle of what they did: the rest goes nowhere.
    page_says(&c, "document.getElementById('name').value = '', 1").await;
    page_is_busy(&c, 1000).await;
    takeover::take_over("tk-slow").await.unwrap();
    let doing = tokio::spawn(async move {
        let mut events = vec![UserInput::Down { x: 0.9, y: 0.9, button: 0, clicks: 1, mods: 0 }, UserInput::Up { x: 0.9, y: 0.9, button: 0, clicks: 1, mods: 0 }];
        events.push(UserInput::Text { text: SECRET.into() });
        takeover::user_input("tk-slow", events).await
    });
    tokio::time::sleep(Duration::from_millis(200)).await;
    takeover::hand_back("tk-slow").await.unwrap();
    assert_eq!(doing.await.unwrap(), Err(Refusal::NotInControl));
    assert_eq!(page_says(&c, "document.getElementById('name').value").await, json!(""));
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn what_the_user_typed_stays_theirs_when_the_page_keeps_it() {
    if !browser_or_skip("takeover-kept") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, c) = opened("tk-kept").await;
    let look = || act(&c, json!({ "action": "snapshot" }));
    // A field that takes digits only, and puts back what was there.
    page_says(&c, "document.body.innerHTML = '<label>Number <input id=n></label>', (() => { const n = document.getElementById('n'); let ok = ''; n.addEventListener('input', () => { if (/^\\d*$/.test(n.value)) ok = n.value; else n.value = ok }); n.focus() })(), 1").await;
    takeover::take_over("tk-kept").await.unwrap();
    typed_and_handed_back(&c, "8675309").await;
    let field = ref_of(&look().await, "textbox \"Number\"");
    act(&c, json!({ "action": "type", "ref": field, "text": "none" })).await;
    assert_eq!(page_says(&c, "document.getElementById('n').value").await, json!("8675309"));
    let snap = look().await;
    assert!(!snap.contains("8675309") && snap.contains("filled in by the user"), "{snap}");
    act(&c, json!({ "action": "type", "ref": field, "text": "42" })).await;
    assert!(look().await.contains("value=\"42\""));

    // Text edited in place, which is plain text again once that is done. And names
    // made of it, by a reference or a label.
    page_says(&c, "document.body.innerHTML = '<h2 id=t1 contenteditable>Old</h2><div id=t2 contenteditable>Old</div><button aria-labelledby=\"del t1\"><span id=del>Delete</span></button><label>About <b id=t3 contenteditable>it</b><input id=i></label><iframe src=\"/next?q=words\"></iframe>', 1").await;
    takeover::take_over("tk-kept").await.unwrap();
    for id in ["t1", "t2", "t3"] {
        page_says(&c, &format!("document.getElementById('{id}').focus(), getSelection().selectAllChildren(document.getElementById('{id}')), 1")).await;
        user_types(&c, SECRET).await;
        wait_until_page(&c, &format!("document.getElementById('{id}').textContent"), SECRET).await;
    }
    page_says(&c, "document.querySelectorAll('[contenteditable]').forEach((e) => e.setAttribute('contenteditable', 'false')), 1").await;
    takeover::hand_back("tk-kept").await.unwrap();
    let snap = look().await;
    assert!(!snap.contains(SECRET), "{snap}");
    assert!(snap.contains("heading") && snap.contains("button \"Delete (filled in by the user)\""), "{snap}");
    assert!(!snap.contains("q=words"), "{snap}");
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn what_the_user_typed_into_an_editor_or_a_frame_is_not_shown_either() {
    if !browser_or_skip("takeover-editor") {
        return;
    }
    let _g = GATE.lock().await;
    let (app, c) = opened("tk-editor").await;
    // A title that can be edited in place, inside something that is named by its text.
    page_says(&c, "document.body.innerHTML = '<div tabindex=0 onclick=\"1\"><h2 contenteditable id=title>Old title</h2><p>Below it</p></div>', document.getElementById('title').focus(), getSelection().selectAllChildren(document.getElementById('title')), 1").await;
    takeover::take_over("tk-editor").await.unwrap();
    typed_and_handed_back(&c, SECRET).await;
    let snap = act(&c, json!({ "action": "snapshot" })).await;
    assert_eq!(page_says(&c, "document.getElementById('title').textContent").await, json!(SECRET), "it did arrive");
    assert!(!snap.contains(SECRET) && snap.contains("Below it"), "{snap}");
    // Many an editor does the writing itself and lets the browser do none of it.
    page_says(&c, "document.body.innerHTML = '<div contenteditable id=own aria-label=Note></div>', document.getElementById('own').addEventListener('beforeinput', (e) => { e.preventDefault(); e.target.append(e.data ?? '') }), document.getElementById('own').focus(), 1").await;
    takeover::take_over("tk-editor").await.unwrap();
    typed_and_handed_back(&c, SECRET).await;
    let snap = act(&c, json!({ "action": "snapshot" })).await;
    assert_eq!(page_says(&c, "document.getElementById('own').textContent").await, json!(SECRET), "it did arrive");
    assert!(!snap.contains(SECRET) && snap.contains("textbox \"Note\""), "{snap}");
    act(&c, json!({ "action": "close" })).await;

    // In a frame of the page, and in one of another site, which is a page of its own to the browser.
    let other = app.url("/inner").replace("127.0.0.1", "localhost");
    act(&c, json!({ "action": "open", "url": app.url("/next"), "allow_origins": [other.trim_end_matches("/inner")] })).await;
    for frame in [app.url("/inner"), other] {
        page_says(&c, &format!("document.body.innerHTML = '<h1>Frame</h1><iframe id=frame src=\"{frame}\" width=600 height=70 onload=\"this.className=1\"></iframe>', 1")).await;
        wait_until_page(&c, "document.getElementById('frame').className", "1").await;
        tokio::time::sleep(Duration::from_millis(200)).await;
        let empty = session::run(&c, &json!({ "action": "screenshot" })).await.image;
        let mut pictures = Vec::new();
        for text in [SECRET.to_string(), "i".repeat(SECRET.len())] {
            takeover::take_over("tk-editor").await.unwrap();
            user_clicks(&c, "#frame").await;
            // The keys go to a frame of another site a moment later.
            wait_until_page(&c, "document.activeElement.id", "frame").await;
            tokio::time::sleep(Duration::from_millis(300)).await;
            takeover::user_input("tk-editor", vec![UserInput::KeyDown { key: "a".into(), code: "KeyA".into(), vk: 65, text: None, repeat: false, mods: 2 }]).await.unwrap();
            user_types(&c, &text).await;
            user_clicks(&c, "h1").await;
            tokio::time::sleep(Duration::from_millis(400)).await;
            takeover::hand_back("tk-editor").await.unwrap();
            let shot = session::run(&c, &json!({ "action": "screenshot" })).await;
            pictures.push(shot.image.unwrap_or_else(|| panic!("{}", shot.text)));
        }
        assert!(empty.as_ref() != pictures.last(), "{frame}: it did arrive");
        assert!(pictures[0] == pictures[1], "{frame}: the text can be read off the picture");
    }
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn a_request_the_user_set_off_is_not_reported_when_it_fails_later() {
    if !browser_or_skip("takeover-late") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, c) = opened("tk-late").await;
    page_says(&c, &format!("document.getElementById('go').onclick = () => fetch('/late/{SECRET}'), 1")).await;
    takeover::take_over("tk-late").await.unwrap();
    user_clicks(&c, "#go").await;
    tokio::time::sleep(Duration::from_millis(200)).await;
    takeover::hand_back("tk-late").await.unwrap();
    tokio::time::sleep(Duration::from_millis(1_100)).await;
    // The agent's own failures are still told.
    page_says(&c, "fetch('/api/own').then(() => 1)").await;
    let console = act(&c, json!({ "action": "console", "all": true })).await;
    assert!(!console.contains(SECRET) && console.contains("/api/own"), "{console}");
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn a_window_that_closes_itself_leaves_the_user_in_the_tab_that_is_in_front_then() {
    if !browser_or_skip("takeover-popup-gone") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, c) = opened("tk-gone").await;
    page_says(&c, "document.getElementById('go').onclick = () => { const w = open('/next'); setTimeout(() => w.close(), 900) }, 1").await;
    takeover::take_over("tk-gone").await.unwrap();
    user_clicks(&c, "#go").await;
    wait_for_state("tk-gone", "the window in front", |s| s.tabs.len() == 2 && s.tabs[1].active).await;
    wait_for_state("tk-gone", "it to be gone", |s| s.tabs.len() == 1 && s.tabs[0].active).await;
    wait_until("the picture to show the tab that is left", 5, || session::shows_the_front_for_test("tk-gone")).await;
    user_clicks(&c, "#name").await;
    user_types(&c, "Ada").await;
    wait_until_page(&c, "document.getElementById('name').value", "Ada").await;
    takeover::hand_back("tk-gone").await.unwrap();

    // It can go while the user moves over it. What they did there is over then,
    // and the agent hears again of what goes wrong.
    page_says(&c, "document.getElementById('go').onclick = () => { const w = open('/next', '_blank', 'noopener') }, 1").await;
    takeover::take_over("tk-gone").await.unwrap();
    user_clicks(&c, "#go").await;
    let s = wait_for_state("tk-gone", "the window in front", |s| s.tabs.len() == 2 && s.tabs[1].active && !s.loading).await;
    page_says(&c, "setTimeout(() => { for (;;); }, 50), 1").await;
    tokio::time::sleep(Duration::from_millis(150)).await;
    let moves = |n| (0..n).map(|i| UserInput::Move { x: 0.4 + i as f64 / 100.0, y: 0.4, buttons: 1, mods: 0 }).collect::<Vec<_>>();
    takeover::user_input("tk-gone", moves(3)).await.unwrap();
    takeover::user_do("tk-gone", UserAction::CloseTab { id: s.tabs[1].id.clone() }).await.unwrap();
    wait_for_state("tk-gone", "it to be gone", |s| s.tabs.len() == 1).await;
    takeover::hand_back("tk-gone").await.unwrap();
    act(&c, json!({ "action": "snapshot" })).await;
    let until = std::time::Instant::now() + Duration::from_secs(15);
    loop {
        page_says(&c, "fetch('/api/own').then(() => 1)").await;
        let console = act(&c, json!({ "action": "console", "all": true })).await;
        if console.contains("/api/own") {
            break;
        }
        assert!(std::time::Instant::now() < until, "{console}");
        tokio::time::sleep(Duration::from_millis(300)).await;
    }
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn a_question_of_the_page_is_put_to_the_user_who_has_control() {
    if !browser_or_skip("takeover-dialog") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, c) = opened("tk-dialog").await;
    takeover::take_over("tk-dialog").await.unwrap();
    page_says(&c, "Object.assign(document.querySelector('#out').parentElement.querySelectorAll('button')[3], { id: 'del' }), 1").await;
    user_clicks(&c, "#del").await;
    let s = wait_for_state("tk-dialog", "the question", |s| s.prompt.is_some()).await;
    assert_eq!(
        s.prompt.unwrap(),
        Prompt::Dialog { seq: 1, dialog: "confirm".into(), message: "Delete everything?".into(), text: String::new() }
    );
    takeover::user_do("tk-dialog", UserAction::Answer { accept: true, text: None }).await.unwrap();
    wait_until_page(&c, "document.getElementById('out').textContent", "deleted").await;
    wait_for_state("tk-dialog", "the question to go", |s| s.prompt.is_none()).await;

    // Handing back with a question open answers it with no, so the page is not stuck.
    user_clicks(&c, "#del").await;
    wait_for_state("tk-dialog", "the question again", |s| s.prompt.is_some()).await;
    takeover::hand_back("tk-dialog").await.unwrap();
    wait_until_page(&c, "document.getElementById('out').textContent", "kept").await;

    // Some pages answer a no with another question. Nobody is left to ask then.
    page_says(&c, "document.getElementById('del').onclick = () => { if (!confirm('Sure?')) alert('Cancelled') }, 1").await;
    takeover::take_over("tk-dialog").await.unwrap();
    user_clicks(&c, "#del").await;
    wait_for_state("tk-dialog", "the question with a follow-up", |s| s.prompt.is_some()).await;
    takeover::hand_back("tk-dialog").await.unwrap();
    let snap = tokio::time::timeout(Duration::from_secs(5), act(&c, json!({ "action": "snapshot" }))).await.expect("the page is not stuck");
    assert!(snap.contains("Demo shop"), "{snap}");
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn a_dropdown_list_is_offered_to_the_user_and_the_choice_is_made_in_the_page() {
    if !browser_or_skip("takeover-list") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, c) = opened("tk-list").await;
    page_says(&c, "document.getElementById('color').addEventListener('change', (e) => { document.getElementById('out').textContent = 'colour ' + e.target.value }), 1").await;
    takeover::take_over("tk-list").await.unwrap();
    user_clicks(&c, "#color").await;
    let s = wait_for_state("tk-list", "the list", |s| s.prompt.is_some()).await;
    let Some(Prompt::List { options, width, .. }) = s.prompt else { panic!("{s:?}") };
    assert_eq!(options.iter().map(|o| (o.label.as_str(), o.selected)).collect::<Vec<_>>(), [("Red", true), ("Green", false)]);
    assert!(width > 0.0 && width < 1.0, "{width}");
    takeover::user_do("tk-list", UserAction::Pick { index: Some(1) }).await.unwrap();
    wait_until_page(&c, "document.getElementById('out').textContent", "colour g").await;
    wait_for_state("tk-list", "the list to go", |s| s.prompt.is_none()).await;
    // Putting the list away changes nothing.
    user_clicks(&c, "#color").await;
    wait_for_state("tk-list", "the list again", |s| s.prompt.is_some()).await;
    takeover::user_do("tk-list", UserAction::Pick { index: None }).await.unwrap();
    wait_for_state("tk-list", "the list to go again", |s| s.prompt.is_none()).await;
    assert_eq!(page_says(&c, "document.getElementById('color').value").await, json!("g"));
    takeover::hand_back("tk-list").await.unwrap();
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn a_window_the_page_opens_for_the_user_becomes_a_tab_and_stays_confined() {
    if !browser_or_skip("takeover-popup") {
        return;
    }
    let _g = GATE.lock().await;
    let (app, c) = opened("tk-popup").await;
    act(&c, json!({ "action": "open", "url": app.url("/tabs") })).await;
    takeover::take_over("tk-popup").await.unwrap();
    user_clicks(&c, "a").await;
    wait_for_state("tk-popup", "the new tab in front", |s| s.tabs.len() == 2 && s.tabs[1].active && s.tabs[1].title == "Next").await;
    let leak = page_says(&c, "fetch('http://example.com/').then(() => 'reached', () => 'blocked')").await;
    assert_eq!(leak, json!("blocked"));
    takeover::hand_back("tk-popup").await.unwrap();
    // For the agent windows stay off, as the run asked.
    act(&c, json!({ "action": "snapshot" })).await;
    act(&c, json!({ "action": "tab", "op": "switch", "tab_id": "t1" })).await;
    let snap = act(&c, json!({ "action": "snapshot" })).await;
    let r = act(&c, json!({ "action": "click", "ref": ref_of(&snap, "link \"Open elsewhere\"") })).await;
    assert!(r.contains("popups are off"), "{r}");
    act(&c, json!({ "action": "close" })).await;
}

#[tokio::test]
async fn a_run_that_ends_leaves_the_browser_to_the_user_until_they_hand_it_back() {
    if !browser_or_skip("takeover-run-end") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, _c) = opened("tk-end").await;
    takeover::take_over("tk-end").await.unwrap();
    session::close_run("tk-end");
    assert_eq!(session::run_ended_for("sess-tk-end"), 0);
    assert!(session::is_open("tk-end"), "the user is still using it");
    takeover::hand_back("tk-end").await.unwrap();
    wait_until("the browser to go with the run", 10, || !session::is_open("tk-end")).await;

    // A next run that wants the browser keeps it.
    let (_app, c) = opened("tk-end2").await;
    takeover::take_over("tk-end2").await.unwrap();
    session::close_run("tk-end2");
    let call = tokio::spawn(async move { act(&c, json!({ "action": "snapshot" })).await });
    wait_for_state("tk-end2", "the next run to wait", |s| s.waiting).await;
    takeover::hand_back("tk-end2").await.unwrap();
    assert!(call.await.unwrap().contains("title: Demo shop"));
    assert!(session::is_open("tk-end2"));

    // Stop, a deleted conversation and leaving the app do not ask.
    takeover::take_over("tk-end2").await.unwrap();
    assert_eq!(session::close_for("sess-tk-end2"), 1);
    assert!(!session::is_open("tk-end2"));
    wait_until("no browser process left", 15, || browser_processes_using(&session::profile_prefix()) == 0).await;
}

/// Somewhere else in the app, with no panel that shows the browser.
#[tokio::test]
async fn a_user_who_looked_away_is_told_that_the_agent_waits() {
    if !browser_or_skip("takeover-away") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, c) = opened("tk-away").await;
    let said = || told("tk-away").into_iter().filter(|a| a.kind == "waiting").map(|a| a.state.is_some_and(|s| s.waiting)).collect::<Vec<_>>();
    takeover::take_over("tk-away").await.unwrap();
    // The browser of another conversation is what they look at now.
    session::set_activity_watched(vec!["sess-another".into()]);
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert!(said().is_empty(), "nobody waits yet");
    let call = tokio::spawn(async move { act(&c, json!({ "action": "snapshot" })).await });
    wait_until("the user to hear of it", 5, || said() == [true]).await;
    // They look at it again: the panel itself says it from here on.
    watch_everybody(true);
    wait_until("the reminder to go", 5, || said() == [true, false]).await;
    takeover::hand_back("tk-away").await.unwrap();
    assert!(call.await.unwrap().contains("Demo shop"));
    assert_eq!(session::open_sessions(), ["sess-tk-away"]);
    session::close_run("tk-away");
    assert!(session::open_sessions().is_empty());
}

#[tokio::test]
async fn stopping_the_run_ends_the_wait() {
    if !browser_or_skip("takeover-stop") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, c) = opened("tk-stop").await;
    takeover::take_over("tk-stop").await.unwrap();
    let call = tokio::spawn(async move { act(&c, json!({ "action": "snapshot" })).await });
    wait_for_state("tk-stop", "the call to wait", |s| s.waiting).await;
    crate::lifecycle::stop_scope(&Scope::new("sess-tk-stop", "tk-stop", ""), StopReason::Cancelled);
    let r = tokio::time::timeout(Duration::from_secs(10), call).await.expect("a stopped run must not hang").unwrap();
    assert!(r.contains("browser session ended"), "{r}");
}

#[tokio::test]
async fn a_surface_that_asks_first_waits_before_it_asks() {
    if !browser_or_skip("takeover-turn") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, c) = opened("tk-turn").await;
    let click = json!({ "action": "click", "ref": "e1" });
    let now = || std::time::SystemTime::now().duration_since(std::time::UNIX_EPOCH).unwrap().as_millis() as u64;
    let before = now();
    assert_eq!(takeover::turn("tk-turn", &click, Some(before)).await, None, "nobody took over: ask right away");
    assert_eq!(takeover::turn("no-such-browser", &click, None).await, None);

    takeover::take_over("tk-turn").await.unwrap();
    let waiting = tokio::spawn({
        let click = click.clone();
        async move { takeover::turn("tk-turn", &click, Some(before)).await }
    });
    wait_for_state("tk-turn", "the question to wait", |s| s.waiting).await;
    user_clicks(&c, "h1").await;
    takeover::hand_back("tk-turn").await.unwrap();
    let said = waiting.await.unwrap().expect("a click planned before is not asked about any more");
    assert!(said.starts_with("Not run:"), "{said}");
    // Whatever the agent chose before is not asked about, a look at the page in
    // between or not: it chose that before the look as well.
    act(&c, json!({ "action": "snapshot" })).await;
    let said = takeover::turn("tk-turn", &click, Some(before)).await.expect("still older than the page");
    assert!(said.starts_with("Not run:"), "{said}");
    assert_eq!(takeover::turn("tk-turn", &click, Some(now())).await, None, "chosen for the page as it is");
    act(&c, json!({ "action": "close" })).await;
}

/// The user is away from the keyboard longer than the agent may idle.
#[tokio::test]
async fn the_browser_does_not_go_idle_under_the_users_hands() {
    if !browser_or_skip("takeover-idle") {
        return;
    }
    let _g = GATE.lock().await;
    let (_app, c) = opened("tk-idle").await;
    takeover::take_over("tk-idle").await.unwrap();
    session::age_for_test("tk-idle", Duration::from_secs(session::IDLE_SECS + 60));
    tokio::time::sleep(Duration::from_millis(1_400)).await;
    assert!(session::is_open("tk-idle"));
    session::age_for_test("tk-idle", Duration::from_secs(takeover::USER_IDLE_SECS + 60));
    wait_until("a forgotten browser to be closed", 10, || !session::is_open("tk-idle")).await;
    drop(c);
}
