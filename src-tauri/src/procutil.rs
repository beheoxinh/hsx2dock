//! Running short helper processes without letting a hung one hang the app.

use std::collections::HashSet;
use std::io::Read;
use std::process::{Command, Output, Stdio};
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// Helper processes running right now, so quitting the app can end them
/// instead of leaving a `docker compose up` or a probe talking to a daemon
/// that is about to go away.
static TRACKED: Mutex<Option<HashSet<u32>>> = Mutex::new(None);

/// Registers a child for as long as the guard lives.
#[must_use = "the child is only tracked while the guard is alive"]
pub struct Tracked(u32);

pub fn track(pid: u32) -> Tracked {
    TRACKED
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_or_insert_with(HashSet::new)
        .insert(pid);
    Tracked(pid)
}

impl Drop for Tracked {
    fn drop(&mut self) {
        if let Some(set) = TRACKED.lock().unwrap_or_else(|e| e.into_inner()).as_mut() {
            set.remove(&self.0);
        }
    }
}

/// SIGTERM every tracked child, wait up to `grace` for them to leave, then
/// SIGKILL what is left. Returns how many were signalled. A pid is dropped
/// from the set by its own guard, so a process that already exited (and whose
/// pid may be recycled) is never signalled: the guard outlives the `wait`.
pub fn terminate_tracked(grace: Duration) -> usize {
    let snapshot = || -> Vec<u32> {
        TRACKED
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            .map(|s| s.iter().copied().collect())
            .unwrap_or_default()
    };
    terminate(&snapshot(), snapshot, grace)
}

/// Backoff ceiling for process/pipe polling loops.
const MAX_POLL_INTERVAL: Duration = Duration::from_millis(160);

/// Sleeps for `*delay` (clamped to `deadline`) and doubles `*delay` up to `MAX_POLL_INTERVAL`.
/// Returns `false` if `deadline` has already been reached.
fn sleep_backoff(delay: &mut Duration, deadline: Instant) -> bool {
    let remaining = deadline.saturating_duration_since(Instant::now());
    if remaining.is_zero() {
        return false;
    }
    std::thread::sleep((*delay).min(remaining));
    *delay = (*delay * 2).min(MAX_POLL_INTERVAL);
    true
}

/// `pids` get SIGTERM; `remaining` reports which are still running and is
/// polled until empty or `grace` runs out, then those get SIGKILL.
#[cfg(target_os = "linux")]
fn terminate(pids: &[u32], remaining: impl Fn() -> Vec<u32>, grace: Duration) -> usize {
    for pid in pids {
        unsafe { libc::kill(*pid as i32, libc::SIGTERM) };
    }
    let deadline = Instant::now() + grace;
    let mut poll_delay = Duration::from_millis(10);
    while !remaining().is_empty() && sleep_backoff(&mut poll_delay, deadline) {}
    for pid in remaining() {
        unsafe { libc::kill(pid as i32, libc::SIGKILL) };
    }
    pids.len()
}

#[cfg(not(target_os = "linux"))]
fn terminate(_pids: &[u32], _remaining: impl Fn() -> Vec<u32>, _grace: Duration) -> usize {
    0
}

/// Pid → whether a process is tracked (tests).
#[cfg(test)]
fn is_tracked(pid: u32) -> bool {
    TRACKED.lock().unwrap_or_else(|e| e.into_inner()).as_ref().is_some_and(|s| s.contains(&pid))
}

/// Budget for `--version`-style probes: they answer instantly or not at all.
pub const PROBE: Duration = Duration::from_secs(10);

/// How long the pipe readers get to reach EOF once the child has exited.
const DRAIN_GRACE: Duration = Duration::from_secs(2);

/// Maximum bytes kept in memory per stream (`stdout` / `stderr`) by
/// [`output_with_timeout`]. Output beyond this limit is still drained to EOF
/// so the child never blocks on a full pipe, without risking OOM.
const MAX_CAPTURE_BYTES: usize = 8 * 1024 * 1024;

/// `Command::output` with a deadline. On timeout the child is killed *and*
/// reaped (no zombie left behind) and an error naming `label` is returned.
/// Both pipes are drained on their own threads, so a chatty process cannot
/// block on a full pipe while we wait.
pub fn output_with_timeout(
    mut cmd: Command,
    limit: Duration,
    label: &str,
) -> std::io::Result<Output> {
    let mut child = cmd
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()?;
    let _tracked = track(child.id());
    // Output is collected into shared buffers rather than returned by the
    // thread: a pipe stays open while ANY process holds it, so a daemon the
    // command left behind (it inherited our pipe) would make a plain `join`
    // wait for as long as that daemon lives.
    type Sink = std::sync::Arc<std::sync::Mutex<Vec<u8>>>;
    let drain = |pipe: Option<Box<dyn Read + Send>>| -> (Sink, std::thread::JoinHandle<()>) {
        let sink: Sink = Default::default();
        let writer = sink.clone();
        let handle = std::thread::spawn(move || {
            let Some(mut p) = pipe else { return };
            let mut chunk = [0u8; 8192];
            while let Ok(n) = p.read(&mut chunk) {
                if n == 0 {
                    break;
                }
                let mut guard = writer.lock().unwrap_or_else(|e| e.into_inner());
                let remaining = MAX_CAPTURE_BYTES.saturating_sub(guard.len());
                if remaining > 0 {
                    guard.extend_from_slice(&chunk[..n.min(remaining)]);
                }
            }
        });
        (sink, handle)
    };
    let (out_buf, out_t) = drain(child.stdout.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let (err_buf, err_t) = drain(child.stderr.take().map(|p| Box::new(p) as Box<dyn Read + Send>));
    let deadline = Instant::now() + limit;
    let mut poll_delay = Duration::from_millis(10);
    let status = loop {
        if let Some(status) = child.try_wait()? {
            break status;
        }
        if !sleep_backoff(&mut poll_delay, deadline) {
            let _ = child.kill();
            let _ = child.wait();
            return Err(std::io::Error::new(
                std::io::ErrorKind::TimedOut,
                format!("`{label}` did not finish within {}s and was stopped", limit.as_secs()),
            ));
        }
    };
    // The child is gone; whatever it wrote is already in the pipe. Give the
    // readers a moment to reach EOF, then take what arrived and let a reader
    // still held open by a leftover process end on its own.
    let grace = Instant::now() + DRAIN_GRACE;
    let mut drain_delay = Duration::from_millis(10);
    while !(out_t.is_finished() && err_t.is_finished()) && sleep_backoff(&mut drain_delay, grace) {}
    let take = |buf: &Sink| std::mem::take(&mut *buf.lock().unwrap_or_else(|e| e.into_inner()));
    Ok(Output {
        status,
        stdout: take(&out_buf),
        stderr: take(&err_buf),
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn returns_output_of_a_quick_process() {
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo hi; echo err >&2"]);
        let out = output_with_timeout(cmd, Duration::from_secs(5), "sh").unwrap();
        assert!(out.status.success());
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "hi");
        assert_eq!(String::from_utf8_lossy(&out.stderr).trim(), "err");
    }

    #[test]
    fn kills_a_hung_process() {
        let mut cmd = Command::new("sleep");
        cmd.arg("30");
        let t = Instant::now();
        let err = output_with_timeout(cmd, Duration::from_millis(200), "sleep").unwrap_err();
        assert_eq!(err.kind(), std::io::ErrorKind::TimedOut);
        assert!(t.elapsed() < Duration::from_secs(5));
    }

    #[test]
    fn returns_when_a_leftover_process_keeps_the_pipe_open() {
        // The shell exits at once; the backgrounded sleep inherits stdout and
        // keeps it open for 30s. The call must not wait for it.
        let mut cmd = Command::new("sh");
        cmd.args(["-c", "echo started; sleep 30 &"]);
        let t = Instant::now();
        let out = output_with_timeout(cmd, Duration::from_secs(10), "sh").unwrap();
        assert!(out.status.success());
        assert_eq!(String::from_utf8_lossy(&out.stdout).trim(), "started");
        assert!(t.elapsed() < Duration::from_secs(8), "waited {:?}", t.elapsed());
    }

    #[test]
    fn tracking_follows_the_guard() {
        let guard = track(u32::MAX - 7);
        assert!(is_tracked(u32::MAX - 7));
        drop(guard);
        assert!(!is_tracked(u32::MAX - 7));
    }

    #[test]
    fn terminate_ends_the_given_processes_only() {
        let mut victim = Command::new("sleep").arg("30").spawn().unwrap();
        let mut bystander = Command::new("sleep").arg("30").spawn().unwrap();
        let t = Instant::now();
        let n = terminate(&[victim.id()], Vec::new, Duration::from_secs(1));
        assert_eq!(n, 1);
        assert!(!victim.wait().unwrap().success(), "signalled, not a clean exit");
        assert!(t.elapsed() < Duration::from_secs(5));
        assert!(bystander.try_wait().unwrap().is_none(), "the other process is untouched");
        let _ = bystander.kill();
        let _ = bystander.wait();
    }
}
