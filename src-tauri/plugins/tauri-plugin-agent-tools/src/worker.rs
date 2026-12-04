//! Work that outlives the app that started it. AH-101/AH-102.
//!
//! Phase 4 made the *record* of a background job durable; the work itself was
//! still a child of the desktop process and died with it. This is the other
//! half: a job is started as a detached supervisor process, so closing the app
//! leaves it running, and a later app process can find it, read what it has
//! produced, and stop it.
//!
//! ## The shape
//!
//! ```text
//! app  ──spawn(detached)──▶  jan cli job supervise ──spawn──▶  the command
//!                                   │
//!                                   ├─ claim file  (who is running this)
//!                                   ├─ output file (bounded, appended as it runs)
//!                                   └─ job record  (state, exit status, timing)
//! ```
//!
//! The supervisor is what makes an ending *knowable*: a bare detached command
//! that exits while the app is closed leaves nobody to write down that it
//! finished, and the next app process could only ever say "its process is
//! gone" (AH-101's `interrupted`). The supervisor writes the ending.
//!
//! ## Which process, and whose
//!
//! A pid is not an identity -- the operating system reuses them -- so a job is
//! only "ours" when three things agree: the pid, the process's creation time,
//! and a per-job secret. The secret lives in the claim file the supervisor
//! writes; the record keeps only its hash, so nothing that is listed, exported
//! or logged carries it. Adopting a process without all three is precisely the
//! mistake that ends with the harness terminating a stranger's work.
//!
//! ## What is never done
//!
//! * No process is adopted by pid alone.
//! * No job is ever reported `completed` unless a supervisor wrote that ending.
//! * The token is never returned by a listing, never rendered, never exported.

use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::harness_error::{ErrorKind, HarnessError, Stage};
use crate::job_record::{JobRecord, JobState, ProcessIdentity};

/// How much of a job's output is kept. The tail is what a person reads; a
/// runaway job must not fill the disk with it.
pub const MAX_OUTPUT_BYTES: u64 = 2 * 1024 * 1024;

/// Where a job's claim and output live.
pub fn worker_dir(data_folder: &Path) -> PathBuf {
    crate::job_record::jobs_dir(data_folder).join("worker")
}

fn claim_path(data_folder: &Path, id: &str) -> PathBuf {
    worker_dir(data_folder).join(format!("{id}.claim.json"))
}

/// The file a job's output is appended to, as the supervisor writes it.
pub fn output_path(data_folder: &Path, id: &str) -> PathBuf {
    worker_dir(data_folder).join(format!("{id}.out"))
}

/// What the supervisor writes to say it is the one running this job.
///
/// Read by a later app process to decide whether the job it sees in the record
/// is the process that is actually there.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Claim {
    pub v: u16,
    pub id: String,
    pub owner: String,
    /// The supervisor's own pid and creation time.
    pub identity: ProcessIdentity,
    /// The job's secret, in plain in this file only. The record keeps its hash.
    pub token: String,
    pub started_at_ms: u64,
}

pub const CLAIM_VERSION: u16 = 1;

/// How long a started supervisor may take to write its claim.
const CLAIM_GRACE_MS: u64 = 15_000;

fn now_ms() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// A job's secret: enough entropy that it cannot be guessed by something that
/// merely knows the job id.
fn mint_token() -> String {
    // From the OS's CSPRNG: a pid and a clock reading are guessable.
    let bytes: [u8; 32] = rand::random();
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

pub fn hash(text: &str) -> String {
    use sha2::Digest;
    let mut hasher = sha2::Sha256::new();
    hasher.update(text.as_bytes());
    format!("{:x}", hasher.finalize())
}

/// What a later process concludes about a job it did not start.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Attachment {
    /// The supervisor is still there and is the one we started.
    Running,
    /// It ended; the record says how.
    Ended,
    /// Its process is gone and nobody wrote an ending.
    Interrupted,
    /// Something holds that pid, but it is not ours.
    Foreign,
}

/// Whether the job named by `record` is still the process we started.
///
/// All three must agree: the claim's token must hash to what the record kept,
/// and the pid and creation time must be the ones the claim named. Two out of
/// three is a stranger.
pub fn attach(data_folder: &Path, record: &JobRecord) -> Attachment {
    if record.state.is_ended() {
        return Attachment::Ended;
    }
    // Not every job is a supervised one. A `bash` call backgrounded inside the
    // app is a child of the app, with no claim file and no secret, and judging
    // it by a missing claim would declare a running job interrupted -- which
    // is exactly what happened when reconciliation moved into the listing.
    // Such a record is judged the way it was before supervisors existed: by
    // the identity it recorded, and failing that by who wrote it.
    if record.token_hash.trim().is_empty() {
        return match crate::job_record::still_running(&record.identity) {
            crate::job_record::Verdict::Alive => Attachment::Running,
            crate::job_record::Verdict::Reused => Attachment::Foreign,
            crate::job_record::Verdict::Gone => Attachment::Interrupted,
            // No checkable identity. If this process wrote the record, this
            // process would know if the job had ended, so it has not; a record
            // from before this process started is one nobody can vouch for.
            crate::job_record::Verdict::Unknowable => {
                if record.started_at_ms >= process_started_ms() {
                    Attachment::Running
                } else {
                    Attachment::Interrupted
                }
            }
        };
    }
    let Ok(text) = std::fs::read_to_string(claim_path(data_folder, &record.id)) else {
        // A supervisor just started has not written its claim yet: a live
        // supervisor pid on a young record is a job that is starting, not one
        // that was interrupted.
        let young = now_ms().saturating_sub(record.started_at_ms) < CLAIM_GRACE_MS;
        if young
            && record.identity.pid != 0
            && matches!(crate::job_record::still_running(&record.identity), crate::job_record::Verdict::Alive)
        {
            return Attachment::Running;
        }
        return Attachment::Interrupted;
    };
    let Ok(claim) = serde_json::from_str::<Claim>(&text) else {
        return Attachment::Interrupted;
    };
    if claim.v > CLAIM_VERSION || claim.id != record.id || claim.owner != record.owner {
        return Attachment::Foreign;
    }
    if hash(&claim.token) != record.token_hash {
        // Somebody wrote a claim for this job that we did not mint.
        return Attachment::Foreign;
    }
    match crate::job_record::still_running(&claim.identity) {
        crate::job_record::Verdict::Alive => Attachment::Running,
        crate::job_record::Verdict::Reused => Attachment::Foreign,
        crate::job_record::Verdict::Gone => Attachment::Interrupted,
        crate::job_record::Verdict::Unknowable => Attachment::Interrupted,
    }
}

/// When this process began, in milliseconds, fixed on first use.
///
/// Used to tell a record this process wrote from one it inherited: the second
/// is the only one a look can honestly call interrupted.
fn process_started_ms() -> u64 {
    static STARTED: std::sync::OnceLock<u64> = std::sync::OnceLock::new();
    *STARTED.get_or_init(crate::job_record::now_ms)
}

/// Start a job that runs this program with `argv` -- never through a shell --
/// and outlives this process (AH-101). `summary` is what listings show; `kind`
/// marks what the job is.
pub fn start_argv(
    data_folder: &Path,
    supervisor: &Path,
    owner: &str,
    argv: &[String],
    summary: &str,
    kind: &str,
    provenance: (&str, &str, &str),
) -> Result<JobRecord, HarnessError> {
    if argv.is_empty() {
        return Err(HarnessError::new(ErrorKind::InvalidInput, "a job needs something to run").at(Stage::Job));
    }
    let encoded = serde_json::to_string(argv)
        .map_err(|e| HarnessError::new(ErrorKind::Internal, e.to_string()).at(Stage::Job))?;
    start_inner(data_folder, supervisor, owner, summary, Launch::Argv(encoded), kind, provenance)
}

enum Launch {
    /// A line the host shell runs.
    Shell(String),
    /// A JSON array of arguments for this program.
    Argv(String),
}

/// Start a job that will outlive this process.
///
/// Returns the record as written. The supervisor is spawned detached: it is
/// not in this process's tree, so nothing that closes this process closes it.
pub fn start(
    data_folder: &Path,
    supervisor: &Path,
    owner: &str,
    command: &str,
    provenance: (&str, &str, &str),
) -> Result<JobRecord, HarnessError> {
    if command.trim().is_empty() {
        return Err(HarnessError::new(ErrorKind::InvalidInput, "a job needs a command")
            .at(Stage::Job));
    }
    start_inner(data_folder, supervisor, owner, command, Launch::Shell(command.to_string()), "", provenance)
}

fn start_inner(
    data_folder: &Path,
    supervisor: &Path,
    owner: &str,
    summary: &str,
    launch: Launch,
    kind: &str,
    provenance: (&str, &str, &str),
) -> Result<JobRecord, HarnessError> {
    let owner = crate::identity::SessionId::parse(owner)?;
    std::fs::create_dir_all(worker_dir(data_folder)).map_err(|e| {
        HarnessError::new(ErrorKind::Io, format!("the worker directory is not usable: {e}"))
            .at(Stage::Job)
    })?;
    let id = format!("job-{}-{}", now_ms(), &mint_token()[..8]);
    let token = mint_token();
    let mut record = JobRecord::started(&id, owner.as_str(), summary, ProcessIdentity::default())
        .from_run(provenance.0, provenance.1, provenance.2);
    record.kind = kind.to_string();
    record.token_hash = hash(&token);
    record.output_path = output_path(data_folder, &id).to_string_lossy().to_string();
    crate::job_record::save(data_folder, &record)
        .map_err(|e| HarnessError::new(ErrorKind::Io, e).at(Stage::Job))?;

    // The supervisor is another process entirely: it takes the job's id on the
    // command line and its token on stdin (a command line is readable by any
    // local process), and does everything else itself.
    let mut cmd = std::process::Command::new(supervisor);
    cmd.arg("cli")
        .arg("job")
        .arg("supervise")
        .arg("--data")
        .arg(data_folder)
        .arg("--id")
        .arg(&id)
        .arg("--owner")
        .arg(owner.as_str());
    match &launch {
        Launch::Shell(command) => cmd.arg("--command").arg(command),
        Launch::Argv(encoded) => cmd.arg("--argv-json").arg(encoded),
    };
    cmd.stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    let mut child = spawn_detached(&mut cmd).map_err(|e| {
        let why = format!("the job supervisor could not be started: {e}");
        // The record is already saved as started; with no supervisor it would
        // stay that way forever.
        fail_unstarted(data_folder, owner.as_str(), &id, &why);
        HarnessError::new(ErrorKind::Io, why).at(Stage::Job)
    })?;
    // One line, then closed. Small enough to sit in the pipe buffer.
    if let Some(mut stdin) = child.stdin.take() {
        use std::io::Write;
        let _ = writeln!(stdin, "{token}");
    }
    // The record keeps the supervisor's identity too, so a listing can say
    // something even before the supervisor has written its claim.
    record.identity = ProcessIdentity {
        pid: child.id(),
        created: crate::job_record::creation_time_of(child.id()).unwrap_or(0),
    };
    crate::job_record::save(data_folder, &record)
        .map_err(|e| HarnessError::new(ErrorKind::Io, e).at(Stage::Job))?;
    Ok(record)
}

/// Start a process that does not share this one's fate -- or its handles.
///
/// On Windows the child is started in the background with a console that has
/// no window (`CREATE_NO_WINDOW`) and in its own process group. It is
/// deliberately *not* started with `DETACHED_PROCESS`: a detached child has no
/// console at all, so every console program it starts -- `where.exe` while it
/// looks for a shell, then the shell that runs the job -- is handed a brand new
/// console, and a new console has a window. That was the burst of black
/// windows a cowork job produced. A hidden console is inherited by the whole
/// tree below the supervisor and keeps all of it off the screen; the
/// supervisor still outlives the app, because a console's lifetime is tied to
/// the processes attached to it, not to whoever created it.
///
/// The second half is the one that is easy to miss. A detached child still
/// inherits whatever inheritable handles this process holds, and on Windows
/// that includes the pipe a caller is capturing this process's output through.
/// The child then holds that pipe open for as long as it runs, so a caller
/// doing the most ordinary thing -- `id=$(jan cli job start ...)` -- waits for
/// the whole job instead of for the id. Which is exactly what "it runs in the
/// background" is supposed to mean.
///
/// So this process's own standard handles are marked non-inheritable across
/// the spawn, and restored afterwards.
#[cfg(windows)]
fn spawn_detached(cmd: &mut std::process::Command) -> std::io::Result<std::process::Child> {
    use windows_sys::Win32::Foundation::{SetHandleInformation, HANDLE_FLAG_INHERIT};
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE,
    };

    // CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP: a hidden console the
    // supervisor's children inherit, and no group that a Ctrl-C or a parent's
    // teardown reaches. See the note above on why not DETACHED_PROCESS.
    use jan_process::CommandConsole;
    cmd.background_in_new_group();

    // SAFETY: GetStdHandle takes a constant and returns this process's handle (or null/invalid, filtered below); nothing is freed.
    let handles = unsafe {
        [
            GetStdHandle(STD_INPUT_HANDLE),
            GetStdHandle(STD_OUTPUT_HANDLE),
            GetStdHandle(STD_ERROR_HANDLE),
        ]
    };
    for handle in handles {
        if !handle.is_null() {
            // SAFETY: `handle` is this process's own non-null standard handle; only its inherit flag changes and it is restored after the spawn.
            unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, 0) };
        }
    }
    let spawned = cmd.spawn();
    for handle in handles {
        if !handle.is_null() {
            // SAFETY: `handle` is this process's own non-null standard handle; this restores the inherit flag cleared above.
            unsafe { SetHandleInformation(handle, HANDLE_FLAG_INHERIT, HANDLE_FLAG_INHERIT) };
        }
    }
    spawned
}

#[cfg(not(windows))]
fn spawn_detached(cmd: &mut std::process::Command) -> std::io::Result<std::process::Child> {
    use std::os::unix::process::CommandExt;
    // A session of its own, so a terminal hang-up or the parent's exit does
    // not reach it. The stdio is already NUL, so there is nothing of this
    // process's to hold open.
    // SAFETY: the closure only calls setsid, which is async-signal-safe, between fork and exec.
    unsafe {
        cmd.pre_exec(|| {
            libc::setsid();
            Ok(())
        });
    }
    cmd.spawn()
}

/// Run one job to its end, writing down what happened. The supervisor's body.
///
/// Runs in its own process. Everything it writes is what a later app process
/// reads: the claim while it runs, the output as it is produced, and the
/// record's ending when it is over.
pub fn supervise(
    data_folder: &Path,
    id: &str,
    owner: &str,
    token: &str,
    command: &str,
) -> Result<JobState, HarnessError> {
    supervise_launch(data_folder, id, owner, token, Launch::Shell(command.to_string()))
}

/// [`supervise`] for a job started with [`start_argv`]: this program, with the
/// arguments it was given, never a shell.
pub fn supervise_argv(
    data_folder: &Path,
    id: &str,
    owner: &str,
    token: &str,
    argv_json: &str,
) -> Result<JobState, HarnessError> {
    supervise_launch(data_folder, id, owner, token, Launch::Argv(argv_json.to_string()))
}

fn supervise_launch(
    data_folder: &Path,
    id: &str,
    owner: &str,
    token: &str,
    launch: Launch,
) -> Result<JobState, HarnessError> {
    let job = crate::identity::JobId::parse(id)?;
    let owner = crate::identity::SessionId::parse(owner)?;
    std::fs::create_dir_all(worker_dir(data_folder)).map_err(|e| {
        HarnessError::new(ErrorKind::Io, format!("the worker directory is not usable: {e}"))
            .at(Stage::Job)
    })?;

    let mut cmd = match &launch {
        Launch::Shell(command) => {
            let shell = crate::tools::proc::shell();
            let mut cmd = std::process::Command::new(&shell.program);
            crate::tools::proc::shell_line(&mut cmd, shell, command, None, true);
            // Nothing may stop to ask a question: there is no one to answer it.
            for (key, val) in crate::tools::win_env::NON_INTERACTIVE_ENV {
                cmd.env(key, val);
            }
            // A job is the user's command, not the app's: it must not inherit
            // the AppImage's library paths. The `Argv` arm below re-runs the
            // app itself and keeps them.
            jan_process::HostProcessEnv::host_env(&mut cmd);
            cmd
        }
        Launch::Argv(encoded) => {
            let argv: Vec<String> = serde_json::from_str(encoded).map_err(|e| {
                HarnessError::new(ErrorKind::InvalidInput, format!("the job's arguments are not valid: {e}")).at(Stage::Job)
            })?;
            let me = std::env::current_exe().map_err(|e| {
                HarnessError::new(ErrorKind::Io, format!("the supervisor cannot find itself: {e}")).at(Stage::Job)
            })?;
            let mut cmd = std::process::Command::new(me);
            cmd.args(argv);
            cmd
        }
    };
    // The job itself is background work too: no window of its own, and its
    // own group so cancelling it stops the tree it started. The supervisor is
    // a console program with a hidden console, so the job would inherit that
    // anyway; saying it here keeps the job's fate independent of how the
    // supervisor was started.
    //
    // Windows only: there `kill_tree` walks the supervisor's descendants. On
    // Unix the supervisor is its own session and group, `cancel` signals that
    // group, and a job in a group of its own would survive the cancel.
    #[cfg(windows)]
    {
        use jan_process::CommandConsole;
        cmd.background_in_new_group();
    }
    cmd.stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped());

    // The claim: what a later process checks this job against. It names this
    // supervisor, not the job's process, so it can be written first: a job
    // that is running with no claim would be judged by a missing file, and a
    // claim that cannot be written is a job that is not started.
    let claim = Claim {
        v: CLAIM_VERSION,
        id: job.as_str().to_string(),
        owner: owner.as_str().to_string(),
        identity: ProcessIdentity {
            pid: std::process::id(),
            created: crate::job_record::creation_time_of(std::process::id()).unwrap_or(0),
        },
        token: token.to_string(),
        started_at_ms: now_ms(),
    };
    let claim_text = serde_json::to_string(&claim).map_err(|e| {
        HarnessError::new(ErrorKind::Io, format!("the job's claim could not be encoded: {e}")).at(Stage::Job)
    })?;
    // Atomic: a listing that reads the claim mid-write must not see a torn
    // file and call a healthy job foreign. Private: it holds the job's token.
    if let Err(e) =
        crate::atomic_file::write_atomic_private(&claim_path(data_folder, job.as_str()), claim_text.as_bytes())
    {
        let why = format!("the job's claim could not be written: {e}");
        fail_unstarted(data_folder, owner.as_str(), job.as_str(), &why);
        return Err(HarnessError::new(ErrorKind::Io, why).at(Stage::Job));
    }
    let mut child = match cmd.spawn() {
        Ok(child) => child,
        Err(e) => {
            let why = format!("the job could not be started: {e}");
            fail_unstarted(data_folder, owner.as_str(), job.as_str(), &why);
            return Err(HarnessError::new(ErrorKind::Io, why).at(Stage::Job));
        }
    };
    // The job is this supervisor's child, so stopping the supervisor's tree
    // stops the work -- which is what cancel does.
    if let Some(mut record) = find(data_folder, owner.as_str(), job.as_str()) {
        // Cancelled (or otherwise ended) before the claim existed: that ending
        // stands, and the work that just started is stopped.
        if record.state.is_ended() {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(claim_path(data_folder, job.as_str()));
            return Ok(record.state);
        }
        record.identity = claim.identity;
        record.state = JobState::Running;
        let _ = crate::job_record::save(data_folder, &record);
    }

    let out = output_path(data_folder, job.as_str());
    // Truncate once, then open both handles in append mode: with a plain
    // `create` handle each stream kept its own offset and the stdout writes
    // overwrote the stderr ones.
    let sink = std::fs::File::create(&out)
        .and_then(|_| std::fs::OpenOptions::new().append(true).open(&out))
        .map_err(|e| {
        HarnessError::new(ErrorKind::Io, format!("the job's output file is not usable: {e}"))
            .at(Stage::Job)
    });
    // The job is already running: an unusable output file must not leave it
    // orphaned, still working with nobody supervising it.
    let mut sink = match sink {
        Ok(sink) => sink,
        Err(e) => {
            let _ = child.kill();
            let _ = child.wait();
            let _ = std::fs::remove_file(claim_path(data_folder, job.as_str()));
            return Err(e);
        }
    };
    // Both streams, in order of arrival, into one file: what a person reads is
    // what the command printed. Each stream keeps up to its own cap. Both
    // pumps keep reading to end of stream past the cap (and when the file
    // cannot be opened): a pipe nobody reads fills, the child blocks writing
    // to it, and the supervisor waits on that child forever (Jozkah/jan#58).
    let stdout = child.stdout.take().map(|s| Box::new(s) as Box<dyn std::io::Read + Send>);
    let stderr = child.stderr.take().map(|s| Box::new(s) as Box<dyn std::io::Read + Send>);
    let sink_path = out.clone();
    let err_thread = stderr.map(|reader| {
        std::thread::spawn(move || {
            let mut file = std::fs::OpenOptions::new().append(true).open(&sink_path).ok();
            drain_capped(reader, file.as_mut(), MAX_OUTPUT_BYTES);
        })
    });
    if let Some(reader) = stdout {
        drain_capped(reader, Some(&mut sink), MAX_OUTPUT_BYTES);
    }
    if let Some(handle) = err_thread {
        let _ = handle.join();
    }

    let status = child.wait().map_err(|e| {
        HarnessError::new(ErrorKind::Io, format!("the job could not be waited on: {e}")).at(Stage::Job)
    })?;
    let state = if status.success() { JobState::Completed } else { JobState::Failed };
    if let Some(mut record) = find(data_folder, owner.as_str(), job.as_str()) {
        // A job cancelled while it ran keeps that ending: the record is the
        // first ending written, not the last.
        if !record.state.is_ended() {
            record.state = state;
            record.exit_code = status.code();
            record.ended_at_ms = Some(now_ms());
            record.identity = ProcessIdentity::default();
            let _ = crate::job_record::save(data_folder, &record);
        }
    }
    let _ = std::fs::remove_file(claim_path(data_folder, job.as_str()));
    Ok(state)
}

/// A job whose process never started: its record says so (a record left as
/// started would be read as interrupted later) and its claim goes.
fn fail_unstarted(data_folder: &Path, owner: &str, id: &str, why: &str) {
    let _ = std::fs::remove_file(claim_path(data_folder, id));
    if let Some(mut record) = find(data_folder, owner, id) {
        if !record.state.is_ended() {
            record.state = JobState::Failed;
            record.ended_at_ms = Some(now_ms());
            record.identity = ProcessIdentity::default();
            record.note = why.to_string();
            let _ = crate::job_record::save(data_folder, &record);
        }
    }
}

/// One job of one owner, by id.
pub fn find(data_folder: &Path, owner: &str, id: &str) -> Option<JobRecord> {
    crate::job_record::read_owner(data_folder, owner)
        .into_iter()
        .find(|r| r.id == id)
}

/// What a job has produced so far, from the end. Bounded: a caller asking for
/// a job's output is asking what it is doing, not for an archive.
pub fn output(data_folder: &Path, owner: &str, id: &str, max_bytes: usize) -> Result<String, HarnessError> {
    let Some(_record) = find(data_folder, owner, id) else {
        return Err(HarnessError::new(ErrorKind::NotFound, format!("no job {id:?} in this conversation"))
            .at(Stage::Job));
    };
    let path = output_path(data_folder, id);
    let bytes = std::fs::read(&path).unwrap_or_default();
    Ok(utf8_tail(&bytes, max_bytes))
}

/// The last `max_bytes` of `bytes` as text, starting on a character boundary
/// (Jozkah/jan#258): a cut inside a multi-byte character would otherwise open
/// the output with U+FFFD. The cut moves forward past continuation bytes, so
/// the result is never longer than asked for.
fn utf8_tail(bytes: &[u8], max_bytes: usize) -> String {
    let mut start = bytes.len().saturating_sub(max_bytes);
    while start < bytes.len() && (bytes[start] & 0b1100_0000) == 0b1000_0000 {
        start += 1;
    }
    String::from_utf8_lossy(&bytes[start..]).to_string()
}

#[cfg(test)]
mod utf8_tail_tests {
    #[test]
    fn a_cut_inside_a_character_does_not_open_with_a_replacement_char() {
        let text = "héllo wörld ✓ done".as_bytes();
        for max in 1..=text.len() {
            let tail = super::utf8_tail(text, max);
            assert!(!tail.contains('\u{FFFD}'), "{max}: {tail:?}");
            assert!(tail.len() <= max, "{max}: {tail:?}");
            assert!("héllo wörld ✓ done".ends_with(&tail));
        }
    }
}

/// Stop one job, and only that job.
///
/// The supervisor's tree is what gets stopped, which is the job's own work and
/// nothing else -- and only after the claim proves the process is the one this
/// record names.
pub fn cancel(data_folder: &Path, owner: &str, id: &str) -> Result<JobState, HarnessError> {
    let Some(mut record) = find(data_folder, owner, id) else {
        return Err(HarnessError::new(ErrorKind::NotFound, format!("no job {id:?} in this conversation"))
            .at(Stage::Job));
    };
    if record.state.is_ended() {
        return Ok(record.state);
    }
    let attachment = attach(data_folder, &record);
    match attachment {
        Attachment::Running => {
            let claim: Option<Claim> = std::fs::read_to_string(claim_path(data_folder, id))
                .ok()
                .and_then(|t| serde_json::from_str(&t).ok());
            if let Some(claim) = claim {
                crate::tools::proc::kill_tree(claim.identity.pid);
            }
            record.state = JobState::Cancelled;
            record.note = "stopped on request, with the work it was running".to_string();
        }
        Attachment::Ended => return Ok(record.state),
        Attachment::Interrupted => {
            record.state = JobState::Interrupted;
            record.note = "its supervisor was gone when the stop was asked for".to_string();
        }
        Attachment::Foreign => {
            // Nothing is signalled: the pid is not ours to stop.
            record.state = JobState::Orphaned;
            record.note =
                "its process id belongs to something else, so nothing was signalled".to_string();
        }
    }
    record.ended_at_ms = Some(now_ms());
    record.identity = ProcessIdentity::default();
    // The supervisor may have written the real ending since `record` was
    // read; that one stands (Jozkah/jan#169).
    if let Some(stored) = crate::job_record::save_ending(data_folder, &record)
        .map_err(|e| HarnessError::new(ErrorKind::Io, e).at(Stage::Job))?
    {
        return Ok(stored.state);
    }
    let _ = std::fs::remove_file(claim_path(data_folder, id));
    Ok(record.state)
}

/// Settle what an earlier process left, using the claims as well as the pids.
///
/// Returns the records it changed. A job whose supervisor is still there is
/// left alone -- that is the whole point.
pub fn reconcile(data_folder: &Path, owner: &str) -> Vec<JobRecord> {
    let mut changed = Vec::new();
    for mut record in crate::job_record::read_owner(data_folder, owner) {
        if record.state.is_ended() {
            continue;
        }
        match attach(data_folder, &record) {
            Attachment::Running => {}
            Attachment::Ended => {}
            Attachment::Interrupted => {
                record.state = JobState::Interrupted;
                record.note = "its supervisor was gone when the app next looked".to_string();
                record.ended_at_ms = Some(now_ms());
                record.identity = ProcessIdentity::default();
                // An ending the supervisor wrote meanwhile stands (#169).
                if let Ok(None) = crate::job_record::save_ending(data_folder, &record) {
                    changed.push(record);
                }
            }
            Attachment::Foreign => {
                record.state = JobState::Orphaned;
                record.note = "its claim does not match this job, so nothing was assumed".to_string();
                record.ended_at_ms = Some(now_ms());
                record.identity = ProcessIdentity::default();
                // An ending the supervisor wrote meanwhile stands (#169).
                if let Ok(None) = crate::job_record::save_ending(data_folder, &record) {
                    changed.push(record);
                }
            }
        }
    }
    changed
}

/// Settle every conversation's jobs after a restart (AH-101).
///
/// A job whose supervisor is still there is left running -- that is the point
/// of the supervisor. Everything else is settled honestly.
pub fn reconcile_all(data_folder: &Path) -> Vec<JobRecord> {
    crate::job_record::owners(data_folder)
        .into_iter()
        .flat_map(|owner| reconcile(data_folder, &owner))
        .collect()
}

/// The binary that supervises a job.
///
/// The desktop app cannot supervise: it is a window, and the point is that the
/// work outlives it. The CLI binary, which ships beside it, can -- so it is
/// looked for next to whatever is running. Naming what is missing is the whole
/// value of this returning an error rather than a guess.
pub fn supervisor_binary() -> Result<PathBuf, HarnessError> {
    let exe = std::env::current_exe().map_err(|e| {
        HarnessError::new(ErrorKind::Io, format!("this process has no path: {e}")).at(Stage::Job)
    })?;
    // Only Linux falls back to PATH: there a CLI installed by hand (for
    // example `~/.local/bin/flint` after a source build) is the usual setup.
    // Elsewhere a CLI on PATH is more likely another install's, and running a
    // job on another version's code is worse than naming what is missing.
    let path = if cfg!(target_os = "linux") { std::env::var_os("PATH") } else { None };
    supervisor_binary_for(&exe, path.as_deref())
}

/// [`supervisor_binary`] for a given app executable and, when set, a PATH to
/// search last.
fn supervisor_binary_for(exe: &Path, path: Option<&std::ffi::OsStr>) -> Result<PathBuf, HarnessError> {
    // The CLI is `flint`; `jan` is its name from before the rename, and an
    // upgraded install can still have one lying beside the app. The current
    // name wins wherever both are present, so a job never runs on stale code.
    let names: &[&str] = if cfg!(windows) { &["flint.exe", "jan.exe"] } else { &["flint", "jan"] };
    // This binary itself, when it is already the CLI.
    if exe.file_name().is_some_and(|f| names.iter().any(|n| f == *n)) {
        return Ok(exe.to_path_buf());
    }
    let dir = exe.parent().map(Path::to_path_buf).unwrap_or_default();
    let parent = dir.parent().map(Path::to_path_buf).unwrap_or_default();
    // Where each bundle puts the CLI's folder, relative to the app:
    // beside it (a source build), `resources/bin` (Windows), the Linux
    // packages' `../lib/Flint/resources/bin` (deb, rpm and the AppImage's
    // `usr/bin` + `usr/lib`), and macOS's `../Resources/resources/bin`.
    let folders = [
        dir.clone(),
        dir.join("resources").join("bin"),
        parent.join("lib").join("Flint").join("resources").join("bin"),
        parent.join("Resources").join("resources").join("bin"),
    ];
    let mut looked = Vec::new();
    for name in names {
        for candidate in folders.iter().map(|f| f.join(name)) {
            if candidate.is_file() {
                return Ok(candidate);
            }
            looked.push(candidate);
        }
    }
    if let Some(path) = path {
        for name in names {
            if let Some(found) = std::env::split_paths(path).map(|d| d.join(name)).find(|c| c.is_file()) {
                return Ok(found);
            }
        }
        looked.push(PathBuf::from(format!("{} on PATH", names[0])));
    }
    Err(HarnessError::new(
        ErrorKind::ToolUnavailable,
        format!(
            "background work needs the {} command line beside the app, and it is not at {}",
            names[0],
            looked
                .iter()
                .map(|p| p.display().to_string())
                .collect::<Vec<_>>()
                .join(" or ")
        ),
    )
    .at(Stage::Job))
}

/// Copy `reader` into `sink` until end of stream, keeping at most `cap`
/// bytes and discarding the rest. Never stops reading early: the reader is a
/// child's pipe, and a pipe left unread blocks the child. Returns the bytes
/// kept.
fn drain_capped(
    mut reader: impl std::io::Read,
    mut sink: Option<&mut std::fs::File>,
    cap: u64,
) -> u64 {
    use std::io::Write as _;
    let mut buffer = [0u8; 8192];
    let mut kept = 0u64;
    loop {
        let n = match reader.read(&mut buffer) {
            Ok(0) => break,
            Ok(n) => n,
            Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        };
        if kept >= cap {
            continue;
        }
        let room = (cap - kept).min(n as u64) as usize;
        if let Some(sink) = sink.as_deref_mut() {
            let _ = sink.write_all(&buffer[..room]);
            let _ = sink.flush();
        }
        kept += room as u64;
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    /// A reader that yields `total` bytes and counts how many were taken.
    struct Counting {
        left: u64,
        taken: std::sync::Arc<std::sync::atomic::AtomicU64>,
    }
    impl std::io::Read for Counting {
        fn read(&mut self, buf: &mut [u8]) -> std::io::Result<usize> {
            let n = (buf.len() as u64).min(self.left) as usize;
            buf[..n].fill(b'e');
            self.left -= n as u64;
            self.taken
                .fetch_add(n as u64, std::sync::atomic::Ordering::Relaxed);
            Ok(n)
        }
    }

    /// Jozkah/jan#58: past the cap the pump keeps draining the pipe to its
    /// end (so a chatty child never blocks on a full pipe), and keeps only
    /// `cap` bytes; with no file it still drains.
    #[test]
    fn a_pump_drains_past_the_cap_and_keeps_only_the_cap() {
        let d = dir("drain");
        let path = d.join("out");
        let mut file = std::fs::File::create(&path).unwrap();
        let taken = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let reader = Counting { left: 100_000, taken: taken.clone() };
        let kept = drain_capped(reader, Some(&mut file), 10_000);
        assert_eq!(kept, 10_000);
        assert_eq!(taken.load(std::sync::atomic::Ordering::Relaxed), 100_000);
        drop(file);
        assert_eq!(std::fs::metadata(&path).unwrap().len(), 10_000);

        let taken = std::sync::Arc::new(std::sync::atomic::AtomicU64::new(0));
        let reader = Counting { left: 50_000, taken: taken.clone() };
        drain_capped(reader, None, 10);
        assert_eq!(taken.load(std::sync::atomic::Ordering::Relaxed), 50_000);
        let _ = std::fs::remove_dir_all(&d);
    }

    fn dir(tag: &str) -> PathBuf {
        let d = std::env::temp_dir().join(format!(
            "jan-worker-{tag}-{}-{:?}",
            std::process::id(),
            std::thread::current().id()
        ));
        let _ = std::fs::remove_dir_all(&d);
        std::fs::create_dir_all(&d).unwrap();
        d
    }

    fn record_with_claim(d: &Path, owner: &str, id: &str, token: &str, identity: ProcessIdentity) -> JobRecord {
        let mut record = JobRecord::started(id, owner, "sleep", identity);
        record.token_hash = hash(token);
        crate::job_record::save(d, &record).unwrap();
        std::fs::create_dir_all(worker_dir(d)).unwrap();
        let claim = Claim {
            v: CLAIM_VERSION,
            id: id.to_string(),
            owner: owner.to_string(),
            identity,
            token: token.to_string(),
            started_at_ms: 1,
        };
        std::fs::write(claim_path(d, id), serde_json::to_string(&claim).unwrap()).unwrap();
        record
    }

    fn me() -> ProcessIdentity {
        let pid = std::process::id();
        ProcessIdentity {
            pid,
            created: crate::job_record::creation_time_of(pid).expect("a creation time"),
        }
    }

    /// A job is ours only when the pid, the creation time and the secret all
    /// agree. Two out of three is a stranger.
    #[test]
    fn a_job_is_only_ours_when_all_three_agree() {
        let d = dir("attach");
        let mine = record_with_claim(&d, "s", "job-mine", "secret-one", me());
        assert_eq!(attach(&d, &mine), Attachment::Running);

        // The claim's token is not the one the record was minted with.
        let mut forged = record_with_claim(&d, "s", "job-forged", "secret-two", me());
        forged.token_hash = hash("a different secret");
        crate::job_record::save(&d, &forged).unwrap();
        assert_eq!(attach(&d, &forged), Attachment::Foreign, "a forged claim was adopted");

        // The pid is alive but was not the one that claimed the job.
        let reused = record_with_claim(
            &d,
            "s",
            "job-reused",
            "secret-three",
            ProcessIdentity { pid: std::process::id(), created: 1 },
        );
        assert_eq!(attach(&d, &reused), Attachment::Foreign, "a reused pid was adopted");

        // No claim at all: nobody is running it.
        let mut orphan = JobRecord::started("job-orphan", "s", "sleep", me());
        orphan.token_hash = hash("secret-four");
        // Old enough that the supervisor's start-up grace has passed.
        orphan.started_at_ms = 1;
        crate::job_record::save(&d, &orphan).unwrap();
        assert_eq!(attach(&d, &orphan), Attachment::Interrupted);

        // Just started, supervisor alive, claim not written yet: still running.
        let mut young = JobRecord::started("job-young", "s", "sleep", me());
        young.token_hash = hash("secret-five");
        crate::job_record::save(&d, &young).unwrap();
        assert_eq!(attach(&d, &young), Attachment::Running);

        // An ending is final, whatever the claim says.
        let mut ended = mine.clone();
        ended.state = JobState::Completed;
        crate::job_record::save(&d, &ended).unwrap();
        assert_eq!(attach(&d, &ended), Attachment::Ended);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// The secret is handed over on stdin, never on the command line.
    #[test]
    fn token_not_in_cmdline() {
        let src = include_str!("worker.rs");
        let start = src.find("fn start_inner").unwrap();
        let body = &src[start..src[start..].find("fn spawn_detached").unwrap() + start];
        assert!(!body.contains("\"--token\""), "the token must not be an argument");
        assert!(body.contains("Stdio::piped()"));
    }

    /// Both streams land in the file; neither overwrites the other.
    #[test]
    fn stdout_stderr_not_overwritten() {
        let d = dir("both");
        let owner = "s";
        let id = "job-1-both0001";
        let record = JobRecord::started(id, owner, "x", ProcessIdentity::default());
        crate::job_record::save(&d, &record).unwrap();
        let cmd = if cfg!(windows) {
            "echo out-line& echo err-line 1>&2"
        } else {
            "echo out-line; echo err-line >&2"
        };
        supervise(&d, id, owner, "t", cmd).unwrap();
        let text = std::fs::read_to_string(output_path(&d, id)).unwrap();
        assert!(text.contains("out-line"), "{text:?}");
        assert!(text.contains("err-line"), "{text:?}");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A claim that cannot be written means nothing was started, and the
    /// record says failed rather than being left to read as interrupted.
    #[test]
    fn an_unwritable_claim_fails_the_job_before_it_starts() {
        let d = dir("noclaim");
        let owner = "s";
        let id = "job-3-noclaim1";
        let record = JobRecord::started(id, owner, "x", ProcessIdentity::default());
        crate::job_record::save(&d, &record).unwrap();
        // A directory where the claim file goes makes the write fail.
        std::fs::create_dir_all(claim_path(&d, id)).unwrap();
        let cmd = if cfg!(windows) { "echo ran> ran.txt" } else { "echo ran > ran.txt" };
        assert!(supervise(&d, id, owner, "t", cmd).is_err());
        let after = find(&d, owner, id).unwrap();
        assert_eq!(after.state, JobState::Failed);
        assert!(after.note.contains("claim"), "{}", after.note);
        assert!(!output_path(&d, id).exists(), "the job must not have started");
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A supervisor that cannot be started leaves a failed record, not one
    /// that reads as started forever.
    #[test]
    fn a_supervisor_that_cannot_start_fails_the_record() {
        let d = dir("nospawn");
        let missing = d.join("no-such-supervisor-binary");
        let err = start(&d, &missing, "s", "echo hi", ("", "", "")).unwrap_err();
        assert!(format!("{err:?}").contains("could not be started"), "{err:?}");
        let records = crate::job_record::read_owner(&d, "s");
        assert_eq!(records.len(), 1, "{records:?}");
        assert_eq!(records[0].state, JobState::Failed);
        assert!(records[0].ended_at_ms.is_some());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A job cancelled before the supervisor wrote its claim stays cancelled.
    #[test]
    fn cancel_before_claim_stays_cancelled() {
        let d = dir("cancelfirst");
        let owner = "s";
        let id = "job-2-cancel01";
        let mut record = JobRecord::started(id, owner, "x", ProcessIdentity::default());
        record.state = JobState::Cancelled;
        record.ended_at_ms = Some(now_ms());
        crate::job_record::save(&d, &record).unwrap();
        let cmd = if cfg!(windows) { "ping -n 20 127.0.0.1 >NUL" } else { "sleep 20" };
        let t = std::time::Instant::now();
        let state = supervise(&d, id, owner, "t", cmd).unwrap();
        assert_eq!(state, JobState::Cancelled);
        assert!(t.elapsed().as_secs() < 10, "the work was not stopped");
        assert_eq!(find(&d, owner, id).unwrap().state, JobState::Cancelled);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// An ending judged from a record read before the supervisor wrote the
    /// real one must not replace it (Jozkah/jan#169).
    #[test]
    fn a_stale_ending_does_not_overwrite_the_supervisors() {
        let d = dir("stale-ending");
        let mut stale = JobRecord::started("job-race", "s", "sleep", me());
        stale.token_hash = hash("t");
        crate::job_record::save(&d, &stale).unwrap();

        // The supervisor finishes in the gap and records the real outcome.
        let mut done = find(&d, "s", "job-race").unwrap();
        done.state = JobState::Completed;
        done.exit_code = Some(0);
        crate::job_record::save(&d, &done).unwrap();

        // Cancel/reconcile then write the ending they decided from `stale`.
        stale.state = JobState::Interrupted;
        let kept = crate::job_record::save_ending(&d, &stale).unwrap();
        assert_eq!(kept.map(|r| r.state), Some(JobState::Completed));
        let stored = find(&d, "s", "job-race").unwrap();
        assert_eq!(stored.state, JobState::Completed);
        assert_eq!(stored.exit_code, Some(0));

        // An unended record is still written.
        let mut other = JobRecord::started("job-open", "s", "sleep", me());
        crate::job_record::save(&d, &other).unwrap();
        other.state = JobState::Cancelled;
        assert!(crate::job_record::save_ending(&d, &other).unwrap().is_none());
        assert_eq!(find(&d, "s", "job-open").unwrap().state, JobState::Cancelled);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// Reconciling settles what nobody is running, and leaves alone what
    /// somebody is.
    #[test]
    fn reconciling_leaves_a_live_job_alone() {
        let d = dir("reconcile");
        record_with_claim(&d, "s", "job-live", "t1", me());
        let mut gone = JobRecord::started("job-gone", "s", "sleep", ProcessIdentity { pid: u32::MAX - 2, created: 9 });
        gone.token_hash = hash("t2");
        crate::job_record::save(&d, &gone).unwrap();

        let changed = reconcile(&d, "s");
        assert_eq!(changed.len(), 1, "{changed:?}");
        assert_eq!(changed[0].id, "job-gone");
        assert_eq!(changed[0].state, JobState::Interrupted);
        assert_eq!(changed[0].identity.pid, 0, "a settled job kept a pid");
        assert_eq!(
            find(&d, "s", "job-live").unwrap().state,
            JobState::Running,
            "a live job was written off"
        );
        // Twice changes nothing more.
        assert!(reconcile(&d, "s").is_empty());
        let _ = std::fs::remove_dir_all(&d);
    }

    /// A job of another conversation is not found, and nothing is signalled
    /// for it.
    #[test]
    fn another_conversations_job_is_not_cancellable() {
        let d = dir("owner");
        record_with_claim(&d, "mine", "job-1", "t", me());
        let refusal = cancel(&d, "theirs", "job-1").expect_err("must refuse");
        assert_eq!(refusal.kind(), ErrorKind::NotFound);
        assert_eq!(find(&d, "mine", "job-1").unwrap().state, JobState::Running);
        // And the output of a job that is not theirs is not readable either.
        assert_eq!(
            output(&d, "theirs", "job-1", 1024).unwrap_err().kind(),
            ErrorKind::NotFound
        );
        let _ = std::fs::remove_dir_all(&d);
    }

    /// AH-101: a job started from arguments runs this program with exactly
    /// those arguments -- never through a shell, so a shell metacharacter in
    /// an argument is data. Run here with the test binary's own `--list`, which
    /// prints matching test names and runs nothing.
    #[test]
    fn an_argv_job_runs_this_program_with_its_arguments_and_no_shell() {
        let d = dir("argv");
        let owner = "8c874013-e5ff-4005-beb5-86ea2ec185e7";
        for (id, filter, expect_listed) in [
            ("job-1-argvok01", "worker::tests::an_argv_job_runs_this_program_with_its_arguments_and_no_shell", true),
            ("job-2-argvsh02", "nothing & echo pwned-by-a-shell", false),
        ] {
            let token = format!("secret-{id}");
            let mut record = JobRecord::started(id, owner, "argv", ProcessIdentity::default());
            record.token_hash = hash(&token);
            record.kind = "subagent".to_string();
            crate::job_record::save(&d, &record).unwrap();
            let argv = serde_json::to_string(&["--list", "--exact", filter]).unwrap();
            let state = supervise_argv(&d, id, owner, &token, &argv).unwrap();
            assert_eq!(state, JobState::Completed, "{filter}");
            let out = output(&d, owner, id, 64 * 1024).unwrap();
            assert_eq!(out.contains(": test"), expect_listed, "{filter}: {out}");
            assert!(!out.contains("pwned-by-a-shell"), "an argument was run by a shell: {out}");
            let ended = find(&d, owner, id).unwrap();
            assert_eq!(ended.kind, "subagent", "the kind survives the supervisor's writes");
        }
        // Arguments that are not a JSON list are refused before anything runs.
        let mut record = JobRecord::started("job-3-argvbad3", owner, "argv", ProcessIdentity::default());
        record.token_hash = hash("t");
        crate::job_record::save(&d, &record).unwrap();
        let refused = supervise_argv(&d, "job-3-argvbad3", owner, "t", "echo pwned").unwrap_err();
        assert_eq!(refused.kind(), ErrorKind::InvalidInput);
        let _ = std::fs::remove_dir_all(&d);
    }

    /// The desktop app has no console. Starting a job from it must not put a
    /// console window on screen: not for the supervisor, not for the `where`
    /// probes that find a shell, and not for the shell that runs the job.
    /// Watched on the real desktop, from a console-less copy of this binary,
    /// which is the app's situation.
    #[cfg(windows)]
    #[test]
    fn a_supervised_job_opens_no_console_window() {
        use jan_process::console_watch::{headless_case, Expect};
        let name = std::thread::current().name().unwrap().to_string();
        headless_case(
            &name,
            || {
                let d = dir("nowindow");
                let owner = "8c874013-e5ff-4005-beb5-86ea2ec185e7";
                let id = "job-1-nowindow";
                let mut record = JobRecord::started(id, owner, "ping", ProcessIdentity::default());
                record.token_hash = hash("t");
                crate::job_record::save(&d, &record).unwrap();
                // Long enough for the watcher to catch a window that lives as
                // long as the job's shell does.
                let state = supervise(&d, id, owner, "t", "ping -n 2 127.0.0.1 >NUL").unwrap();
                assert_eq!(state, JobState::Completed);
                let _ = std::fs::remove_dir_all(&d);
            },
            Expect::NoWindow,
        );
    }

    /// The other half of a job's start: the app spawning the supervisor. This
    /// binary stands in for it (it accepts the arguments and exits), and the
    /// point is that the spawn itself shows nothing.
    #[cfg(windows)]
    #[test]
    fn starting_the_supervisor_opens_no_console_window() {
        use jan_process::console_watch::{headless_case, Expect};
        let name = std::thread::current().name().unwrap().to_string();
        headless_case(
            &name,
            || {
                let d = dir("startnowindow");
                let owner = "8c874013-e5ff-4005-beb5-86ea2ec185e7";
                let me = std::env::current_exe().unwrap();
                let record = start(&d, &me, owner, "ping -n 2 127.0.0.1 >NUL", ("", "", "")).unwrap();
                assert!(record.identity.pid != 0, "the supervisor was started");
                // Wait for the stand-in supervisor to exit so the watcher saw
                // its whole life.
                let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
                while crate::job_record::creation_time_of(record.identity.pid).is_some()
                    && std::time::Instant::now() < deadline
                {
                    std::thread::sleep(std::time::Duration::from_millis(20));
                }
                let _ = std::fs::remove_dir_all(&d);
            },
            Expect::NoWindow,
        );
    }

    /// The CLI's current name is found beside the app and under the bundle's
    /// `resources/bin`; the old name still works, and never shadows the new.
    #[test]
    fn the_supervisor_is_the_flint_cli_beside_the_app_or_in_the_bundle() {
        let exe = std::env::current_exe().unwrap();
        let dir = exe.parent().unwrap();
        let (new_name, old_name) = if cfg!(windows) { ("flint.exe", "jan.exe") } else { ("flint", "jan") };
        let beside_new = dir.join(new_name);
        let beside_old = dir.join(old_name);
        let bundled = dir.join("resources").join("bin").join(new_name);
        let clean = || {
            let _ = std::fs::remove_file(&beside_new);
            let _ = std::fs::remove_file(&beside_old);
            let _ = std::fs::remove_file(&bundled);
        };
        clean();
        // Nothing there: named, with every place that was looked at.
        // (Without PATH, which on a Linux machine may hold an installed CLI.)
        let err = supervisor_binary_for(&exe, None).unwrap_err();
        assert_eq!(err.kind(), ErrorKind::ToolUnavailable);
        assert!(err.to_string().contains(new_name), "{err}");
        // The bundle location is enough.
        std::fs::create_dir_all(bundled.parent().unwrap()).unwrap();
        std::fs::write(&bundled, b"").unwrap();
        assert_eq!(supervisor_binary().unwrap(), bundled);
        // The old name beside the app is found when nothing newer is.
        std::fs::remove_file(&bundled).unwrap();
        std::fs::write(&beside_old, b"").unwrap();
        assert_eq!(supervisor_binary().unwrap(), beside_old);
        // The new name beside the app wins over the old one.
        std::fs::write(&beside_new, b"").unwrap();
        assert_eq!(supervisor_binary().unwrap(), beside_new);
        clean();
    }

    /// The Linux packages put the app in `usr/bin` and its resources in
    /// `usr/lib/Flint`, and macOS in `Contents/MacOS` and
    /// `Contents/Resources`: the CLI is found in both. A PATH, when given, is
    /// searched only after every bundle location.
    #[test]
    fn the_supervisor_is_found_in_the_linux_and_macos_bundles_and_then_on_path() {
        let root = dir("supervisor-layouts");
        let name = if cfg!(windows) { "flint.exe" } else { "flint" };
        let place = |p: &Path| {
            std::fs::create_dir_all(p.parent().unwrap()).unwrap();
            std::fs::write(p, b"").unwrap();
            p.to_path_buf()
        };

        let app = root.join("usr").join("bin").join("Flint-Desktop");
        let linux = place(&root.join("usr").join("lib").join("Flint").join("resources").join("bin").join(name));
        assert_eq!(supervisor_binary_for(&app, None).unwrap(), linux);

        let mac_app = root.join("Flint.app").join("Contents").join("MacOS").join("Flint-Desktop");
        let mac = place(&root.join("Flint.app").join("Contents").join("Resources").join("resources").join("bin").join(name));
        assert_eq!(supervisor_binary_for(&mac_app, None).unwrap(), mac);

        let source_app = root.join("target").join("release").join("Flint-Desktop");
        let on_path = place(&root.join("home").join(".local").join("bin").join(name));
        let path = std::env::join_paths([root.join("empty"), on_path.parent().unwrap().to_path_buf()]).unwrap();
        // Without a PATH nothing is found, and the error says where it looked.
        let err = supervisor_binary_for(&source_app, None).unwrap_err();
        assert!(err.to_string().contains("lib"), "{err}");
        assert_eq!(supervisor_binary_for(&source_app, Some(&path)).unwrap(), on_path);
        // A bundled copy wins over one on PATH.
        assert_eq!(supervisor_binary_for(&app, Some(&path)).unwrap(), linux);
        let _ = std::fs::remove_dir_all(&root);
    }

    /// The secret never leaves the claim: not in the record, not in a listing.
    #[test]
    fn the_token_is_not_in_anything_that_is_listed() {
        let d = dir("secret");
        record_with_claim(&d, "s", "job-1", "the-actual-secret", me());
        let listed = crate::job_record::read_owner(&d, "s");
        let json = serde_json::to_string(&listed).unwrap();
        assert!(
            !json.contains("the-actual-secret"),
            "the token is in what a listing returns: {json}"
        );
        assert!(json.contains("tokenHash") || !json.contains("token"), "{json}");
        let _ = std::fs::remove_dir_all(&d);
    }
}
