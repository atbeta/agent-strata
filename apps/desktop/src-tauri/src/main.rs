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
    health_ok, plan_with_port, previous_port, random_password, read_api_version, read_mode,
    reap_opencode_on_port, resolve_bin, resolve_mode, serve_args, service_env, supervise,
    write_pid, write_pid_plain, write_runtime, write_status, write_status_with_generation,
    Attention, OpencodeApiVersion, OpencodeMode, OpencodePlan, OpencodeState, Spawned, AUTH_PROMPT,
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
    for key in ["HOME", "USERPROFILE"] {
        if let Ok(value) = std::env::var(key) {
            if !value.is_empty() {
                return PathBuf::from(value);
            }
        }
    }
    PathBuf::from(".")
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
/// Bounded and short: this runs on the setup path, and the window must not be
/// held shut by a backend that is not going to come up. Five seconds is enough
/// for a cold Bun start on a slow disk and short enough that a failure is
/// reported while the reader is still looking at the window.
fn wait_service_ready(port: u16, deadline: Duration) -> bool {
    let start = Instant::now();
    loop {
        if service_healthy(port) {
            return true;
        }
        if start.elapsed() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

/// Wait for a port nothing is listening on, or give up.
///
/// A kill being sent is not the socket being released: the process can still
/// be exiting while the port is held, and a rebind in that window lands on
/// `EADDRINUSE` again — which is exactly the race the caller just resolved.
fn wait_port_free(port: u16, deadline: Duration) -> bool {
    let start = Instant::now();
    loop {
        if !port_open(port) {
            return true;
        }
        if start.elapsed() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn open_log(path: &Path) -> Option<File> {
    OpenOptions::new().create(true).append(true).open(path).ok()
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
        // Raw bytes, not `lines()`: one byte that is not UTF-8 — a colour
        // code fragment, a localised tool's output — makes `lines()` fail the
        // whole stream, and this thread exiting drops the child's pipe. From
        // then on the service writes into a closed pipe, which is fatal to it.
        let mut reader = BufReader::new(reader);
        let mut buf: Vec<u8> = Vec::new();
        loop {
            buf.clear();
            match reader.read_until(b'\n', &mut buf) {
                Ok(0) => break,
                Ok(_) => {
                    while matches!(buf.last(), Some(b'\n' | b'\r')) {
                        buf.pop();
                    }
                    log_line(&log, &String::from_utf8_lossy(&buf));
                }
                Err(e) if e.kind() == std::io::ErrorKind::Interrupted => continue,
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
    match cmd.spawn() {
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

/// Plan the embedded server and start the thread that keeps it alive.
///
/// The same path runs at launch and when the settings page asks for a server
/// nothing supervises — a mode switched mid-run, or a supervisor that gave
/// up. The plan comes back with the thread so the launch path can still hand
/// the address to the service it is about to spawn.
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
                    let ok = health_ok(&p.url, &p.username, &p.password, api_version);
                    if ok && !reprobed.swap(true, Ordering::SeqCst) {
                        // Written before `supervise` records Running, so the
                        // next launch read cannot see the stale error either.
                        let fresh = detect_runtime(&reprobe_data, OpencodeMode::Embed, api_version);
                        let _ = write_runtime(&runtime_path, &fresh);
                    }
                    ok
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
        );
    });
    Some((handle, handle_plan))
}

impl Sidecars {
    fn start() -> Self {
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
        // Taken or not, the shell keeps this struct. A retry spawns into it;
        // replacing the managed state is not something the shell can do.
        let _ = sidecars.bring_up();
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
        // The watchdog shares this path, and it must not win a race against
        // quit: a service spawned during shutdown is nobody's to reap.
        if self.shutdown.load(Ordering::SeqCst) {
            return Err("the shell is shutting down".into());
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
                // The signal being delivered is not the port being free: the
                // stale process is still exiting while its socket is held, and
                // the check below would read that as a port somebody else owns.
                wait_port_free(port, Duration::from_secs(5));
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
        // Whether a supervisor thread is alive right now. On a mid-run respawn
        // it is, and the pid file then names the opencode that supervisor is
        // running this minute — reaping it would interrupt every session the
        // live server is carrying. The same answer decides below whether the
        // Embed branch attaches to that server or starts one.
        let supervised = self
            .supervise
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .is_some_and(|handle| !handle.is_finished());
        if !supervised {
            if let Some(pid) = cleanup_stale_opencode(&pid_path) {
                eprintln!("agent-strata: stopped stale opencode process {pid}");
                log_note(&log, &format!("stopped stale opencode process {pid}"));
            }
        }

        let status_path = data.join("opencode-status.json");
        // Installed for every mode, and outside the match below on purpose: the
        // whole point of a global plugin is that the OpenCode the reader started
        // themselves gets it too. Installing it only in the embed branch was the
        // bug — the external server never saw the tools, so the model kept
        // reaching for `Start-Process`.
        let api_version = read_api_version(&data.join("desktop.json"));
        if let Some(dir) = plugin_install::opencode_config_dir() {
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
                if supervised {
                    if let Some(env) = self.opencode_service_env() {
                        extras.extend(env);
                    }
                } else if let Some((handle, planned)) = spawn_opencode_supervisor(
                    &data,
                    &log,
                    port,
                    &api_token,
                    self.shutdown.clone(),
                    self.restart.clone(),
                    self.opencode.clone(),
                    self.login.clone(),
                ) {
                    extras.extend(service_env(&planned));
                    *self.opencode_plan.lock().unwrap_or_else(|e| e.into_inner()) = Some(planned);
                    *self.supervise.lock().unwrap_or_else(|e| e.into_inner()) = Some(handle);
                }
            }
        }

        let mut envs: Vec<(&str, String)> = vec![
            ("STRATA_DB", db),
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
                if wait_service_ready(port, Duration::from_secs(5)) {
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
                        _ => format!("service on port {port} did not answer within 5s"),
                    };
                    eprintln!("agent-strata: {detail}");
                    log_note(&log, &detail);
                    reap(&mut child);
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
#[tauri::command]
fn retry_service(state: tauri::State<Sidecars>) -> Result<(), String> {
    state.bring_up()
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

/// Open the log the shell and the embedded server share. The path is fixed,
/// not passed in: this is a doctor button, not a general file opener.
#[tauri::command]
fn open_log_file() -> Result<String, String> {
    let path = data_dir().join("service.log");
    if !path.is_file() {
        return Err("the log file has not been created yet".into());
    }
    open_path(&path).map_err(|e| format!("could not open {}: {e}", path.display()))?;
    Ok(path.to_string_lossy().into_owned())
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

// Service watchdog.
//
// A service that exits mid-run — or wedges so hard it stops answering
// `/health` — used to stay down: nothing restarted it, and the page sat on
// 「无法连接到本地服务」 until the whole app was relaunched. The watchdog
// thread below observes the child every few seconds and this type decides
// what an observation means, pure and unit-testable.

/// What one look at the service child found.
enum Observed {
    /// No child in the slot — a previous respawn never produced one.
    Missing,
    /// The child is gone; the text is its exit status.
    Exited(String),
    /// The child is running; `healthy` is whether `/health` just answered.
    Alive { healthy: bool },
}

enum WatchStep {
    Nothing,
    /// Start the service again; nothing is running.
    Respawn(String),
    /// Kill the running child and start again; it is up but not answering.
    Restart(String),
}

#[derive(Default)]
struct ServiceWatch {
    /// Whether the service has been up and healthy once in this run. Before
    /// that, a missing or dead service is the startup gate's problem — its
    /// portInUse screen and retry button — and the watchdog stays out of it.
    seen_up: bool,
    /// Consecutive unhealthy probes of a running child. Counted, not timed:
    /// a machine sleep must not read as sixty seconds of silence.
    misses: u32,
    /// Consecutive failed respawns, driving the backoff.
    failures: u32,
    /// The next moment a respawn may be attempted after a failure.
    retry_at: Option<Instant>,
}

impl ServiceWatch {
    fn step(&mut self, observed: Observed, now: Instant) -> WatchStep {
        match observed {
            Observed::Alive { healthy: true } => {
                self.seen_up = true;
                self.misses = 0;
                // A probe that finds the process still answering is what ends a
                // crash loop. Clearing the backoff at the moment of spawn is
                // how a process that starts and exits within one poll stays
                // on a tight restart.
                self.failures = 0;
                self.retry_at = None;
                WatchStep::Nothing
            }
            Observed::Alive { healthy: false } => {
                if !self.seen_up {
                    return WatchStep::Nothing;
                }
                self.misses += 1;
                if self.misses >= 20 {
                    self.misses = 0;
                    WatchStep::Restart(
                        "service has not answered /health for 60s; restarting it".into(),
                    )
                } else {
                    WatchStep::Nothing
                }
            }
            Observed::Exited(status) => {
                if !self.seen_up {
                    return WatchStep::Nothing;
                }
                if let Some(at) = self.retry_at {
                    if now < at {
                        return WatchStep::Nothing;
                    }
                }
                // This exit may be restarted now. The next one waits, so a
                // process that comes up and dies again does not respawn on
                // every poll.
                self.failures += 1;
                self.retry_at = Some(now + Self::backoff_after(self.failures));
                WatchStep::Respawn(format!(
                    "service exited unexpectedly ({status}); starting it again"
                ))
            }
            Observed::Missing => {
                if !self.seen_up {
                    return WatchStep::Nothing;
                }
                match self.retry_at {
                    Some(at) if now < at => WatchStep::Nothing,
                    _ => WatchStep::Respawn(
                        "service is not running; starting it again".into(),
                    ),
                }
            }
        }
    }

    /// The wait after the `failures`-th consecutive failed respawn:
    /// 5s doubling to a 60s cap, so a service that cannot start is retried
    /// without the log filling with spawn attempts.
    fn backoff_after(failures: u32) -> Duration {
        let shift = failures.saturating_sub(1).min(4);
        Duration::from_secs((5u64 << shift).min(60))
    }

    fn respawned(&mut self, ok: bool, now: Instant) {
        if ok {
            // The spawn itself is not evidence the process will stay up.
            // `Alive { healthy: true }` is, and that is what clears the wait.
            return;
        }
        self.failures += 1;
        self.retry_at = Some(now + Self::backoff_after(self.failures));
    }
}

/// The watchdog loop: observe the service child every three seconds, act on
/// what `ServiceWatch` decides. Everything slow — the health probe, the reap,
/// the respawn — happens outside the service lock, so the shutdown path is
/// never held up waiting for it. Returns for good once the shell is stopping.
fn watch_service(handle: tauri::AppHandle) {
    let mut watch = ServiceWatch::default();
    loop {
        std::thread::sleep(Duration::from_secs(3));
        let Some(state) = handle.try_state::<Sidecars>() else {
            return;
        };
        let sidecars: &Sidecars = state.inner();
        if sidecars.stopped.load(Ordering::SeqCst) || sidecars.shutdown.load(Ordering::SeqCst) {
            return;
        }
        let port = sidecars.service_port;
        // What the slot holds, decided under the lock. An exited child is
        // taken out here, so the slot going None is the record that a respawn
        // is owed — a second look cannot report the same exit twice.
        enum Look {
            Missing,
            Exited(String),
            Running,
        }
        let look = {
            let mut guard = sidecars.service.lock().unwrap_or_else(|e| e.into_inner());
            match guard.as_mut() {
                None => Look::Missing,
                Some(child) => match child.try_wait() {
                    Ok(Some(status)) => {
                        guard.take();
                        Look::Exited(status.to_string())
                    }
                    _ => Look::Running,
                },
            }
        };
        let observed = match look {
            Look::Missing => Observed::Missing,
            Look::Exited(status) => Observed::Exited(status),
            Look::Running => Observed::Alive {
                healthy: service_healthy(port),
            },
        };
        let reason = match watch.step(observed, Instant::now()) {
            WatchStep::Nothing => continue,
            WatchStep::Respawn(reason) => reason,
            WatchStep::Restart(reason) => {
                // A running child that stopped answering still holds the port,
                // so it is reaped before anything tries to bind again.
                let taken = sidecars
                    .service
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .take();
                if let Some(mut child) = taken {
                    reap(&mut child);
                }
                reason
            }
        };
        let Some(log) = sidecars.log.clone() else {
            continue;
        };
        log_note(&log, &reason);
        let result = sidecars.bring_up();
        // Quit can land while the respawn was waiting on the port or the
        // health check; its reap found an empty slot, so this one is ours.
        if sidecars.shutdown.load(Ordering::SeqCst) {
            let late = sidecars.service.lock().unwrap_or_else(|e| e.into_inner()).take();
            if let Some(mut child) = late {
                reap(&mut child);
            }
            return;
        }
        let ok = result.is_ok();
        if ok {
            log_note(&log, &format!("service is back on port {port}"));
        }
        watch.respawned(ok, Instant::now());
        if let Err(e) = result {
            let wait = ServiceWatch::backoff_after(watch.failures).as_secs();
            log_note(&log, &format!("service restart failed: {e}; next try in {wait}s"));
        }
    }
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

/// The page's yes to the question `shell-quit-requested` asked. The flag is
/// what lets this exit back through the same handlers unchallenged: they
/// intercept requests the reader has not answered, and this one they have.
#[tauri::command]
fn confirm_quit(app: tauri::AppHandle) {
    QUIT_CONFIRMED.store(true, Ordering::SeqCst);
    app.exit(0);
}

fn main() {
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
            retry_service,
            open_log_file,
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
                    app.exit(0);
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
            // item is a menu event here, not a termination there. Everything
            // else on the menu is the predefined set the synthesized one
            // carried, so the trade is invisible outside the Quit row.
            #[cfg(target_os = "macos")]
            {
                use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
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
                app.set_menu(Menu::with_items(app, &[&app_menu])?)?;
            }

            app.manage(Sidecars::start());
            let watch_handle = app.handle().clone();
            std::thread::spawn(move || watch_service(watch_handle));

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
        answer_login, auth_scan, open_log, reap, spawn, spawn_opencode_supervisor, Log, LoginPipe,
    };
    use std::os::unix::process::CommandExt;
    use std::process::{Command, Stdio};
    use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
    use std::sync::{Arc, Mutex};

    extern "C" {
        fn kill(pid: i32, sig: i32) -> i32;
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
        let start = src.find("did not answer within 5s").expect("failure branch");
        let body = &src[start..];
        let end = body.find("// The handshake").expect("branch end");
        let body = &body[..end];
        assert!(body.contains("reap(&mut child)"), "failure still kills only the service:\n{body}");
        assert!(!body.contains("child.kill()"), "failure kept the single-process kill:\n{body}");
    }

    #[test]
    fn invalid_utf8_does_not_end_the_log_stream() {
        let path = std::env::temp_dir().join(format!("strata-log-bytes-{}.log", std::process::id()));
        let _ = std::fs::remove_file(&path);
        let file = open_log(&path).expect("open log");
        let log: Log = Arc::new(Mutex::new(file));
        let mut child = spawn(
            &std::path::PathBuf::from("/bin/sh"),
            &["-c".to_string(), "printf 'a\\377\\nb\\n'".to_string()],
            &std::env::temp_dir(),
            &[],
            &log,
        )
        .expect("spawn sh");
        let _ = child.wait();
        // The reader thread runs off the child's exit; poll instead of guessing.
        let mut text = String::new();
        for _ in 0..100 {
            text = std::fs::read_to_string(&path).unwrap_or_default();
            if text.lines().any(|line| line.ends_with("| b")) {
                break;
            }
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        assert!(
            text.lines().any(|line| line.ends_with("| b")),
            "output after the invalid byte never reached the log:\n{text}"
        );
        let _ = std::fs::remove_file(&path);
    }

    #[test]
    fn wait_port_free_reports_only_once_the_listener_is_gone() {
        let listener = std::net::TcpListener::bind("127.0.0.1:0").expect("bind");
        let port = listener.local_addr().unwrap().port();
        assert!(!super::wait_port_free(port, std::time::Duration::from_millis(300)));
        std::thread::spawn(move || {
            std::thread::sleep(std::time::Duration::from_millis(200));
            drop(listener);
        });
        assert!(super::wait_port_free(port, std::time::Duration::from_secs(3)));
    }

    #[test]
    fn the_watchdog_ignores_a_service_that_never_came_up() {
        let mut watch = super::ServiceWatch::default();
        let now = std::time::Instant::now();
        assert!(matches!(
            watch.step(super::Observed::Missing, now),
            super::WatchStep::Nothing
        ));
        assert!(matches!(
            watch.step(super::Observed::Exited("exit status: 1".into()), now),
            super::WatchStep::Nothing
        ));
    }

    #[test]
    fn a_second_exit_inside_the_backoff_waits() {
        let mut watch = super::ServiceWatch::default();
        let now = std::time::Instant::now();
        watch.step(super::Observed::Alive { healthy: true }, now);
        assert!(matches!(
            watch.step(super::Observed::Exited("exit status: 1".into()), now),
            super::WatchStep::Respawn(_)
        ));
        assert!(matches!(
            watch.step(
                super::Observed::Exited("exit status: 1".into()),
                now + std::time::Duration::from_secs(4),
            ),
            super::WatchStep::Nothing
        ));
        assert!(matches!(
            watch.step(
                super::Observed::Exited("exit status: 1".into()),
                now + std::time::Duration::from_secs(5),
            ),
            super::WatchStep::Respawn(_)
        ));
    }

    #[test]
    fn the_watchdog_respawns_an_exit_after_the_service_was_up() {
        let mut watch = super::ServiceWatch::default();
        let now = std::time::Instant::now();
        watch.step(super::Observed::Alive { healthy: true }, now);
        assert!(matches!(
            watch.step(super::Observed::Exited("exit status: 1".into()), now),
            super::WatchStep::Respawn(_)
        ));
    }

    #[test]
    fn twenty_unhealthy_probes_restart_and_a_healthy_one_resets() {
        let mut watch = super::ServiceWatch::default();
        let now = std::time::Instant::now();
        watch.step(super::Observed::Alive { healthy: true }, now);
        for _ in 0..19 {
            assert!(matches!(
                watch.step(super::Observed::Alive { healthy: false }, now),
                super::WatchStep::Nothing
            ));
        }
        // A healthy probe in between resets the count.
        watch.step(super::Observed::Alive { healthy: true }, now);
        for _ in 0..19 {
            assert!(matches!(
                watch.step(super::Observed::Alive { healthy: false }, now),
                super::WatchStep::Nothing
            ));
        }
        assert!(matches!(
            watch.step(super::Observed::Alive { healthy: false }, now),
            super::WatchStep::Restart(_)
        ));
    }

    #[test]
    fn a_failed_respawn_backs_off_and_the_backoff_doubles_to_a_cap() {
        let mut watch = super::ServiceWatch::default();
        let start = std::time::Instant::now();
        watch.step(super::Observed::Alive { healthy: true }, start);
        watch.respawned(false, start);
        // Too early: nothing.
        assert!(matches!(
            watch.step(super::Observed::Missing, start + std::time::Duration::from_secs(4)),
            super::WatchStep::Nothing
        ));
        // Past the deadline: respawn.
        assert!(matches!(
            watch.step(super::Observed::Missing, start + std::time::Duration::from_secs(5)),
            super::WatchStep::Respawn(_)
        ));
        // 5s, 10s, 20s, 40s, then capped at 60s.
        let mut expected = vec![5u64, 10, 20, 40, 60, 60].into_iter();
        let mut watch = super::ServiceWatch::default();
        for _ in 0..6 {
            watch.respawned(false, start);
            let wait = watch.retry_at.unwrap() - start;
            assert_eq!(wait.as_secs(), expected.next().unwrap());
        }
        // Spawning successfully is not the process staying up. A later healthy
        // probe is what clears the wait.
        watch.respawned(true, start);
        assert!(watch.retry_at.is_some());
        watch.step(super::Observed::Alive { healthy: true }, start);
        assert_eq!(watch.failures, 0);
        assert!(watch.retry_at.is_none());
    }
}
