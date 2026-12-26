//! Requests a run makes on the side -- a check of finished work, a review, a
//! side question -- carry material whose length has nothing to do with the
//! window of the model that reads it.

use super::compaction::ask_within;
use super::events::StreamEvent;
use super::goal::evaluate;
use super::r#loop::ModelInvoker;
use super::review::{read_findings, review_diff, DiffInput};
use super::verification::{find_verdict, verify, Verdict, VerificationInput};
use async_trait::async_trait;
use serde_json::{json, Value};
use std::sync::Mutex;
use tauri_plugin_agent_tools::harness_error::{ErrorKind, HarnessError};
use tokio::sync::mpsc;

/// Reads at most this many characters, and answers with `reply`.
struct SmallWindow {
    chars: usize,
    reply: &'static str,
    asked: Mutex<Vec<Value>>,
}

fn small(chars: usize, reply: &'static str) -> SmallWindow {
    SmallWindow { chars, reply, asked: Mutex::default() }
}

impl SmallWindow {
    /// What the last message was, each time it was asked.
    fn read(&self) -> Vec<String> {
        let last = |request: &Value| {
            let messages = request["messages"].as_array().unwrap();
            messages.last().unwrap()["content"].as_str().unwrap().to_string()
        };
        self.asked.lock().unwrap().iter().map(last).collect()
    }
}

#[async_trait]
impl ModelInvoker for SmallWindow {
    async fn invoke(
        &self,
        request: &Value,
        _events: &mpsc::UnboundedSender<StreamEvent>,
    ) -> Result<Value, HarnessError> {
        let mut asked = self.asked.lock().unwrap();
        assert!(asked.len() < 50, "it is asked for ever");
        asked.push(request.clone());
        if request.to_string().chars().count() > self.chars {
            return Err(HarnessError::new(ErrorKind::ContextOverflow, "prompt is too long"));
        }
        Ok(json!({ "choices": [{ "finish_reason": "stop", "message": { "content": self.reply } }] }))
    }
}

fn work(chars: usize) -> VerificationInput {
    VerificationInput {
        task_spec: "add a /health endpoint".into(),
        diffs: "+ a line of the change\n".repeat(chars / 23),
        test_build_output: "ok".into(),
        worker_claims: "It is done.".into(),
    }
}

#[tokio::test]
async fn a_check_of_finished_work_reads_what_fits() {
    for window in [200_000, 20_000, 6_000] {
        let model = small(window, "VERDICT: PASS\nEVIDENCE: ok");
        let report = verify("m", &work(60_000), &model).await;
        assert_eq!(report.verdict, Verdict::Pass, "{window}: {}", report.evidence);
        let read = model.read();
        let last = read.last().unwrap();
        // The lines around the evidence are what keeps it from giving orders.
        assert!(last.starts_with("----- BEGIN UNTRUSTED EVIDENCE"), "{window}");
        assert!(last.lines().last().unwrap().starts_with("----- END UNTRUSTED EVIDENCE"), "{window}");
        assert!(last.contains("/health") && last.contains("It is done."), "{window}");
        assert_eq!(last.matches("left out").count(), usize::from(read.len() > 1), "{window}");
        // Half of what fits, or more.
        assert!(last.len() * 2 + 4_000 > window.min(read[0].len()), "{window}: {}", last.len());
    }
}

#[tokio::test]
async fn a_review_reads_what_fits_and_says_that_it_is_not_all() {
    let input = |lines: usize| DiffInput {
        diff: "+ a line of the change\n".repeat(lines),
        files: vec!["a.rs".into()],
        base: "HEAD".into(),
        ..Default::default()
    };
    let findings = r#"[{"severity":"high","file":"a.rs","problem":"p","fix":"f"}]"#;
    for (lines, cut) in [(100, false), (5_000, true)] {
        let review = review_diff("m", &input(lines), false, &small(30_000, findings)).await.unwrap();
        assert_eq!((review.findings.len(), review.truncated), (1, cut));
    }
}

/// It judges the end of the work, whatever it has room for beside that, and a
/// verdict it only weighs in its thoughts is none.
#[tokio::test]
async fn a_goal_is_judged_by_what_fits() {
    let work: Vec<Value> = (0..400)
        .map(|n| json!({ "role": "assistant", "content": format!("{n} {}", "a line of the work ".repeat(8)) }))
        .collect();
    let reply = "<think>Maybe {\"met\": false, \"reason\": \"no tests\"}?</think>{\"met\": true, \"reason\": \"it ran\"}";
    for window in [200_000, 30_000, 8_000] {
        let model = small(window, reply);
        let verdict = evaluate("m", "the tests pass", &work, None, &model).await.unwrap();
        assert_eq!((verdict.met, verdict.reason.as_str()), (true, "it ran"), "{window}");
        let read = model.read().pop().unwrap();
        assert!(read.starts_with("GOAL:\nthe tests pass"), "{window}");
        assert!(read.contains("assistant: 399 "), "{window}");
    }
}

#[tokio::test]
async fn only_what_is_too_long_is_asked_again_and_not_for_ever() {
    let ask = |content: String| json!({ "model": "m", "messages": [{ "role": "user", "content": content }] });
    // Nothing worth leaving out.
    let model = small(10, "yes");
    let refused = ask_within(&model, &ask("short".into())).await.unwrap_err();
    assert_eq!((refused.kind(), model.read().len()), (ErrorKind::ContextOverflow, 1));
    // It never fits.
    assert!(ask_within(&model, &ask("long ".repeat(10_000))).await.is_err());
    assert!(model.read().len() < 10, "{}", model.read().len());

    struct Broken(Mutex<usize>);
    #[async_trait]
    impl ModelInvoker for Broken {
        async fn invoke(
            &self,
            _request: &Value,
            _events: &mpsc::UnboundedSender<StreamEvent>,
        ) -> Result<Value, HarnessError> {
            *self.0.lock().unwrap() += 1;
            Err(HarnessError::new(ErrorKind::Upstream, "no such key"))
        }
    }
    let broken = Broken(Mutex::default());
    assert!(ask_within(&broken, &ask("long ".repeat(10_000))).await.is_err());
    assert_eq!(*broken.0.lock().unwrap(), 1);
}

/// "Nothing found" and "could not read the answer" are not the same news.
#[test]
fn an_answer_that_is_no_list_of_findings_is_an_error() {
    assert_eq!(read_findings("[]").map(|found| found.len()), Ok(0));
    for reply in ["I found no problems.", "", r#"[{"severity":"high","file":"a.rs","prob"#] {
        let why = read_findings(reply).unwrap_err();
        assert!(why.contains("could not be read") && why.contains(reply.trim()), "{why}");
    }
}

/// The app reads verdicts too, to ask again for one that is missing.
#[test]
fn a_verdict_is_read_as_the_app_reads_it() {
    let list = include_str!("../../../../web-app/src/lib/campaign/verdict.fixtures.json");
    let cases: Vec<Value> = serde_json::from_str(list).unwrap();
    assert!(cases.len() > 20);
    for case in cases {
        let reply = case["reply"].as_str().unwrap();
        let read = find_verdict(reply).map(|verdict| verdict.as_str());
        assert_eq!(read, case["verdict"].as_str(), "{reply}");
    }
}
