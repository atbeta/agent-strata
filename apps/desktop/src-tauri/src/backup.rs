//! Managed database restores, including preflight, rollback and snapshot retention.

use super::{data_dir, Sidecars};
use std::fs;
use std::path::{Path, PathBuf};

/// Restore `events.db` from a managed backup file while the service is stopped.
/// Leaves the embedded OpenCode server untouched; rolls back and restarts the
/// service if copying the backup fails.
#[tauri::command]
pub(super) fn restore_backup(
    state: tauri::State<Sidecars>,
    name: String,
) -> Result<serde_json::Value, String> {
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
        (Ok(_), Err(e)) => Err(format!(
            "backup restored, but service failed to restart: {e}"
        )),
        (Err(e), _) => Err(e),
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

#[cfg(test)]
mod tests {
    use super::restore_backup_files_to_db;
    use std::fs;
    use std::path::Path;

    fn restore_backup_files(data: &Path, name: &str, stamp: &str) -> Result<String, String> {
        restore_backup_files_to_db(data, &data.join("events.db"), name, stamp, |src, dst| {
            fs::copy(src, dst)
        })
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
            let moved = restore_backup_files_to_db(&data, &db, "saved.db", stamp, |src, dst| {
                fs::copy(src, dst)
            })
            .unwrap();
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
        fs::write(
            dir.join("backups/events-20261220-090000.db"),
            b"good-backup",
        )
        .expect("backup");

        let moved = restore_backup_files(&dir, "events-20261220-090000.db", "20261220-120000")
            .expect("restore ok");
        assert_eq!(moved, "events.db.broken-20261220-120000");
        assert_eq!(
            fs::read(dir.join("events.db")).expect("new db"),
            b"good-backup"
        );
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

        let err = restore_backup_files_to_db(
            &dir,
            &dir.join("events.db"),
            "good.db",
            "t2",
            |_src, dst| {
                let _ = fs::write(dst, b"partial");
                Err(std::io::Error::new(std::io::ErrorKind::Other, "disk full"))
            },
        );
        assert!(err.is_err());
        assert_eq!(
            fs::read(dir.join("events.db")).expect("restored orig"),
            b"original-db"
        );
        assert_eq!(
            fs::read(dir.join("events.db-wal")).expect("restored wal"),
            b"original-wal"
        );
        assert!(!dir.join("events.db.broken-t2").exists());

        let _ = fs::remove_dir_all(&dir);
    }
}
