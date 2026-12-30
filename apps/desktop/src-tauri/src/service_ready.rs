//! Startup probes for the local service. OpenCode has its own supervisor in embed.

use std::fs;
use std::io::{Read, Write};
use std::net::{SocketAddr, TcpStream};
use std::path::Path;
use std::process::Child;
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

pub(super) fn port_open(port: u16) -> bool {
    let Ok(addr) = format!("127.0.0.1:{port}").parse::<SocketAddr>() else {
        return false;
    };
    TcpStream::connect_timeout(&addr, Duration::from_millis(200)).is_ok()
}

/// Wait briefly for a port whose stale holder we just killed to finish closing.
///
/// Reaping a process does not guarantee the kernel has torn down its listening
/// socket before the next syscall; checking immediately caused false
/// `portInUse` failures on relaunch.
pub(super) fn wait_port_closed(port: u16, deadline: Duration, shutdown: &AtomicBool) -> bool {
    let start = Instant::now();
    loop {
        if shutdown.load(Ordering::SeqCst) {
            return false;
        }
        if !port_open(port) {
            return true;
        }
        if start.elapsed() >= deadline {
            return false;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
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
pub(super) const SERVICE_READY_TIMEOUT: Duration = Duration::from_secs(180);

pub(super) fn wait_service_ready(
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
pub(super) fn recent_service_crash_detail(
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

#[cfg(test)]
mod tests {
    use std::fs;
    #[cfg(unix)]
    use std::process::Command;
    #[cfg(unix)]
    use std::sync::atomic::AtomicBool;
    use std::time::Duration;
    #[cfg(unix)]
    use std::time::Instant;

    #[test]
    fn service_health_requires_a_successful_health_response() {
        use std::io::{BufRead, BufReader, Write};
        use std::net::TcpListener;

        for (status, expected) in [("200 OK", true), ("503 Unavailable", false)] {
            let listener = TcpListener::bind("127.0.0.1:0").unwrap();
            let port = listener.local_addr().unwrap().port();
            let server = std::thread::spawn(move || {
                let (mut socket, _) = listener.accept().unwrap();
                socket
                    .set_read_timeout(Some(Duration::from_secs(2)))
                    .unwrap();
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

    #[cfg(unix)]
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

    #[cfg(unix)]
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

    #[cfg(unix)]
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
    fn wait_port_closed_succeeds_once_listener_drops() {
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:0").unwrap();
        let port = listener.local_addr().unwrap().port();
        let shutdown = AtomicBool::new(false);
        let dropper = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(120));
            drop(listener);
        });
        assert!(super::wait_port_closed(
            port,
            Duration::from_secs(2),
            &shutdown
        ));
        dropper.join().unwrap();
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
}
