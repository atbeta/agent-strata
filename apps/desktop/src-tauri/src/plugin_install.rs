// The shell's own OpenCode plugin, installed into OpenCode's global config.
//
// OpenCode loads every file under `<config>/plugin/`, so writing it there gives
// the tools to every server the user runs — not only the one this shell
// launched. An OpenCode with no shell hands it to anyone is why the plugin
// checks for a live service before doing anything, and why the handshake file
// beside it tells it where that service is. For the server we spawn ourselves
// the plugin is also named through `OPENCODE_CONFIG_CONTENT`, which covers a
// config directory that is not writable.
//
// The shim asks the service which tools exist. A capability added to the
// service appears here without this module changing, which is the whole reason
// it is a shim rather than one installed plugin per capability. v1 and v2 need
// different export shapes, so a v2 server also gets `strata-shim-v2.ts`; a v1
// server has that file removed.
//
// Why a file rather than an inline spec: OpenCode resolves plugin specs
// relative to the config file that declared them, and a `file://` URL is the
// one form that needs no such context.

use std::path::{Path, PathBuf};

/// The plugin source, compiled into the shell.
///
/// Four levels up: this file is `apps/desktop/src-tauri/src/`, and the plugin
/// lives at the repository root. `include_str!` resolves relative to the file
/// that names it, not to the crate root — a wrong depth here is a build error,
/// not a runtime one, which is the right place for it to fail.
pub const STRATA_SHIM: &str = include_str!("../../../../plugins/strata-shim.ts");

/// The OpenCode 2 shim. A v2 server rejects the function export above; this
/// file is an `{ id, setup }` object. It is written only for a v2 server and
/// removed again for v1, because both files share one plugin directory.
pub const STRATA_SHIM_V2: &str = include_str!("../../../../plugins/strata-shim-v2.ts");

/// What the shim is called on disk.
///
/// Kept stable: an installer upgrade rewrites this file in place, and a rename
/// would leave the old one behind for OpenCode to load beside the new one —
/// every tool registered twice, and the stale copy pointing at routes that may
/// no longer exist.
const SHIM_FILE: &str = "strata-shim.ts";

/// The v2 variant, beside the v1 file. A rename would leave the old copy loaded.
const SHIM_V2_FILE: &str = "strata-shim-v2.ts";

/// Plugins an earlier version installed and this one must remove.
///
/// OpenCode loads every file in the directory, so a leftover keeps offering
/// tools against a service that no longer answers them — `browser_*` from
/// 0.25.0–0.25.3, `dev-process.ts` from before the plugin platform.
const RETIRED: [&str; 2] = ["dev-process.ts", "browser.ts"];

/// Handshake files an earlier version wrote, one directory above the plugin.
///
/// The name changed from `strata-dev-process.json` to `strata-service.json`
/// when the per-capability plugin became one shim. The old file is not read by
/// anything now, but it sits beside the config holding a capability token from
/// a previous launch — a credential left on disk for no reader.
const RETIRED_HANDSHAKES: [&str; 1] = ["strata-dev-process.json"];

/// Where OpenCode keeps its global config.
///
/// OpenCode resolves `$XDG_CONFIG_HOME/opencode`, falling back to
/// `~/.config/opencode` on every platform — Windows included; it does not use
/// `%APPDATA%`. Mirroring that here matters twice: a plugin placed in
/// `<config>/plugin/` is loaded by every OpenCode the user starts (not only
/// the one this shell launched), and the MCP manager reads and writes the same
/// config files OpenCode loads.
fn opencode_config_dir_from(
    explicit: Option<&std::ffi::OsStr>,
    xdg: Option<&std::ffi::OsStr>,
    home: Option<&std::ffi::OsStr>,
) -> Option<PathBuf> {
    if let Some(dir) = explicit {
        if !dir.is_empty() {
            return Some(PathBuf::from(dir));
        }
    }
    if let Some(dir) = xdg {
        if !dir.is_empty() {
            return Some(PathBuf::from(dir).join("opencode"));
        }
    }
    home.filter(|value| !value.is_empty())
        .map(|home| PathBuf::from(home).join(".config").join("opencode"))
}

fn preferred_home<'a>(
    windows: bool,
    home: Option<&'a std::ffi::OsStr>,
    userprofile: Option<&'a std::ffi::OsStr>,
) -> Option<&'a std::ffi::OsStr> {
    let (first, second) = if windows {
        (userprofile, home)
    } else {
        (home, userprofile)
    };
    first
        .filter(|v| !v.is_empty())
        .or_else(|| second.filter(|v| !v.is_empty()))
}

pub fn opencode_config_dir() -> Option<PathBuf> {
    let explicit = std::env::var_os("OPENCODE_CONFIG_DIR");
    let xdg = std::env::var_os("XDG_CONFIG_HOME");
    let home_var = std::env::var_os("HOME");
    let userprofile_var = std::env::var_os("USERPROFILE");
    let home = preferred_home(
        cfg!(windows),
        home_var.as_deref(),
        userprofile_var.as_deref(),
    );
    opencode_config_dir_from(explicit.as_deref(), xdg.as_deref(), home)
}

/// The handshake a globally loaded plugin reads to find this service.
///
/// Beside the plugin, by construction: `<config>/plugin/strata-shim.ts` looks
/// for `<config>/strata-service.json`, so neither side has to agree on a
/// platform path.
pub fn handshake_path(config_dir: &Path) -> PathBuf {
    config_dir.join("strata-service.json")
}

/// Write the v1 shim and drop plugins this build no longer installs.
fn install_shared(dir: &Path) -> std::io::Result<PathBuf> {
    let folder = dir.join("plugin");
    std::fs::create_dir_all(&folder)?;
    let path = folder.join(SHIM_FILE);
    std::fs::write(&path, STRATA_SHIM)?;
    // Nothing this build no longer installs may keep loading. The removal is
    // best-effort: a file the user made read-only is not a reason to fail the
    // install that replaces the one next to it.
    for retired in RETIRED {
        let _ = std::fs::remove_file(folder.join(retired));
    }
    for retired in RETIRED_HANDSHAKES {
        let _ = std::fs::remove_file(dir.join(retired));
    }
    Ok(path)
}

/// Install the v1 plugin at `dir`, returning the file written.
///
/// A v2 shim left from a previous API selection is removed: a v1 server would
/// load every file in the directory, and an object export is not a v1 plugin.
pub fn install_plugin(dir: &Path) -> std::io::Result<PathBuf> {
    let path = install_shared(dir)?;
    let _ = std::fs::remove_file(dir.join("plugin").join(SHIM_V2_FILE));
    Ok(path)
}

/// Install both shims. The v2 server ignores the v1 file's failed load and
/// runs this one. The returned path is the v2 file.
pub fn install_v2_plugin(dir: &Path) -> std::io::Result<PathBuf> {
    let _ = install_shared(dir)?;
    let path = dir.join("plugin").join(SHIM_V2_FILE);
    std::fs::write(&path, STRATA_SHIM_V2)?;
    Ok(path)
}

/// `OPENCODE_CONFIG_CONTENT` for a server that should load our plugin.
///
/// Only `plugin` is set. Everything else the user configured stays in effect,
/// because OpenCode concatenates array fields rather than replacing them.
pub fn config_content(plugin: &Path) -> String {
    let url = file_url(plugin);
    let value = serde_json::json!({ "plugin": [url] });
    value.to_string()
}

fn percent_encode_path(text: &str) -> String {
    use std::fmt::Write as _;
    let mut out = String::with_capacity(text.len());
    for (idx, seg) in text.split('/').enumerate() {
        if idx > 0 {
            out.push('/');
        }
        // Keep a Windows drive letter (`C:`, `D:`) unencoded as the first segment.
        let bytes = seg.as_bytes();
        if idx == 0 && bytes.len() == 2 && bytes[0].is_ascii_alphabetic() && bytes[1] == b':' {
            out.push_str(seg);
            continue;
        }
        for &b in bytes {
            let unreserved = b.is_ascii_alphanumeric() || matches!(b, b'-' | b'.' | b'_' | b'~');
            if unreserved {
                out.push(b as char);
            } else {
                let _ = write!(out, "%{b:02X}");
            }
        }
    }
    out
}

/// A `file://` URL for a path, which is what OpenCode's plugin loader expects.
fn file_url(path: &Path) -> String {
    let text = path.to_string_lossy().replace('\\', "/");
    let encoded = percent_encode_path(&text);
    if encoded.starts_with('/') {
        format!("file://{encoded}")
    } else {
        // A Windows path such as `C:/Users/...` needs the third slash.
        format!("file:///{encoded}")
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_shim_asks_the_service_and_never_detaches() {
        // The properties this plugin exists for: it talks to the service, it
        // asks it what tools exist, and it spawns nothing of its own.
        assert!(STRATA_SHIM.contains("STRATA_SERVICE_URL"));
        assert!(STRATA_SHIM.contains("/plugins/tools"));
        assert!(STRATA_SHIM.contains("/hooks/before-tool"));
        assert!(!STRATA_SHIM.contains("Bun.spawn"));
        assert!(!STRATA_SHIM.contains("Start-Process -NoNewWindow -NoNewWindow"));
        // One export: OpenCode treats every export as a plugin. The count is
        // taken at line starts so the comment above it does not count.
        let exports = STRATA_SHIM
            .lines()
            .filter(|line| line.starts_with("export "))
            .count();
        assert_eq!(exports, 1);
        // No imports, because `@opencode-ai/plugin` is not resolvable where
        // this file is installed.
        assert!(!STRATA_SHIM.contains("from \""));
        assert!(!STRATA_SHIM.contains("from '"));
    }

    #[test]
    fn installing_writes_the_plugin_where_the_config_points() {
        let dir = std::env::temp_dir().join(format!("strata-plugin-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();

        let stale = dir.join("plugin").join("browser.ts");
        let older = dir.join("plugin").join("dev-process.ts");
        // The old handshake lives one level up and carries a token from the
        // launch that wrote it.
        let old_handshake = dir.join("strata-dev-process.json");
        std::fs::create_dir_all(stale.parent().unwrap()).unwrap();
        std::fs::write(&stale, "leftover browser plugin").unwrap();
        std::fs::write(&older, "leftover dev plugin").unwrap();
        std::fs::write(
            &old_handshake,
            "{\"url\":\"http://127.0.0.1:1\",\"token\":\"stale\"}",
        )
        .unwrap();
        let path = install_plugin(&dir).unwrap();
        assert!(path.is_file());
        assert_eq!(path.file_name().unwrap(), SHIM_FILE);
        let written = std::fs::read_to_string(&path).unwrap();
        assert_eq!(written, STRATA_SHIM);
        assert!(!stale.exists());
        assert!(!older.exists());
        assert!(!old_handshake.exists());

        // A second install overwrites rather than appending.
        std::fs::write(&path, "stale").unwrap();
        let again = install_plugin(&dir).unwrap();
        assert_eq!(std::fs::read_to_string(&again).unwrap(), STRATA_SHIM);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn the_handshake_is_beside_the_plugin() {
        // The shim finds it by walking up one directory from its own path.
        // Changing either side without the other breaks every global install.
        let dir = Path::new("/home/u/.config/opencode");
        assert_eq!(
            handshake_path(dir),
            Path::new("/home/u/.config/opencode/strata-service.json")
        );
        assert!(STRATA_SHIM.contains("strata-service.json"));
    }

    #[test]
    fn opencode_config_dir_follows_opencode_on_every_platform() {
        use std::ffi::OsStr;
        assert_eq!(
            opencode_config_dir_from(Some(OsStr::new("/custom")), None, Some(OsStr::new("/home/u"))),
            Some(PathBuf::from("/custom"))
        );
        assert_eq!(
            opencode_config_dir_from(None, Some(OsStr::new("/xdg")), Some(OsStr::new("/home/u"))),
            Some(PathBuf::from("/xdg/opencode"))
        );
        // Windows has USERPROFILE and no HOME: still `~/.config/opencode`, not
        // `%APPDATA%\opencode`, which OpenCode never reads.
        assert_eq!(
            opencode_config_dir_from(None, None, Some(OsStr::new("C:\\Users\\u"))),
            Some(PathBuf::from("C:\\Users\\u").join(".config").join("opencode"))
        );
        assert_eq!(opencode_config_dir_from(None, None, None), None);
    }

    #[test]
    fn the_v2_shim_is_one_object_export_with_no_imports() {
        assert!(STRATA_SHIM_V2.contains("id: \"strata\""));
        assert!(STRATA_SHIM_V2.contains("async setup"));
        assert!(STRATA_SHIM_V2.contains("STRATA_SERVICE_URL"));
        assert!(STRATA_SHIM_V2.contains("/plugins/tools"));
        assert!(STRATA_SHIM_V2.contains("/hooks/before-tool"));
        assert!(STRATA_SHIM_V2.contains("/hooks/system-prompt"));
        assert!(STRATA_SHIM_V2.contains("execute.before"));
        assert!(!STRATA_SHIM_V2.contains("Bun.spawn"));
        let exports = STRATA_SHIM_V2
            .lines()
            .filter(|line| line.starts_with("export "))
            .count();
        assert_eq!(exports, 1);
        assert!(!STRATA_SHIM_V2.contains("from \""));
        assert!(!STRATA_SHIM_V2.contains("from '"));
    }

    #[test]
    fn v2_install_writes_the_variant_and_v1_install_removes_it() {
        let dir = std::env::temp_dir().join(format!("strata-plugin-v2-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        let v2 = install_v2_plugin(&dir).unwrap();
        assert_eq!(v2.file_name().unwrap(), SHIM_V2_FILE);
        assert_eq!(std::fs::read_to_string(&v2).unwrap(), STRATA_SHIM_V2);
        assert!(dir.join("plugin").join(SHIM_FILE).is_file());

        let v1 = install_plugin(&dir).unwrap();
        assert!(v1.is_file());
        assert!(!v2.exists());
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn config_content_names_the_plugin_as_a_file_url() {
        let unix = config_content(Path::new(
            "/home/u/.local/share/strata/plugin/strata-shim.ts",
        ));
        assert!(unix.contains("file:///home/u/.local/share/strata/plugin/strata-shim.ts"));

        let windows = config_content(Path::new(
            "C:\\Users\\u\\AppData\\Roaming\\strata\\plugin\\strata-shim.ts",
        ));
        assert!(windows.contains("file:///C:/Users/u/AppData/Roaming/strata/plugin/strata-shim.ts"));
        // Backslashes would be read as escapes inside a JSON string.
        assert!(!windows.contains("\\\\"));
    }

    #[test]
    fn file_url_percent_encodes_spaces_reserved_chars_and_non_ascii_segments() {
        let win = file_url(Path::new(
            "D:\\Users\\张三 100%#1\\AppData\\strata\\plugin\\strata-shim.ts",
        ));
        assert_eq!(
            win,
            "file:///D:/Users/%E5%BC%A0%E4%B8%89%20100%25%231/AppData/strata/plugin/strata-shim.ts"
        );

        let unix = file_url(Path::new("/Users/my name/dir?v=1/strata-shim.ts"));
        assert_eq!(
            unix,
            "file:///Users/my%20name/dir%3Fv%3D1/strata-shim.ts"
        );
    }

    #[test]
    fn preferred_home_matches_platform_precedence() {
        use std::ffi::OsStr;
        let home = Some(OsStr::new("C:\\Users\\old"));
        let up = Some(OsStr::new("D:\\Users\\moved"));
        assert_eq!(preferred_home(true, home, up), up);
        assert_eq!(preferred_home(false, home, up), home);
        assert_eq!(preferred_home(true, home, Some(OsStr::new(""))), home);
        assert_eq!(preferred_home(false, Some(OsStr::new("")), up), up);
    }
}
