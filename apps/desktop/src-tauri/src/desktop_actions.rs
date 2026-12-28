//! Native dialogs and OS open actions for the desktop UI.

use super::{chrome_extension, data_dir};
use std::fs;
use std::path::{Path, PathBuf};
use std::process::Command;

/// A webview download lands in ~/Downloads without ever asking — WKWebView
/// does not show a save panel for blob URLs. The export button goes through
/// this instead: a real save panel, then the file written where it pointed.
/// Returns the chosen path, or None when the panel was dismissed.
#[tauri::command]
pub(super) async fn save_export(
    file_name: String,
    contents: Vec<u8>,
) -> Result<Option<String>, String> {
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

fn extension_dir() -> Result<PathBuf, String> {
    chrome_extension::install(&data_dir())
        .map_err(|error| format!("could not prepare the Chrome extension: {error}"))
}

/// The bundled Chrome extension, materialised for loading through
/// chrome://extensions → Load unpacked.
///
/// The settings page asks for this path to show it to the reader and calls
/// `open_chrome_extension_folder` when they press "open folder".
#[tauri::command]
pub(super) fn chrome_extension_folder() -> Result<String, String> {
    let dir = extension_dir()?;
    Ok(dir.to_string_lossy().into_owned())
}

#[tauri::command]
pub(super) fn open_chrome_extension_folder() -> Result<String, String> {
    let dir = extension_dir()?;
    open_path(&dir).map_err(|error| format!("could not open {}: {error}", dir.display()))?;
    Ok(dir.to_string_lossy().into_owned())
}

/// Open the log the shell and the embedded server share. The path is fixed,
/// not passed in: this is a doctor button, not a general file opener.
#[tauri::command]
pub(super) fn open_log_file() -> Result<String, String> {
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
pub(super) fn open_notification_settings() -> Result<(), String> {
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

#[cfg(any(test, target_os = "windows"))]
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

#[cfg(any(test, target_os = "windows"))]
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

#[cfg(test)]
mod tests {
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
        let src = include_str!("desktop_actions.rs");
        let start = src.find("fn open_path").expect("open_path");
        let body = &src[start..];
        let end = body.find("\nfn ").unwrap_or(body.len());
        let body = &body[..end];
        assert!(
            !body.contains("Command::new(\"cmd\")"),
            "open_path still goes through a console:\n{body}"
        );
    }
}
