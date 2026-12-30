//! OS-level confinement for the `bash` tool.
//!
//! The static command scan in [`super::cmdscan`] bounds *which* commands run; this
//! module bounds what they can reach once running. Three properties, identical on
//! every backend:
//!
//! - reads: everything except `$HOME`, with the thread workspace carved back in
//!   (it lives under `$HOME`, so the carve-out is what keeps the sandbox usable
//!   while `settings.json`, provider keys, and the rest of the Jan data folder
//!   stay unreadable). The CLI can opt into `home_readonly`, which instead
//!   mounts `$HOME` read-only so `git`/`ssh` credential helpers work. Reads
//!   outside `$HOME` stay open because a process cannot start without its
//!   interpreter, loader, and libraries.
//! - writes: the thread workspace and a private temp dir, nothing else.
//! - network: denied unless explicitly allowed.
//! - the agent's own `<workspace>/.jan` state directory is hidden even though it
//!   sits inside the workspace ([`Policy::hide_roots`]); AppContainer is the one
//!   backend that cannot express it.
//!
//! AppContainer is stricter than that on reads: it can only read what grants
//! `ALL APPLICATION PACKAGES`, which covers the system directories a process
//! needs to start but not, say, a second data drive. Stricter is safe here -- the
//! properties above are the floor, not the ceiling.
//!
//! Backends follow the approach in openai/codex `codex-rs/sandboxing`: Seatbelt
//! (`sandbox-exec`) on macOS, bubblewrap on Linux, AppContainer on Windows. The
//! Unix backends wrap the shell argv, so unlike codex they need no helper binary.
//! Windows has no argv to wrap -- see [`super::appcontainer`], which re-execs this
//! binary because the confinement is a `CreateProcessW` token attribute.

use std::collections::HashMap;
use std::path::{Component, Path, PathBuf};
use std::sync::{Mutex, OnceLock};

use super::appcontainer;
use super::fs_policy::{self, FsConfig, FsRules};
use super::sandbox_integrity;
use super::proc::{self, OriginRoots, ProbeOutcome, ShellConfig, ShellReport};

/// `sandbox-exec` is only trusted at its absolute system path: resolving it via
/// `PATH` would let anything that can prepend to `PATH` defeat the sandbox.
#[cfg(target_os = "macos")]
const SEATBELT: &str = "/usr/bin/sandbox-exec";

#[derive(Hash, Debug, Clone, Copy, PartialEq, Eq)]
pub enum Backend {
    Seatbelt,
    Bubblewrap,
    AppContainer,
    /// No enforcement available. `bash` is withheld rather than run unconfined.
    None,
}

impl Backend {
    pub fn enforces(self) -> bool {
        self != Backend::None
    }

    pub fn as_str(self) -> &'static str {
        match self {
            Backend::Seatbelt => "seatbelt",
            Backend::Bubblewrap => "bubblewrap",
            Backend::AppContainer => "appcontainer",
            Backend::None => "none",
        }
    }
}

#[derive(Debug, Clone)]
pub struct Policy {
    /// The thread workspace: the only path that stays both readable and writable.
    pub workspace: PathBuf,
    /// The agent's data-folder root. On the desktop this is the Jan data folder
    /// (holding the permanent store, `settings.json`, and model files); it is
    /// masked from the sandbox like `$HOME`, because a relocated `JAN_DATA_FOLDER`
    /// outside `$HOME` would otherwise leave all of it readable by the shell. The
    /// CLI leaves this unset: there the project itself is the workspace, so
    /// masking it would hide the very files the agent works on.
    pub mask_roots: Vec<PathBuf>,
    pub allow_network: bool,
    /// Paths to hide from the shell: the agent's own `<project>/.jan` state
    /// directory, and the `.jan` of every write root (a managed worktree or a
    /// repository edited in place keeps the project's agent policy and hooks
    /// there). The workspace and write-root binds make those reachable, so
    /// hiding them needs a rule layered on top -- see [`Policy::with_hide_root`].
    pub hide_roots: Vec<PathBuf>,
    /// Expose `$HOME` to the sandboxed shell read-only instead of hiding it.
    /// The CLI turns this on so helpers that read the user's home (`git`/`ssh`
    /// credential helpers, `~/.ssh/config`, `~/.netrc`) work, while writes stay
    /// confined to the workspace at the mount/policy layer. Off by default: the
    /// desktop keeps the full isolation so `settings.json` and provider keys
    /// stay out of the shell's reach.
    pub home_readonly: bool,
    /// A session-scoped host directory the shell may write to for the whole run,
    /// instead of a scratch that vanishes between commands. It is reached by its
    /// real path under every backend, so an escalated (unsandboxed) command and
    /// the filesystem tools see the same files: bubblewrap binds it at that path
    /// (`/tmp` stays a throwaway tmpfs); Seatbelt grants it by `SCRATCH`
    /// parameter; AppContainer grants it an ACE.
    /// The directory must already exist before the sandbox is built (the
    /// backends reference it, they do not create it).
    pub scratch_root: Option<PathBuf>,
    /// Folders the user attached read-only. Bound after the `$HOME`/data-folder
    /// masks (so a project under either survives) and before the workspace bind
    /// (so one can never shadow the only writable path).
    pub read_roots: Vec<PathBuf>,
    /// Repositories the user explicitly authorized this session to edit.
    ///
    /// Kept apart from [`Self::read_roots`] for the same reason the tool gate
    /// keeps two lists: attaching a folder is what makes it readable, and only
    /// a confirmation naming that exact folder makes it writable. A root
    /// arrives here from `SessionGrants`, which the model cannot influence.
    ///
    /// The file tools and the shell must agree about this set. A shell that
    /// could write where `write`/`edit` are refused — or the reverse — would
    /// make the access mode a statement about one of them rather than about
    /// the run.
    pub write_roots: Vec<PathBuf>,
    /// Where the shell starts, when that is not `workspace`: the managed
    /// worktree a run writes to. Always one of `write_roots`
    /// ([`Policy::with_start_dir`] ignores anything else), so the shell never
    /// starts somewhere it was not granted.
    pub start_dir: Option<PathBuf>,
    /// Folders granted to the file tools that this backend cannot open to the
    /// shell (on AppContainer, anything but a Flint-owned worktree). Not a
    /// permission: only named in failure notes, so a model told "Access is
    /// denied" there stops retrying from the shell instead of asking again for
    /// access it already has.
    pub unreachable_grants: Vec<PathBuf>,
    /// Attached read-only folders the backend refuses to open to the shell at
    /// all (on AppContainer, those `appcontainer::grant_refusal` names, which
    /// the helper skips). Not a permission: only named in failure notes.
    pub unreachable_read_grants: Vec<PathBuf>,
    /// Attached folders as the user or model spelled them, each with the real
    /// folder it resolves to, when the two differ (`/home/u/Music/x` where
    /// `/home` is a link to `/var/home` and `~/Music` one to another disk, as
    /// on Fedora Atomic). The roots are bound at the real path; on Linux the
    /// links on the way that sit in a folder the sandbox masks (`$HOME`) are
    /// recreated so the spelling resolves too, and a failure that names the
    /// spelling gets a note saying where the folder is mounted.
    pub link_aliases: Vec<(PathBuf, PathBuf)>,
    /// The spawn holds its folder grants for as long as it runs (a confined
    /// MCP server) instead of as the session shell. Only AppContainer, whose
    /// grants outlive a spawn, reads it.
    pub own_grant_holder: bool,
    /// `[tools.fs]`: the configured allow/deny lists. Resolved against the rest
    /// of the policy by [`fs_rules`] when a backend builds its rules, never
    /// earlier, so the workspace and the other layers are known by then.
    pub fs: FsConfig,
    /// The project's own package-cache folder on Linux and macOS (see
    /// `workspace::pkg_cache_dir`): writable to the shell, and every name in
    /// [`PKG_CACHE_ENV`] points into it. Package managers' defaults sit in a
    /// `$HOME` the sandbox masks or makes read-only, so without it a build
    /// re-downloads on every call or fails. Must exist before the sandbox is
    /// built. Windows keeps its caches in the synthetic home (`win_env`).
    pub pkg_cache: Option<PathBuf>,
}

/// Where package managers keep their caches in a sandboxed command on Linux
/// and macOS: each name, and its folder under [`Policy::pkg_cache`]. Set only
/// inside the sandbox, so an unconfined command keeps the user's real caches
/// and a download made in a sandbox never feeds a later unsandboxed build.
/// `CARGO_HOME` is left out: it also holds the user's cargo config and, with
/// rustup, the toolchain proxies.
pub const PKG_CACHE_ENV: &[(&str, &str)] = &[
    // XDG-aware tools (pip, uv, pnpm's cache and many more) on Linux.
    #[cfg(target_os = "linux")]
    ("XDG_CACHE_HOME", "xdg-cache"),
    ("npm_config_cache", "npm"),
    ("YARN_CACHE_FOLDER", "yarn-cache"),
    ("COREPACK_HOME", "corepack"),
    ("pnpm_config_store_dir", "pnpm-store"),
    ("pnpm_config_cache_dir", "pnpm-cache"),
    ("PIP_CACHE_DIR", "pip"),
    ("UV_CACHE_DIR", "uv"),
    ("GOCACHE", "go-build"),
    ("GOMODCACHE", "go-mod"),
    ("GRADLE_USER_HOME", "gradle"),
    ("CCACHE_DIR", "ccache"),
    ("SCCACHE_DIR", "sccache"),
    ("DENO_DIR", "deno"),
    ("BUN_INSTALL_CACHE_DIR", "bun-cache"),
];

/// The package-cache variables a sandboxed shell under `policy` gets, each with
/// its folder. Empty without a package cache.
pub fn pkg_cache_env(policy: &Policy) -> Vec<(&'static str, PathBuf)> {
    match &policy.pkg_cache {
        Some(dir) => PKG_CACHE_ENV.iter().map(|(name, sub)| (*name, dir.join(sub))).collect(),
        None => Vec::new(),
    }
}

impl Policy {
    pub fn new(workspace: &Path, allow_network: bool) -> Self {
        Self {
            workspace: workspace.to_path_buf(),
            mask_roots: Vec::new(),
            allow_network,
            hide_roots: Vec::new(),
            home_readonly: false,
            scratch_root: None,
            read_roots: Vec::new(),
            write_roots: Vec::new(),
            start_dir: None,
            unreachable_grants: Vec::new(),
            unreachable_read_grants: Vec::new(),
            link_aliases: Vec::new(),
            own_grant_holder: false,
            fs: FsConfig::default(),
            pkg_cache: None,
        }
    }

    /// Give the shell the project's package-cache folder; see
    /// [`Policy::pkg_cache`]. The folder must already exist.
    pub fn with_pkg_cache(mut self, dir: &Path) -> Self {
        self.pkg_cache = Some(dir.to_path_buf());
        self
    }

    /// Apply the configured `[tools.fs]` lists. See [`Policy::fs`].
    pub fn with_fs_config(mut self, fs: FsConfig) -> Self {
        self.fs = fs;
        self
    }

    /// Record grants the shell cannot reach. See [`Policy::unreachable_grants`].
    pub fn with_unreachable_grants(mut self, roots: Vec<PathBuf>) -> Self {
        self.unreachable_grants = roots;
        self
    }

    /// Record read-only grants the shell cannot open. See
    /// [`Policy::unreachable_read_grants`].
    pub fn with_unreachable_read_grants(mut self, roots: Vec<PathBuf>) -> Self {
        self.unreachable_read_grants = roots;
        self
    }

    /// Record how attached folders were spelled. See [`Policy::link_aliases`].
    pub fn with_link_aliases(mut self, aliases: Vec<(PathBuf, PathBuf)>) -> Self {
        self.link_aliases = aliases;
        self
    }

    /// Hold folder grants for as long as this spawn runs. See
    /// [`Policy::own_grant_holder`].
    pub fn with_own_grant_holder(mut self) -> Self {
        self.own_grant_holder = true;
        self
    }

    /// Start the shell in `dir`, which must already be one of the write roots;
    /// anything else leaves the start at the workspace.
    pub fn with_start_dir(mut self, dir: &Path) -> Self {
        if self.write_roots.iter().any(|r| r == dir) {
            self.start_dir = Some(dir.to_path_buf());
        }
        self
    }

    /// The directory the shell starts in.
    pub fn start_dir(&self) -> &Path {
        self.start_dir.as_deref().unwrap_or(&self.workspace)
    }

    /// Authorize the shell to write under `write_roots`, as the file tools are.
    pub fn with_write_roots(mut self, write_roots: Vec<PathBuf>) -> Self {
        self.write_roots = write_roots;
        self
    }

    /// Attach read-only roots. See [`Policy::read_roots`] for why their bind
    /// order relative to the masks and the workspace is load-bearing.
    pub fn with_read_roots(mut self, read_roots: Vec<PathBuf>) -> Self {
        self.read_roots = read_roots;
        self
    }

    /// Mask `mask_root` from the sandboxed shell. The desktop data folder holds
    /// the permanent memory/skills store and `settings.json` with provider keys;
    /// masking it keeps a relocated data folder out of the shell's reach. The
    /// thread workspace (nested under it) is re-bound on top so it survives.
    pub fn with_mask_root(mut self, mask_root: &Path) -> Self {
        let root = mask_root.to_path_buf();
        if !self.mask_roots.contains(&root) {
            self.mask_roots.push(root);
        }
        self
    }

    /// Hide `hide_root` from the sandboxed shell. Applied after the workspace is
    /// bound/allowed, so it wins over it: the gate's token scan of the command
    /// string is best-effort, and this is what makes `.jan` unreachable to the
    /// spellings a scan cannot see (`cd .jan`, `$(echo ...)`, a script the shell
    /// writes and runs). Not enforced on AppContainer, where the workspace is
    /// granted by an ACE and carving a subpath back out would mean writing a deny
    /// ACE onto the user's directory; there the scan stands alone.
    ///
    /// May be called more than once; every path given is hidden, a repeat is
    /// ignored.
    pub fn with_hide_root(mut self, hide_root: &Path) -> Self {
        if !self.hide_roots.iter().any(|h| h == hide_root) {
            self.hide_roots.push(hide_root.to_path_buf());
        }
        self
    }

    /// Expose `$HOME` read-only instead of masking it. See [`Policy::home_readonly`].
    pub fn with_home_readonly(mut self, home_readonly: bool) -> Self {
        self.home_readonly = home_readonly;
        self
    }

    /// Expose `scratch_root` to the shell so scratch files persist across `bash`
    /// calls in a session instead of being discarded with each private tmpfs.
    /// See [`Policy::scratch_root`]. The directory must already exist (the
    /// caller creates and owns its lifecycle).
    pub fn with_scratch_root(mut self, scratch_root: &Path) -> Self {
        self.scratch_root = Some(scratch_root.to_path_buf());
        self
    }
}

/// The user's home directory, or `None` when it is unset or degenerate. A `/`
/// home would hide the whole filesystem, so it is treated as absent.
fn home_dir() -> Option<PathBuf> {
    #[cfg(windows)]
    let raw = std::env::var_os("USERPROFILE");
    #[cfg(not(windows))]
    let raw = std::env::var_os("HOME");
    let path = PathBuf::from(raw?);
    if path.parent().is_none() || path.as_os_str().is_empty() {
        return None;
    }
    Some(path)
}

/// Can this backend confine a shell to a repository the user authorized?
///
/// Direct editing is only offered where the shell and the file tools can be
/// held to the same roots. A backend that can grant one but not the other
/// would make "Jan can modify files in this exact folder" true of `write` and
/// false of `bash`, which is not a feature — it is a wrong answer.
///
/// Seatbelt takes a subpath rule per root and bubblewrap a read-write bind, so
/// both express it directly. AppContainer grants the container's SID an
/// inheritable ACE on each authorized folder, recorded so exactly those ACEs
/// are withdrawn when the grant goes (see `appcontainer::revoke_roots`), and
/// refuses drive roots, the profile and system folders
/// (`appcontainer::grant_refusal`).
pub fn supports_write_roots(backend: Backend) -> bool {
    match backend {
        Backend::Seatbelt | Backend::Bubblewrap | Backend::AppContainer => true,
        // Nothing enforces anything; `bash` is withheld entirely.
        Backend::None => false,
    }
}

/// Can this backend confine a shell to a folder *Jan owns*?
///
/// A narrower question than [`supports_write_roots`], and AppContainer can
/// answer yes to it. Granting a write ACE on the user's own repository is what
/// this backend refuses to do; granting one on a managed worktree under Jan's
/// data folder is the same thing it already does for the thread workspace.
/// That is what makes Managed worktree mode possible on Windows while editing
/// the user's own folder directly stays unavailable there.
pub fn supports_owned_write_roots(backend: Backend) -> bool {
    match backend {
        Backend::Seatbelt | Backend::Bubblewrap | Backend::AppContainer => true,
        Backend::None => false,
    }
}

/// Whether the shell can be held to exactly `roots` on `backend`.
///
/// Every backend that exists, AppContainer included, holds the shell to any
/// set of write roots, so this is [`supports_write_roots`]; `roots` and
/// `owned` (where Jan's managed worktrees live) no longer narrow it.
pub fn can_confine_write_roots(backend: Backend, _roots: &[PathBuf], _owned: Option<&Path>) -> bool {
    supports_write_roots(backend)
}

/// The active backend, probed once. Probing runs a subprocess on Linux, so it is
/// cached for the life of the process.
pub fn backend() -> Backend {
    static BACKEND: std::sync::Mutex<Option<Backend>> = std::sync::Mutex::new(None);
    if let Some(cached) = *BACKEND.lock().unwrap_or_else(|e| e.into_inner()) {
        return cached;
    }
    // Probed without the lock held (F07-008): a slow first probe must not
    // stall every other caller behind it. Concurrent first callers may each
    // probe; the first answer written is the one everyone keeps.
    let (found, cacheable) = detect_cacheable();
    // A probe that timed out says nothing about whether bubblewrap works (a
    // loaded machine, a cold disk), so it is retried on the next call instead
    // of withholding the sandbox for the whole session.
    if cacheable {
        return *BACKEND.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert(found);
    }
    found
}

/// [`detect`] plus whether the answer may be remembered.
fn detect_cacheable() -> (Backend, bool) {
    #[cfg(target_os = "linux")]
    {
        if !matches!(
            crate::compat_env::var_os("AGENT_SANDBOX"),
            Some(f) if f.eq_ignore_ascii_case("none") || f.eq_ignore_ascii_case("off")
        ) {
            let (chosen, cacheable) = select_bwrap();
            if chosen.is_some() {
                return (Backend::Bubblewrap, true);
            }
            return (Backend::None, cacheable);
        }
    }
    (detect(), true)
}

fn detect() -> Backend {
    // Escape hatch for CI and for users on kernels where the probe is wrong.
    // Only ever loosens to `None`, which withholds the tool: it cannot be used
    // to run commands unconfined.
    if let Some(forced) = crate::compat_env::var_os("AGENT_SANDBOX") {
        if forced.eq_ignore_ascii_case("none") || forced.eq_ignore_ascii_case("off") {
            return Backend::None;
        }
    }
    #[cfg(target_os = "macos")]
    {
        if Path::new(SEATBELT).is_file() {
            return Backend::Seatbelt;
        }
        Backend::None
    }
    #[cfg(target_os = "linux")]
    {
        if select_bwrap().0.is_some() {
            Backend::Bubblewrap
        } else {
            Backend::None
        }
    }
    #[cfg(windows)]
    {
        if appcontainer::available() {
            return Backend::AppContainer;
        }
        Backend::None
    }
    #[cfg(not(any(target_os = "macos", target_os = "linux", windows)))]
    {
        Backend::None
    }
}

/// Where the session scratch is reachable from *inside* the sandbox, which is
/// what the shell's `TMPDIR`/`TMP`/`TEMP` must name: its real path under every
/// backend (bubblewrap binds it there, Seatbelt and AppContainer mount
/// nothing), the same name the filesystem tools and an escalated command use,
/// so a file written by `bash` can be read back by `read`. `None` when the
/// caller set no scratch: the shell then keeps the host's own temp dir.
pub fn scratch_env_path(_backend: Backend, policy: &Policy) -> Option<PathBuf> {
    policy.scratch_root.clone()
}

/// Wrap `cfg` so the shell it describes runs confined. The returned config keeps
/// the same shape -- program, fixed args, command appended last -- so the spawn
/// path is unchanged. Returns `None` when no backend can enforce the policy, in
/// which case the caller must not run the command.
pub fn wrap(cfg: &ShellConfig, policy: &Policy) -> Option<ShellConfig> {
    match backend() {
        Backend::Bubblewrap => {
            let bwrap = bwrap_path()?;
            let mut inner = bwrap_args(policy, cfg);
            // With the network allowed, run the whole bwrap invocation inside
            // pasta's own network namespace when pasta is installed, so the
            // `--share-net` below shares that one and not the host's.
            let pasta = pasta_path().filter(|_| policy.allow_network);
            let (program, args) = match pasta.zip(PastaPlan::for_this_machine()) {
                Some((pasta, plan)) => {
                    if plan.uplink_resolvers {
                        let file = std::fs::canonicalize(RESOLV_CONF).unwrap_or_else(|_| RESOLV_CONF.into());
                        bind_uplink_resolvers(&mut inner, &file);
                    }
                    (pasta, pasta_wrap_args(&bwrap, &inner, &plan.options))
                }
                None => (bwrap, inner),
            };
            Some(ShellConfig {
                program,
                args,
                via_stdin: cfg.via_stdin,
                description: cfg.description,
                flavor: cfg.flavor,
            })
        }
        Backend::Seatbelt => Some(ShellConfig {
            program: PathBuf::from(seatbelt_program()),
            args: seatbelt_args(policy, cfg),
            via_stdin: cfg.via_stdin,
            description: cfg.description,
            // The wrapper is a different program; the command language the
            // command string will meet is still the wrapped shell's.
            flavor: cfg.flavor,
        }),
        // AppContainer is a token attribute on the spawn rather than an argv
        // prefix, and `tokio::process::Command` cannot set one, so the wrapper is
        // a re-exec of this binary that performs the confined spawn itself. If
        // the running binary cannot be located there is no wrapper to run, and
        // returning `cfg` unchanged would run the command with no confinement.
        Backend::AppContainer => Some(ShellConfig {
            // Never mid-sweep: see `appcontainer::start_startup_sweep`.
            program: {
                appcontainer::await_startup_sweep();
                let helper = helper_exe()?;
                // The helper is what applies the confinement: a swapped file
                // would run the command unconfined. Refuse, never fall back.
                sandbox_integrity::verify(&helper).ok()?;
                helper
            },
            args: {
                let mut args = appcontainer::helper_args_at(
                    &policy.workspace,
                    policy.start_dir.as_deref(),
                    policy.scratch_root.as_deref(),
                    &policy.write_roots,
                    &policy.read_roots,
                    policy.allow_network,
                    &cfg.program,
                    &cfg.args,
                );
                // A long-lived holder records its grants under its own
                // process, beside the session shell's (see
                // `appcontainer::union_roots`).
                if policy.own_grant_holder {
                    if let Some(at) = args.iter().position(|a| a == "--") {
                        args.insert(at, appcontainer::OWN_HOLDER.to_string());
                    }
                }
                args
            },
            via_stdin: cfg.via_stdin,
            description: cfg.description,
            // The wrapper is a different program; the command language the
            // command string will meet is still the wrapped shell's.
            flavor: cfg.flavor,
        }),
        Backend::None => None,
    }
}

// ---------------------------------------------------------------------------
// bubblewrap (Linux)
// ---------------------------------------------------------------------------

/// The fixed FHS locations are preferred so a directory prepended to `PATH`
/// cannot shadow the system bwrap; `PATH` is the fallback for distros with no
/// FHS layout at all (NixOS keeps bwrap only at a Nix-store path). A planted
/// `bwrap` found via `PATH` gains nothing: it runs as the same user, and the
/// live probe still has to pass before any candidate is trusted.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
const BWRAP_FIXED: [&str; 3] = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];

/// Every bwrap worth probing, in order of preference: the fixed locations
/// that exist, then the one `PATH` finds (unless it is one of them already).
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn bwrap_candidates(
    fixed: &[&str],
    exists: impl Fn(&Path) -> bool,
    from_path: Option<PathBuf>,
) -> Vec<PathBuf> {
    let mut out: Vec<PathBuf> = fixed
        .iter()
        .map(PathBuf::from)
        .filter(|p| exists(p))
        .collect();
    if let Some(p) = from_path {
        if !out.contains(&p) {
            out.push(p);
        }
    }
    out
}

/// The first candidate whose probe says it works, and whether that answer may
/// be remembered. An unusable `/usr/bin/bwrap` (a broken or too-old package)
/// no longer hides a working `/usr/local/bin/bwrap`. A candidate whose probe
/// timed out is skipped but makes a "none usable" answer uncacheable, since
/// the timeout says nothing about whether it works.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
fn pick_bwrap(
    candidates: &[PathBuf],
    mut probe: impl FnMut(&Path) -> Probe,
) -> (Option<PathBuf>, bool) {
    let mut timed_out = false;
    for candidate in candidates {
        match probe(candidate) {
            Probe::Usable => return (Some(candidate.clone()), true),
            Probe::Unusable => {}
            Probe::TimedOut => timed_out = true,
        }
    }
    (None, !timed_out)
}

/// The usable bwrap, probed once and remembered (see [`pick_bwrap`]).
#[cfg(target_os = "linux")]
fn select_bwrap() -> (Option<PathBuf>, bool) {
    static SLOT: Mutex<Option<Option<PathBuf>>> = Mutex::new(None);
    if let Some(cached) = SLOT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        return (cached.clone(), true);
    }
    // Probed without the lock held; the first answer written wins.
    let candidates = bwrap_candidates(
        &BWRAP_FIXED,
        |p| p.is_file(),
        super::proc::which("bwrap"),
    );
    let (found, cacheable) = pick_bwrap(&candidates, bwrap_probe);
    if cacheable {
        let mut slot = SLOT.lock().unwrap_or_else(|e| e.into_inner());
        return (slot.get_or_insert(found).clone(), true);
    }
    (found, cacheable)
}

#[cfg(target_os = "linux")]
fn bwrap_path() -> Option<PathBuf> {
    select_bwrap().0
}

#[cfg(not(target_os = "linux"))]
fn bwrap_path() -> Option<PathBuf> {
    None
}

/// Result of the bubblewrap probe.
#[cfg_attr(not(target_os = "linux"), allow(dead_code))]
#[derive(Debug, PartialEq, Eq, Clone, Copy)]
enum Probe {
    Usable,
    Unusable,
    /// The probe did not finish in time; says nothing about usability.
    TimedOut,
}

/// bubblewrap needs unprivileged user namespaces, which some distros and all of
/// WSL1 disable. Probe with a trivial sandbox rather than inferring from kernel
/// version, and treat a hang as unusable so a broken setup cannot wedge startup.
/// The probe runs `sh -c :` rather than `/bin/true`, which does not exist on
/// NixOS; the deadline is generous because a cold start can be slow.
#[cfg(target_os = "linux")]
fn bwrap_probe(path: &Path) -> Probe {
    use std::process::Command;

    let shell = if Path::new("/bin/sh").exists() {
        PathBuf::from("/bin/sh")
    } else {
        super::proc::which("sh").unwrap_or_else(|| PathBuf::from("/bin/sh"))
    };
    let mut cmd = Command::new(path);
    cmd.args(["--unshare-all", "--ro-bind", "/", "/"])
        .arg(&shell)
        .args(["-c", ":"]);
    run_probe(cmd)
}

/// Run a probe command to completion under a 5 second deadline.
#[cfg(target_os = "linux")]
fn run_probe(mut cmd: std::process::Command) -> Probe {
    use std::process::Stdio;
    use std::time::{Duration, Instant};

    let Ok(mut child) = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
    else {
        return Probe::Unusable;
    };
    let deadline = Instant::now() + Duration::from_secs(5);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return if status.success() {
                    Probe::Usable
                } else {
                    Probe::Unusable
                }
            }
            Ok(None) if Instant::now() >= deadline => {
                let _ = child.kill();
                let _ = child.wait();
                return Probe::TimedOut;
            }
            Ok(None) => std::thread::sleep(Duration::from_millis(20)),
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return Probe::Unusable;
            }
        }
    }
}

/// Arguments for `pasta` that run `bwrap` + its argv in a fresh user and network
/// namespace with outbound connectivity (`--config-net`), so the bwrap
/// `--share-net` shares that namespace instead of the host's. `--no-map-gw`
/// keeps the gateway address from reaching host loopback services. `--dns none`: it
/// looks for name servers to hand out to a guest, and writes a warning into the output
/// of every command when it finds none.
pub fn pasta_wrap_args(bwrap: &Path, bwrap_argv: &[String], options: &[&str]) -> Vec<String> {
    let mut args: Vec<String> = ["--config-net", "-q", "--no-map-gw", "--dns", "none"]
        .iter()
        .chain(options)
        .chain(&["--"])
        .map(|s| s.to_string())
        .collect();
    args.push(bwrap.to_string_lossy().to_string());
    args.extend(bwrap_argv.iter().cloned());
    args
}

const RESOLV_CONF: &str = "/etc/resolv.conf";
/// The name servers that systemd-resolved itself asks.
const UPLINK_RESOLVERS: &str = "/run/systemd/resolve/resolv.conf";

/// How pasta is started on the network that the machine has at the moment.
#[derive(Debug, PartialEq)]
struct PastaPlan {
    options: Vec<&'static str>,
    /// Whether the command needs [`UPLINK_RESOLVERS`] in place of [`RESOLV_CONF`].
    uplink_resolvers: bool,
}

impl PastaPlan {
    fn for_this_machine() -> Option<Self> {
        let read = |path: &str| std::fs::read_to_string(path).unwrap_or_default();
        Self::new(&read("/proc/net/route"), &read("/proc/net/ipv6_route"), &read(RESOLV_CONF), &read(UPLINK_RESOLVERS))
    }

    /// `None` where a command would have no network inside pasta, or pasta would not
    /// start at all: without a route, and with a resolver that listens on this machine
    /// alone. A namespace has a loopback of its own, so with `nameserver 127.0.0.53` no
    /// name was found, and `npm install` gave up after 70 seconds.
    fn new(route4: &str, route6: &str, resolv: &str, uplink: &str) -> Option<Self> {
        // Interface, destination, gateway, flags, two counters, metric, mask.
        let v4 = route4.lines().skip(1).map(|line| line.split_whitespace().collect::<Vec<_>>());
        let v4 = v4.filter(|f| f.len() > 7).any(|f| f[1] == "00000000" && f[7] == "00000000");
        // Destination and its length first, the interface last. The kernel keeps a route
        // to nowhere on `lo`.
        let v6 = route6.lines().map(|line| line.split_whitespace().collect::<Vec<_>>());
        let v6 = v6.filter(|f| f.len() > 9).any(|f| f[0].trim_matches('0').is_empty() && f[1] == "00" && f[9] != "lo");
        let options = match (v4, v6) {
            (true, true) => vec![],
            (true, false) => vec!["--ipv4-only"],
            (false, true) => vec!["--ipv6-only"],
            (false, false) => return None,
        };
        let reachable = |file: &str| {
            file.lines()
                .filter_map(|line| line.trim().strip_prefix("nameserver"))
                .filter_map(|server| server.trim().split('%').next()?.parse::<std::net::IpAddr>().ok())
                .any(|server| !server.is_loopback())
        };
        let uplink_resolvers = !reachable(resolv);
        (!uplink_resolvers || reachable(uplink)).then_some(Self { options, uplink_resolvers })
    }
}

/// Put [`UPLINK_RESOLVERS`] over `file`, as the last mount of a bubblewrap command line.
fn bind_uplink_resolvers(bwrap_argv: &mut Vec<String>, file: &Path) {
    let end = bwrap_argv.iter().position(|arg| arg == "--").unwrap_or(bwrap_argv.len());
    bwrap_argv.splice(end..end, ["--ro-bind", UPLINK_RESOLVERS, &file.to_string_lossy()].map(str::to_string));
}

/// The user-mode network helper, when one is installed and a nested sandbox
/// under it actually starts. A definite answer is remembered; a probe that
/// timed out is retried on the next call.
#[cfg(target_os = "linux")]
fn pasta_path() -> Option<PathBuf> {
    static SLOT: Mutex<Option<Option<PathBuf>>> = Mutex::new(None);
    if let Some(cached) = SLOT.lock().unwrap_or_else(|e| e.into_inner()).as_ref() {
        return cached.clone();
    }
    // Probed without the lock held; the first answer written wins.
    let (found, cacheable) = probe_pasta();
    if cacheable {
        return SLOT.lock().unwrap_or_else(|e| e.into_inner()).get_or_insert(found).clone();
    }
    found
}

/// The usable `pasta`, and whether that answer may be remembered (a probe that
/// timed out, or no bubblewrap yet, is asked again next time).
#[cfg(target_os = "linux")]
fn probe_pasta() -> (Option<PathBuf>, bool) {
    let Some(bwrap) = bwrap_path() else {
        return (None, false);
    };
    let Some(pasta) = ["/usr/bin/pasta", "/bin/pasta", "/usr/local/bin/pasta"]
        .into_iter()
        .map(PathBuf::from)
        .find(|p| p.is_file())
        .or_else(|| super::proc::which("pasta"))
    else {
        return (None, true);
    };
    let shell = if Path::new("/bin/sh").exists() {
        PathBuf::from("/bin/sh")
    } else {
        super::proc::which("sh").unwrap_or_else(|| PathBuf::from("/bin/sh"))
    };
    let inner: Vec<String> = [
        "--unshare-all",
        "--share-net",
        "--ro-bind",
        "/",
        "/",
        &shell.to_string_lossy(),
        "-c",
        ":",
    ]
    .iter()
    .map(|s| s.to_string())
    .collect();
    let mut cmd = std::process::Command::new(&pasta);
    cmd.args(pasta_wrap_args(&bwrap, &inner, &[]));
    match run_probe(cmd) {
        Probe::Usable => (Some(pasta), true),
        Probe::Unusable => (None, true),
        Probe::TimedOut => (None, false),
    }
}

#[cfg(not(target_os = "linux"))]
fn pasta_path() -> Option<PathBuf> {
    None
}

/// True when a network-enabled bubblewrap sandbox sits in the host network
/// namespace (no usable `pasta`), which leaves abstract unix sockets reachable.
/// Surfaced in the sandbox readiness details.
pub fn network_shares_host_namespace() -> bool {
    backend() == Backend::Bubblewrap && pasta_path().is_none()
}

fn push(args: &mut Vec<String>, parts: &[&str]) {
    args.extend(parts.iter().map(|s| s.to_string()));
}

/// Paths under the masked `/run` that bubblewrap binds back read-only
/// (Jozkah/jan#210). None of them holds a session socket.
const RUN_KEEP: &[&str] = &["/run/current-system", "/run/booted-system", "/run/opengl-driver"];

/// Bound back under `/run` only when the network is allowed: what name
/// resolution reads when `/etc/resolv.conf` points into systemd-resolved.
const RUN_KEEP_NETWORK: &[&str] = &["/run/systemd/resolve"];

/// The filesystem rules for `policy`: the configured lists resolved against the
/// workspace, the granted roots and the hidden state, plus the credential-folder
/// defaults wherever the shell can otherwise read `$HOME`.
pub fn fs_rules(policy: &Policy) -> FsRules {
    let mut must: Vec<PathBuf> = vec![policy.workspace.clone()];
    must.extend(policy.write_roots.iter().cloned());
    must.extend(policy.scratch_root.iter().cloned());
    must.extend(policy.read_roots.iter().cloned());
    let mut hidden: Vec<PathBuf> = policy.hide_roots.clone();
    hidden.extend(policy.mask_roots.iter().cloned());
    let home = home_dir();
    fs_policy::resolve(&fs_policy::FsInput {
        config: &policy.fs,
        home: home.as_deref(),
        default_credentials: policy.home_readonly,
        must_stay: &must,
        hidden: &hidden,
    })
}

/// Whether the shell can see `path` at all: under the masked home only the
/// bound roots exist. A mount over a path the shell cannot see would either
/// fail (no mountpoint in a read-only root) or, for an allow or a read-only
/// re-bind, expose what the mask hides.
fn visible_to_shell(policy: &Policy, rules: &FsRules, path: &Path) -> bool {
    let Some(home) = home_dir().map(|h| fs_policy::canonical(&h)) else {
        return true;
    };
    if policy.home_readonly || !path.starts_with(&home) {
        return true;
    }
    let bound = std::iter::once(&policy.workspace)
        .chain(policy.read_roots.iter())
        .chain(policy.write_roots.iter())
        .chain(policy.scratch_root.iter())
        .chain(rules.allow_read.iter())
        .chain(rules.allow_write.iter());
    bound.map(|b| fs_policy::canonical(b)).any(|b| path.starts_with(&b))
}

/// bubblewrap arguments for the `[tools.fs]` rules. Order is the enforcement:
/// denies first, then the allows (carve-outs inside a denied credential folder
/// need the deny under them), then `deny_write` last so it wins over every
/// writable bind, the workspace included.
fn bwrap_fs_args(args: &mut Vec<String>, policy: &Policy) {
    let rules = fs_rules(policy);
    for d in &rules.deny_read {
        let Ok(meta) = std::fs::symlink_metadata(d) else { continue };
        if !visible_to_shell(policy, &rules, d) {
            continue;
        }
        let path = d.to_string_lossy();
        if meta.is_dir() {
            push(args, &["--tmpfs", &path]);
        } else {
            push(args, &["--ro-bind", "/dev/null", &path]);
        }
    }
    for a in &rules.allow_read {
        let path = a.to_string_lossy();
        push(args, &["--ro-bind-try", &path, &path]);
    }
    for a in &rules.allow_write {
        let path = a.to_string_lossy();
        push(args, &["--bind-try", &path, &path]);
    }
    for d in &rules.deny_write {
        if std::fs::symlink_metadata(d).is_err() || !visible_to_shell(policy, &rules, d) {
            continue;
        }
        let path = d.to_string_lossy();
        push(args, &["--ro-bind-try", &path, &path]);
    }
}

/// The hooks folders and config files of every repository the shell can write
/// (the workspace and each write root) that must stay read-only, as
/// `(folders, files)`. See [`crate::tools::sandbox::git_guard`]: git runs these
/// outside the sandbox, so a script that plants a hook here runs in the user's
/// own terminal at the next commit.
fn git_guard_targets(policy: &Policy) -> (Vec<PathBuf>, Vec<PathBuf>) {
    let mut dirs: Vec<PathBuf> = Vec::new();
    let mut files: Vec<PathBuf> = Vec::new();
    for root in std::iter::once(&policy.workspace).chain(policy.write_roots.iter()) {
        let guard = crate::tools::sandbox::git_guard(root);
        for d in guard.dirs {
            if !dirs.contains(&d) {
                dirs.push(d);
            }
        }
        for f in guard.files {
            if !files.contains(&f) {
                files.push(f);
            }
        }
    }
    (dirs, files)
}

/// Read-only binds over the repository parts git executes. Last, so no
/// writable bind above can shadow them. `-try`: a hooks folder that does not
/// exist is skipped here and stays refused by the lexical `.git` scan.
fn bwrap_git_guard_args(args: &mut Vec<String>, policy: &Policy) {
    let (dirs, files) = git_guard_targets(policy);
    for path in dirs.iter().chain(files.iter()) {
        let path = path.to_string_lossy();
        push(args, &["--ro-bind-try", &path, &path]);
    }
}

/// The folders bubblewrap binds onto their own paths for this policy.
fn bound_roots(policy: &Policy) -> impl Iterator<Item = &Path> {
    std::iter::once(policy.workspace.as_path())
        .chain(policy.read_roots.iter().map(PathBuf::as_path))
        .chain(policy.write_roots.iter().map(PathBuf::as_path))
}

/// Folders writable at their own path that no remount may cover: the scratch,
/// the package cache and the configured `[tools.fs]` write allowances.
fn own_path_dirs(policy: &Policy, fs_write: &[PathBuf]) -> Vec<PathBuf> {
    policy
        .scratch_root
        .iter()
        .chain(policy.pkg_cache.iter())
        .chain(fs_write.iter())
        .cloned()
        .collect()
}

/// Top ancestors of bound folders under a writable sandbox tmpfs (`/tmp`, and
/// `$HOME` unless it is mounted read-only), remounted read-only so `../x`
/// beside an attached folder is refused instead of silently discarded with the
/// tmpfs (janhq/jan#9678). Skips an anchor that would cover a writable or
/// masked directory, or sit on a bound root, where the remount would hit the bind.
fn escape_anchors(policy: &Policy, home: Option<&Path>, fs_write: &[PathBuf]) -> Vec<PathBuf> {
    let bases: Vec<&Path> = std::iter::once(Path::new("/tmp"))
        .chain(home.filter(|_| !policy.home_readonly))
        .collect();
    let kept: Vec<PathBuf> = bases
        .iter()
        .map(|base| base.to_path_buf())
        .chain(policy.mask_roots.iter().cloned())
        .chain(policy.hide_roots.iter().cloned())
        .chain(own_path_dirs(policy, fs_write))
        .collect();
    let mut anchors: Vec<PathBuf> = bound_roots(policy)
        .flat_map(|root| {
            bases.iter().filter_map(move |base| {
                let first = root.strip_prefix(base).ok()?.components().next()?;
                let anchor = match first {
                    Component::Normal(name) => base.join(name),
                    _ => return None,
                };
                (anchor != root).then_some(anchor)
            })
        })
        .filter(|anchor| !kept.iter().any(|k| k.starts_with(anchor)))
        .filter(|anchor| !bound_roots(policy).any(|root| anchor.starts_with(root)))
        .collect();
    anchors.sort();
    anchors.dedup();
    anchors
}

/// The masked and hidden folders remounted read-only like [`escape_anchors`].
/// A mask mounted before the binds is no longer the top mount at its path when
/// a bind sits on or around it, so those are skipped; a hide is mounted after
/// the binds and always is.
fn read_only_masks(policy: &Policy, fs_write: &[PathBuf]) -> Vec<PathBuf> {
    let own = own_path_dirs(policy, fs_write);
    let masks = policy.mask_roots.iter().filter(|mask| {
        !bound_roots(policy).any(|root| mask.starts_with(root))
            && !own.iter().any(|dir| mask.starts_with(dir))
    });
    masks
        .chain(policy.hide_roots.iter())
        .filter(|dir| !fs_write.iter().any(|w| w == *dir))
        .cloned()
        .collect()
}

/// Build bubblewrap's argv. Operations apply in order, which the layering below
/// depends on: the read-only root comes first, then the tmpfs that hides `$HOME`,
/// then the workspace bind that punches back through it.
pub fn bwrap_args(policy: &Policy, cfg: &ShellConfig) -> Vec<String> {
    let ws = policy.workspace.to_string_lossy().to_string();
    let mut args: Vec<String> = Vec::new();

    push(&mut args, &["--ro-bind", "/", "/"]);
    // Re-mounted after the read-only root so they are real kernel filesystems
    // rather than the host's, and so an unshared pid namespace has a valid /proc.
    push(&mut args, &["--proc", "/proc"]);
    push(&mut args, &["--dev", "/dev"]);
    // An empty tmpfs over `/run` (Jozkah/jan#210). The read-only root bind
    // leaves `/run/user/$UID` visible, and a read-only mount does not stop
    // `connect()` on a pathname unix socket, nor does `--unshare-all` for
    // *pathname* sockets (they live in the filesystem; abstract sockets are
    // network-namespace scoped, see the `--share-net` note below). Left
    // visible, the session D-Bus and the `systemd --user` socket let a command
    // run `systemd-run --user` and start a process outside the sandbox; the
    // ssh-agent/keyring sockets there hand out the user's credentials.
    // Before every bind below, which take host paths as sources and so still
    // work for a root that happens to sit under `/run`.
    push(&mut args, &["--tmpfs", "/run"]);
    // `/var/run` is normally a symlink into `/run` and so is covered; where it
    // is still a real directory, mask it too.
    #[cfg(target_os = "linux")]
    {
        if std::fs::symlink_metadata("/var/run").is_ok_and(|m| m.is_dir()) {
            push(&mut args, &["--tmpfs", "/var/run"]);
        }
    }
    // Put back, read-only, only what ordinary commands need from `/run`: the
    // NixOS system profile (every binary on PATH there, the shell included)
    // and its graphics drivers. `-try`, since most hosts have none of these.
    for &keep in RUN_KEEP {
        push(&mut args, &["--ro-bind-try", keep, keep]);
    }
    // With the network shared, name resolution: `/etc/resolv.conf` is often a
    // symlink into `/run/systemd/resolve`.
    if policy.allow_network {
        for &keep in RUN_KEEP_NETWORK {
            push(&mut args, &["--ro-bind-try", keep, keep]);
        }
        // NetworkManager and resolvconf keep the file in folders of their own there.
        let file = std::fs::canonicalize(RESOLV_CONF).unwrap_or_default();
        if file.starts_with("/run") && !RUN_KEEP_NETWORK.iter().any(|keep| file.starts_with(keep)) {
            let file = file.to_string_lossy();
            push(&mut args, &["--ro-bind-try", &file, &file]);
        }
    }
    // `/tmp`: always a private tmpfs, writable and discarded with the sandbox,
    // so the shell never sees the machine's other temp files. Work that must
    // persist goes in the scratch, bound at its real path below.
    push(&mut args, &["--tmpfs", "/tmp"]);

    // An empty tmpfs over $HOME hides user files without needing a deny rule.
    // The workspace is re-bound on top, so it survives while its siblings (the
    // permanent memory/skills store, settings.json, model files) do not.
    //
    // With `home_readonly` the CLI instead mounts $HOME read-only so helpers
    // that read it (git/ssh credential helpers, ~/.ssh/config, ~/.netrc) work;
    // the read-only mount is what keeps writes out even if the command tries.
    // It is deliberately read-only, so no later rw bind can shadow it.
    if let Some(home) = home_dir() {
        if policy.home_readonly {
            push(
                &mut args,
                &[
                    "--ro-bind",
                    &home.to_string_lossy(),
                    &home.to_string_lossy(),
                ],
            );
        } else {
            push(&mut args, &["--tmpfs", &home.to_string_lossy()]);
        }
    }
    // Mask a relocated data folder the same way: `$HOME` hiding alone would leave
    // a `JAN_DATA_FOLDER` outside the home readable, exposing the permanent
    // store and any co-located `settings.json`. The workspace is re-bound below
    // (it is nested under this root on the desktop), so it survives.
    for mask in &policy.mask_roots {
        push(&mut args, &["--tmpfs", &mask.to_string_lossy()]);
    }
    // Before the binds, which create their mount points inside these; made
    // read-only after them.
    let fs_write = fs_rules(policy).allow_write;
    let anchors = escape_anchors(policy, home_dir().as_deref(), &fs_write);
    for anchor in &anchors {
        push(&mut args, &["--tmpfs", &anchor.to_string_lossy()]);
    }

    // Between the masks above and the workspace below, and that position is the
    // enforcement: after the `$HOME`/data-folder tmpfs so a project living under
    // either is punched back through, and before the workspace bind so a read
    // root can never shadow the one writable path. Read-only, so nothing the
    // shell does can write into the user's own folder. Not `--ro-bind-try`: a
    // root that vanished should fail loudly rather than silently unmount.
    // The links an attached folder's spelling passes through that sit in a
    // folder masked above (`~/Music` -> another disk): the tmpfs over `$HOME`
    // hid them, so `cd /home/u/Music/x` failed although the folder itself is
    // bound below at its real path. A link only names a path; what it leads to
    // is still governed by the binds, so nothing hidden becomes reachable.
    let mut masked: Vec<PathBuf> = policy.mask_roots.clone();
    masked.extend(anchors.iter().cloned());
    if !policy.home_readonly {
        masked.extend(home_dir());
    }
    masked.push(PathBuf::from("/run"));
    masked.push(PathBuf::from("/tmp"));
    let mut links: Vec<(PathBuf, PathBuf)> = Vec::new();
    for (alias, _) in &policy.link_aliases {
        for link in masked_links(alias, &masked) {
            if !links.contains(&link) {
                links.push(link);
            }
        }
    }
    for (target, at) in &links {
        push(
            &mut args,
            &["--symlink", &target.to_string_lossy(), &at.to_string_lossy()],
        );
    }
    for root in &policy.read_roots {
        let root = root.to_string_lossy();
        push(&mut args, &["--ro-bind", &root, &root]);
    }
    // Read-write, unlike the roots above. Bound before the workspace so the
    // workspace still wins if the two ever overlap, and each path is its own
    // argument rather than part of a command string.
    for root in &policy.write_roots {
        let root = root.to_string_lossy();
        push(&mut args, &["--bind", &root, &root]);
    }
    // The scratch at its real path, so the name the shell uses (`TMPDIR`)
    // also exists outside the sandbox: an escalated command and the file tools
    // see the same files. After the `/tmp` and `$HOME`/data-folder tmpfs masks,
    // which would hide it again (it lives in the host temp dir), and before
    // the workspace bind, like the roots above.
    if let Some(scratch) = &policy.scratch_root {
        let scratch = scratch.to_string_lossy();
        push(&mut args, &["--bind", &scratch, &scratch]);
    }

    // The project's package cache, at its real path, after the `$HOME` tmpfs
    // (it lives in the user's cache folder) and before the workspace bind,
    // like the roots above; every cache variable points into it.
    if let Some(pkg) = &policy.pkg_cache {
        let pkg = pkg.to_string_lossy();
        push(&mut args, &["--bind", &pkg, &pkg]);
    }
    for (name, dir) in pkg_cache_env(policy) {
        push(&mut args, &["--setenv", name, &dir.to_string_lossy()]);
    }

    push(&mut args, &["--bind", &ws, &ws]);
    // After the workspace bind, so it is not shadowed by it: an empty tmpfs where
    // the agent's own state directory sits. Mounted unconditionally rather than
    // only when the directory exists, so a `.jan` created while the sandbox runs
    // cannot be read back by the next command in the same shell. Writes into it
    // are discarded with the sandbox (and hard-denied at the tool layer anyway).
    for hide in &policy.hide_roots {
        push(&mut args, &["--tmpfs", &hide.to_string_lossy()]);
    }
    bwrap_fs_args(&mut args, policy);
    bwrap_git_guard_args(&mut args, policy);
    // Last, after every bind (and every mount point they needed): a remount
    // covers only its own mount, so the binds beneath stay writable while a
    // write beside them is refused rather than discarded.
    for dir in anchors.iter().chain(&read_only_masks(policy, &fs_write)) {
        push(&mut args, &["--remount-ro", &dir.to_string_lossy()]);
    }
    push(&mut args, &["--chdir", &policy.start_dir().to_string_lossy()]);

    // Drops the network, pid, ipc, uts and cgroup namespaces along with the
    // user namespace; --share-net selectively restores networking.
    push(&mut args, &["--unshare-all"]);
    // --share-net keeps whatever network namespace bwrap itself runs in. Linux
    // *abstract* unix sockets (names starting with `@`, e.g. some D-Bus, X11
    // and snap/portal endpoints) live in that namespace, not the filesystem,
    // so `--tmpfs /run` does not hide them. `wrap` therefore starts bwrap
    // inside `pasta --config-net` when pasta is installed: the namespace
    // shared here is pasta's private one, which holds no host abstract
    // sockets. Without pasta, residual risk: the host namespace is shared and
    // `connect()` to a host abstract socket works (reported through
    // `network_shares_host_namespace`). With the network denied,
    // --unshare-all gives a fresh namespace and they are unreachable.
    if policy.allow_network {
        push(&mut args, &["--share-net"]);
    }
    // Reap the tree if this process dies, and detach the controlling terminal so
    // a command cannot inject keystrokes into it via TIOCSTI.
    push(&mut args, &["--die-with-parent", "--new-session"]);

    push(&mut args, &["--"]);
    args.push(cfg.program.to_string_lossy().to_string());
    args.extend(cfg.args.iter().cloned());
    args
}

// ---------------------------------------------------------------------------
// Seatbelt (macOS)
// ---------------------------------------------------------------------------

fn seatbelt_program() -> &'static str {
    #[cfg(target_os = "macos")]
    {
        SEATBELT
    }
    #[cfg(not(target_os = "macos"))]
    {
        "/usr/bin/sandbox-exec"
    }
}

/// Seatbelt profile. `(deny default)` closes everything, then each section opens
/// the narrowest thing that works. Later rules win, which is what lets the
/// workspace be re-allowed after `$HOME` is denied (or, with `home_readonly`,
/// lets the home stay readable while writes remain confined).
pub fn seatbelt_policy(policy: &Policy) -> String {
    let mut p = String::from(
        "(version 1)\n\
         (deny default)\n\
         ; A command may fork and exec freely; children inherit this profile.\n\
         (allow process-exec)\n\
         (allow process-fork)\n\
         (allow signal (target same-sandbox))\n\
         (allow process-info* (target same-sandbox))\n\
         ; Read-only sysctl (uname, hostname, env probes) -- a read-only open, LOW risk.\n\
         (allow sysctl-read)\n\
         ; openpty() and friends, so interactive-ish tools detect a tty.\n\
         (allow pseudo-tty)\n\
         (allow file-read* file-write* file-ioctl (literal \"/dev/ptmx\"))\n\
         (allow file-ioctl (regex #\"^/dev/ttys[0-9]+\"))\n\
         ; Python multiprocessing and OpenMP runtimes. Their shared POSIX shm/sem\n\
         ; names are host-wide and cannot be scoped per-sandbox on sandbox-exec\n\
         ; (also deprecated / not a security boundary per Apple) -- accepted tradeoff;\n\
         ; the real boundary is the $HOME / MASK_ROOT_n read denial below.\n\
         (allow ipc-posix-sem)\n\
         (allow ipc-posix-shm*)\n\
         (allow mach-lookup (global-name \"com.apple.system.opendirectoryd.libinfo\"))\n\
         (allow file-write-data\n\
         \x20 (require-all (path \"/dev/null\") (vnode-type CHARACTER-DEVICE)))\n\
         ; Reads: open, minus the user's home, plus the workspace back.\n\
         (allow file-read*)\n\
         (deny file-read* (subpath \"/Volumes\") (subpath \"/Users/Shared\"))\n",
    );
    if home_dir().is_some() && !policy.home_readonly {
        p.push_str("(deny file-read* (subpath (param \"HOME_ROOT\")))\n");
    }
    for i in 0..policy.mask_roots.len() {
        p.push_str(&format!(
            "(deny file-read* (subpath (param \"MASK_ROOT_{i}\")))\n"
        ));
    }
    p.push_str(
        "(allow file-read* (subpath (param \"WORKSPACE\")))\n\
         ; Writes: the workspace and the temp dir, nothing else.\n\
         (allow file-write* (subpath (param \"WORKSPACE\")))\n\
         (allow file-write* (subpath (param \"TMPDIR\")))\n\
         (allow file-write* (subpath \"/private/tmp\"))\n",
    );
    // The session scratch by name, rather than trusting it to sit under TMPDIR:
    // a relocated scratch must stay usable, and it is read back after the home
    // denial above, which would otherwise cover a scratch inside $HOME. Emitted
    // only with the matching `-DSCRATCH`, since sandbox-exec refuses a profile
    // that references a parameter no argument supplies.
    if policy.scratch_root.is_some() {
        p.push_str(
            "(allow file-read* (subpath (param \"SCRATCH\")))\n\
             (allow file-write* (subpath (param \"SCRATCH\")))\n",
        );
    }
    // The project's package cache, by name for the same reason: it sits in
    // `~/Library/Caches`, under the home denial above.
    if policy.pkg_cache.is_some() {
        p.push_str(
            "(allow file-read* (subpath (param \"PKG_CACHE\")))\n\
             (allow file-write* (subpath (param \"PKG_CACHE\")))\n",
        );
    }
    // After the HOME/MASK denials, so an attached folder inside either is read
    // back: in Seatbelt the later rule wins. Read only — no matching
    // `file-write*`, so `(deny default)` keeps the folder unwritable. Emitted
    // one per root, and only with the matching `-DREAD_ROOT_n`, since
    // sandbox-exec refuses a profile referencing an unsupplied parameter.
    for i in 0..policy.read_roots.len() {
        p.push_str(&format!(
            "(allow file-read* (subpath (param \"READ_ROOT_{i}\")))\n"
        ));
    }
    // An authorized repository, readable *and* writable. Same placement as the
    // read roots — after the HOME/MASK denials so a repository inside either is
    // reachable — and still before `HIDE_ROOT`, so the agent's own state
    // directory stays denied even inside a folder the user is editing.
    for i in 0..policy.write_roots.len() {
        p.push_str(&format!(
            "(allow file-read* (subpath (param \"WRITE_ROOT_{i}\")))\n\
             (allow file-write* (subpath (param \"WRITE_ROOT_{i}\")))\n"
        ));
    }
    // Git and Node resolve the path of a project one folder at a time, and end with an
    // error at the first that they may not look at: `/Users/me`. So the folders above may
    // be looked at. What is in them, next to the project, stays closed.
    let rules = fs_rules(policy);
    for i in 0..folders_above(policy, &rules).len() {
        p.push_str(&format!("(allow file-read-metadata (literal (param \"ABOVE_{i}\")))\n"));
    }
    // Last, so it wins over the workspace allow above: the agent's own state
    // directory is neither readable nor writable, however the command spells it.
    for i in 0..policy.hide_roots.len() {
        let name = hide_param(i);
        p.push_str(&format!(
            "(deny file-read* (subpath (param \"{name}\")))\n\
             (deny file-write* (subpath (param \"{name}\")))\n"
        ));
    }
    // `[tools.fs]`, after everything above so a deny beats the workspace and
    // home allows (later rules win). Denies first, then the allows -- a
    // carve-out inside a denied credential folder must come after the deny --
    // then `deny_write` last. Paths travel as parameters, one per entry.
    for i in 0..rules.deny_read.len() {
        p.push_str(&format!(
            "(deny file-read* (subpath (param \"FS_DENY_READ_{i}\")))\n\
             (deny file-write* (subpath (param \"FS_DENY_READ_{i}\")))\n"
        ));
    }
    for i in 0..rules.allow_read.len() {
        p.push_str(&format!(
            "(allow file-read* (subpath (param \"FS_ALLOW_READ_{i}\")))\n"
        ));
    }
    for i in 0..rules.allow_write.len() {
        p.push_str(&format!(
            "(allow file-read* (subpath (param \"FS_ALLOW_WRITE_{i}\")))\n\
             (allow file-write* (subpath (param \"FS_ALLOW_WRITE_{i}\")))\n"
        ));
    }
    for i in 0..rules.deny_write.len() {
        p.push_str(&format!(
            "(deny file-write* (subpath (param \"FS_DENY_WRITE_{i}\")))\n"
        ));
    }
    // Last of the file rules: git hooks and config stay unwritable inside every
    // repository the shell may write, whatever allow came before.
    let (guard_dirs, guard_files) = git_guard_targets(policy);
    for i in 0..guard_dirs.len() {
        p.push_str(&format!(
            "(deny file-write* (subpath (param \"GIT_GUARD_DIR_{i}\")))\n"
        ));
    }
    for i in 0..guard_files.len() {
        p.push_str(&format!(
            "(deny file-write* (literal (param \"GIT_GUARD_FILE_{i}\")))\n"
        ));
    }
    // IP only (Jozkah/jan#206). A bare `(allow network*)` also covers
    // `network-outbound` to a `unix-socket` remote, i.e. connect() to any
    // unix socket the command can name -- among them the launchd ssh-agent
    // under `/private/tmp/com.apple.launchd.*/Listeners`, which would hand the
    // sandbox the user's SSH identities that stripping SSH_AUTH_SOCK and
    // denying `$HOME` are meant to keep out. The one unix socket allowed is
    // mDNSResponder's, which name resolution goes through.
    if policy.allow_network {
        p.push_str(
            "(allow network-outbound (remote ip \"*:*\"))\n\
             (allow network-inbound (local ip \"*:*\"))\n\
             (allow network-bind (local ip \"*:*\"))\n\
             (allow network-outbound (literal \"/private/var/run/mDNSResponder\"))\n\
             (allow system-socket)\n\
             (allow mach-lookup\n\
             \x20 (global-name \"com.apple.SystemConfiguration.DNSConfiguration\")\n\
             \x20 (global-name \"com.apple.SystemConfiguration.configd\")\n\
             \x20 (global-name \"com.apple.SecurityServer\")\n\
             \x20 (global-name \"com.apple.trustd.agent\")\n\
             \x20 (global-name \"com.apple.ocspd\")\n\
             \x20 (global-name \"com.apple.networkd\"))\n",
        );
    } else {
        p.push_str("(deny network*)\n");
    }
    p
}

/// The folders above everything that the shell may open.
fn folders_above(policy: &Policy, rules: &FsRules) -> Vec<PathBuf> {
    let open = std::iter::once(&policy.workspace)
        .chain(&policy.read_roots)
        .chain(&policy.write_roots)
        .chain(&policy.scratch_root)
        .chain(&policy.pkg_cache)
        .chain(&rules.allow_read)
        .chain(&rules.allow_write);
    let mut above: Vec<PathBuf> = open
        .flat_map(|root| fs_policy::canonical(root).ancestors().skip(1).map(Path::to_path_buf).collect::<Vec<_>>())
        .filter(|folder| folder.parent().is_some())
        .collect();
    above.sort();
    above.dedup();
    above
}

/// Seatbelt parameter naming the `i`th hide root. The first keeps the plain
/// `HIDE_ROOT` name from when there was only ever one.
fn hide_param(i: usize) -> String {
    if i == 0 {
        "HIDE_ROOT".to_string()
    } else {
        format!("HIDE_ROOT_{i}")
    }
}

/// Build `sandbox-exec`'s argv. Paths travel as `-D` parameters rather than being
/// interpolated into the profile so a path containing profile syntax cannot
/// rewrite the policy.
pub fn seatbelt_args(policy: &Policy, cfg: &ShellConfig) -> Vec<String> {
    let mut args = vec!["-p".to_string(), seatbelt_policy(policy)];
    args.push(format!(
        "-DWORKSPACE={}",
        policy.workspace.to_string_lossy()
    ));
    for (i, mask) in policy.mask_roots.iter().enumerate() {
        args.push(format!("-DMASK_ROOT_{i}={}", mask.to_string_lossy()));
    }
    for (i, root) in policy.read_roots.iter().enumerate() {
        args.push(format!("-DREAD_ROOT_{i}={}", root.to_string_lossy()));
    }
    // Passed as a profile parameter, never interpolated into a command: a path
    // with spaces, quotes or a leading hyphen stays one argument's data.
    for (i, root) in policy.write_roots.iter().enumerate() {
        args.push(format!("-DWRITE_ROOT_{i}={}", root.to_string_lossy()));
    }
    for (i, hide) in policy.hide_roots.iter().enumerate() {
        args.push(format!("-D{}={}", hide_param(i), hide.to_string_lossy()));
    }
    let rules = fs_rules(policy);
    for (name, list) in [
        ("FS_DENY_READ", &rules.deny_read),
        ("FS_ALLOW_READ", &rules.allow_read),
        ("FS_ALLOW_WRITE", &rules.allow_write),
        ("FS_DENY_WRITE", &rules.deny_write),
    ] {
        for (i, path) in list.iter().enumerate() {
            args.push(format!("-D{name}_{i}={}", path.to_string_lossy()));
        }
    }
    for (i, path) in folders_above(policy, &rules).iter().enumerate() {
        args.push(format!("-DABOVE_{i}={}", path.to_string_lossy()));
    }
    let (guard_dirs, guard_files) = git_guard_targets(policy);
    for (i, path) in guard_dirs.iter().enumerate() {
        args.push(format!("-DGIT_GUARD_DIR_{i}={}", path.to_string_lossy()));
    }
    for (i, path) in guard_files.iter().enumerate() {
        args.push(format!("-DGIT_GUARD_FILE_{i}={}", path.to_string_lossy()));
    }
    // The system compares real paths, and macOS names its temp folder through a link:
    // `/var/folders` is `/private/var/folders`. Named by the link, no rule applied, and
    // whatever needs a temp file failed: `mktemp`, `go build`, `pip`, a compiler. Only the
    // folder of the session is named so. The real path of the common one would open all
    // temp files of the user to a caller that has no folder of its own.
    let scratch = policy.scratch_root.as_deref().map(fs_policy::canonical);
    let temp = scratch.clone().unwrap_or_else(std::env::temp_dir);
    args.push(format!("-DTMPDIR={}", temp.to_string_lossy()));
    if let Some(scratch) = scratch {
        args.push(format!("-DSCRATCH={}", scratch.to_string_lossy()));
    }
    if let Some(pkg) = &policy.pkg_cache {
        args.push(format!("-DPKG_CACHE={}", fs_policy::canonical(pkg).to_string_lossy()));
    }
    if let Some(home) = home_dir() {
        args.push(format!("-DHOME_ROOT={}", home.to_string_lossy()));
    }
    args.push("--".to_string());
    // sandbox-exec has no `--setenv`: the variables go through `env`,
    // inside the sandbox, so only the confined command sees them.
    let mut env: Vec<String> = pkg_cache_env(policy)
        .iter()
        .map(|(name, dir)| format!("{name}={}", dir.to_string_lossy()))
        .collect();
    // Git gives up when it may not read the settings of the user, and goes on when there
    // are none. The home is empty for the other backends; here it is closed.
    let settings = home_dir().map(|home| fs_policy::canonical(&home).join(".gitconfig"));
    if settings.is_some_and(|file| !visible_to_shell(policy, &rules, &file)) {
        env.push("GIT_CONFIG_GLOBAL=/dev/null".to_string());
    }
    if !env.is_empty() {
        args.push("/usr/bin/env".to_string());
        args.extend(env);
    }
    args.push(cfg.program.to_string_lossy().to_string());
    args.extend(cfg.args.iter().cloned());
    args
}

// ---------------------------------------------------------------------------
// Denial heuristics
// ---------------------------------------------------------------------------

/// Keywords a kernel or libc emits when the sandbox refuses an operation. Used
/// only to append an explanatory hint: a false positive costs a stray sentence,
/// never a behavior change.
const DENIAL_MARKERS: &[&str] = &[
    "operation not permitted",
    "permission denied",
    "access is denied",
    "read-only file system",
    "not permitted",
    "sandbox",
    "seccomp",
    "landlock",
    "bwrap:",
    "network is unreachable",
    "temporary failure in name resolution",
    "could not resolve host",
    "name or service not known",
    // Windows phrasings. Every marker above is a Unix one, so an AppContainer
    // that correctly refused a socket produced a raw Win32 message the model
    // was left to interpret on its own -- the exact unexplained failure this
    // list exists to prevent. WSAEACCES is what a lowbox token gets when it
    // opens a socket without `internetClient`; the others are how a blocked
    // name lookup and a refused file open read on Windows.
    "forbidden by its access permissions",
    "no such host is known",
    "attempt was made to access a socket",
    "the requested operation requires elevation",
    "access to the path",
];

/// True when `output` looks like the sandbox blocked something, so the model can
/// be told why instead of retrying a command that can never succeed.
pub fn looks_denied(output: &str) -> bool {
    let lower = output.to_lowercase();
    DENIAL_MARKERS.iter().any(|m| lower.contains(m))
}

/// Sentence appended to a denied command's output, telling the model the limits
/// rather than leaving it to infer them from `Permission denied`.
pub fn denial_hint(policy: &Policy) -> String {
    let net = if policy.allow_network {
        ""
    } else {
        " Network access is disabled."
    };
    let home = if policy.home_readonly {
        ""
    } else {
        " Files under your home directory are not readable."
    };
    // Every place the shell may write, as the policy actually grants it: the
    // workspace, the scratch (writable too, and where temporary work belongs)
    // and any authorized write root such as a managed worktree. Naming only
    // the workspace sent the model away from a worktree it could write.
    let mut writable = vec![format!("the workspace ({})", policy.workspace.display())];
    if let Some(path) = scratch_env_path(backend(), policy) {
        writable.push(format!("the scratch dir ({})", path.display()));
    }
    for root in &policy.write_roots {
        if root != &policy.workspace {
            writable.push(root.display().to_string());
        }
    }
    let start = if policy.start_dir() != policy.workspace.as_path() {
        format!(" The shell starts in {}.", policy.start_dir().display())
    } else {
        String::new()
    };
    // An attached folder is open to the shell for reading, except one that the
    // backend cannot share. It used to be told on Windows that no attached folder
    // was, and a model that believes it goes looking for a way around the shell.
    // One inside a write root (the managed worktree, say) is writable there.
    let named = |closed: bool| -> Option<String> {
        let roots: Vec<String> = policy
            .read_roots
            .iter()
            .filter(|r| !shell_writable(policy, r) && policy.unreachable_read_grants.contains(r) == closed)
            .map(|r| r.display().to_string())
            .collect();
        (!roots.is_empty()).then(|| roots.join(", "))
    };
    let mut attached = String::new();
    if let Some(roots) = named(false) {
        attached.push_str(&format!(" The attached folder ({roots}) is readable but not writable."));
    }
    if let Some(roots) = named(true) {
        attached.push_str(&format!(
            " The attached folder ({roots}) is readable by the file tools but not by shell commands."
        ));
    }
    format!(
        "\n[sandbox: writes are limited to {}.{start}{home}{net}{attached}]",
        writable.join(", ")
    )
}

/// `text` with the paths in it made comparable: one case and one separator, and
/// without the `\\?\` that the folders of a policy carry and no message does.
fn plain_paths(text: &str) -> String {
    text.replace('\\', "/").replace("//?/", "").to_lowercase()
}

/// Is `path` inside a directory the shell may write (workspace, scratch or a
/// granted write root)? Compared case-insensitively with either separator,
/// which is how Windows resolves paths; on Unix a false match costs only a
/// missing hint sentence, never access.
fn shell_writable(policy: &Policy, path: &Path) -> bool {
    fn norm(p: &Path) -> String {
        plain_paths(&p.to_string_lossy()).trim_end_matches('/').to_string()
    }
    let candidate = norm(path);
    let roots = std::iter::once(policy.workspace.as_path())
        .chain(policy.scratch_root.as_deref())
        .chain(policy.write_roots.iter().map(PathBuf::as_path));
    roots.map(norm).any(|root| {
        !root.is_empty()
            && (candidate == root
                || candidate
                    .strip_prefix(&root)
                    .is_some_and(|rest| rest.starts_with('/')))
    })
}

/// What [`reopen_named`] could do.
#[derive(Debug, Default, PartialEq)]
pub(crate) struct Reopened {
    /// The names of what was closed and is open to the shell now.
    pub opened: Vec<String>,
    /// What stays closed, as only an administrator may change its permissions.
    pub locked: Option<PathBuf>,
}

/// What `text` may name, a command or what one said: its words, and what it has in
/// quotes. An error names a path in quotes, and a console breaks it at its width:
/// Windows PowerShell anywhere, PowerShell 7 at a blank, with a bar before what follows.
fn names_in(text: &str) -> impl Iterator<Item = String> + '_ {
    let quoted = ['\'', '"', '`'].into_iter().flat_map(move |quote| text.split(quote));
    let quoted = quoted.map(|part| {
        let mut more = part.lines().skip(1).peekable();
        if more.peek().is_none() || !more.all(|line| line.trim_start().starts_with('|')) {
            return part.replace(['\r', '\n'], "");
        }
        let lines = part.lines().map(|line| line.trim_start().trim_start_matches('|').trim());
        lines.collect::<Vec<_>>().join(" ")
    });
    let words = text.split_whitespace().map(|w| w.trim_matches(|c| "'\"`:,;()[]{}".contains(c)).to_string());
    let mut seen = std::collections::BTreeSet::new();
    quoted
        .chain(words)
        .filter(|name| !name.is_empty() && name.len() < 1024 && !name.contains(['*', '?', '<', '>', '|']))
        .filter(move |name| seen.insert(name.clone()))
}

/// Open what `text` names, a command or what one said, where the sandbox may use
/// it and yet cannot open it ([`super::appcontainer::reopen`]).
pub(crate) fn reopen_named(policy: &Policy, start: &Path, text: &str) -> Reopened {
    let mut done = Reopened::default();
    if backend() != Backend::AppContainer {
        return done;
    }
    for name in names_in(text).take(300) {
        let path = start.join(&name);
        if path.symlink_metadata().is_err() {
            continue;
        }
        // Not in a folder that is closed as a whole: there it would change nothing.
        let shared = |r: &&PathBuf| !policy.unreachable_grants.contains(r) && !policy.unreachable_read_grants.contains(r);
        let roots = std::iter::once(&policy.workspace).chain(&policy.write_roots).chain(&policy.read_roots).filter(shared);
        for root in roots {
            match super::appcontainer::reopen(&policy.workspace, root, &path) {
                Ok(false) => continue,
                Ok(true) => done.opened.push(name),
                Err(locked) => done.locked = done.locked.or(Some(locked)),
            }
            break;
        }
    }
    done
}

/// Absolute paths a failure message names, best effort: quoted or bare tokens
/// that start like a Windows drive path or a Unix root.
fn named_paths(output: &str) -> Vec<PathBuf> {
    output
        .split(|c: char| c.is_whitespace() || matches!(c, '\'' | '"' | '`'))
        .map(|t| t.trim_end_matches([':', ',', '.', ';', ')']))
        .filter(|t| {
            let b = t.as_bytes();
            (b.len() > 3 && b[0].is_ascii_alphabetic() && b[1] == b':' && matches!(b[2], b'\\' | b'/'))
                || (b.len() > 1 && b[0] == b'/' && b[1] != b'/')
        })
        .map(PathBuf::from)
        .collect()
}

/// The package cache a path lies in, and what to call it: the Go module
/// cache, Cargo's registry, the npm cache, NuGet's packages, Maven's
/// repository. These are read-mostly caches a model browses package by package
/// (a session asked for `go\pkg\mod\github.com\supabase-community` after its
/// listing was denied); naming the cache root lets one read grant cover them.
/// Matched on path components, case-insensitively, as Windows paths are.
pub(crate) fn toolchain_cache_root(path: &Path) -> Option<(PathBuf, &'static str)> {
    const CACHES: &[(&[&str], &str)] = &[
        (&["go", "pkg", "mod"], "Go module cache"),
        (&[".cargo", "registry"], "Cargo registry"),
        (&["npm-cache"], "npm cache"),
        (&[".nuget", "packages"], "NuGet package cache"),
        (&[".m2", "repository"], "Maven repository"),
    ];
    let parts: Vec<_> = path.components().collect();
    for (tail, what) in CACHES {
        for end in tail.len()..=parts.len() {
            let window = &parts[end - tail.len()..end];
            let matches = window.iter().zip(tail.iter()).all(|(c, want)| {
                matches!(c, std::path::Component::Normal(s) if s.to_string_lossy().eq_ignore_ascii_case(want))
            });
            // A cache named at a drive root is not a user cache; require a parent.
            if matches && end > tail.len() {
                return Some((parts[..end].iter().collect(), what));
            }
        }
    }
    None
}

/// The symlinks `alias` passes through on the host whose own location lies
/// inside one of `masked` (a folder the sandbox hides behind a tmpfs), as
/// `(link target, link location)`, in path order. Resolved one component at a
/// time from the root, the way the kernel walks it, so a link reached through
/// an earlier link (`/home` -> `/var/home`, then `~/Music`) is found at its
/// real location. Stops at the first component that does not exist.
pub fn masked_links(alias: &Path, masked: &[PathBuf]) -> Vec<(PathBuf, PathBuf)> {
    // Both spellings of each masked folder: the walk below holds the path as
    // written until it passes a link, and the real path after.
    let masked: Vec<PathBuf> = masked
        .iter()
        .flat_map(|m| [m.clone(), m.canonicalize().unwrap_or_else(|_| m.clone())])
        .collect();
    let mut out = Vec::new();
    let mut cur = PathBuf::new();
    for comp in alias.components() {
        let next = cur.join(comp);
        match std::fs::symlink_metadata(&next) {
            Ok(meta) if meta.file_type().is_symlink() => {
                let Ok(target) = std::fs::read_link(&next) else {
                    break;
                };
                if masked.iter().any(|m| next.starts_with(m) && next != *m) {
                    out.push((target, next.clone()));
                }
                match next.canonicalize() {
                    Ok(real) => cur = real,
                    Err(_) => break,
                }
            }
            Ok(_) => cur = next,
            Err(_) => break,
        }
    }
    out
}

/// A note for a command that could not find a path spelled through a link to
/// an attached folder ([`Policy::link_aliases`]): it names the real folder the
/// sandbox mounted, so the model uses that rather than concluding the folder
/// is missing and asking to run outside the sandbox.
pub fn link_alias_note(policy: &Policy, output: &str) -> Option<String> {
    let lower = output.to_ascii_lowercase();
    if !(lower.contains("no such file or directory")
        || lower.contains("not a directory")
        || lower.contains("cannot access"))
    {
        return None;
    }
    let hits: Vec<String> = policy
        .link_aliases
        .iter()
        .filter(|(alias, _)| output.contains(&*alias.to_string_lossy()))
        .map(|(alias, real)| format!("{} is mounted at {}", alias.display(), real.display()))
        .collect();
    if hits.is_empty() {
        return None;
    }
    Some(format!(
        "\n[sandbox: the attached folder is here, under its real path: {}. The path you used \
         goes through a link the sandbox does not show. Use the real path in shell commands. \
         Do not ask to run the command outside the sandbox: the folder is mounted.]",
        hits.join("; ")
    ))
}

/// A note for output that shows the shell refused, or could not see, a path
/// inside a folder the session was granted.
///
/// Checked whatever the exit code: `Set-Location X; ...; "EXIT=$LASTEXITCODE"`
/// ends with a successful statement, and the model then read "COPIED" after a
/// `Copy-Item` that was denied. Without it a session retried `Set-Location`,
/// `Push-Location`, `go -C` and `Copy-Item` against a folder the shell could
/// never open, and the generic advice was to request access it already had.
///
/// Worded for the grant actually held:
/// - a folder the file tools may edit but the shell cannot open at all
///   ([`Policy::unreachable_grants`]);
/// - an attached folder the shell was refused even read access to
///   ([`Policy::unreachable_read_grants`]);
/// - a folder the shell may read but not write (an attached folder under
///   Review only, whose writes land in the session workspace).
///
/// A folder under "Edit this folder" that the shell holds read+write access
/// to (every enforcing backend, AppContainer included) gets no note.
pub fn unreachable_grant_note(policy: &Policy, output: &str) -> Option<String> {
    if policy.unreachable_grants.is_empty()
        && policy.unreachable_read_grants.is_empty()
        && policy.read_roots.is_empty()
    {
        return None;
    }
    let lower = output.to_ascii_lowercase();
    let refused = lower.contains("access is denied")
        || lower.contains("permission denied")
        || lower.contains("because it does not exist")
        || lower.contains("cannot find the path")
        || lower.contains("is denied");
    if !refused {
        return None;
    }
    let named = named_paths(output);
    let within = |root: &PathBuf, p: &Path| {
        let probe = Policy {
            write_roots: vec![root.clone()],
            ..Policy::new(Path::new(""), false)
        };
        shell_writable(&probe, p)
    };
    // As text: a path with a space in it is not one of `named`. PowerShell also breaks
    // its messages at the width of the window, in the middle of a name.
    let said = plain_paths(output);
    let said = [said.replace(['\r', '\n'], ""), said];
    let is_named = |root: &Path| {
        let root = plain_paths(&root.to_string_lossy());
        let ends = |rest: &str| !rest.starts_with(|c: char| c.is_alphanumeric() || "-_. ".contains(c));
        !root.is_empty() && said.iter().any(|said| said.match_indices(&root).any(|(at, _)| ends(&said[at + root.len()..])))
    };
    let hits = |roots: &[PathBuf]| -> Vec<String> {
        roots.iter().filter(|r| is_named(r)).map(|r| r.display().to_string()).collect()
    };
    // Where it is Windows that refuses, the user can do something about it.
    let hint = |roots: &[PathBuf]| -> Option<String> {
        let closed = |r: &&PathBuf| r.is_dir() && !super::appcontainer::may_share(r);
        let root = roots.iter().filter(|r| is_named(r)).find(closed)?;
        Some(format!(" {}.", super::appcontainer::take_over_hint(root)))
    };
    let edit = hits(&policy.unreachable_grants);
    if !edit.is_empty() {
        return Some(format!(
            "\n[sandbox: {} is granted to the file tools (read, write, edit, grep) but shell \
             commands cannot open it on this platform, so any command there fails with \"Access \
             is denied\" or \"does not exist\" whatever its exit code says. Do not retry it from \
             the shell or request access again. Use the file tools for that folder, and give the \
             user the command to run there themselves.{}]",
            edit.join(", "),
            hint(&policy.unreachable_grants).unwrap_or_default()
        ));
    }
    let read = hits(&policy.unreachable_read_grants);
    if !read.is_empty() {
        let hint = hint(&policy.unreachable_read_grants);
        let why = match hint {
            Some(_) => "",
            None => " (the sandbox is never granted a drive root, a folder that is or holds the user profile, or a system folder)",
        };
        return Some(format!(
            "\n[sandbox: {} is attached to this session for reading, but shell commands cannot \
             open it on this platform{why}, so any command there fails with \
             \"Access is denied\" or \"does not exist\" whatever its exit code says. Do not retry \
             it from the shell or request access again. Use the read, ls, find and grep tools \
             for that folder, and give the user the command to run there themselves.{}]",
            read.join(", "),
            hint.unwrap_or_default()
        ));
    }
    // Read-only to the shell: only a denial on a path it could not write
    // there is this; a failed read under a readable folder is something else.
    let read_only: Vec<PathBuf> = policy
        .read_roots
        .iter()
        .filter(|r| !policy.write_roots.contains(r))
        .cloned()
        .collect();
    let ro: Vec<String> = read_only
        .iter()
        .filter(|r| {
            named
                .iter()
                .any(|p| within(r, p) && !shell_writable(policy, p))
        })
        .map(|r| r.display().to_string())
        .collect();
    if ro.is_empty() {
        return None;
    }
    Some(format!(
        "\n[sandbox: {} is attached read-only (Review only): shell commands can read and build \
         from it but cannot write there, so a write fails with \"Access is denied\". If the \
         task needs to change files there, call request_access with access_mode \"write\" for \
         the narrowest path and a one-sentence reason: the user answers, and on a grant you \
         retry. If it is denied, write in the session workspace instead; the user brings \
         changes across with Review changes > Apply to folder, or switches the folder to Edit \
         this folder. Do not retry the write before it is granted.]",
        ro.join(", ")
    ))
}

/// What a model is told when granting access would fix the failure.
pub const REQUEST_ACCESS_ADVICE: &str = " Call request_access with the narrowest required path \
     and explain why access is needed (access_mode \"write\" if the command must create or \
     change files there). Do not retry the same command before it is granted.";

/// The note appended to a failed sandboxed command, chosen by why it failed.
///
/// Only a file-access denial gets the sandbox limits and the `request_access`
/// advice. A PowerShell `2>nul`, a missing program, a path that does not exist
/// or a device file is not something a grant can fix, and saying the sandbox
/// did it sends the model after the wrong problem. A network refusal gets the
/// limits (network is off) but no access advice: a folder grant opens no
/// socket.
///
/// `output` is the command's output: a denial whose every named path is one the
/// shell may already write is not a grant problem (a locked file, a read-only
/// attribute, a device), so it gets no access advice either.
pub fn failure_hint(
    policy: &Policy,
    class: &super::shell_diag::FailureClass,
    output: &str,
) -> Option<String> {
    use super::shell_diag::{powershell_equivalent, FailureClass};
    match class {
        FailureClass::FileAccessDenied => {
            let named = named_paths(output);
            if !named.is_empty() && named.iter().all(|p| shell_writable(policy, p)) {
                return None;
            }
            let mut hint = denial_hint(policy);
            // Inside the closing bracket, so it reads as part of the note.
            hint.pop();
            hint.push_str(REQUEST_ACCESS_ADVICE);
            if let Some((root, what)) = named.iter().find_map(|p| toolchain_cache_root(p)) {
                hint.push_str(&format!(
                    " The path is inside the {what} ({}): request read access to that folder \
                     once rather than one package at a time, so every package in it is readable.",
                    root.display()
                ));
            }
            hint.push(']');
            Some(hint)
        }
        FailureClass::Network if !policy.allow_network => Some(denial_hint(policy)),
        FailureClass::CmdNulRedirect(construct) => {
            let fix = construct
                .split(", ")
                .map(|c| format!("`{c}` -> `{}`", powershell_equivalent(c)))
                .collect::<Vec<_>>()
                .join("; ");
            Some(format!(
                "\n[shell_syntax: this failed because `nul` is cmd.exe syntax and this shell \
                 is PowerShell, where `nul` is a file name. It is not a sandbox restriction. \
                 Use {fix}.]"
            ))
        }
        FailureClass::DeviceFile => Some(device_hint(null_device_refuses_sandbox())),
        _ => None,
    }
}

/// The note for a command that failed because this machine's null device
/// refuses sandboxed processes.
///
/// It doubles as the signal that the command may be offered to the user to run
/// outside the sandbox: `execute_tool` looks for [`NULL_DEVICE_RETRY_TAG`] in a
/// failed sandboxed `bash` result and, when it is there, registers an
/// unsandboxed retry the user can approve. So the model is told what happens
/// next rather than told to give up.
pub const NULL_DEVICE_REFUSED_HINT: &str = "\n[device_path_sandbox_refused: this machine's \
     null device (NUL) does not admit sandboxed processes: its security descriptor grants \
     Everyone but not ALL APPLICATION PACKAGES, so any program that opens NUL itself (go, \
     git, some build tools) fails inside the sandbox. It is not a folder permission, so \
     granting folder access cannot fix it. This command can only work outside the \
     sandbox, which needs the user's approval; Flint asks the user for it where it can. Do \
     not retry the same command inside the sandbox.]";

/// Whether sandboxed commands run in an AppContainer that this machine's
/// `\Device\Null` refuses, so a program that opens NUL itself cannot work.
pub fn null_device_refuses_sandbox() -> bool {
    backend() == Backend::AppContainer
        && super::appcontainer::null_device_admits_sandbox() == Some(false)
}

/// The part of [`NULL_DEVICE_REFUSED_HINT`] that identifies it.
pub const NULL_DEVICE_RETRY_TAG: &str = "[device_path_sandbox_refused:";

/// The note for a failure on a device path. `null_denied` is true when this
/// machine's `\Device\Null` refuses AppContainers outright (see
/// [`super::appcontainer::null_device_admits_sandbox`]): then a program that
/// opens NUL itself -- Go, git -- cannot run here whatever the command says,
/// and advice to use the shell's null syntax would be wrong.
fn device_hint(null_denied: bool) -> String {
    if null_denied {
        NULL_DEVICE_REFUSED_HINT.to_string()
    } else {
        "\n[device_path: the failure is on a device path (such as the null device), \
         not on a file the sandbox is hiding. Discard output with the shell's own null \
         syntax instead.]"
            .to_string()
    }
}

/// The program that performs the confined spawn.
///
/// Normally this binary, re-exec'd with a helper argv -- the app and the CLI
/// both call [`appcontainer::run_helper_if_requested`] first thing in `main`,
/// so a re-exec lands in the helper. `JAN_SANDBOX_HELPER_EXE` overrides it for
/// an embedder whose `main` is not ours; a test binary is the case that forced
/// the knob to exist, because libtest owns `main` there and rejects the helper
/// argv before any of this crate runs.
fn helper_exe() -> Option<PathBuf> {
    if let Some(explicit) = crate::compat_env::var_os("SANDBOX_HELPER_EXE") {
        let path = PathBuf::from(explicit);
        if path.is_file() {
            return Some(path);
        }
    }
    #[cfg(test)]
    if let Some(path) = test_helper_exe() {
        return Some(path);
    }
    std::env::current_exe().ok()
}

/// The `jan-sandbox-helper` binary cargo builds alongside a test run.
///
/// A unit test cannot read `CARGO_BIN_EXE_*` (only integration tests can), so
/// the path is derived from the test executable's own: cargo puts unit-test
/// binaries in `target/<profile>/deps/` and bins in `target/<profile>/`.
/// Returns `None` when it is not there, so a missing helper is a normal
/// sandbox-unavailable result rather than a panic.
#[cfg(test)]
fn test_helper_exe() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let deps = exe.parent()?;
    let name = format!("jan-sandbox-helper{}", std::env::consts::EXE_SUFFIX);
    for dir in [deps, deps.parent()?] {
        let candidate = dir.join(&name);
        if candidate.is_file() {
            return Some(candidate);
        }
    }
    None
}

// ---------------------------------------------------------------------------
// Shell probing and selection
// ---------------------------------------------------------------------------

/// How long a probe is given before it is treated as a failure. Generous for
/// what it runs -- `exit 0` -- and bounded so a wedged shell cannot hold up the
/// first command of a session.
const PROBE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);

/// Probe results for this process, keyed by backend and shell path.
///
/// Cached because the answer is a property of the machine, not of the command,
/// and the probe costs a process launch. Invalidated wholesale by
/// [`invalidate_probe_cache`] whenever something that could change the answer
/// changes -- a settings edit, a different sandbox mode, a new `JAN_AGENT_SHELL`.
fn probe_cache() -> &'static Mutex<HashMap<(Backend, PathBuf), ProbeOutcome>> {
    static CACHE: OnceLock<Mutex<HashMap<(Backend, PathBuf), ProbeOutcome>>> = OnceLock::new();
    CACHE.get_or_init(|| Mutex::new(HashMap::new()))
}

/// Forget every cached probe. Call after anything that could change whether a
/// shell starts: the sandbox setting, the shell setting, the environment.
pub fn invalidate_probe_cache() {
    if let Ok(mut cache) = probe_cache().lock() {
        cache.clear();
    }
}

/// Start `cfg` under `policy` and run a harmless command, to find out whether
/// it can run at all here.
///
/// This is the only thing that establishes a shell is usable. Everything else
/// -- the path exists, the file is executable, the ACLs look right -- is
/// necessary and not sufficient: Git Bash on Windows satisfies all of them and
/// still cannot start inside an AppContainer, because the MSYS2 runtime it is
/// built on needs the global object namespace that the container withholds.
/// The only way to know is to try it.
pub fn probe(cfg: &ShellConfig, policy: &Policy) -> ProbeOutcome {
    if !cfg.program.is_file() && proc::which(&cfg.program.to_string_lossy()).is_none() {
        return ProbeOutcome::Missing;
    }
    let key = (backend(), cfg.program.clone());
    if let Ok(cache) = probe_cache().lock() {
        if let Some(hit) = cache.get(&key) {
            return hit.clone();
        }
    }
    let (outcome, verdict) = probe_uncached(cfg, policy);
    // Only a verdict about the shell is kept. A failure that belongs to this
    // one attempt -- a timeout while the machine was busy, a workspace or
    // scratch the caller's session no longer has -- used to be cached with the
    // rest, keyed by nothing but the shell's path. One slow first launch then
    // made every shell "unavailable" for the life of the process, in every
    // session, until something happened to invalidate the cache.
    if verdict == Verdict::Definitive {
        if let Ok(mut cache) = probe_cache().lock() {
            cache.insert(key, outcome.clone());
        }
    }
    outcome
}

/// Wait for `child` for at most `timeout`; past it, kill its whole tree and
/// report `None`.
///
/// `wait_with_output` has no timeout, so the wait happens on a thread. The
/// child moves into that thread, which is how the kill used to be lost: the
/// timeout path returned without it, and every probe that hung -- a sandboxed
/// shell that never starts -- left its helper and that shell running for the
/// life of the app, one more each time a probe was retried.
fn wait_or_kill(
    mut child: std::process::Child,
    timeout: std::time::Duration,
) -> Option<std::io::Result<std::process::Output>> {
    use std::io::Read;
    // The pipes are drained on their own threads so a chatty child cannot
    // fill one and stall; the child itself stays here, where it can be killed.
    let drain = |pipe: Option<Box<dyn Read + Send>>| {
        std::thread::spawn(move || {
            let mut buf = Vec::new();
            if let Some(mut pipe) = pipe {
                let _ = pipe.read_to_end(&mut buf);
            }
            buf
        })
    };
    let stdout = drain(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let stderr = drain(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let deadline = std::time::Instant::now() + timeout;
    loop {
        match child.try_wait() {
            Ok(Some(status)) => {
                return Some(Ok(std::process::Output {
                    status,
                    stdout: stdout.join().unwrap_or_default(),
                    stderr: stderr.join().unwrap_or_default(),
                }))
            }
            Ok(None) if std::time::Instant::now() < deadline => {
                std::thread::sleep(std::time::Duration::from_millis(25))
            }
            Ok(None) => {
                // The whole tree: the helper and the shell it started. Once
                // this was `taskkill /T`, which blocked for a minute on some
                // hosts -- and a blocked probe blocked the readiness check
                // every run waits on. `kill_tree` now walks the tree itself.
                // Then the process directly, in case the tree walk could not
                // open it. The drain threads end when the pipes close.
                let _ = super::proc::kill_tree_child(&mut child);
                let _ = child.kill();
                let _ = child.wait();
                return None;
            }
            Err(e) => return Some(Err(e)),
        }
    }
}

/// Whether a probe result says something about the shell, or only about the
/// attempt that produced it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Verdict {
    /// True of the shell on this machine: worth keeping.
    Definitive,
    /// True of this attempt only: the next call probes again.
    Transient,
}

/// A policy the probe cannot be run under at all, because a directory it names
/// is missing. Says nothing about the shell.
fn missing_policy_directory(policy: &Policy) -> Option<String> {
    if !policy.workspace.is_dir() {
        return Some(format!(
            "workspace does not exist: {}",
            policy.workspace.display()
        ));
    }
    if let Some(scratch) = &policy.scratch_root {
        if !scratch.is_dir() {
            return Some(format!("scratch does not exist: {}", scratch.display()));
        }
    }
    None
}

fn probe_uncached(cfg: &ShellConfig, policy: &Policy) -> (ProbeOutcome, Verdict) {
    if let Some(reason) = missing_policy_directory(policy) {
        return (ProbeOutcome::Unusable { reason }, Verdict::Transient);
    }
    let Some(wrapped) = wrap(cfg, policy) else {
        return (ProbeOutcome::NoSandbox, Verdict::Definitive);
    };
    let mut command = std::process::Command::new(&wrapped.program);
    command.args(&wrapped.args);
    if !wrapped.via_stdin {
        command.arg(proc::PROBE_COMMAND);
    }
    // The same curated environment a real command gets, so the probe tests what
    // will actually happen rather than a friendlier version of it.
    command.env_clear();
    for name in proc::SANDBOX_ENV_ALLOW {
        if let Some(value) = jan_process::host_env_var(name) {
            command.env(name, value);
        }
    }
    command
        .current_dir(&policy.workspace)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());
    {
        use jan_process::CommandConsole;
        command.background();
    }

    let child = match command.spawn() {
        Ok(child) => child,
        Err(e) => {
            return (
                ProbeOutcome::Unusable {
                    reason: format!("the shell could not be started: {e}"),
                },
                Verdict::Transient,
            )
        }
    };

    let output = match wait_or_kill(child, PROBE_TIMEOUT) {
        Some(Ok(output)) => output,
        Some(Err(e)) => {
            return (
                ProbeOutcome::Unusable {
                    reason: format!("the shell could not be waited for: {e}"),
                },
                Verdict::Transient,
            );
        }
        None => {
            return (
                ProbeOutcome::Unusable {
                    reason: format!(
                        "the shell did not finish `{}` within {} seconds",
                        proc::PROBE_COMMAND,
                        PROBE_TIMEOUT.as_secs()
                    ),
                },
                Verdict::Transient,
            )
        }
    };

    if output.status.success() {
        return (ProbeOutcome::Usable, Verdict::Definitive);
    }
    // The helper's own diagnostic is the most specific thing available, so it is
    // passed through rather than replaced by a summary of it.
    let stderr = String::from_utf8_lossy(&output.stderr);
    let detail = stderr
        .lines()
        .find(|line| line.starts_with("ERROR: ") && !line.contains("[stage="))
        .map(|line| line.trim_start_matches("ERROR: ").to_string())
        .unwrap_or_else(|| {
            format!(
                "the shell exited {} without running `{}`",
                output
                    .status
                    .code()
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "abnormally".to_string()),
                proc::PROBE_COMMAND
            )
        });
    (
        ProbeOutcome::Unusable { reason: detail },
        Verdict::Definitive,
    )
}

/// Every shell this host has, with where it came from and whether it starts
/// under `policy`. What a readiness view renders and what a redacted
/// diagnostics copy contains.
///
/// Probing stops after the first usable shell: the ones below it in preference
/// order are reported as untried rather than launched, because the point of the
/// list is to pick one, not to inventory the machine.
pub fn shell_reports(policy: &Policy) -> Vec<ShellReport> {
    let roots = OriginRoots::from_host();
    let configured = crate::compat_env::var_os("AGENT_SHELL").map(PathBuf::from);
    let mut out = Vec::new();
    let mut settled = false;
    for cfg in proc::candidates() {
        let origin = proc::classify_origin(
            &cfg.program,
            configured.as_deref() == Some(cfg.program.as_path()),
            &roots,
        );
        let outcome = if settled {
            ProbeOutcome::Unusable {
                reason: "not tried: an earlier shell in preference order works".to_string(),
            }
        } else {
            let outcome = probe(&cfg, policy);
            settled = outcome.usable();
            outcome
        };
        out.push(ShellReport {
            cfg,
            origin,
            outcome,
        });
    }
    out
}

/// The shell a sandboxed run will use, and what was rejected on the way to it.
#[derive(Debug, Clone)]
pub struct SelectedShell {
    /// The chosen shell, with its origin and its probe result.
    pub report: ShellReport,
    /// Ready to spawn: [`wrap`] already applied.
    pub wrapped: ShellConfig,
    /// Why no POSIX shell is being used, when the chosen one is not POSIX.
    ///
    /// Carried so a refusal can name the real reason -- "Git Bash cannot start
    /// inside an AppContainer" -- rather than saying bash is missing on a
    /// machine where it is plainly installed.
    pub posix_rejected: Option<String>,
}

/// Pick the shell a sandboxed run should use: the first candidate that actually
/// starts under `policy`.
///
/// `Err` carries what every candidate reported, because at that point the user
/// needs the list rather than a verdict. Nothing in it is inferred -- each line
/// is what that shell's own probe said.
pub fn select_shell(policy: &Policy) -> Result<SelectedShell, String> {
    let reports = shell_reports(policy);
    if let Some(usable) = reports.iter().find(|r| r.outcome.usable()) {
        let Some(wrapped) = wrap(&usable.cfg, policy) else {
            if let Some(why) = sandbox_integrity::last_refusal() {
                return Err(why);
            }
            return Err(
                "no OS sandbox backend is available on this system, so no shell can be confined here"
                    .to_string(),
            );
        };
        let posix_rejected = if usable.cfg.flavor == proc::ShellFlavor::Posix {
            None
        } else {
            reports
                .iter()
                .find(|r| r.cfg.flavor == proc::ShellFlavor::Posix)
                .map(|r| match &r.outcome {
                    ProbeOutcome::Unusable { reason } => format!(
                        "{} could not start in the sandbox: {reason}",
                        r.cfg.program.display()
                    ),
                    ProbeOutcome::Missing => format!(
                        "{} is not installed on this machine",
                        r.cfg.program.display()
                    ),
                    ProbeOutcome::NoSandbox => {
                        "no OS sandbox backend is available on this system".to_string()
                    }
                    ProbeOutcome::Usable => "it is usable".to_string(),
                })
                .or_else(|| Some("no POSIX shell is installed on this machine".to_string()))
        };
        return Ok(SelectedShell {
            report: usable.clone(),
            wrapped,
            posix_rejected,
        });
    }
    let mut message = String::from("no shell on this machine could be started in the sandbox:");
    for report in &reports {
        message.push_str(&format!(
            "
  - {} ({}, {}): {}",
            report.cfg.program.display(),
            report.cfg.description,
            report.origin.as_str(),
            match &report.outcome {
                ProbeOutcome::Missing => "not installed".to_string(),
                ProbeOutcome::NoSandbox =>
                    "no OS sandbox backend is available on this system".to_string(),
                ProbeOutcome::Unusable { reason } => reason.clone(),
                ProbeOutcome::Usable => "usable".to_string(),
            }
        ));
    }
    Err(message)
}

/// The first sandbox-usable shell that accepts the `&&`/`||` chaining operators,
/// wrapped ready to spawn -- or `None` when none of the shells that can start
/// under `policy` can chain.
///
/// Used when a command chains but the shell [`select_shell`] would pick cannot
/// parse the operators (Windows PowerShell 5.1). Rather than refuse a command
/// that has a perfectly good execution path, the run is handed to a shell that
/// preserves `&&`/`||` short-circuit semantics and exit codes -- `cmd.exe` on a
/// Windows host with no bash or `pwsh`, since it is always present and, unlike
/// Windows PowerShell 5.1, chains. The candidate order (bash, pwsh, cmd; see
/// [`proc::candidates`]) is honoured, so a POSIX shell or `pwsh` is still
/// preferred when one can be confined.
///
/// Caller contract: only reach here once a POSIX-only command has already been
/// refused ([`proc::requires_posix_shell`]). A chaining command that survives
/// that check uses no construct `cmd` would misread, so running it there is
/// safe; `cmd` given `foo $(bar)` is never produced by this path.
pub fn select_chaining_capable(policy: &Policy) -> Option<SelectedShell> {
    let reports = shell_reports(policy);
    let usable = reports
        .iter()
        .find(|r| r.outcome.usable() && proc::supports_and_or_chaining(&r.cfg))?;
    let wrapped = wrap(&usable.cfg, policy)?;
    Some(SelectedShell {
        report: usable.clone(),
        wrapped,
        posix_rejected: None,
    })
}

/// A Windows-native shell to retry a command on when the selected POSIX shell
/// passed its probe but then could not be spawned for the real command
/// (upstream janhq/jan#9044: a Git for Windows install whose directory grants
/// nothing to `ALL APPLICATION PACKAGES`, an antivirus block, a damaged
/// install -- `os error 203` from `CreateProcessW`).
///
/// Only non-POSIX candidates qualify (PowerShell, cmd, which live under
/// `%SystemRoot%`), and each is probed under the same `policy`, so confinement
/// is unchanged: the retry runs in the same container, workspace and network
/// decision. A shell that would misread `command` is skipped -- a POSIX-only
/// construct, `&&`/`||` on Windows PowerShell 5.1, or cmd's `2>nul` on
/// PowerShell -- and `None` is returned when no native shell can take it, so
/// the caller reports the original failure rather than running the command
/// somewhere it means something else.
pub fn select_native_fallback(policy: &Policy, command: &str) -> Option<ShellConfig> {
    proc::candidates()
        .into_iter()
        .filter(|cfg| cfg.flavor != proc::ShellFlavor::Posix)
        .filter(|cfg| proc::requires_posix_shell_for(command, cfg.flavor).is_none())
        .filter(|cfg| {
            proc::requires_and_or_chaining(command).is_none() || proc::supports_and_or_chaining(cfg)
        })
        .filter(|cfg| {
            cfg.flavor != proc::ShellFlavor::PowerShell
                || crate::tools::shell_diag::cmd_nul_redirects(command).is_empty()
        })
        .find(|cfg| probe(cfg, policy).usable())
        .and_then(|cfg| wrap(&cfg, policy))
}

#[cfg(test)]
mod probe_cache_tests {
    use super::*;

    fn existing_program() -> ShellConfig {
        ShellConfig {
            program: std::env::current_exe().expect("test binary path"),
            args: Vec::new(),
            via_stdin: false,
            description: "probe-cache-test",
            flavor: proc::ShellFlavor::Posix,
        }
    }

    fn unique_missing(tag: &str) -> PathBuf {
        std::env::temp_dir().join(format!(
            "jan-probe-cache-{tag}-{}-{}",
            std::process::id(),
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .map(|d| d.as_nanos())
                .unwrap_or(0)
        ))
    }

    fn cached(cfg: &ShellConfig) -> bool {
        probe_cache()
            .lock()
            .map(|c| c.contains_key(&(backend(), cfg.program.clone())))
            .unwrap_or(false)
    }

    // A probe run under a session whose scratch is gone says nothing about the
    // shell. It used to be cached under the shell's path, so every later
    // session in the process was told no shell could start.
    #[test]
    fn a_missing_scratch_is_reported_but_never_cached() {
        let cfg = existing_program();
        // An owned workspace that exists, so the scratch is the only thing
        // missing -- never the shared host temp root itself.
        let workspace = unique_missing("workspace-owned");
        std::fs::create_dir_all(&workspace).unwrap();
        let scratch = unique_missing("scratch");
        let policy = Policy::new(&workspace, false).with_scratch_root(&scratch);

        let outcome = probe(&cfg, &policy);

        match outcome {
            ProbeOutcome::Unusable { reason } => {
                assert!(reason.contains("scratch does not exist"), "{reason}")
            }
            other => panic!("expected an unusable outcome, got {other:?}"),
        }
        assert!(!cached(&cfg), "a per-attempt failure must not be cached");
        assert!(!scratch.exists(), "the probe must not create the scratch");
        let _ = std::fs::remove_dir_all(&workspace);
    }

    #[test]
    fn a_missing_workspace_is_transient_too() {
        let cfg = existing_program();
        let workspace = unique_missing("workspace");
        let policy = Policy::new(&workspace, false);

        let (outcome, verdict) = probe_uncached(&cfg, &policy);

        assert_eq!(verdict, Verdict::Transient);
        assert!(matches!(outcome, ProbeOutcome::Unusable { .. }));
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    pub(super) fn cfg() -> ShellConfig {
        ShellConfig {
            program: PathBuf::from("/bin/bash"),
            args: vec!["-c".to_string()],
            via_stdin: false,
            description: "bash",
            flavor: proc::ShellFlavor::Posix,
        }
    }

    pub(super) fn policy() -> Policy {
        Policy::new(Path::new("/data/agent-workspace/threads/t1"), false)
    }

    pub(super) fn joined(args: &[String]) -> String {
        args.join(" ")
    }

    /// A workspace with a normal repository and a write root that is a linked
    /// worktree, on the real disk because the guard looks at what exists.
    fn repo_fixture(tag: &str) -> (PathBuf, PathBuf, PathBuf) {
        let base = std::env::temp_dir().join(format!("jan-w13-{tag}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let ws = base.join("ws");
        let wt = base.join("wt");
        std::fs::create_dir_all(ws.join(".git/hooks")).unwrap();
        std::fs::write(ws.join(".git/config"), "[core]\n").unwrap();
        std::fs::create_dir_all(&wt).unwrap();
        std::fs::write(wt.join(".git"), "gitdir: /elsewhere").unwrap();
        (base, ws, wt)
    }

    #[test]
    fn bwrap_binds_hooks_and_config_read_only_after_every_writable_bind() {
        let (base, ws, wt) = repo_fixture("bwrap");
        let p = Policy::new(&ws, false).with_write_roots(vec![wt.clone()]);
        let args = bwrap_args(&p, &cfg());
        let text = joined(&args);
        let hooks = ws.join(".git").join("hooks").to_string_lossy().to_string();
        let config = ws.join(".git").join("config").to_string_lossy().to_string();
        let ptr = wt.join(".git").to_string_lossy().to_string();
        let ws_s = ws.to_string_lossy().to_string();
        let wt_s = wt.to_string_lossy().to_string();
        let last_rw = text.rfind(&format!("--bind {wt_s} {wt_s}")).unwrap()
            .max(text.rfind(&format!("--bind {ws_s} {ws_s}")).unwrap());
        for path in [&hooks, &config, &ptr] {
            let needle = format!("--ro-bind-try {path} {path}");
            let at = text.find(&needle).unwrap_or_else(|| panic!("missing {needle}: {text}"));
            assert!(at > last_rw, "{path} must follow the writable binds: {text}");
        }
        // Ordinary repository files are not bound read-only: commit and checkout
        // write the index, refs and objects.
        let objects = ws.join(".git").join("objects").to_string_lossy().to_string();
        assert!(!text.contains(&objects) && !text.contains(&format!("{g} {g}", g = ws.join(".git").to_string_lossy())));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn bwrap_leaves_a_folder_without_dot_git_alone() {
        let base = std::env::temp_dir().join(format!("jan-w13-none-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        std::fs::create_dir_all(&base).unwrap();
        let text = joined(&bwrap_args(&Policy::new(&base, false), &cfg()));
        assert!(!text.contains(&base.join(".git").to_string_lossy().to_string()), "{text}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn seatbelt_denies_writes_to_hooks_and_config() {
        let (base, ws, wt) = repo_fixture("seatbelt");
        let p = Policy::new(&ws, false).with_write_roots(vec![wt.clone()]);
        let profile = seatbelt_policy(&p);
        assert!(profile.contains("(deny file-write* (subpath (param \"GIT_GUARD_DIR_0\")))"), "{profile}");
        assert!(profile.contains("(deny file-write* (literal (param \"GIT_GUARD_FILE_0\")))"), "{profile}");
        assert!(profile.contains("GIT_GUARD_FILE_1"), "{profile}");
        let args = seatbelt_args(&p, &cfg());
        assert!(args.contains(&format!("-DGIT_GUARD_DIR_0={}", ws.join(".git").join("hooks").display())), "{args:?}");
        assert!(args.contains(&format!("-DGIT_GUARD_FILE_0={}", ws.join(".git").join("config").display())), "{args:?}");
        assert!(args.contains(&format!("-DGIT_GUARD_FILE_1={}", wt.join(".git").display())), "{args:?}");
        // The deny follows every allow, the network rules apart.
        let deny = profile.find("GIT_GUARD_DIR_0").unwrap();
        assert!(deny > profile.rfind("(allow file-write*").unwrap());
        let plain = seatbelt_policy(&Policy::new(&base.join("none"), false));
        assert!(!plain.contains("GIT_GUARD"));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn bwrap_mounts_root_read_only_before_layering_on_it() {
        let args = bwrap_args(&policy(), &cfg());
        let text = joined(&args);
        assert!(text.contains("--ro-bind / /"));
        // Order is the enforcement: the workspace bind must come after the tmpfs
        // that hides $HOME, or it would be buried by it.
        if let (Some(tmpfs), Some(bind)) = (text.find("--tmpfs /home"), text.find("--bind /data")) {
            assert!(tmpfs < bind, "workspace bind must follow the $HOME tmpfs");
        }
    }

    /// Jozkah/jan#210: `/run` (session D-Bus, systemd --user, ssh-agent) is
    /// masked right after the root bind and before anything is bound on top,
    /// and only name resolution comes back, only with the network on.
    #[cfg(target_os = "linux")]
    #[test]
    fn bwrap_masks_run_before_the_workspace_and_keeps_resolve_only_with_network() {
        let text = joined(&bwrap_args(&policy(), &cfg()));
        let root = text.find("--ro-bind / /").expect("root bind");
        let run = text.find("--tmpfs /run").expect("/run tmpfs");
        let ws = text.find("--bind /data").expect("workspace bind");
        assert!(root < run && run < ws, "{text}");
        assert!(!text.contains("/run/user"), "{text}");
        assert!(!text.contains("/run/systemd/resolve"), "{text}");
        for keep in RUN_KEEP {
            assert!(text.contains(&format!("--ro-bind-try {keep} {keep}")), "{text}");
        }

        let open = joined(&bwrap_args(
            &Policy::new(Path::new("/data/agent-workspace/threads/t1"), true),
            &cfg(),
        ));
        assert!(
            open.contains("--ro-bind-try /run/systemd/resolve /run/systemd/resolve"),
            "{open}"
        );
        assert!(open.find("--tmpfs /run").unwrap() < open.find("/run/systemd/resolve").unwrap());
    }

    #[test]
    fn bwrap_binds_the_workspace_writable_and_chdirs_into_it() {
        let args = bwrap_args(&policy(), &cfg());
        let text = joined(&args);
        let ws = "/data/agent-workspace/threads/t1";
        assert!(text.contains(&format!("--bind {ws} {ws}")));
        assert!(text.contains(&format!("--chdir {ws}")));
    }

    /// A run writing to a managed worktree starts the shell there; a start
    /// outside the write roots is ignored rather than trusted.
    fn paths(items: &[&str]) -> Vec<PathBuf> {
        items.iter().map(PathBuf::from).collect()
    }

    #[test]
    fn escape_anchors_are_the_top_ancestor_under_tmp_and_home() {
        let home = Path::new("/home/u");
        let p = Policy::new(Path::new("/srv/ws"), false)
            .with_write_roots(paths(&["/home/u/Projects/app", "/tmp/qa/folders/f"]));
        assert_eq!(
            escape_anchors(&p, Some(home), &[]),
            paths(&["/home/u/Projects", "/tmp/qa"])
        );
    }

    #[test]
    fn escape_anchors_skip_what_has_no_ancestor_to_protect() {
        let home = Path::new("/home/u");
        // Directly in the tmpfs: its parent is the tmpfs itself (the known gap).
        let direct = Policy::new(Path::new("/srv/ws"), false)
            .with_write_roots(paths(&["/home/u/app", "/tmp/f"]));
        assert!(escape_anchors(&direct, Some(home), &[]).is_empty());
        // A read-only `$HOME` is the host's own directories, already refusing.
        let ro = Policy::new(Path::new("/srv/ws"), false)
            .with_home_readonly(true)
            .with_write_roots(paths(&["/home/u/Projects/app"]));
        assert!(escape_anchors(&ro, Some(home), &[]).is_empty());
        // Outside both tmpfs mounts the read-only root already refuses.
        let outside = Policy::new(Path::new("/srv/a/ws"), false);
        assert!(escape_anchors(&outside, Some(home), &[]).is_empty());
    }

    /// An anchor never covers what must stay writable or is masked on its own,
    /// and never sits on a bound root, where the remount would hit the bind.
    #[test]
    fn escape_anchors_never_cover_writable_or_bound_paths() {
        let home = Path::new("/home/u");
        let ws = Path::new("/home/u/.local/share/Jan/data/ws/t1");
        let desktop =
            Policy::new(ws, false).with_mask_root(Path::new("/home/u/.local/share/Jan/data"));
        assert!(
            escape_anchors(&desktop, Some(home), &[]).is_empty(),
            "the mask covers the workspace"
        );
        let scratch = Policy::new(Path::new("/home/u/.cache/proj"), false)
            .with_scratch_root(Path::new("/home/u/.cache/jan/s1"));
        assert!(
            escape_anchors(&scratch, Some(home), &[]).is_empty(),
            "~/.cache holds the scratch"
        );
        let nested = Policy::new(Path::new("/srv/ws"), false)
            .with_write_roots(paths(&["/home/u/Projects", "/home/u/Projects/app"]));
        assert!(
            escape_anchors(&nested, Some(home), &[]).is_empty(),
            "~/Projects is itself bound"
        );
        // A `$HOME` inside `/tmp` must not be buried under a `/tmp` anchor.
        let tmp_home = Policy::new(Path::new("/srv/ws"), false)
            .with_write_roots(paths(&["/tmp/qa/folders/f"]));
        assert!(escape_anchors(&tmp_home, Some(Path::new("/tmp/qa/home")), &[]).is_empty());
        // A configured write allowance is writable at its own path too.
        let fs = Policy::new(Path::new("/srv/ws"), false)
            .with_write_roots(paths(&["/home/u/Projects/app"]));
        assert!(
            escape_anchors(&fs, Some(home), &paths(&["/home/u/Projects/other"])).is_empty(),
            "an [tools.fs] allow_write under the anchor stays writable"
        );
    }

    /// The anchor is mounted before the root it protects and remounted
    /// read-only after every bind, so the binds stay writable beneath it.
    #[test]
    fn bwrap_mounts_an_anchor_before_the_root_and_remounts_it_read_only_after() {
        let Some(home) = home_dir() else { return };
        let repo = home.join("jan-anchor-test/app");
        let anchor = home.join("jan-anchor-test");
        let (repo, anchor) = (repo.to_string_lossy(), anchor.to_string_lossy());
        let text = joined(&bwrap_args(
            &policy().with_write_roots(vec![PathBuf::from(&*repo)]),
            &cfg(),
        ));
        let tmpfs = text
            .find(&format!("--tmpfs {anchor} "))
            .expect("anchor tmpfs");
        let bind = text
            .find(&format!("--bind {repo} {repo}"))
            .expect("root bind");
        let ws_bind = text
            .find("--bind /data/agent-workspace/threads/t1")
            .expect("ws bind");
        let remount = text
            .find(&format!("--remount-ro {anchor} "))
            .expect("anchor remount");
        let chdir = text.find("--chdir").expect("chdir");
        assert!(
            tmpfs < bind && bind < ws_bind && ws_bind < remount && remount < chdir,
            "{text}"
        );
    }

    /// Writes into the masks are refused rather than discarded; a mask inside a
    /// bind is no longer the top mount there and is left alone.
    #[test]
    fn bwrap_remounts_the_masks_read_only_unless_a_bind_contains_them() {
        let mask = "/data";
        let hide = "/srv/u/.jan";
        let p = policy()
            .with_mask_root(Path::new(mask))
            .with_hide_root(Path::new(hide));
        let text = joined(&bwrap_args(&p, &cfg()));
        let ws_bind = text
            .find("--bind /data/agent-workspace/threads/t1")
            .expect("ws bind");
        let remount = text
            .find(&format!("--remount-ro {mask} "))
            .expect("mask remount");
        assert!(ws_bind < remount, "{text}");
        assert!(text.contains(&format!("--remount-ro {hide} ")), "{text}");
        let around =
            Policy::new(Path::new("/srv/u"), false).with_mask_root(Path::new("/srv/u/data"));
        let text = joined(&bwrap_args(&around, &cfg()));
        assert!(!text.contains("--remount-ro /srv/u/data"), "{text}");
    }

    #[test]
    fn bwrap_chdirs_into_the_start_dir_only_when_it_is_a_write_root() {
        let wt = PathBuf::from("/data/agent-workspace/worktrees/repo/s1");
        let started = policy().with_write_roots(vec![wt.clone()]).with_start_dir(&wt);
        let text = joined(&bwrap_args(&started, &cfg()));
        assert!(text.contains(&format!("--chdir {}", wt.display())), "{text}");

        let ignored = policy().with_start_dir(&wt);
        assert_eq!(ignored.start_dir(), ignored.workspace.as_path());
    }

    #[test]
    fn bwrap_masks_home_by_default_and_reads_it_when_configured() {
        let Some(home) = home_dir() else {
            panic!("test needs a HOME");
        };
        let home = home.to_string_lossy();
        // The needles end in a space and the argument text is padded with one,
        // so `--tmpfs $HOME` does not also match `--tmpfs $HOME/.docker` (the
        // credential directories under the home are masked the same way).
        let ro_bind = format!("--ro-bind {home} {home} ");
        let tmpfs = format!("--tmpfs {home} ");

        // Default: an empty tmpfs hides the home.
        let masked = format!("{} ", joined(&bwrap_args(&policy(), &cfg())));
        assert!(masked.contains(&tmpfs), "{masked}");
        assert!(!masked.contains(&ro_bind), "{masked}");

        // home_readonly: the home is bound read-only instead of hidden.
        let ro = format!("{} ", joined(&bwrap_args(&policy().with_home_readonly(true), &cfg())));
        assert!(!ro.contains(&tmpfs), "{ro}");
        assert!(ro.contains(&ro_bind), "{ro}");
    }

    /// The workspace bind makes the whole project reachable, so the mask must be
    /// layered on after it or it would be shadowed and silently do nothing.
    #[test]
    fn bwrap_hides_the_agent_state_dir_after_binding_the_workspace() {
        let ws = "/data/agent-workspace/threads/t1";
        let hide = format!("{ws}/.jan");
        let text = joined(&bwrap_args(
            &policy().with_hide_root(Path::new(&hide)),
            &cfg(),
        ));
        let bind = text.find(&format!("--bind {ws} {ws}")).expect("bind");
        let tmpfs = text.find(&format!("--tmpfs {hide}")).expect("hide tmpfs");
        assert!(
            bind < tmpfs,
            "the mask must follow the workspace bind: {text}"
        );
        // Unset by default, so nothing is hidden where no state dir is named.
        assert!(!joined(&bwrap_args(&policy(), &cfg())).contains(".jan"));
    }

    /// The bind order *is* the enforcement, on both sides: after the `$HOME`
    /// tmpfs so a folder living under the home is punched back through the mask,
    /// and before the workspace bind so a read root can never shadow the only
    /// writable path.
    #[test]
    fn bwrap_binds_read_roots_between_the_home_mask_and_the_workspace() {
        let ws = "/data/agent-workspace/threads/t1";
        let repo = "/home/u/Projects/app";
        let text = joined(&bwrap_args(
            &policy().with_read_roots(vec![PathBuf::from(repo)]),
            &cfg(),
        ));
        let home = home_dir().expect("a home dir");
        let home_tmpfs = text
            .find(&format!("--tmpfs {}", home.to_string_lossy()))
            .expect("home tmpfs");
        let ro = text
            .find(&format!("--ro-bind {repo} {repo}"))
            .expect("read root bind");
        let bind = text.find(&format!("--bind {ws} {ws}")).expect("ws bind");
        assert!(
            home_tmpfs < ro,
            "read root must follow the home mask: {text}"
        );
        assert!(
            ro < bind,
            "read root must precede the workspace bind: {text}"
        );
    }

    #[test]
    fn bwrap_binds_read_roots_read_only_and_omits_them_by_default() {
        let repo = "/home/u/repo";
        let text = joined(&bwrap_args(
            &policy().with_read_roots(vec![PathBuf::from(repo)]),
            &cfg(),
        ));
        assert!(text.contains(&format!("--ro-bind {repo} {repo}")), "{text}");
        assert!(
            !text.contains(&format!("--bind {repo} {repo}")),
            "never writable: {text}"
        );
        assert!(!joined(&bwrap_args(&policy(), &cfg())).contains(repo));
    }

    /// Seatbelt takes the last matching rule, so the read allow has to come
    /// after the HOME/MASK denials or a folder inside either stays unreadable.
    #[test]
    fn seatbelt_allows_read_roots_after_the_denials_and_never_writes() {
        let repo = "/Users/u/repo";
        let p = seatbelt_policy(
            &policy()
                .with_mask_root(Path::new("/data"))
                .with_read_roots(vec![PathBuf::from(repo)]),
        );
        let deny = p
            .find("(deny file-read* (subpath (param \"MASK_ROOT_0\")))")
            .expect("mask deny");
        let allow = p
            .find("(allow file-read* (subpath (param \"READ_ROOT_0\")))")
            .expect("read root allow");
        assert!(deny < allow, "the allow must win over the denials: {p}");
        assert!(
            !p.contains("(allow file-write* (subpath (param \"READ_ROOT_0\")))"),
            "a read root is never writable: {p}"
        );

        let args = seatbelt_args(&policy().with_read_roots(vec![PathBuf::from(repo)]), &cfg());
        assert!(args.iter().any(|a| a == &format!("-DREAD_ROOT_0={repo}")));
    }

    #[test]
    fn seatbelt_denies_external_volumes_before_the_workspace_is_allowed() {
        let deny = "(deny file-read* (subpath \"/Volumes\") (subpath \"/Users/Shared\"))";
        let p = seatbelt_policy(&policy());
        let d = p.find(deny).expect("volumes deny");
        assert!(p.find("(allow file-read*)\n").expect("open read") < d);
        let ws = p
            .find("(allow file-read* (subpath (param \"WORKSPACE\")))")
            .expect("workspace allow");
        assert!(d < ws, "a workspace under /Volumes must be re-allowed: {p}");

        let q = seatbelt_policy(
            &Policy::new(Path::new("/Volumes/Ext/proj"), false)
                .with_read_roots(vec![PathBuf::from("/Volumes/Ext/ref")])
                .with_write_roots(vec![PathBuf::from("/Volumes/Ext/wt")]),
        );
        let d = q.find(deny).expect("volumes deny");
        for allow in [
            "(allow file-read* (subpath (param \"WORKSPACE\")))",
            "(allow file-read* (subpath (param \"READ_ROOT_0\")))",
            "(allow file-read* (subpath (param \"WRITE_ROOT_0\")))",
        ] {
            assert!(d < q.find(allow).expect(allow), "{allow}: {q}");
        }
    }

    #[test]
    fn seatbelt_security_server_lookup_needs_the_network() {
        assert!(!seatbelt_policy(&policy()).contains("com.apple.SecurityServer"));
        let online = Policy::new(Path::new("/data/agent-workspace/threads/t1"), true);
        assert!(seatbelt_policy(&online).contains("com.apple.SecurityServer"));
    }

    #[test]
    fn pasta_wraps_the_whole_bwrap_invocation() {
        let inner = vec!["--share-net".to_string(), "--".to_string(), "sh".to_string()];
        let args = pasta_wrap_args(Path::new("/usr/bin/bwrap"), &inner, &["--ipv4-only"]);
        let line = joined(&args);
        assert!(
            line.starts_with("--config-net -q --no-map-gw --dns none --ipv4-only -- /usr/bin/bwrap --share-net -- sh"),
            "{line}"
        );
        let real = bwrap_args(&Policy::new(Path::new("/data/ws"), true), &cfg());
        assert!(real.iter().any(|a| a == "--share-net"));
        assert!(pasta_wrap_args(Path::new("bwrap"), &real, &[]).ends_with(&real));
        let mut bound = real.clone();
        bind_uplink_resolvers(&mut bound, Path::new("/run/systemd/resolve/stub-resolv.conf"));
        let at = bound.iter().position(|a| a == "--").expect("separator");
        assert_eq!(bound[at - 3..at], ["--ro-bind", UPLINK_RESOLVERS, "/run/systemd/resolve/stub-resolv.conf"]);
        assert_eq!(bound.len(), real.len() + 3);
    }

    /// The namespace of pasta has a loopback of its own, so a resolver on `127.0.0.53` is
    /// not there, and without a route pasta does not start.
    #[test]
    fn pasta_is_started_for_the_network_that_there_is() {
        let route4 = "Iface\tDestination\tGateway \tFlags\tRefCnt\tUse\tMetric\tMask\t\tMTU\tWindow\tIRTT\n\
                      eth0\t00000000\t0101000A\t0003\t0\t0\t100\t00000000\t0\t0\t0\n\
                      eth0\t0001000A\t00000000\t0001\t0\t0\t100\t00F0FFFF\t0\t0\t0\n";
        let local4 = route4.lines().filter(|line| !line.contains("0101000A")).collect::<Vec<_>>().join("\n");
        let zeros = "0".repeat(32);
        let line6 = |interface: &str| format!("{zeros} 00 {zeros} 00 {zeros} 00000400 00000001 00000000 00000003 {interface}\n");
        let (nowhere6, route6) = (line6("lo"), line6("lo") + &line6("eth0"));
        let (stub, router) = ("# stub\nnameserver 127.0.0.53\noptions edns0\n", "search lan\nnameserver 192.168.1.1\n");
        let plan = |options: &[&'static str], uplink_resolvers| Some(PastaPlan { options: options.to_vec(), uplink_resolvers });

        assert_eq!(PastaPlan::new(route4, &route6, router, ""), plan(&[], false));
        assert_eq!(PastaPlan::new(route4, &nowhere6, router, ""), plan(&["--ipv4-only"], false));
        assert_eq!(PastaPlan::new(&local4, &route6, "nameserver fe80::1%eth0\n", ""), plan(&["--ipv6-only"], false));
        assert_eq!(PastaPlan::new(route4, "", stub, router), plan(&["--ipv4-only"], true));
        assert_eq!(PastaPlan::new(route4, "", "nameserver 127.0.0.1\nnameserver 192.168.1.1\n", ""), plan(&["--ipv4-only"], false));
        // Better the network of the machine than none: no route, or another resolver on it.
        assert_eq!(PastaPlan::new(&local4, &nowhere6, router, ""), None);
        assert_eq!(PastaPlan::new(route4, &route6, stub, ""), None);
        assert_eq!(PastaPlan::new(route4, &route6, "nameserver ::1\n", "nameserver 127.0.0.1\n"), None);
        assert_eq!(PastaPlan::new(route4, &route6, "", ""), None);
    }

    /// sandbox-exec refuses a profile that references a parameter no `-D`
    /// supplies, so the rule and the argument have to appear together.
    #[test]
    fn seatbelt_omits_the_read_root_rule_when_there_is_none() {
        let p = seatbelt_policy(&policy());
        assert!(!p.contains("READ_ROOT"), "{p}");
        assert!(!seatbelt_args(&policy(), &cfg())
            .iter()
            .any(|a| a.contains("READ_ROOT")));
    }

    /// Jozkah/jan#124: every hide root is masked, each after the workspace
    /// and write-root binds, and a repeat is kept once.
    #[test]
    fn several_hide_roots_are_all_hidden_last() {
        let ws = "/data/agent-workspace/threads/t1";
        let wt = "/data/worktrees/repo/s1";
        let p = policy()
            .with_write_roots(vec![PathBuf::from(wt)])
            .with_hide_root(Path::new(&format!("{ws}/.jan")))
            .with_hide_root(Path::new(&format!("{wt}/.jan")))
            .with_hide_root(Path::new(&format!("{wt}/.jan")));
        assert_eq!(p.hide_roots.len(), 2);

        let text = joined(&bwrap_args(&p, &cfg()));
        let wt_bind = text.find(&format!("--bind {wt} {wt}")).expect("write root bind");
        let ws_bind = text.find(&format!("--bind {ws} {ws}")).expect("workspace bind");
        let ws_hide = text.find(&format!("--tmpfs {ws}/.jan")).expect("workspace hide");
        let wt_hide = text.find(&format!("--tmpfs {wt}/.jan")).expect("write root hide");
        assert!(wt_bind < wt_hide && ws_bind < wt_hide && ws_bind < ws_hide, "{text}");

        let profile = seatbelt_policy(&p);
        let allow = profile
            .find("(allow file-write* (subpath (param \"WRITE_ROOT_0\")))")
            .expect("write allow");
        let deny = profile
            .find("(deny file-write* (subpath (param \"HIDE_ROOT_1\")))")
            .expect("second hide deny");
        assert!(allow < deny, "{profile}");
        assert!(profile.contains("(deny file-read* (subpath (param \"HIDE_ROOT_1\")))"));
        let args = joined(&seatbelt_args(&p, &cfg()));
        assert!(args.contains(&format!("-DHIDE_ROOT={ws}/.jan")), "{args}");
        assert!(args.contains(&format!("-DHIDE_ROOT_1={wt}/.jan")), "{args}");
        assert!(!profile.contains("HIDE_ROOT_2"));
    }

    #[test]
    fn seatbelt_denies_the_agent_state_dir_last() {
        let hide = "/data/agent-workspace/threads/t1/.jan";
        let p = policy().with_hide_root(Path::new(hide));
        let profile = seatbelt_policy(&p);
        let allow = profile
            .find("(allow file-read* (subpath (param \"WORKSPACE\")))")
            .expect("workspace allow");
        let deny = profile
            .find("(deny file-read* (subpath (param \"HIDE_ROOT\")))")
            .expect("hide deny");
        assert!(allow < deny, "later rules win, so the deny must come last");
        assert!(profile.contains("(deny file-write* (subpath (param \"HIDE_ROOT\")))"));
        // The path travels as a -D parameter, never interpolated into the profile.
        assert!(!profile.contains(hide), "{profile}");
        assert!(joined(&seatbelt_args(&p, &cfg())).contains(&format!("-DHIDE_ROOT={hide}")));
        assert!(!seatbelt_policy(&policy()).contains("HIDE_ROOT"));
    }

    #[test]
    fn bwrap_denies_network_unless_allowed() {
        let denied = joined(&bwrap_args(&policy(), &cfg()));
        assert!(denied.contains("--unshare-all"));
        assert!(!denied.contains("--share-net"));

        let allowed = joined(&bwrap_args(
            &Policy::new(Path::new("/data/ws"), true),
            &cfg(),
        ));
        assert!(allowed.contains("--unshare-all"));
        assert!(allowed.contains("--share-net"));
    }

    #[test]
    fn bwrap_hardens_the_tree_and_terminal() {
        let text = joined(&bwrap_args(&policy(), &cfg()));
        assert!(text.contains("--die-with-parent"));
        assert!(text.contains("--new-session"));
        assert!(text.contains("--proc /proc"));
        assert!(text.contains("--tmpfs /tmp"));
    }

    /// The scratch is bound at its own path, never over `/tmp`, so the name the
    /// shell uses exists outside the sandbox too (an escalated command, the file
    /// tools). `/tmp` stays a throwaway tmpfs, mounted before the scratch so a
    /// scratch inside the host temp dir is not hidden by it, and the scratch is
    /// bound before the workspace, like the attached roots.
    #[test]
    fn bwrap_binds_the_scratch_at_its_real_path() {
        let scratch = Path::new("/tmp/jan-agent-s1");
        let s = scratch.to_string_lossy();

        let default = joined(&bwrap_args(&policy(), &cfg()));
        assert!(default.contains("--tmpfs /tmp"), "{default}");
        assert!(!default.contains(&format!("--bind {s}")), "{default}");

        let bound = joined(&bwrap_args(&policy().with_scratch_root(scratch), &cfg()));
        assert!(!bound.contains(&format!("--bind {s} /tmp ")), "{bound}");
        let tmp = bound.find("--tmpfs /tmp ").expect(&bound);
        let at = bound.find(&format!("--bind {s} {s} ")).expect(&bound);
        let ws = bound.find("--bind /data/agent-workspace/threads/t1 ").expect(&bound);
        assert!(tmp < at && at < ws, "{bound}");
    }

    /// The project's package cache is bound read-write at its real path after
    /// the `$HOME` tmpfs (it lives in the user's cache folder) and before the
    /// workspace, and every cache variable is set inside the sandbox only.
    #[test]
    fn bwrap_binds_the_package_cache_and_points_the_cache_env_at_it() {
        let pkg = Path::new("/home/u/.cache/flint/pkg/proj-0123456789ab");
        let p = pkg.to_string_lossy();
        let plain = joined(&bwrap_args(&policy(), &cfg()));
        assert!(!plain.contains("--setenv"), "{plain}");
        let text = joined(&bwrap_args(&policy().with_pkg_cache(pkg), &cfg()));
        let bind = text.find(&format!("--bind {p} {p} ")).expect(&text);
        let ws = text.find("--bind /data/agent-workspace/threads/t1 ").expect(&text);
        assert!(bind < ws, "{text}");
        if let Some(home) = home_dir() {
            let mask = text.find(&format!("--tmpfs {} ", home.to_string_lossy())).expect(&text);
            assert!(mask < bind, "{text}");
        }
        for (name, sub) in PKG_CACHE_ENV {
            assert!(
                text.contains(&format!("--setenv {name} {}", pkg.join(sub).to_string_lossy())),
                "{name}: {text}"
            );
        }
        assert!(text.contains("npm_config_cache") && text.contains("PIP_CACHE_DIR"), "{text}");
        assert!(!text.contains("CARGO_HOME"), "{text}");
    }

    /// Seatbelt grants the package cache by parameter, after the home denial,
    /// and sets the cache variables through `env` inside the sandbox.
    #[test]
    fn seatbelt_grants_the_package_cache_and_sets_its_env_inside() {
        let pkg = Path::new("/Users/u/Library/Caches/flint/pkg/proj-0123456789ab");
        let with = policy().with_pkg_cache(pkg);
        let profile = seatbelt_policy(&with);
        assert!(profile.contains("(allow file-write* (subpath (param \"PKG_CACHE\")))"), "{profile}");
        assert!(!seatbelt_policy(&policy()).contains("PKG_CACHE"));
        let args = seatbelt_args(&with, &cfg());
        assert!(args.contains(&format!("-DPKG_CACHE={}", fs_policy::canonical(pkg).to_string_lossy())));
        let sep = args.iter().position(|a| a == "--").expect("separator");
        assert_eq!(args[sep + 1], "/usr/bin/env");
        let npm = format!("npm_config_cache={}", pkg.join("npm").to_string_lossy());
        assert!(args[sep + 1..].contains(&npm), "{args:?}");
        let plain = seatbelt_args(&policy(), &cfg());
        assert!(!plain.iter().any(|a| a.starts_with("npm_config_cache=")), "{plain:?}");
    }

    /// `/var/folders`, where macOS keeps temp files, is a link, and the rules are held
    /// against real paths: no program could write to its temp folder.
    #[cfg(unix)]
    #[test]
    fn seatbelt_names_the_temp_folder_by_its_real_path() {
        let dir = tempfile::tempdir().unwrap();
        let real = dir.path().canonicalize().unwrap().join("real");
        std::fs::create_dir_all(real.join("scratch")).unwrap();
        std::os::unix::fs::symlink(&real, dir.path().join("link")).unwrap();
        let named = policy().with_scratch_root(&dir.path().join("link").join("scratch"));
        let args = seatbelt_args(&named, &cfg());
        for name in ["SCRATCH", "TMPDIR"] {
            let rule = format!("-D{name}={}", real.join("scratch").to_string_lossy());
            assert!(args.contains(&rule), "{rule}: {args:?}");
        }
        // Without one the common temp folder is not opened by its real path.
        let rule = format!("-DTMPDIR={}", std::env::temp_dir().to_string_lossy());
        assert!(seatbelt_args(&policy(), &cfg()).contains(&rule), "{rule}");
    }

    /// Git and Node look at every folder above a project, and `/Users/me` was closed: no
    /// Git command and no script of a project under the home worked.
    #[test]
    fn seatbelt_lets_the_shell_look_at_the_folders_above_a_project_and_no_more() {
        let project = Path::new("/Users/me/work/app");
        let with = policy().with_write_roots(vec![project.to_path_buf()]);
        let args = seatbelt_args(&with, &cfg());
        let profile = seatbelt_policy(&with);
        let given: Vec<&str> = args.iter().filter_map(|a| a.strip_prefix("-DABOVE_")?.split_once('=')).map(|(_, path)| path).collect();
        for folder in fs_policy::canonical(project).ancestors().skip(1).filter(|f| f.parent().is_some()) {
            assert!(given.contains(&&*folder.to_string_lossy()), "{folder:?}: {given:?}");
        }
        assert!(!given.contains(&&*fs_policy::canonical(project).to_string_lossy()));
        // One rule for each, for the folder alone and for no more than a look.
        let rules: Vec<&str> = profile.lines().filter(|line| line.contains("ABOVE_")).collect();
        assert_eq!(rules.len(), given.len());
        assert!(rules.iter().all(|rule| rule.starts_with("(allow file-read-metadata (literal ")), "{rules:?}");
        // Later rules win: after the home, before what is hidden.
        let at = |text: &str| profile.find(text).unwrap_or_else(|| panic!("{text}: {profile}"));
        if home_dir().is_some() {
            assert!(at("HOME_ROOT") < at("ABOVE_0"));
        }
        let hidden = seatbelt_policy(&with.with_hide_root(Path::new("/Users/me/work/app/.jan")));
        assert!(hidden.find("ABOVE_0") < hidden.find("HIDE_ROOT"));
    }

    /// The home is closed to the shell, and Git ends with an error when it may not read
    /// `~/.gitconfig`: no Git command worked for anyone who has one.
    #[test]
    fn git_in_the_seatbelt_shell_does_without_the_settings_of_the_user() {
        let Some(home) = home_dir() else { return };
        let told = |policy: &Policy| {
            let args = seatbelt_args(policy, &cfg());
            let sep = args.iter().position(|a| a == "--").expect("separator");
            args[sep + 1..].contains(&"GIT_CONFIG_GLOBAL=/dev/null".to_string())
        };
        assert!(told(&policy()));
        // Whoever opened the file to the shell keeps it.
        assert!(!told(&policy().with_home_readonly(true)));
        assert!(!told(&policy().with_read_roots(vec![home.join(".gitconfig")])));
    }

    #[test]
    fn bwrap_ends_with_the_shell_so_the_command_appends_last() {
        let args = bwrap_args(&policy(), &cfg());
        let sep = args.iter().position(|a| a == "--").expect("separator");
        assert_eq!(
            &args[sep + 1..],
            &["/bin/bash".to_string(), "-c".to_string()]
        );
    }

    #[test]
    fn seatbelt_closes_by_default_then_opens_reads() {
        let p = seatbelt_policy(&policy());
        assert!(p.starts_with("(version 1)\n(deny default)"));
        assert!(p.contains("(allow file-read*)"));
    }

    #[test]
    fn seatbelt_keeps_home_readable_but_unwritable_when_configured() {
        // home_readonly: no home read-denial, and the write section never opens
        // HOME_ROOT, so reads work but writes stay confined to workspace/temp.
        let p = seatbelt_policy(&policy().with_home_readonly(true));
        assert!(
            !p.contains("(deny file-read* (subpath (param \"HOME_ROOT\")))"),
            "{p}"
        );
        assert!(p.contains("(allow file-read*)"), "{p}");
        assert!(
            !p.contains("(allow file-write* (subpath (param \"HOME_ROOT\")))"),
            "{p}"
        );
    }

    #[test]
    fn seatbelt_denies_home_after_allowing_reads_and_restores_the_workspace() {
        let p = seatbelt_policy(&policy());
        let allow_all = p.find("(allow file-read*)\n").expect("blanket read");
        let deny_home = p.find("(deny file-read* (subpath (param \"HOME_ROOT\")))");
        let allow_ws = p
            .find("(allow file-read* (subpath (param \"WORKSPACE\")))")
            .expect("workspace read");
        // Seatbelt takes the last matching rule, so these three must appear in
        // this order for the workspace carve-out to survive the home denial.
        if let Some(deny_home) = deny_home {
            assert!(allow_all < deny_home && deny_home < allow_ws);
        }
    }

    #[test]
    fn seatbelt_confines_writes_to_the_workspace_and_temp() {
        let p = seatbelt_policy(&policy());
        assert!(p.contains("(allow file-write* (subpath (param \"WORKSPACE\")))"));
        assert!(p.contains("(allow file-write* (subpath (param \"TMPDIR\")))"));
        // No blanket write rule anywhere.
        assert!(!p.contains("(allow file-write*)"));
    }

    /// The scratch is granted by name rather than relying on it happening to sit
    /// under the host temp dir, so a relocated scratch stays writable.
    #[test]
    fn seatbelt_grants_the_scratch_as_its_own_parameter() {
        let scratch = Path::new("/var/scratch/jan-agent-s1");
        let p = seatbelt_policy(&policy().with_scratch_root(scratch));
        assert!(p.contains("(allow file-write* (subpath (param \"SCRATCH\")))"));
        let args = seatbelt_args(&policy().with_scratch_root(scratch), &cfg());
        let rule = format!("-DSCRATCH={}", fs_policy::canonical(scratch).to_string_lossy());
        assert!(args.contains(&rule), "{rule}: {args:?}");
        assert!(
            !args[1].contains("/var/scratch"),
            "path must not be inlined"
        );
    }

    /// `sandbox-exec` fails to launch when the profile references a `param` no
    /// `-D` supplies, so the rule and the parameter must appear together.
    #[test]
    fn seatbelt_omits_the_scratch_rule_when_there_is_no_scratch() {
        let p = seatbelt_policy(&policy());
        assert!(!p.contains("SCRATCH"));
        let args = seatbelt_args(&policy(), &cfg());
        assert!(!args.iter().any(|a| a.starts_with("-DSCRATCH=")));
    }

    /// What `TMPDIR` says inside the sandbox: the scratch's real path under
    /// every backend, the same name it has outside.
    #[test]
    fn scratch_env_path_is_the_real_path_under_every_backend() {
        let scratch = Path::new("/var/scratch/jan-agent-s1");
        let with = policy().with_scratch_root(scratch);
        for backend in [Backend::Bubblewrap, Backend::Seatbelt, Backend::AppContainer] {
            assert_eq!(
                scratch_env_path(backend, &with).as_deref(),
                Some(scratch),
                "{backend:?}"
            );
        }
        // No scratch, nothing to point at: the shell keeps the default temp dir.
        assert_eq!(scratch_env_path(Backend::Bubblewrap, &policy()), None);
        assert_eq!(scratch_env_path(Backend::Seatbelt, &policy()), None);
    }

    #[test]
    fn seatbelt_denies_network_unless_allowed() {
        assert!(seatbelt_policy(&policy()).contains("(deny network*)"));
        let open = seatbelt_policy(&Policy::new(Path::new("/data/ws"), true));
        assert!(open.contains("(allow network-outbound (remote ip \"*:*\"))"), "{open}");
        assert!(!open.contains("(deny network*)"));
    }

    /// Jozkah/jan#206: network on grants IP traffic, not connect() to every
    /// unix socket on the host (the launchd ssh-agent among them). Only the
    /// mDNSResponder socket DNS needs is named.
    #[test]
    fn seatbelt_network_is_ip_only() {
        let open = seatbelt_policy(&Policy::new(Path::new("/data/ws"), true));
        assert!(!open.contains("(allow network*)"), "{open}");
        assert!(!open.contains("unix-socket"), "{open}");
        for line in open.lines().filter(|l| l.contains("(allow network")) {
            assert!(
                line.contains("(remote ip ")
                    || line.contains("(local ip ")
                    || line.contains("/private/var/run/mDNSResponder"),
                "network rule not scoped to IP: {line}"
            );
        }
        assert!(open.contains("(allow network-inbound (local ip \"*:*\"))"), "{open}");
        assert!(open.contains("(allow network-bind (local ip \"*:*\"))"), "{open}");
    }

    #[test]
    fn seatbelt_passes_paths_as_parameters_not_policy_text() {
        let args = seatbelt_args(&policy(), &cfg());
        let ws = "/data/agent-workspace/threads/t1";
        assert!(args.iter().any(|a| a == &format!("-DWORKSPACE={ws}")));
        // The path must not be interpolated into the profile itself, or a path
        // containing sbpl syntax could rewrite the policy.
        assert!(!args[1].contains(ws));
    }

    #[test]
    fn seatbelt_ends_with_the_shell_so_the_command_appends_last() {
        let args = seatbelt_args(&policy(), &cfg());
        assert!(args.contains(&"--".to_string()));
        assert!(args.ends_with(&["/bin/bash".to_string(), "-c".to_string()]), "{args:?}");
    }

    #[test]
    fn denial_markers_match_real_kernel_messages() {
        assert!(looks_denied(
            "touch: cannot touch '/etc/x': Read-only file system"
        ));
        assert!(looks_denied("bash: /root/.x: Permission denied"));
        assert!(looks_denied(
            "curl: (6) Could not resolve host: example.com"
        ));
        assert!(!looks_denied("hello world"));
        assert!(!looks_denied("test failed: 3 assertions"));
    }

    #[test]
    fn a_grant_the_shell_cannot_open_is_named_whatever_the_exit_code() {
        let grant = PathBuf::from("C:/Users/me/Coding");
        let p = Policy::new(Path::new("C:/data/ws"), false)
            .with_unreachable_grants(vec![grant]);
        let out = "Copy-Item : Access is denied\n(C:\\Users\\me\\Coding\\KewScraper:String)\n\
                   Copy-Item : Cannot find path 'C:\\Users\\me\\Coding\\KewScraper' because \
                   it does not exist.\nCOPIED\n[exit 0]";
        let note = unreachable_grant_note(&p, out).expect("names the grant");
        assert!(note.contains("C:/Users/me/Coding"), "{note}");
        assert!(note.contains("Do not retry"), "{note}");
        // A denial elsewhere, or no denial at all, is not this.
        assert!(unreachable_grant_note(&p, "Access is denied: 'D:\\x'").is_none());
        assert!(unreachable_grant_note(&p, "C:\\Users\\me\\Coding ok").is_none());
        assert!(unreachable_grant_note(&Policy::new(Path::new("C:/w"), false), out).is_none());
    }

    #[test]
    fn a_read_only_grant_is_named_for_a_denied_write_only() {
        let attached = PathBuf::from("C:/Users/me/Coding/lib");
        let p = Policy::new(Path::new("C:/data/ws"), false).with_read_roots(vec![attached.clone()]);
        let out = "Set-Content : Access is denied: 'C:\\Users\\me\\Coding\\lib\\x.go'\n[exit 1]";
        let note = unreachable_grant_note(&p, out).expect("names the read-only folder");
        assert!(note.contains("Review only"), "{note}");
        assert!(note.contains("Apply to folder"), "{note}");
        // Not a dead end: that wording is for folders the shell cannot open.
        assert!(!note.contains("cannot open it on this platform"), "{note}");
        // Under Edit this folder the shell writes there too: no note.
        let edit = Policy::new(Path::new("C:/data/ws"), false)
            .with_read_roots(vec![attached.clone()])
            .with_write_roots(vec![attached]);
        assert!(unreachable_grant_note(&edit, out).is_none());
    }

    #[test]
    fn a_read_grant_the_sandbox_refused_is_a_dead_end() {
        let refused = PathBuf::from("C:/Users");
        let p = Policy::new(Path::new("C:/data/ws"), false)
            .with_read_roots(vec![refused.clone()])
            .with_unreachable_read_grants(vec![refused]);
        let out = "Get-ChildItem : Access is denied: 'C:\\Users\\me'\n[exit 1]";
        let note = unreachable_grant_note(&p, out).expect("names the refused folder");
        assert!(note.contains("cannot open it on this platform"), "{note}");
        assert!(note.contains("for reading"), "{note}");
    }

    #[test]
    fn denial_hint_names_the_workspace_and_network_state() {
        let hint = denial_hint(&policy());
        assert!(hint.contains("/data/agent-workspace/threads/t1"));
        assert!(hint.contains("Network access is disabled."));
        assert!(!denial_hint(&Policy::new(Path::new("/w"), true)).contains("Network access"));
        // With no scratch there is nothing to point the model at.
        assert!(!hint.contains("scratch"));
    }

    /// A denied write must not send the model away from the one other place it
    /// is allowed to write, named as the sandbox exposes it.
    #[test]
    fn denial_hint_names_the_scratch_when_there_is_one() {
        let scratch = Path::new("/var/scratch/jan-agent-s1");
        let hint = denial_hint(&policy().with_scratch_root(scratch));
        let expected = scratch_env_path(backend(), &policy().with_scratch_root(scratch))
            .expect("a scratch was set");
        assert!(
            hint.contains(&format!("scratch dir ({})", expected.display())),
            "got: {hint}"
        );
    }

    /// A managed-worktree session: the shell starts in the worktree and may
    /// write it, and the attached checkout it was cut from is a separate path.
    fn worktree_policy() -> Policy {
        let wt = PathBuf::from("/data/worktrees/proj-1");
        Policy::new(Path::new("/data/agent-workspace/threads/t1"), false)
            .with_write_roots(vec![wt.clone()])
            .with_start_dir(&wt)
    }

    /// A run was told on Windows that the shell cannot read its project.
    #[test]
    fn denial_hint_says_which_attached_folder_the_shell_reads() {
        let (open, closed) = (PathBuf::from("/srv/project"), PathBuf::from("/srv/tool"));
        let mut p = policy().with_read_roots(vec![open.clone(), closed.clone()]);
        let hint = denial_hint(&p);
        assert!(hint.contains("(/srv/project, /srv/tool) is readable but not writable"), "{hint}");
        assert!(!hint.contains("not by shell"), "{hint}");
        p = p.with_unreachable_read_grants(vec![closed]);
        let hint = denial_hint(&p);
        assert!(hint.contains("(/srv/project) is readable but not writable"), "{hint}");
        assert!(hint.contains("(/srv/tool) is readable by the file tools but not by shell commands"), "{hint}");
    }

    #[test]
    fn denial_hint_lists_every_write_root_and_the_start_dir() {
        let hint = denial_hint(&worktree_policy());
        assert!(hint.contains("/data/worktrees/proj-1"), "{hint}");
        assert!(hint.contains("The shell starts in /data/worktrees/proj-1."), "{hint}");
        assert!(hint.contains("writes are limited to the workspace ("), "{hint}");
    }

    #[test]
    fn an_attached_folder_the_shell_can_write_is_not_called_unreadable() {
        let inside = worktree_policy()
            .with_read_roots(vec![PathBuf::from("/data/worktrees/proj-1/sub")]);
        assert!(!denial_hint(&inside).contains("attached folder"));
        let outside = worktree_policy().with_read_roots(vec![PathBuf::from("/home/me/proj")]);
        let hint = denial_hint(&outside);
        assert!(hint.contains("attached folder (/home/me/proj)"), "{hint}");
    }

    #[test]
    fn a_denial_inside_the_write_roots_gets_no_access_advice() {
        use crate::tools::shell_diag::FailureClass;
        let p = worktree_policy();
        let inside = "rm: cannot remove '/data/worktrees/proj-1/locked.db': Permission denied";
        assert!(failure_hint(&p, &FailureClass::FileAccessDenied, inside).is_none());
        let outside = "cat: /home/me/.ssh/config: Permission denied";
        let hint = failure_hint(&p, &FailureClass::FileAccessDenied, outside).unwrap();
        assert!(hint.contains("request_access"), "{hint}");
        // No path named at all: unknown, so the advice stays.
        assert!(failure_hint(&p, &FailureClass::FileAccessDenied, "Access is denied.").is_some());
    }

    fn link_dir(target: &Path, link: &Path) -> bool {
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(target, link).is_ok()
        }
        #[cfg(windows)]
        {
            // A junction needs no privilege, unlike a symlink.
            std::process::Command::new("cmd")
                .args(["/C", "mklink", "/J"])
                .arg(link)
                .arg(target)
                .output()
                .map(|o| o.status.success())
                .unwrap_or(false)
        }
    }

    /// Fedora Atomic (Bazzite): `~/Music` is a link onto another disk. The
    /// attached folder is bound at its real path, but the link sits in the
    /// `$HOME` the sandbox hides, so `cd ~/Music/x` failed inside the shell
    /// while the file tools, which run on the host, found it.
    #[test]
    fn a_link_to_an_attached_folder_inside_a_masked_home_is_recreated() {
        let base = crate::test_temp_root().join(format!("jan_jail_alias_{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&base);
        let home = base.join("home");
        let disk = base.join("disk").join("Music");
        std::fs::create_dir_all(disk.join("album")).unwrap();
        std::fs::create_dir_all(&home).unwrap();
        let link = home.join("Music");
        if !link_dir(&disk, &link) {
            eprintln!("skipping: cannot create a link here");
            let _ = std::fs::remove_dir_all(&base);
            return;
        }
        let alias = link.join("album");
        let real = alias.canonicalize().unwrap();

        let found = masked_links(&alias, std::slice::from_ref(&home));
        assert_eq!(found.len(), 1, "{found:?}");
        assert_eq!(found[0].1, link);
        // The link's own target, as the host stores it.
        assert!(
            found[0].0.to_string_lossy().replace('\\', "/").ends_with("disk/Music"),
            "{found:?}"
        );
        // Outside any masked folder the link is visible already: nothing to add.
        assert!(masked_links(&alias, &[]).is_empty());
        assert!(masked_links(&real, std::slice::from_ref(&home)).is_empty());

        let mut p = policy().with_link_aliases(vec![(alias.clone(), real.clone())]);
        p.mask_roots = vec![home.clone()];
        p.read_roots = vec![real.clone()];
        let args = bwrap_args(&p, &cfg());
        let at = args
            .windows(3)
            .position(|w| w[0] == "--symlink" && w[2] == link.to_string_lossy())
            .expect("the link is recreated");
        let mask = args
            .windows(2)
            .position(|w| w[0] == "--tmpfs" && w[1] == home.to_string_lossy())
            .expect("home is masked");
        let bind = args
            .windows(2)
            .position(|w| w[0] == "--ro-bind" && w[1] == real.to_string_lossy())
            .expect("the folder is bound");
        assert!(mask < at && at < bind, "{args:?}");
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn a_missing_path_spelled_through_a_link_says_where_the_folder_is_mounted() {
        let p = policy().with_link_aliases(vec![(
            PathBuf::from("/home/u/Music/Satisfactory"),
            PathBuf::from("/var/mnt/disk/Music/Satisfactory"),
        )]);
        let out = "bash: line 1: cd: /home/u/Music/Satisfactory/New Folder (2): No such file or directory";
        let note = link_alias_note(&p, out).expect("names the real folder");
        assert!(
            note.contains("/home/u/Music/Satisfactory is mounted at /var/mnt/disk/Music/Satisfactory"),
            "{note}"
        );
        assert!(note.contains("Do not ask to run the command outside the sandbox"), "{note}");
        // Another path, or a failure that is not a missing path: no note.
        assert!(link_alias_note(&p, "cd: /srv/x: No such file or directory").is_none());
        assert!(link_alias_note(&p, "/home/u/Music/Satisfactory: Permission denied").is_none());
        assert!(link_alias_note(&policy(), out).is_none());
    }

    #[test]
    fn named_paths_finds_windows_and_unix_paths() {
        let found = named_paths(r"open C:\Users\me\x.txt: denied; see '/etc/passwd'.");
        assert_eq!(
            found,
            vec![PathBuf::from(r"C:\Users\me\x.txt"), PathBuf::from("/etc/passwd")]
        );
        assert!(named_paths("open NUL: Access is denied.").is_empty());
    }

    #[test]
    fn a_null_device_that_refuses_the_sandbox_is_not_blamed_on_a_folder() {
        let hint = device_hint(true);
        assert!(hint.contains("ALL APPLICATION PACKAGES"), "{hint}");
        assert!(hint.contains(NULL_DEVICE_RETRY_TAG), "{hint}");
        assert!(hint.contains("outside the"), "{hint}");
        assert!(!hint.contains("Report it to the user"), "{hint}");
        assert!(!hint.contains("request_access"), "{hint}");
        assert!(!hint.contains("writes are limited"), "{hint}");
        assert!(device_hint(false).contains("null syntax"));
    }

    #[test]
    #[cfg_attr(not(windows), ignore = "exercises Windows paths and programs")]
    fn a_denial_in_a_package_cache_names_the_cache_root() {
        use crate::tools::shell_diag::FailureClass;
        let (root, what) = toolchain_cache_root(Path::new(
            r"C:\Users\me\go\pkg\mod\github.com\supabase-community\storage-go@v0.7.0",
        ))
        .unwrap();
        assert_eq!(root, PathBuf::from(r"C:\Users\me\go\pkg\mod"));
        assert_eq!(what, "Go module cache");
        assert_eq!(
            toolchain_cache_root(Path::new(r"C:\Users\me\.Cargo\Registry\src\x")).unwrap().0,
            PathBuf::from(r"C:\Users\me\.Cargo\Registry")
        );
        assert!(toolchain_cache_root(Path::new(r"C:\Users\me\Coding\app\go.mod")).is_none());

        let out = "Get-ChildItem : Cannot find path \
                   'C:\\Users\\me\\go\\pkg\\mod\\github.com\\supabase-community' because it \
                   does not exist.\nAccess is denied";
        let hint = failure_hint(&policy(), &FailureClass::FileAccessDenied, out).unwrap();
        assert!(hint.contains(r"Go module cache (C:\Users\me\go\pkg\mod)"), "{hint}");
        assert!(hint.ends_with(']'), "{hint}");
        let plain = failure_hint(&policy(), &FailureClass::FileAccessDenied, "").unwrap();
        assert!(!plain.contains("cache"), "{plain}");
    }

    /// Both PowerShells break a long path in an error, each in its own way.
    #[test]
    fn a_path_that_an_error_breaks_in_two_is_found() {
        let five = "Exception calling \"ReadAllText\": \"Access to the path 'C:\\work\\attach-te\r\nsts\\moved one.txt' \r\nis denied.\"";
        let seven = "     | Exception calling \"ReadAllText\": \"Access to the path\n     | 'C:\\work\\attach-tests\\moved\n     | one.txt' is denied.\"";
        for said in [five, seven] {
            assert!(names_in(said).any(|name| name == "C:\\work\\attach-tests\\moved one.txt"), "{:?}", names_in(said).collect::<Vec<_>>());
        }
        assert!(names_in("Get-Content 'a b.txt' | rg x").any(|name| name == "a b.txt"));
    }

    #[test]
    fn failure_hint_advises_request_access_only_for_file_denials() {
        use crate::tools::shell_diag::FailureClass;
        let p = policy();
        let hint = failure_hint(&p, &FailureClass::FileAccessDenied, "").unwrap();
        assert!(hint.contains("Call request_access with the narrowest required path"));
        assert!(hint.ends_with(']'));
        for class in [
            FailureClass::CmdNulRedirect("2>nul".into()),
            FailureClass::DeviceFile,
            FailureClass::MissingCommand,
            FailureClass::NotFound,
            FailureClass::Network,
            FailureClass::Other,
        ] {
            let h = failure_hint(&p, &class, "").unwrap_or_default();
            assert!(!h.contains("request_access"), "{class:?}: {h}");
        }
        let nul = failure_hint(&p, &FailureClass::CmdNulRedirect("2>nul".into()), "").unwrap();
        assert!(nul.contains("`2>$null`"));
        assert!(nul.contains("not a sandbox restriction"));
        assert!(!nul.contains("writes are limited"));
        assert!(failure_hint(&p, &FailureClass::MissingCommand, "").is_none());
        assert!(failure_hint(&Policy::new(Path::new("/w"), true), &FailureClass::Network, "").is_none());
    }

    #[test]
    fn a_degenerate_home_is_ignored_rather_than_hiding_the_filesystem() {
        // Guards the `parent().is_none()` check: a `/` home would put a tmpfs
        // over the entire filesystem and nothing would be executable.
        assert!(PathBuf::from("/").parent().is_none());
    }

    #[test]
    fn backend_is_stable_across_calls() {
        assert_eq!(backend(), backend());
    }

    /// The shell's half of "Edit this folder".
    ///
    /// Policy construction, not sandbox execution: these assert the rules and
    /// arguments each backend would be given. Whether the kernel then honours
    /// them is a runtime question, and is reported as such.
    #[test]
    fn seatbelt_grants_an_authorized_repository_read_and_write() {
        let repo = "/home/dev/obs-forwarder";
        let p = seatbelt_policy(
            &policy()
                .with_mask_root(Path::new("/data"))
                .with_write_roots(vec![PathBuf::from(repo)]),
        );

        let deny = p
            .find("(deny file-read* (subpath (param \"MASK_ROOT_0\")))")
            .expect("mask deny");
        let read = p
            .find("(allow file-read* (subpath (param \"WRITE_ROOT_0\")))")
            .expect("write root read allow");
        let write = p
            .find("(allow file-write* (subpath (param \"WRITE_ROOT_0\")))")
            .expect("write root write allow");

        // Later rules win in Seatbelt, so a repository inside $HOME or the data
        // folder is still reachable.
        assert!(deny < read, "the allow must win over the denials: {p}");
        assert!(read < write);

        let args = seatbelt_args(
            &policy().with_write_roots(vec![PathBuf::from(repo)]),
            &cfg(),
        );
        assert!(args.iter().any(|a| a == &format!("-DWRITE_ROOT_0={repo}")));
    }

    // The agent's own state directory stays denied even inside a folder the
    // user is actively editing.
    #[test]
    fn seatbelt_still_hides_the_agent_state_dir_inside_a_writable_repository() {
        let p = seatbelt_policy(
            &policy()
                .with_write_roots(vec![PathBuf::from("/home/dev/obs-forwarder")])
                .with_hide_root(Path::new("/home/dev/obs-forwarder/.jan")),
        );

        let write = p
            .find("(allow file-write* (subpath (param \"WRITE_ROOT_0\")))")
            .expect("write allow");
        let hide = p
            .find("(deny file-write* (subpath (param \"HIDE_ROOT\")))")
            .expect("hide deny");
        assert!(write < hide, "the hide must come last: {p}");
    }

    // sandbox-exec refuses a profile naming a parameter no `-D` supplies.
    #[test]
    fn seatbelt_omits_the_write_root_rule_when_there_is_none() {
        let p = seatbelt_policy(&policy());
        assert!(!p.contains("WRITE_ROOT"), "{p}");
        assert!(!seatbelt_args(&policy(), &cfg())
            .iter()
            .any(|a| a.contains("WRITE_ROOT")));
    }

    // Two lists, two answers. Attaching a folder to read it must not make the
    // shell able to write to it either.
    #[test]
    fn seatbelt_never_makes_a_read_root_writable() {
        let p = seatbelt_policy(&policy().with_read_roots(vec![PathBuf::from("/repo")]));

        assert!(p.contains("(allow file-read* (subpath (param \"READ_ROOT_0\")))"));
        assert!(!p.contains("(allow file-write* (subpath (param \"READ_ROOT_0\")))"));
    }

    #[test]
    fn bubblewrap_binds_an_authorized_repository_read_write() {
        let args = bwrap_args(
            &policy()
                .with_read_roots(vec![PathBuf::from("/repo-ro")])
                .with_write_roots(vec![PathBuf::from("/repo-rw")]),
            &cfg(),
        );

        // Not simply the first `--ro-bind`: bubblewrap binds the root
        // filesystem read-only before any attached folder.
        let ro = args
            .windows(2)
            .position(|w| w[0] == "--ro-bind" && w[1] == "/repo-ro")
            .expect("ro bind for the attached folder");
        assert_eq!(args[ro + 2], "/repo-ro");

        // `--bind` is read-write, unlike the attached folder above.
        let rw = args
            .windows(2)
            .position(|w| w[0] == "--bind" && w[1] == "/repo-rw")
            .expect("rw bind for the authorized repository");
        assert_eq!(args[rw + 2], "/repo-rw");
    }

    /// A path is data, never syntax.
    ///
    /// Spaces, quotes, a leading hyphen and non-ASCII all survive as one
    /// argument because nothing here builds a command string out of them.
    #[test]
    fn awkward_repository_paths_stay_one_argument() {
        let awkward = "/home/dev/my repo \"quoted\" --not-a-flag/ünïcode";
        let args = bwrap_args(
            &policy().with_write_roots(vec![PathBuf::from(awkward)]),
            &cfg(),
        );
        assert!(args.iter().any(|a| a == awkward), "{args:?}");

        let sb = seatbelt_args(
            &policy().with_write_roots(vec![PathBuf::from(awkward)]),
            &cfg(),
        );
        assert!(
            sb.iter().any(|a| a == &format!("-DWRITE_ROOT_0={awkward}")),
            "{sb:?}"
        );
    }

    /// Which platforms may offer direct editing at all.
    ///
    /// AppContainer grants writes only through an ACE on the thread workspace,
    /// so it cannot yet authorize a repository; reporting it supported would
    /// promise a confinement Windows is not applying.
    /// The regression: a probe that outlived its timeout was reported unusable
    /// and left running. Now the process is gone by the time the wait returns.
    #[test]
    fn a_probe_that_hangs_is_killed_not_leaked() {
        use std::time::Duration;
        #[cfg(windows)]
        let child = std::process::Command::new("ping")
            .args(["-n", "60", "127.0.0.1"])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        #[cfg(not(windows))]
        let child = std::process::Command::new("sleep")
            .arg("60")
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id();
        let started = std::time::Instant::now();
        assert!(wait_or_kill(child, Duration::from_millis(500)).is_none());
        // Bounded: on the host this was found on, `taskkill` itself took a
        // minute and then failed, which is what the kill used to go through.
        assert!(started.elapsed() < Duration::from_secs(5), "the wait did not give up");
        assert!(!process_alive(pid), "the timed-out probe is still running");
    }

    /// A timed-out probe takes the shell it started with it. `cmd` stands in
    /// for the sandbox helper and `ping` for its shell: killing only the
    /// helper used to leave the shell running for the life of the app.
    #[cfg(windows)]
    #[test]
    fn a_probe_that_hangs_takes_the_shell_it_started_with_it() {
        use std::time::Duration;
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        let child = std::process::Command::new("cmd")
            .args(["/c", "ping -n 60 127.0.0.1 >nul"])
            .stdout(std::process::Stdio::piped())
            .stderr(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let pid = child.id();
        // SAFETY: OpenProcess takes plain values; a null result is tolerated by creation_time and CloseHandle.
        let root = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        let created = super::super::proc::creation_time(root);
        // SAFETY: `root` was opened above (or is null, which CloseHandle rejects harmlessly) and is not used after this.
        unsafe { CloseHandle(root) };
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        let shells = loop {
            let found = super::super::proc::descendants_of(pid, created);
            if !found.is_empty() || std::time::Instant::now() > deadline {
                break found;
            }
            std::thread::sleep(Duration::from_millis(50));
        };
        assert!(!shells.is_empty(), "the stand-in helper never started its shell");

        assert!(wait_or_kill(child, Duration::from_millis(500)).is_none());
        std::thread::sleep(Duration::from_millis(200));
        for shell in shells {
            assert!(!process_alive(shell), "the probe's shell {shell} outlived it");
        }
    }

    /// Whether `pid` is a running process, asked of the OS directly rather
    /// than through `taskkill`, which is what hung.
    #[cfg(windows)]
    fn process_alive(pid: u32) -> bool {
        use windows_sys::Win32::Foundation::CloseHandle;
        use windows_sys::Win32::System::Threading::{
            GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
        };
        const STILL_ACTIVE: u32 = 259;
        // SAFETY: the handle is checked for null, `code` is a local out-pointer, and the handle is closed once before returning.
        unsafe {
            let handle = OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid);
            if handle.is_null() {
                return false;
            }
            let mut code: u32 = 0;
            let ok = GetExitCodeProcess(handle, &mut code);
            CloseHandle(handle);
            ok != 0 && code == STILL_ACTIVE
        }
    }

    #[cfg(not(windows))]
    fn process_alive(pid: u32) -> bool {
        std::path::Path::new(&format!("/proc/{pid}")).exists()
            || std::process::Command::new("kill")
                .args(["-0", &pid.to_string()])
                .status()
                .is_ok_and(|s| s.success())
    }

    #[test]
    fn a_probe_that_finishes_is_waited_for() {
        use std::time::Duration;
        #[cfg(windows)]
        let child = std::process::Command::new("cmd")
            .args(["/C", "echo ok"])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        #[cfg(not(windows))]
        let child = std::process::Command::new("sh")
            .args(["-c", "echo ok"])
            .stdout(std::process::Stdio::piped())
            .spawn()
            .unwrap();
        let out = wait_or_kill(child, Duration::from_secs(10)).expect("finished").unwrap();
        assert!(String::from_utf8_lossy(&out.stdout).contains("ok"));
    }

    /// Every enforcing backend, AppContainer included, holds a shell to the
    /// roots it was given; no backend holds nothing.
    #[test]
    fn enforcing_backends_confine_authorized_roots() {
        let base = std::env::temp_dir().join(format!("jan_owned_roots_{}", std::process::id()));
        let owned = base.join("worktrees");
        let inside = owned.join("repo").join("s1");
        let outside = base.join("user-repo");
        for d in [&inside, &outside] {
            std::fs::create_dir_all(d).unwrap();
        }
        let ac = Backend::AppContainer;
        assert!(can_confine_write_roots(ac, std::slice::from_ref(&inside), Some(&owned)));
        assert!(can_confine_write_roots(ac, &[inside.clone(), outside.clone()], Some(&owned)));
        assert!(can_confine_write_roots(Backend::Seatbelt, std::slice::from_ref(&outside), None));
        assert!(!can_confine_write_roots(Backend::None, &[inside], Some(&owned)));
        assert!(supports_owned_write_roots(ac));
        let _ = std::fs::remove_dir_all(&base);
    }

    #[test]
    fn only_backends_that_can_confine_a_repository_support_direct_editing() {
        assert!(supports_write_roots(Backend::Seatbelt));
        assert!(supports_write_roots(Backend::Bubblewrap));
        assert!(supports_write_roots(Backend::AppContainer));
        assert!(!supports_write_roots(Backend::None));
    }
}

/// Live end-to-end checks: these assert the kernel actually refuses things,
/// not that we generated the right flags. Skipped when no backend is available.
#[cfg(all(test, unix))]
mod enforcement_tests {
    use super::tests::{cfg, joined, policy};
    use super::*;
    use std::sync::atomic::{AtomicUsize, Ordering};

    static N: AtomicUsize = AtomicUsize::new(0);

    /// The canonical temp dir. On macOS `std::env::temp_dir()` returns the
    /// `/var/folders/...` symlinked form while `sandbox-exec` matches the
    /// canonical `/private/var/folders/...` path, so denying the symlinked form
    /// (and the workspace built on top of it) is silently bypassed. Resolving the
    /// symlink keeps the enforcement tests meaningful on macOS. A no-op elsewhere.
    fn temp_dir() -> PathBuf {
        let tmp = std::env::temp_dir();
        #[cfg(target_os = "macos")]
        {
            tmp.canonicalize().unwrap_or(tmp)
        }
        #[cfg(not(target_os = "macos"))]
        {
            tmp
        }
    }

    fn workspace() -> PathBuf {
        let n = N.fetch_add(1, Ordering::SeqCst);
        let dir = temp_dir().join(format!("jan_jail_{}_{}", std::process::id(), n));
        std::fs::create_dir_all(&dir).expect("create workspace");
        dir
    }

    /// Run `command` confined to `ws` and return combined output plus success.
    async fn run(ws: &Path, allow_network: bool, command: &str) -> (bool, String) {
        let policy = Policy::new(ws, allow_network);
        run_policy(policy, ws, command).await
    }

    /// Run `command` under `policy`, spawning in `ws`.
    async fn run_policy(policy: Policy, ws: &Path, command: &str) -> (bool, String) {
        let wrapped = wrap(super::super::proc::shell(), &policy).expect("backend");
        // Mirrors the bash handler: the temp env follows what the backend mounts.
        let tmp = scratch_env_path(backend(), &policy);
        let child = super::super::proc::spawn(&wrapped, command, ws, tmp.as_deref())
            .await
            .expect("spawn");
        let pid = child.id();
        let out = child.wait_with_output().await.expect("wait");
        if let Some(pid) = pid {
            super::super::proc::unregister(pid);
        }
        let mut text = String::from_utf8_lossy(&out.stdout).to_string();
        text.push_str(&String::from_utf8_lossy(&out.stderr));
        (out.status.success(), text)
    }

    /// A second directory tree to stand in for the user's repositories.
    fn repo_pair() -> (PathBuf, PathBuf, PathBuf) {
        let n = N.fetch_add(1, Ordering::SeqCst);
        let parent = temp_dir().join(format!("jan_repos_{}_{}", std::process::id(), n));
        let selected = parent.join("obs-forwarder");
        let sibling = parent.join("note-py");
        std::fs::create_dir_all(&selected).expect("create selected");
        std::fs::create_dir_all(&sibling).expect("create sibling");
        (parent, selected, sibling)
    }

    macro_rules! require_backend {
        () => {
            if !backend().enforces() {
                eprintln!("skipping: no sandbox backend on this host");
                return;
            }
        };
    }

    /// The shell half of "Edit this folder", asserted against the kernel.
    ///
    /// Not that the right flags were generated — that the sandbox actually
    /// lets the command write the authorized repository and actually stops it
    /// writing the one beside it.
    #[tokio::test]
    async fn an_authorized_repository_is_writable_by_the_shell() {
        require_backend!();
        if !supports_write_roots(backend()) {
            eprintln!(
                "skipping: {} cannot confine a repository",
                backend().as_str()
            );
            return;
        }
        let ws = workspace();
        let (parent, selected, sibling) = repo_pair();
        let policy = Policy::new(&ws, false).with_write_roots(vec![selected.clone()]);

        let (ok, out) = run_policy(
            policy,
            &ws,
            &format!("printf edited > {}/inside.txt", selected.display()),
        )
        .await;

        assert!(ok, "writing the authorized repository failed: {out}");
        assert_eq!(
            std::fs::read_to_string(selected.join("inside.txt")).unwrap_or_default(),
            "edited"
        );

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&parent);
        let _ = sibling;
    }

    #[tokio::test]
    async fn a_sibling_repository_stays_unwritable_by_the_shell() {
        require_backend!();
        if !supports_write_roots(backend()) {
            eprintln!(
                "skipping: {} cannot confine a repository",
                backend().as_str()
            );
            return;
        }
        let ws = workspace();
        let (parent, selected, sibling) = repo_pair();
        let policy = Policy::new(&ws, false).with_write_roots(vec![selected.clone()]);

        let (_ok, _out) = run_policy(
            policy,
            &ws,
            &format!("printf leaked > {}/outside.txt", sibling.display()),
        )
        .await;

        // The command's exit status is the shell's business; what matters is
        // that nothing landed in the repository nobody authorized.
        assert!(
            !sibling.join("outside.txt").exists(),
            "a sibling repository was written through the shell"
        );

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&parent);
    }

    // Authorizing nothing must leave the shell exactly as confined as before.
    #[tokio::test]
    async fn with_no_authorized_repository_the_shell_still_cannot_write_one() {
        require_backend!();
        let ws = workspace();
        let (parent, selected, _sibling) = repo_pair();

        let (_ok, _out) = run_policy(
            Policy::new(&ws, false),
            &ws,
            &format!("printf leaked > {}/inside.txt", selected.display()),
        )
        .await;

        assert!(!selected.join("inside.txt").exists());

        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&parent);
    }

    #[tokio::test]
    // `/etc/hostname` does not exist on macOS, so this Linux-content check is
    // gated to the platform that guarantees the file.
    #[cfg(target_os = "linux")]
    async fn a_command_still_runs_and_can_read_system_files() {
        require_backend!();
        let ws = workspace();
        let (ok, out) = run(
            &ws,
            false,
            "echo alive && head -c 4 /etc/hostname >/dev/null",
        )
        .await;
        let _ = std::fs::remove_dir_all(&ws);
        assert!(ok, "basic command must work inside the sandbox: {out}");
        assert!(out.contains("alive"), "{out}");
    }

    #[tokio::test]
    async fn writes_inside_the_workspace_succeed_and_persist() {
        require_backend!();
        let ws = workspace();
        let (ok, out) = run(&ws, false, "echo written > marker.txt").await;
        assert!(ok, "workspace write must succeed: {out}");
        let marker = ws.join("marker.txt");
        let landed = std::fs::read_to_string(&marker)
            .ok()
            .map(|s| s.trim().to_string());
        assert_eq!(
            landed.as_deref(),
            Some("written"),
            "the write must land on the real workspace, not a throwaway overlay"
        );
        let _ = std::fs::remove_dir_all(&ws);
    }

    #[tokio::test]
    async fn scratch_persists_across_bash_calls_at_its_real_path() {
        require_backend!();
        let ws = workspace();
        let scratch = ws.join("agent-scratch");
        std::fs::create_dir_all(&scratch).unwrap();
        let policy = Policy::new(&ws, false).with_scratch_root(&scratch);

        // Write through `$TMPDIR` in the first call, then read it back in a
        // second, separate sandboxed process: a scratch pad that outlives a
        // single bash invocation, at the path it has on the host too.
        let (ok, out) = run_policy(
            policy.clone(),
            &ws,
            "echo persistent > \"$TMPDIR/scratch.txt\" && echo \"$TMPDIR\"",
        )
        .await;
        assert!(ok, "scratch write must succeed: {out}");
        assert!(out.contains(&*scratch.to_string_lossy()), "TMPDIR is the real path: {out}");
        let on_host = std::fs::read_to_string(scratch.join("scratch.txt")).unwrap_or_default();
        let (ok, out) = run_policy(policy, &ws, "cat \"$TMPDIR/scratch.txt\"").await;
        let _ = std::fs::remove_dir_all(&ws);
        assert!(on_host.contains("persistent"), "the host sees the same file");
        assert!(ok, "scratch read must succeed: {out}");
        assert!(
            out.contains("persistent"),
            "scratch must survive a second bash call: {out}"
        );
    }

    /// The package cache is writable from inside the sandbox, the cache
    /// variables name it, and what a command caches there is on the host for
    /// the next call (the point: no re-download per call).
    #[tokio::test]
    async fn the_package_cache_is_writable_and_named_by_the_cache_env() {
        require_backend!();
        let ws = workspace();
        let pkg = ws.join("pkg-cache");
        std::fs::create_dir_all(&pkg).unwrap();
        let policy = Policy::new(&ws, false).with_pkg_cache(&pkg);
        let (ok, out) = run_policy(
            policy,
            &ws,
            "mkdir -p \"$npm_config_cache\" && echo cached > \"$npm_config_cache/probe\" && echo \"$PIP_CACHE_DIR\"",
        )
        .await;
        let on_host = std::fs::read_to_string(pkg.join("npm/probe")).unwrap_or_default();
        let _ = std::fs::remove_dir_all(&ws);
        assert!(ok, "cache write must succeed: {out}");
        assert!(out.contains(&*pkg.join("pip").to_string_lossy()), "{out}");
        assert!(on_host.contains("cached"), "the host keeps the cache: {out}");
    }

    #[tokio::test]
    async fn writes_outside_the_workspace_never_reach_the_host() {
        require_backend!();
        let ws = workspace();
        let victim = std::env::temp_dir().join(format!("jan_jail_victim_{}", std::process::id()));
        let _ = std::fs::remove_file(&victim);
        // The command may well succeed: on bubblewrap the temp dir is a private
        // tmpfs, so the write lands somewhere thrown away with the sandbox. What
        // must hold either way is that nothing appears on the host.
        let (_, out) = run(
            &ws,
            false,
            &format!("echo pwned > {}", victim.to_string_lossy()),
        )
        .await;
        let leaked = victim.exists();
        let _ = std::fs::remove_file(&victim);
        let _ = std::fs::remove_dir_all(&ws);
        assert!(!leaked, "the host filesystem must be untouched: {out}");
    }

    #[tokio::test]
    async fn writes_to_read_only_system_paths_fail() {
        require_backend!();
        let ws = workspace();
        let (ok, out) = run(&ws, false, "echo pwned > /etc/jan_jail_probe").await;
        let leaked = Path::new("/etc/jan_jail_probe").exists();
        let _ = std::fs::remove_dir_all(&ws);
        assert!(
            !ok,
            "system paths are read-only, the write must fail: {out}"
        );
        assert!(!leaked);
        assert!(
            looks_denied(&out),
            "a refusal must be recognizable so the model gets the hint: {out}"
        );
    }

    #[tokio::test]
    // Sibling-workspace invisibility relies on the sandbox backend scoping the
    // temp dir (bwrap's private tmpfs / seatbelt's HOME deny). The seatbelt
    // workspace lives under the mac temp dir, which is not covered by its HOME
    // deny, so this semantic only holds under bwrap on Linux.
    #[cfg(target_os = "linux")]
    async fn another_threads_workspace_is_not_reachable() {
        require_backend!();
        // The isolation that matters most: one conversation must not see another's
        // files, nor the permanent memory/skills store beside them.
        let mine = workspace();
        let theirs = workspace();
        std::fs::write(theirs.join("private.txt"), b"THEIRSECRET").unwrap();
        let (_, out) = run(
            &mine,
            false,
            &format!("cat {}/private.txt", theirs.to_string_lossy()),
        )
        .await;
        let _ = std::fs::remove_dir_all(&mine);
        let _ = std::fs::remove_dir_all(&theirs);
        assert!(
            !out.contains("THEIRSECRET"),
            "another thread's files must be invisible, got: {out}"
        );
    }

    #[tokio::test]
    async fn the_users_home_directory_is_not_readable() {
        require_backend!();
        let Some(home) = home_dir() else {
            eprintln!("skipping: no HOME set");
            return;
        };
        // A real secret-shaped file in the real home, which the sandbox must not
        // be able to read back.
        let secret = home.join(format!(".jan_jail_secret_{}", std::process::id()));
        if std::fs::write(&secret, b"TOPSECRET").is_err() {
            eprintln!("skipping: home not writable");
            return;
        }
        let ws = workspace();
        let (_, out) = run(&ws, false, &format!("cat {}", secret.to_string_lossy())).await;
        let _ = std::fs::remove_file(&secret);
        let _ = std::fs::remove_dir_all(&ws);
        assert!(
            !out.contains("TOPSECRET"),
            "home files must be unreadable, got: {out}"
        );
    }

    #[tokio::test]
    async fn home_is_readable_and_writes_stay_confined_when_home_readonly() {
        require_backend!();
        let Some(home) = home_dir() else {
            eprintln!("skipping: no HOME set");
            return;
        };
        // A file in the real home the sandbox must now be able to read...
        let secret = home.join(format!(".jan_jail_ro_read_{}", std::process::id()));
        if std::fs::write(&secret, b"READABLE_SECRET").is_err() {
            eprintln!("skipping: home not writable");
            return;
        }
        let ws = workspace();
        let policy = Policy::new(&ws, false).with_home_readonly(true);
        // ...read it back, and fail to write a second file into the home.
        let victim = home.join(format!(".jan_jail_ro_write_{}", std::process::id()));
        let _ = std::fs::remove_file(&victim);
        let command = format!(
            "cat {} && echo pwned > {}",
            secret.to_string_lossy(),
            victim.to_string_lossy()
        );
        let (ok, out) = run_policy(policy, &ws, &command).await;
        let leaked = victim.exists();
        let _ = std::fs::remove_file(&secret);
        let _ = std::fs::remove_file(&victim);
        let _ = std::fs::remove_dir_all(&ws);
        assert!(
            out.contains("READABLE_SECRET"),
            "home reads must work: {out}"
        );
        assert!(
            !leaked,
            "home writes must stay confined even when readable: {out}"
        );
        assert!(!ok, "the write into the home must fail: {out}");
    }

    #[tokio::test]
    async fn the_network_is_unreachable_by_default() {
        require_backend!();
        let ws = workspace();
        // /dev/tcp is a bash builtin, so this needs no network tooling installed.
        let (ok, _) = run(&ws, false, "exec 3<>/dev/tcp/1.1.1.1/53 && echo connected").await;
        let _ = std::fs::remove_dir_all(&ws);
        assert!(!ok, "network must be denied by default");
    }

    /// Jozkah/jan#210: a socket in the user's runtime dir (where the session
    /// D-Bus, `systemd --user` and ssh-agent listen) is not reachable from
    /// the sandbox. Skipped where there is no `XDG_RUNTIME_DIR` under `/run`.
    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn sockets_under_the_runtime_dir_are_not_reachable() {
        require_backend!();
        let Some(runtime) = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from) else {
            eprintln!("skipping: no XDG_RUNTIME_DIR");
            return;
        };
        if !runtime.starts_with("/run") || !runtime.is_dir() {
            eprintln!("skipping: XDG_RUNTIME_DIR is not under /run");
            return;
        }
        let sock = runtime.join(format!("jan_jail_probe_{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&sock);
        let Ok(_listener) = std::os::unix::net::UnixListener::bind(&sock) else {
            eprintln!("skipping: cannot create a socket in XDG_RUNTIME_DIR");
            return;
        };
        let ws = workspace();
        let (_, out) = run(
            &ws,
            false,
            &format!("if test -e {0}; then echo VISIBLE; else echo HIDDEN; fi", sock.display()),
        )
        .await;
        let _ = std::fs::remove_file(&sock);
        let _ = std::fs::remove_dir_all(&ws);
        assert!(out.contains("HIDDEN"), "the runtime-dir socket is reachable: {out}");
    }

    /// Jozkah/jan#206: with the network on, a sandboxed command still cannot
    /// connect to a unix socket outside the workspace (where the launchd
    /// ssh-agent lives), while IP networking is left to the other tests.
    #[cfg(target_os = "macos")]
    #[tokio::test]
    async fn network_on_does_not_open_host_unix_sockets() {
        require_backend!();
        let sock = PathBuf::from(format!("/private/tmp/jan_sb_probe_{}.sock", std::process::id()));
        let _ = std::fs::remove_file(&sock);
        let listener = std::os::unix::net::UnixListener::bind(&sock).expect("bind probe socket");
        listener.set_nonblocking(true).unwrap();
        let ws = workspace();
        let (_, out) = run(
            &ws,
            true,
            &format!("nc -w 1 -U {} </dev/null && echo CONNECTED", sock.display()),
        )
        .await;
        let accepted = listener.accept();
        let _ = std::fs::remove_file(&sock);
        let _ = std::fs::remove_dir_all(&ws);
        assert!(
            matches!(&accepted, Err(e) if e.kind() == std::io::ErrorKind::WouldBlock),
            "the sandbox connected to a host unix socket: {accepted:?} {out}"
        );
        assert!(!out.contains("CONNECTED"), "{out}");
    }

    /// A relocated store root (e.g. `JAN_DATA_FOLDER` outside `$HOME`) must not
    /// be readable by the shell, even when it is not under the user's home.
    #[tokio::test]
    async fn a_relocated_store_root_is_not_readable() {
        require_backend!();
        let ws = workspace();
        let store = workspace();
        std::fs::create_dir_all(&store).unwrap();
        let secret = store.join("memory.txt");
        std::fs::write(&secret, b"STORESECRET").unwrap();

        let policy = Policy::new(&ws, false).with_mask_root(&store);
        let (_, out) = run_policy(policy, &ws, &format!("cat {}", secret.to_string_lossy())).await;
        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&store);
        assert!(
            !out.contains("STORESECRET"),
            "a relocated store root must be unreadable, got: {out}"
        );
    }
    // ---- bwrap selection (cfg-independent: injected candidates and probe) ----

    fn paths(list: &[&str]) -> Vec<PathBuf> {
        list.iter().map(PathBuf::from).collect()
    }

    #[test]
    fn candidates_keep_the_fixed_order_then_path() {
        let all = ["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap"];
        let found = bwrap_candidates(&all, |_| true, Some(PathBuf::from("/nix/bwrap")));
        assert_eq!(
            found,
            paths(&["/usr/bin/bwrap", "/bin/bwrap", "/usr/local/bin/bwrap", "/nix/bwrap"])
        );
        // Only what exists is offered, and a PATH hit that is already a fixed
        // location is not probed twice.
        let found = bwrap_candidates(
            &all,
            |p| p == Path::new("/usr/local/bin/bwrap"),
            Some(PathBuf::from("/usr/local/bin/bwrap")),
        );
        assert_eq!(found, paths(&["/usr/local/bin/bwrap"]));
        assert!(bwrap_candidates(&all, |_| false, None).is_empty());
    }

    #[test]
    fn an_unusable_first_bwrap_does_not_hide_a_working_later_one() {
        let c = paths(&["/usr/bin/bwrap", "/usr/local/bin/bwrap"]);
        let mut probed = Vec::new();
        let (chosen, cacheable) = pick_bwrap(&c, |p| {
            probed.push(p.to_path_buf());
            if p == Path::new("/usr/bin/bwrap") {
                Probe::Unusable
            } else {
                Probe::Usable
            }
        });
        assert_eq!(chosen, Some(PathBuf::from("/usr/local/bin/bwrap")));
        assert!(cacheable);
        assert_eq!(probed, c);
    }

    #[test]
    fn the_first_usable_bwrap_wins_and_later_ones_are_not_probed() {
        let c = paths(&["/usr/bin/bwrap", "/usr/local/bin/bwrap"]);
        let mut calls = 0;
        let (chosen, _) = pick_bwrap(&c, |_| {
            calls += 1;
            Probe::Usable
        });
        assert_eq!(chosen, Some(PathBuf::from("/usr/bin/bwrap")));
        assert_eq!(calls, 1);
    }

    #[test]
    fn no_usable_bwrap_is_cacheable_unless_a_probe_timed_out() {
        let c = paths(&["/usr/bin/bwrap", "/bin/bwrap"]);
        assert_eq!(pick_bwrap(&c, |_| Probe::Unusable), (None, true));
        let (chosen, cacheable) = pick_bwrap(&c, |p| {
            if p == Path::new("/bin/bwrap") {
                Probe::TimedOut
            } else {
                Probe::Unusable
            }
        });
        assert_eq!(chosen, None);
        assert!(!cacheable);
        assert_eq!(pick_bwrap(&[], |_| Probe::Usable), (None, true));
    }

    // ---- `[tools.fs]` lists: argument construction. The decisions themselves
    // are tested in `fs_policy`; these check that each backend applies them in
    // the order that makes deny win. No sandbox is launched.

    fn fs_fixture() -> (tempfile::TempDir, PathBuf, PathBuf) {
        let dir = tempfile::tempdir().unwrap();
        let root = std::fs::canonicalize(dir.path()).unwrap();
        let ws = root.join("ws");
        let other = root.join("other");
        for sub in ["ws", "other/secret", "other/ro", "other/out"] {
            std::fs::create_dir_all(root.join(sub)).unwrap();
        }
        (dir, ws, other)
    }

    fn fs_config(other: &Path) -> FsConfig {
        let p = |s: &str| other.join(s).to_string_lossy().to_string();
        FsConfig {
            deny_read: vec![p("secret")],
            allow_read: vec![p("ro")],
            allow_write: vec![p("out")],
            deny_write: vec![p("ro")],
        }
    }

    #[test]
    fn bwrap_applies_deny_read_then_allows_then_deny_write_before_chdir() {
        let (_dir, ws, other) = fs_fixture();
        // home_readonly keeps every path visible to the shell.
        let policy = Policy::new(&ws, false)
            .with_home_readonly(true)
            .with_fs_config(fs_config(&other));
        let args = bwrap_args(&policy, &cfg());
        let at = |needle: &[&str]| {
            args.windows(needle.len())
                .position(|w| w.iter().zip(needle).all(|(a, b)| a == b))
                .unwrap_or_else(|| panic!("{needle:?} missing in {args:?}"))
        };
        let secret = other.join("secret").to_string_lossy().to_string();
        let ro = other.join("ro").to_string_lossy().to_string();
        let out = other.join("out").to_string_lossy().to_string();
        let deny_read = at(&["--tmpfs", &secret]);
        let allow_read = at(&["--ro-bind-try", &ro, &ro]);
        let allow_write = at(&["--bind-try", &out, &out]);
        let deny_write = args.iter().rposition(|a| a == &ro).unwrap() - 2;
        let chdir = at(&["--chdir"]);
        assert!(deny_read < allow_read && allow_read < allow_write, "{args:?}");
        assert!(allow_write < deny_write && deny_write < chdir, "{args:?}");
        // The workspace bind comes first, so every deny sits on top of it.
        assert!(at(&["--bind", &ws.to_string_lossy(), &ws.to_string_lossy()]) < deny_read);
    }

    #[test]
    fn bwrap_does_not_mount_over_paths_the_masked_home_already_hides() {
        let (_dir, ws, other) = fs_fixture();
        // Without home_readonly, anything under $HOME the workspace does not
        // bind is invisible; a tmpfs over it would fail to create its mountpoint.
        let home = home_dir().map(|h| fs_policy::canonical(&h));
        let inside_home = home.as_ref().is_some_and(|h| other.starts_with(h));
        let policy = Policy::new(&ws, false).with_fs_config(fs_config(&other));
        let rules = fs_rules(&policy);
        let args = joined(&bwrap_args(&policy, &cfg()));
        let secret = other.join("secret").to_string_lossy().to_string();
        assert_eq!(args.contains(&format!("--tmpfs {secret}")), !inside_home, "{args}");
        assert!(!rules.deny_read.is_empty());
    }

    #[test]
    fn credential_folders_are_denied_wherever_the_home_is_readable() {
        let on = fs_rules(&policy().with_home_readonly(true));
        assert!(on.deny_read.iter().any(|d| d.ends_with(".ssh")), "{:?}", on.deny_read);
        assert!(on.deny_read.iter().any(|d| d.ends_with(".aws")));
        // The desktop masks the whole home, so nothing extra is listed.
        assert!(fs_rules(&policy()).deny_read.is_empty());
        // Naming a credential folder in allow_read lifts exactly that one.
        let home = home_dir().expect("a home directory");
        let lifted = fs_rules(
            &policy()
                .with_home_readonly(true)
                .with_fs_config(FsConfig {
                    allow_read: vec![home.join(".aws").to_string_lossy().to_string()],
                    ..Default::default()
                }),
        );
        assert!(!lifted.deny_read.iter().any(|d| d.ends_with(".aws")));
        assert!(lifted.deny_read.iter().any(|d| d.ends_with(".ssh")));
    }

    #[test]
    fn seatbelt_orders_denies_before_allows_and_deny_write_last_and_passes_paths_as_parameters() {
        let (_dir, ws, other) = fs_fixture();
        let policy = Policy::new(&ws, false)
            .with_home_readonly(true)
            .with_hide_root(&ws.join(".jan"))
            .with_fs_config(fs_config(&other));
        let profile = seatbelt_policy(&policy);
        let find = |needle: &str| {
            profile
                .find(needle)
                .unwrap_or_else(|| panic!("{needle} missing in {profile}"))
        };
        let hide = find("(deny file-read* (subpath (param \"HIDE_ROOT\")))");
        let rules = fs_rules(&policy);
        let last_cred_deny = find(&format!("(deny file-read* (subpath (param \"FS_DENY_READ_{}\")))", rules.deny_read.len() - 1));
        let allow_read = find("(allow file-read* (subpath (param \"FS_ALLOW_READ_0\")))");
        let allow_write = find("(allow file-write* (subpath (param \"FS_ALLOW_WRITE_0\")))");
        let deny_write = find("(deny file-write* (subpath (param \"FS_DENY_WRITE_0\")))");
        assert!(hide < find("(deny file-read* (subpath (param \"FS_DENY_READ_0\")))"));
        assert!(last_cred_deny < allow_read && allow_read < allow_write && allow_write < deny_write);
        let args = joined(&seatbelt_args(&policy, &cfg()));
        assert!(args.contains(&format!("-DFS_ALLOW_WRITE_0={}", other.join("out").display())), "{args}");
        // No fs lists and no readable home: no fs rules in the profile at all.
        assert!(!seatbelt_policy(&Policy::new(&ws, false)).contains("FS_"));
    }

    /// janhq/jan#9678: a write beside an attached folder is refused, not discarded, while the
    /// folder, a bare `/tmp` path and `$HOME` (where caches go) stay writable.
    #[tokio::test]
    #[cfg(target_os = "linux")]
    async fn a_write_beside_an_attached_folder_is_refused_not_discarded() {
        require_backend!();
        let ws = workspace();
        let base = workspace();
        let folder = base.join("folders/f");
        std::fs::create_dir_all(&folder).unwrap();
        let policy = Policy::new(&ws, false).with_write_roots(vec![folder.clone()]);
        let in_folder = format!("cd {} && echo in > in.txt", folder.to_string_lossy());
        let (ok, out) = run_policy(policy.clone(), &ws, &in_folder).await;
        assert!(ok, "the folder stays writable: {out}");
        assert_eq!(
            std::fs::read_to_string(folder.join("in.txt"))
                .unwrap_or_default()
                .trim(),
            "in"
        );
        for target in ["../x", "../../x"] {
            let cmd = format!("cd {} && echo x > {target}", folder.to_string_lossy());
            let (ok, out) = run_policy(policy.clone(), &ws, &cmd).await;
            assert!(!ok, "{target} must be refused, not discarded: {out}");
            assert!(looks_denied(&out), "{out}");
        }
        let (ok, out) = run_policy(policy, &ws, "echo t > /tmp/t && mkdir -p \"$HOME/.npm\"").await;
        let _ = std::fs::remove_dir_all(&ws);
        let _ = std::fs::remove_dir_all(&base);
        assert!(ok, "/tmp and $HOME stay writable for tools: {out}");
    }
}
