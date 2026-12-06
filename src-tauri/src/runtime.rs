use std::sync::mpsc::{channel, Sender};
use std::sync::{Mutex, OnceLock};

use tokio::runtime::Runtime;

static RT: OnceLock<Runtime> = OnceLock::new();

/// The shared Tokio runtime for all background Docker work. The GTK main loop
/// is not a Tokio executor, so background Docker work gets dispatched here and
/// results are handed back through `async_channel`.
pub fn runtime() -> &'static Runtime {
    RT.get_or_init(|| {
        let workers = std::thread::available_parallelism()
            .map(|n| n.get().clamp(4, 6))
            .unwrap_or(4);
        tokio::runtime::Builder::new_multi_thread()
            .enable_all()
            // Monitor, tray, auto-start, gateway, Tauri IPC and MCP all share this
            // runtime; capping at 4..=6 workers avoids thread bloat on high-core CPUs.
            .worker_threads(workers)
            .max_blocking_threads(64)
            .thread_name("hsx2dock-rt")
            .build()
            .expect("failed to build shared Tokio runtime")
    })
}

/// Spawn a background future on the shared runtime.
pub fn spawn<F>(future: F)
where
    F: std::future::Future<Output = ()> + Send + 'static,
{
    runtime().spawn(future);
}

type Job = Box<dyn FnOnce() + Send + 'static>;

/// A single OS thread that lives for the whole process, dedicated to engine
/// lifecycle ops (`start`/`stop`).
///
/// `EngineManager::start` installs `PR_SET_PDEATHSIG` in a `pre_exec` hook so
/// the daemon dies with the app. That signal is delivered when the *thread that
/// forked it* exits — so the fork must happen on a thread that never exits.
/// Tokio's blocking pool recycles idle threads (default `thread_keep_alive`
/// 10s), which killed a freshly-booted daemon ~10s after start. This thread
/// never exits, so the parent stays valid for the app's lifetime.
fn engine_thread() -> &'static Mutex<Sender<Job>> {
    static T: OnceLock<Mutex<Sender<Job>>> = OnceLock::new();
    T.get_or_init(|| {
        let (tx, rx) = channel::<Job>();
        std::thread::Builder::new()
            .name("docker-engine".into())
            .spawn(move || {
                while let Ok(job) = rx.recv() {
                    // A panicking job must not take the thread down: every
                    // later start/stop would fail with "engine thread:
                    // closed" until the app restarted. The job's reply sender
                    // is dropped by the unwind, so its caller gets an error.
                    if std::panic::catch_unwind(std::panic::AssertUnwindSafe(job)).is_err() {
                        tracing::error!("an engine operation panicked; the engine thread keeps running");
                    }
                }
            })
            .expect("failed to spawn persistent engine thread");
        Mutex::new(tx)
    })
}

/// Run `f` on the persistent engine thread; await its result on the caller.
///
/// Use this for anything that forks the engine process (start/stop), never
/// `spawn_blocking` — see [`engine_thread`].
pub fn run_engine_op<F, T>(f: F) -> async_channel::Receiver<T>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    let (tx, rx) = async_channel::bounded(1);
    let job: Job = Box::new(move || {
        let _ = tx.send_blocking(f());
    });
    let sent = engine_thread()
        .lock()
        // Recover from a poisoned mutex instead of panicking: a panic on
        // this thread must not kill the caller's next engine operation.
        .unwrap_or_else(|e| e.into_inner())
        .send(job);
    if let Err(unsent) = sent {
        // The engine thread is gone. Dropping the job drops its channel
        // sender, so `rx.recv()` fails and the caller gets a readable error
        // (see `engine_op`) instead of aborting the whole app.
        drop(unsent.0);
    }
    rx
}

/// Awaitable form of [`run_engine_op`].
pub async fn engine_op<F, T>(f: F) -> Result<T, String>
where
    F: FnOnce() -> T + Send + 'static,
    T: Send + 'static,
{
    run_engine_op(f)
        .recv()
        .await
        .map_err(|e| format!("engine thread: {e}"))
}

static ENGINE_LIFECYCLE_BUSY: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

/// Held for the whole of a start, stop, restart, install or data-root move.
///
/// Each of those reads the daemon state and then acts on it; two of them
/// overlapping (a double click, the tray and the window, an MCP agent) both
/// saw "stopped" and started twice, or stopped the engine mid-install.
pub struct EngineLifecycle(());

impl Drop for EngineLifecycle {
    fn drop(&mut self) {
        ENGINE_LIFECYCLE_BUSY.store(false, std::sync::atomic::Ordering::Release);
    }
}

pub fn claim_engine_lifecycle() -> Result<EngineLifecycle, String> {
    if ENGINE_LIFECYCLE_BUSY.swap(true, std::sync::atomic::Ordering::AcqRel) {
        return Err("The engine is busy with another start, stop or update — try again when it finishes".to_string());
    }
    Ok(EngineLifecycle(()))
}
