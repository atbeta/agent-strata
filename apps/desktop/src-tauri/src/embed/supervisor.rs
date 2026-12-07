use std::path::Path;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use super::model::{Attention, AttentionKind, OpencodePlan, OpencodeState};
use super::net::Probe;
use super::plan::backoff;
#[cfg(test)]
use super::store::read_status;
use super::store::{write_status_asking_for_plan, write_status_for_plan};

/// Refused probes before the child is killed: nobody is listening, so the
/// server is dead or broken past answering, and waiting changes nothing.
const REFUSED_LIMIT: u32 = 3;
/// Probes that came back unhealthy before the kill — an answer that was too
/// late, or one that arrived broken. A server that is up but not answering
/// well is still the owner of every run in flight — killing it trades those
/// runs for a clean start, so the budget for a recovery is minutes, not
/// seconds. At five seconds between probes this is about two minutes of
/// failing probes.
const UNHEALTHY_LIMIT: u32 = 24;
/// How many 200ms polls a process gets to accept a connection before it is
/// killed for never coming up. The first try is thirty seconds: a cold start
/// after an upgrade is often longer than eight, and that kill aborted the
/// run the reader had just sent. A retry of a process that already failed
/// stays at eight seconds, so a binary that will never start still gives up.
const FIRST_STARTUP_POLLS: u32 = 150;
const LATER_STARTUP_POLLS: u32 = 40;

pub struct Spawned {
    pub exited: Arc<AtomicBool>,
    pub kill: Box<dyn Fn() + Send>,
    /// 0 while serving, 1 parked at a login prompt, 2 after refused credentials.
    pub auth_stage: Option<Arc<std::sync::atomic::AtomicU8>>,
    /// The question recognised by this child's output scanner, if it is scanned.
    pub attention: Option<Arc<Mutex<Option<Attention>>>>,
}

pub fn supervise<S, H, W, N>(
    plan: OpencodePlan,
    status_path: &Path,
    spawn: S,
    healthy: H,
    wait: W,
    shutdown: Arc<AtomicBool>,
    restart: Arc<AtomicBool>,
    note: N,
) where
    S: Fn(&OpencodePlan) -> std::io::Result<Spawned>,
    H: Fn(&OpencodePlan) -> Probe,
    W: Fn(Duration),
    N: Fn(&str),
{
    let mut attempt: u32 = 0;
    let mut unsuccessful: u32 = 0;
    let write = |state, include_credentials| {
        write_status_for_plan(status_path, &plan, state, include_credentials)
    };

    loop {
        if shutdown.load(Ordering::SeqCst) {
            let _ = write(OpencodeState::Stopped, false);
            return;
        }
        restart.store(false, Ordering::SeqCst);
        let _ = write(OpencodeState::Starting, true);
        let spawned = match spawn(&plan) {
            Ok(child) => child,
            Err(_) => {
                let _ = write(OpencodeState::Stopped, false);
                return;
            }
        };
        let mut reached_running = false;

        if !spawned.exited.load(Ordering::SeqCst) {
            let mut polls = 0u32;
            let startup_polls = if unsuccessful == 0 {
                FIRST_STARTUP_POLLS
            } else {
                LATER_STARTUP_POLLS
            };
            let mut auth_written: i8 = -1;
            let mut asking: Option<String> = None;
            while polls < startup_polls && !spawned.exited.load(Ordering::SeqCst) {
                // A successful login can leave the stage marker stale, so health wins.
                if healthy(&plan) == Probe::Healthy {
                    let _ = write(OpencodeState::Running, true);
                    attempt = 0;
                    unsuccessful = 0;
                    reached_running = true;
                    break;
                }
                let attention = spawned
                    .attention
                    .as_ref()
                    .and_then(|slot| slot.lock().ok().and_then(|found| found.clone()));
                if let Some(attention) = attention {
                    if attention.kind != AttentionKind::Login {
                        let key = format!("{}:{}", attention.kind.as_str(), attention.message);
                        if asking.as_deref() != Some(key.as_str()) {
                            let _ = write_status_asking_for_plan(
                                status_path,
                                &plan,
                                OpencodeState::NeedsInput,
                                Some(attention),
                            );
                            asking = Some(key);
                        }
                        wait(Duration::from_millis(400));
                        if shutdown.load(Ordering::SeqCst) {
                            (spawned.kill)();
                            let _ = write(OpencodeState::Stopped, false);
                            return;
                        }
                        if restart.swap(false, Ordering::SeqCst) {
                            (spawned.kill)();
                            break;
                        }
                        continue;
                    }
                }
                let stage = spawned
                    .auth_stage
                    .as_ref()
                    .map(|s| s.load(Ordering::SeqCst))
                    .unwrap_or(0);
                if stage > 0 {
                    if auth_written != stage as i8 {
                        let _ = write(
                            if stage == 2 {
                                OpencodeState::AuthFailed
                            } else {
                                OpencodeState::AuthRequired
                            },
                            true,
                        );
                        auth_written = stage as i8;
                    }
                    wait(Duration::from_millis(400));
                    if shutdown.load(Ordering::SeqCst) {
                        (spawned.kill)();
                        let _ = write(OpencodeState::Stopped, false);
                        return;
                    }
                    if restart.swap(false, Ordering::SeqCst) {
                        (spawned.kill)();
                        break;
                    }
                    continue;
                }
                wait(Duration::from_millis(200));
                polls += 1;
                if shutdown.load(Ordering::SeqCst) {
                    (spawned.kill)();
                    let _ = write(OpencodeState::Stopped, false);
                    return;
                }
                if restart.swap(false, Ordering::SeqCst) {
                    (spawned.kill)();
                    break;
                }
            }

            if reached_running {
                let mut refused_streak = 0u32;
                let mut unhealthy_streak = 0u32;
                loop {
                    wait(Duration::from_secs(5));
                    if shutdown.load(Ordering::SeqCst) {
                        (spawned.kill)();
                        let _ = write(OpencodeState::Stopped, false);
                        return;
                    }
                    if restart.swap(false, Ordering::SeqCst) {
                        note("embedded opencode restarted on request");
                        (spawned.kill)();
                        break;
                    }
                    if spawned.exited.load(Ordering::SeqCst) {
                        // The crash case: the process is gone on its own, and
                        // every run it owned went with it. This line is often
                        // the only evidence either fact leaves behind.
                        note("embedded opencode exited; respawning it");
                        break;
                    }
                    match healthy(&plan) {
                        Probe::Healthy => {
                            if unhealthy_streak > 0 {
                                note(&format!(
                                    "embedded opencode passes health probes again after {unhealthy_streak} failing ones"
                                ));
                            }
                            refused_streak = 0;
                            unhealthy_streak = 0;
                        }
                        Probe::Refused => {
                            refused_streak += 1;
                            if refused_streak == 1 {
                                note("embedded opencode is not accepting connections");
                            }
                            if refused_streak >= REFUSED_LIMIT {
                                note("embedded opencode unreachable; killing and respawning it");
                                (spawned.kill)();
                                break;
                            }
                        }
                        Probe::Timeout | Probe::BadResponse => {
                            unhealthy_streak += 1;
                            refused_streak = 0;
                            if unhealthy_streak == 1 {
                                // Timeout or a broken reply share this lane,
                                // so no line in it may call a broken reply
                                // silence: the reader would go looking for a
                                // hung process that is in fact answering.
                                note(
                                    "embedded opencode is failing health probes (slow or broken replies)",
                                );
                            }
                            if unhealthy_streak >= UNHEALTHY_LIMIT {
                                note(&format!(
                                    "embedded opencode failed {unhealthy_streak} health probes in a row; killing and respawning it"
                                ));
                                (spawned.kill)();
                                break;
                            }
                        }
                    }
                }
            } else {
                (spawned.kill)();
            }
        }

        if !reached_running {
            unsuccessful += 1;
            if unsuccessful > 8 {
                note("embedded opencode never came up; giving up");
                let _ = write(OpencodeState::Stopped, false);
                return;
            }
        }
        let _ = write(OpencodeState::Restarting, true);
        attempt += 1;
        wait(backoff(attempt));
    }
}

#[cfg(test)]
mod tests {
    use super::super::test_support::{sample_plan, temp_path};
    use super::*;
    use std::sync::atomic::AtomicUsize;

    fn supervise_holds_a_parked_child(stage: u8, want: OpencodeState) {
        let plan = sample_plan();
        let status_path = temp_path("status.json");
        let shutdown = Arc::new(AtomicBool::new(false));
        let spawns = Arc::new(AtomicUsize::new(0));
        let kills = Arc::new(AtomicUsize::new(0));
        let states = Arc::new(Mutex::new(Vec::new()));
        supervise(
            plan,
            &status_path,
            {
                let spawns = spawns.clone();
                let kills = kills.clone();
                move |_| {
                    spawns.fetch_add(1, Ordering::SeqCst);
                    Ok(Spawned {
                        exited: Arc::new(AtomicBool::new(false)),
                        kill: Box::new({
                            let kills = kills.clone();
                            move || {
                                kills.fetch_add(1, Ordering::SeqCst);
                            }
                        }),
                        auth_stage: Some(Arc::new(std::sync::atomic::AtomicU8::new(stage))),
                        attention: None,
                    })
                }
            },
            |_| Probe::Refused,
            {
                let shutdown = shutdown.clone();
                let states = states.clone();
                let status_path = status_path.clone();
                let waits = AtomicUsize::new(0);
                move |_| {
                    if waits.fetch_add(1, Ordering::SeqCst) >= 2 {
                        shutdown.store(true, Ordering::SeqCst);
                    }
                    if let Some(status) = read_status(&status_path) {
                        let mut states = states.lock().unwrap();
                        if states.last() != Some(&status.state) {
                            states.push(status.state);
                        }
                    }
                }
            },
            shutdown,
            Arc::new(AtomicBool::new(false)),
            |_| {},
        );
        assert_eq!(
            spawns.load(Ordering::SeqCst),
            1,
            "a parked child was retried"
        );
        assert_eq!(kills.load(Ordering::SeqCst), 1);
        let seen = states.lock().unwrap().clone();
        assert!(seen.contains(&want), "expected {want:?} in {seen:?}");
        assert_eq!(
            read_status(&status_path).expect("status").state,
            OpencodeState::Stopped
        );
    }

    #[test]
    fn a_child_parked_at_the_login_prompt_holds_instead_of_failing() {
        supervise_holds_a_parked_child(1, OpencodeState::AuthRequired);
    }

    #[test]
    fn a_refused_login_parks_again_as_authfailed() {
        supervise_holds_a_parked_child(2, OpencodeState::AuthFailed);
    }

    #[test]
    fn supervise_healthy_first_poll_writes_running_and_respawns_same_plan() {
        let plan = sample_plan();
        let status_path = temp_path("status.json");
        let shutdown = Arc::new(AtomicBool::new(false));
        let spawn_plans = Arc::new(Mutex::new(Vec::new()));
        let saw_running = Arc::new(AtomicBool::new(false));
        let first_exited = Arc::new(AtomicBool::new(false));
        let running_waits = Arc::new(AtomicUsize::new(0));
        supervise(
            plan.clone(),
            &status_path,
            {
                let spawn_plans = spawn_plans.clone();
                let first_exited = first_exited.clone();
                move |p| {
                    spawn_plans.lock().unwrap().push(p.clone());
                    let is_first = spawn_plans.lock().unwrap().len() == 1;
                    Ok(Spawned {
                        exited: if is_first {
                            first_exited.clone()
                        } else {
                            Arc::new(AtomicBool::new(false))
                        },
                        kill: Box::new(|| {}),
                        auth_stage: None,
                        attention: None,
                    })
                }
            },
            |_| Probe::Healthy,
            {
                let shutdown = shutdown.clone();
                let first_exited = first_exited.clone();
                let saw_running = saw_running.clone();
                let running_waits = running_waits.clone();
                let status_path = status_path.clone();
                move |d| {
                    if let Some(status) = read_status(&status_path) {
                        if status.state == OpencodeState::Running {
                            saw_running.store(true, Ordering::SeqCst);
                        }
                    }
                    if d == Duration::from_secs(5) {
                        let n = running_waits.fetch_add(1, Ordering::SeqCst);
                        if n == 0 {
                            first_exited.store(true, Ordering::SeqCst);
                        } else {
                            shutdown.store(true, Ordering::SeqCst);
                        }
                    }
                }
            },
            shutdown.clone(),
            Arc::new(AtomicBool::new(false)),
            |_| {},
        );
        assert!(
            saw_running.load(Ordering::SeqCst),
            "first healthy poll should write running"
        );
        let spawned = spawn_plans.lock().unwrap();
        assert!(
            spawned.len() >= 2,
            "expected a second spawn after the first child exited, got {}",
            spawned.len()
        );
        assert_eq!(spawned[1].port, plan.port);
        assert_eq!(spawned[1].password, plan.password);
        assert_eq!(spawned[1].generation, plan.generation);
        assert_eq!(spawned[0].port, plan.port);
        assert_eq!(spawned[0].password, plan.password);
        assert_eq!(spawned[0].generation, plan.generation);
    }

    #[test]
    fn supervise_restart_replaces_a_healthy_child_without_waiting_for_exit() {
        let plan = sample_plan();
        let status_path = temp_path("status.json");
        let shutdown = Arc::new(AtomicBool::new(false));
        let restart = Arc::new(AtomicBool::new(false));
        let spawns = Arc::new(AtomicUsize::new(0));
        let kills = Arc::new(AtomicUsize::new(0));
        let waits = Arc::new(AtomicUsize::new(0));
        supervise(
            plan,
            &status_path,
            {
                let spawns = spawns.clone();
                let kills = kills.clone();
                move |_| {
                    spawns.fetch_add(1, Ordering::SeqCst);
                    Ok(Spawned {
                        exited: Arc::new(AtomicBool::new(false)),
                        kill: Box::new({
                            let kills = kills.clone();
                            move || {
                                kills.fetch_add(1, Ordering::SeqCst);
                            }
                        }),
                        auth_stage: None,
                        attention: None,
                    })
                }
            },
            |_| Probe::Healthy,
            {
                let spawns = spawns.clone();
                let restart = restart.clone();
                let shutdown = shutdown.clone();
                let waits = waits.clone();
                move |_| {
                    if waits.fetch_add(1, Ordering::SeqCst) == 0 {
                        restart.store(true, Ordering::SeqCst);
                    } else if spawns.load(Ordering::SeqCst) >= 2 {
                        shutdown.store(true, Ordering::SeqCst);
                    }
                }
            },
            shutdown,
            restart,
            |_| {},
        );
        assert!(spawns.load(Ordering::SeqCst) >= 2);
        assert!(kills.load(Ordering::SeqCst) >= 1);
    }

    #[test]
    fn supervise_shutdown_during_first_health_wait_stops_without_respawn() {
        let plan = sample_plan();
        let status_path = temp_path("status.json");
        let shutdown = Arc::new(AtomicBool::new(false));
        let kills = Arc::new(AtomicUsize::new(0));
        let spawns = Arc::new(AtomicUsize::new(0));
        supervise(
            plan,
            &status_path,
            {
                let spawns = spawns.clone();
                let kills = kills.clone();
                move |_| {
                    spawns.fetch_add(1, Ordering::SeqCst);
                    let kills = kills.clone();
                    Ok(Spawned {
                        exited: Arc::new(AtomicBool::new(false)),
                        kill: Box::new(move || {
                            kills.fetch_add(1, Ordering::SeqCst);
                        }),
                        auth_stage: None,
                        attention: None,
                    })
                }
            },
            |_| Probe::Refused,
            {
                let shutdown = shutdown.clone();
                move |_| {
                    shutdown.store(true, Ordering::SeqCst);
                }
            },
            shutdown.clone(),
            Arc::new(AtomicBool::new(false)),
            |_| {},
        );
        assert_eq!(spawns.load(Ordering::SeqCst), 1);
        assert_eq!(kills.load(Ordering::SeqCst), 1);
        assert_eq!(
            read_status(&status_path).expect("status").state,
            OpencodeState::Stopped
        );
    }

    #[test]
    fn supervise_unhealthy_streak_kills_before_restart() {
        let plan = sample_plan();
        let status_path = temp_path("status.json");
        let shutdown = Arc::new(AtomicBool::new(false));
        let spawns = Arc::new(AtomicUsize::new(0));
        let first_kills = Arc::new(AtomicUsize::new(0));
        let health_calls = Arc::new(AtomicUsize::new(0));
        supervise(
            plan,
            &status_path,
            {
                let spawns = spawns.clone();
                let first_kills = first_kills.clone();
                move |_| {
                    let n = spawns.fetch_add(1, Ordering::SeqCst);
                    let first_kills = first_kills.clone();
                    Ok(Spawned {
                        exited: Arc::new(AtomicBool::new(false)),
                        kill: Box::new(move || {
                            if n == 0 {
                                first_kills.fetch_add(1, Ordering::SeqCst);
                            }
                        }),
                        auth_stage: None,
                        attention: None,
                    })
                }
            },
            {
                let health_calls = health_calls.clone();
                move |_| if health_calls.fetch_add(1, Ordering::SeqCst) == 0 { Probe::Healthy } else { Probe::Refused }
            },
            {
                let shutdown = shutdown.clone();
                let spawns = spawns.clone();
                move |_| {
                    if spawns.load(Ordering::SeqCst) >= 2 {
                        shutdown.store(true, Ordering::SeqCst);
                    }
                }
            },
            shutdown,
            Arc::new(AtomicBool::new(false)),
            |_| {},
        );
        assert_eq!(first_kills.load(Ordering::SeqCst), 1);
        assert!(spawns.load(Ordering::SeqCst) >= 2);
    }

    #[test]
    fn supervise_tolerates_a_busy_server_far_longer_than_a_dead_one() {
        // Refused means nobody is listening — dead, kill fast. A timeout means
        // the process is there but cannot answer — busy, and killing it would
        // sacrifice the runs it owns to impatience.
        for (probe, expect_kill) in [(Probe::Timeout, false), (Probe::Refused, true)] {
            let plan = sample_plan();
            let status_path = temp_path("status.json");
            let shutdown = Arc::new(AtomicBool::new(false));
            let spawns = Arc::new(AtomicUsize::new(0));
            let kills = Arc::new(AtomicUsize::new(0));
            let waits = Arc::new(AtomicUsize::new(0));
            let notes = Arc::new(Mutex::new(Vec::new()));
            supervise(
                plan,
                &status_path,
                {
                    let spawns = spawns.clone();
                    let kills = kills.clone();
                    move |_| {
                        spawns.fetch_add(1, Ordering::SeqCst);
                        Ok(Spawned {
                            exited: Arc::new(AtomicBool::new(false)),
                            kill: Box::new({
                                let kills = kills.clone();
                                move || {
                                    kills.fetch_add(1, Ordering::SeqCst);
                                }
                            }),
                            auth_stage: None,
                            attention: None,
                        })
                    }
                },
                {
                    // The first probe answers healthy so the child reaches
                    // Running; everything after is the probe under test.
                    let started = AtomicBool::new(true);
                    move |_| {
                        if started.swap(false, Ordering::SeqCst) {
                            Probe::Healthy
                        } else {
                            probe
                        }
                    }
                },
                {
                    let shutdown = shutdown.clone();
                    let spawns = spawns.clone();
                    let waits = waits.clone();
                    move |d| {
                        if d != Duration::from_secs(5) {
                            return;
                        }
                        // Eight silent probes: past the refused limit, far
                        // short of the busy budget.
                        if waits.fetch_add(1, Ordering::SeqCst) >= 8 {
                            shutdown.store(true, Ordering::SeqCst);
                        }
                        if spawns.load(Ordering::SeqCst) >= 2 {
                            shutdown.store(true, Ordering::SeqCst);
                        }
                    }
                },
                shutdown,
                Arc::new(AtomicBool::new(false)),
                {
                    let notes = notes.clone();
                    move |line: &str| notes.lock().unwrap().push(line.to_string())
                },
            );
            // The watchdog's kill is the one that respawns; the shutdown
            // path kills too, so the kill count cannot tell them apart.
            assert_eq!(
                spawns.load(Ordering::SeqCst) >= 2,
                expect_kill,
                "probe {probe:?}: watchdog kill = {}, want {expect_kill} (spawns {})",
                spawns.load(Ordering::SeqCst) >= 2,
                spawns.load(Ordering::SeqCst),
            );
            if expect_kill {
                assert!(
                    notes
                        .lock()
                        .unwrap()
                        .iter()
                        .any(|line| line.contains("unreachable")),
                    "the kill says why in the log: {:?}",
                    notes.lock().unwrap()
                );
            }
        }
    }

    #[test]
    fn supervise_does_not_call_a_broken_reply_silence() {
        // The lane is shared on purpose, so every line in it has to hold for
        // both halves. A server that answered badly was not silent, and a log
        // that says it was sends the reader after a hung process that is in
        // fact answering — the wrong cause, on the one line that names why the
        // runs were lost.
        let plan = sample_plan();
        let status_path = temp_path("status.json");
        let shutdown = Arc::new(AtomicBool::new(false));
        let spawns = Arc::new(AtomicUsize::new(0));
        let notes = Arc::new(Mutex::new(Vec::new()));
        supervise(
            plan,
            &status_path,
            {
                let spawns = spawns.clone();
                move |_| {
                    spawns.fetch_add(1, Ordering::SeqCst);
                    Ok(Spawned {
                        exited: Arc::new(AtomicBool::new(false)),
                        kill: Box::new(|| {}),
                        auth_stage: None,
                        attention: None,
                    })
                }
            },
            {
                // Healthy once so the child reaches Running; a broken reply
                // for every probe after it.
                let started = AtomicBool::new(true);
                move |_| {
                    if started.swap(false, Ordering::SeqCst) {
                        Probe::Healthy
                    } else {
                        Probe::BadResponse
                    }
                }
            },
            {
                // The whole budget is spent on the first child: shutdown waits
                // for the respawn that the watchdog's own kill causes.
                let shutdown = shutdown.clone();
                let spawns = spawns.clone();
                move |_| {
                    if spawns.load(Ordering::SeqCst) >= 2 {
                        shutdown.store(true, Ordering::SeqCst);
                    }
                }
            },
            shutdown,
            Arc::new(AtomicBool::new(false)),
            {
                let notes = notes.clone();
                move |line: &str| notes.lock().unwrap().push(line.to_string())
            },
        );
        let notes = notes.lock().unwrap();
        assert!(
            notes
                .iter()
                .any(|line| line.contains("failing health probes")),
            "the first broken reply names what is failing: {notes:?}"
        );
        assert!(
            notes.iter().any(|line| line.contains("health probes in a row")
                && line.contains("killing and respawning")),
            "the kill says what it counted: {notes:?}"
        );
        assert!(
            !notes.iter().any(|line| line.contains("silent")),
            "a broken reply is not silence: {notes:?}"
        );
    }

    #[test]
    fn supervise_reports_a_recovery_from_broken_replies() {
        // The same lane's other end: a server that answered badly and then
        // answers well again was never silent, so the recovery line cannot
        // say it was either.
        let plan = sample_plan();
        let status_path = temp_path("status.json");
        let shutdown = Arc::new(AtomicBool::new(false));
        let probes = Arc::new(AtomicUsize::new(0));
        let waits = Arc::new(AtomicUsize::new(0));
        let notes = Arc::new(Mutex::new(Vec::new()));
        supervise(
            plan,
            &status_path,
            |_| {
                Ok(Spawned {
                    exited: Arc::new(AtomicBool::new(false)),
                    kill: Box::new(|| {}),
                    auth_stage: None,
                    attention: None,
                })
            },
            {
                let probes = probes.clone();
                // Healthy to reach Running, three broken replies, then healthy
                // again — which is what a server that was merely slow looks
                // like once it catches up.
                move |_| match probes.fetch_add(1, Ordering::SeqCst) {
                    0 => Probe::Healthy,
                    1..=3 => Probe::BadResponse,
                    _ => Probe::Healthy,
                }
            },
            {
                let shutdown = shutdown.clone();
                let waits = waits.clone();
                move |d| {
                    if d != Duration::from_secs(5) {
                        return;
                    }
                    if waits.fetch_add(1, Ordering::SeqCst) >= 6 {
                        shutdown.store(true, Ordering::SeqCst);
                    }
                }
            },
            shutdown,
            Arc::new(AtomicBool::new(false)),
            {
                let notes = notes.clone();
                move |line: &str| notes.lock().unwrap().push(line.to_string())
            },
        );
        let notes = notes.lock().unwrap();
        assert!(
            notes
                .iter()
                .any(|line| line.contains("passes health probes again after 3 failing ones")),
            "the recovery counts the probes that failed: {notes:?}"
        );
        assert!(
            !notes.iter().any(|line| line.contains("silent")),
            "a broken reply is not silence: {notes:?}"
        );
    }

    #[test]
    fn supervise_logs_the_exit_that_costs_the_runs() {
        let plan = sample_plan();
        let status_path = temp_path("status.json");
        let shutdown = Arc::new(AtomicBool::new(false));
        let spawns = Arc::new(AtomicUsize::new(0));
        let first_exited = Arc::new(AtomicBool::new(false));
        let running_waits = Arc::new(AtomicUsize::new(0));
        let notes = Arc::new(Mutex::new(Vec::new()));
        supervise(
            plan,
            &status_path,
            {
                let spawns = spawns.clone();
                let first_exited = first_exited.clone();
                move |_| {
                    let is_first = spawns.fetch_add(1, Ordering::SeqCst) == 0;
                    Ok(Spawned {
                        exited: if is_first {
                            first_exited.clone()
                        } else {
                            Arc::new(AtomicBool::new(false))
                        },
                        kill: Box::new(|| {}),
                        auth_stage: None,
                        attention: None,
                    })
                }
            },
            |_| Probe::Healthy,
            {
                let shutdown = shutdown.clone();
                let first_exited = first_exited.clone();
                let running_waits = running_waits.clone();
                move |d| {
                    if d == Duration::from_secs(5) {
                        let n = running_waits.fetch_add(1, Ordering::SeqCst);
                        if n == 0 {
                            first_exited.store(true, Ordering::SeqCst);
                        } else {
                            shutdown.store(true, Ordering::SeqCst);
                        }
                    }
                }
            },
            shutdown,
            Arc::new(AtomicBool::new(false)),
            {
                let notes = notes.clone();
                move |line: &str| notes.lock().unwrap().push(line.to_string())
            },
        );
        assert!(
            notes
                .lock()
                .unwrap()
                .iter()
                .any(|line| line.contains("exited")),
            "the crash leaves a line in the log: {:?}",
            notes.lock().unwrap()
        );
    }

    #[test]
    fn supervise_eight_immediate_exits_stop_with_backoff_schedule() {
        let plan = sample_plan();
        let status_path = temp_path("status.json");
        let shutdown = Arc::new(AtomicBool::new(false));
        let spawns = Arc::new(AtomicUsize::new(0));
        let waits = Arc::new(Mutex::new(Vec::new()));
        supervise(
            plan,
            &status_path,
            {
                let spawns = spawns.clone();
                move |_| {
                    spawns.fetch_add(1, Ordering::SeqCst);
                    Ok(Spawned {
                        exited: Arc::new(AtomicBool::new(true)),
                        kill: Box::new(|| {}),
                        auth_stage: None,
                        attention: None,
                    })
                }
            },
            |_| panic!("health should not be polled for an already-exited child"),
            {
                let waits = waits.clone();
                move |d| {
                    waits.lock().unwrap().push(d);
                }
            },
            shutdown,
            Arc::new(AtomicBool::new(false)),
            |_| {},
        );
        assert_eq!(spawns.load(Ordering::SeqCst), 9);
        assert_eq!(
            *waits.lock().unwrap(),
            vec![
                Duration::from_secs(1),
                Duration::from_secs(2),
                Duration::from_secs(4),
                Duration::from_secs(8),
                Duration::from_secs(30),
                Duration::from_secs(30),
                Duration::from_secs(30),
                Duration::from_secs(30),
            ]
        );
        assert_eq!(
            read_status(&status_path).expect("status").state,
            OpencodeState::Stopped
        );
    }
}
