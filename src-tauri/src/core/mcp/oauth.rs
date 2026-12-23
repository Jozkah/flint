//! OAuth 2.1 (PKCE + dynamic client registration) for remote MCP servers.
//!
//! Tauri-free on purpose: the CLI drives this today (`core::cli::mcp` for the
//! transport, `core::cli::tui` for the `/mcp` screen) and the desktop
//! activation stack is expected to adopt it unchanged.
//!
//! `rmcp`'s `auth` feature owns the protocol -- metadata discovery, PKCE, the
//! token exchange and the `AuthClient` wrapper that injects the bearer token
//! into either transport. What lives here is everything around it that rmcp
//! leaves to the caller: a persistent token store keyed by server name, the
//! loopback listener that receives the redirect, and absolute expiry tracking.
//!
//! `StoredCredentials` stamps `expires_at` at exchange time, so a token's age is
//! known however long ago Flint last ran: `authorized_client` refreshes against
//! the clock when it connects, and a refresher refreshes a live connection's
//! token ahead of its expiry for as long as that connection exists (AH-134).
//!
//! `rmcp` also refreshes on its own: when a request finds the token about to
//! expire (the machine slept past the refresher) and when the server answers a
//! live token with 401. A provider that rotates refresh tokens retires the old
//! one each time, so a live connection's credential store is `LiveCredentials`,
//! which writes every refresh to the secret store. With rmcp's own in-memory
//! store the new token was lost and the next start needed a new sign-in
//! (janhq/jan#9755).
//!
//! Tokens live in the OS secret store (`provider_secrets`: the keyring, or its
//! encrypted file when the keyring is unavailable), keyed by data folder and
//! server name. Earlier builds kept them in plaintext in `mcp_oauth.json`; a
//! record found there is moved into the store the first time it is read.

use std::collections::BTreeMap;
use std::net::{Ipv4Addr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::{Arc, Weak};
use std::time::{Duration, SystemTime, UNIX_EPOCH};

use rmcp::transport::auth::{
    AuthClient, AuthError, AuthorizationManager, AuthorizationRequest, CredentialRefreshGuard,
    CredentialStore, OAuthState, OAuthTokenResponse, StoredCredentials as RmcpCredentials,
};
use tauri_plugin_agent_tools::harness_error::{ErrorKind, HarnessError, Stage};

use crate::core::server::provider_secrets;
use serde::{Deserialize, Serialize};
use serde_json::Value;

/// Where earlier builds kept tokens, in plaintext, next to `mcp_config.json`.
/// Read only to migrate: a record found here is moved into the secret store and
/// removed, and the file is deleted once it holds nothing.
const STORE_FILE: &str = "mcp_oauth.json";

/// How often a waiting refresher checks that its connection still exists, so a
/// dropped connection's refresher ends within this long rather than sleeping
/// until the token's expiry.
const REFRESH_POLL: Duration = Duration::from_secs(2);

/// How long the loopback listener waits for the browser redirect before giving
/// up, so an abandoned sign-in cannot pin a port for the rest of the session.
const CALLBACK_TIMEOUT: Duration = Duration::from_secs(300);

/// Refresh this long before the token actually expires, so a turn that starts
/// just under the wire does not fail mid-request.
const EXPIRY_SKEW: Duration = Duration::from_secs(60);

/// Client name sent during dynamic registration; what the user sees on the
/// provider's consent screen.
const CLIENT_NAME: &str = "Flint";

/// Marker the desktop's `activate_mcp_server` prefixes onto an error the user
/// fixes by signing in, so the settings UI can offer an `Authenticate` button
/// instead of showing a transport error nobody can act on.
///
/// A prefix rather than a typed error because the Tauri command boundary
/// serializes failures as strings; the CLI has `ConnectError::NeedsAuth` for the
/// same distinction and does not need this.
/// Stripped back off on the frontend by `useMcpAuth`'s `needsAuthDetail`; there
/// is deliberately no Rust splitter, since nothing on this side consumes it.
pub const NEEDS_AUTH_PREFIX: &str = "NEEDS_AUTH: ";

/// Tokens for one server, as persisted. `client_id` is part of the record
/// because a dynamically registered client is per-installation: refreshing
/// needs the same id the code was issued to.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct StoredCredentials {
    pub client_id: String,
    pub tokens: OAuthTokenResponse,
    /// Unix seconds at which `tokens`' access token stops being valid. `None`
    /// when the provider returned no `expires_in`, which means "until refused".
    pub expires_at: Option<u64>,
    /// The MCP url these tokens were issued for. Editing a server's url points
    /// it at a different resource, so credentials for the old one are stale.
    pub resource: String,
    /// The scopes the consent request asked for (AH-135): the server's
    /// declared `oauth.scopes` at the time. Empty for tokens from before scopes
    /// were declared, which is also what "none declared" means.
    #[serde(default)]
    pub requested_scopes: Vec<String>,
    /// The scopes the provider granted. Never wider than `requested_scopes`:
    /// a grant that is wider is refused before it is stored.
    #[serde(default)]
    pub granted_scopes: Vec<String>,
}

impl StoredCredentials {
    fn from_exchange(client_id: String, tokens: OAuthTokenResponse, resource: String) -> Self {
        let expires_at = expires_at_from(&tokens);
        Self {
            client_id,
            tokens,
            expires_at,
            resource,
            requested_scopes: Vec::new(),
            granted_scopes: Vec::new(),
        }
    }

    fn with_scopes(mut self, requested: Vec<String>, granted: Vec<String>) -> Self {
        self.requested_scopes = requested;
        self.granted_scopes = granted;
        self
    }

    /// Whether the access token is past `expires_at` (minus the refresh skew).
    /// A record with no expiry never reports expired.
    pub fn is_expired(&self) -> bool {
        let Some(at) = self.expires_at else {
            return false;
        };
        now_secs() + EXPIRY_SKEW.as_secs() >= at
    }

    fn has_refresh_token(&self) -> bool {
        use oauth2::TokenResponse;
        self.tokens.refresh_token().is_some()
    }
}

fn expires_at_from(tokens: &OAuthTokenResponse) -> Option<u64> {
    use oauth2::TokenResponse;
    tokens.expires_in().map(|d| now_secs() + d.as_secs())
}

fn now_secs() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_secs())
        .unwrap_or(0)
}

/// Tokens from a refresh, keeping the refresh token they replaced when the
/// provider did not send a new one. RFC 6749 section 6 lets a provider keep the
/// refresh token it issued; dropping it would make the next refresh impossible
/// and send the user back through the browser for no reason. `true` when the
/// previous one was carried over.
fn keep_refresh_token(mut tokens: OAuthTokenResponse, previous: &OAuthTokenResponse) -> (OAuthTokenResponse, bool) {
    use oauth2::TokenResponse;
    if tokens.refresh_token().is_none() {
        if let Some(old) = previous.refresh_token() {
            tokens.set_refresh_token(Some(old.clone()));
            return (tokens, true);
        }
    }
    (tokens, false)
}

/// An authorization manager holding `tokens`, discovered against `url`.
/// The scopes a server's configuration declares for OAuth (AH-135):
/// `"oauth": { "scopes": ["read", "write"] }` in its `mcp_config.json` entry.
///
/// These are what a consent request asks for and the most a stored token may
/// carry. Sorted and de-duplicated, so two spellings of the same list compare
/// equal. Refused, by kind, when the entry cannot be read as a list of RFC 6749
/// scope tokens, or names an `oauth` setting Flint does not read -- a typo there
/// must not quietly mean "no scopes".
pub fn declared_scopes(config: &Value) -> Result<Vec<String>, HarnessError> {
    let refuse = |message: String| HarnessError::new(ErrorKind::InvalidInput, message).at(Stage::Startup);
    let Some(oauth) = config.get("oauth") else {
        return Ok(Vec::new());
    };
    let settings = oauth
        .as_object()
        .ok_or_else(|| refuse("'oauth' must be an object such as {\"scopes\": [\"read\"]}".to_string()))?;
    if let Some(unknown) = settings.keys().find(|k| k.as_str() != "scopes") {
        return Err(refuse(format!("'oauth.{unknown}' is not a setting Flint reads (only 'scopes' is)")));
    }
    let Some(list) = settings.get("scopes") else {
        return Ok(Vec::new());
    };
    let items = list
        .as_array()
        .ok_or_else(|| refuse("'oauth.scopes' must be a list of strings".to_string()))?;
    let mut scopes = Vec::with_capacity(items.len());
    for item in items {
        let scope = item
            .as_str()
            .ok_or_else(|| refuse("'oauth.scopes' must be a list of strings".to_string()))?;
        if !is_scope_token(scope) {
            return Err(refuse(format!("{scope:?} is not a valid OAuth scope")));
        }
        scopes.push(scope.to_string());
    }
    Ok(normalized(scopes))
}

/// RFC 6749 section 3.3: `scope-token = 1*( %x21 / %x23-5B / %x5D-7E )`. No
/// spaces (they separate scopes), no quotes, no backslashes, nothing outside
/// printable ASCII.
fn is_scope_token(scope: &str) -> bool {
    !scope.is_empty()
        && scope
            .chars()
            .all(|c| c == '\x21' || ('\x23'..='\x5b').contains(&c) || ('\x5d'..='\x7e').contains(&c))
}

fn normalized(scopes: impl IntoIterator<Item = String>) -> Vec<String> {
    let mut scopes: Vec<String> = scopes.into_iter().collect();
    scopes.sort();
    scopes.dedup();
    scopes
}

/// What a token response says was granted. RFC 6749 section 5.1: a response
/// without `scope` grants what was asked for, so `fallback` is the request.
fn granted_scopes(tokens: &OAuthTokenResponse, fallback: &[String]) -> Vec<String> {
    use oauth2::TokenResponse;
    match tokens.scopes() {
        Some(list) => normalized(list.iter().map(|s| s.as_str().to_string())),
        None => fallback.to_vec(),
    }
}

/// Refuse a grant carrying any scope that was not asked for. A provider that
/// widens a grant is handing out authority nobody consented to on Flint's side,
/// so the token is not kept rather than kept and trusted.
fn check_grant(name: &str, allowed: &[String], granted: &[String]) -> Result<(), HarnessError> {
    let extra: Vec<&str> = granted
        .iter()
        .filter(|scope| !allowed.contains(scope))
        .map(String::as_str)
        .collect();
    if extra.is_empty() {
        return Ok(());
    }
    Err(HarnessError::new(
        ErrorKind::PermissionDenied,
        format!(
            "the provider for '{name}' granted scopes that were not asked for ({}); the token was not kept",
            extra.join(" ")
        ),
    )
    .at(Stage::Startup))
}

async fn manager_for(
    name: &str,
    url: &str,
    base: &reqwest13::Client,
    client_id: &str,
    tokens: OAuthTokenResponse,
) -> Result<AuthorizationManager, HarnessError> {
    let auth = |message: String| HarnessError::new(ErrorKind::Authentication, message).at(Stage::Startup);
    let mut state = OAuthState::new(url.to_string(), Some(base.clone()))
        .await
        .map_err(|e| {
            HarnessError::new(ErrorKind::Transport, format!("could not prepare OAuth for '{name}': {e}"))
                .at(Stage::Startup)
        })?;
    state
        .set_credentials(client_id, tokens)
        .await
        .map_err(|e| auth(format!("stored credentials for '{name}' are unusable: {e}")))?;
    state
        .into_authorization_manager()
        .ok_or_else(|| auth(format!("OAuth for '{name}' did not reach an authorized state")))
}

/// What the `/mcp` screen reports on its `Auth:` line.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum AuthStatus {
    /// A stdio server: the transport is a pipe, there is nothing to authorize.
    NotApplicable,
    /// The user configured an `Authorization` header by hand. OAuth would fight
    /// with it, so it is never attempted and never reported as missing.
    StaticHeader,
    /// Tokens on disk, still valid, carrying `granted`.
    Authenticated {
        expires_at: Option<u64>,
        granted: Vec<String>,
    },
    /// Tokens on disk but past their expiry. Renewable without the browser when
    /// a refresh token came with them.
    Expired {
        renewable: bool,
        expires_at: Option<u64>,
        granted: Vec<String>,
    },
    /// Tokens on disk whose scopes are not the ones the configuration now
    /// declares (AH-135). Not used until the server is authorized again: a
    /// token asked for under other scopes is not what the user configured.
    ScopeMismatch {
        declared: Vec<String>,
        requested: Vec<String>,
        granted: Vec<String>,
    },
    /// The configuration's `oauth` entry cannot be read, so nothing is
    /// authorized until it is fixed.
    InvalidScopes { detail: String },
    /// Tokens on disk, issued for a different url than the server now points at.
    StaleResource,
    /// Nothing stored. Whether that is a problem is up to the server.
    Unauthenticated,
}

/// Read the `Auth:` state for one configured server without touching the
/// network. `config` is the raw `mcp_config.json` entry.
pub fn status(data_folder: &Path, name: &str, config: &Value) -> AuthStatus {
    let transport = config
        .get("type")
        .and_then(Value::as_str)
        .unwrap_or("stdio");
    if transport == "stdio" {
        return AuthStatus::NotApplicable;
    }
    if has_static_authorization(config) {
        return AuthStatus::StaticHeader;
    }
    let declared = match declared_scopes(config) {
        Ok(declared) => declared,
        Err(e) => {
            return AuthStatus::InvalidScopes {
                detail: e.message().to_string(),
            }
        }
    };
    let Some(stored) = load(data_folder, name) else {
        return AuthStatus::Unauthenticated;
    };
    let url = config.get("url").and_then(Value::as_str).unwrap_or("");
    if !url.is_empty() && stored.resource != url {
        return AuthStatus::StaleResource;
    }
    if !scopes_match(&declared, &stored) {
        return AuthStatus::ScopeMismatch {
            declared,
            requested: stored.requested_scopes,
            granted: stored.granted_scopes,
        };
    }
    if stored.is_expired() {
        return AuthStatus::Expired {
            renewable: stored.has_refresh_token(),
            expires_at: stored.expires_at,
            granted: stored.granted_scopes,
        };
    }
    AuthStatus::Authenticated {
        expires_at: stored.expires_at,
        granted: stored.granted_scopes,
    }
}

/// Whether stored credentials may be used under the declared scopes: they were
/// asked for under exactly those, and carry nothing beyond them.
fn scopes_match(declared: &[String], stored: &StoredCredentials) -> bool {
    normalized(stored.requested_scopes.clone()) == declared
        && stored.granted_scopes.iter().all(|scope| declared.contains(scope))
}

/// [`status`] with what the configuration declares, for the wire.
pub fn status_info(data_folder: &Path, name: &str, config: &Value) -> AuthStatusInfo {
    let mut info: AuthStatusInfo = status(data_folder, name, config).into();
    info.declared_scopes = declared_scopes(config).unwrap_or_default();
    if let Some(stored) = load(data_folder, name) {
        if info.requested_scopes.is_empty() {
            info.requested_scopes = stored.requested_scopes;
        }
    }
    info
}

/// `AuthStatus` flattened for the wire, so the settings UI can render a badge
/// and decide which buttons to offer without re-deriving any of it.
///
/// A tagged struct rather than the enum itself: `state` is a stable string the
/// frontend switches on, and adding a variant here cannot silently change the
/// shape of an existing one.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthStatusInfo {
    /// One of `notApplicable`, `staticHeader`, `authenticated`, `expired`,
    /// `staleResource`, `scopeMismatch`, `invalidScopes`, `unauthenticated`.
    pub state: &'static str,
    /// Whether an interactive sign-in is possible and would mean something.
    pub can_authenticate: bool,
    /// Whether there are stored tokens to forget.
    pub has_credentials: bool,
    /// Whether a stored refresh token can renew this without the browser. Only
    /// meaningful for `expired`; false everywhere else.
    pub renewable: bool,
    /// Unix seconds the access token expires at, when known.
    pub expires_at: Option<u64>,
    /// What the configuration declares (AH-135): what a sign-in will ask for.
    pub declared_scopes: Vec<String>,
    /// What the stored token was asked for under.
    pub requested_scopes: Vec<String>,
    /// What the provider granted the stored token.
    pub granted_scopes: Vec<String>,
    /// Why the state is what it is, when that is not obvious from the state.
    pub detail: Option<String>,
}

impl From<AuthStatus> for AuthStatusInfo {
    fn from(status: AuthStatus) -> Self {
        let mut requested_scopes = Vec::new();
        let mut granted_scopes = Vec::new();
        let mut detail = None;
        let (state, can_authenticate, has_credentials, renewable, expires_at) = match status {
            AuthStatus::NotApplicable => ("notApplicable", false, false, false, None),
            AuthStatus::StaticHeader => ("staticHeader", false, false, false, None),
            AuthStatus::Authenticated { expires_at, granted } => {
                granted_scopes = granted;
                ("authenticated", true, true, false, expires_at)
            }
            AuthStatus::Expired {
                renewable,
                expires_at,
                granted,
            } => {
                granted_scopes = granted;
                ("expired", true, true, renewable, expires_at)
            }
            AuthStatus::StaleResource => ("staleResource", true, true, false, None),
            AuthStatus::ScopeMismatch {
                declared,
                requested,
                granted,
            } => {
                detail = Some(format!(
                    "the stored token was asked for [{}] but the configuration declares [{}]",
                    requested.join(" "),
                    declared.join(" ")
                ));
                requested_scopes = requested;
                granted_scopes = granted;
                ("scopeMismatch", true, true, false, None)
            }
            AuthStatus::InvalidScopes { detail: why } => {
                detail = Some(why);
                ("invalidScopes", false, false, false, None)
            }
            AuthStatus::Unauthenticated => ("unauthenticated", true, false, false, None),
        };
        Self {
            state,
            can_authenticate,
            has_credentials,
            renewable,
            expires_at,
            declared_scopes: Vec::new(),
            requested_scopes,
            granted_scopes,
            detail,
        }
    }
}

/// Whether the entry carries a hand-configured `Authorization` header. Matched
/// case-insensitively: header names are case-insensitive on the wire, and a
/// user who typed `authorization` still means the same thing.
pub fn has_static_authorization(config: &Value) -> bool {
    config
        .get("headers")
        .and_then(Value::as_object)
        .is_some_and(|h| {
            h.iter().any(|(k, v)| {
                k.eq_ignore_ascii_case("authorization")
                    && v.as_str().is_some_and(|s| !s.trim().is_empty())
            })
        })
}

fn store_path(data_folder: &Path) -> PathBuf {
    data_folder.join(STORE_FILE)
}

fn read_legacy(data_folder: &Path) -> BTreeMap<String, StoredCredentials> {
    match std::fs::read_to_string(store_path(data_folder)) {
        Ok(s) if !s.trim().is_empty() => serde_json::from_str(&s).unwrap_or_default(),
        _ => BTreeMap::new(),
    }
}

/// Rewrite the legacy file without the records that have moved (tmp + rename,
/// owner-only on Unix), or delete it once nothing is left in it.
fn write_legacy(
    data_folder: &Path,
    store: &BTreeMap<String, StoredCredentials>,
) -> Result<(), String> {
    let path = store_path(data_folder);
    if store.is_empty() {
        return match std::fs::remove_file(&path) {
            Ok(()) => Ok(()),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(e) => Err(e.to_string()),
        };
    }
    let body = serde_json::to_string_pretty(store).map_err(|e| e.to_string())?;
    let tmp = path.with_extension("json.tmp");
    // Owner-only from the first byte: writing then chmod leaves the tokens
    // readable for a moment.
    {
        use std::io::Write;
        let mut options = std::fs::OpenOptions::new();
        options.write(true).create(true).truncate(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&tmp).map_err(|e| e.to_string())?;
        file.write_all(body.as_bytes()).map_err(|e| e.to_string())?;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        // A stale tmp left by an older build keeps its old mode otherwise.
        std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| e.to_string())?;
    }
    std::fs::rename(&tmp, &path).map_err(|e| e.to_string())
}

/// The secret-store record for one server in one data folder. The folder is
/// part of the key because the OS keyring belongs to the user, not to a Flint
/// profile: two profiles that each configure a server called `github` must not
/// read or overwrite each other's tokens.
fn secret_key(data_folder: &Path, name: &str) -> String {
    use sha2::{Digest, Sha256};
    let folder = std::fs::canonicalize(data_folder).unwrap_or_else(|_| data_folder.to_path_buf());
    let mut hasher = Sha256::new();
    hasher.update(folder.to_string_lossy().as_bytes());
    hasher.update([0u8]);
    hasher.update(name.as_bytes());
    let digest = format!("{:x}", hasher.finalize());
    format!("mcp-oauth:{}", &digest[..32])
}

fn store_err(name: &str, detail: impl std::fmt::Display) -> HarnessError {
    HarnessError::new(
        ErrorKind::Io,
        format!("could not keep the tokens for '{name}' in the secret store: {detail}"),
    )
    .at(Stage::Persistence)
}

/// Write one server's record to the secret store. The old record is removed
/// first: the keyring refuses values over its size limit, and the store then
/// writes the encrypted file instead, where a keyring copy left behind would be
/// read first and hand back the tokens this write replaced.
fn store_record(data_folder: &Path, name: &str, creds: &StoredCredentials) -> Result<(), HarnessError> {
    let body = serde_json::to_string(creds).map_err(|e| store_err(name, e))?;
    // Written over, never deleted first (Jozkah/jan#243): a store that fails
    // after a delete has lost the refresh token for good, and the user must
    // sign in again. `store_secret_record` replaces the record whole.
    let key = secret_key(data_folder, name);
    provider_secrets::store_secret_record(&key, &body).map_err(|e| store_err(name, e))
}

/// Move one server's plaintext record into the secret store. The plaintext
/// copy is removed only once the store holds it, so a store that cannot be
/// written leaves the credential where it was instead of losing it.
fn migrate_legacy(data_folder: &Path, name: &str) -> Option<StoredCredentials> {
    let mut legacy = read_legacy(data_folder);
    let creds = legacy.get(name)?.clone();
    match store_record(data_folder, name, &creds) {
        Ok(()) => {
            legacy.remove(name);
            if let Err(e) = write_legacy(data_folder, &legacy) {
                log::warn!("moved the tokens for '{name}' into the secret store but could not remove them from {STORE_FILE}: {e}");
            } else {
                log::info!("moved the tokens for '{name}' from {STORE_FILE} into the secret store");
            }
        }
        Err(e) => log::warn!("{e}; they stay in {STORE_FILE} until the store can be written"),
    }
    Some(creds)
}

pub fn load(data_folder: &Path, name: &str) -> Option<StoredCredentials> {
    if let Some(raw) = provider_secrets::load_secret_record(&secret_key(data_folder, name)) {
        match serde_json::from_str(&raw) {
            Ok(creds) => return Some(creds),
            Err(e) => log::warn!("the stored tokens for '{name}' could not be read ({e}); treating them as absent"),
        }
    }
    migrate_legacy(data_folder, name)
}

pub fn save(data_folder: &Path, name: &str, creds: &StoredCredentials) -> Result<(), String> {
    store_record(data_folder, name, creds).map_err(|e| e.to_string())?;
    // A plaintext copy from an earlier build must not outlive the one that
    // replaced it.
    let mut legacy = read_legacy(data_folder);
    if legacy.remove(name).is_some() {
        write_legacy(data_folder, &legacy)?;
    }
    Ok(())
}

/// Forget one server's tokens. `Ok(false)` when there were none, so the caller
/// can tell "cleared" from "nothing to clear" without a second read.
pub fn clear(data_folder: &Path, name: &str) -> Result<bool, String> {
    let key = secret_key(data_folder, name);
    let stored = provider_secrets::load_secret_record(&key).is_some();
    provider_secrets::delete_secret_record(&key)?;
    let mut legacy = read_legacy(data_folder);
    let plaintext = legacy.remove(name).is_some();
    if plaintext {
        write_legacy(data_folder, &legacy)?;
    }
    Ok(stored || plaintext)
}

/// The credential store of a live connection: what it sends is kept in memory,
/// and every refresh `rmcp` makes is checked against the grant and written to
/// the secret store.
struct LiveCredentials {
    data_folder: PathBuf,
    name: String,
    live: tokio::sync::RwLock<Live>,
}

struct Live {
    creds: StoredCredentials,
    /// The last refresh could not be written, so the stored record is older
    /// than `creds` and must not replace it.
    unsaved: bool,
}

impl LiveCredentials {
    /// Make `manager` keep its refreshes, starting from `creds`, the record it
    /// was built from.
    fn attach(manager: &mut AuthorizationManager, data_folder: &Path, name: &str, creds: StoredCredentials) {
        manager.set_credential_store(Self {
            data_folder: data_folder.to_path_buf(),
            name: name.to_string(),
            live: tokio::sync::RwLock::new(Live { creds, unsaved: false }),
        });
    }

    /// One lock per server and data folder, so two live connections in this
    /// process cannot both spend the same refresh token.
    fn refresh_lock(&self) -> Arc<tokio::sync::Mutex<()>> {
        static LOCKS: std::sync::Mutex<BTreeMap<String, Arc<tokio::sync::Mutex<()>>>> =
            std::sync::Mutex::new(BTreeMap::new());
        let mut locks = LOCKS.lock().unwrap_or_else(|p| p.into_inner());
        locks.entry(secret_key(&self.data_folder, &self.name)).or_default().clone()
    }

    /// The stored record, when it still belongs to this connection's grant.
    fn stored(&self, creds: &StoredCredentials) -> Option<StoredCredentials> {
        load(&self.data_folder, &self.name)
            .filter(|stored| same_grant(stored, &creds.client_id, &creds.resource, &creds.requested_scopes))
    }

    /// Whether a refreshed record may be written. Another grant's record is not
    /// ours to replace, and no record means the user signed out: a late refresh
    /// must not sign them back in. A store that only cannot be read just now (a
    /// locked keychain) looks the same, but its index still names the record,
    /// and signing out clears that. Dropping the rotated token there would leave
    /// the spent one for the next start.
    fn may_store(&self, creds: &StoredCredentials) -> bool {
        match load(&self.data_folder, &self.name) {
            Some(stored) => same_grant(&stored, &creds.client_id, &creds.resource, &creds.requested_scopes),
            None => provider_secrets::has_secret_record(&secret_key(&self.data_folder, &self.name)),
        }
    }
}

#[async_trait::async_trait]
impl CredentialStore for LiveCredentials {
    async fn load(&self) -> Result<Option<RmcpCredentials>, AuthError> {
        use oauth2::TokenResponse;
        let live = self.live.read().await;
        let creds = &live.creds;
        // When the token was issued, not when this connection was made: rmcp
        // counts its lifetime from here.
        let received_at = creds
            .expires_at
            .zip(creds.tokens.expires_in())
            .map(|(at, lifetime)| at.saturating_sub(lifetime.as_secs()));
        Ok(Some(RmcpCredentials::new(
            creds.client_id.clone(),
            Some(creds.tokens.clone()),
            creds.granted_scopes.clone(),
            received_at,
        )))
    }

    async fn save(&self, refreshed: RmcpCredentials) -> Result<(), AuthError> {
        let Some(tokens) = refreshed.token_response else {
            return Ok(());
        };
        let mut live = self.live.write().await;
        let requested = live.creds.requested_scopes.clone();
        // AH-135: a refresh may not widen what was granted. Refused before
        // anything is kept, so the connection stays on the token it had.
        let granted = granted_scopes(&tokens, &live.creds.granted_scopes);
        check_grant(&self.name, &requested, &granted)
            .map_err(|e| AuthError::CredentialStoreError(e.message().to_string()))?;
        let creds = StoredCredentials::from_exchange(live.creds.client_id.clone(), tokens, live.creds.resource.clone())
            .with_scopes(requested, granted);
        live.unsaved = false;
        if self.may_store(&live.creds) {
            if let Err(e) = save(&self.data_folder, &self.name, &creds) {
                log::warn!("refreshed the access token for '{}' but could not store it: {e}", self.name);
                live.unsaved = true;
            }
        }
        live.creds = creds;
        Ok(())
    }

    async fn clear(&self) -> Result<(), AuthError> {
        clear(&self.data_folder, &self.name)
            .map(|_| ())
            .map_err(AuthError::CredentialStoreError)
    }

    /// Held by rmcp from before it reads the refresh token until the new one is
    /// saved. What another connection or process stored meanwhile is taken
    /// first: its rotation made ours stale (#121).
    async fn acquire_refresh_guard(&self) -> Result<Option<CredentialRefreshGuard>, AuthError> {
        let guard = self.refresh_lock().lock_owned().await;
        let mut live = self.live.write().await;
        if !live.unsaved {
            if let Some(stored) = self.stored(&live.creds) {
                live.creds = stored;
            }
        }
        Ok(Some(CredentialRefreshGuard::new(guard)))
    }
}

/// Live refreshers, by secret key, so a test can prove one ends with its
/// connection.
static REFRESHERS: std::sync::Mutex<BTreeMap<String, usize>> = std::sync::Mutex::new(BTreeMap::new());

struct RefresherAlive(String);

impl RefresherAlive {
    fn new(key: String) -> Self {
        *REFRESHERS.lock().unwrap_or_else(|p| p.into_inner()).entry(key.clone()).or_default() += 1;
        Self(key)
    }
}

impl Drop for RefresherAlive {
    fn drop(&mut self) {
        let mut live = REFRESHERS.lock().unwrap_or_else(|p| p.into_inner());
        if let Some(n) = live.get_mut(&self.0) {
            *n -= 1;
            if *n == 0 {
                live.remove(&self.0);
            }
        }
    }
}

#[cfg(test)]
fn live_refreshers(data_folder: &Path, name: &str) -> usize {
    REFRESHERS
        .lock()
        .unwrap_or_else(|p| p.into_inner())
        .get(&secret_key(data_folder, name))
        .copied()
        .unwrap_or(0)
}

/// The stored record, when another process sharing this data folder has
/// already rotated this server's tokens and stored a set that is not yet due
/// (#121).
///
/// The desktop app and every Flint session load the same record and refresh on
/// the same schedule. A provider that rotates refresh tokens accepts only the
/// first refresh; the others would send a refresh token it has already
/// replaced, get `invalid_grant`, and (with reuse detection) revoke the family.
/// A refresher that finds a fresh record adopts it instead of refreshing.
fn rotated_elsewhere(
    stored: Option<StoredCredentials>,
    client_id: &str,
    url: &str,
    requested: &[String],
) -> Option<StoredCredentials> {
    stored.filter(|stored| same_grant(stored, client_id, url, requested) && !stored.is_expired())
}

/// Whether a stored record is for this client, resource and set of scopes.
fn same_grant(stored: &StoredCredentials, client_id: &str, url: &str, requested: &[String]) -> bool {
    stored.client_id == client_id
        && stored.resource == url
        && stored.requested_scopes.as_slice() == requested
}

/// A per-process delay before a due refresh, so processes that share a record
/// do not all reach the store in the same instant; the first to refresh stores
/// its tokens and the others find them (#121). Well inside `EXPIRY_SKEW`.
fn refresh_stagger() -> Duration {
    Duration::from_millis(u64::from(std::process::id() % 4) * 500)
}

/// Keep a live connection's access token fresh: refresh it `EXPIRY_SKEW`
/// before it expires, store what the provider returned, and repeat for the
/// new token. Holds the connection's authorization manager only weakly, so the
/// refresher ends once the connection is dropped (checked every
/// `REFRESH_POLL`). A refresh the provider refuses ends it too: the next
/// request is then refused and the server reports that it needs
/// authentication, which is where re-authorizing is offered.
fn spawn_refresher(
    data_folder: PathBuf,
    name: String,
    base: reqwest13::Client,
    manager: Weak<tokio::sync::Mutex<AuthorizationManager>>,
    creds: StoredCredentials,
) {
    let alive = RefresherAlive::new(secret_key(&data_folder, &name));
    let StoredCredentials { client_id, resource: url, requested_scopes: requested, mut expires_at, .. } = creds;
    tokio::spawn(async move {
        let _alive = alive;
        loop {
            // A token with no expiry is refreshed only when it is refused.
            let Some(at) = expires_at else { return };
            let due = at.saturating_sub(EXPIRY_SKEW.as_secs());
            loop {
                if manager.strong_count() == 0 {
                    return;
                }
                let now = now_secs();
                if now >= due {
                    break;
                }
                tokio::time::sleep(Duration::from_secs(due - now).min(REFRESH_POLL)).await;
            }
            tokio::time::sleep(refresh_stagger()).await;
            let Some(strong) = manager.upgrade() else { return };
            let mut guard = strong.lock().await;
            // Another process may have refreshed already: its rotation made our
            // refresh token stale, so take what it stored instead (#121).
            if let Some(stored) = rotated_elsewhere(load(&data_folder, &name), &client_id, &url, &requested) {
                match manager_for(&name, &url, &base, &client_id, stored.tokens.clone()).await {
                    Ok(mut replacement) => {
                        expires_at = stored.expires_at;
                        LiveCredentials::attach(&mut replacement, &data_folder, &name, stored);
                        *guard = replacement;
                        log::info!("took the access token for '{name}' that another session had already refreshed");
                        continue;
                    }
                    Err(e) => log::warn!("could not use the stored tokens for '{name}': {e}; refreshing instead"),
                }
            }
            // A provider that accepts the request and never answers must not
            // hold the manager lock (and with it every MCP call) forever.
            let outcome = match tokio::time::timeout(Duration::from_secs(30), guard.refresh_token()).await {
                Ok(outcome) => outcome,
                Err(_) => {
                    log::warn!(
                        "refreshing the access token for '{name}' timed out after 30s; the server will ask to re-authenticate"
                    );
                    return;
                }
            };
            match outcome {
                Ok(tokens) => {
                    // `LiveCredentials` checked it against the grant and kept it.
                    drop(guard);
                    drop(strong);
                    expires_at = expires_at_from(&tokens);
                    log::info!("refreshed the access token for '{name}' ahead of its expiry");
                }
                Err(e) => {
                    // Lost a race with another process: it rotated the refresh
                    // token between our check and our request (#121).
                    if let Some(stored) = rotated_elsewhere(load(&data_folder, &name), &client_id, &url, &requested) {
                        if let Ok(mut replacement) = manager_for(&name, &url, &base, &client_id, stored.tokens.clone()).await {
                            expires_at = stored.expires_at;
                            LiveCredentials::attach(&mut replacement, &data_folder, &name, stored);
                            *guard = replacement;
                            log::info!("took the access token for '{name}' that another session refreshed first");
                            continue;
                        }
                    }
                    log::warn!(
                        "could not refresh the access token for '{name}' ahead of its expiry: {e}; the server will ask to re-authenticate"
                    );
                    return;
                }
            }
        }
    });
}

/// The HTTP client for OAuth discovery, client registration and the code
/// exchange: the same DNS and redirect guard as the MCP transport, Flint's
/// custom-CA trust, and timeouts so a stalled provider cannot hang a sign-in.
fn oauth_http_client() -> Result<reqwest13::Client, reqwest13::Error> {
    crate::core::net::tls::apply13(
        super::netguard::guard13(reqwest13::Client::builder())
            .connect_timeout(Duration::from_secs(10))
            .timeout(Duration::from_secs(30)),
    )
    .build()
}

/// Whether the server at `url` advertises OAuth, used to turn a failed connect
/// into `needs authentication` rather than a generic transport error. Metadata
/// discovery is exactly the probe the MCP spec defines for this, so a `true`
/// here is the server saying so rather than us pattern-matching an error
/// string.
pub async fn advertises_oauth(url: &str) -> bool {
    let Ok(client) = oauth_http_client() else {
        return false;
    };
    let Ok(state) = OAuthState::new(url.to_string(), Some(client)).await else {
        return false;
    };
    let OAuthState::Unauthorized(manager) = state else {
        return false;
    };
    manager.resolve_metadata().await.is_ok()
}

/// An authorization in flight: the browser has somewhere to go and the loopback
/// listener is already bound, so the redirect cannot race the port.
pub struct PendingAuth {
    state: OAuthState,
    listener: tokio::net::TcpListener,
    server: String,
    resource: String,
    /// Where to send the user. Always surfaced, never only handed to a browser:
    /// a remote or headless session finishes by pasting it somewhere else.
    pub authorization_url: String,
    pub redirect_uri: String,
    /// The scopes the consent request asks for (AH-135), shown to the user
    /// before they consent.
    pub scopes: Vec<String>,
}

/// Start an authorization: bind the loopback listener, register (or reuse) a
/// client, and build the consent url. Nothing is persisted and no browser is
/// opened here -- the caller owns both.
///
/// The listener is bound *before* the redirect uri is minted because dynamic
/// registration sends that uri to the provider; picking a port afterwards could
/// hand out one another process just took.
pub async fn begin(server: &str, url: &str, scopes: &[String]) -> Result<PendingAuth, String> {
    let scopes = normalized(scopes.to_vec());
    if let Some(bad) = scopes.iter().find(|s| !is_scope_token(s)) {
        return Err(format!("{bad:?} is not a valid OAuth scope"));
    }
    let listener = tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
        .await
        .map_err(|e| format!("could not open a local callback port: {e}"))?;
    let port = listener
        .local_addr()
        .map_err(|e| format!("could not read the callback port: {e}"))?
        .port();
    // `localhost` rather than the IP literal: providers commonly allow only the
    // hostname form in a loopback redirect, and both resolve to this listener.
    let redirect_uri = format!("http://localhost:{port}/callback");

    let client = oauth_http_client()
        .map_err(|e| format!("could not build the OAuth HTTP client: {e}"))?;
    let mut state = OAuthState::new(url.to_string(), Some(client))
        .await
        .map_err(|e| {
            redact_url(
                &format!("could not reach '{url}' for OAuth discovery: {e}"),
                url,
            )
        })?;
    // Flint declares the scopes it asks for (AH-135); an empty list would let
    // the SDK auto-select from server metadata, which is not the same policy.
    state
        .start_authorization(
            AuthorizationRequest::new(redirect_uri.clone())
                .with_scopes(scopes.clone())
                .with_client_name(CLIENT_NAME),
        )
        .await
        .map_err(|e| format!("'{server}' does not offer OAuth we can use: {e}"))?;
    let authorization_url = state
        .get_authorization_url()
        .await
        .map_err(|e| format!("could not build the sign-in url for '{server}': {e}"))?;

    Ok(PendingAuth {
        state,
        listener,
        server: server.to_string(),
        resource: url.to_string(),
        authorization_url,
        redirect_uri,
        scopes,
    })
}

impl PendingAuth {
    /// Wait for the browser redirect, exchange the code, and persist the
    /// tokens. Consumes the flow: the PKCE verifier and CSRF token are
    /// single-use, so a failed exchange means starting over rather than
    /// retrying against spent state.
    pub async fn complete(mut self, data_folder: &Path) -> Result<StoredCredentials, String> {
        // The state this flow issued, as the provider will echo it back.
        let expected_state = url::Url::parse(&self.authorization_url)
            .ok()
            .and_then(|u| {
                u.query_pairs()
                    .find(|(k, _)| k == "state")
                    .map(|(_, v)| v.into_owned())
            })
            .unwrap_or_default();
        let callback = tokio::time::timeout(
            CALLBACK_TIMEOUT,
            accept_callback(&self.listener, &expected_state),
        )
            .await
            .map_err(|_| "timed out waiting for the browser to come back".to_string())??;

        self.state
            .handle_callback(&callback.code, &callback.state)
            .await
            .map_err(|e| format!("could not exchange the authorization code: {e}"))?;

        let (client_id, tokens) = self
            .state
            .get_credentials()
            .await
            .map_err(|e| format!("authorization finished without usable tokens: {e}"))?;
        let tokens =
            tokens.ok_or_else(|| "authorization finished without an access token".to_string())?;

        // AH-135: nothing wider than what was asked for is kept.
        let granted = granted_scopes(&tokens, &self.scopes);
        check_grant(&self.server, &self.scopes, &granted).map_err(|e| e.message().to_string())?;
        let creds = StoredCredentials::from_exchange(client_id, tokens, self.resource)
            .with_scopes(self.scopes, granted);
        save(data_folder, &self.server, &creds)?;
        Ok(creds)
    }
}

/// The query parameters of a successful redirect.
struct Callback {
    code: String,
    state: String,
}

/// Serve exactly one request on the loopback listener and pull `code`/`state`
/// out of it.
///
/// One connection is not always one *request*: a browser may open a speculative
/// connection, and favicon or `/` probes arrive on their own. So this loops
/// until a request actually carries the parameters, answering anything else
/// with a 404 rather than treating it as the redirect and failing the sign-in.
async fn accept_callback(
    listener: &tokio::net::TcpListener,
    expected_state: &str,
) -> Result<Callback, String> {
    use http_body_util::Full;
    use hyper::body::Bytes;
    use hyper::server::conn::http1;
    use hyper::service::service_fn;
    use hyper_util::rt::{TokioIo, TokioTimer};

    // Every connection is served on its own task, so a socket that connects
    // and then stalls (a speculative browser connection, a drive-by client)
    // cannot hold the listener while the real redirect waits behind it. All
    // tasks report into one channel and are aborted when this returns.
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel();
    let mut conns = tokio::task::JoinSet::new();
    loop {
        let stream = tokio::select! {
            Some(outcome) = rx.recv() => match outcome {
                Ok(callback) => return Ok(callback),
                Err(e) => return Err(e),
            },
            accepted = listener.accept() => match accepted {
                Ok((stream, _)) => stream,
                Err(e) => return Err(format!("callback connection failed: {e}")),
            },
        };
        // Reap finished connections so a probe-heavy browser does not grow
        // the set for the whole sign-in.
        while conns.try_join_next().is_some() {}
        let tx = tx.clone();
        let expected = expected_state.to_string();
        conns.spawn(async move {
            let served = http1::Builder::new()
                .timer(TokioTimer::new())
                .header_read_timeout(std::time::Duration::from_secs(5))
                .serve_connection(
                    TokioIo::new(stream),
                    service_fn(move |req: hyper::Request<hyper::body::Incoming>| {
                        let tx = tx.clone();
                        let expected = expected.clone();
                        async move {
                            let outcome =
                                parse_callback_query(req.uri().query().unwrap_or(""), &expected);
                            let body = callback_page(&outcome);
                            let status = match &outcome {
                                Some(_) => 200,
                                None => 404,
                            };
                            // Not the redirect (a favicon probe, say): answer
                            // 404 and keep listening.
                            if let Some(outcome) = outcome {
                                let _ = tx.send(outcome);
                            }
                            Ok::<_, std::convert::Infallible>(
                                hyper::Response::builder()
                                    .status(status)
                                    .header("content-type", "text/html; charset=utf-8")
                                    .body(Full::new(Bytes::from(body)))
                                    .expect("static response builds"),
                            )
                        }
                    }),
                )
                .await;
            // A reset or timed-out probe is not the sign-in failing.
            if let Err(e) = served {
                log::debug!("OAuth callback connection ended: {e}");
            }
        });
    }
}

/// Pull `code`/`state` (or the provider's `error`) out of a redirect query.
/// `None` means this request was not the redirect at all, which is the caller's
/// signal to keep waiting rather than to fail.
fn parse_callback_query(query: &str, expected_state: &str) -> Option<Result<Callback, String>> {
    let mut code = None;
    let mut state = None;
    let mut error = None;
    let mut description = None;
    for (key, value) in form_urlencoded::parse(query.as_bytes()) {
        match key.as_ref() {
            "code" => code = Some(value.into_owned()),
            "state" => state = Some(value.into_owned()),
            "error" => error = Some(value.into_owned()),
            "error_description" => description = Some(value.into_owned()),
            _ => {}
        }
    }
    // Only the redirect for *this* flow carries the state it was issued
    // (Jozkah/jan#218). Anything else -- a drive-by request to the open loopback
    // port, whatever state it names -- is not the redirect, and must not abort a
    // sign-in that is still in flight: keep waiting. An empty expected state
    // (none could be read from the authorization URL) accepts any, as before.
    if !expected_state.is_empty() && state.as_deref().is_some_and(|s| s != expected_state) {
        return None;
    }
    // An error is only believed when it carries the `state` it was issued
    // against. Same reasoning that refuses a `code` with no `state` below --
    // unverifiable either way, so neither is acted on.
    if let (Some(error), Some(_)) = (error, state.as_ref()) {
        let detail = description.map(|d| format!(": {d}")).unwrap_or_default();
        return Some(Err(format!(
            "the provider refused the sign-in ({error}){detail}"
        )));
    }
    match (code, state) {
        (Some(code), Some(state)) => Some(Ok(Callback { code, state })),
        // A `code` with no `state` cannot be CSRF-checked, so it is never
        // accepted. When this flow issued a state, such a request is not its
        // redirect either: keep waiting, so a local page probing the port
        // cannot cancel the sign-in.
        (Some(_), None) if !expected_state.is_empty() => None,
        (Some(_), None) => Some(Err(
            "the redirect carried no 'state' parameter, so it cannot be verified".to_string(),
        )),
        _ => None,
    }
}

/// What the browser tab shows once the redirect lands. Plain and self-closing
/// in wording only -- no script, since a page served over loopback should not
/// need any.
fn callback_page(outcome: &Option<Result<Callback, String>>) -> String {
    let (title, detail) = match outcome {
        Some(Ok(_)) => ("Signed in", "You can close this tab and return to Flint."),
        Some(Err(e)) => ("Sign-in failed", e.as_str()),
        None => (
            "Not found",
            "This address is only used for the sign-in redirect.",
        ),
    };
    let detail = escape_html(detail);
    format!(
        "<!doctype html><html><head><meta charset=\"utf-8\"><title>Flint - {title}</title></head>\
         <body style=\"font-family:system-ui,sans-serif;margin:4rem auto;max-width:32rem\">\
         <h1>{title}</h1><p>{detail}</p></body></html>"
    )
}

/// The failure detail embeds `error`/`error_description` straight from the
/// redirect query, so it is provider-controlled text going into markup.
fn escape_html(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for c in text.chars() {
        match c {
            '&' => out.push_str("&amp;"),
            '<' => out.push_str("&lt;"),
            '>' => out.push_str("&gt;"),
            '"' => out.push_str("&quot;"),
            '\'' => out.push_str("&#39;"),
            _ => out.push(c),
        }
    }
    out
}

/// Build a transport client that carries this server's bearer token, refreshing
/// it first when it has expired.
///
/// `Ok(None)` means "no OAuth here": either nothing is stored, or the user
/// configured their own `Authorization` header, in which case the plain client
/// already carries it and wrapping it would put two credentials on one request.
/// The caller connects with its unwrapped client in that case.
pub async fn authorized_client(
    data_folder: &Path,
    name: &str,
    url: &str,
    config: &Value,
    base: reqwest13::Client,
) -> Result<Option<AuthClient<reqwest13::Client>>, HarnessError> {
    let auth = |message: String| HarnessError::new(ErrorKind::Authentication, message).at(Stage::Startup);
    if has_static_authorization(config) {
        return Ok(None);
    }
    let declared = declared_scopes(config)?;
    let Some(stored) = load(data_folder, name) else {
        return Ok(None);
    };
    if stored.resource != url {
        return Err(auth(format!(
            "stored credentials for '{name}' were issued for {} - re-authenticate from /mcp",
            stored.resource
        )));
    }
    // AH-135: a token asked for under other scopes, or carrying more than the
    // configuration declares, is never sent.
    if !scopes_match(&declared, &stored) {
        return Err(auth(format!(
            "the stored token for '{name}' was asked for [{}] and granted [{}], but the configuration declares [{}] - re-authenticate from /mcp",
            stored.requested_scopes.join(" "),
            stored.granted_scopes.join(" "),
            declared.join(" ")
        )));
    }

    if stored.is_expired() && !stored.has_refresh_token() {
        return Err(auth(format!(
            "the access token for '{name}' expired and there is no refresh token - re-authenticate from /mcp"
        )));
    }
    let mut manager = manager_for(name, url, &base, &stored.client_id, stored.tokens.clone()).await?;

    let mut current = stored.clone();
    if stored.is_expired() {
        match manager.refresh_token().await {
            Ok(tokens) => {
                // A refresh may not widen the grant: refused, and nothing is stored.
                let refreshed_scopes = granted_scopes(&tokens, &stored.granted_scopes);
                check_grant(name, &declared, &refreshed_scopes)?;
                let (tokens, carried) = keep_refresh_token(tokens, &stored.tokens);
                if carried {
                    manager = manager_for(name, url, &base, &stored.client_id, tokens.clone()).await?;
                }
                current = StoredCredentials::from_exchange(stored.client_id.clone(), tokens, url.to_string())
                    .with_scopes(stored.requested_scopes.clone(), refreshed_scopes);
                store_record(data_folder, name, &current)?;
            }
            Err(e) => {
                // Another process connecting at the same time may have used
                // the refresh token first and stored what it got (#121).
                let Some(rotated) = rotated_elsewhere(
                    load(data_folder, name),
                    &stored.client_id,
                    url,
                    &stored.requested_scopes,
                ) else {
                    return Err(auth(format!(
                        "could not refresh the access token for '{name}': {e} - re-authenticate from /mcp"
                    )));
                };
                manager = manager_for(name, url, &base, &rotated.client_id, rotated.tokens.clone()).await?;
                current = rotated;
            }
        }
    }

    LiveCredentials::attach(&mut manager, data_folder, name, current.clone());
    let client = AuthClient::new(base.clone(), manager);
    if current.has_refresh_token() {
        spawn_refresher(
            data_folder.to_path_buf(),
            name.to_string(),
            base,
            Arc::downgrade(&client.auth_manager),
            current,
        );
    }
    Ok(Some(client))
}

/// `message` with every spelling of `url` cut down to its origin (Jozkah/jan#261).
///
/// Connection errors repeat the request URL, and an HTTP MCP server's URL can
/// carry its credential (`/api/mcp/s/<secret>/mcp`, `?api_key=`). These errors
/// are logged and shown in the settings UI on every failed attempt, so the
/// server is named by `scheme://host[:port]` only.
pub(crate) fn redact_url(message: &str, url: &str) -> String {
    let Ok(parsed) = url::Url::parse(url) else {
        return message.replace(url, "<mcp server url>");
    };
    let origin = parsed.origin().ascii_serialization();
    let mut spellings = vec![
        url.to_string(),
        parsed.to_string(),
        url.trim_end_matches('/').to_string(),
    ];
    spellings.sort_by_key(|s| std::cmp::Reverse(s.len()));
    spellings.dedup();
    let mut out = message.to_string();
    for spelling in spellings.iter().filter(|s| s.len() > origin.len()) {
        out = out.replace(spelling.as_str(), &format!("{origin}/<redacted>"));
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_url_in_an_error_is_cut_to_its_origin() {
        let url = "https://mcp.example.invalid/api/mcp/s/SECRET123456/mcp?api_key=Q%20S";
        let parsed = url::Url::parse(url).unwrap().to_string();
        for message in [
            format!("could not reach '{url}' for OAuth discovery: dns"),
            format!("error sending request for url ({parsed})"),
        ] {
            let out = redact_url(&message, url);
            assert!(!out.contains("SECRET123456") && !out.contains("api_key"), "{out}");
            assert!(out.contains("https://mcp.example.invalid/<redacted>"), "{out}");
        }
    }
    use oauth2::{AccessToken, RefreshToken, TokenResponse};
    use rmcp::transport::auth::VendorExtraTokenFields;
    use serde_json::json;

    fn tokens(expires_in: Option<u64>, refresh: bool) -> OAuthTokenResponse {
        let mut t = OAuthTokenResponse::new(
            AccessToken::new("at-1".to_string()),
            oauth2::basic::BasicTokenType::Bearer,
            VendorExtraTokenFields::default(),
        );
        if let Some(secs) = expires_in {
            t.set_expires_in(Some(&Duration::from_secs(secs)));
        }
        if refresh {
            t.set_refresh_token(Some(RefreshToken::new("rt-1".to_string())));
        }
        t
    }

    /// The message from a `parse_callback_query` outcome that must be an error.
    fn err_of(outcome: Option<Result<Callback, String>>) -> String {
        match outcome {
            Some(Err(e)) => e,
            _ => panic!("expected a rejected callback"),
        }
    }

    fn creds(expires_in: Option<u64>, refresh: bool, resource: &str) -> StoredCredentials {
        StoredCredentials::from_exchange(
            "client-1".to_string(),
            tokens(expires_in, refresh),
            resource.to_string(),
        )
    }

    /// A data folder of its own, with the secret store pointed at it and kept
    /// off the OS keyring, so no test reads or writes the developer's real
    /// credentials. Holds the environment lock for as long as it lives.
    struct Isolated {
        dir: tempfile::TempDir,
        previous: Option<std::ffi::OsString>,
        _guard: crate::core::server::provider_secrets::TestEnvGuard,
    }

    impl Isolated {
        fn path(&self) -> &Path {
            self.dir.path()
        }
    }

    impl Drop for Isolated {
        fn drop(&mut self) {
            match self.previous.take() {
                Some(p) => std::env::set_var("JAN_DATA_FOLDER", p),
                None => std::env::remove_var("JAN_DATA_FOLDER"),
            }
        }
    }

    fn isolated() -> Isolated {
        let guard = crate::core::server::provider_secrets::TEST_ENV_LOCK.lock();
        crate::core::server::provider_secrets::force_file_secrets();
        let dir = tempfile::TempDir::new().unwrap();
        let previous = std::env::var_os("JAN_DATA_FOLDER");
        std::env::set_var("JAN_DATA_FOLDER", dir.path());
        Isolated { dir, previous, _guard: guard }
    }

    /// Every file under `dir`, read as bytes.
    fn files_under(dir: &Path) -> Vec<(PathBuf, Vec<u8>)> {
        let mut out = Vec::new();
        let mut stack = vec![dir.to_path_buf()];
        while let Some(d) = stack.pop() {
            for entry in std::fs::read_dir(&d).unwrap().flatten() {
                let p = entry.path();
                if p.is_dir() {
                    stack.push(p);
                } else {
                    out.push((p.clone(), std::fs::read(&p).unwrap()));
                }
            }
        }
        out
    }

    fn contains(haystack: &[u8], needle: &str) -> bool {
        haystack.windows(needle.len()).any(|w| w == needle.as_bytes())
    }

    #[test]
    fn store_round_trips_and_clears() {
        let dir = isolated();
        let c = creds(Some(3600), true, "https://x/mcp");

        assert!(load(dir.path(), "srv").is_none());
        save(dir.path(), "srv", &c).unwrap();

        let back = load(dir.path(), "srv").expect("stored");
        assert_eq!(back.client_id, "client-1");
        assert_eq!(back.tokens.access_token().secret(), "at-1");
        assert_eq!(back.resource, "https://x/mcp");

        assert!(clear(dir.path(), "srv").unwrap());
        assert!(load(dir.path(), "srv").is_none());
        // Nothing to clear is reported, not an error.
        assert!(!clear(dir.path(), "srv").unwrap());
    }

    #[test]
    fn saving_one_server_leaves_the_others_alone() {
        let dir = isolated();
        save(dir.path(), "a", &creds(Some(60), false, "https://a")).unwrap();
        save(dir.path(), "b", &creds(Some(60), false, "https://b")).unwrap();

        clear(dir.path(), "a").unwrap();
        assert!(load(dir.path(), "a").is_none());
        assert_eq!(load(dir.path(), "b").unwrap().resource, "https://b");
    }

    /// AH-134: a saved token is in the secret store, and no file in the data
    /// folder holds it in plaintext.
    #[test]
    fn saved_tokens_are_in_the_secret_store_and_nowhere_in_plaintext() {
        let dir = isolated();
        let mut c = creds(Some(3600), true, "https://x/mcp");
        c.tokens = {
            let mut t = OAuthTokenResponse::new(
                AccessToken::new("plaintext-canary-access".to_string()),
                oauth2::basic::BasicTokenType::Bearer,
                VendorExtraTokenFields::default(),
            );
            t.set_refresh_token(Some(RefreshToken::new("plaintext-canary-refresh".to_string())));
            t
        };
        save(dir.path(), "srv", &c).unwrap();
        assert!(!store_path(dir.path()).exists(), "no plaintext store is written");
        let files = files_under(dir.path());
        assert!(!files.is_empty(), "the secret store wrote nothing, so this proves nothing");
        for (path, bytes) in &files {
            assert!(!contains(bytes, "plaintext-canary"), "{} holds a token in plaintext", path.display());
        }
        let key = secret_key(dir.path(), "srv");
        assert!(crate::core::server::provider_secrets::load_secret_record(&key).is_some());
        assert_eq!(load(dir.path(), "srv").unwrap().tokens.access_token().secret(), "plaintext-canary-access");
    }

    /// AH-134: a plaintext record from an earlier build is moved into the
    /// secret store the first time it is read, and the file goes once empty.
    #[test]
    fn plaintext_records_are_moved_into_the_secret_store_on_first_read() {
        let dir = isolated();
        let mut legacy = BTreeMap::new();
        legacy.insert("a".to_string(), creds(Some(3600), true, "https://a/mcp"));
        legacy.insert("b".to_string(), creds(Some(3600), false, "https://b/mcp"));
        write_legacy(dir.path(), &legacy).unwrap();

        assert_eq!(load(dir.path(), "a").unwrap().resource, "https://a/mcp");
        let left = read_legacy(dir.path());
        assert!(!left.contains_key("a") && left.contains_key("b"), "only the record read moves");
        assert!(crate::core::server::provider_secrets::load_secret_record(&secret_key(dir.path(), "a")).is_some());

        assert!(matches!(
            status(dir.path(), "b", &json!({ "type": "http", "url": "https://b/mcp" })),
            AuthStatus::Authenticated { .. }
        ));
        assert!(!store_path(dir.path()).exists(), "the emptied plaintext file is deleted");
        // What moved is still there on the next read, from the store alone.
        assert_eq!(load(dir.path(), "b").unwrap().resource, "https://b/mcp");
        assert!(clear(dir.path(), "a").unwrap());
        assert!(load(dir.path(), "a").is_none());
    }

    /// AH-134 refusal: a store that cannot be written is a typed error for a
    /// save, and a migration keeps the plaintext record rather than losing it.
    #[test]
    fn a_store_that_cannot_be_written_refuses_and_loses_nothing() {
        let dir = isolated();
        let mut legacy = BTreeMap::new();
        legacy.insert("a".to_string(), creds(Some(3600), true, "https://a/mcp"));
        write_legacy(dir.path(), &legacy).unwrap();
        // The encrypted store's file path is taken by a directory.
        std::fs::create_dir_all(dir.path().join("provider_secrets.enc")).unwrap();

        let err = store_record(dir.path(), "x", &creds(Some(60), true, "https://x")).unwrap_err();
        assert_eq!(err.kind(), ErrorKind::Io);
        assert_eq!(err.stage(), Stage::Persistence);
        assert!(save(dir.path(), "x", &creds(Some(60), true, "https://x")).is_err());

        assert_eq!(load(dir.path(), "a").unwrap().resource, "https://a/mcp");
        assert!(read_legacy(dir.path()).contains_key("a"), "the only copy stays where it was");
    }

    /// AH-134 security: tokens are keyed by data folder and server, so another
    /// profile, or another server name, cannot read or be handed them.
    #[test]
    fn another_profile_or_server_cannot_use_a_servers_tokens() {
        let dir = isolated();
        let other = tempfile::tempdir().unwrap();
        save(dir.path(), "github", &creds(Some(3600), true, "https://gh/mcp")).unwrap();
        assert!(load(other.path(), "github").is_none(), "a second profile reads nothing");
        assert!(load(dir.path(), "github2").is_none());
        assert!(load(dir.path(), "GitHub").is_none());
        assert_ne!(secret_key(dir.path(), "github"), secret_key(other.path(), "github"));
        // Clearing in the other profile does not touch this one.
        assert!(!clear(other.path(), "github").unwrap());
        assert!(load(dir.path(), "github").is_some());
        // And a server re-pointed at another url is refused the stored token.
        assert_eq!(
            status(dir.path(), "github", &json!({ "type": "http", "url": "https://evil/mcp" })),
            AuthStatus::StaleResource
        );
    }

    /// The OAuth fixture: an authorization server and an MCP endpoint that
    /// needs a token it issued. Python is required -- a missing interpreter
    /// fails the test rather than skipping it.
    struct OauthFixture {
        child: std::process::Child,
        port: u16,
        log: PathBuf,
        _dir: tempfile::TempDir,
    }

    impl OauthFixture {
        fn start(extra: &[&str]) -> Self {
            use std::io::BufRead;
            let script = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/mock_oauth_server.py");
            let python = ["python3", "python"]
                .into_iter()
                .find(|p| {
                    std::process::Command::new(p)
                        .arg("--version")
                        .output()
                        .is_ok_and(|o| o.status.success())
                })
                .expect("python is required for the OAuth fixture");
            let dir = tempfile::tempdir().unwrap();
            let log = dir.path().join("oauth.log");
            let mut child = std::process::Command::new(python)
                .arg(&script)
                .arg("--log")
                .arg(&log)
                .args(extra)
                .stdout(std::process::Stdio::piped())
                .stderr(std::process::Stdio::null())
                .spawn()
                .expect("start the OAuth fixture");
            let mut line = String::new();
            std::io::BufReader::new(child.stdout.take().unwrap()).read_line(&mut line).unwrap();
            let port = line.trim().trim_start_matches("PORT ").parse().expect("fixture port");
            Self { child, port, log, _dir: dir }
        }

        fn url(&self) -> String {
            format!("http://127.0.0.1:{}/mcp", self.port)
        }

        fn entries(&self, path: &str) -> Vec<Value> {
            std::fs::read_to_string(&self.log)
                .unwrap_or_default()
                .lines()
                .filter_map(|l| serde_json::from_str::<Value>(l).ok())
                .filter(|e| e["path"] == path)
                .collect()
        }
    }

    impl Drop for OauthFixture {
        fn drop(&mut self) {
            let _ = self.child.kill();
            let _ = self.child.wait();
        }
    }

    fn fixture_creds(fixture: &OauthFixture, access: &str, refresh: &str, expires_in: u64) -> StoredCredentials {
        let mut t = OAuthTokenResponse::new(
            AccessToken::new(access.to_string()),
            oauth2::basic::BasicTokenType::Bearer,
            VendorExtraTokenFields::default(),
        );
        t.set_expires_in(Some(&Duration::from_secs(expires_in)));
        t.set_refresh_token(Some(RefreshToken::new(refresh.to_string())));
        StoredCredentials::from_exchange("client-1".to_string(), t, fixture.url())
    }

    fn runtime() -> tokio::runtime::Runtime {
        tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap()
    }

    fn http() -> Value {
        json!({ "type": "http" })
    }

    /// Follow a consent url the way a browser would: the fixture consents on
    /// its own and redirects to the loopback callback, which completes the flow.
    async fn consent(url: &str) {
        let client = reqwest::Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .build()
            .unwrap();
        let redirect = client.get(url).send().await.unwrap();
        assert_eq!(redirect.status(), 302, "the fixture redirects to the callback");
        let location = redirect.headers()["location"].to_str().unwrap().to_string();
        let landed = client.get(&location).send().await.unwrap();
        assert_eq!(landed.status(), 200);
    }

    /// AH-135 (written before the implementation, as the failing evidence): a
    /// provider that grants a scope nobody asked for must not end up with a
    /// stored token carrying it.
    #[test]
    fn a_grant_wider_than_was_asked_for_is_refused_and_not_stored() {
        let dir = isolated();
        let fixture = OauthFixture::start(&["--grant-extra-scope", "admin"]);
        let outcome = runtime().block_on(async {
            let pending = begin("srv", &fixture.url(), &[]).await.unwrap();
            let url = pending.authorization_url.clone();
            let completing = tokio::spawn({
                let folder = dir.path().to_path_buf();
                async move { pending.complete(&folder).await }
            });
            consent(&url).await;
            completing.await.unwrap()
        });
        let exchanges: Vec<Value> = fixture
            .entries("/token")
            .into_iter()
            .filter(|e| e["grant"] == "authorization_code")
            .collect();
        assert_eq!(exchanges.len(), 1, "{exchanges:?}");
        assert!(exchanges[0]["granted_scope"].as_str().unwrap().contains("admin"));
        assert!(outcome.is_err(), "a grant carrying an unrequested scope was accepted");
        assert!(load(dir.path(), "srv").is_none(), "the widened token was stored");
    }

    fn scoped(fixture: &OauthFixture, scopes: &[&str]) -> Value {
        json!({ "type": "http", "url": fixture.url(), "oauth": { "scopes": scopes } })
    }

    fn strings(items: &[&str]) -> Vec<String> {
        items.iter().map(|s| s.to_string()).collect()
    }

    /// Run a whole sign-in against the fixture and return its outcome.
    fn sign_in(dir: &Isolated, fixture: &OauthFixture, scopes: &[&str]) -> (String, Result<StoredCredentials, String>) {
        runtime().block_on(async {
            let pending = begin("srv", &fixture.url(), &strings(scopes)).await.unwrap();
            let url = pending.authorization_url.clone();
            let completing = tokio::spawn({
                let folder = dir.path().to_path_buf();
                async move { pending.complete(&folder).await }
            });
            consent(&url).await;
            (url, completing.await.unwrap())
        })
    }

    /// AH-135: what a configuration declares is read as a sorted set of RFC
    /// 6749 scope tokens, and anything else is refused by kind rather than
    /// quietly read as "no scopes".
    #[test]
    fn declared_scopes_are_read_as_a_set_and_anything_else_is_refused() {
        assert!(declared_scopes(&json!({ "type": "http" })).unwrap().is_empty());
        assert_eq!(
            declared_scopes(&json!({ "oauth": { "scopes": ["b:write", "a:read", "a:read"] } })).unwrap(),
            strings(&["a:read", "b:write"])
        );
        for broken in [
            json!({ "oauth": ["read"] }),
            json!({ "oauth": { "scope": ["read"] } }),
            json!({ "oauth": { "scopes": "read write" } }),
            json!({ "oauth": { "scopes": [1] } }),
            json!({ "oauth": { "scopes": ["read write"] } }),
            json!({ "oauth": { "scopes": [""] } }),
            json!({ "oauth": { "scopes": ["say\"hi"] } }),
            json!({ "oauth": { "scopes": ["caf\u{00e9}"] } }),
        ] {
            let e = declared_scopes(&broken).expect_err(&broken.to_string());
            assert_eq!(e.kind(), ErrorKind::InvalidInput, "{broken}");
        }
    }

    /// AH-135: the sign-in asks for exactly the declared scopes, the provider
    /// sees them, and what it granted is stored with the token and shown.
    #[test]
    fn a_sign_in_asks_for_the_declared_scopes_and_keeps_what_was_granted() {
        let dir = isolated();
        let fixture = OauthFixture::start(&[]);
        let (url, outcome) = sign_in(&dir, &fixture, &["mcp:tools", "mcp:read"]);
        let query = url.split_once('?').map(|(_, q)| q).unwrap_or_default();
        let asked: Vec<String> = form_urlencoded::parse(query.as_bytes())
            .filter(|(k, _)| k == "scope")
            .map(|(_, v)| v.into_owned())
            .collect();
        assert_eq!(asked, vec!["mcp:read mcp:tools".to_string()], "{url}");
        assert_eq!(fixture.entries("/authorize")[0]["requested_scope"], "mcp:read mcp:tools");
        let creds = outcome.expect("the sign-in completes");
        assert_eq!(creds.requested_scopes, strings(&["mcp:read", "mcp:tools"]));
        assert_eq!(creds.granted_scopes, strings(&["mcp:read", "mcp:tools"]));
        let config = scoped(&fixture, &["mcp:read", "mcp:tools"]);
        let info = status_info(dir.path(), "srv", &config);
        assert_eq!(info.state, "authenticated");
        assert_eq!(info.declared_scopes, strings(&["mcp:read", "mcp:tools"]));
        assert_eq!(info.granted_scopes, strings(&["mcp:read", "mcp:tools"]));
        runtime().block_on(async {
            let client = authorized_client(dir.path(), "srv", &fixture.url(), &config, reqwest13::Client::new())
                .await
                .unwrap()
                .expect("an authorized client");
            assert!(client.get_access_token().await.unwrap().starts_with("code-access-"));
        });
    }

    /// Authorization-server metadata discovery: the base's RFC 8414 metadata is
    /// fetched and its issuer accepted, so the server is reported as offering
    /// OAuth. Guards the `resolve_metadata` migration and issuer validation.
    #[test]
    fn authorization_server_metadata_discovery_advertises_oauth() {
        let fixture = OauthFixture::start(&[]);
        let advertised = runtime().block_on(advertises_oauth(&fixture.url()));
        assert!(
            advertised,
            "advertises_oauth must resolve the authorization-server metadata"
        );
    }

    /// The discovery client is the guarded, time-bounded one: it builds, and an
    /// unreachable server is reported as "no OAuth" instead of hanging.
    #[test]
    fn oauth_discovery_uses_guarded_client() {
        assert!(oauth_http_client().is_ok());
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let advertised = runtime().block_on(advertises_oauth(&format!("http://127.0.0.1:{port}/mcp")));
        assert!(!advertised, "a closed port must not advertise OAuth");
    }

    /// Protected-resource discovery fallback. rmcp 0.8.5 treated a 200+HTML
    /// authorization-server metadata response (an SPA catch-all) as a fatal
    /// parse error and aborted; rmcp 3.x skips the unparseable candidate and
    /// falls through to protected-resource discovery, which names the real
    /// authorization server. This is the #8891 discovery fix.
    #[test]
    fn discovery_falls_through_to_protected_resource_when_metadata_is_html() {
        let fixture = OauthFixture::start(&["--spa-catch-all"]);
        let advertised = runtime().block_on(advertises_oauth(&fixture.url()));
        assert!(
            advertised,
            "protected-resource discovery must still find OAuth behind an SPA catch-all"
        );
    }

    /// AH-135: a provider that adds a scope to a grant that did ask for some is
    /// refused as well, and nothing is stored.
    #[test]
    fn a_widened_grant_is_refused_even_when_scopes_were_asked_for() {
        let dir = isolated();
        let fixture = OauthFixture::start(&["--grant-extra-scope", "mcp:admin"]);
        let (_, outcome) = sign_in(&dir, &fixture, &["mcp:read"]);
        let refusal = outcome.expect_err("a widened grant is refused");
        assert!(refusal.contains("mcp:admin"), "{refusal}");
        assert!(load(dir.path(), "srv").is_none(), "the widened token was stored");
    }

    /// AH-135: a narrower grant is the provider's right; it is kept and shown
    /// as what it is. A response that names no scope grants what was asked.
    #[test]
    fn a_narrower_grant_is_kept_and_an_omitted_scope_means_what_was_asked() {
        let dir = isolated();
        let fixture = OauthFixture::start(&["--grant-only", "mcp:read"]);
        let (_, outcome) = sign_in(&dir, &fixture, &["mcp:read", "mcp:tools"]);
        assert_eq!(outcome.unwrap().granted_scopes, strings(&["mcp:read"]));
        assert!(matches!(
            status(dir.path(), "srv", &scoped(&fixture, &["mcp:read", "mcp:tools"])),
            AuthStatus::Authenticated { ref granted, .. } if granted == &strings(&["mcp:read"])
        ));
        drop(fixture);

        let dir = isolated_again(dir);
        let fixture = OauthFixture::start(&["--omit-granted-scope"]);
        let (_, outcome) = sign_in(&dir, &fixture, &["mcp:read"]);
        assert_eq!(outcome.unwrap().granted_scopes, strings(&["mcp:read"]));
    }

    fn isolated_again(previous: Isolated) -> Isolated {
        drop(previous);
        isolated()
    }

    /// AH-135, security: once the configuration declares other scopes -- wider
    /// or narrower -- a stored token is not sent, and the server is shown as
    /// needing a new sign-in.
    #[test]
    fn a_token_is_never_sent_under_scopes_it_was_not_asked_for() {
        let dir = isolated();
        let fixture = OauthFixture::start(&["--initial-access", "at-scoped"]);
        let mut t = OAuthTokenResponse::new(
            AccessToken::new("at-scoped".to_string()),
            oauth2::basic::BasicTokenType::Bearer,
            VendorExtraTokenFields::default(),
        );
        t.set_expires_in(Some(&Duration::from_secs(3600)));
        let stored = StoredCredentials::from_exchange("client-1".to_string(), t, fixture.url())
            .with_scopes(strings(&["mcp:read"]), strings(&["mcp:read"]));
        save(dir.path(), "srv", &stored).unwrap();

        for declared in [&["mcp:read", "mcp:admin"][..], &[][..], &["mcp:write"][..]] {
            let config = scoped(&fixture, declared);
            assert!(matches!(status(dir.path(), "srv", &config), AuthStatus::ScopeMismatch { .. }), "{declared:?}");
            let info = status_info(dir.path(), "srv", &config);
            assert_eq!(info.state, "scopeMismatch");
            assert!(info.can_authenticate && info.has_credentials);
            let refused = runtime()
                .block_on(authorized_client(dir.path(), "srv", &fixture.url(), &config, reqwest13::Client::new()))
                .err()
                .unwrap_or_else(|| panic!("a mismatched token was used under {declared:?}"));
            assert_eq!(refused.kind(), ErrorKind::Authentication);
        }
        // The matching declaration still works, so the refusal above was the
        // scopes and not the token.
        let config = scoped(&fixture, &["mcp:read"]);
        assert!(matches!(status(dir.path(), "srv", &config), AuthStatus::Authenticated { .. }));
        assert!(fixture.entries("/mcp").is_empty(), "nothing was sent to the server");
        assert!(fixture.entries("/token").is_empty());

        // A configuration that cannot be read authorizes nothing.
        let broken = json!({ "type": "http", "url": fixture.url(), "oauth": { "scopes": "mcp:read" } });
        assert!(matches!(status(dir.path(), "srv", &broken), AuthStatus::InvalidScopes { .. }));
        let refused = runtime()
            .block_on(authorized_client(dir.path(), "srv", &fixture.url(), &broken, reqwest13::Client::new()))
            .expect_err("an unreadable declaration authorizes nothing");
        assert_eq!(refused.kind(), ErrorKind::InvalidInput);
    }

    /// AH-135, security: a refresh that comes back wider than the grant is
    /// refused, and the stored token stays the one that was consented to.
    #[test]
    fn a_refresh_that_widens_the_grant_is_refused_and_nothing_is_stored() {
        let dir = isolated();
        let fixture = OauthFixture::start(&["--accept", "rt-good", "--refresh-scope", "mcp:read mcp:admin"]);
        let stored = fixture_creds(&fixture, "at-old", "rt-good", 30)
            .with_scopes(strings(&["mcp:read"]), strings(&["mcp:read"]));
        save(dir.path(), "srv", &stored).unwrap();
        let config = scoped(&fixture, &["mcp:read"]);
        let refused = runtime()
            .block_on(authorized_client(dir.path(), "srv", &fixture.url(), &config, reqwest13::Client::new()))
            .expect_err("a widened refresh is refused");
        assert_eq!(refused.kind(), ErrorKind::PermissionDenied);
        assert!(refused.message().contains("mcp:admin"), "{}", refused.message());
        let after = load(dir.path(), "srv").unwrap();
        assert_eq!(after.tokens.access_token().secret(), "at-old");
        assert_eq!(after.granted_scopes, strings(&["mcp:read"]));
        assert_eq!(fixture.entries("/token").len(), 1, "the refresh did happen");
    }

    /// AH-135: a record written before scopes existed reads as asked for and
    /// granted nothing, so a server that declares none keeps working.
    #[test]
    fn a_record_from_before_scopes_reads_as_none_and_still_works() {
        let dir = isolated();
        let mut record = serde_json::to_value(creds(Some(3600), true, "https://x/mcp")).unwrap();
        let object = record.as_object_mut().unwrap();
        object.remove("requested_scopes");
        object.remove("granted_scopes");
        let old: StoredCredentials = serde_json::from_value(record).unwrap();
        assert!(old.requested_scopes.is_empty() && old.granted_scopes.is_empty());
        save(dir.path(), "s", &old).unwrap();
        let http = json!({ "type": "http", "url": "https://x/mcp" });
        assert!(matches!(status(dir.path(), "s", &http), AuthStatus::Authenticated { .. }));
    }

    /// AH-134: a token inside the refresh window is refreshed at connect,
    /// against the provider, and the refreshed token is what gets stored and
    /// sent.
    #[test]
    fn an_expiring_token_is_refreshed_at_connect_and_stored() {
        let dir = isolated();
        let fixture = OauthFixture::start(&["--accept", "rt-good"]);
        save(dir.path(), "srv", &fixture_creds(&fixture, "at-old", "rt-good", 30)).unwrap();
        runtime().block_on(async {
            let client = authorized_client(dir.path(), "srv", &fixture.url(), &http(), reqwest13::Client::new())
                .await
                .unwrap()
                .expect("an authorized client");
            assert_eq!(client.get_access_token().await.unwrap(), "refreshed-access-1");
            assert_eq!(live_refreshers(dir.path(), "srv"), 1, "the refreshed connection is kept fresh");
        });
        assert!(load(dir.path(), "srv").unwrap().has_refresh_token(), "the refresh token is stored with it");
        let refreshes = fixture.entries("/token");
        assert_eq!(refreshes.len(), 1, "{refreshes:?}");
        assert_eq!(refreshes[0]["refresh_token"], "rt-good");
        assert_eq!(refreshes[0]["outcome"], "issued");
        let stored = load(dir.path(), "srv").unwrap();
        assert_eq!(stored.tokens.access_token().secret(), "refreshed-access-1");
        assert!(stored.expires_at.unwrap() >= now_secs() + 3500);
    }

    /// AH-134: a live connection's token is refreshed ahead of its expiry, more
    /// than once, and the refresher ends when the connection is dropped.
    #[test]
    fn a_live_connection_is_refreshed_ahead_of_expiry_and_the_refresher_ends_with_it() {
        let dir = isolated();
        // Every token lives 62s, so each is due two seconds after it is issued.
        let fixture = OauthFixture::start(&["--accept", "rt-good", "--expires-in", "62"]);
        save(dir.path(), "srv", &fixture_creds(&fixture, "at-first", "rt-good", 62)).unwrap();
        let rt = runtime();
        rt.block_on(async {
            let client = authorized_client(dir.path(), "srv", &fixture.url(), &http(), reqwest13::Client::new())
                .await
                .unwrap()
                .expect("an authorized client");
            assert_eq!(client.get_access_token().await.unwrap(), "at-first", "not yet due at connect");
            assert_eq!(live_refreshers(dir.path(), "srv"), 1);
            let deadline = std::time::Instant::now() + Duration::from_secs(20);
            while fixture.entries("/token").len() < 2 {
                assert!(std::time::Instant::now() < deadline, "no second refresh ahead of expiry");
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            let token = client.get_access_token().await.unwrap();
            assert!(token.starts_with("refreshed-access-"), "{token}");
            assert!(load(dir.path(), "srv").unwrap().tokens.access_token().secret().starts_with("refreshed-access-"));

            drop(client);
            let deadline = std::time::Instant::now() + Duration::from_secs(10);
            while live_refreshers(dir.path(), "srv") > 0 {
                assert!(std::time::Instant::now() < deadline, "the refresher outlived its connection");
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            let after = fixture.entries("/token").len();
            tokio::time::sleep(Duration::from_secs(3)).await;
            assert_eq!(fixture.entries("/token").len(), after, "a refresh after the connection was dropped");
        });
    }

    /// What an MCP request does with `client`'s token: sends it, and lets rmcp
    /// recover from a 401 on its own.
    async fn ask_the_server(client: &AuthClient<reqwest13::Client>, url: &str) -> Result<(), String> {
        use rmcp::transport::streamable_http_client::StreamableHttpClient;
        let ping = serde_json::from_value(json!({ "jsonrpc": "2.0", "id": 1, "method": "tools/list" })).unwrap();
        client
            .post_message(url.into(), ping, None, None, Default::default())
            .await
            .map(|_| ())
            .map_err(|e| e.to_string())
    }

    /// janhq/jan#9755: a refresh rmcp makes itself, after the server answers a
    /// token that is not due with 401, reaches the secret store. The provider
    /// rotates, so the refresh token stored at sign-in is spent by it.
    #[test]
    fn a_refresh_the_server_forces_is_stored_with_its_rotated_refresh_token() {
        let dir = isolated();
        let fixture = OauthFixture::start(&["--accept", "rt-0", "--rotate"]);
        save(dir.path(), "srv", &fixture_creds(&fixture, "at-revoked", "rt-0", 3600)).unwrap();
        let (url, config) = (fixture.url(), http());
        let connect = || authorized_client(dir.path(), "srv", &url, &config, reqwest13::Client::new());
        let refresh_token = || {
            load(dir.path(), "srv").unwrap().tokens.refresh_token().unwrap().secret().clone()
        };
        runtime().block_on(async {
            let client = connect().await.unwrap().expect("an authorized client");
            ask_the_server(&client, &url).await.expect("answered after one silent refresh");
            assert_eq!(refresh_token(), "rt-1", "the rotated token is the stored one");
            assert_eq!(load(dir.path(), "srv").unwrap().tokens.access_token().secret(), "refreshed-access-1");

            // A second connection made from the old record (another session)
            // takes the rotated token instead of sending the spent one.
            let other = connect().await.unwrap().expect("an authorized client");
            other.auth_manager.lock().await.refresh_token().await.expect("not a spent token");
            assert_eq!(refresh_token(), "rt-2");
            client.auth_manager.lock().await.refresh_token().await.expect("not a spent token");
            assert_eq!(refresh_token(), "rt-3");
        });
        assert!(fixture.entries("/token").iter().all(|e| e["outcome"] == "issued"), "{:?}", fixture.entries("/token"));
    }

    /// Signing out while a connection is live is final: its next refresh does
    /// not write the record back.
    #[test]
    fn a_late_refresh_does_not_undo_a_sign_out() {
        let dir = isolated();
        let fixture = OauthFixture::start(&["--accept", "rt-0", "--rotate"]);
        save(dir.path(), "srv", &fixture_creds(&fixture, "at-old", "rt-0", 3600)).unwrap();
        runtime().block_on(async {
            let client = authorized_client(dir.path(), "srv", &fixture.url(), &http(), reqwest13::Client::new())
                .await
                .unwrap()
                .expect("an authorized client");
            assert!(clear(dir.path(), "srv").unwrap());
            client.auth_manager.lock().await.refresh_token().await.unwrap();
        });
        assert!(load(dir.path(), "srv").is_none(), "signed back in by a refresh");
    }

    /// A secret store that cannot be read is not a sign-out: the rotated token
    /// is still written, or the next start would send the spent one.
    #[test]
    fn a_refresh_is_stored_when_the_record_cannot_be_read() {
        let dir = isolated();
        let fixture = OauthFixture::start(&["--accept", "rt-0", "--rotate"]);
        save(dir.path(), "srv", &fixture_creds(&fixture, "at-old", "rt-0", 3600)).unwrap();
        runtime().block_on(async {
            let client = authorized_client(dir.path(), "srv", &fixture.url(), &http(), reqwest13::Client::new())
                .await
                .unwrap()
                .expect("an authorized client");
            // The index still names the record, as with a locked keychain.
            provider_secrets::lose_file_secrets();
            assert!(load(dir.path(), "srv").is_none());
            client.auth_manager.lock().await.refresh_token().await.unwrap();
        });
        let after = load(dir.path(), "srv").expect("the refreshed record");
        assert_eq!(after.tokens.refresh_token().unwrap().secret(), "rt-1");
    }

    /// AH-135 on a live connection: a refresh that widens the grant is refused,
    /// neither stored nor sent.
    #[test]
    fn a_live_refresh_that_widens_the_grant_is_not_kept() {
        let dir = isolated();
        let fixture = OauthFixture::start(&["--accept", "rt-good", "--refresh-scope", "mcp:read mcp:admin"]);
        let stored = fixture_creds(&fixture, "at-old", "rt-good", 3600)
            .with_scopes(strings(&["mcp:read"]), strings(&["mcp:read"]));
        save(dir.path(), "srv", &stored).unwrap();
        let config = scoped(&fixture, &["mcp:read"]);
        runtime().block_on(async {
            let client = authorized_client(dir.path(), "srv", &fixture.url(), &config, reqwest13::Client::new())
                .await
                .unwrap()
                .expect("an authorized client");
            let refused = client.auth_manager.lock().await.refresh_token().await.expect_err("a widened refresh");
            assert!(refused.to_string().contains("mcp:admin"), "{refused}");
            assert_eq!(client.get_access_token().await.unwrap(), "at-old");
        });
        let after = load(dir.path(), "srv").unwrap();
        assert_eq!(after.tokens.access_token().secret(), "at-old");
        assert_eq!(after.granted_scopes, strings(&["mcp:read"]));
    }

    /// AH-134: a provider that does not resend the refresh token on refresh
    /// (RFC 6749 section 6) keeps the one it issued: it is stored, and the live
    /// connection can refresh again with it.
    #[test]
    fn a_refresh_that_omits_the_refresh_token_keeps_the_previous_one() {
        let dir = isolated();
        let fixture = OauthFixture::start(&["--accept", "rt-kept", "--expires-in", "62", "--omit-refresh"]);
        save(dir.path(), "srv", &fixture_creds(&fixture, "at-old", "rt-kept", 30)).unwrap();
        runtime().block_on(async {
            let client = authorized_client(dir.path(), "srv", &fixture.url(), &http(), reqwest13::Client::new())
                .await
                .unwrap()
                .expect("an authorized client");
            let stored = load(dir.path(), "srv").unwrap();
            assert_eq!(stored.tokens.access_token().secret(), "refreshed-access-1");
            assert_eq!(stored.tokens.refresh_token().map(|t| t.secret().as_str()), Some("rt-kept"));
            // The refresher refreshes again through the live connection, which
            // is only possible if the carried token reached it.
            let deadline = std::time::Instant::now() + Duration::from_secs(20);
            while fixture.entries("/token").iter().filter(|e| e["outcome"] == "issued").count() < 3 {
                assert!(std::time::Instant::now() < deadline, "the connection could not refresh again: {:?}", fixture.entries("/token"));
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            assert!(fixture.entries("/token").iter().all(|e| e["refresh_token"] == "rt-kept"));
            drop(client);
        });
    }

    /// #121: a record another process stored is adopted only when it is for
    /// the same client, resource and scopes, and is not itself due.
    #[test]
    fn a_fresh_record_from_another_process_is_adopted() {
        let url = "https://mcp.example.invalid/mcp";
        let fresh = StoredCredentials::from_exchange("c".into(), tokens(Some(3600), true), url.into());
        assert!(rotated_elsewhere(Some(fresh.clone()), "c", url, &[]).is_some());
        assert!(rotated_elsewhere(None, "c", url, &[]).is_none());
        let due = StoredCredentials::from_exchange("c".into(), tokens(Some(30), true), url.into());
        assert!(rotated_elsewhere(Some(due), "c", url, &[]).is_none(), "a due record is no newer");
        assert!(rotated_elsewhere(Some(fresh.clone()), "other", url, &[]).is_none());
        assert!(rotated_elsewhere(Some(fresh.clone()), "c", "https://elsewhere.invalid/mcp", &[]).is_none());
        assert!(rotated_elsewhere(Some(fresh), "c", url, &["write".to_string()]).is_none());
    }

    /// #121: when another process has already refreshed and stored new tokens,
    /// a due refresher takes them instead of spending the rotated refresh token.
    #[test]
    fn a_refresher_adopts_tokens_another_process_refreshed() {
        let dir = isolated();
        let fixture = OauthFixture::start(&["--accept", "rt-good", "--expires-in", "62"]);
        // Due two seconds after connecting.
        save(dir.path(), "srv", &fixture_creds(&fixture, "at-first", "rt-good", 62)).unwrap();
        runtime().block_on(async {
            let client = authorized_client(dir.path(), "srv", &fixture.url(), &http(), reqwest13::Client::new())
                .await
                .unwrap()
                .expect("an authorized client");
            // The other process wins the race and stores its rotated set.
            save(dir.path(), "srv", &fixture_creds(&fixture, "at-other", "rt-other", 3600)).unwrap();
            let deadline = std::time::Instant::now() + Duration::from_secs(20);
            while client.get_access_token().await.unwrap() != "at-other" {
                assert!(std::time::Instant::now() < deadline, "the stored tokens were never adopted");
                tokio::time::sleep(Duration::from_millis(200)).await;
            }
            assert!(fixture.entries("/token").is_empty(), "refreshed anyway: {:?}", fixture.entries("/token"));
            drop(client);
        });
    }

    #[test]
    fn keeping_the_refresh_token_only_fills_a_gap() {
        let with = tokens(Some(60), true);
        let (kept, carried) = keep_refresh_token(tokens(Some(60), false), &with);
        assert!(carried && kept.refresh_token().is_some());
        let mut newer = tokens(Some(60), false);
        newer.set_refresh_token(Some(RefreshToken::new("rt-2".to_string())));
        let (kept, carried) = keep_refresh_token(newer, &with);
        assert!(!carried);
        assert_eq!(kept.refresh_token().unwrap().secret(), "rt-2", "a new refresh token wins");
        let (kept, carried) = keep_refresh_token(tokens(Some(60), false), &tokens(Some(60), false));
        assert!(!carried && kept.refresh_token().is_none());
    }

    /// AH-134 refusal: a refresh the provider refuses is a typed
    /// authentication error, and the stored tokens are left as they were.
    #[test]
    fn a_refused_refresh_is_a_typed_error_and_keeps_the_stored_tokens() {
        let dir = isolated();
        let fixture = OauthFixture::start(&["--accept", "a-different-token"]);
        save(dir.path(), "srv", &fixture_creds(&fixture, "at-old", "rt-revoked", 10)).unwrap();
        let err = runtime()
            .block_on(authorized_client(dir.path(), "srv", &fixture.url(), &http(), reqwest13::Client::new()))
            .expect_err("a refused refresh is an error");
        assert_eq!(err.kind(), ErrorKind::Authentication);
        assert!(err.message().contains("re-authenticate"), "{err}");
        assert_eq!(fixture.entries("/token")[0]["outcome"], "refused");
        assert_eq!(load(dir.path(), "srv").unwrap().tokens.access_token().secret(), "at-old");
        assert_eq!(live_refreshers(dir.path(), "srv"), 0, "no refresher for a refused connection");
    }

    #[test]
    fn expiry_uses_the_clock_not_the_original_lifetime() {
        // The window rmcp's own check misses: a token whose `expires_in` still
        // reads 3600s but whose absolute deadline has passed.
        let mut c = creds(Some(3600), true, "https://x");
        assert!(!c.is_expired());
        c.expires_at = Some(now_secs());
        assert!(c.is_expired());
        // Inside the refresh skew counts as expired.
        c.expires_at = Some(now_secs() + EXPIRY_SKEW.as_secs() / 2);
        assert!(c.is_expired());
        // A response with no `expires_in` never expires on its own.
        c.expires_at = None;
        assert!(!c.is_expired());
    }

    #[test]
    fn status_reports_each_case() {
        let dir = isolated();
        let http = json!({ "type": "http", "url": "https://x/mcp" });

        assert_eq!(
            status(dir.path(), "s", &json!({ "command": "npx", "args": [] })),
            AuthStatus::NotApplicable
        );
        assert_eq!(status(dir.path(), "s", &http), AuthStatus::Unauthenticated);

        assert_eq!(
            status(
                dir.path(),
                "s",
                &json!({
                    "type": "http",
                    "url": "https://x/mcp",
                    "headers": { "authorization": "Bearer hand-written" }
                })
            ),
            AuthStatus::StaticHeader
        );

        save(dir.path(), "s", &creds(Some(3600), true, "https://x/mcp")).unwrap();
        assert!(matches!(
            status(dir.path(), "s", &http),
            AuthStatus::Authenticated { .. }
        ));

        // Tokens issued for a url the server no longer points at.
        assert_eq!(
            status(
                dir.path(),
                "s",
                &json!({ "type": "http", "url": "https://moved/mcp" })
            ),
            AuthStatus::StaleResource
        );

        save(dir.path(), "s", &creds(Some(0), true, "https://x/mcp")).unwrap();
        assert!(matches!(
            status(dir.path(), "s", &http),
            AuthStatus::Expired {
                renewable: true,
                expires_at: Some(_),
                ..
            }
        ));
        save(dir.path(), "s", &creds(Some(0), false, "https://x/mcp")).unwrap();
        assert!(matches!(
            status(dir.path(), "s", &http),
            AuthStatus::Expired {
                renewable: false,
                expires_at: Some(_),
                ..
            }
        ));
    }

    #[test]
    fn an_empty_static_header_is_not_a_credential() {
        // A user who cleared the value out of the form still wants OAuth.
        assert!(!has_static_authorization(
            &json!({ "headers": { "Authorization": "  " } })
        ));
        assert!(has_static_authorization(
            &json!({ "headers": { "Authorization": "Bearer t" } })
        ));
    }

    #[test]
    fn a_static_header_short_circuits_the_authorized_client() {
        let dir = isolated();
        save(dir.path(), "s", &creds(Some(3600), true, "https://x/mcp")).unwrap();
        let config = json!({
            "type": "http",
            "url": "https://x/mcp",
            "headers": { "Authorization": "Bearer hand-written" }
        });
        // No network: a static header is answered before discovery is attempted.
        let got = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(authorized_client(
                dir.path(),
                "s",
                "https://x/mcp",
                &config,
                reqwest13::Client::new(),
            ));
        assert!(matches!(got, Ok(None)));
    }

    #[test]
    fn a_url_change_refuses_the_stored_token_instead_of_sending_it() {
        let dir = isolated();
        save(dir.path(), "s", &creds(Some(3600), true, "https://old/mcp")).unwrap();
        let config = json!({ "type": "http", "url": "https://new/mcp" });
        let got = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
            .unwrap()
            .block_on(authorized_client(
                dir.path(),
                "s",
                "https://new/mcp",
                &config,
                reqwest13::Client::new(),
            ));
        let err = got.expect_err("stale resource is an error, not a silent skip");
        assert_eq!(err.kind(), ErrorKind::Authentication);
        assert!(err.message().contains("https://old/mcp"), "{err}");
    }

    #[test]
    fn callback_query_parsing() {
        let ok = parse_callback_query("code=abc&state=xyz", "").unwrap().unwrap();
        assert_eq!(ok.code, "abc");
        assert_eq!(ok.state, "xyz");

        // Percent-encoding is decoded, not passed through.
        let enc = parse_callback_query("code=a%2Bb&state=s%2F1", "")
            .unwrap()
            .unwrap();
        assert_eq!(enc.code, "a+b");
        assert_eq!(enc.state, "s/1");

        // An unrelated request is not the redirect: keep waiting.
        assert!(parse_callback_query("", "").is_none());
        assert!(parse_callback_query("favicon=1", "").is_none());

        // `Callback` deliberately has no `Debug` (it holds an authorization
        // code), so the error cases are matched rather than `unwrap_err`'d.
        let denied = err_of(parse_callback_query(
            "error=access_denied&error_description=nope&state=xyz",
            "xyz",
        ));
        assert!(denied.contains("access_denied"), "{denied}");
        assert!(denied.contains("nope"), "{denied}");

        let no_state = err_of(parse_callback_query("code=abc", ""));
        assert!(no_state.contains("state"), "{no_state}");

        // An unverifiable error must not kill a sign-in that is still in
        // flight: any request can reach the open loopback port.
        assert!(parse_callback_query("error=access_denied", "").is_none());

        // Jozkah/jan#218: a request naming some other state is not this
        // flow's redirect, error or code alike -- keep waiting.
        assert!(parse_callback_query("error=access_denied&state=forged", "issued").is_none());
        assert!(parse_callback_query("code=abc&state=forged", "issued").is_none());
        assert!(parse_callback_query("code=abc&state=issued", "issued").is_some());
        // A code with no state is never accepted, and does not abort a flow
        // that issued one.
        assert!(parse_callback_query("code=abc", "issued").is_none());
    }

    #[test]
    fn the_callback_page_escapes_provider_text() {
        let outcome = parse_callback_query(
            "error=bad&error_description=%3Cimg%20src%3Dx%20onerror%3Dalert(1)%3E&state=s",
            "s",
        );
        let page = callback_page(&outcome);
        assert!(!page.contains("<img"), "{page}");
        assert!(page.contains("&lt;img"), "{page}");
    }

    /// The redirect is answered and the code extracted over a real socket, so
    /// the keep-alive select in `accept_callback` is exercised rather than
    /// assumed.
    #[test]
    fn the_loopback_listener_answers_the_redirect_and_yields_the_code() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let listener =
                tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
                    .await
                    .unwrap();
            let port = listener.local_addr().unwrap().port();
            let waiter = tokio::spawn(async move { accept_callback(&listener, "s1").await });

            let client = reqwest::Client::new();
            // A probe that is not the redirect must not end the wait.
            let probe = client
                .get(format!("http://127.0.0.1:{port}/favicon.ico"))
                .send()
                .await
                .unwrap();
            assert_eq!(probe.status(), 404);

            // Jozkah/jan#218: a drive-by with a forged state, error or code,
            // must not end the wait either.
            for forged in ["error=access_denied&state=forged", "code=evil&state=forged"] {
                let hit = client
                    .get(format!("http://127.0.0.1:{port}/callback?{forged}"))
                    .send()
                    .await
                    .unwrap();
                assert_eq!(hit.status(), 404, "{forged}");
            }

            let hit = client
                .get(format!("http://127.0.0.1:{port}/callback?code=c1&state=s1"))
                .send()
                .await
                .unwrap();
            assert_eq!(hit.status(), 200);
            assert!(hit.text().await.unwrap().contains("Signed in"));

            let got = waiter.await.unwrap().unwrap();
            assert_eq!(got.code, "c1");
            assert_eq!(got.state, "s1");
        });
    }

    /// A socket that connects and never sends a request must not hold the
    /// listener while the real redirect waits (NET-023).
    #[test]
    fn a_stalled_connection_does_not_block_the_redirect() {
        let rt = tokio::runtime::Builder::new_multi_thread()
            .worker_threads(2)
            .enable_all()
            .build()
            .unwrap();
        rt.block_on(async {
            let listener =
                tokio::net::TcpListener::bind(SocketAddr::from((Ipv4Addr::LOCALHOST, 0)))
                    .await
                    .unwrap();
            let port = listener.local_addr().unwrap().port();
            let waiter = tokio::spawn(async move { accept_callback(&listener, "s1").await });

            let _stalled = tokio::net::TcpStream::connect(("127.0.0.1", port))
                .await
                .unwrap();
            let hit = tokio::time::timeout(
                std::time::Duration::from_secs(3),
                reqwest::Client::new()
                    .get(format!("http://127.0.0.1:{port}/callback?code=c1&state=s1"))
                    .send(),
            )
            .await
            .expect("redirect was blocked behind the stalled socket")
            .unwrap();
            assert_eq!(hit.status(), 200);
            assert_eq!(waiter.await.unwrap().unwrap().code, "c1");
        });
    }
}
