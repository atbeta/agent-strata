#![cfg_attr(
    all(not(debug_assertions), target_os = "windows"),
    windows_subsystem = "windows"
)]

use std::io::Write;
use std::path::PathBuf;
use std::process::{Command, Stdio};

fn keeper_dir() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("..")
}

fn run(command: &str, payload: serde_json::Value) -> Result<serde_json::Value, String> {
    let dir = keeper_dir();
    let mut child = Command::new("bun")
        .arg(dir.join("src/cli.ts"))
        .arg(command)
        .current_dir(&dir)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|error| format!("无法启动 bun：{error}"))?;
    {
        let stdin = child.stdin.as_mut().ok_or("无法写入命令")?;
        stdin
            .write_all(payload.to_string().as_bytes())
            .map_err(|error| error.to_string())?;
    }
    let output = child.wait_with_output().map_err(|error| error.to_string())?;
    if !output.status.success() {
        let message = String::from_utf8_lossy(&output.stderr);
        let trimmed = message.trim();
        return Err(if trimmed.is_empty() {
            "命令失败".to_string()
        } else {
            trimmed.to_string()
        });
    }
    serde_json::from_slice(&output.stdout).map_err(|error| error.to_string())
}

#[tauri::command]
fn inspect(path: String, days: u32) -> Result<serde_json::Value, String> {
    run("inspect", serde_json::json!({ "path": path, "days": days }))
}

#[tauri::command]
fn archive(path: String, days: u32) -> Result<serde_json::Value, String> {
    run("archive", serde_json::json!({ "path": path, "days": days }))
}

#[tauri::command]
fn vacuum(path: String) -> Result<serde_json::Value, String> {
    run("vacuum", serde_json::json!({ "path": path }))
}

#[tauri::command]
fn search(path: String, q: String) -> Result<serde_json::Value, String> {
    run("search", serde_json::json!({ "path": path, "q": q }))
}

#[tauri::command]
fn read_session(path: String, session_id: String, days: u32) -> Result<serde_json::Value, String> {
    run(
        "read",
        serde_json::json!({ "path": path, "sessionId": session_id, "days": days }),
    )
}

fn main() {
    tauri::Builder::default()
        .plugin(tauri_plugin_dialog::init())
        .invoke_handler(tauri::generate_handler![inspect, archive, vacuum, search, read_session])
        .run(tauri::generate_context!())
        .expect("opencode keeper window failed");
}
