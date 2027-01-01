//! User-wide `~/.jan/config.toml` provider config. Lets Flint Agent run
//! standalone (no Flint Desktop) with credentials scoped to the whole user, not
//! just one project. Optional: a missing file yields an empty provider set,
//! not an error.

use std::collections::HashMap;
use std::path::PathBuf;

use serde::{Deserialize, Serialize};

use crate::core::state::ProviderConfig;

const GLOBAL_CONFIG_TEMPLATE: &str = r#"# Flint Agent global provider config.
# Applies to every project unless overridden by that project's
# .jan/agent/agent.toml [provider] section.
#
# default_model = "my-model"        # used when no --model / agent.toml model is set
# smol_model = "my-fast-model"       # fast model for the `smol` role (/goal evaluation);
#                                     # defaults to `default_model` when unset
# advisor_model = "provider/strong-model"  # a stronger model the agent may consult (`advisor` tool,
#                                     # 3 calls per run, no tools); off when unset
# mouse = false                      # disable TUI mouse tracking (scroll wheel,
#                                     # click-to-expand); on by default
# sandbox = true                      # run `bash` under OS confinement (same as
#                                     # passing --sandbox); off by default, so
#                                     # shell commands run with your own access
# worktree = true                     # run each session in its own git worktree
#                                     # (same as passing --worktree); off by
#                                     # default, so the agent edits your checkout
# effort = "low"                      # how hard a model thinks (same as --effort);
#                                     # the console starts at "medium" when unset
# thinking_budget = 2000              # most tokens of thinking in one reply, for
#                                     # servers that take `thinking_budget`
# think_tags = false                  # stop treating <think> tags in model
#                                     # content as reasoning; they render and
#                                     # are resent as ordinary prose. On by
#                                     # default
# stream_reasoning = false            # stop streaming reasoning into the TUI
#                                     # live tail while it folds; only the
#                                     # [thinking] badge shows it. On by default
# theme = "light"                     # force the TUI colour theme: "light",
#                                     # "dark", or "auto" (the default), which
#                                     # detects the terminal background
# ask_timeout_secs = 60             # auto-answer an unanswered `ask` prompt
#                                     # after this many seconds, choosing each
#                                     # question's recommended option (else its
#                                     # first). 0 or unset waits forever, the
#                                     # default
# bell = "off"                        # TUI terminal bell: "attention" (the
#                                     # default) rings when a permission prompt
#                                     # or ask question needs you, "always"
#                                     # also when a turn finishes, "off" never
# terminal_hint = false               # stop the startup note that offers
#                                     # /terminal-setup when this terminal is
#                                     # dropping Shift+Enter or Option+Delete.
#                                     # On by default
# hide_secrets = true                 # replace secret-named env values, URL
#                                     # passwords and credential-shaped tokens
#                                     # with placeholders before a request goes
#                                     # to a model; tool calls get the real
#                                     # value back. Off by default;
#                                     # JAN_HIDE_SECRETS=1|0 overrides it
# wave = "👋"                          # sweep this glyph along the working row
#                                     # instead of the static throbber. Up to
#                                     # 3 characters ("🍌", "~", "👁️👄👁️").
#                                     # Defaults to 👋; set "" for the plain
#                                     # throbber if your terminal draws tofu
#
# [providers.my-provider]
# api_key = "sk-..."
# base_url = "https://api.example.com/v1"
# models = ["my-model"]
"#;

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
struct GlobalConfigToml {
    /// Explicit default model for a standalone agent, used when neither a CLI
    /// flag nor `agent.toml` names one. Takes precedence over any derived guess.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    default_model: Option<String>,
    /// Fast, cheap model for the `smol` role: goal evaluation and other
    /// lightweight side calls. Falls back to `default_model` when unset.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    smol_model: Option<String>,
    /// A stronger model the working model may consult with the `advisor` tool
    /// (`provider/model`). Unset: the tool is not offered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    advisor_model: Option<String>,
    /// TUI mouse tracking (wheel scrolling, click-to-expand). `None` = the
    /// default, on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    mouse: Option<bool>,
    /// Run the CLI's `bash` tool under OS confinement. `None` = the default,
    /// off. This is the "permanently on" answer to the per-invocation
    /// `--sandbox` flag.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    sandbox: Option<bool>,
    /// Give each session its own git worktree to work in. `None` = the
    /// default, off. The "permanently on" answer to `--worktree`.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    worktree: Option<bool>,
    /// The `--effort` of every session. `None`: the console's `medium`, and no
    /// word on it in a headless run.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    effort: Option<String>,
    /// Most tokens of thinking in one reply. `None`: no limit is sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    thinking_budget: Option<u64>,
    /// Parse `<think>` tags in model *content* as reasoning. `None` = the
    /// default, on. Native `reasoning_content` streaming is a separate
    /// mechanism and is unaffected.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    think_tags: Option<bool>,
    /// Stream reasoning into the TUI live tail while it is still folded. `None`
    /// = the default, on. Unrelated to `[agent].show_reasoning`, which unfolds
    /// reasoning for good.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    stream_reasoning: Option<bool>,
    /// TUI colour theme: `"light"`, `"dark"`, or `"auto"`. `None` = the default,
    /// auto, which detects the terminal background. Any other string also reads
    /// as auto so a typo degrades to detection rather than an error.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    theme: Option<String>,
    /// Auto-answer an unanswered `ask` tool prompt after this many seconds,
    /// selecting each question's recommended option (or its first option when
    /// none is recommended). `None` = the default, and `0` is treated the same:
    /// wait forever, blocking the run on the ask exactly as it does today.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ask_timeout_secs: Option<u64>,
    /// TUI terminal bell: `"off"`, `"attention"` or `"always"`. `None` = the
    /// default, attention. Any other string also reads as the default so a
    /// typo never silences a prompt the user asked to hear.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    bell: Option<String>,
    /// Offer `/terminal-setup` at startup when a config file proves this
    /// terminal is dropping a modified key. `None` = the default, on. For the
    /// user who has read the note and decided to keep `Option` composing
    /// characters: nothing lands on disk in that case, so there is no other way
    /// for the check to know it was answered.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    terminal_hint: Option<bool>,
    /// Hide secrets from model requests (`core::agent::secrets`). `None` = the
    /// default, off.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    hide_secrets: Option<bool>,
    /// Glyph swept along the working row while a turn runs, in place of the
    /// static Braille throbber. Absent = `WAVE_DEFAULT`; `""` = off, the
    /// throbber. See `wave_glyph` for why those are two different things.
    ///
    /// Any string up to `WAVE_MAX_GRAPHEMES` clusters is accepted -- `"🍌"`,
    /// `"~"`, `"<o>"` -- because what reads as a wave is a matter of taste,
    /// and the renderer measures whatever it is given rather than assuming
    /// one cell.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    wave: Option<String>,
    /// A PEM bundle of extra certificate authorities to trust for outbound
    /// HTTPS (AH-190). Set with `flint cli net ca set`, which checks it first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    ca_bundle: Option<String>,
    /// The forge API pull requests are opened through (AH-162). A user
    /// setting only: a project cannot redirect where a forge token is sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    forge_api: Option<String>,
    /// The embedding model semantic code search uses, `provider/model` (AH-071).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    embeddings_model: Option<String>,
    #[serde(default)]
    providers: HashMap<String, GlobalProviderEntry>,
}

#[derive(Debug, Clone, Default, Deserialize, Serialize)]
struct GlobalProviderEntry {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    api_key: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    base_url: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    models: Vec<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    api_type: Option<String>,
    /// Server-assigned id of the key, so a logout can revoke the exact key the
    /// CLI holds rather than a user's other keys.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key_id: Option<String>,
    /// Unix seconds the key expires at, when the server says. Lets the CLI warn
    /// (and show auth status) without a 401 first.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    key_expires_at: Option<u64>,
    /// Who the key belongs to, as reported when it was minted. Recorded so
    /// `auth status` can name the account without a round trip (and without
    /// guessing an identity endpoint's response shape).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    account: Option<String>,
}

/// Fields to update on a provider entry via [`set_provider`]. `None` leaves the
/// existing value untouched (merge semantics); `Some` overwrites it. An
/// explicit `Some("")` for the API key removes it (e.g. a local endpoint that
/// dropped auth).
#[derive(Debug, Default, Clone)]
pub(crate) struct ProviderUpdate {
    pub api_key: Option<String>,
    /// Clear any legacy plaintext key in the entry. Used by the login flow so
    /// a stale key never shadows the secret-store credential it just wrote.
    pub clear_api_key: bool,
    pub base_url: Option<String>,
    /// `Some(vec)` replaces the model list; `Some(empty)` clears it.
    pub models: Option<Vec<String>>,
    pub api_type: Option<String>,
    /// Server-assigned key metadata a browser sign-in gets back. Doubly
    /// optional on purpose: `None` leaves whatever is stored alone (the merge
    /// semantics above), while `Some(None)` clears it -- which is what a login
    /// that learned no metadata has to do, so a stale id from a previous key
    /// cannot outlive it.
    pub key_id: Option<Option<String>>,
    pub key_expires_at: Option<Option<u64>>,
    pub account: Option<Option<String>>,
}

/// `~/.jan`, the user-wide config directory.
///
/// Resolved through [`jan_home_dir`], not `dirs::home_dir()` directly, so the
/// `JAN_HOME` override applies and a test can never be handed the real one.
pub(crate) fn global_jan_dir() -> Result<PathBuf, String> {
    crate::core::app::commands::jan_home_dir()
        .map(|home| home.join(".jan"))
        .ok_or_else(|| "could not resolve the user's home directory".to_string())
}

/// `~/.jan/config.toml`.
pub(crate) fn global_config_path() -> Result<PathBuf, String> {
    Ok(global_jan_dir()?.join("config.toml"))
}

/// Read `config.toml` as text. `Ok(None)` only when the file does not exist;
/// any other failure (invalid UTF-8, permissions, a directory) is an error that
/// names the path, so a damaged file is never mistaken for an empty one.
fn read_config_text(path: &std::path::Path) -> Result<Option<String>, String> {
    match std::fs::read_to_string(path) {
        Ok(raw) => Ok(Some(raw)),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(None),
        Err(e) => Err(format!(
            "Failed to read {}: {e} (the file is not valid UTF-8 text; it was left untouched)",
            path.display()
        )),
    }
}

/// Print `message` to stderr once per distinct text per process.
fn warn_once(message: &str) {
    static SEEN: std::sync::OnceLock<std::sync::Mutex<std::collections::HashSet<String>>> =
        std::sync::OnceLock::new();
    let seen = SEEN.get_or_init(Default::default);
    if let Ok(mut seen) = seen.lock() {
        if seen.insert(message.to_string()) {
            eprintln!("warning: {message}");
        }
    }
}

/// Load provider configs from `~/.jan/config.toml`. Missing file -> empty map
/// (standalone-with-no-global-config is valid); malformed file -> error.
pub(crate) fn load_global_config() -> Result<HashMap<String, ProviderConfig>, String> {
    let path = match global_config_path() {
        Ok(p) => p,
        Err(_) => return Ok(HashMap::new()),
    };
    let raw = match read_config_text(&path) {
        Ok(Some(raw)) => raw,
        Ok(None) => return Ok(HashMap::new()),
        Err(message) => {
            // Not an error for callers (the app must still start), but never
            // silent: the user's providers look gone, and they should know why.
            warn_once(&format!("{message}; no providers were loaded from it"));
            return Ok(HashMap::new());
        }
    };
    let parsed: GlobalConfigToml =
        toml::from_str(&raw).map_err(|e| parse_error(&path, &e, e.message()))?;

    Ok(parsed
        .providers
        .into_iter()
        .map(|(name, entry)| {
            let api_keys = entry.api_key.iter().cloned().collect();
            (
                name.clone(),
                ProviderConfig {
                    provider: name,
                    api_key: entry.api_key,
                    api_keys,
                    base_url: entry.base_url,
                    custom_headers: Vec::new(),
                    models: entry.models,
                    api_type: entry.api_type,
                    responses_models: Vec::new(),
                    stored_credentials: crate::core::state::StoredCredentials::Allowed,
                },
            )
        })
        .collect())
}

/// Resolve a default model from `~/.jan/config.toml` for a standalone agent:
/// the explicit `default_model` key if set, else the first model of the first
/// provider (providers sorted by name for determinism). `None` when nothing is
/// configured. Errors only on a malformed file.
pub(crate) fn default_model() -> Result<Option<String>, String> {
    let config = load_raw()?;
    if let Some(model) = config.default_model.filter(|m| !m.trim().is_empty()) {
        return Ok(Some(model));
    }
    let mut providers: Vec<_> = config.providers.into_iter().collect();
    providers.sort_by(|a, b| a.0.cmp(&b.0));
    Ok(providers
        .into_iter()
        .find_map(|(_, entry)| entry.models.into_iter().next()))
}

/// Resolve the `smol` role model from `~/.jan/config.toml`: the explicit
/// `smol_model` key if set. `None` when unset (callers fall back to the
/// session's main model). Errors only on a malformed file.
pub(crate) fn smol_model() -> Result<Option<String>, String> {
    let config = load_raw()?;
    Ok(config.smol_model.filter(|m| !m.trim().is_empty()))
}

/// The `advisor_model` key, when set; `None` turns the advisor tool off.
pub(crate) fn advisor_model() -> Option<String> {
    load_raw().ok()?.advisor_model.filter(|m| !m.trim().is_empty())
}

/// The CA bundle named in `~/.jan/config.toml` (AH-190), if any.
pub fn ca_bundle() -> Result<Option<String>, String> {
    let config = load_raw()?;
    Ok(config.ca_bundle.filter(|p| !p.trim().is_empty()))
}

/// The embedding model named in `~/.jan/config.toml` (`embeddings_model`).
pub fn embeddings_model() -> Result<Option<String>, String> {
    let config = load_raw()?;
    Ok(config.embeddings_model.filter(|m| !m.trim().is_empty()))
}

/// The forge API named in `~/.jan/config.toml` (`forge_api`), if any.
pub fn forge_api() -> Result<Option<String>, String> {
    let config = load_raw()?;
    Ok(config.forge_api.filter(|p| !p.trim().is_empty()))
}

/// Name, or with `None` forget, the CA bundle in `~/.jan/config.toml`.
/// Returns the path of the file written.
pub fn set_ca_bundle(path: Option<&str>) -> Result<PathBuf, String> {
    edit_doc(|doc| {
        match path {
            Some(p) => doc["ca_bundle"] = toml_edit::value(p),
            None => {
                doc.remove("ca_bundle");
            }
        }
        Ok(())
    })
    .map(|(path, ())| path)
}

/// `hide_secrets` in `~/.jan/config.toml`; `None` when unset. Fails open to
/// "unset" (off): a preference file must never stop a session from starting.
pub(crate) fn hide_secrets_setting() -> Option<bool> {
    load_raw().ok().and_then(|config| config.hide_secrets)
}

/// Whether the TUI should track the mouse (`mouse` in `~/.jan/config.toml`),
/// defaulting to on. A display preference must never block startup, so an
/// unreadable or malformed config yields the default rather than an error.
pub(crate) fn mouse_enabled() -> bool {
    load_raw()
        .ok()
        .and_then(|config| config.mouse)
        .unwrap_or(true)
}

/// Whether the TUI may offer `/terminal-setup` at startup (`terminal_hint` in
/// `~/.jan/config.toml`), defaulting to on. Declining the offer leaves no trace
/// on disk -- the check reads the terminal's own config -- so this key is what
/// turns a standing note off. A display preference must never block startup, so
/// an unreadable config yields the default.
pub(crate) fn terminal_hint_enabled() -> bool {
    load_raw()
        .ok()
        .and_then(|config| config.terminal_hint)
        .unwrap_or(true)
}

/// Whether `bash` runs sandboxed by default (`sandbox` in `~/.jan/config.toml`).
/// `None` when unset, so the caller can let a project's `agent.toml` or the
/// `--sandbox` flag decide before falling back to the surface default.
///
/// An unreadable or malformed config yields `None` rather than an error: the
/// resolved default is the *safe* direction to fall back to, and a config the
/// user cannot parse must not be the thing that blocks a session from starting.
pub(crate) fn sandbox_setting() -> Option<bool> {
    load_raw().ok().and_then(|config| config.sandbox)
}

/// Whether a session gets its own git worktree by default (`worktree` in
/// `~/.jan/config.toml`). `None` when unset, so a project's `agent.toml` or the
/// `--worktree` flag decides first. Unreadable config yields `None`, like
/// [`sandbox_setting`]: a preference must not block a session from starting.
pub(crate) fn worktree_setting() -> Option<bool> {
    load_raw().ok().and_then(|config| config.worktree)
}

/// `effort` and `thinking_budget` in `~/.jan/config.toml`, each `None` when
/// unset or unreadable, like [`sandbox_setting`].
pub(crate) fn thinking_settings() -> (Option<String>, Option<u64>) {
    load_raw().map(|config| (config.effort, config.thinking_budget)).unwrap_or_default()
}

/// Whether inline `<think>` tags in model content are parsed as reasoning
/// (`think_tags` in `~/.jan/config.toml`), defaulting to on. `false` makes the
/// tags ordinary prose: rendered verbatim, kept in the answer sent back as
/// history, and never folded into a reasoning block.
///
/// A display preference must never block startup, so an unreadable or malformed
/// config yields the default rather than an error.
pub(crate) fn think_tags_enabled() -> bool {
    load_raw()
        .ok()
        .and_then(|config| config.think_tags)
        .unwrap_or(true)
}

/// Whether the TUI streams reasoning into its live tail while folding is on
/// (`stream_reasoning` in `~/.jan/config.toml`), defaulting to on. `false` keeps
/// a folded block off screen entirely, leaving the header badge to stand for it.
///
/// A display preference must never block startup, so an unreadable or malformed
/// config yields the default rather than an error.
pub(crate) fn stream_reasoning_enabled() -> bool {
    load_raw()
        .ok()
        .and_then(|config| config.stream_reasoning)
        .unwrap_or(true)
}

/// The TUI colour-theme preference (`theme` in `~/.jan/config.toml`): `"light"`,
/// `"dark"`, or `"auto"`. `None` when unset, which the TUI treats as auto-detect
/// from the terminal background. An unreadable or malformed config yields `None`
/// so a display preference never blocks startup.
pub(crate) fn theme_setting() -> Option<String> {
    load_raw().ok().and_then(|config| config.theme)
}

/// The TUI bell preference (`bell` in `~/.jan/config.toml`), `None` when unset.
/// Read on every status transition so a `/settings` change applies at once; an
/// unreadable config yields `None` (the default) rather than an error.
pub(crate) fn bell_setting() -> Option<String> {
    load_raw().ok().and_then(|config| config.bell)
}

/// How long an unanswered `ask` prompt waits before it auto-answers with each
/// question's recommended option (`ask_timeout_secs` in `~/.jan/config.toml`).
/// `None` -- the default -- means wait forever, preserving today's blocking
/// behavior until the user answers; `0` is treated the same as unset so the
/// disabling value and the absent key agree.
///
/// A malformed config yields `None` (wait forever) rather than an error: an
/// unreadable preference must never be the thing that changes how a run blocks.
pub(crate) fn ask_timeout() -> Option<std::time::Duration> {
    load_raw()
        .ok()
        .and_then(|config| config.ask_timeout_secs)
        .filter(|secs| *secs > 0)
        .map(std::time::Duration::from_secs)
}

/// The default glyph swept along the working row when `wave` is absent.
pub(crate) const WAVE_DEFAULT: &str = "👋";

/// The most grapheme clusters a `wave` may hold. Three is the width of the
/// small ASCII-art faces the feature is for (`👁️👄👁️`); past that the glyph
/// stops reading as a traveller and starts overwriting the word it sweeps.
pub(crate) const WAVE_MAX_GRAPHEMES: usize = 3;

/// Grapheme-cluster count, which is what "characters" means to the person
/// typing: `👁️👄👁️` is 3 to them and 5 `char`s to Rust, and an emoji with a
/// skin-tone or ZWJ sequence is worse. Counting `char`s would reject glyphs
/// that visibly fit.
pub(crate) fn wave_len(glyph: &str) -> usize {
    use unicode_segmentation::UnicodeSegmentation;
    glyph.graphemes(true).count()
}

/// Validate a candidate `wave`, returning the reason it is unusable. Empty is
/// valid and means "no sweep" -- the deliberate off switch, distinct from the
/// key being absent, which takes the default.
pub(crate) fn wave_error(glyph: &str) -> Option<String> {
    let len = wave_len(glyph);
    (len > WAVE_MAX_GRAPHEMES)
        .then(|| format!("at most {WAVE_MAX_GRAPHEMES} characters (got {len})"))
}

/// The glyph to sweep along the working row (`wave` in `~/.jan/config.toml`).
///
/// Three states, because the key has to distinguish "never touched it" from
/// "turned it off":
///
/// - absent -> `WAVE_DEFAULT`, the wave is on out of the box
/// - `""` -> `None`, the static Braille throbber, chosen deliberately
/// - a glyph -> that glyph
///
/// An all-whitespace glyph is `None` too: an invisible traveller reads as
/// letters going missing, which is the bug this feature had the first time
/// round.
///
/// A value past the length cap falls back to the default rather than
/// erroring. `/settings` rejects an over-long glyph at the point of entry, so
/// this only fires for a hand-edited file, and a display preference must never
/// block startup.
pub(crate) fn wave_glyph() -> Option<String> {
    let Ok(config) = load_raw() else {
        return Some(WAVE_DEFAULT.to_string());
    };
    match config.wave {
        None => Some(WAVE_DEFAULT.to_string()),
        Some(glyph) if glyph.trim().is_empty() => None,
        Some(glyph) if wave_error(&glyph).is_some() => Some(WAVE_DEFAULT.to_string()),
        Some(glyph) => Some(glyph),
    }
}

#[cfg(test)]
mod root_keys_tests {
    #[test]
    fn root_keys_lists_every_top_level_field() {
        let value = serde_json::to_value(super::GlobalConfigToml {
            default_model: Some(String::new()),
            smol_model: Some(String::new()),
            advisor_model: Some(String::new()),
            mouse: Some(true),
            sandbox: Some(true),
            worktree: Some(true),
            think_tags: Some(true),
            stream_reasoning: Some(true),
            theme: Some(String::new()),
            ask_timeout_secs: Some(1),
            bell: Some(String::new()),
            terminal_hint: Some(true),
            hide_secrets: Some(true),
            wave: Some(String::new()),
            ca_bundle: Some(String::new()),
            forge_api: Some(String::new()),
            embeddings_model: Some(String::new()),
            ..Default::default()
        })
        .unwrap();
        for key in value.as_object().unwrap().keys().filter(|k| *k != "providers") {
            assert!(super::ROOT_KEYS.contains(&key.as_str()), "{key} missing from ROOT_KEYS");
        }
    }
}

/// Root-level (non-`[providers.*]`) keys of `~/.jan/config.toml`, used to spot
/// the one mistake this file invites: appending a top-level key to the end of
/// the file, where it silently lands inside whichever `[providers.*]` table
/// happens to be last.
const ROOT_KEYS: &[&str] = &[
    "default_model",
    "smol_model",
    "advisor_model",
    "mouse",
    "sandbox",
    "worktree",
    "effort",
    "thinking_budget",
    "hide_secrets",
    "ca_bundle",
    "forge_api",
    "embeddings_model",
    "think_tags",
    "stream_reasoning",
    "theme",
    "ask_timeout_secs",
    "bell",
    "terminal_hint",
    "wave",
];

/// Render a TOML parse failure with a fix, not just a location. `toml`'s own
/// message points at the offending line and stops there, which is useless for
/// the common case: `echo 'key = v' >> ~/.jan/config.toml` appends *after* the
/// last `[providers.*]` header, so the key parses as a provider field and
/// collides on a second append. Naming the root key and the remedy turns a
/// dead end into a one-step fix.
fn parse_error(path: &std::path::Path, err: &impl std::fmt::Display, message: &str) -> String {
    let base = format!("Failed to parse {}: {err}", path.display());
    let Some(key) = ROOT_KEYS
        .iter()
        .find(|key| message.contains(&format!("`{key}`")))
    else {
        return base;
    };
    format!(
        "{base}\n\
         hint: `{key}` is a top-level key, but it landed inside a `[providers.*]` \
         table - appending to the end of the file puts it under whichever provider \
         is last.\n\
         hint: move `{key}` above the first `[providers.*]` header, or set it with \
         `/settings` in the console, which writes it to the right place."
    )
}

/// Read `~/.jan/config.toml` into the raw TOML struct for editing. Missing file
/// -> default (empty); malformed file -> error, so a set never silently drops an
/// unparseable file's contents.
fn load_raw() -> Result<GlobalConfigToml, String> {
    let path = global_config_path()?;
    let Some(raw) = read_config_text(&path)? else {
        return Ok(GlobalConfigToml::default());
    };
    toml::from_str(&raw).map_err(|e| parse_error(&path, &e, e.message()))
}

/// Edit `~/.jan/config.toml` in place, creating `~/.jan` if needed. The file is
/// parsed as a format-preserving document and `f` touches only the keys it
/// names, so comments and keys this build does not know about survive (a typed
/// round trip drops both). A file that does not parse is an error and is left
/// exactly as it is: nothing is written over it. The file is world-unreadable
/// on Unix since it holds API keys.
fn edit_doc<R>(
    f: impl FnOnce(&mut toml_edit::DocumentMut) -> Result<R, String>,
) -> Result<(PathBuf, R), String> {
    let dir = global_jan_dir()?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create {}: {e}", dir.display()))?;
    let path = dir.join("config.toml");
    let raw = match std::fs::read_to_string(&path) {
        Ok(raw) => raw,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => String::new(),
        Err(e) => return Err(format!("Failed to read {}: {e}", path.display())),
    };
    let mut doc = raw
        .parse::<toml_edit::DocumentMut>()
        .map_err(|e| parse_error(&path, &e, e.message()))?;
    let out = f(&mut doc)?;
    // Keep the previous file next to the new one: a rewrite is the one moment a
    // user's providers and keys can be lost, and the copy costs nothing.
    if !raw.is_empty() {
        let bak = path.with_file_name("config.toml.bak");
        if let Err(e) = tauri_plugin_agent_tools::atomic_file::write_atomic_private(&bak, raw.as_bytes()) {
            warn_once(&format!("could not write {}: {e}", bak.display()));
        }
    }
    // Temp file plus rename (Jozkah/jan#36): a crash mid-write must not leave
    // a truncated file that then fails to parse and blocks every later write.
    tauri_plugin_agent_tools::atomic_file::write_atomic_private(&path, doc.to_string().as_bytes())
        .map_err(|e| format!("Failed to write {}: {e}", path.display()))?;
    restrict_permissions(&path);
    Ok((path, out))
}

/// The `[providers.<name>]` table, created when absent.
fn provider_table<'a>(
    doc: &'a mut toml_edit::DocumentMut,
    name: &str,
) -> Result<&'a mut dyn toml_edit::TableLike, String> {
    if doc.get("providers").is_none() {
        let mut providers = toml_edit::Table::new();
        providers.set_implicit(true);
        doc.insert("providers", toml_edit::Item::Table(providers));
    }
    let providers = doc
        .get_mut("providers")
        .and_then(|i| i.as_table_like_mut())
        .ok_or_else(|| "`providers` in config.toml is not a table".to_string())?;
    if providers.get(name).is_none() {
        providers.insert(name, toml_edit::Item::Table(toml_edit::Table::new()));
    }
    providers
        .get_mut(name)
        .and_then(|i| i.as_table_like_mut())
        .ok_or_else(|| format!("`providers.{name}` in config.toml is not a table"))
}

fn put_or_remove(table: &mut dyn toml_edit::TableLike, key: &str, value: Option<toml_edit::Item>) {
    match value {
        Some(v) => {
            table.insert(key, v);
        }
        None => {
            table.remove(key);
        }
    }
}

#[cfg(unix)]
fn restrict_permissions(path: &std::path::Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
fn restrict_permissions(_path: &std::path::Path) {}

/// The web app's provider base-URL rule (`isHttpUrl` in providerDetailHelpers):
/// empty clears the override, anything else must be an absolute http(s) URL.
/// A value that is not one is never stored, because saving it breaks every
/// request to the provider.
pub(crate) fn validate_base_url(value: &str) -> Result<(), String> {
    let value = value.trim();
    if value.is_empty() {
        return Ok(());
    }
    match url::Url::parse(value) {
        Ok(u) if (u.scheme() == "http" || u.scheme() == "https") && u.host_str().is_some() => Ok(()),
        _ => Err(format!(
            "invalid base URL '{value}': it must be an absolute http:// or https:// address, e.g. https://api.openai.com/v1"
        )),
    }
}

/// Create or update a provider entry in `~/.jan/config.toml`, merging with any
/// existing entry (see [`ProviderUpdate`]). Returns the config path. This is the
/// headless write path that lets a standalone Flint Agent set credentials with no
/// Desktop app present.
pub(crate) fn set_provider(name: &str, update: ProviderUpdate) -> Result<PathBuf, String> {
    if name.trim().is_empty() {
        return Err("provider name must not be empty".to_string());
    }
    if let Some(base_url) = update.base_url.as_deref() {
        validate_base_url(base_url)?;
    }
    edit_doc(|doc| {
        let entry = provider_table(doc, name)?;
        if let Some(api_key) = update.api_key {
            // An explicit empty key clears the stored one; `None` leaves it as is.
            put_or_remove(entry, "api_key", (!api_key.is_empty()).then(|| toml_edit::value(api_key)));
        }
        if update.clear_api_key {
            entry.remove("api_key");
        }
        if let Some(base_url) = update.base_url {
            entry.insert("base_url", toml_edit::value(base_url));
        }
        if let Some(models) = update.models {
            put_or_remove(
                entry,
                "models",
                (!models.is_empty()).then(|| toml_edit::value(models.into_iter().collect::<toml_edit::Array>())),
            );
        }
        if let Some(api_type) = update.api_type {
            entry.insert("api_type", toml_edit::value(api_type));
        }
        if let Some(key_id) = update.key_id {
            put_or_remove(entry, "key_id", key_id.filter(|k| !k.is_empty()).map(toml_edit::value));
        }
        if let Some(key_expires_at) = update.key_expires_at {
            let item = match key_expires_at {
                Some(v) => Some(toml_edit::value(
                    i64::try_from(v).map_err(|_| "key_expires_at is out of range".to_string())?,
                )),
                None => None,
            };
            put_or_remove(entry, "key_expires_at", item);
        }
        if let Some(account) = update.account {
            put_or_remove(entry, "account", account.filter(|a| !a.is_empty()).map(toml_edit::value));
        }
        Ok(())
    })
    .map(|(path, ())| path)
}

/// Point `default_model` at `model` unless the user already chose one. Returns
/// `true` when it was written. Used by sign-in flows: the first provider a user
/// connects should become runnable without a second config step, but an explicit
/// choice must never be overwritten.
pub(crate) fn set_default_model_if_unset(model: &str) -> Result<bool, String> {
    if model.trim().is_empty() {
        return Ok(false);
    }
    let config = load_raw()?;
    if config
        .default_model
        .as_deref()
        .is_some_and(|m| !m.trim().is_empty())
    {
        return Ok(false);
    }
    edit_doc(|doc| {
        doc["default_model"] = toml_edit::value(model);
        Ok(())
    })?;
    Ok(true)
}

/// Why `default_model` was (re)pointed, so a caller can tell the user which of
/// the two happened -- adopting a default is routine, replacing one needs
/// saying out loud (upstream #9034).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum DefaultModelChange {
    /// There was no default; `model` was adopted.
    Adopted,
    /// The previous default is no longer offered by any provider, so it was
    /// replaced by `model`.
    Repointed,
}

/// Point `default_model` at `model` when there is no default, **or** when the
/// current default is not offered by any configured provider. Returns what
/// changed, or `None` when the existing default was left alone.
///
/// A sign-in replaces a provider's roster wholesale, so a re-login after the
/// upstream retires a model leaves `default_model` pointing at something no
/// provider serves, and every run fails on it. A default some provider still
/// offers is a live choice and is left alone.
pub(crate) fn adopt_default_model(model: &str) -> Result<Option<DefaultModelChange>, String> {
    let model = model.trim();
    if model.is_empty() {
        return Ok(None);
    }
    let config = load_raw()?;
    let current = config
        .default_model
        .as_deref()
        .map(str::trim)
        .filter(|m| !m.is_empty())
        .map(str::to_string);
    let change = match current {
        None => DefaultModelChange::Adopted,
        Some(current) if config.providers.values().any(|p| p.models.contains(&current)) => {
            return Ok(None)
        }
        Some(_) => DefaultModelChange::Repointed,
    };
    edit_doc(|doc| {
        doc["default_model"] = toml_edit::value(model);
        Ok(())
    })?;
    Ok(Some(change))
}

/// Server-assigned metadata for a provider's stored key, when a v5 device-flow
/// login recorded any. Used by `jan auth status` / the expiry warning and by
/// `jan auth logout` to revoke the exact key.
#[derive(Debug, Clone, Default)]
pub(crate) struct StoredKeyMeta {
    pub key_id: Option<String>,
    pub key_expires_at: Option<u64>,
    pub account: Option<String>,
}

/// Read `key_id`/`key_expires_at` for a provider, if stored. Missing config or
/// provider reads as `None` fields -- the legacy login records neither.
pub(crate) fn provider_key_meta(name: &str) -> Result<StoredKeyMeta, String> {
    let config = load_raw()?;
    Ok(match config.providers.get(name) {
        Some(entry) => StoredKeyMeta {
            key_id: entry.key_id.clone(),
            key_expires_at: entry.key_expires_at,
            account: entry.account.clone(),
        },
        None => StoredKeyMeta::default(),
    })
}

/// Remove a provider entry from `~/.jan/config.toml`. Returns `true` if the
/// provider existed and was removed, `false` if it was already absent.
pub(crate) fn remove_provider(name: &str) -> Result<bool, String> {
    if !load_raw()?.providers.contains_key(name) {
        return Ok(false);
    }
    edit_doc(|doc| {
        if let Some(providers) = doc.get_mut("providers").and_then(|i| i.as_table_like_mut()) {
            providers.remove(name);
        }
        Ok(())
    })?;
    Ok(true)
}

/// Read one top-level scalar from `~/.jan/config.toml` as a display string.
/// `None` when the key is absent or the file is unreadable. Reads through
/// `toml_edit` rather than the typed struct so the caller gets the value the
/// user actually typed, and so a key this build does not know about still
/// round-trips.
#[cfg(feature = "cli")]
pub(crate) fn global_value(key: &str) -> Option<String> {
    let raw = std::fs::read_to_string(global_config_path().ok()?).ok()?;
    let doc = raw.parse::<toml_edit::DocumentMut>().ok()?;
    let item = doc.get(key)?;
    Some(match item.as_value() {
        Some(toml_edit::Value::String(s)) => s.value().to_string(),
        Some(toml_edit::Value::Integer(i)) => i.value().to_string(),
        Some(toml_edit::Value::Boolean(b)) => b.value().to_string(),
        _ => item.to_string(),
    })
}

/// Persist a top-level scalar into `~/.jan/config.toml`, format-preserving.
/// `None` removes the key so its default applies again.
///
/// This edits the document rather than round-tripping the typed struct the way
/// [`set_provider`] does: the scaffolded file is mostly *commented* examples,
/// and re-serializing would throw every one of them away the first time a user
/// toggled a display preference. Creates the file from the template when it is
/// missing, so a first toggle lands in a documented file.
#[cfg(feature = "cli")]
pub(crate) fn set_global_key(key: &str, value: Option<toml_edit::Item>) -> Result<PathBuf, String> {
    let path = ensure_global_config()?;
    let raw = std::fs::read_to_string(&path)
        .map_err(|e| format!("Failed to read {}: {e}", path.display()))?;
    let mut doc = raw
        .parse::<toml_edit::DocumentMut>()
        .map_err(|e| parse_error(&path, &e, e.message()))?;

    match value {
        // `toml_edit` renders a root table's scalars ahead of its sub-tables,
        // so a key appended here still reads back as a document key and not as
        // a member of the last `[providers.*]` table. The round-trip test below
        // pins that.
        Some(v) => doc[key] = v,
        None => {
            doc.remove(key);
        }
    }

    let body = doc.to_string();
    tauri_plugin_agent_tools::atomic_file::write_atomic_private(&path, body.as_bytes())
        .map_err(|e| format!("Failed to write {}: {e}", path.display()))?;
    restrict_permissions(&path);
    Ok(path)
}

/// Scaffold `~/.jan/config.toml` with a commented example, if it doesn't exist
/// yet. Idempotent and clobber-safe: never overwrites an existing file.
pub(crate) fn ensure_global_config() -> Result<PathBuf, String> {
    let dir = global_jan_dir()?;
    std::fs::create_dir_all(&dir)
        .map_err(|e| format!("Failed to create {}: {e}", dir.display()))?;
    let path = dir.join("config.toml");
    if !path.exists() {
        std::fs::write(&path, GLOBAL_CONFIG_TEMPLATE)
            .map_err(|e| format!("Failed to write {}: {e}", path.display()))?;
    }
    Ok(path)
}

/// Redirect Flint's home root to a scratch dir for the duration of `f`. Every
/// test that touches `~/.jan` must go through this one helper: the environment
/// is process-wide, so a second lock elsewhere would let those tests race each
/// other.
///
/// This sets `JAN_HOME`, not `HOME`. `HOME` does not redirect anything on
/// Windows -- `dirs::home_dir()` asks the shell for the profile folder and
/// never looks at the environment -- so the previous version of this helper
/// was a no-op there, and the tests it was supposed to isolate read and wrote
/// the developer's real `~/.jan`. One of them writes deliberately invalid TOML,
/// and that is exactly what landed in a real `config.toml`.
///
/// On unix `HOME` is set alongside it, because subprocesses (git, in
/// particular) resolve their own config through it and should see the same
/// scratch tree. On Windows it is deliberately left alone: nothing Flint reads
/// consults it, but Git for Windows prefers it over `USERPROFILE`, so
/// redirecting it took the developer's `user.name` and `user.email` away from
/// every test that shells out to `git` -- a dozen plugin and checkpoint tests
/// failed with "Author identity unknown" for no reason of their own.
#[cfg(test)]
pub(crate) fn with_temp_home<T>(f: impl FnOnce(&std::path::Path) -> T) -> T {
    use std::sync::atomic::{AtomicU32, Ordering};

    // The environment lock every `JAN_HOME` and `JAN_DATA_FOLDER` mutator
    // takes. It used to be a lock of its own, because the shared one was not
    // reentrant and tests holding it through a `TempSecrets` call this -- but
    // those tests also set `JAN_HOME`, so the two locks let each side replace
    // the other's home mid-test. The shared lock is reentrant now.
    static COUNTER: AtomicU32 = AtomicU32::new(0);

    let _guard = crate::core::server::provider_secrets::TEST_ENV_LOCK.lock();
    let n = COUNTER.fetch_add(1, Ordering::SeqCst);
    let home = std::env::temp_dir().join(format!(
        "jan_global_cfg_test_{}_{n}",
        std::process::id()
    ));
    std::fs::create_dir_all(&home).unwrap();

    // Asked before `HOME` is set below: on unix `home_dir` reads it, and would
    // name the scratch home.
    let real = dirs::home_dir();
    let prev_jan_home = std::env::var_os(crate::core::app::commands::JAN_HOME_ENV);
    std::env::set_var(crate::core::app::commands::JAN_HOME_ENV, &home);
    #[cfg(unix)]
    let prev_home = std::env::var_os("HOME");
    #[cfg(unix)]
    std::env::set_var("HOME", &home);

    // Fail closed. If the redirect ever stops working the way it stopped
    // working on Windows, the next line is a failed assertion rather than a
    // silent write into somebody's profile.
    let resolved = global_jan_dir().expect("resolve ~/.jan under the override");
    assert!(
        resolved.starts_with(&home),
        "test config root {} escaped the scratch home {}",
        resolved.display(),
        home.display()
    );
    if let Some(real) = real {
        assert_ne!(
            resolved,
            real.join(".jan"),
            "test config root resolved to the real user profile"
        );
    }

    let result = f(&home);

    match prev_jan_home {
        Some(p) => std::env::set_var(crate::core::app::commands::JAN_HOME_ENV, p),
        None => std::env::remove_var(crate::core::app::commands::JAN_HOME_ENV),
    }
    #[cfg(unix)]
    match prev_home {
        Some(p) => std::env::set_var("HOME", p),
        None => std::env::remove_var("HOME"),
    }
    // Only ever the scratch tree this call created, never a resolved profile.
    debug_assert!(home.starts_with(std::env::temp_dir()));
    let _ = std::fs::remove_dir_all(&home);
    result
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The regression that motivated `JAN_HOME`.
    ///
    /// On Windows `dirs::home_dir()` resolves the profile through the shell,
    /// not the environment, so redirecting `HOME` isolated nothing and the
    /// suite wrote into the developer's real `~/.jan`. This asserts the
    /// property directly rather than the mechanism: whatever the platform, the
    /// config root a test sees is inside its scratch tree and is not the real
    /// one.
    #[test]
    fn the_scratch_home_is_not_the_real_profile() {
        let real = dirs::home_dir().map(|h| h.join(".jan"));
        with_temp_home(|home| {
            let resolved = global_jan_dir().expect("resolve");
            assert!(
                resolved.starts_with(home),
                "{} is not inside {}",
                resolved.display(),
                home.display()
            );
            if let Some(real) = real.as_ref() {
                assert_ne!(&resolved, real, "resolved to the real profile");
            }
        });
    }

    /// `HOME` alone must not be able to move the config root, or the old bug
    /// comes back the moment someone re-introduces a `HOME`-only helper.
    #[test]
    fn home_alone_does_not_redirect_the_config_root() {
        with_temp_home(|home| {
            let under_override = global_jan_dir().expect("resolve");
            let decoy = std::env::temp_dir().join("jan-home-decoy-should-not-be-used");
            let prev = std::env::var_os("HOME");
            std::env::set_var("HOME", &decoy);
            let after = global_jan_dir().expect("resolve");
            match prev {
                Some(p) => std::env::set_var("HOME", p),
                None => std::env::remove_var("HOME"),
            }
            assert_eq!(
                under_override, after,
                "HOME moved the config root out from under JAN_HOME"
            );
            assert!(after.starts_with(home));
        });
    }

    /// Two tests running at once must not share a config root, or one test's
    /// writes become another's fixtures.
    #[test]
    fn each_scratch_home_is_its_own() {
        let first = with_temp_home(|home| home.to_path_buf());
        let second = with_temp_home(|home| home.to_path_buf());
        assert_ne!(first, second);
    }

    /// Without an override, a test build resolves to a scratch directory rather
    /// than falling through to the real home. Fail closed, not open.
    #[test]
    fn an_unset_override_still_never_reaches_the_real_home() {
        use crate::core::app::commands::{jan_home_dir, JAN_HOME_ENV};
        let _env = crate::core::server::provider_secrets::TEST_ENV_LOCK.lock();
        let prev = std::env::var_os(JAN_HOME_ENV);
        std::env::remove_var(JAN_HOME_ENV);
        let resolved = jan_home_dir().expect("a test build always resolves somewhere");
        if let Some(p) = prev {
            std::env::set_var(JAN_HOME_ENV, p);
        }
        assert!(
            resolved.starts_with(std::env::temp_dir()),
            "{} is not a scratch directory",
            resolved.display()
        );
        if let Some(real) = dirs::home_dir() {
            assert_ne!(resolved, real, "fell through to the real home");
        }
    }

    #[test]
    fn missing_file_yields_empty_map() {
        with_temp_home(|_| {
            let configs = load_global_config().expect("load");
            assert!(configs.is_empty());
        });
    }

    #[test]
    fn hide_secrets_is_unset_by_default_and_reads_its_key() {
        with_temp_home(|home| {
            assert_eq!(hide_secrets_setting(), None, "missing file");
            let path = home.join(".jan").join("config.toml");
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "hide_secrets = true
").unwrap();
            assert_eq!(hide_secrets_setting(), Some(true));
            std::fs::write(&path, "hide_secrets = false
").unwrap();
            assert_eq!(hide_secrets_setting(), Some(false));
            std::fs::write(&path, "hide_secrets = [").unwrap();
            assert_eq!(hide_secrets_setting(), None, "fails open to unset");
        });
    }

    #[test]
    fn mouse_defaults_on_and_reads_the_toml_key() {
        with_temp_home(|_| {
            assert!(mouse_enabled(), "missing file -> tracking on");
            let path = ensure_global_config().expect("ensure");
            assert!(mouse_enabled(), "scaffolded file -> tracking on");

            std::fs::write(&path, "mouse = false\n").unwrap();
            assert!(!mouse_enabled());
            std::fs::write(&path, "mouse = true\n").unwrap();
            assert!(mouse_enabled());

            std::fs::write(&path, "not valid toml [[[").unwrap();
            assert!(mouse_enabled(), "an unreadable config keeps the default");
        });
    }

    #[test]
    fn terminal_hint_defaults_on_and_reads_the_toml_key() {
        with_temp_home(|_| {
            assert!(terminal_hint_enabled(), "missing file -> hint on");
            let path = ensure_global_config().expect("ensure");
            assert!(terminal_hint_enabled(), "scaffolded file -> hint on");

            std::fs::write(&path, "terminal_hint = false\n").unwrap();
            assert!(!terminal_hint_enabled());
            std::fs::write(&path, "terminal_hint = true\n").unwrap();
            assert!(terminal_hint_enabled());

            std::fs::write(&path, "not valid toml [[[").unwrap();
            assert!(
                terminal_hint_enabled(),
                "an unreadable config keeps the default"
            );
        });
    }

    /// The Claude Code keychain alias was removed. A config that still carries
    /// the old key must keep parsing: the key is ignored, the rest is read.
    #[test]
    fn a_removed_claude_code_alias_key_is_ignored_without_error() {
        with_temp_home(|_| {
            let path = ensure_global_config().expect("ensure");
            std::fs::write(&path, "claude_code_alias = true\nterminal_hint = false\n").unwrap();
            assert!(
                load_raw().is_ok(),
                "a config with the old key must still parse"
            );
            assert!(
                !terminal_hint_enabled(),
                "the other keys are still read next to the removed one"
            );
        });
    }

    #[test]
    fn think_tags_default_on_and_read_from_the_toml_key() {
        with_temp_home(|_| {
            assert!(think_tags_enabled(), "missing file -> parsing on");
            let path = ensure_global_config().expect("ensure");
            assert!(think_tags_enabled(), "scaffolded file -> parsing on");

            std::fs::write(&path, "think_tags = false\n").unwrap();
            assert!(!think_tags_enabled());
            std::fs::write(&path, "think_tags = true\n").unwrap();
            assert!(think_tags_enabled());

            std::fs::write(&path, "not valid toml [[[").unwrap();
            assert!(
                think_tags_enabled(),
                "an unreadable config keeps the default"
            );
        });
    }

    #[test]
    fn wave_defaults_to_the_hand_and_reads_the_toml_key() {
        with_temp_home(|_| {
            assert_eq!(
                wave_glyph().as_deref(),
                Some(WAVE_DEFAULT),
                "missing file -> the default sweep, not off"
            );
            let path = ensure_global_config().expect("ensure");
            assert_eq!(
                wave_glyph().as_deref(),
                Some(WAVE_DEFAULT),
                "scaffolded file only comments the key, so the default still applies"
            );

            // Any string within the cap, not a fixed set: the point of the key
            // is the user's own glyph.
            std::fs::write(&path, "wave = \"🍌\"\n").unwrap();
            assert_eq!(wave_glyph().as_deref(), Some("🍌"));
            std::fs::write(&path, "wave = \"<o>\"\n").unwrap();
            assert_eq!(wave_glyph().as_deref(), Some("<o>"));
            // Three clusters that are five `char`s: the cap counts what the
            // eye counts, so this fits.
            std::fs::write(&path, "wave = \"👁️👄👁️\"\n").unwrap();
            assert_eq!(wave_glyph().as_deref(), Some("👁️👄👁️"));

            // An explicit empty string is the off switch, and the one case
            // that must not fall back to the default.
            std::fs::write(&path, "wave = \"\"\n").unwrap();
            assert_eq!(wave_glyph(), None, "empty is a deliberate off");

            // A blank glyph would sweep an invisible traveller along the row,
            // which reads as characters going missing.
            std::fs::write(&path, "wave = \"   \"\n").unwrap();
            assert_eq!(wave_glyph(), None, "whitespace is off too");

            // Hand-edited past the cap: a display preference must not break
            // the console, so it reverts rather than erroring.
            std::fs::write(&path, "wave = \"abcd\"\n").unwrap();
            assert_eq!(
                wave_glyph().as_deref(),
                Some(WAVE_DEFAULT),
                "over the cap falls back to the default"
            );

            std::fs::write(&path, "not valid toml [[[").unwrap();
            assert_eq!(
                wave_glyph().as_deref(),
                Some(WAVE_DEFAULT),
                "an unreadable config keeps the default"
            );
        });
    }

    #[test]
    fn wave_length_counts_grapheme_clusters() {
        // The whole reason the cap is not `chars().count()`: each of these is
        // one thing to the person typing it.
        assert_eq!(wave_len(""), 0);
        assert_eq!(wave_len("~"), 1);
        assert_eq!(wave_len("👋"), 1);
        assert_eq!(wave_len("👋🏽"), 1, "skin-tone modifier joins the cluster");
        assert_eq!(wave_len("👁️"), 1, "variation selector joins the cluster");
        assert_eq!(wave_len("👨‍👩‍👧"), 1, "ZWJ family is one cluster");
        assert_eq!(wave_len("👁️👄👁️"), 3, "5 chars, 3 clusters");

        assert!(
            wave_error("").is_none(),
            "empty is the off switch, not an error"
        );
        assert!(wave_error("👁️👄👁️").is_none(), "exactly at the cap");
        assert!(wave_error("<o>").is_none());
        let err = wave_error("abcd").expect("over the cap");
        assert!(
            err.contains('3') && err.contains('4'),
            "names cap and actual: {err}"
        );
    }

    /// A root key appended to the end of the file lands inside the last
    /// `[providers.*]` table, and `toml`'s own error says only "duplicate key
    /// ... in table `providers.opencode`" - true, but it never says the key
    /// belongs at the root or how to get it there. The hint carries the fix,
    /// so assert it fires for a misplaced root key and stays quiet otherwise.
    #[test]
    fn parse_error_explains_a_root_key_captured_by_a_provider_table() {
        with_temp_home(|_| {
            let path = ensure_global_config().expect("ensure");
            std::fs::write(
                &path,
                "[providers.opencode]\napi_key = \"sk-x\"\nask_timeout_secs = 15\nask_timeout_secs = 15\n",
            )
            .unwrap();

            let err = load_global_config().expect_err("duplicate key must fail");
            assert!(
                err.contains("`ask_timeout_secs` is a top-level key"),
                "hint must name the misplaced key: {err}"
            );
            assert!(
                err.contains("/settings"),
                "hint must point at the writer that gets it right: {err}"
            );

            // Syntax errors that have nothing to do with key placement must not
            // acquire a hint about it.
            std::fs::write(&path, "not = = toml\n").unwrap();
            let err = load_global_config().expect_err("syntax error must fail");
            assert!(
                !err.contains("top-level key"),
                "unrelated parse errors must stay unadorned: {err}"
            );
        });
    }

    /// The `/settings` write path. Two properties matter and neither is
    /// obvious: the commented template survives a write (a typed round-trip
    /// would throw every example line away), and a key added
    /// to a file that already holds `[providers.*]` tables reads back as a
    /// document key rather than as a member of the last table.
    #[test]
    fn set_global_key_preserves_comments_and_stays_out_of_provider_tables() {
        with_temp_home(|_| {
            let path = ensure_global_config().expect("ensure");
            std::fs::write(&path, "# keep me\n[providers.openai]\napi_key = \"sk-x\"\n").unwrap();

            set_global_key("wave", Some(toml_edit::value("🍌"))).expect("set");
            let raw = std::fs::read_to_string(&path).unwrap();
            assert!(
                raw.contains("# keep me"),
                "comment survives the write: {raw}"
            );
            assert!(raw.contains("sk-x"), "provider survives the write: {raw}");
            assert_eq!(
                wave_glyph().as_deref(),
                Some("🍌"),
                "key must parse as a document key, not a provider field: {raw}"
            );
            assert_eq!(global_value("wave").as_deref(), Some("🍌"));

            set_global_key("wave", None).expect("unset");
            assert_eq!(global_value("wave"), None, "None removes the key");
            assert_eq!(
                wave_glyph().as_deref(),
                Some(WAVE_DEFAULT),
                "a removed key falls back to the default, not to off"
            );
            let raw = std::fs::read_to_string(&path).unwrap();
            assert!(raw.contains("sk-x"), "unset leaves the rest alone: {raw}");
        });
    }

    /// A first toggle on a machine with no config must land in a real file
    /// rather than error, and that file should be the documented template.
    #[test]
    fn set_global_key_scaffolds_a_missing_config() {
        with_temp_home(|home| {
            let path = home.join(".jan").join("config.toml");
            assert!(!path.exists(), "starting from no config");

            set_global_key("wave", Some(toml_edit::value("~"))).expect("set");
            let raw = std::fs::read_to_string(&path).unwrap();
            assert!(raw.contains("Flint Agent global provider config"), "{raw}");
            assert_eq!(wave_glyph().as_deref(), Some("~"));
        });
    }

    #[test]
    fn effort_and_thinking_budget_are_read_from_the_toml_keys() {
        with_temp_home(|_| {
            assert_eq!(thinking_settings(), (None, None), "missing file");
            set_global_key("effort", Some(toml_edit::value("low"))).expect("set");
            set_global_key("thinking_budget", Some(toml_edit::value(2000))).expect("set");
            assert_eq!(thinking_settings(), (Some("low".into()), Some(2000)));
            // A project's own goes first, each for itself.
            let project = tempfile::tempdir().unwrap();
            let set_there = crate::core::agent::project::thinking_settings;
            assert_eq!(set_there(Some(project.path())), (Some("low".into()), Some(2000)));
            std::fs::create_dir_all(project.path().join(".jan/agent")).unwrap();
            std::fs::write(project.path().join(".jan/agent/agent.toml"), "[agent]\neffort = \"high\"\n").unwrap();
            assert_eq!(set_there(Some(project.path())), (Some("high".into()), Some(2000)));
        });
    }

    #[test]
    fn stream_reasoning_default_on_and_read_from_the_toml_key() {
        with_temp_home(|_| {
            assert!(stream_reasoning_enabled(), "missing file -> streaming on");
            let path = ensure_global_config().expect("ensure");
            assert!(
                stream_reasoning_enabled(),
                "scaffolded file -> streaming on"
            );

            std::fs::write(&path, "stream_reasoning = false\n").unwrap();
            assert!(!stream_reasoning_enabled());
            std::fs::write(&path, "stream_reasoning = true\n").unwrap();
            assert!(stream_reasoning_enabled());

            std::fs::write(&path, "not valid toml [[[").unwrap();
            assert!(
                stream_reasoning_enabled(),
                "an unreadable config keeps the default"
            );
        });
    }

    #[test]
    fn theme_defaults_unset_and_reads_the_toml_key() {
        with_temp_home(|_| {
            assert_eq!(theme_setting(), None, "missing file -> auto (unset)");
            let path = ensure_global_config().expect("ensure");
            assert_eq!(theme_setting(), None, "scaffolded file only comments it");

            std::fs::write(&path, "theme = \"light\"\n").unwrap();
            assert_eq!(theme_setting().as_deref(), Some("light"));
            std::fs::write(&path, "theme = \"dark\"\n").unwrap();
            assert_eq!(theme_setting().as_deref(), Some("dark"));

            std::fs::write(&path, "not valid toml [[[").unwrap();
            assert_eq!(theme_setting(), None, "an unreadable config reads as auto");
        });
    }

    #[test]
    fn bell_is_unset_by_default_and_reads_its_key() {
        with_temp_home(|home| {
            assert_eq!(bell_setting(), None, "missing file");
            let path = home.join(".jan").join("config.toml");
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "bell = \"always\"\n").unwrap();
            assert_eq!(bell_setting().as_deref(), Some("always"));
            std::fs::write(&path, "bell = [").unwrap();
            assert_eq!(bell_setting(), None, "fails open to the default");
        });
    }

    #[test]
    fn ask_timeout_defaults_off_and_treats_zero_as_unset() {
        with_temp_home(|_| {
            assert_eq!(ask_timeout(), None, "missing file -> wait forever");
            let path = ensure_global_config().expect("ensure");
            assert_eq!(ask_timeout(), None, "scaffolded file -> wait forever");

            std::fs::write(&path, "ask_timeout_secs = 0\n").unwrap();
            assert_eq!(ask_timeout(), None, "0 is the disabling value, not 0s");
            std::fs::write(&path, "ask_timeout_secs = 30\n").unwrap();
            assert_eq!(ask_timeout(), Some(std::time::Duration::from_secs(30)));

            std::fs::write(&path, "not valid toml [[[").unwrap();
            assert_eq!(ask_timeout(), None, "an unreadable config waits forever");
        });
    }

    #[test]
    fn ensure_scaffolds_and_is_idempotent() {
        with_temp_home(|home| {
            let path = ensure_global_config().expect("ensure");
            assert_eq!(path, home.join(".jan").join("config.toml"));
            assert!(path.exists());

            std::fs::write(&path, "[providers.openai]\napi_key = \"sk-x\"\n").unwrap();
            ensure_global_config().expect("ensure again");
            let raw = std::fs::read_to_string(&path).unwrap();
            assert!(raw.contains("sk-x"), "must not clobber existing file");
        });
    }

    #[test]
    fn loads_providers_from_config() {
        with_temp_home(|_| {
            ensure_global_config().expect("ensure");
            let path = global_config_path().unwrap();
            std::fs::write(
                &path,
                r#"[providers.openai]
api_key = "sk-abc"
base_url = "https://api.openai.com/v1"
models = ["gpt-4o"]
"#,
            )
            .unwrap();

            let configs = load_global_config().expect("load");
            let openai = configs.get("openai").expect("openai present");
            assert_eq!(openai.api_key.as_deref(), Some("sk-abc"));
            assert_eq!(
                openai.base_url.as_deref(),
                Some("https://api.openai.com/v1")
            );
            assert_eq!(openai.models, vec!["gpt-4o".to_string()]);
        });
    }

    #[test]
    fn malformed_file_errors() {
        with_temp_home(|_| {
            let path = ensure_global_config().expect("ensure");
            std::fs::write(&path, "not valid toml [[[").unwrap();
            assert!(load_global_config().is_err());
        });
    }

    #[test]
    fn set_provider_creates_and_roundtrips() {
        with_temp_home(|_| {
            set_provider(
                "openai",
                ProviderUpdate {
                    api_key: Some("sk-1".into()),
                    clear_api_key: false,
                    base_url: Some("https://api.openai.com/v1".into()),
                    models: Some(vec!["gpt-4o".into()]),
                    api_type: None,
                    ..Default::default()
                },
            )
            .expect("set");
            let configs = load_global_config().expect("load");
            let openai = configs.get("openai").expect("present");
            assert_eq!(openai.api_key.as_deref(), Some("sk-1"));
            assert_eq!(
                openai.base_url.as_deref(),
                Some("https://api.openai.com/v1")
            );
            assert_eq!(openai.models, vec!["gpt-4o".to_string()]);
        });
    }

    /// Jozkah/jan#36: config.toml is replaced through a temp file and a rename,
    /// never truncated in place, so a crash mid-write cannot leave a partial
    /// file that fails to parse. A handle opened before the write still reads
    /// the old bytes, and no temp file is left in `~/.jan`.
    #[test]
    fn set_provider_replaces_config_toml_atomically() {
        with_temp_home(|_| {
            let path = ensure_global_config().expect("ensure");
            let original = std::fs::read_to_string(&path).unwrap();
            let mut before = std::fs::File::open(&path).unwrap();
            set_provider(
                "openai",
                ProviderUpdate {
                    api_key: Some("sk-1".into()),
                    ..Default::default()
                },
            )
            .expect("set");
            let mut old = String::new();
            std::io::Read::read_to_string(&mut before, &mut old).unwrap();
            assert_eq!(old, original, "config.toml was truncated in place");
            drop(before);
            let dir = path.parent().unwrap();
            let stray: Vec<_> = std::fs::read_dir(dir)
                .unwrap()
                .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
                .filter(|n| n.contains(".tmp-"))
                .collect();
            assert!(stray.is_empty(), "temp files left behind: {stray:?}");
            assert!(load_global_config().expect("load").contains_key("openai"));
        });
    }

    #[test]
    fn set_provider_merges_without_clobbering_other_fields_or_providers() {
        with_temp_home(|_| {
            set_provider(
                "openai",
                ProviderUpdate {
                    api_key: Some("sk-1".into()),
                    clear_api_key: false,
                    base_url: Some("https://a".into()),
                    models: Some(vec!["gpt-4o".into()]),
                    api_type: None,
                    ..Default::default()
                },
            )
            .unwrap();
            set_provider(
                "anthropic",
                ProviderUpdate {
                    api_key: Some("sk-ant".into()),
                    ..Default::default()
                },
            )
            .unwrap();
            // Update only the openai key; base_url + models must survive.
            set_provider(
                "openai",
                ProviderUpdate {
                    api_key: Some("sk-2".into()),
                    ..Default::default()
                },
            )
            .unwrap();

            let configs = load_global_config().expect("load");
            let openai = configs.get("openai").unwrap();
            assert_eq!(openai.api_key.as_deref(), Some("sk-2"));
            assert_eq!(openai.base_url.as_deref(), Some("https://a"));
            assert_eq!(openai.models, vec!["gpt-4o".to_string()]);
            assert_eq!(
                configs.get("anthropic").unwrap().api_key.as_deref(),
                Some("sk-ant")
            );
        });
    }

    /// `Some("")` for the api key clears the stored one (a local endpoint
    /// that dropped auth), while `None` still merges (key kept).
    #[test]
    fn set_provider_empty_key_clears_none_keeps() {
        with_temp_home(|_| {
            set_provider(
                "local",
                ProviderUpdate {
                    api_key: Some("sk-1".into()),
                    base_url: Some("http://127.0.0.1:1234/v1".into()),
                    ..Default::default()
                },
            )
            .unwrap();
            set_provider("local", ProviderUpdate::default()).unwrap();
            assert_eq!(
                load_global_config()
                    .unwrap()
                    .get("local")
                    .unwrap()
                    .api_key
                    .as_deref(),
                Some("sk-1"),
                "None merges: key kept"
            );
            set_provider(
                "local",
                ProviderUpdate {
                    api_key: Some(String::new()),
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(
                load_global_config().unwrap().get("local").unwrap().api_key,
                None,
                "explicit empty key clears"
            );
        });
    }

    #[test]
    fn set_provider_rejects_empty_name() {
        with_temp_home(|_| {
            assert!(set_provider("  ", ProviderUpdate::default()).is_err());
        });
    }

    #[test]
    fn default_model_none_when_empty() {
        with_temp_home(|_| {
            assert_eq!(default_model().expect("default"), None);
        });
    }

    #[test]
    fn default_model_derives_from_first_provider_model() {
        with_temp_home(|_| {
            set_provider(
                "openai",
                ProviderUpdate {
                    models: Some(vec!["gpt-4o".into()]),
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(default_model().expect("default").as_deref(), Some("gpt-4o"));
        });
    }

    #[test]
    fn default_model_prefers_explicit_key() {
        with_temp_home(|_| {
            let path = global_config_path().unwrap();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(
                &path,
                "default_model = \"claude-sonnet-5\"\n[providers.openai]\nmodels = [\"gpt-4o\"]\n",
            )
            .unwrap();
            assert_eq!(
                default_model().expect("default").as_deref(),
                Some("claude-sonnet-5")
            );
        });
    }

    #[test]
    fn default_model_derivation_is_deterministic_by_provider_name() {
        with_temp_home(|_| {
            set_provider(
                "zeta",
                ProviderUpdate {
                    models: Some(vec!["z-model".into()]),
                    ..Default::default()
                },
            )
            .unwrap();
            set_provider(
                "alpha",
                ProviderUpdate {
                    models: Some(vec!["a-model".into()]),
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(
                default_model().expect("default").as_deref(),
                Some("a-model")
            );
        });
    }

    #[test]
    fn set_provider_preserves_default_model_key() {
        with_temp_home(|_| {
            let path = global_config_path().unwrap();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(&path, "default_model = \"m1\"\n").unwrap();
            set_provider(
                "openai",
                ProviderUpdate {
                    api_key: Some("sk".into()),
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(default_model().expect("default").as_deref(), Some("m1"));
        });
    }

    #[test]
    fn default_model_is_set_once_and_never_overwritten() {
        with_temp_home(|_| {
            assert!(set_default_model_if_unset("m1").expect("set"));
            assert_eq!(default_model().expect("read").as_deref(), Some("m1"));
            assert!(!set_default_model_if_unset("m2").expect("set again"));
            assert_eq!(default_model().expect("read").as_deref(), Some("m1"));
        });
    }

    #[test]
    fn default_model_set_keeps_existing_providers_and_rejects_blank() {
        with_temp_home(|_| {
            set_provider(
                "tokamak",
                ProviderUpdate {
                    api_key: Some("tk".into()),
                    ..Default::default()
                },
            )
            .unwrap();
            assert!(!set_default_model_if_unset("  ").expect("blank"));
            assert!(set_default_model_if_unset("m1").expect("set"));
            let configs = load_global_config().expect("load");
            assert_eq!(
                configs.get("tokamak").unwrap().api_key.as_deref(),
                Some("tk")
            );
        });
    }

    #[test]
    fn remove_provider_reports_presence() {
        with_temp_home(|_| {
            set_provider(
                "openai",
                ProviderUpdate {
                    api_key: Some("sk-1".into()),
                    ..Default::default()
                },
            )
            .unwrap();
            assert!(remove_provider("openai").expect("remove"));
            assert!(!remove_provider("openai").expect("remove again"));
            assert!(!load_global_config().unwrap().contains_key("openai"));
        });
    }

    #[test]
    fn set_provider_keeps_unknown_top_level_and_provider_keys() {
        with_temp_home(|_| {
            let path = global_config_path().unwrap();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(
                &path,
                "future_flag = true\ndefault_model = \"m1\"\n\n[providers.groq]\napi_key = \"gk\"\nfuture_field = \"x\"\n",
            )
            .unwrap();
            set_provider(
                "groq",
                ProviderUpdate {
                    base_url: Some("https://groq".into()),
                    ..Default::default()
                },
            )
            .unwrap();
            set_provider(
                "openai",
                ProviderUpdate {
                    api_key: Some("sk".into()),
                    ..Default::default()
                },
            )
            .unwrap();
            let body = std::fs::read_to_string(&path).unwrap();
            let doc = body.parse::<toml_edit::DocumentMut>().unwrap();
            assert_eq!(doc["future_flag"].as_bool(), Some(true));
            assert_eq!(doc["default_model"].as_str(), Some("m1"));
            assert_eq!(doc["providers"]["groq"]["future_field"].as_str(), Some("x"));
            assert_eq!(doc["providers"]["groq"]["api_key"].as_str(), Some("gk"));
            assert_eq!(doc["providers"]["groq"]["base_url"].as_str(), Some("https://groq"));
            assert_eq!(doc["providers"]["openai"]["api_key"].as_str(), Some("sk"));
        });
    }

    #[test]
    fn set_provider_keeps_comments() {
        with_temp_home(|_| {
            let path = ensure_global_config().unwrap();
            set_provider(
                "openai",
                ProviderUpdate {
                    api_key: Some("sk".into()),
                    ..Default::default()
                },
            )
            .unwrap();
            assert!(set_default_model_if_unset("m1").unwrap());
            let body = std::fs::read_to_string(&path).unwrap();
            assert!(body.contains("# advisor_model"), "scaffold comments were dropped: {body}");
            assert!(body.contains("# [providers.my-provider]"), "{body}");
            assert!(load_global_config().unwrap().contains_key("openai"));
        });
    }

    #[test]
    fn remove_provider_preserves_others() {
        with_temp_home(|_| {
            let path = global_config_path().unwrap();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            std::fs::write(
                &path,
                "# keep me\nfuture_flag = 1\n\n[providers.a]\napi_key = \"ka\"\n\n[providers.b]\napi_key = \"kb\"\nextra = \"e\"\n",
            )
            .unwrap();
            assert!(remove_provider("a").unwrap());
            let body = std::fs::read_to_string(&path).unwrap();
            assert!(body.contains("# keep me") && body.contains("future_flag"), "{body}");
            let configs = load_global_config().unwrap();
            assert!(!configs.contains_key("a"));
            assert_eq!(configs.get("b").unwrap().api_key.as_deref(), Some("kb"));
            assert!(body.contains("extra"), "{body}");
        });
    }

    #[test]
    fn set_provider_rejects_a_base_url_that_is_not_http() {
        with_temp_home(|_| {
            for bad in ["not a url", "ftp://example.com", "api.openai.com/v1", "http://"] {
                let err = set_provider(
                    "bad",
                    ProviderUpdate { base_url: Some(bad.into()), ..Default::default() },
                )
                .unwrap_err();
                assert!(err.contains("invalid base URL"), "{bad}: {err}");
            }
            assert!(load_global_config().unwrap().is_empty(), "nothing was stored");
            for ok in ["https://api.openai.com/v1", "http://localhost:1337/v1", ""] {
                set_provider("good", ProviderUpdate { base_url: Some(ok.into()), ..Default::default() })
                    .unwrap_or_else(|e| panic!("{ok}: {e}"));
            }
        });
    }

    #[test]
    fn a_non_utf8_config_is_reported_and_never_overwritten() {
        with_temp_home(|_| {
            let path = global_config_path().unwrap();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let junk: Vec<u8> = vec![0xff, 0xfe, 0x00, 0x9c, 0x80, 0xc3, 0x28];
            std::fs::write(&path, &junk).unwrap();
            assert!(read_config_text(&path).unwrap_err().contains(&path.display().to_string()));
            assert!(load_global_config().unwrap().is_empty());
            assert!(load_raw().is_err());
            assert!(set_provider("openai", ProviderUpdate { api_key: Some("sk".into()), ..Default::default() }).is_err());
            assert_eq!(std::fs::read(&path).unwrap(), junk, "the damaged file was overwritten");
        });
    }

    #[test]
    fn a_rewrite_keeps_the_previous_file_as_a_bak() {
        with_temp_home(|_| {
            let path = global_config_path().unwrap();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let before = "default_model = \"m1\"
";
            std::fs::write(&path, before).unwrap();
            set_provider("openai", ProviderUpdate { api_key: Some("sk".into()), ..Default::default() }).unwrap();
            let bak = path.with_file_name("config.toml.bak");
            assert_eq!(std::fs::read_to_string(bak).unwrap(), before);
        });
    }

    #[test]
    fn corrupt_file_is_backed_up_not_overwritten() {
        with_temp_home(|_| {
            let path = global_config_path().unwrap();
            std::fs::create_dir_all(path.parent().unwrap()).unwrap();
            let junk = "[providers.groq\napi_key = \"gk\" [[[";
            std::fs::write(&path, junk).unwrap();
            let err = set_provider(
                "openai",
                ProviderUpdate {
                    api_key: Some("sk".into()),
                    ..Default::default()
                },
            )
            .unwrap_err();
            assert!(err.contains("Failed to parse"), "{err}");
            assert!(set_default_model_if_unset("m1").is_err());
            assert_eq!(std::fs::read_to_string(&path).unwrap(), junk, "the unparseable file was overwritten");
        });
    }
}
