//! Shell logging, child output stream scanning, and domain login pipe helpers.

use super::embed::{self, Attention, AUTH_PROMPT, AUTH_REFUSED};
use super::home_dir;
use std::fs::{self, File, OpenOptions};
use std::io::{BufRead, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::process::ChildStdin;
use std::sync::atomic::{AtomicBool, AtomicU32, AtomicU8, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

const MAX_LOG_BYTES: u64 = 5 * 1024 * 1024;

pub(super) type Log = Arc<Mutex<File>>;

/// Watches a child's raw stdout/stderr before the log sees it. Chunks arrive
/// unsplit — a prompt that never ends in a newline still reaches the watcher.
pub(super) type Scan = Arc<dyn Fn(&[u8]) + Send + Sync>;

/// A stdin kept open for the fork's login prompt, plus the stage the output
/// scanner reports into. Answering the prompt writes to `stdin` and drops
/// `stage` back to 1 so a previous refusal clears while it is checked.
pub(super) struct LoginPipe {
    pub(super) stdin: ChildStdin,
    pub(super) stage: Arc<AtomicU8>,
    pub(super) prompts: Arc<AtomicU32>,
    /// Whether the prompt is drawn by a TUI rather than read line by line.
    pub(super) tui: Arc<AtomicBool>,
}

/// Rotate `service.log` to `service.log.1` when it reaches `max_bytes`.
/// Keeps at most two files (`.log` and `.log.1`). Errors are ignored so a
/// rotation glitch never blocks startup.
pub(super) fn rotate_log(path: &Path, max_bytes: u64) {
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

pub(super) fn open_log(path: &Path) -> Option<File> {
    rotate_log(path, MAX_LOG_BYTES);
    OpenOptions::new().create(true).append(true).open(path).ok()
}

/// Append a structured shell-side error into `diagnostics/shell-errors.jsonl`.
/// The local service ingests and clears this file at startup so shell failures
/// join the same aggregated error record as service and UI errors.
pub(super) fn record_shell_error(data: &Path, code: &str, message: &str, kind: &str) {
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

/// Keep a file to its owner (0600 on Unix; directory ACL inheritance on Windows).
#[cfg(unix)]
pub(super) fn owner_only(path: &Path) {
    use std::os::unix::fs::PermissionsExt;
    let _ = fs::set_permissions(path, fs::Permissions::from_mode(0o600));
}

#[cfg(not(unix))]
pub(super) fn owner_only(_path: &Path) {}

/// One line, one timestamp, one lock. Child stdout and stderr both come
/// through here, so a log line cannot be split by the other stream.
pub(super) fn log_line(log: &Log, line: &str) {
    let stamp = chrono::Local::now().format("%Y-%m-%d %H:%M:%S");
    if let Ok(mut file) = log.lock() {
        let _ = writeln!(file, "{stamp} | {line}");
    }
}

pub(super) fn log_note(log: &Log, line: &str) {
    log_line(log, line);
}

pub(super) fn log_startup_env(log: &Log, data_dir: &Path, opencode_config_dir: Option<&Path>) {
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

pub(super) fn log_chrome_extension_error(data: &Path, error: &std::io::Error) {
    let message = format!("agent-strata: could not prepare the Chrome extension: {error}");
    eprintln!("{message}");
    record_shell_error(data, "chrome_extension_install", &message, "error");
    if let Some(file) = open_log(&data.join("service.log")) {
        let log = Arc::new(Mutex::new(file));
        log_line(&log, &message);
    }
}

pub(super) fn pipe_to_log<R: Read + Send + 'static>(reader: R, log: Log) {
    std::thread::spawn(move || {
        for line in BufReader::new(reader).lines() {
            match line {
                Ok(line) => log_line(&log, &line),
                Err(_) => break,
            }
        }
    });
}

#[cfg(test)]
pub(super) fn auth_scan(
    stage: Arc<AtomicU8>,
    prompts: Arc<AtomicU32>,
    tui: Arc<AtomicBool>,
) -> Scan {
    auth_scan_into(stage, prompts, tui, Arc::new(Mutex::new(None)))
}

pub(super) fn auth_scan_into(
    stage: Arc<AtomicU8>,
    prompts: Arc<AtomicU32>,
    tui: Arc<AtomicBool>,
    attention: Arc<Mutex<Option<Attention>>>,
) -> Scan {
    let tail = Mutex::new(String::new());
    Arc::new(move |chunk: &[u8]| {
        if chunk.contains(&0x1b) {
            tui.store(true, Ordering::SeqCst);
        }
        let mut tail = tail.lock().unwrap_or_else(|e| e.into_inner());
        let hay = format!("{}{}", tail.as_str(), String::from_utf8_lossy(chunk));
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
        if let Some(found) = embed::classify(&hay) {
            if let Ok(mut slot) = attention.lock() {
                *slot = Some(found);
            }
        }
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
pub(super) fn pipe_to_log_scanned<R: Read + Send + 'static>(mut reader: R, log: Log, scan: Scan) {
    std::thread::spawn(move || {
        let mut buf = [0u8; 4096];
        let mut pending: Vec<u8> = Vec::new();
        let flush = |pending: &mut Vec<u8>, upto: usize, log: &Log| {
            let mut line: Vec<u8> = pending.drain(..=upto).collect();
            while matches!(line.last(), Some(b'\n' | b'\r')) {
                line.pop();
            }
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

pub(super) fn answer_login(
    login: &Mutex<Option<LoginPipe>>,
    username: &str,
    password: &str,
) -> Result<(), String> {
    let mut guard = login.lock().map_err(|_| "login state is poisoned")?;
    let Some(pipe) = guard.as_mut() else {
        return Err("the embedded OpenCode server is not waiting for a login".into());
    };
    let submit = if pipe.tui.load(Ordering::SeqCst) {
        "\r"
    } else {
        "\n"
    };
    let write = |stdin: &mut ChildStdin, value: &str| -> Result<(), String> {
        stdin
            .write_all(value.as_bytes())
            .and_then(|()| stdin.write_all(submit.as_bytes()))
            .and_then(|()| stdin.flush())
            .map_err(|e| format!("could not answer the login prompt: {e}"))
    };
    let prompts_seen = pipe.prompts.load(Ordering::SeqCst);
    write(&mut pipe.stdin, username)?;
    let deadline = Instant::now() + Duration::from_secs(3);
    while pipe.prompts.load(Ordering::SeqCst) <= prompts_seen && Instant::now() < deadline {
        std::thread::sleep(Duration::from_millis(50));
    }
    write(&mut pipe.stdin, password)?;
    pipe.stage.store(1, Ordering::SeqCst);
    Ok(())
}
