// The Chrome extension that ships inside the desktop app.
//
// The extension is built by `bun run extension` and its files are embedded at
// compile time by build.rs. At process start — before any window exists — and
// whenever the settings page asks, the shell writes them to a stable per-user
// folder Chrome can load as an unpacked extension. That is the internal
// distribution path: no store, no download, no installer changes beyond this
// module.
//
// The folder is stable on purpose. Chrome remembers the absolute path of a
// loaded unpacked extension, so moving it on every update would leave Chrome
// pointing at the old copy; writing in place lets the reader simply press
// "Reload" in chrome://extensions after an app update.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::Mutex;
use std::thread;
use std::time::{Duration, SystemTime};

include!(concat!(env!("OUT_DIR"), "/extension_files.rs"));

/// One writer at a time: process start and a settings-page command can both
/// call `install`, and both writing the same file would race.
static INSTALL_LOCK: Mutex<()> = Mutex::new(());
static TEMP_SEQ: AtomicU64 = AtomicU64::new(0);

/// Short backoff when an AV / EDR / DLP minifilter holds a newly written file
/// briefly after close (most commonly on Windows).
const RETRY_DELAYS_MS: &[u64] = &[20, 40, 80, 160, 320];
/// Minimum age before a `<file>.<pid>.<seq>.tmp` belonging to another process
/// is treated as orphaned, so two concurrent shells sharing the data dir do
/// not delete each other's in-flight staging files.
const STALE_TEMP_AGE: Duration = Duration::from_secs(30);

fn is_retryable_fs_error(err: &io::Error) -> bool {
    if err.kind() == io::ErrorKind::Interrupted {
        return true;
    }
    #[cfg(windows)]
    {
        if matches!(
            err.kind(),
            io::ErrorKind::PermissionDenied | io::ErrorKind::AlreadyExists
        ) {
            return true;
        }
        // Windows: ERROR_ACCESS_DENIED (5), ERROR_SHARING_VIOLATION (32), ERROR_LOCK_VIOLATION (33).
        if matches!(err.raw_os_error(), Some(5 | 32 | 33)) {
            return true;
        }
    }
    false
}

fn retry_fs<F>(mut op: F) -> io::Result<()>
where
    F: FnMut() -> io::Result<()>,
{
    let mut last_err = match op() {
        Ok(()) => return Ok(()),
        Err(err) => err,
    };
    for &delay_ms in RETRY_DELAYS_MS {
        if !is_retryable_fs_error(&last_err) {
            return Err(last_err);
        }
        thread::sleep(Duration::from_millis(delay_ms));
        match op() {
            Ok(()) => return Ok(()),
            Err(err) => last_err = err,
        }
    }
    Err(last_err)
}

fn clear_readonly(path: &Path) {
    if let Ok(meta) = fs::metadata(path) {
        let mut perms = meta.permissions();
        if perms.readonly() {
            perms.set_readonly(false);
            let _ = fs::set_permissions(path, perms);
        }
    }
}

fn unique_temp_path(path: &Path) -> PathBuf {
    let seq = TEMP_SEQ.fetch_add(1, Ordering::Relaxed);
    let mut temp = path.as_os_str().to_os_string();
    temp.push(format!(".{}.{}.tmp", std::process::id(), seq));
    PathBuf::from(temp)
}

fn temp_owner_pid(name: &str) -> Option<u32> {
    let stem = name.strip_suffix(".tmp")?;
    let (before_seq, seq) = stem.rsplit_once('.')?;
    seq.parse::<u64>().ok()?;
    let (_, pid) = before_seq.rsplit_once('.')?;
    pid.parse::<u32>().ok()
}

fn is_fresh_foreign_temp(path: &Path, name: &str) -> bool {
    let Some(pid) = temp_owner_pid(name) else {
        return false;
    };
    if pid == std::process::id() {
        return false;
    }
    fs::metadata(path)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|mtime| SystemTime::now().duration_since(mtime).ok())
        .is_some_and(|age| age < STALE_TEMP_AGE)
}

/// Remove orphaned `*.tmp` files in `dir` left behind by an interrupted or
/// security-blocked previous install (such as a stranded `INSTALL.txt.tmp`).
fn clean_stale_temps(dir: &Path) {
    let Ok(entries) = fs::read_dir(dir) else {
        return;
    };
    for entry in entries.flatten() {
        let path = entry.path();
        if path.is_dir() {
            clean_stale_temps(&path);
            continue;
        }
        let Some(name) = path.file_name().and_then(|name| name.to_str()) else {
            continue;
        };
        if name.ends_with(".tmp") && !is_fresh_foreign_temp(&path, name) {
            clear_readonly(&path);
            let _ = fs::remove_file(&path);
        }
    }
}

/// Write `bytes` to `path`, tolerating antivirus / EDR / DLP minifilters.
///
/// - On a fresh install (`!path.exists()`), write directly to `path` rather
///   than staging through `*.tmp`: corporate DLP/EDR drivers often hook `.tmp`
///   files or block `.tmp` -> target renames. `manifest.json` is written last
///   so Chrome never sees a loadable folder before its scripts and icons exist.
/// - On an update (`path.exists()`), stage to a unique sibling temp file and
///   rename over `path` with short retries for transient AV scan locks. If
///   staging itself fails (e.g. ENOSPC), abort without touching the existing
///   good file. If `rename` fails (for example, an EDR/DLP policy forbids
///   `.tmp` renames), remove the temp file and fall back to overwriting `path`
///   directly instead of aborting the whole extension install.
fn write_file_resilient(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if !path.exists() {
        return retry_fs(|| fs::write(path, bytes));
    }

    let temp = unique_temp_path(path);
    if let Err(err) = retry_fs(|| fs::write(&temp, bytes)) {
        let _ = fs::remove_file(&temp);
        return Err(err);
    }

    let renamed = retry_fs(|| {
        clear_readonly(path);
        fs::rename(&temp, path)
    });
    if renamed.is_ok() {
        return Ok(());
    }
    let _ = fs::remove_file(&temp);

    retry_fs(|| {
        clear_readonly(path);
        fs::write(path, bytes)
    })
}

fn is_optional_file(relative: &str) -> bool {
    relative == "INSTALL.txt"
}

fn write_entry(dir: &Path, relative: &str, bytes: &[u8]) -> io::Result<()> {
    let path = dir.join(relative);
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    if fs::read(&path).map(|existing| existing == bytes).unwrap_or(false) {
        return Ok(());
    }
    write_file_resilient(&path, bytes)
        .map_err(|err| io::Error::new(err.kind(), format!("write {relative}: {err}")))
}

/// Where the shell materialises the extension for Chrome to load.
///
/// Under the app's data directory, not inside the app bundle: the bundle path
/// differs between dev and installed builds (and macOS may relocate the app),
/// while this folder stays the same for the life of the data directory.
pub fn folder(data_dir: &Path) -> PathBuf {
    data_dir.join("chrome-extension")
}

/// Write the embedded extension into `data_dir/chrome-extension`.
///
/// Files whose bytes already match are left untouched. Required assets are
/// written before `manifest.json` so a partial copy never looks loadable;
/// `INSTALL.txt` is human-only and written last on a best-effort basis so a
/// `.txt`-targeted DLP rule cannot prevent the extension itself from landing.
pub fn install(data_dir: &Path) -> io::Result<PathBuf> {
    let _guard = INSTALL_LOCK.lock().unwrap_or_else(|poisoned| poisoned.into_inner());
    let Some((_, manifest_bytes)) = EXTENSION_FILES
        .iter()
        .find(|(relative, _)| *relative == "manifest.json")
    else {
        return Err(io::Error::other("the bundled Chrome extension has no manifest"));
    };
    let dir = folder(data_dir);
    fs::create_dir_all(&dir)?;
    clean_stale_temps(&dir);

    for (relative, bytes) in EXTENSION_FILES {
        if *relative == "manifest.json" || is_optional_file(relative) {
            continue;
        }
        write_entry(&dir, relative, bytes)?;
    }
    write_entry(&dir, "manifest.json", manifest_bytes)?;

    for (relative, bytes) in EXTENSION_FILES {
        if !is_optional_file(relative) {
            continue;
        }
        if let Err(err) = write_entry(&dir, relative, bytes) {
            eprintln!("agent-strata: optional Chrome extension file skipped: {err}");
        }
    }

    // Never hand Chrome (or the settings page) a folder that cannot load.
    if !dir.join("manifest.json").is_file() {
        return Err(io::Error::other(
            "the Chrome extension folder has no manifest after install",
        ));
    }
    Ok(dir)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn install_writes_every_embedded_file_and_replaces_a_damaged_one() {
        let data = std::env::temp_dir().join(format!("strata-chrome-ext-{}", std::process::id()));
        let _ = fs::remove_dir_all(&data);
        let dir = install(&data).expect("install");
        assert_eq!(dir, data.join("chrome-extension"));
        for (relative, bytes) in EXTENSION_FILES {
            assert_eq!(
                fs::read(dir.join(relative)).expect("written file"),
                *bytes,
                "{relative} should match the embedded copy"
            );
        }
        let manifest = fs::read_to_string(dir.join("manifest.json")).expect("manifest");
        assert!(manifest.contains("\"manifest_version\": 3"));
        assert!(manifest.contains("\"debugger\""));
        assert!(manifest.contains("Agent Handoff"));

        // A file that was edited or truncated is put back on the next start.
        fs::write(dir.join("popup.html"), b"broken").expect("damage the copy");
        install(&data).expect("reinstall");
        assert!(fs::read_to_string(dir.join("popup.html")).expect("popup").contains("Agent Handoff"));

        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn install_fills_an_empty_folder_and_survives_concurrent_callers() {
        let data = std::env::temp_dir().join(format!("strata-chrome-ext-empty-{}", std::process::id()));
        let _ = fs::remove_dir_all(&data);
        // A folder left behind empty (the state a reader may have loaded in
        // Chrome) is filled on the next call.
        fs::create_dir_all(folder(&data)).expect("empty folder");
        install(&data).expect("fill");
        for (relative, bytes) in EXTENSION_FILES {
            assert_eq!(
                fs::read(folder(&data).join(relative)).expect("written file"),
                *bytes,
                "{relative} should match the embedded copy"
            );
        }
        // A missing file is put back; concurrent installs must not corrupt it.
        fs::remove_file(folder(&data).join("manifest.json")).expect("remove manifest");
        let handles: Vec<_> = (0..4)
            .map(|_| {
                let data = data.clone();
                std::thread::spawn(move || install(&data).expect("concurrent install"))
            })
            .collect();
        for handle in handles {
            handle.join().expect("thread");
        }
        assert!(folder(&data).join("manifest.json").is_file());
        assert!(fs::read_to_string(folder(&data).join("manifest.json"))
            .expect("manifest")
            .contains("\"manifest_version\": 3"));

        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn install_cleans_stale_tmp_and_survives_readonly_or_blocked_readme() {
        let data = std::env::temp_dir().join(format!("strata-chrome-ext-resilient-{}", std::process::id()));
        let _ = fs::remove_dir_all(&data);
        let dir = folder(&data);
        fs::create_dir_all(&dir).expect("create extension dir");

        // Simulate a stranded `INSTALL.txt.tmp` left by an earlier blocked rename,
        // plus an unwritable `INSTALL.txt` (directory collision) like a DLP-locked
        // `.txt` path: required extension files must still be installed cleanly.
        fs::write(dir.join("INSTALL.txt.tmp"), b"stranded").expect("stale tmp");
        fs::create_dir_all(dir.join("INSTALL.txt")).expect("block INSTALL.txt");

        install(&data).expect("install should succeed without INSTALL.txt");
        assert!(!dir.join("INSTALL.txt.tmp").exists(), "stale tmp should be cleaned up");
        assert!(dir.join("manifest.json").is_file());
        assert!(dir.join("background.js").is_file());

        // Read-only existing files are still updated cleanly.
        let popup = dir.join("popup.html");
        fs::write(&popup, b"old").expect("corrupt popup");
        let mut perms = fs::metadata(&popup).expect("meta").permissions();
        perms.set_readonly(true);
        fs::set_permissions(&popup, perms).expect("set readonly");

        install(&data).expect("install should overwrite readonly file");
        assert!(fs::read_to_string(&popup).expect("popup").contains("Agent Handoff"));

        // A fresh `<file>.<other-pid>.<seq>.tmp` belongs to another concurrent
        // shell process and must not be deleted during cleanup.
        let other_pid = std::process::id().wrapping_add(1);
        let foreign_tmp = dir.join(format!("background.js.{other_pid}.0.tmp"));
        fs::write(&foreign_tmp, b"in-flight").expect("foreign tmp");
        clean_stale_temps(&dir);
        assert!(foreign_tmp.exists(), "fresh foreign process temp must be preserved");
        let _ = fs::remove_file(&foreign_tmp);

        let _ = fs::remove_dir_all(&data);
    }

    #[test]
    fn write_file_resilient_does_not_truncate_existing_file_when_staging_fails() {
        let _guard = INSTALL_LOCK.lock().unwrap_or_else(|p| p.into_inner());
        let dir = std::env::temp_dir().join(format!("strata-chrome-ext-stage-{}", std::process::id()));
        let _ = fs::remove_dir_all(&dir);
        fs::create_dir_all(&dir).expect("dir");
        let target = dir.join("manifest.json");
        fs::write(&target, b"original-good-copy").expect("seed target");

        // Block the exact next unique temp path by placing a directory there so
        // staging `fs::write(&temp, ...)` fails without touching `target`.
        let next_seq = TEMP_SEQ.load(Ordering::Relaxed);
        let mut blocker = target.as_os_str().to_os_string();
        blocker.push(format!(".{}.{}.tmp", std::process::id(), next_seq));
        fs::create_dir_all(&blocker).expect("block temp path");

        let err = write_file_resilient(&target, b"new-copy");
        assert!(err.is_err(), "staging write failure should propagate");
        assert_eq!(
            fs::read(&target).expect("target intact"),
            b"original-good-copy",
            "existing file must stay intact when staging fails"
        );

        let _ = fs::remove_dir_all(&dir);
    }
}
