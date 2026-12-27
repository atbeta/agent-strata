// Release builds are GUI programs. Without this, Windows opens a console
// beside the window and keeps it until the process exits.
#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

// Agent Strata desktop shell.
//
// Spawns the strata service next to the webview. A release build uses the
// bundled sidecar. `tauri dev` still runs the TypeScript entry with bun.
// Embedded `opencode serve` is supervised only when this shell owns the
// service and the mode is embed; otherwise the service attaches to a
// pre-set STRATA_OPENCODE_URL, or the UI connects later.
//
// `App::run` ends in `process::exit`, which does not run destructors, so
// `Drop` never reaps these children. They are stopped on `RunEvent::Exit`,
// and that wait returns only once the process groups are gone.

mod brand;
mod chrome_extension;
mod embed;
mod plugin_install;

use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::{Path, PathBuf};
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

use embed::{
    child_env, cleanup_stale_opencode, cleanup_stale_service, command_for, detect_runtime,
    health_probe, plan_with_port, previous_port, random_password, read_api_version, read_mode,
    reap_opencode_on_port, resolve_bin, resolve_mode, serve_args, service_env,
    spawn_retrying_busy, supervise, write_pid, write_pid_plain, write_runtime, write_status,
    write_status_with_generation,
    Attention, OpencodeApiVersion, OpencodeMode, OpencodePlan, OpencodeState, Probe, Spawned,
    AUTH_PROMPT,
    AUTH_REFUSED,
};

use std::thread::JoinHandle;

use tauri::{Emitter, Manager};

struct Sidecars {
    shutdown: Arc<AtomicBool>,
    /// Set by the doctor's restart button; the supervisor treats it as a
    /// request to kill the current child and converge again on the same plan.
    restart: Arc<AtomicBool>,
    /// First caller reaps. Exit and Drop can both arrive; the second finds nothing to stop.
    stopped: AtomicBool,
    /// One start at a time. Retry and the first launch share the same path.
    starting: AtomicBool,
    opencode: Arc<Mutex<Option<Child>>>,
    /// The current child's stdin while it sits at a domain login prompt. The
    /// login command answers through it; the kill path drops it with the child.
    login: Arc<Mutex<Option<LoginPipe>>>,
    service: Mutex<Option<Child>>,
    supervise: Mutex<Option<JoinHandle<()>>>,
    /// The live supervisor's connection plan. A service retry reuses it rather
    /// than starting another server or reconstructing credentials from status.
    opencode_plan: Mutex<Option<OpencodePlan>>,
    /// The handshake a globally loaded plugin reads to find this service. Removed
    /// on a clean exit so a plugin cannot hand work to a process that is gone.
    /// The path a plugin reads. The file itself is written only once the service
    /// is actually up; the path has to be settable from a later retry, which is
    /// why it sits behind a lock.
    handshake: Mutex<PathBuf>,
    /// Kept for an on-demand start: switching to embed mid-run asks for a
    /// supervisor that launch never built.
    data: PathBuf,
    log: Option<Log>,
    /// The port the service listens on; an embedded server's plan needs it so
    /// its plugin can find the service.
    service_port: u16,
    /// The capability token every request to the service has to present.
    ///
    /// The shell generates it once per launch and hands it to the service, to
    /// the embedded server's plugin, and to the page. A service without one
    /// asks for nothing, which is what a service started by hand gets.
    api_token: String,
}

impl Sidecars {
    fn empty() -> Self {
        Self {
            shutdown: Arc::new(AtomicBool::new(false)),
            restart: Arc::new(AtomicBool::new(false)),
            stopped: AtomicBool::new(false),
            starting: AtomicBool::new(false),
            opencode: Arc::new(Mutex::new(None)),
            login: Arc::new(Mutex::new(None)),
            service: Mutex::new(None),
            supervise: Mutex::new(None),
            opencode_plan: Mutex::new(None),
            handshake: Mutex::new(PathBuf::new()),
            data: data_dir(),
            log: None,
            service_port: 7700,
            api_token: String::new(),
        }
    }

    fn opencode_service_env(&self) -> Option<Vec<(String, String)>> {
        self.opencode_plan
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(service_env)
    }

    /// Stop opencode and the service, and wait until their process groups are gone.
    ///
    /// The supervise thread is joined in between the two opencode reaps so it
    /// cannot start a replacement after the first one was taken.
    fn shutdown(&self) {
        if self.stopped.swap(true, Ordering::SeqCst) {
            return;
        }
        self.shutdown.store(true, Ordering::SeqCst);
        self.reap_opencode();
        if let Some(handle) = self
            .supervise
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            let (tx, rx) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                let _ = handle.join();
                let _ = tx.send(());
            });
            let _ = rx.recv_timeout(Duration::from_secs(2));
        }
        self.reap_opencode();
        if let Some(mut child) = self
            .service
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            reap(&mut child);
        }
        // Last, and only after the service is gone: a handshake that outlived
        // its service would make every OpenCode on the machine probe a dead
        // port before falling back.
        let handshake = self
            .handshake
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone();
        if !handshake.as_os_str().is_empty() {
            let _ = fs::remove_file(&handshake);
        }
    }

    /// Ask the supervisor to replace the running embedded server — or stand a
    /// supervisor up when none is alive. Launching in external mode never made
    /// one, and a supervisor that kept failing has already exited; in both
    /// cases the settings page's start button has nothing to signal, so this
    /// builds the thread it needs instead of reporting the launch as final.
    fn request_restart(&self) -> Result<(), String> {
        let mut supervise = self.supervise.lock().unwrap_or_else(|e| e.into_inner());
        if let Some(handle) = supervise.as_ref() {
            if !handle.is_finished() {
                self.restart.store(true, Ordering::SeqCst);
                return Ok(());
            }
        }
        // The file is the choice: a mode picked after launch counts, the mode
        // the launch happened to read does not decide on its own.
        if read_mode(&self.data.join("desktop.json")) != OpencodeMode::Embed {
            return Err("the embedded OpenCode server is not the selected mode".into());
        }
        let Some(log) = self.log.clone() else {
            return Err("the embedded OpenCode server is not being supervised".into());
        };
        let spawned = spawn_opencode_supervisor(
            &self.data,
            &log,
            self.service_port,
            &self.api_token,
            self.shutdown.clone(),
            self.restart.clone(),
            self.opencode.clone(),
            self.login.clone(),
        );
        match spawned {
            Some((handle, plan)) => {
                *self.opencode_plan.lock().unwrap_or_else(|e| e.into_inner()) = Some(plan);
                *supervise = Some(handle);
                Ok(())
            }
            None => Err("could not start the embedded OpenCode server".into()),
        }
    }

    fn reap_opencode(&self) {
        if let Some(mut child) = self
            .opencode
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            reap(&mut child);
        }
    }

    /// Stop the service child, even when it has not exited.
    ///
    /// `bring_up` leaves a live child alone, which is right for a retry of a
    /// launch that never got a process. It is wrong for a child that is stuck:
    /// the process is alive, the port is taken, and nothing the page asks is
    /// ever answered. The watchdog is the caller, and it has already decided
    /// the child is not coming back.
    fn stop_service(&self) {
        if let Some(mut child) = self
            .service
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .take()
        {
            reap(&mut child);
        }
    }
}

impl Drop for Sidecars {
    fn drop(&mut self) {
        self.shutdown();
    }
}

fn repo_root() -> PathBuf {
    let manifest = PathBuf::from(env!("CARGO_MANIFEST_DIR"));
    fs::canonicalize(manifest.join("../../..")).unwrap_or(manifest.join("../../.."))
}

fn home_dir() -> PathBuf {
    // On Windows, Bun/Node `os.homedir()` and WebView/profile redirection use
    // `USERPROFILE` rather than `HOME` (which Git Bash or stale shell profiles
    // may still point at C:\Users\... after moving a profile to D:).
    let keys = if cfg!(windows) {
        ["USERPROFILE", "HOME"]
    } else {
        ["HOME", "USERPROFILE"]
    };
    for key in keys {
        if let Ok(value) = std::env::var(key) {
            if !value.is_empty() {
                return PathBuf::from(value);
            }
        }
    }
    PathBuf::from(".")
}

fn log_startup_env(log: &Log, data_dir: &Path, opencode_config_dir: Option<&Path>) {
    let mut parts = vec![
        format!("data_dir={}", data_dir.display()),
        format!(
            "opencode_config_dir={}",
            opencode_config_dir
                .map(|p| p.display().to_string())
                .unwrap_or_else(|| "<none>".into())
        ),
    ];
    for (label, key) in [
        ("localappdata", "LOCALAPPDATA"),
        ("xdg_config_home", "XDG_CONFIG_HOME"),
        ("opencode_config_dir_env", "OPENCODE_CONFIG_DIR"),
    ] {
        if let Ok(val) = std::env::var(key) {
            if !val.is_empty() {
                parts.push(format!("{label}={val}"));
            }
        }
    }
    log_note(log, &format!("env summary: {}", parts.join(", ")));

    let home = std::env::var("HOME").ok().filter(|v| !v.is_empty());
    let userprofile = std::env::var("USERPROFILE").ok().filter(|v| !v.is_empty());
    if let (Some(h), Some(up)) = (home, userprofile) {
        let same = if cfg!(windows) {
            h.eq_ignore_ascii_case(&up)
        } else {
            h == up
        };
        if !same {
            log_note(
                log,
                &format!(
                    "env notice: HOME ({h}) differs from USERPROFILE ({up}); using {}",
                    home_dir().display()
                ),
            );
        }
    }
}

fn which(name: &str) -> Option<PathBuf> {
    let names: Vec<String> = if cfg!(windows) {
        vec![name.to_string(), format!("{name}.exe")]
    } else {
        vec![name.to_string()]
    };
    if let Some(path) = std::env::var_os("PATH") {
        for dir in std::env::split_paths(&path) {
            for name in &names {
                let candidate = dir.join(name);
                if candidate.is_file() {
                    return Some(candidate);
                }
            }
        }
    }
    let home = home_dir();
    for name in &names {
        for fallback in [
            PathBuf::from(format!("/opt/homebrew/bin/{name}")),
            PathBuf::from(format!("/usr/local/bin/{name}")),
            home.join(".bun").join("bin").join(name),
        ] {
            if fallback.is_file() {
                return Some(fallback);
            }
        }
    }
    None
}

fn data_dir() -> PathBuf {
    // The folder is the brand's, not a constant: a white-label build keeps its
    // database, its token and its pid table somewhere of its own, so one
    // machine can hold both a company build and the upstream one without the
    // two reading each other's sessions.
    let dir = home_dir().join(brand::get().data_dir);
    let _ = fs::create_dir_all(&dir);
    dir
}

fn port_open(port: u16) -> bool {
    let Ok(addr) = format!("127.0.0.1:{port}").parse::<SocketAddr>() else {
        return false;
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok()
}

/// Whether the service is answering on this port, not merely bound to it.
///
/// `spawn` returning `Ok` means a process was created, which is not the same
/// claim: a service whose port is already taken prints `EADDRINUSE` on stderr
/// and exits, and the handle it left behind looks exactly like a healthy one.
/// Everything downstream trusted that handle — the handshake was written for a
/// port nobody was listening on, and the page retried a read that could never
/// succeed, with nothing on screen to say why.
fn service_healthy(port: u16) -> bool {
    let Ok(addr) = format!("127.0.0.1:{port}").parse::<SocketAddr>() else {
        return false;
    };
    let Ok(mut stream) = TcpStream::connect_timeout(&addr, Duration::from_millis(300)) else {
        return false;
    };
    if stream
        .set_read_timeout(Some(Duration::from_millis(500)))
        .is_err()
    {
        return false;
    }
    // `/health` is the one route that asks for no token, by design: a probe
    // has to be able to ask before it knows anything else.
    let request =
        format!("GET /health HTTP/1.1\r\nHost: 127.0.0.1:{port}\r\nConnection: close\r\n\r\n");
    if stream.write_all(request.as_bytes()).is_err() {
        return false;
    }
    let _ = stream.flush();
    let mut buf = [0u8; 256];
    let Ok(n) = stream.read(&mut buf) else {
        return false;
    };
    if n == 0 {
        return false;
    }
    String::from_utf8_lossy(&buf[..n])
        .lines()
        .next()
        .unwrap_or("")
        .contains(" 200 ")
}

/// Wait for the service to answer, or give up.
///
/// The first startup after an upgrade from a schema-unversioned store runs a
/// full-database `VACUUM INTO` plus an integrity check before migrations. On a
/// large store or slow disk that can take well over 30 seconds, and killing the
/// child mid-snapshot would leave an incomplete temp file and restart the whole
/// snapshot on the next launch. A sidecar that fails or exits on its own still
/// fails immediately via `try_wait`, so this longer ceiling only lets live work
/// finish instead of cutting it short.
const SERVICE_READY_TIMEOUT: Duration = Duration::from_secs(180);

fn wait_service_ready(
    child: &mut Child,
    port: u16,
    deadline: Duration,
    shutdown: &AtomicBool,
) -> bool {
    let start = Instant::now();
    loop {
        if shutdown.load(Ordering::SeqCst) {
            return false;
        }
        if service_healthy(port) {
            return true;
        }
        if child.try_wait().ok().flatten().is_some() {
            return false;
        }
        if start.elapsed() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Read the service's own crash note when it was written by the attempt that
/// just exited (checked against `since` with 1s slack for coarse mtimes).
fn recent_service_crash_detail(
    data: &Path,
    db: &str,
    since: std::time::SystemTime,
) -> Option<String> {
    let db_dir = Path::new(db).parent().unwrap_or(data);
    let path = db_dir.join("service-crash.json");
    let modified = fs::metadata(&path).ok()?.modified().ok()?;
    let floor = since.checked_sub(Duration::from_secs(1)).unwrap_or(since);
    if modified < floor {
        return None;
    }
    let text = fs::read_to_string(&path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    let detail = value.get("detail")?.as_str()?.trim();
    if detail.is_empty() {
        return None;
    }
    Some(detail.chars().take(500).collect())
}

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

/// Rotate `service.log` to `service.log.1` when it reaches `max_bytes`.
/// Keeps at most two files (`.log` and `.log.1`). Errors are ignored so a
/// rotation glitch never blocks startup.
fn rotate_log(path: &Path, max_bytes: u64) {
    let Ok(meta) = fs::metadata(path) else { return };
    if meta.len() < max_bytes {
        return;
    }
    let mut rotated = path.as_os_str().to_os_string();
    rotated.push(".1");
    let backup = PathBuf::from(rotated);
    let _ = fs::remove_file(&backup);
    let _ = fs::rename(path, &backup);
}

fn open_log(path: &Path) -> Option<File> {
    rotate_log(path, MAX_LOG_BYTES);
    OpenOptions::new().create(true).append(true).open(path).ok()
}

/// Append a structured shell-side error into `diagnostics/shell-errors.jsonl`.
/// The local service ingests and clears this file at startup so shell failures
/// join the same aggregated error record as service and UI errors.
fn record_shell_error(data: &Path, code: &str, message: &str, kind: &str) {
    let dir = data.join("diagnostics");
    if fs::create_dir_all(&dir).is_err() {
        return;
    }
    let path = dir.join("shell-errors.jsonl");
    let at = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0);
    let line = serde_json::json!({
        "code": code,
        "message": message,
        "kind": kind,
        "at": at,
    });
    if let Ok(mut file) = OpenOptions::new().create(true).append(true).open(path) {
        let _ = writeln!(file, "{line}");
    }
}

fn safe_backup_name(name: &str) -> bool {
    !name.is_empty()
        && name.ends_with(".db")
        && name != "."
        && name != ".."
        && !name.contains('/')
        && !name.contains('\\')
        && !name.contains('\0')
}

/// Replace `events.db` (and its WAL/SHM companions) with `backups/<name>`,
/// setting the current files aside as `*.broken-<stamp>` and rolling back if
/// the copy fails so no data is ever lost.
fn restore_backup_files_to_db<F>(
    data: &Path,
    db_path: &Path,
    name: &str,
    stamp: &str,
    copy_fn: F,
) -> Result<String, String>
where
    F: FnOnce(&Path, &Path) -> std::io::Result<u64>,
{
    if !safe_backup_name(name) {
        return Err("invalid backup name".into());
    }
    let db_dir = db_path.parent().unwrap_or(data);
    let backup_path = db_dir.join("backups").join(name);
    if !backup_path.is_file() {
        return Err("backup file not found".into());
    }
    let db_name = db_path
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("events.db");
    let moved_name = format!("{db_name}.broken-{stamp}");

    let pairs: Vec<(PathBuf, PathBuf)> = [
        (db_name.to_string(), format!("{db_name}.broken-{stamp}")),
        (
            format!("{db_name}-wal"),
            format!("{db_name}-wal.broken-{stamp}"),
        ),
        (
            format!("{db_name}-shm"),
            format!("{db_name}-shm.broken-{stamp}"),
        ),
    ]
    .into_iter()
    .map(|(src, dst)| (db_dir.join(src), db_dir.join(dst)))
    .collect();

    let mut moved: Vec<(PathBuf, PathBuf)> = Vec::new();
    for (src, dst) in &pairs {
        if src.exists() {
            if let Err(e) = fs::rename(src, dst) {
                for (orig, aside) in moved.iter().rev() {
                    let _ = fs::rename(aside, orig);
                }
                return Err(format!("could not move {} aside: {e}", src.display()));
            }
            moved.push((src.clone(), dst.clone()));
        }
    }

    if let Err(e) = copy_fn(&backup_path, db_path) {
        let _ = fs::remove_file(db_path);
        for (orig, aside) in moved.iter().rev() {
            let _ = fs::rename(aside, orig);
        }
        return Err(format!("could not copy backup into place: {e}"));
    }

    // Keep at most 3 `.broken-*` snapshots so repeated restores never exhaust disk.
    let prefix = format!("{db_name}.broken-");
    if let Ok(entries) = fs::read_dir(db_dir) {
        let mut stamps: Vec<String> = entries
            .flatten()
            .filter_map(|entry| {
                let fname = entry.file_name().to_str()?.to_string();
                fname.strip_prefix(&prefix).map(|s| s.to_string())
            })
            .collect();
        stamps.sort();
        if stamps.len() > 3 {
            for old in &stamps[..stamps.len() - 3] {
                for suffix in ["", "-wal", "-shm"] {
                    let _ = fs::remove_file(db_dir.join(format!("{db_name}{suffix}.broken-{old}")));
                }
            }
        }
    }

    Ok(moved_name)
}

fn restore_backup_files_with<F>(
    data: &Path,
    name: &str,
    stamp: &str,
    copy_fn: F,
) -> Result<String, String>
where
    F: FnOnce(&Path, &Path) -> std::io::Result<u64>,
{
    restore_backup_files_to_db(data, &data.join("events.db"), name, stamp, copy_fn)
}

#[allow(dead_code)]
fn restore_backup_files(data: &Path, name: &str, stamp: &str) -> Result<String, String> {
    restore_backup_files_with(data, name, stamp, |src, dst| fs::copy(src, dst))
}

/// Keep a file to its owner.
///
/// The handshake carries the capability token, and the token file carries
/// nothing else. A mode that lets another account read them is a secret on
/// disk, so the mode is set after the write rather than left to the umask.
#[cfg(unix)]
fn owner_only(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

/// Windows has no unix mode to set; the file inherits the directory's ACL.
#[cfg(not(unix))]
fn owner_only(_path: &Path) {}

type Log = Arc<Mutex<File>>;

/// One line, one timestamp, one lock. Child stdout and stderr both come
/// through here, so a log line cannot be split by the other stream.
fn log_line(log: &Log, line: &str) {
    let stamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    if let Ok(mut file) = log.lock() {
        let _ = writeln!(file, "{stamp} | {line}");
    }
}

fn log_note(log: &Log, line: &str) {
    log_line(log, line);
}

fn pipe_to_log<R: Read + Send + 'static>(reader: R, log: Log) {
    std::thread::spawn(move || {
        for line in BufReader::new(reader).lines() {
            match line {
                Ok(line) => log_line(&log, &line),
                Err(_) => break,
            }
        }
    });
}

/// Watches a child's raw stdout/stderr before the log sees it. Chunks arrive
/// unsplit — a prompt that never ends in a newline still reaches the watcher.
type Scan = Arc<dyn Fn(&[u8]) + Send + Sync>;

/// A stdin kept open for the fork's login prompt, plus the stage the output
/// scanner reports into. Answering the prompt writes to `stdin` and drops
/// `stage` back to 1 so a previous refusal clears while it is checked.
/// `prompts` counts how many prompt markers the child has printed — the fork
/// asks twice, so the account line and the password line can be staged. It is
/// wider than `stage` on purpose: `stage` holds a state, this one counts, and a
/// counter that wraps would make `answer_login` wait for a marker it has
/// already passed.
struct LoginPipe {
    stdin: ChildStdin,
    stage: Arc<AtomicU8>,
    prompts: Arc<AtomicU32>,
    /// Whether the prompt is drawn by a TUI rather than read line by line.
    ///
    /// It decides what "Enter" is. A TUI puts the terminal in raw mode, where
    /// the submit key is a bare CR; a line prompt reads a line and wants LF. A
    /// TUI handed LF shows the typed text and then sits there — which reads as
    /// "the login button does nothing".
    tui: Arc<AtomicBool>,
}

/// Report prompt markers into `stage`: 1 while parked, 2 once a refusal is
/// seen. The refusal is sticky — a re-prompt after it does not clear the error
/// on screen; only a fresh answer through `LoginPipe` does. `prompts` counts
/// each marker shown, so an answer knows when the password prompt is really
/// on screen rather than written into a buffer the fork will flush.
// The shell always passes a slot, because it needs to see more than a login.
// This form exists for the tests that assert the login stages alone, and
// marking it test-only keeps the release build from carrying a second entry
// point nobody calls.
#[cfg(test)]
fn auth_scan(stage: Arc<AtomicU8>, prompts: Arc<AtomicU32>, tui: Arc<AtomicBool>) -> Scan {
    // Nothing reads the slot in this form; it exists so the login-only callers
    // keep working unchanged.
    auth_scan_into(stage, prompts, tui, Arc::new(Mutex::new(None)))
}

/// The same scanner, also recording what the child is asking.
///
/// `stage` only distinguishes "login" from "login refused". That was the whole
/// vocabulary, so a build that started rejecting its own version — printing a
/// question and waiting for a keypress — reached neither branch and looked
/// exactly like a hang. The slot receives the classifier's answer, message and
/// all, and the supervisor holds on it instead of respawning.
fn auth_scan_into(
    stage: Arc<AtomicU8>,
    prompts: Arc<AtomicU32>,
    tui: Arc<AtomicBool>,
    attention: Arc<Mutex<Option<Attention>>>,
) -> Scan {
    let tail = Mutex::new(String::new());
    Arc::new(move |chunk: &[u8]| {
        // A redraw is the tell. A line prompt prints text and waits; a TUI
        // hides the cursor and repaints in place, which no line-oriented
        // prompt has a reason to do.
        if chunk.contains(&0x1b) {
            tui.store(true, Ordering::SeqCst);
        }
        let mut tail = tail.lock().unwrap_or_else(|e| e.into_inner());
        let hay = format!("{}{}", tail.as_str(), String::from_utf8_lossy(chunk));
        // Occurrences already counted live in the tail; only the growth is new.
        let seen = hay.matches(AUTH_PROMPT).count();
        let prior = tail.matches(AUTH_PROMPT).count();
        if seen > prior {
            prompts.fetch_add((seen - prior) as u32, Ordering::SeqCst);
        }
        if hay.contains(AUTH_REFUSED) {
            stage.store(2, Ordering::SeqCst);
        } else if hay.contains(AUTH_PROMPT) {
            let _ = stage.compare_exchange(0, 1, Ordering::SeqCst, Ordering::SeqCst);
        }
        // A question, if this build recognises one. Only recognised kinds are
        // recorded: a healthy server prints plenty and then falls quiet, and
        // treating that as "asking" would park a working process.
        if let Some(found) = embed::classify(&hay) {
            if let Ok(mut slot) = attention.lock() {
                *slot = Some(found);
            }
        }
        // Four kilobytes rather than 64 bytes: the tail is what a message is
        // cut from now, and one line of a vendor's sentence does not fit in 64.
        let keep = hay.len().min(4096);
        let mut cut = hay.len() - keep;
        while !hay.is_char_boundary(cut) {
            cut += 1;
        }
        *tail = hay[cut..].to_string();
    })
}

/// Log output line-wise like `pipe_to_log`, but hand every raw chunk to `scan`
/// first: a login prompt ends mid-line, so line buffering would hide it.
fn pipe_to_log_scanned<R: Read + Send + 'static>(mut reader: R, log: Log, scan: Scan) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut pending: Vec<u8> = Vec::new();
        // A TUI repaints in place and ends its lines with a bare CR, never an
        // LF. Splitting only on LF left everything a prompt drew sitting in
        // `pending` — which is why a second login attempt produced no log at
        // all: the output existed, it just never reached a line boundary.
        let flush = |pending: &mut Vec<u8>, upto: usize, log: &Log| {
            let mut line: Vec<u8> = pending.drain(..=upto).collect();
            while matches!(line.last(), Some(b'\n' | b'\r')) {
                line.pop();
            }
            // A CRLF boundary would otherwise leave an empty line per redraw.
            if !line.is_empty() {
                log_line(log, &String::from_utf8_lossy(&line));
            }
        };
        loop {
            match reader.read(&mut buf) {
                Ok(0) | Err(_) => break,
                Ok(n) => {
                    scan(&buf[..n]);
                    pending.extend_from_slice(&buf[..n]);
                    while let Some(pos) = pending.iter().position(|b| *b == b'\n' || *b == b'\r') {
                        flush(&mut pending, pos, &log);
                    }
                }
            }
        }
        if !pending.is_empty() {
            log_line(&log, &String::from_utf8_lossy(&pending));
        }
    });
}

fn spawn(
    bin: &Path,
    args: &[String],
    cwd: &Path,
    envs: &[(&str, String)],
    log: &Log,
) -> Option<Child> {
    spawn_with(bin, args, cwd, envs, log, false, None)
}

fn spawn_with(
    bin: &Path,
    args: &[String],
    cwd: &Path,
    envs: &[(&str, String)],
    log: &Log,
    stdin_piped: bool,
    scan: Option<Scan>,
) -> Option<Child> {
    let mut cmd = command_for(bin);
    cmd.args(args)
        .current_dir(cwd)
        .envs(envs.iter().map(|(k, v)| (*k, v.as_str())))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    if stdin_piped {
        cmd.stdin(Stdio::piped());
    }
    #[cfg(unix)]
    {
        use std::os::unix::process::CommandExt;
        // The child's pid becomes its group, so closing can signal the group
        // and take grandchildren (an ACP agent, a plugin) with it.
        cmd.process_group(0);
    }
    // The console is already hidden: the command comes from embed's
    // `command_for`, which starts every one of them without a window.
    match spawn_retrying_busy(&mut cmd) {
        Ok(mut child) => {
            if let Some(stdout) = child.stdout.take() {
                match &scan {
                    Some(scan) => pipe_to_log_scanned(stdout, log.clone(), scan.clone()),
                    None => pipe_to_log(stdout, log.clone()),
                }
            }
            if let Some(stderr) = child.stderr.take() {
                match &scan {
                    Some(scan) => pipe_to_log_scanned(stderr, log.clone(), scan.clone()),
                    None => pipe_to_log(stderr, log.clone()),
                }
            }
            Some(child)
        }
        Err(e) => {
            eprintln!("spawn {} failed: {e}", bin.display());
            log_note(log, &format!("spawn {} failed: {e}", bin.display()));
            None
        }
    }
}

/// The bundled service sits next to the executable. The build step copies it
/// there under this name; the target triple is only on the file in `binaries/`.
fn sidecar_bin() -> Option<PathBuf> {
    let exe = std::env::current_exe().ok()?;
    let dir = exe.parent()?;
    #[cfg(windows)]
    let path = dir.join("strata-service.exe");
    #[cfg(not(windows))]
    let path = dir.join("strata-service");
    if path.is_file() {
        Some(path)
    } else {
        None
    }
}

#[cfg(unix)]
fn kill_group(pid: u32) {
    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }
    unsafe {
        // Negative pid: every member of the group, not only the leader.
        kill(-(pid as i32), 9);
    }
}

/// Signal the child's process group and wait until the child itself is reaped.
fn reap(child: &mut Child) {
    #[cfg(unix)]
    kill_group(child.id());
    #[cfg(windows)]
    {
        // `Child::kill` terminates one process. The service spawns a dev server
        // per session, and those are grandchildren: killing the service alone
        // leaves them running with nothing that can stop them.
        //
        // The helper is a console program, so it lives in embed/process.rs,
        // which starts every command without a console window.
        embed::kill_tree(child.id());
    }
    let _ = child.wait();
}

struct PlannedOpencode {
    bin: PathBuf,
    api_version: OpencodeApiVersion,
    plan: OpencodePlan,
    status_path: PathBuf,
    pid_path: PathBuf,
}

/// Resolve the binary, clean up any stale embedded server, and pick the port
/// and credentials without spawning the child yet.
///
/// Planning ahead lets `bring_up_inner` hand `STRATA_OPENCODE_*` to the
/// service while deferring the actual `opencode serve` spawn until the service
/// is listening on `/health` — so the OpenCode plugin shim never calls
/// `/plugins/tools` against a closed port and snapshots an empty tool table.
fn plan_opencode_supervisor(
    data: &Path,
    log: &Log,
    service_port: u16,
    api_token: &str,
) -> Option<PlannedOpencode> {
    let status_path = data.join("opencode-status.json");
    let pid_path = data.join("opencode.pid");
    // Re-resolve rather than trusting the launch result: a binary chosen or
    // installed while the app was open should not need a relaunch. This stays
    // a path check only — the version probe that would park on a fork's domain
    // login belongs to the supervisor thread, where a wait cannot hold the
    // window shut.
    let api_version = read_api_version(&data.join("desktop.json"));
    let Some(bin) = resolve_bin(data, api_version).filter(|path| path.is_file()) else {
        let generation = random_password();
        let _ = write_status_with_generation(
            &status_path,
            OpencodeMode::Embed,
            OpencodeState::Missing,
            None,
            None,
            &generation,
        );
        log_note(log, "no opencode binary found for embedded mode");
        return None;
    };

    // A previous run may have left its embedded server behind. Reap it before
    // planning so the last port is free again.
    if let Some(pid) = cleanup_stale_opencode(&pid_path) {
        eprintln!("agent-strata: stopped stale opencode process {pid}");
        log_note(log, &format!("stopped stale opencode process {pid}"));
    }
    // The last run's port, if it is still free. A different port every launch
    // would leave the app with a new remembered address every time it opened.
    // A listener without a verified recovery record is left alone; the planner
    // chooses another port rather than guessing ownership from its command line.
    let preferred = previous_port(&status_path);
    if let Some(port) = preferred {
        if !embed::port_is_free(port) {
            if let Some(pid) = reap_opencode_on_port(port) {
                eprintln!("agent-strata: stopped opencode {pid} still holding port {port}");
                log_note(
                    log,
                    &format!("stopped opencode {pid} still holding port {port}"),
                );
            }
        }
    }
    let mut planned = match plan_with_port(OpencodeMode::Embed, preferred, service_port) {
        Ok(planned) => planned,
        Err(e) => {
            let generation = random_password();
            let _ = write_status_with_generation(
                &status_path,
                OpencodeMode::Embed,
                OpencodeState::Stopped,
                None,
                None,
                &generation,
            );
            eprintln!("agent-strata: could not plan embedded opencode: {e}");
            log_note(log, &format!("could not plan embedded opencode: {e}"));
            return None;
        }
    };
    // The plugin inside the server asks the service for things, so it needs
    // the token the service expects. The plan carries it into the child's
    // environment.
    planned.api_token = Some(api_token.to_string());
    Some(PlannedOpencode {
        bin,
        api_version,
        plan: planned,
        status_path,
        pid_path,
    })
}

fn start_opencode_supervisor(
    launch: PlannedOpencode,
    data: &Path,
    log: &Log,
    shutdown: Arc<AtomicBool>,
    restart: Arc<AtomicBool>,
    opencode: Arc<Mutex<Option<Child>>>,
    login: Arc<Mutex<Option<LoginPipe>>>,
) -> (JoinHandle<()>, OpencodePlan) {
    let PlannedOpencode {
        bin,
        api_version,
        plan: planned,
        status_path,
        pid_path,
    } = launch;
    let supervise_log = log.clone();
    // One stage shared across respawns: a refusal stays visible even when the
    // prompt is re-read by a replacement child, until an answer goes in.
    let auth_stage = Arc::new(AtomicU8::new(0));
    let auth_prompts = Arc::new(AtomicU32::new(0));
    // Set by the scanner the first time the child draws with escapes: what
    // "Enter" means depends on it.
    let auth_tui = Arc::new(AtomicBool::new(false));
    // What the child last turned out to be asking. The scanner recognises more
    // than a login now — a version gate prints its own question and waits — and
    // the supervisor holds on this instead of respawning a child that is
    // waiting for a person.
    let auth_attention: Arc<Mutex<Option<Attention>>> = Arc::new(Mutex::new(None));
    // The closure needs its own handle: the global install runs outside it,
    // and this one names the plugin.
    let plugin_config_dir = plugin_install::opencode_config_dir();
    let handle_plan = planned.clone();
    let thread_data = data.to_path_buf();
    let handle = std::thread::spawn(move || {
        // The version probe runs here, not on the launch path: it costs
        // seconds on a fork parked at its domain login, and a synchronous
        // probe once kept the window from ever appearing.
        let runtime = detect_runtime(&thread_data, OpencodeMode::Embed, api_version);
        let runtime_path = thread_data.join("opencode-runtime.json");
        let _ = write_runtime(&runtime_path, &runtime);
        if runtime
            .error
            .as_deref()
            .is_some_and(|error| error.starts_with("versionMismatch:"))
        {
            let _ = write_status_with_generation(
                &status_path,
                OpencodeMode::Embed,
                OpencodeState::Missing,
                None,
                None,
                &planned.generation,
            );
            log_note(&supervise_log, "the selected opencode binary has the wrong major version");
            return;
        }
        // The probe above ran before the server could answer, so a fork parked
        // at its domain login wrote `authParked` and nothing ever replaced it.
        // The reader signed in, the server came up, and the settings page went
        // on saying the login was still pending. Health passing is the proof
        // that `--version` can be read now, so the answer is taken again once —
        // and only once, because each probe spawns the binary.
        let reprobed = Arc::new(AtomicBool::new(false));
        let wait_shutdown = shutdown.clone();
        let wait_slot = opencode.clone();
        let exited = Arc::new(AtomicBool::new(false));
        let wait_exited = exited.clone();
        let note_log = supervise_log.clone();
        supervise(
            planned,
            &status_path,
            {
                let shutdown_flag = shutdown.clone();
                let opencode_slot = opencode.clone();
                let login_slot = login.clone();
                let auth_stage = auth_stage.clone();
                let auth_tui = auth_tui.clone();
                let exited = exited.clone();
                let plugin_config_dir = plugin_config_dir.clone();
                // The spawn closure re-arms the one-shot probe for each child it
                // starts, so it needs its own handle.
                let reprobed = reprobed.clone();
                move |p| {
                    if shutdown_flag.load(Ordering::SeqCst) {
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::Interrupted,
                            "shutdown",
                        ));
                    }
                    let args = serve_args(p.port);
                    let mut owned = child_env(p);
                    // Named as well as discovered. The global install already
                    // covers this server, and this keeps a config directory
                    // that is not writable from taking the tools away from the
                    // server we started.
                    if let Some(dir) = plugin_config_dir.clone() {
                        // v2 wants the plugin path to be the directory. v1
                        // wants the file. The v2 file is removed again when
                        // this server is v1, so a downgrade does not leave it
                        // loaded.
                        let installed = if api_version == OpencodeApiVersion::V2 {
                            plugin_install::install_v2_plugin(&dir).map(|path| {
                                path.parent()
                                    .map(|folder| folder.to_path_buf())
                                    .unwrap_or(path)
                            })
                        } else {
                            plugin_install::install_plugin(&dir)
                        };
                        if let Ok(plugin) = installed {
                            owned.push((
                                "OPENCODE_CONFIG_CONTENT".into(),
                                plugin_install::config_content(&plugin),
                            ));
                        }
                    }
                    let env_refs: Vec<(&str, String)> =
                        owned.iter().map(|(k, v)| (k.as_str(), v.clone())).collect();
                    // stdin stays piped and output gets scanned: a fork that
                    // wants a domain login parks here instead of serving, and
                    // the answer goes down this pipe.
                    let mut child = spawn_with(
                        &bin,
                        &args,
                        &home_dir(),
                        &env_refs,
                        &supervise_log,
                        true,
                        Some(auth_scan_into(
                            auth_stage.clone(),
                            auth_prompts.clone(),
                            auth_tui.clone(),
                            auth_attention.clone(),
                        )),
                    )
                    .ok_or_else(|| {
                        std::io::Error::new(std::io::ErrorKind::Other, "spawn opencode failed")
                    })?;
                    let _ = write_pid(&pid_path, child.id());
                    if let Some(stdin) = child.stdin.take() {
                        if let Ok(mut slot) = login_slot.lock() {
                            *slot = Some(LoginPipe {
                                stdin,
                                stage: auth_stage.clone(),
                                prompts: auth_prompts.clone(),
                                tui: auth_tui.clone(),
                            });
                        }
                    }
                    let mut slot = opencode_slot.lock().map_err(|_| {
                        std::io::Error::new(std::io::ErrorKind::Other, "opencode mutex poisoned")
                    })?;
                    if shutdown_flag.load(Ordering::SeqCst) {
                        reap(&mut child);
                        return Err(std::io::Error::new(
                            std::io::ErrorKind::Interrupted,
                            "shutdown",
                        ));
                    }
                    if let Some(mut prev) = slot.take() {
                        reap(&mut prev);
                    }
                    *slot = Some(child);
                    drop(slot);
                    exited.store(false, Ordering::SeqCst);
                    // A replacement child may park at the login prompt again, so
                    // the one-shot re-probe is armed again with it. Without this
                    // a restart after a sign-out wrote `authParked` and kept it.
                    reprobed.store(false, Ordering::SeqCst);
                    // The question belonged to the child that was just reaped.
                    // Keeping it would make a fresh, silent child look like it
                    // was still asking, and the supervisor would hold on a
                    // message nobody printed.
                    if let Ok(mut asking) = auth_attention.lock() {
                        *asking = None;
                    }
                    let kill_slot = opencode_slot.clone();
                    let kill_login = login_slot.clone();
                    Ok(Spawned {
                        exited: exited.clone(),
                        kill: Box::new(move || {
                            if let Ok(mut slot) = kill_slot.lock() {
                                if let Some(mut child) = slot.take() {
                                    reap(&mut child);
                                }
                            }
                            // The pipe belongs to the child: a dead one's stdin
                            // must not answer the next prompt's questions.
                            if let Ok(mut login) = kill_login.lock() {
                                login.take();
                            }
                        }),
                        auth_stage: Some(auth_stage.clone()),
                        attention: Some(auth_attention.clone()),
                    })
                }
            },
            {
                let reprobed = reprobed.clone();
                let runtime_path = runtime_path.clone();
                let reprobe_data = thread_data.clone();
                move |p| {
                    let probe = health_probe(&p.url, &p.username, &p.password, api_version);
                    if probe == Probe::Healthy && !reprobed.swap(true, Ordering::SeqCst) {
                        // Written before `supervise` records Running, so the
                        // next launch read cannot see the stale error either.
                        let fresh = detect_runtime(&reprobe_data, OpencodeMode::Embed, api_version);
                        let _ = write_runtime(&runtime_path, &fresh);
                    }
                    probe
                }
            },
            move |d| {
                let start = Instant::now();
                while start.elapsed() < d {
                    if wait_shutdown.load(Ordering::SeqCst) {
                        return;
                    }
                    if let Ok(mut guard) = wait_slot.lock() {
                        if let Some(child) = guard.as_mut() {
                            if let Ok(Some(_)) = child.try_wait() {
                                wait_exited.store(true, Ordering::SeqCst);
                            }
                        }
                    }
                    let remaining = d.saturating_sub(start.elapsed());
                    if remaining.is_zero() {
                        break;
                    }
                    std::thread::sleep(remaining.min(Duration::from_millis(50)));
                }
            },
            shutdown,
            restart,
            move |line: &str| log_note(&note_log, line),
        );
    });
    (handle, handle_plan)
}

/// Plan the embedded server and start the thread that keeps it alive.
///
/// Used when the settings page asks for a server nothing supervises — a mode
/// switched mid-run, or a supervisor that gave up.
fn spawn_opencode_supervisor(
    data: &Path,
    log: &Log,
    service_port: u16,
    api_token: &str,
    shutdown: Arc<AtomicBool>,
    restart: Arc<AtomicBool>,
    opencode: Arc<Mutex<Option<Child>>>,
    login: Arc<Mutex<Option<LoginPipe>>>,
) -> Option<(JoinHandle<()>, OpencodePlan)> {
    let planned = plan_opencode_supervisor(data, log, service_port, api_token)?;
    Some(start_opencode_supervisor(
        planned, data, log, shutdown, restart, opencode, login,
    ))
}

impl Sidecars {
    /// Prepare the shell state without blocking on the service child.
    ///
    /// `bring_up()` runs on a background thread immediately after `setup`
    /// manages this struct so a slow first-launch pre-migration snapshot
    /// (`VACUUM INTO` + `integrity_check`, bounded at 180s) never keeps the
    /// hidden main window from appearing or freezes the AppKit main thread.
    fn prepare() -> Self {
        let shutdown = Arc::new(AtomicBool::new(false));
        let restart = Arc::new(AtomicBool::new(false));
        let opencode = Arc::new(Mutex::new(None));
        let login = Arc::new(Mutex::new(None));
        let data = data_dir();
        let log_path = data.join("service.log");
        let Some(log_file) = open_log(&log_path) else {
            eprintln!("agent-strata: could not open {}", log_path.display());
            return Sidecars::empty();
        };
        let log: Log = Arc::new(Mutex::new(log_file));
        log_note(&log, "---- agent-strata shell starting ----");
        // Drop any stale failure note from an earlier launch before the webview
        // mounts and polls `service_error`, while `bring_up()` runs off-thread.
        let _ = fs::remove_file(data.join("service-error.json"));

        // The capability token, once per launch. It is what turns "a process
        // on this machine" into "this shell": the service asks for it on every
        // request but the health check, and only this run knows it.
        let api_token = embed::random_password();

        let db = std::env::var("STRATA_DB")
            .unwrap_or_else(|_| data.join("events.db").to_string_lossy().into_owned());
        if let Some(parent) = Path::new(&db).parent() {
            let _ = fs::create_dir_all(parent);
        }
        let port: u16 = std::env::var("STRATA_PORT")
            .ok()
            .and_then(|p| p.parse().ok())
            .unwrap_or(7700);
        let env_embed = std::env::var("STRATA_OPENCODE_EMBED").ok();
        let file_mode = match read_mode(&data.join("desktop.json")) {
            OpencodeMode::External => "external",
            OpencodeMode::Embed => "embed",
        };
        let mode = resolve_mode(env_embed.as_deref(), Some(file_mode));

        // What the settings page shows about the binary. External mode
        // answers without touching one; embed mode's probe runs on the
        // supervisor thread instead — a version check is bounded now but
        // still costs seconds when the binary is parked at a domain login,
        // and running it on this synchronous path once kept the window from
        // ever appearing.
        if mode == OpencodeMode::External {
            let runtime = detect_runtime(&data, mode, read_api_version(&data.join("desktop.json")));
            let runtime_path = data.join("opencode-runtime.json");
            if let Err(e) = write_runtime(&runtime_path, &runtime) {
                eprintln!(
                    "agent-strata: could not write {}: {e}",
                    runtime_path.display()
                );
                log_note(
                    &log,
                    &format!("could not write {}: {e}", runtime_path.display()),
                );
            }
        }

        let sidecars = Sidecars {
            shutdown,
            restart,
            stopped: AtomicBool::new(false),
            starting: AtomicBool::new(false),
            opencode,
            login,
            service: Mutex::new(None),
            supervise: Mutex::new(None),
            opencode_plan: Mutex::new(None),
            handshake: Mutex::new(PathBuf::new()),
            data,
            log: Some(log),
            service_port: port,
            api_token,
        };
        // Taken or not, the shell keeps this struct. The caller spawns
        // `bring_up()` off the main thread so the window and `<StartupGate>`
        // can paint while the service starts.
        sidecars
    }

    fn service_alive(&self) -> bool {
        let mut guard = self.service.lock().unwrap_or_else(|e| e.into_inner());
        let Some(child) = guard.as_mut() else {
            return false;
        };
        matches!(child.try_wait(), Ok(None))
    }

    /// Spawn the service, or record why it still cannot.
    ///
    /// The launch and the screen's retry share this. A taken port used to end
    /// in an empty shell, and the button then only re-read `/health` — which
    /// the other program answers, so the click changed nothing on screen.
    fn bring_up(&self) -> Result<(), String> {
        if self.shutdown.load(Ordering::SeqCst) {
            return Err("shutting down".into());
        }
        if self.service_alive() {
            return Ok(());
        }
        if self.starting.swap(true, Ordering::SeqCst) {
            return Err("the service is already starting".into());
        }
        let result = self.bring_up_inner();
        self.starting.store(false, Ordering::SeqCst);
        result
    }

    fn bring_up_inner(&self) -> Result<(), String> {
        let Some(log) = self.log.clone() else {
            return Err("the service log is not open".into());
        };
        let data = self.data.clone();
        let port = self.service_port;
        let api_token = self.api_token.clone();
        let db = std::env::var("STRATA_DB")
            .unwrap_or_else(|_| data.join("events.db").to_string_lossy().into_owned());
        let policy = std::env::var("STRATA_POLICY")
            .ok()
            .filter(|v| !v.is_empty())
            .unwrap_or_else(|| data.join("policy.json").to_string_lossy().into_owned());
        let env_embed = std::env::var("STRATA_OPENCODE_EMBED").ok();
        let file_mode = match read_mode(&data.join("desktop.json")) {
            OpencodeMode::External => "external",
            OpencodeMode::Embed => "embed",
        };
        let mode = resolve_mode(env_embed.as_deref(), Some(file_mode));

        let mut extras: Vec<(String, String)> = Vec::new();
        let mut pending_opencode: Option<PlannedOpencode> = None;

        if port_open(port) {
            // Most of the time this is our own service from a run that was
            // killed rather than closed. Reaping it is what makes the next
            // launch work; the check inside is against the process, not the
            // pid number, so a reused number cannot cost somebody else their
            // process.
            let stale = cleanup_stale_service(&data.join("service.pid"));
            if let Some(pid) = stale {
                eprintln!("agent-strata: stopped stale service {pid} holding port {port}");
                log_note(
                    &log,
                    &format!("stopped stale service {pid} holding port {port}"),
                );
            }
        }

        if port_open(port) {
            // Still taken, and not by anything this app left behind. Returning
            // silently here is what made a taken port look like a hang: no
            // service, no token, and a page retrying a read that could never
            // succeed. Say it, in the log and on the screen.
            let detail = format!(
                "port {port} is in use by another program; the service port is fixed, so close whatever is holding it"
            );
            eprintln!("agent-strata: {detail}");
            log_note(&log, &detail);
            let path = data.join("service-error.json");
            // A code and the number it is about, not the sentence: the screen
            // is translated and this file is not. `detail` rides along for the
            // log and for a build that does not know the code.
            let body = serde_json::json!({
                "code": "portInUse",
                "port": port,
                "detail": detail,
            });
            if let Err(e) = fs::write(&path, format!("{body}\n")) {
                log_note(&log, &format!("could not write service-error.json: {e}"));
            } else {
                owner_only(&path);
            }
            record_shell_error(&data, "shell.port_in_use", &detail, "env");
            return Err("portInUse".into());
        }

        // This attempt has the port. A note from the attempt that did not
        // would keep the screen saying it is taken while this one starts.
        let _ = fs::remove_file(data.join("service-error.json"));

        // A previous run may have left its embedded server behind (a crash, a
        // killed dev process, a rebuild). Reap it before planning, so the last
        // port is free again and the next launch reuses it instead of opening a
        // second server and remembering a third address.
        let pid_path = data.join("opencode.pid");
        if let Some(pid) = cleanup_stale_opencode(&pid_path) {
            eprintln!("agent-strata: stopped stale opencode process {pid}");
            log_note(&log, &format!("stopped stale opencode process {pid}"));
        }

        let status_path = data.join("opencode-status.json");
        // Installed for every mode, and outside the match below on purpose: the
        // whole point of a global plugin is that the OpenCode the reader started
        // themselves gets it too. Installing it only in the embed branch was the
        // bug — the external server never saw the tools, so the model kept
        // reaching for `Start-Process`.
        let api_version = read_api_version(&data.join("desktop.json"));
        let config_dir = plugin_install::opencode_config_dir();
        log_startup_env(&log, &data, config_dir.as_deref());
        if let Some(dir) = config_dir {
            let installed = if api_version == OpencodeApiVersion::V2 {
                plugin_install::install_v2_plugin(&dir)
            } else {
                plugin_install::install_plugin(&dir)
            };
            match installed {
                Ok(path) => {
                    log_note(
                        &log,
                        &format!("installed the plugin shim at {}", path.display()),
                    );
                }
                Err(e) => {
                    eprintln!("agent-strata: could not install the plugin shim: {e}");
                    log_note(&log, &format!("could not install the plugin shim: {e}"));
                }
            }
        }
        match mode {
            OpencodeMode::External => {
                let _ = write_status(&status_path, mode, OpencodeState::External, None, None);
                for key in [
                    "STRATA_OPENCODE_URL",
                    "STRATA_OPENCODE_USERNAME",
                    "STRATA_OPENCODE_PASSWORD",
                ] {
                    if let Ok(value) = std::env::var(key) {
                        if !value.is_empty() {
                            extras.push((key.to_string(), value));
                        }
                    }
                }
                // The service needs to know that this address is not ours, or it
                // would treat it as the embedded server and prune it away.
                extras.push((
                    "STRATA_OPENCODE_PLACEMENT".to_string(),
                    "external".to_string(),
                ));
            }
            OpencodeMode::Embed => {
                // The placement says which server the address belongs to, not
                // whether the binary was there to start it.
                extras.push(("STRATA_OPENCODE_PLACEMENT".to_string(), "embed".to_string()));
                // A retry after the service failed must not start a second server
                // beside the one this shell is already supervising.
                let already = self
                    .supervise
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .as_ref()
                    .is_some_and(|handle| !handle.is_finished());
                if already {
                    if let Some(env) = self.opencode_service_env() {
                        extras.extend(env);
                    }
                } else if let Some(planned) =
                    plan_opencode_supervisor(&data, &log, port, &api_token)
                {
                    extras.extend(service_env(&planned.plan));
                    pending_opencode = Some(planned);
                }
            }
        }

        let mut envs: Vec<(&str, String)> = vec![
            ("STRATA_DB", db.clone()),
            ("STRATA_PORT", port.to_string()),
            ("STRATA_POLICY", policy),
            // The token, always: the service asks for it on everything but the
            // health check, and the page gets it from the shell.
            ("STRATA_API_TOKEN", api_token.clone()),
            // The service keeps its own state here — the embedded server's
            // status file, the desktop marker, the dev-process table. Without
            // this it reads `~/.agent-strata` whatever the brand says, so a
            // white-label build cannot see its own embedded server and the two
            // builds overwrite each other's files.
            ("STRATA_DESKTOP_DIR", data.to_string_lossy().into_owned()),
        ];
        if let Some(config) = plugin_install::opencode_config_dir() {
            envs.push((
                "STRATA_OPENCODE_CONFIG_DIR",
                config.to_string_lossy().into_owned(),
            ));
        }
        for (key, value) in &extras {
            envs.push((key.as_str(), value.clone()));
        }

        let root = repo_root();
        let service = root.join("packages/service/src/index.ts");
        let spawn_time = std::time::SystemTime::now();
        // The window used to wait here, up to eight seconds, before the webview
        // could paint. The page retries the first read instead.
        let service_child = if !cfg!(debug_assertions) {
            match sidecar_bin() {
                Some(bin) => spawn(&bin, &[], &data, &envs, &log),
                None => {
                    eprintln!("agent-strata: bundled service is not next to the executable");
                    log_note(&log, "bundled service is not next to the executable");
                    None
                }
            }
        } else if !service.is_file() {
            eprintln!(
                "agent-strata: service entry not found at {}",
                service.display()
            );
            log_note(
                &log,
                &format!("service entry not found at {}", service.display()),
            );
            None
        } else if let Some(bun) = which("bun") {
            spawn(
                &bun,
                &[service.to_string_lossy().into_owned()],
                &root,
                &envs,
                &log,
            )
        } else {
            eprintln!("agent-strata: bun not found on PATH");
            log_note(&log, "bun not found on PATH");
            None
        };

        // A spawned process is not a running service. The port can already be
        // taken — by the last run that did not exit cleanly, or by anything
        // else on the machine — and then the child prints `EADDRINUSE` and
        // exits while the handle stays `Some`. Everything below used to treat
        // that handle as proof and carry on.
        let service_child = match service_child {
            Some(mut child) => {
                if wait_service_ready(&mut child, port, SERVICE_READY_TIMEOUT, &self.shutdown) {
                    if self.shutdown.load(Ordering::SeqCst) {
                        reap(&mut child);
                        return Err("shutting down".into());
                    }
                    // Written before the identity is known, because learning it
                    // costs a cold PowerShell start on Windows and this is the
                    // launch path. The pid alone is enough for the next launch
                    // to find the file; the identity — which is what authorises
                    // a signal — is filled in on a thread of its own.
                    let pid_path = data.join("service.pid");
                    let pid = child.id();
                    let _ = write_pid_plain(&pid_path, pid);
                    let log_for_pid = log.clone();
                    std::thread::spawn(move || {
                        if let Err(e) = write_pid(&pid_path, pid) {
                            log_note(
                                &log_for_pid,
                                &format!("could not record service pid identity: {e}"),
                            );
                        }
                    });
                    // A port that was taken on an earlier launch leaves a note
                    // behind. It is stale the moment this one works, and a
                    // stale note on screen is worse than none.
                    let _ = fs::remove_file(data.join("service-error.json"));
                    Some(child)
                } else {
                    if self.shutdown.load(Ordering::SeqCst) {
                        reap(&mut child);
                        return Err("shutting down".into());
                    }
                    // Distinguish "it died" from "it is running but silent":
                    // one is a command that cannot work, the other is a
                    // service still starting. A child that exits on its own
                    // is not a taken port — that case is reported before
                    // spawn, when the port is already open. The status is
                    // the only trace a crash that printed nothing leaves.
                    let detail = match child.try_wait() {
                        Ok(Some(status)) => format!(
                            "service on port {port} exited during startup (status {status})"
                        ),
                        _ => format!(
                            "service on port {port} did not answer within {}s",
                            SERVICE_READY_TIMEOUT.as_secs()
                        ),
                    };
                    eprintln!("agent-strata: {detail}");
                    log_note(&log, &detail);
                    record_shell_error(&data, "shell.sidecar_start", &detail, "env");
                    reap(&mut child);
                    let surface_detail = recent_service_crash_detail(&data, &db, spawn_time)
                        .unwrap_or_else(|| detail.clone());
                    let err_path = data.join("service-error.json");
                    let body = serde_json::json!({
                        "code": "startFailed",
                        "port": port,
                        "detail": surface_detail,
                    });
                    if let Err(e) = fs::write(&err_path, format!("{body}\n")) {
                        log_note(&log, &format!("could not write service-error.json: {e}"));
                    } else {
                        owner_only(&err_path);
                    }
                    None
                }
            }
            None => None,
        };

        // The handshake a globally loaded plugin reads. Written only once the
        // service is up: a file pointing at a port nothing listens on is worse
        // than no file, because every OpenCode on the machine probes it first.
        let handshake = plugin_install::opencode_config_dir()
            .map(|dir| plugin_install::handshake_path(&dir))
            .unwrap_or_default();
        if service_child.is_some() && !handshake.as_os_str().is_empty() {
            let url = format!("http://127.0.0.1:{port}");
            if let Some(parent) = handshake.parent() {
                let _ = fs::create_dir_all(parent);
            }
            // The token rides along: a plugin that finds the service also has
            // to be allowed to ask it anything.
            let body = serde_json::json!({
                "url": url,
                "pid": std::process::id(),
                "token": api_token.clone(),
            });
            if let Err(e) = fs::write(&handshake, format!("{body}\n")) {
                eprintln!("agent-strata: could not write {}: {e}", handshake.display());
                log_note(&log, &format!("could not write handshake: {e}"));
            } else {
                owner_only(&handshake);
            }
        }

        // The token on its own, for a script that has to reach the service
        // without the shell: `curl -H "Authorization: Bearer $(cat ...)"`
        let token_path = data.join("api-token");
        if let Err(e) = fs::write(&token_path, format!("{api_token}\n")) {
            eprintln!(
                "agent-strata: could not write {}: {e}",
                token_path.display()
            );
            log_note(&log, &format!("could not write api-token: {e}"));
        } else {
            owner_only(&token_path);
        }
        let started = service_child.is_some();
        *self.handshake.lock().unwrap_or_else(|e| e.into_inner()) = handshake;
        *self.service.lock().unwrap_or_else(|e| e.into_inner()) = service_child;
        if started {
            // Start the embedded OpenCode server only once the service answers
            // `/health` and the handshake file is written: the plugin shim
            // fetches `/plugins/tools` during OpenCode's plugin setup, and a
            // server that comes up ahead of the service would catch ECONNREFUSED
            // and register zero Strata tools until a manual plugin restart.
            if !self.shutdown.load(Ordering::SeqCst) {
                if let Some(planned) = pending_opencode {
                    let (handle, plan) = start_opencode_supervisor(
                        planned,
                        &data,
                        &log,
                        self.shutdown.clone(),
                        self.restart.clone(),
                        self.opencode.clone(),
                        self.login.clone(),
                    );
                    *self.opencode_plan.lock().unwrap_or_else(|e| e.into_inner()) = Some(plan);
                    *self.supervise.lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
                }
            }
            Ok(())
        } else {
            Err("service did not start".into())
        }
    }
}

/// A webview download lands in ~/Downloads without ever asking — WKWebView
/// does not show a save panel for blob URLs. The export button goes through
/// this instead: a real save panel, then the file written where it pointed.
/// Returns the chosen path, or None when the panel was dismissed.
#[tauri::command]
async fn save_export(file_name: String, contents: Vec<u8>) -> Result<Option<String>, String> {
    let Some(file) = rfd::AsyncFileDialog::new()
        .set_file_name(&file_name)
        .save_file()
        .await
    else {
        return Ok(None);
    };
    let path = file.path().to_path_buf();
    fs::write(&path, &contents).map_err(|e| format!("write {} failed: {e}", path.display()))?;
    Ok(Some(path.to_string_lossy().into_owned()))
}

/// Ask the supervisor to replace the embedded server. The command returns as
/// soon as the request is queued; the page polls `/desktop/opencode` for the
/// state to settle rather than holding the UI on a restart.
#[tauri::command]
fn restart_opencode(state: tauri::State<Sidecars>) -> Result<(), String> {
    state.request_restart()
}

/// Answer the embedded server's domain login prompt. The company fork reads
/// the account and password from stdin before it serves anything; an upstream
/// binary never asks, so the pipe only exists while a prompt is parked. A
/// refusal leaves the prompt parked — the form just submits again.
#[tauri::command]
fn opencode_login(
    state: tauri::State<Sidecars>,
    username: String,
    password: String,
) -> Result<(), String> {
    answer_login(&state.login, &username, &password)
}

fn answer_login(
    login: &Mutex<Option<LoginPipe>>,
    username: &str,
    password: &str,
) -> Result<(), String> {
    let mut guard = login.lock().map_err(|_| "login state is poisoned")?;
    let Some(pipe) = guard.as_mut() else {
        return Err("the embedded OpenCode server is not waiting for a login".into());
    };
    // What "Enter" means depends on who is asking.
    //
    // A TUI puts the terminal in raw mode and submits on a bare CR; a line
    // prompt reads a line and wants LF. Handing LF to a TUI shows the typed
    // text and then waits forever, which reads exactly like a login button
    // that does nothing — the text appears, nothing is submitted.
    let submit = if pipe.tui.load(Ordering::SeqCst) {
        "\r"
    } else {
        "\n"
    };
    // Both halves go in with the same terminator: a raw-mode reader that never
    // sees CR leaves the field open and swallows the password into it.
    let write = |stdin: &mut ChildStdin, value: &str| -> Result<(), String> {
        // No `writeln!`: its LF is the whole problem on a TUI. The CR is
        // written as part of the value, and the pipe is flushed because
        // `ChildStdin` does not buffer for us.
        stdin
            .write_all(value.as_bytes())
            .and_then(|()| stdin.write_all(submit.as_bytes()))
            .and_then(|()| stdin.flush())
            .map_err(|e| format!("could not answer the login prompt: {e}"))
    };
    // The fork asks twice — account, then password — and may flush pending
    // input or read raw bytes between them, so the two lines are staged: the
    // password goes in only once a fresh prompt is actually on screen. The
    // deadline keeps an upstream binary or a changed prompt from hanging the
    // command; a fork that never re-asks still gets both lines.
    let prompts_seen = pipe.prompts.load(Ordering::SeqCst);
    write(&mut pipe.stdin, username)?;
    let deadline = Instant::now() + Duration::from_secs(3);
    while pipe.prompts.load(Ordering::SeqCst) <= prompts_seen && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    write(&mut pipe.stdin, password)?;
    // A refusal stays on screen until an answer actually goes in — this is the
    // point it becomes a fresh attempt, so the status flips back to waiting.
    pipe.stage.store(1, Ordering::SeqCst);
    Ok(())
}

/// The capability token the service expects, for the page that talks to it.
///
/// The service asks for the token on every request but the health check, and
/// a page in the webview has no other way to get it. An empty string is a
/// service that asks for nothing — a shell that never started one.
#[tauri::command]
fn api_token(state: tauri::State<Sidecars>) -> String {
    state.api_token.clone()
}

/// Where the page should send its requests.
///
/// The page used to hardcode `127.0.0.1:7700`, which was correct only while the
/// port was always 7700. `STRATA_PORT` moves the service and the page never
/// heard about it, so setting it produced an app that could not reach its own
/// backend. One answer from the shell is cheaper than keeping two constants in
/// step, and it is what makes choosing a free port possible at all.
#[tauri::command]
fn service_url(state: tauri::State<Sidecars>) -> String {
    format!("http://127.0.0.1:{}", state.service_port)
}

/// Start the service again after the launch gave up.
///
/// The page's retry used to only re-read `/health`. When the port is taken,
/// something else answers that, and this process was never spawned, so the
/// click left the screen exactly as it was.
///
/// `force` is the watchdog. A child that is stuck still counts as alive, and
/// `bring_up` then returns without starting anything — the retry the page
/// asked for changed nothing, and the panels kept saying they were restarting
/// it. The probes have already failed, so the child is replaced.
#[tauri::command]
async fn retry_service(app: tauri::AppHandle, force: Option<bool>) -> Result<(), String> {
    tauri::async_runtime::spawn_blocking(move || {
        let state = app.state::<Sidecars>();
        if force == Some(true) {
            state.stop_service();
        }
        state.bring_up()
    })
    .await
    .map_err(|e| format!("retry task failed: {e}"))?
}

/// True while the shell is actively spawning or waiting for the service child
/// (including a long pre-migration snapshot on first upgrade launch).
#[tauri::command]
fn service_starting(state: tauri::State<Sidecars>) -> bool {
    state.starting.load(Ordering::SeqCst)
}

/// Why the service is not running, when the shell knows.
///
/// The launch screen could only say "the local service did not start", because
/// that is all it was told. The one cause it cannot tell apart from a hang is a
/// port already in use — there is no process to probe and nothing in the page's
/// own reads distinguishes it from a slow start. The shell writes the reason to
/// a file, and this reads it back for the screen.
#[tauri::command]
fn service_error() -> Option<serde_json::Value> {
    let path = data_dir().join("service-error.json");
    let text = fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    // Handed back whole: the page needs the code to pick its words and the
    // port to put in them, and dropping either here would put the choice back
    // in Rust.
    Some(value)
}

/// Why the service stopped, when it wrote it down.
///
/// A service that ran and then stopped is a different case from one that
/// never started: the shell's file is about the second, and only the service
/// knows the first. It writes the reason beside its own log; this reads it
/// back so the page can say what happened instead of only that it did.
#[tauri::command]
fn service_crash() -> Option<serde_json::Value> {
    let path = data_dir().join("service-crash.json");
    let text = fs::read_to_string(path).ok()?;
    let value: serde_json::Value = serde_json::from_str(&text).ok()?;
    Some(value)
}

/// Open the log the shell and the embedded server share. The path is fixed,
/// not passed in: this is a doctor button, not a general file opener.
/// The bundled Chrome extension, materialised for loading through
/// chrome://extensions → Load unpacked.
///
/// The settings page asks for this path to show it to the reader and calls
/// `open_chrome_extension_folder` when they press "open folder".
#[tauri::command]
fn chrome_extension_folder() -> Result<String, String> {
    let dir = chrome_extension::install(&data_dir())
        .map_err(|error| format!("could not prepare the Chrome extension: {error}"))?;
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command]
fn open_chrome_extension_folder() -> Result<String, String> {
    let dir = chrome_extension::install(&data_dir())
        .map_err(|error| format!("could not prepare the Chrome extension: {error}"))?;
    open_path(&dir).map_err(|error| format!("could not open {}: {error}", dir.display()))?;
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command]
fn open_log_file() -> Result<String, String> {
    let path = data_dir().join("service.log");
    if !path.is_file() {
        return Err("the log file has not been created yet".into());
    }
    open_path(&path).map_err(|e| format!("could not open {}: {e}", path.display()))?;
    Ok(path.to_string_lossy().into_owned())
}

/// Restore `events.db` from a managed backup file while the service is stopped.
/// Leaves the embedded OpenCode server untouched; rolls back and restarts the
/// service if copying the backup fails.
#[tauri::command]
fn restore_backup(state: tauri::State<Sidecars>, name: String) -> Result<serde_json::Value, String> {
    if !safe_backup_name(&name) {
        return Err("invalid backup name".into());
    }
    let data = data_dir();
    let db_path = std::env::var("STRATA_DB")
        .ok()
        .filter(|s| !s.trim().is_empty())
        .map(PathBuf::from)
        .unwrap_or_else(|| data.join("events.db"));
    let db_dir = db_path.parent().unwrap_or(&data);
    let backup_path = db_dir.join("backups").join(&name);
    if !backup_path.is_file() {
        return Err("backup file not found".into());
    }
    let stamp = chrono::Local::now().format("%Y%m%d-%H%M%S-%3f").to_string();
    state.stop_service();
    let restored = restore_backup_files_to_db(&data, &db_path, &name, &stamp, |src, dst| {
        fs::copy(src, dst)
    });
    let restart = state.bring_up();
    match (restored, restart) {
        (Ok(moved_aside), Ok(())) => Ok(serde_json::json!({
            "ok": true,
            "moved_aside": moved_aside,
        })),
        (Ok(_), Err(e)) => Err(format!("backup restored, but service failed to restart: {e}")),
        (Err(e), _) => Err(e),
    }
}

/// Open the OS notification pane. The desktop notification plugin does not
/// ask for permission on desktop, so when a banner is missing this is where the
/// reader can check that the app (or Terminal, in dev) is allowed.
#[tauri::command]
fn open_notification_settings() -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        for url in [
            "x-apple.systempreferences:com.apple.Notifications-Settings.extension",
            "x-apple.systempreferences:com.apple.preference.notifications",
        ] {
            if Command::new("open")
                .arg(url)
                .status()
                .map(|s| s.success())
                .unwrap_or(false)
            {
                return Ok(());
            }
        }
        Err("could not open the notification settings".into())
    }
    #[cfg(target_os = "windows")]
    {
        // Same rule as the log: `cmd /C start` flashes a console and exits.
        match document_open(shell_execute(std::ffi::OsStr::new(
            "ms-settings:notifications",
        ))) {
            DocumentOpen::Opened => Ok(()),
            DocumentOpen::NoAssociation | DocumentOpen::Failed(_) => {
                Err("could not open the notification settings".into())
            }
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("gnome-control-center")
            .arg("notifications")
            .spawn()
            .map(|_| ())
            .map_err(|e| format!("could not open the notification settings: {e}"))
    }
}

/// What ShellExecute did with a document.
///
/// A return greater than 32 means the shell opened it. 31 and 27 mean the
/// extension has no program, which is the usual state of a `.log` file.
#[derive(Debug, PartialEq, Eq)]
enum DocumentOpen {
    Opened,
    NoAssociation,
    Failed(isize),
}

fn document_open(shell_execute_code: isize) -> DocumentOpen {
    if shell_execute_code > 32 {
        DocumentOpen::Opened
    } else if shell_execute_code == 31 || shell_execute_code == 27 {
        DocumentOpen::NoAssociation
    } else {
        DocumentOpen::Failed(shell_execute_code)
    }
}

fn open_path(path: &Path) -> std::io::Result<()> {
    #[cfg(target_os = "macos")]
    {
        Command::new("open").arg(path).status().map(|_| ())
    }
    #[cfg(target_os = "windows")]
    {
        // `cmd /C start` is a console program, so a GUI build flashes a
        // terminal and the window is gone before anyone can read it. `start`
        // also treats the first quoted argument as a window title, so a path
        // with a space — a normal user-profile path — opens nothing.
        // ShellExecute asks the shell to open the document. When a `.log`
        // file has no association, Notepad is a GUI program that can read it.
        match document_open(shell_execute(path.as_os_str())) {
            DocumentOpen::Opened => Ok(()),
            DocumentOpen::NoAssociation => open_with_notepad(path),
            DocumentOpen::Failed(code) => Err(std::io::Error::other(format!(
                "could not open {}: ShellExecute returned {code}",
                path.display()
            ))),
        }
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        Command::new("xdg-open").arg(path).status().map(|_| ())
    }
}

#[cfg(target_os = "windows")]
fn shell_execute(file: &std::ffi::OsStr) -> isize {
    use std::os::windows::ffi::OsStrExt;

    #[link(name = "shell32")]
    extern "system" {
        fn ShellExecuteW(
            hwnd: *mut core::ffi::c_void,
            verb: *const u16,
            file: *const u16,
            params: *const u16,
            dir: *const u16,
            show: i32,
        ) -> isize;
    }

    fn wide(value: &std::ffi::OsStr) -> Vec<u16> {
        value.encode_wide().chain(Some(0)).collect()
    }

    let file = wide(file);
    let verb = wide(std::ffi::OsStr::new("open"));
    unsafe {
        ShellExecuteW(
            std::ptr::null_mut(),
            verb.as_ptr(),
            file.as_ptr(),
            std::ptr::null(),
            std::ptr::null(),
            1,
        )
    }
}

#[cfg(target_os = "windows")]
fn open_with_notepad(path: &Path) -> std::io::Result<()> {
    use std::os::windows::process::CommandExt;
    // Notepad is a GUI program. The flag keeps a console from appearing if
    // the lookup ever lands on a console shim.
    Command::new("notepad")
        .arg(path)
        .creation_flags(0x08000000)
        .spawn()
        .map(|_| ())
}

/// Re-inspect the binary without restarting anything. The settings page calls
/// this after the reader picks a path, and on demand when a launch looks wrong.
#[tauri::command]
fn opencode_runtime() -> Result<embed::OpencodeRuntime, String> {
    let data = data_dir();
    let desktop = data.join("desktop.json");
    let mode = read_mode(&desktop);
    let runtime = detect_runtime(&data, mode, read_api_version(&desktop));
    write_runtime(&data.join("opencode-runtime.json"), &runtime)
        .map_err(|e| format!("could not write runtime status: {e}"))?;
    Ok(runtime)
}

/// Save or clear the binary chosen in Settings. It takes effect on the next
/// launch: the running embedded server keeps the binary it was started with.
#[tauri::command]
fn set_opencode_bin(path: Option<String>) -> Result<embed::OpencodeRuntime, String> {
    let data = data_dir();
    let desktop = data.join("desktop.json");
    let api_version = read_api_version(&desktop);
    embed::write_desktop_bin(&desktop, path.as_deref(), api_version)
        .map_err(|e| format!("could not save the opencode path: {e}"))?;
    let mode = read_mode(&desktop);
    let runtime = detect_runtime(&data, mode, api_version);
    write_runtime(&data.join("opencode-runtime.json"), &runtime)
        .map_err(|e| format!("could not write runtime status: {e}"))?;
    Ok(runtime)
}

// Quit confirmation.
//
// Three roads lead out of the app, and they do not meet inside the runtime:
//
// - closing the window — the traffic lights, the Windows caption button,
//   Alt+F4 — arrives as `WindowEvent::CloseRequested` and can be prevented;
// - the last window finishing its close, or a programmatic `exit`, arrives
//   as `RunEvent::ExitRequested` and can be prevented;
// - Cmd+Q, the dock's Quit and the application menu on macOS reach
//   `applicationWillTerminate` directly, and the process is gone before any
//   of that fires (tauri#9198). The one point ahead of them is the menu:
//   the shell installs its own application menu whose Quit item is a plain
//   menu event, so the request lands here instead of in AppKit.
//
// All three are funnelled to the page, which asks the reader and answers
// back through `confirm_quit`. The answer has to come back rather than be
// given ahead of time: a quit the reader never saw is the thing the setting
// exists to stop.
//
// The setting itself is read from desktop.json at the moment the request
// arrives — never cached — because the menu event and the shell state can
// otherwise disagree about a toggle the page flipped seconds ago.
static QUIT_CONFIRMED: AtomicBool = AtomicBool::new(false);
/// `finish_quit` is the one path that reaps off the event loop. A second click
/// on the confirm button must not start a second reap beside the first.
static QUIT_STARTED: AtomicBool = AtomicBool::new(false);

/// The menu item standing in for the application menu's Quit on macOS.
const QUIT_MENU_ID: &str = "shell-quit";

/// Whether the shell asks before quitting, straight from the shell's file.
fn confirm_exit_on() -> bool {
    embed::read_confirm_exit(&data_dir().join("desktop.json"))
}

/// Hand the quit decision to the page. The reader's answer comes back as the
/// `confirm_quit` command; until then nothing has been prevented irrevocably,
/// because the request that triggered this was already paused by its caller.
fn ask_page_to_quit(app: &tauri::AppHandle) {
    let _ = app.emit("shell-quit-requested", ());
}

#[tauri::command]
fn read_confirm_exit() -> bool {
    confirm_exit_on()
}

#[tauri::command]
fn set_confirm_exit(enabled: bool) -> Result<(), String> {
    embed::write_confirm_exit(&data_dir().join("desktop.json"), enabled)
        .map_err(|e| format!("could not save the quit confirmation setting: {e}"))
}

/// One quit, however it was asked for.
///
/// The reap used to run inside `RunEvent::Exit`, on the thread that paints
/// the window. The dialog stayed up, frozen, until the service and the
/// embedded server had been signalled and waited out — that wait is the
/// hitch on the confirm button. Hide the window first, on a thread that is
/// not the event loop, and reap there too. `Exit` still reaps, for a quit
/// that did not come through here; the second call finds the work done.
fn finish_quit(app: tauri::AppHandle) {
    if QUIT_STARTED.swap(true, Ordering::SeqCst) {
        return;
    }
    QUIT_CONFIRMED.store(true, Ordering::SeqCst);
    std::thread::spawn(move || {
        if let Some(window) = app.get_webview_window("main") {
            let _ = window.hide();
        }
        if let Some(sidecars) = app.try_state::<Sidecars>() {
            sidecars.shutdown();
        }
        app.exit(0);
    });
}

/// The page's yes to the question `shell-quit-requested` asked. The flag is
/// what lets this exit back through the same handlers unchallenged: they
/// intercept requests the reader has not answered, and this one they have.
#[tauri::command]
fn confirm_quit(app: tauri::AppHandle) {
    finish_quit(app);
}

fn main() {
    // Materialise the bundled Chrome extension before Tauri creates any
    // window or webview. Setup also runs before the reader can use the app,
    // but doing the first write here — the very first thing the process does
    // — leaves no startup step (a slow first launch, a failed earlier init)
    // in which the data directory can be browsed while the extension folder
    // is still missing or empty. The call is idempotent (unchanged files are
    // skipped, it is under a process lock) and runs again in setup and on
    // each settings-page request as a repair.
    if let Err(error) = chrome_extension::install(&data_dir()) {
        eprintln!("agent-strata: could not prepare the Chrome extension: {error}");
    }
    tauri::Builder::default()
        .plugin(tauri_plugin_clipboard_manager::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_shell::init())
        .plugin(tauri_plugin_notification::init())
        .invoke_handler(tauri::generate_handler![
            save_export,
            restart_opencode,
            opencode_login,
            api_token,
            service_url,
            service_error,
            service_starting,
            retry_service,
            service_crash,
            open_log_file,
            restore_backup,
            open_chrome_extension_folder,
            chrome_extension_folder,
            open_notification_settings,
            opencode_runtime,
            set_opencode_bin,
            read_confirm_exit,
            set_confirm_exit,
            confirm_quit,
        ])
        .on_menu_event(|app, event| {
            // The stand-in Quit item is the only custom entry in the menu.
            // With the setting off it is exactly the Quit it replaced; with it
            // on, the decision belongs to the page like every other quit road.
            if event.id().0 == QUIT_MENU_ID {
                if confirm_exit_on() {
                    ask_page_to_quit(app);
                } else {
                    finish_quit(app.clone());
                }
            }
        })
        .setup(|app| {
            // macOS keeps the overlay title bar and traffic lights. Windows
            // drops the native caption so the webview's drag strip and caption
            // buttons own the top edge. The thick frame stays, so the window
            // can still be resized from the edges.
            if cfg!(target_os = "windows") {
                if let Some(window) = app.get_webview_window("main") {
                    if let Err(err) = window.set_decorations(false) {
                        eprintln!("agent-strata: could not hide the Windows title bar: {err}");
                    }
                    if let Err(err) = window.set_shadow(true) {
                        eprintln!("agent-strata: could not set the Windows shadow: {err}");
                    }
                }
            }
            // The synthesized application menu quits through AppKit, ahead of
            // every event the runtime offers — see the note at QUIT_CONFIRMED.
            // Replacing it is what puts Cmd+Q, the menu's Quit and the same
            // accelerator on equal footing with the window's close button: the
            // item is a menu event here, not a termination there.
            //
            // Keep the standard File, Edit, View and Window submenus alongside
            // the application menu: on macOS, WKWebView relies on AppKit's
            // Edit menu items to dispatch Cmd+V/C/X/A/Z/Shift+Z through the
            // responder chain. Setting only `app_menu` disables keyboard
            // paste, copy, cut, select-all and undo across every input.
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu, WINDOW_SUBMENU_ID};
                let quit_text = format!("Quit {}", brand::get().product_name);
                let quit = MenuItem::with_id(app, QUIT_MENU_ID, quit_text, true, Some("CmdOrCtrl+Q"))?;
                let app_menu = Submenu::with_items(
                    app,
                    brand::get().product_name,
                    true,
                    &[
                        &PredefinedMenuItem::about(app, None, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::services(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::hide(app, None)?,
                        &PredefinedMenuItem::hide_others(app, None)?,
                        &PredefinedMenuItem::show_all(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &quit,
                    ],
                )?;
                let file_menu = Submenu::with_items(
                    app,
                    "File",
                    true,
                    &[&PredefinedMenuItem::close_window(app, None)?],
                )?;
                let edit_menu = Submenu::with_items(
                    app,
                    "Edit",
                    true,
                    &[
                        &PredefinedMenuItem::undo(app, None)?,
                        &PredefinedMenuItem::redo(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::cut(app, None)?,
                        &PredefinedMenuItem::copy(app, None)?,
                        &PredefinedMenuItem::paste(app, None)?,
                        &PredefinedMenuItem::select_all(app, None)?,
                    ],
                )?;
                let view_menu = Submenu::with_items(
                    app,
                    "View",
                    true,
                    &[&PredefinedMenuItem::fullscreen(app, None)?],
                )?;
                let window_menu = Submenu::with_id_and_items(
                    app,
                    WINDOW_SUBMENU_ID,
                    "Window",
                    true,
                    &[
                        &PredefinedMenuItem::minimize(app, None)?,
                        &PredefinedMenuItem::maximize(app, None)?,
                        &PredefinedMenuItem::separator(app)?,
                        &PredefinedMenuItem::close_window(app, None)?,
                    ],
                )?;
                app.set_menu(Menu::with_items(
                    app,
                    &[&app_menu, &file_menu, &edit_menu, &view_menu, &window_menu],
                )?)?;
            }

            // `main` already wrote the bundled Chrome extension before any
            // window existed; write it again here as a repair in case that
            // early call failed. Failure is not fatal to the app; the page's
            // own call will retry and report it.
            if let Err(error) = chrome_extension::install(&data_dir()) {
                eprintln!("agent-strata: could not prepare the Chrome extension: {error}");
            }

            app.manage(Sidecars::prepare());
            let launch_handle = app.handle().clone();
            std::thread::spawn(move || {
                if let Some(sidecars) = launch_handle.try_state::<Sidecars>() {
                    let _ = sidecars.bring_up();
                }
            });

            // The page shows this window itself, after two frames, which is
            // what keeps a black webview from flashing with a native title bar
            // over it. `requestAnimationFrame` does not run while the window is
            // off screen, though, and this window starts hidden — so that path
            // cannot finish on its own and the window would never appear at
            // all. Give the page its head start, then show the window here.
            let window = app.get_webview_window("main");
            std::thread::spawn(move || {
                std::thread::sleep(Duration::from_millis(1200));
                if let Some(window) = window {
                    // Fail open: a window that never appears is worse than one
                    // that appears a frame early.
                    if !window.is_visible().unwrap_or(false) {
                        let _ = window.show();
                        let _ = window.set_focus();
                    }
                }
            });

            Ok(())
        })
        .build(tauri::generate_context!())
        .expect("error while building agent-strata")
        .run(|app, event| match event {
            // The window's own close — traffic lights, the caption button,
            // Alt+F4 — is the one quit road Windows and Linux have, and one of
            // two on macOS. Preventing it keeps the window exactly as it was
            // while the page asks; a cancel there is genuinely a cancel.
            tauri::RunEvent::WindowEvent {
                event: tauri::WindowEvent::CloseRequested { api, .. },
                ..
            } => {
                if !QUIT_CONFIRMED.load(Ordering::SeqCst) && confirm_exit_on() {
                    api.prevent_close();
                    ask_page_to_quit(app);
                }
            }
            // Programmatic exits and the last-window-closed cascade. The
            // cascade only reaches here when the close itself was already
            // allowed, so this arm is mostly the shell agreeing with itself:
            // `confirm_quit` re-enters through it, which is what the flag is for.
            tauri::RunEvent::ExitRequested { api, .. } => {
                if !QUIT_CONFIRMED.load(Ordering::SeqCst) && confirm_exit_on() {
                    api.prevent_exit();
                    ask_page_to_quit(app);
                }
            }
            tauri::RunEvent::Exit => {
                if let Some(sidecars) = app.try_state::<Sidecars>() {
                    sidecars.shutdown();
                }
            }
            // macOS sends this when the Dock icon is clicked while the app is
            // already running. Unhandled, the click does nothing — which is
            // indistinguishable from a window that never showed.
            //
            // `RunEvent::Reopen` only exists on macOS — tauri gates the variant
            // behind `#[cfg(target_os = "macos")]` — so the arm needs the same
            // gate or Windows and Linux fail to compile on the missing variant.
            #[cfg(target_os = "macos")]
            tauri::RunEvent::Reopen { .. } => {
                if let Some(window) = app.get_webview_window("main") {
                    let _ = window.show();
                    let _ = window.set_focus();
                }
            }
            _ => {}
        });
}

#[cfg(all(test, unix))]
mod tests {
    use super::{
        answer_login, auth_scan, open_log, reap, record_shell_error, restore_backup_files,
        restore_backup_files_with, rotate_log, spawn, spawn_opencode_supervisor, Log, LoginPipe,
    };
    use std::fs;
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::time::{Duration, Instant};
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
    use std::sync::{Arc, Mutex};

    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
    }

    #[test]
    fn service_health_requires_a_successful_health_response() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;

        for (status, expected) in [("200 OK", true), ("503 Unavailable", false)] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                socket.set_read_timeout(Some(Duration::from_secs(2))).unwrap();
                let mut request = BufReader::new(&socket).lines();
                assert_eq!(request.next().unwrap().unwrap(), "GET /health HTTP/1.1");
                for line in request {
                    if line.unwrap().is_empty() {
                        break;
                    }
                }
                // The probe samples the first read. Send the entire status line together.
                let response = format!("HTTP/1.1 {status}\r\nContent-Length: 0\r\n\r\n");
                socket.write_all(response.as_bytes()).unwrap();
            });
            assert_eq!(super::service_healthy(port), expected);
            server.join().unwrap();
        }
    }

    #[test]
    fn wait_service_ready_stops_early_when_child_exits() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "exit 0"])
            .spawn()
            .expect("spawn quick child");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let shutdown = AtomicBool::new(false);
        let started = Instant::now();
        assert!(!super::wait_service_ready(
            &mut child,
            port,
            Duration::from_secs(30),
            &shutdown
        ));
        assert!(started.elapsed() < Duration::from_secs(5));
        let _ = child.wait();
    }

    #[test]
    fn wait_service_ready_stops_immediately_on_shutdown() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "sleep 5"])
            .spawn()
            .expect("spawn sleeping child");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let shutdown = AtomicBool::new(true);
        let started = Instant::now();
        assert!(!super::wait_service_ready(
            &mut child,
            port,
            Duration::from_secs(30),
            &shutdown
        ));
        assert!(started.elapsed() < Duration::from_secs(1));
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn wait_service_ready_waits_deadline_for_live_child() {
        let mut child = Command::new("/bin/sh")
            .args(["-c", "sleep 2"])
            .spawn()
            .expect("spawn sleeping child");
        let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        drop(listener);
        let shutdown = AtomicBool::new(false);
        let started = Instant::now();
        assert!(!super::wait_service_ready(
            &mut child,
            port,
            Duration::from_millis(300),
            &shutdown
        ));
        assert!(started.elapsed() >= Duration::from_millis(250));
        assert!(started.elapsed() < Duration::from_secs(5));
        let _ = child.kill();
        let _ = child.wait();
    }

    #[test]
    fn recent_service_crash_detail_reads_fresh_and_ignores_stale() {
        let dir = std::env::temp_dir().join(format!(
            "strata-crash-test-{}",
            std::time::SystemTime::now()
                .duration_since(std::time::UNIX_EPOCH)
                .unwrap()
                .as_nanos()
        ));
        fs::create_dir_all(&dir).unwrap();
        let db = dir.join("events.db");
        let crash = dir.join("service-crash.json");
        let before = std::time::SystemTime::now();
        fs::write(
            &crash,
            r#"{"code":"serviceCrashed","detail":"Not enough free disk space for the pre-migration backup"}"#,
        )
        .unwrap();
        let got = super::recent_service_crash_detail(&dir, db.to_str().unwrap(), before);
        assert_eq!(
            got.as_deref(),
            Some("Not enough free disk space for the pre-migration backup")
        );
        let far_future = std::time::SystemTime::now() + Duration::from_secs(60);
        assert_eq!(
            super::recent_service_crash_detail(&dir, db.to_str().unwrap(), far_future),
            None
        );
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn service_retry_reuses_the_live_supervisor_plan() {
        let state = super::Sidecars::empty();
        let plan = super::embed::OpencodePlan {
            mode: super::embed::OpencodeMode::Embed,
            port: 4096,
            username: "opencode".into(),
            password: "password".into(),
            generation: "generation".into(),
            url: "http://127.0.0.1:4096".into(),
            service_port: 7700,
            api_token: Some("token".into()),
        };
        *state.opencode_plan.lock().unwrap() = Some(plan.clone());
        assert_eq!(
            state.opencode_service_env(),
            Some(super::embed::service_env(&plan))
        );
    }

    #[test]
    fn missing_binary_writes_a_fresh_generation() {
        let unique = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        let data = std::env::temp_dir().join(format!(
            "strata-missing-generation-{}-{unique}",
            std::process::id()
        ));
        std::fs::create_dir_all(&data).unwrap();
        let missing = data.join("not-installed");
        super::embed::write_desktop_bin(
            &data.join("desktop.json"),
            Some(missing.to_str().unwrap()),
            super::embed::OpencodeApiVersion::V1,
        )
        .unwrap();
        let status_path = data.join("opencode-status.json");
        super::embed::write_status_with_generation(
            &status_path,
            super::embed::OpencodeMode::Embed,
            super::embed::OpencodeState::Running,
            None,
            None,
            "previous-generation",
        )
        .unwrap();
        let log: Log = Arc::new(Mutex::new(
            open_log(&data.join("opencode.log")).expect("open log"),
        ));

        let spawned = spawn_opencode_supervisor(
            &data,
            &log,
            7700,
            "token",
            Arc::new(AtomicBool::new(false)),
            Arc::new(AtomicBool::new(false)),
            Arc::new(Mutex::new(None)),
            Arc::new(Mutex::new(None)),
        );

        assert!(spawned.is_none());
        let text = std::fs::read_to_string(status_path).unwrap();
        let status: serde_json::Value = serde_json::from_str(&text).unwrap();
        assert_eq!(status["state"], "missing");
        let generation = status["generation"].as_str().expect("generation");
        assert!(!generation.is_empty());
        assert_ne!(generation, "previous-generation");
    }

    #[test]
    #[cfg(unix)]
    fn spawned_output_is_written_with_a_timestamp() {
        let path = std::env::temp_dir().join(format!("strata-log-test-{}.log", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let file = open_log(&path).expect("open log");
        let log: Log = Arc::new(Mutex::new(file));
        let mut child = spawn(
            &std::path::PathBuf::from("/bin/echo"),
            &["hello".to_string()],
            &std::env::temp_dir(),
            &[],
            &log,
        )
        .expect("spawn echo");
        let _ = child.wait();
        // The reader thread and the child's exit are independent; wait for
        // the line instead of guessing how long the pipe needs.
        let mut line = String::new();
        for _ in 0..50 {
            let text = std::fs::read_to_string(&path).unwrap_or_default();
            if let Some(found) = text.lines().find(|line| line.contains("hello")) {
                line = found.to_string();
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(!line.is_empty(), "hello line did not reach the log");
        assert!(line.contains(" | hello"), "missing separator: {line}");
        assert_eq!(line.as_bytes().get(4), Some(&b'-'), "missing date: {line}");
        assert_eq!(line.as_bytes().get(7), Some(&b'-'), "missing date: {line}");
        assert_eq!(line.as_bytes().get(10), Some(&b' '), "missing time: {line}");
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn prompt_markers_park_the_child_and_a_refusal_stays_up() {
        let stage = Arc::new(AtomicU8::new(0));
        let prompts = Arc::new(AtomicU32::new(0));
        let tui = Arc::new(AtomicBool::new(false));
        let scan = auth_scan(stage.clone(), prompts.clone(), tui);
        scan(b"listening on http://127.0.0.1:4096");
        assert_eq!(stage.load(Ordering::SeqCst), 0);
        scan("欢迎使用研发工具|xOpenCode\n◇ 请输入域账号:".as_bytes());
        assert_eq!(stage.load(Ordering::SeqCst), 1);
        assert_eq!(prompts.load(Ordering::SeqCst), 1);
        scan("s000\n◇ 请输入域账号密码:".as_bytes());
        assert_eq!(stage.load(Ordering::SeqCst), 1);
        assert_eq!(prompts.load(Ordering::SeqCst), 2);
        scan("域账号或密码错误，请重新输入\n◇ 请输入域账号:".as_bytes());
        assert_eq!(stage.load(Ordering::SeqCst), 2);
        assert_eq!(prompts.load(Ordering::SeqCst), 3);
        // The re-prompt after a refusal does not clear the error — only a
        // fresh answer down the pipe does (answer_login stores 1 itself).
        scan("s000\n◇ 请输入域账号密码:".as_bytes());
        assert_eq!(stage.load(Ordering::SeqCst), 2);
        assert_eq!(prompts.load(Ordering::SeqCst), 4);
    }

    #[test]
    fn a_marker_split_across_chunks_is_still_caught() {
        let stage = Arc::new(AtomicU8::new(0));
        let prompts = Arc::new(AtomicU32::new(0));
        let tui = Arc::new(AtomicBool::new(false));
        let scan = auth_scan(stage.clone(), prompts.clone(), tui);
        scan("请输入".as_bytes());
        scan("域账号:".as_bytes());
        assert_eq!(stage.load(Ordering::SeqCst), 1);
        assert_eq!(prompts.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn an_upstream_boot_never_parks() {
        let stage = Arc::new(AtomicU8::new(0));
        let prompts = Arc::new(AtomicU32::new(0));
        let tui = Arc::new(AtomicBool::new(false));
        let scan = auth_scan(stage.clone(), prompts, tui);
        scan(b"opencode serve\nlistening on http://127.0.0.1:4096\n");
        scan(b"session created\nmessage.updated\n");
        assert_eq!(stage.load(Ordering::SeqCst), 0);
    }

    #[test]
    fn answering_the_prompt_writes_both_lines_and_rearms_the_stage() {
        let mut child = Command::new("/bin/cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("cat");
        let stage = Arc::new(AtomicU8::new(2));
        let login: Mutex<Option<LoginPipe>> = Mutex::new(Some(LoginPipe {
            stdin: child.stdin.take().expect("stdin"),
            stage: stage.clone(),
            // cat never prompts: the staged password falls back to the
            // deadline and the pair still lands in one read.
            prompts: Arc::new(AtomicU32::new(0)),
            // cat never draws a TUI, so the answer goes in as lines.
            tui: Arc::new(AtomicBool::new(false)),
        }));
        answer_login(&login, "s000", "hunter2").expect("answer");
        // Dropping the pipe gives cat its EOF, so wait_with_output returns.
        drop(login.into_inner().unwrap());
        let out = child.wait_with_output().expect("wait cat");
        assert_eq!(String::from_utf8_lossy(&out.stdout), "s000\nhunter2\n");
        assert_eq!(stage.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn answering_without_a_parked_prompt_is_an_error() {
        let login: Mutex<Option<LoginPipe>> = Mutex::new(None);
        let err = answer_login(&login, "s000", "hunter2").unwrap_err();
        assert!(err.contains("not waiting"), "unexpected error: {err}");
    }

    /// A TUI puts the terminal in raw mode, where the submit key is a bare CR.
    /// Handing it LF shows the typed text and then waits forever, which is the
    /// shape of "the login button does nothing".
    #[test]
    fn a_tui_prompt_is_answered_with_a_carriage_return() {
        let mut child = Command::new("/bin/cat")
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .expect("cat");
        let login: Mutex<Option<LoginPipe>> = Mutex::new(Some(LoginPipe {
            stdin: child.stdin.take().expect("stdin"),
            stage: Arc::new(AtomicU8::new(2)),
            prompts: Arc::new(AtomicU32::new(0)),
            tui: Arc::new(AtomicBool::new(true)),
        }));
        answer_login(&login, "s000", "hunter2").expect("answer");
        drop(login.into_inner().unwrap());
        let out = child.wait_with_output().expect("wait cat");
        // No LF anywhere: a raw-mode reader would treat it as a stray newline.
        assert_eq!(String::from_utf8_lossy(&out.stdout), "s000\rhunter2\r");
    }

    /// The flag is read from the stream, not configured: a redraw is the tell.
    #[test]
    fn escapes_in_the_output_mark_the_prompt_as_a_tui() {
        let stage = Arc::new(AtomicU8::new(0));
        let prompts = Arc::new(AtomicU32::new(0));
        let tui = Arc::new(AtomicBool::new(false));
        let scan = auth_scan(stage, prompts, tui.clone());
        scan("\u{1b}[?25l".as_bytes());
        assert!(tui.load(Ordering::SeqCst));
    }

    #[test]
    fn a_plain_line_prompt_is_not_marked_as_a_tui() {
        let stage = Arc::new(AtomicU8::new(0));
        let prompts = Arc::new(AtomicU32::new(0));
        let tui = Arc::new(AtomicBool::new(false));
        let scan = auth_scan(stage, prompts, tui.clone());
        scan("◇ 请输入域账号:".as_bytes());
        assert!(!tui.load(Ordering::SeqCst));
    }

    #[test]
    fn a_log_without_a_program_is_handed_to_notepad() {
        use super::{document_open, DocumentOpen};
        assert_eq!(document_open(33), DocumentOpen::Opened);
        assert_eq!(document_open(31), DocumentOpen::NoAssociation);
        assert_eq!(document_open(27), DocumentOpen::NoAssociation);
        assert_eq!(document_open(2), DocumentOpen::Failed(2));
    }

    #[test]
    fn opening_the_log_does_not_spawn_a_console() {
        let src = include_str!("main.rs");
        let start = src.find("fn open_path").expect("open_path");
        let body = &src[start..];
        let end = body.find("\nfn ").unwrap_or(body.len());
        let body = &body[..end];
        assert!(
            !body.contains("Command::new(\"cmd\")"),
            "open_path still goes through a console:\n{body}"
        );
    }

    #[test]
    fn closing_reaps_the_process_group() {
        let mut child = Command::new("/bin/sleep")
            .arg("30")
            .process_group(0)
            .spawn()
            .expect("sleep");
        let pid = child.id();
        reap(&mut child);
        let still_alive = unsafe { kill(pid as i32, 0) == 0 };
        assert!(!still_alive, "child {pid} was still alive after close");
    }

    #[test]
    fn a_failed_service_start_reaps_the_process_group() {
        let src = include_str!("main.rs");
        let start = src.find("did not answer within {}s").expect("failure branch");
        let body = &src[start..];
        let end = body.find("// The handshake").expect("branch end");
        let body = &body[..end];
        assert!(body.contains("reap(&mut child)"), "failure still kills only the service:\n{body}");
        assert!(!body.contains("child.kill()"), "failure kept the single-process kill:\n{body}");
    }

    #[test]
    fn macos_menu_keeps_edit_shortcuts() {
        let src = include_str!("main.rs");
        let start = src.find("#[cfg(target_os = \"macos\")]\n            {").expect("macos menu block");
        let body = &src[start..];
        let end = body.find("chrome_extension::install").expect("macos menu block end");
        let body = &body[..end];
        for item in [
            "QUIT_MENU_ID",
            "PredefinedMenuItem::undo",
            "PredefinedMenuItem::redo",
            "PredefinedMenuItem::cut",
            "PredefinedMenuItem::copy",
            "PredefinedMenuItem::paste",
            "PredefinedMenuItem::select_all",
            "&edit_menu",
        ] {
            assert!(body.contains(item), "macOS menu is missing {item}:\n{body}");
        }
    }

    #[test]
    fn rotate_log_moves_oversized_file_and_keeps_small_file() {
        let dir = std::env::temp_dir().join(format!("strata-rotate-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("temp dir");
        let log = dir.join("service.log");
        let prev = dir.join("service.log.1");

        // Under threshold: untouched.
        fs::write(&log, b"small").expect("write small");
        rotate_log(&log, 16);
        assert_eq!(fs::read(&log).expect("read small"), b"small");
        assert!(!prev.exists());

        // At or over threshold: rotated to .1, overwriting any older .1.
        fs::write(&prev, b"oldest").expect("write oldest");
        fs::write(&log, b"0123456789abcdef").expect("write full");
        rotate_log(&log, 16);
        assert!(!log.exists());
        assert_eq!(fs::read(&prev).expect("read rotated"), b"0123456789abcdef");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_uses_the_configured_database_directory_and_keeps_three_snapshots() {
        let data = std::env::temp_dir().join(format!("strata-custom-db-{}", std::process::id()));
        let _ = fs::remove_dir_all(&data);
        let dir = data.join("custom");
        fs::create_dir_all(dir.join("backups")).unwrap();
        fs::write(data.join("events.db"), b"untouched").unwrap();
        fs::write(dir.join("backups/saved.db"), b"saved").unwrap();
        let db = dir.join("work.db");
        for stamp in ["01", "02", "03", "04"] {
            for suffix in ["", "-wal", "-shm"] {
                fs::write(dir.join(format!("work.db{suffix}")), stamp).unwrap();
            }
            let moved = super::restore_backup_files_to_db(
                &data, &db, "saved.db", stamp, |src, dst| fs::copy(src, dst),
            ).unwrap();
            assert_eq!(moved, format!("work.db.broken-{stamp}"));
        }
        assert_eq!(fs::read(data.join("events.db")).unwrap(), b"untouched");
        assert_eq!(fs::read(&db).unwrap(), b"saved");
        for suffix in ["", "-wal", "-shm"] {
            let path = |stamp| dir.join(format!("work.db{suffix}.broken-{stamp}"));
            assert!(!path("01").exists());
            for stamp in ["02", "03", "04"] {
                assert_eq!(fs::read_to_string(path(stamp)).unwrap(), stamp);
            }
        }
        assert!(!dir.join("work.db-wal").exists());
        assert!(!dir.join("work.db-shm").exists());
        fs::remove_dir_all(data).unwrap();
    }

    #[test]
    fn restore_backup_sets_current_files_aside_and_copies_backup() {
        let dir = std::env::temp_dir().join(format!("strata-restore-ok-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("backups")).expect("backups dir");
        fs::write(dir.join("events.db"), b"broken-db").expect("db");
        fs::write(dir.join("events.db-wal"), b"broken-wal").expect("wal");
        fs::write(dir.join("backups/events-20261220-090000.db"), b"good-backup").expect("backup");

        let moved = restore_backup_files(&dir, "events-20261220-090000.db", "20261220-120000")
            .expect("restore ok");
        assert_eq!(moved, "events.db.broken-20261220-120000");
        assert_eq!(fs::read(dir.join("events.db")).expect("new db"), b"good-backup");
        assert!(!dir.join("events.db-wal").exists());
        assert_eq!(
            fs::read(dir.join("events.db.broken-20261220-120000")).expect("aside db"),
            b"broken-db"
        );
        assert_eq!(
            fs::read(dir.join("events.db-wal.broken-20261220-120000")).expect("aside wal"),
            b"broken-wal"
        );

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn restore_backup_rolls_back_when_copy_fails_and_rejects_bad_names() {
        let dir = std::env::temp_dir().join(format!("strata-restore-fail-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(dir.join("backups")).expect("backups dir");
        fs::write(dir.join("events.db"), b"original-db").expect("db");
        fs::write(dir.join("events.db-wal"), b"original-wal").expect("wal");
        fs::write(dir.join("backups/good.db"), b"backup").expect("backup");

        assert!(restore_backup_files(&dir, "../evil.db", "t1").is_err());
        assert!(restore_backup_files(&dir, "not-a-db.txt", "t1").is_err());

        let err = restore_backup_files_with(&dir, "good.db", "t2", |_src, dst| {
            let _ = fs::write(dst, b"partial");
            Err(std::io::Error::new(std::io::ErrorKind::Other, "disk full"))
        });
        assert!(err.is_err());
        assert_eq!(fs::read(dir.join("events.db")).expect("restored orig"), b"original-db");
        assert_eq!(fs::read(dir.join("events.db-wal")).expect("restored wal"), b"original-wal");
        assert!(!dir.join("events.db.broken-t2").exists());

        record_shell_error(&dir, "shell.port_in_use", "port 7700 busy", "env");
        let recorded = fs::read_to_string(dir.join("diagnostics/shell-errors.jsonl")).expect("jsonl");
        assert!(recorded.contains("shell.port_in_use"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn embedded_opencode_starts_only_after_service_is_ready() {
        let src = include_str!("main.rs");
        let start = src.find("fn bring_up_inner").expect("bring_up_inner");
        let body = &src[start..];
        let end = body.find("\n/// A webview download").unwrap_or(body.len());
        let body = &body[..end];
        let planned_at = body
            .find("plan_opencode_supervisor(")
            .expect("plan_opencode_supervisor in bring_up_inner");
        let wait_at = body
            .find("wait_service_ready(")
            .expect("wait_service_ready in bring_up_inner");
        let handshake_at = body
            .find("fs::write(&handshake")
            .expect("handshake write in bring_up_inner");
        let started_at = body
            .find("start_opencode_supervisor(")
            .expect("start_opencode_supervisor in bring_up_inner");
        assert!(
            planned_at < wait_at,
            "opencode must be planned before spawning the service so STRATA_OPENCODE_* env is populated"
        );
        assert!(
            wait_at < started_at && handshake_at < started_at,
            "embedded opencode must not spawn until the service is ready and the handshake is written"
        );
    }
}
