// The Chrome extension that ships inside the desktop app.
//
// The extension is built by `bun run extension` and its files are embedded at
// compile time by build.rs. On start — and whenever the settings page asks —
// the shell writes them to a stable per-user folder Chrome can load as an
// unpacked extension. That is the internal distribution path: no store, no
// download, no installer changes beyond this module.
//
// The folder is stable on purpose. Chrome remembers the absolute path of a
// loaded unpacked extension, so moving it on every update would leave Chrome
// pointing at the old copy; writing in place lets the reader simply press
// "Reload" in chrome://extensions after an app update.

use std::fs;
use std::path::{Path, PathBuf};

include!(concat!(env!("OUT_DIR"), "/extension_files.rs"));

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
/// Files whose bytes already match are left untouched. Changed files are
/// written to a sibling temp file and renamed over the old one, so Chrome
/// never sees a half-written script.
pub fn install(data_dir: &Path) -> std::io::Result<PathBuf> {
    let dir = folder(data_dir);
    fs::create_dir_all(&dir)?;
    for (relative, bytes) in EXTENSION_FILES {
        let path = dir.join(relative);
        if let Some(parent) = path.parent() {
            fs::create_dir_all(parent)?;
        }
        if fs::read(&path).map(|existing| existing == *bytes).unwrap_or(false) {
            continue;
        }
        let mut temp = path.as_os_str().to_os_string();
        temp.push(".tmp");
        let temp = PathBuf::from(temp);
        fs::write(&temp, bytes)?;
        // std::fs::rename replaces an existing file on Unix but not on Windows.
        #[cfg(target_os = "windows")]
        {
            let _ = fs::remove_file(&path);
        }
        fs::rename(&temp, &path)?;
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
        assert!(manifest.contains("Strata Handoff"));

        // A file that was edited or truncated is put back on the next start.
        fs::write(dir.join("popup.html"), b"broken").expect("damage the copy");
        install(&data).expect("reinstall");
        assert!(fs::read_to_string(dir.join("popup.html")).expect("popup").contains("Strata Handoff"));

        let _ = fs::remove_dir_all(&data);
    }
}
