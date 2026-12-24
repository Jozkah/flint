//! One compaction policy, read by every surface (AH-076).
//!
//! Compaction used to be decided twice. The Rust loop (CLI and the desktop's
//! agent runs) kept a fixed eight-message tail and triggered at
//! `window - [agent].compaction_reserve_tokens`, a key only the CLI read; the
//! TypeScript chat transport budgeted by the model's output cap, summarised in
//! 512 tokens, and switched on only through a per-model inference parameter.
//! The same conversation compacted differently depending on which window it
//! was open in.
//!
//! This is the single definition. It lives in
//! `<data folder>/compaction.json` (the user's choice, shared by the desktop
//! and the CLI) and may be overridden per project in
//! `<project>/.jan/agent/compaction.json`. Every field records where it came
//! from, so a surface can show why it compacted when it did.
//!
//! A file that will not parse, carries an unknown field, or holds a value
//! outside its range is refused with a typed `invalid_input` naming the file
//! and field -- never quietly replaced by the default, which would compact at a
//! point nobody chose.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::harness_error::{ErrorKind, HarnessError, Stage};

/// How older conversation is removed.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Strategy {
    /// Summarise the dropped span with the run's own model.
    Summarize,
    /// Drop it, leaving a note that it was dropped. No model call.
    Trim,
}

/// Where a value came from.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum Origin {
    Default,
    User,
    Project,
}

/// The effective policy.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Policy {
    /// Compact before a request would overflow, rather than only after a
    /// provider refuses one.
    pub auto: bool,
    /// Headroom kept free: compaction triggers once use passes
    /// `window - reserve_tokens`.
    pub reserve_tokens: u64,
    /// Most recent messages always kept verbatim.
    pub keep_recent: usize,
    pub strategy: Strategy,
    /// Longest summary asked for.
    pub summary_max_tokens: u64,
    /// Compact once the conversation reaches this percentage of the context
    /// window. 0 is automatic: each surface's built-in trigger, unchanged.
    pub compact_at_percent: u8,
    pub origins: Origins,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Origins {
    pub auto: Origin,
    pub reserve_tokens: Origin,
    pub keep_recent: Origin,
    pub strategy: Origin,
    pub summary_max_tokens: Origin,
    pub compact_at_percent: Origin,
}

pub const DEFAULT_RESERVE_TOKENS: u64 = 16_384;
pub const DEFAULT_KEEP_RECENT: usize = 8;
pub const DEFAULT_SUMMARY_MAX_TOKENS: u64 = 512;
/// Range a chosen compaction point must fall in (0 is automatic). Below 50%
/// most of the window is never used; above 95% llama.cpp's context shift (or a
/// provider's overflow) can drop content before the summary is written.
pub const MIN_COMPACT_AT_PERCENT: u8 = 50;
pub const MAX_COMPACT_AT_PERCENT: u8 = 95;

/// A chosen percentage forced into range; 0 (automatic) stays 0.
pub fn clamp_compact_at_percent(p: u8) -> u8 {
    if p == 0 {
        0
    } else {
        p.clamp(MIN_COMPACT_AT_PERCENT, MAX_COMPACT_AT_PERCENT)
    }
}

impl Default for Policy {
    fn default() -> Self {
        Self {
            auto: true,
            reserve_tokens: DEFAULT_RESERVE_TOKENS,
            keep_recent: DEFAULT_KEEP_RECENT,
            strategy: Strategy::Summarize,
            summary_max_tokens: DEFAULT_SUMMARY_MAX_TOKENS,
            compact_at_percent: 0,
            origins: Origins {
                auto: Origin::Default,
                reserve_tokens: Origin::Default,
                keep_recent: Origin::Default,
                strategy: Origin::Default,
                summary_max_tokens: Origin::Default,
                compact_at_percent: Origin::Default,
            },
        }
    }
}

/// One file's contents: every field optional, unknown fields refused.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Layer {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub auto: Option<bool>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub reserve_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub keep_recent: Option<usize>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub strategy: Option<Strategy>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub summary_max_tokens: Option<u64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub compact_at_percent: Option<u8>,
}

pub fn user_path(data_folder: &Path) -> PathBuf {
    data_folder.join("compaction.json")
}

pub fn project_path(project_root: &Path) -> PathBuf {
    project_root.join(".jan").join("agent").join("compaction.json")
}

fn invalid(path: &Path, message: impl std::fmt::Display) -> HarnessError {
    HarnessError::new(
        ErrorKind::InvalidInput,
        format!("{}: {message}", path.file_name().map(|f| f.to_string_lossy()).unwrap_or_default()),
    )
    .at(Stage::Startup)
}

impl Layer {
    /// Refuse values no surface could honour.
    pub fn validate(&self, path: &Path) -> Result<(), HarnessError> {
        if let Some(k) = self.keep_recent {
            if !(2..=200).contains(&k) {
                return Err(invalid(path, format!("keepRecent must be between 2 and 200, not {k}")));
            }
        }
        if let Some(r) = self.reserve_tokens {
            if r > 1_000_000 {
                return Err(invalid(path, format!("reserveTokens must be at most 1000000, not {r}")));
            }
        }
        if let Some(s) = self.summary_max_tokens {
            if !(64..=8192).contains(&s) {
                return Err(invalid(path, format!("summaryMaxTokens must be between 64 and 8192, not {s}")));
            }
        }
        if let Some(p) = self.compact_at_percent {
            if p != 0 && !(MIN_COMPACT_AT_PERCENT..=MAX_COMPACT_AT_PERCENT).contains(&p) {
                return Err(invalid(
                    path,
                    format!("compactAtPercent must be 0 (automatic) or between {MIN_COMPACT_AT_PERCENT} and {MAX_COMPACT_AT_PERCENT}, not {p}"),
                ));
            }
        }
        Ok(())
    }

    /// Read a layer. No file is an empty layer, which is not an error.
    pub fn read(path: &Path) -> Result<Self, HarnessError> {
        let raw = match std::fs::read_to_string(path) {
            Ok(raw) => raw,
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(Self::default()),
            Err(e) => return Err(invalid(path, format!("could not be read: {e}"))),
        };
        let layer: Layer = serde_json::from_str(&raw).map_err(|e| invalid(path, e))?;
        layer.validate(path)?;
        Ok(layer)
    }
}

impl Policy {
    fn apply(&mut self, layer: &Layer, origin: Origin) {
        if let Some(v) = layer.auto {
            self.auto = v;
            self.origins.auto = origin;
        }
        if let Some(v) = layer.reserve_tokens {
            self.reserve_tokens = v;
            self.origins.reserve_tokens = origin;
        }
        if let Some(v) = layer.keep_recent {
            self.keep_recent = v;
            self.origins.keep_recent = origin;
        }
        if let Some(v) = layer.strategy {
            self.strategy = v;
            self.origins.strategy = origin;
        }
        if let Some(v) = layer.summary_max_tokens {
            self.summary_max_tokens = v;
            self.origins.summary_max_tokens = origin;
        }
        if let Some(v) = layer.compact_at_percent {
            self.compact_at_percent = v;
            self.origins.compact_at_percent = origin;
        }
    }

    /// The effective policy: defaults, then the user's file, then the
    /// project's. `legacy_reserve` is `[agent].compaction_reserve_tokens`, kept
    /// working as a project-level value when the project's file does not set
    /// one.
    pub fn resolve(
        data_folder: Option<&Path>,
        project_root: Option<&Path>,
        legacy_reserve: Option<u64>,
    ) -> Result<Self, HarnessError> {
        let mut policy = Self::default();
        if let Some(data) = data_folder {
            policy.apply(&Layer::read(&user_path(data))?, Origin::User);
        }
        if let Some(reserve) = legacy_reserve {
            policy.apply(&Layer { reserve_tokens: Some(reserve), ..Default::default() }, Origin::Project);
        }
        if let Some(root) = project_root {
            policy.apply(&Layer::read(&project_path(root))?, Origin::Project);
        }
        Ok(policy)
    }

    /// A reserve the project set that does not fit inside the context window
    /// the project configured is a configuration error: both values were
    /// written together, and the pair leaves no room for the conversation.
    /// A user-wide reserve meeting one project's small window is still
    /// clamped to the window (it was not chosen for that project), and the
    /// built-in default always scales; a window nobody configured is not judged.
    pub fn check_window(&self, configured_window: Option<u64>) -> Result<(), HarnessError> {
        let Some(window) = configured_window else { return Ok(()) };
        if self.origins.reserve_tokens != Origin::Project || self.reserve_tokens < window {
            return Ok(());
        }
        Err(HarnessError::new(
            ErrorKind::InvalidInput,
            format!(
                "compaction reserve of {} tokens is not smaller than the configured context window of {window} tokens; \
                 lower the reserve (compaction.json reserveTokens or [agent] compaction_reserve_tokens) or raise [agent] context_window",
                self.reserve_tokens
            ),
        )
        .at(Stage::Startup))
    }

    /// The reserve actually kept free in a window of this size, see
    /// [`scaled_reserve`]. The same policy has to mean the same proportion on
    /// every surface, so every one of them calls this (or the function).
    pub fn effective_reserve(&self, context_window: u64) -> u64 {
        reserve_buffer(
            self.reserve_tokens,
            context_window,
            self.origins.reserve_tokens != Origin::Default,
        )
    }

    /// Whether compaction should run proactively at this usage.
    pub fn should_compact(&self, used_tokens: u64, context_window: u64) -> bool {
        self.auto
            && used_tokens > 0
            && used_tokens > context_window.saturating_sub(self.effective_reserve(context_window))
    }
}

/// Smallest autocompact buffer: enough for a short reply and one more turn.
pub const MIN_RESERVE_TOKENS: u64 = 2_048;

/// The buffer kept free in a window of `context_window` tokens: a tenth of it,
/// at least [`MIN_RESERVE_TOKENS`] and never more than `reserve_tokens` (the
/// 16K ceiling for big windows) or a quarter of the window. A fixed 16K buffer
/// is sensible in a 262K window and swallowed a quarter of a 50K one; the
/// web-app mirror is `effectiveReserve` in `compactionPolicy.ts`.
pub fn scaled_reserve(reserve_tokens: u64, context_window: u64) -> u64 {
    let scaled = (context_window / 10).max(MIN_RESERVE_TOKENS);
    reserve_tokens.min(scaled).min(context_window / 4)
}

/// The buffer for a reserve whose origin is known. Only the built-in default
/// is scaled down for a small window; a value the user or the project set is
/// theirs and is kept, still never more than a quarter of the window so the
/// reply and the next turn fit.
pub fn reserve_buffer(reserve_tokens: u64, context_window: u64, pinned: bool) -> u64 {
    if pinned {
        reserve_tokens.min(context_window / 4)
    } else {
        scaled_reserve(reserve_tokens, context_window)
    }
}

/// Write the user's layer atomically, validated first.
pub fn save_user(data_folder: &Path, layer: &Layer) -> Result<(), HarnessError> {
    let path = user_path(data_folder);
    layer.validate(&path)?;
    std::fs::create_dir_all(data_folder)
        .map_err(|e| HarnessError::new(ErrorKind::Io, format!("the data folder is not writable: {e}")).at(Stage::Persistence))?;
    let text = serde_json::to_string_pretty(layer).unwrap_or_else(|_| "{}".into());
    let tmp = path.with_extension("json.partial");
    std::fs::write(&tmp, format!("{text}\n"))
        .and_then(|()| std::fs::rename(&tmp, &path))
        .map_err(|e| {
            let _ = std::fs::remove_file(&tmp);
            HarnessError::new(ErrorKind::Io, format!("compaction.json could not be written: {e}")).at(Stage::Persistence)
        })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "jan_compaction_{tag}_{}_{}",
            std::process::id(),
            std::time::SystemTime::UNIX_EPOCH.elapsed().unwrap().as_nanos()
        ));
        std::fs::create_dir_all(d.join(".jan").join("agent")).unwrap();
        d
    }

    /// A set reserve at or past the configured window is refused; the
    /// default, a fitting reserve, or no configured window is fine.
    #[test]
    fn a_set_reserve_that_swallows_the_window_is_an_error() {
        let set = Policy::resolve(None, None, Some(16_000)).unwrap();
        let err = set.check_window(Some(10_000)).unwrap_err();
        assert_eq!(err.kind(), ErrorKind::InvalidInput);
        assert!(err.message().contains("16000") && err.message().contains("10000"), "{}", err.message());
        assert!(set.check_window(Some(16_000)).is_err());
        assert!(set.check_window(Some(32_000)).is_ok());
        assert!(set.check_window(None).is_ok());
        assert!(Policy::default().check_window(Some(4_000)).is_ok());
        // A user-wide reserve and one project's small window: clamped, not refused.
        let mut user = Policy::default();
        user.apply(&Layer { reserve_tokens: Some(16_000), ..Default::default() }, Origin::User);
        assert_eq!(user.origins.reserve_tokens, Origin::User);
        assert!(user.check_window(Some(8_000)).is_ok());
    }

    #[test]
    fn layers_apply_in_order_and_each_value_says_where_it_came_from() {
        let data = temp("data");
        let project = temp("project");
        assert_eq!(Policy::resolve(Some(&data), Some(&project), None).unwrap(), Policy::default());

        std::fs::write(user_path(&data), r#"{"keepRecent": 4, "strategy": "trim", "reserveTokens": 1000}"#).unwrap();
        std::fs::write(project_path(&project), r#"{"reserveTokens": 2000}"#).unwrap();
        let p = Policy::resolve(Some(&data), Some(&project), None).unwrap();
        assert_eq!((p.keep_recent, p.strategy, p.reserve_tokens), (4, Strategy::Trim, 2000));
        assert_eq!(p.origins.keep_recent, Origin::User);
        assert_eq!(p.origins.reserve_tokens, Origin::Project);
        assert_eq!(p.origins.auto, Origin::Default);
    }

    #[test]
    fn the_legacy_reserve_key_still_works_and_the_project_file_outranks_it() {
        let project = temp("legacy");
        let p = Policy::resolve(None, Some(&project), Some(4096)).unwrap();
        assert_eq!((p.reserve_tokens, p.origins.reserve_tokens), (4096, Origin::Project));
        std::fs::write(project_path(&project), r#"{"reserveTokens": 8192}"#).unwrap();
        assert_eq!(Policy::resolve(None, Some(&project), Some(4096)).unwrap().reserve_tokens, 8192);
    }

    #[test]
    fn a_file_that_cannot_be_honoured_is_refused_by_name_not_replaced_by_defaults() {
        let data = temp("bad");
        for (text, needle) in [
            (r#"{"keepRecent": 1}"#, "keepRecent"),
            (r#"{"summaryMaxTokens": 9999999}"#, "summaryMaxTokens"),
            (r#"{"reserveTokens": 99999999}"#, "reserveTokens"),
            (r#"{"strategy": "forget"}"#, "forget"),
            (r#"{"keepRecnt": 4}"#, "keepRecnt"),
            ("not json", "compaction.json"),
        ] {
            std::fs::write(user_path(&data), text).unwrap();
            let err = Policy::resolve(Some(&data), None, None).unwrap_err();
            assert_eq!(err.kind(), ErrorKind::InvalidInput);
            assert!(err.message().contains(needle), "{text}: {}", err.message());
        }
    }

    #[test]
    #[allow(clippy::field_reassign_with_default)]
    fn should_compact_follows_auto_and_the_reserve() {
        let mut p = Policy::default();
        p.reserve_tokens = 1000;
        assert!(!p.should_compact(8000, 10_000));
        assert!(p.should_compact(9001, 10_000));
        assert!(!p.should_compact(0, 10_000));
        p.auto = false;
        assert!(!p.should_compact(9999, 10_000));
        // A reserve larger than the window allows keeps a quarter of it free,
        // not all of it.
        let big = Policy::default();
        assert_eq!(big.effective_reserve(4096), 1024);
        assert!(!big.should_compact(2000, 4096));
        assert!(big.should_compact(3100, 4096));
        assert_eq!(big.effective_reserve(262_144), 16_384);
    }

    #[test]
    fn the_buffer_scales_with_the_window() {
        let p = Policy::default();
        let got: Vec<u64> = [8_192u64, 16_384, 32_768, 50_000, 128_000, 262_144]
            .iter()
            .map(|w| p.effective_reserve(*w))
            .collect();
        assert_eq!(got, vec![2_048, 2_048, 3_276, 5_000, 12_800, 16_384]);
        // A reply always fits: the trigger leaves at least the buffer free.
        for w in [1_024u64, 4_096, 8_192, 32_768, 50_000, 262_144] {
            let r = p.effective_reserve(w);
            assert!(r <= w / 4 && w - r >= w * 3 / 4);
        }
    }

    #[test]
    fn a_reserve_the_user_set_is_not_scaled_down() {
        let data = temp("pinned_reserve");
        save_user(&data, &Layer { reserve_tokens: Some(8_000), ..Default::default() }).unwrap();
        let p = Policy::resolve(Some(&data), None, None).unwrap();
        assert_eq!(p.origins.reserve_tokens, Origin::User);
        // 128K: the default would scale to 12.8K capped at 16K; theirs stays 8K.
        assert_eq!(p.effective_reserve(128_000), 8_000);
        // Still never more than a quarter of the window.
        assert_eq!(p.effective_reserve(16_384), 4_096);
        // The legacy project key is a project value, so it wins too.
        let legacy = Policy::resolve(None, None, Some(6_000)).unwrap();
        assert_eq!(legacy.effective_reserve(50_000), 6_000);
        // The default still scales.
        assert_eq!(Policy::default().effective_reserve(50_000), 5_000);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn compact_at_percent_defaults_to_automatic_and_is_bounded() {
        assert_eq!(Policy::default().compact_at_percent, 0);
        let data = temp("percent");
        for bad in [1u8, 49, 96, 100] {
            assert!(save_user(&data, &Layer { compact_at_percent: Some(bad), ..Default::default() }).is_err(), "{bad}");
        }
        save_user(&data, &Layer { compact_at_percent: Some(70), ..Default::default() }).unwrap();
        let p = Policy::resolve(Some(&data), None, None).unwrap();
        assert_eq!((p.compact_at_percent, p.origins.compact_at_percent), (70, Origin::User));
        assert_eq!(clamp_compact_at_percent(0), 0);
        assert_eq!(clamp_compact_at_percent(10), 50);
        assert_eq!(clamp_compact_at_percent(99), 95);
        let _ = std::fs::remove_dir_all(&data);
    }

    #[test]
    fn saving_is_validated_and_survives_a_fresh_read() {
        let data = temp("save");
        assert!(save_user(&data, &Layer { keep_recent: Some(0), ..Default::default() }).is_err());
        assert!(!user_path(&data).exists(), "an invalid policy is never written");
        save_user(&data, &Layer { auto: Some(false), keep_recent: Some(12), ..Default::default() }).unwrap();
        let p = Policy::resolve(Some(&data), None, None).unwrap();
        assert_eq!((p.auto, p.keep_recent), (false, 12));
    }
}
