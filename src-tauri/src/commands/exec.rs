//! Interactive exec sessions and the "Debug" entry point for stopped containers.
//!
//! A session owns a live `POST /exec` attach stream: the frontend pushes
//! keystrokes through `write_exec_stdin`, and the daemon's output is relayed as
//! `exec-output` events (base64-encoded so ANSI/UTF-8 bytes survive the JSON
//! boundary intact, including multi-byte characters split across chunks).

use base64::Engine as _;
use bollard::exec::{ResizeExecOptions, StartExecResults};
use bollard::models::{ContainerStateStatusEnum, ExecConfig};
use futures_util::{FutureExt, StreamExt};
use serde::Serialize;
use std::sync::Arc;
use tauri::{AppHandle, Emitter, State};
use tokio::io::AsyncWriteExt;
use tokio::time::{sleep, Duration, Instant};

use crate::state::{AppState, ExecSession};

/// Shell opened when the caller doesn't ask for a specific command.
const DEFAULT_SHELL: &str = "/bin/sh";
const FALLBACK_SHELL: &str = "sh";
/// Brief window to detect an immediate OCI runtime exec failure (e.g. missing shell in distroless).
const SHELL_PROBE_MS: u64 = 120;
/// Grace period between Ctrl-C (`\x03`) and Ctrl-D (`\x04`) when closing an exec session.
const END_SESSION_SIGINT_GRACE_MS: u64 = 80;
const END_SESSION_EOF_GRACE_MS: u64 = 40;
/// How long `debug_container` waits for a just-started container to reach the
/// running state before giving up.
const DEBUG_START_TIMEOUT_SECS: u64 = 15;
const DEBUG_POLL_INTERVAL_MS: u64 = 200;
/// Terminal size sanity bounds; absurd values would just confuse the pty.
const MIN_DIM: i32 = 1;
const MAX_DIM: i32 = 500;
/// Upper bound for one coalesced `exec-output` event.
const EXEC_BATCH_BYTES: usize = 64 * 1024;

#[derive(Clone, Serialize)]
pub struct ExecOutputPayload {
    pub session_id: String,
    /// Base64 chunk of raw terminal output; `None` once the stream is done.
    pub data: Option<String>,
    /// True once the exec stream has closed (shell exited / attach dropped).
    pub eof: bool,
}

fn clamp_dim(value: i32) -> u16 {
    value.clamp(MIN_DIM, MAX_DIM) as u16
}

#[cfg(test)]
fn encode_output(log: &bollard::container::LogOutput) -> String {
    base64::engine::general_purpose::STANDARD.encode(log.as_ref())
}

/// Splits a configured shell command string like a POSIX shell (quotes & backslashes).
fn split_shell_args(line: &str) -> Result<Vec<String>, String> {
    let mut out = Vec::new();
    let mut cur = String::new();
    let mut quote: Option<char> = None;
    let mut has_token = false;
    let mut chars = line.chars().peekable();

    while let Some(ch) = chars.next() {
        match quote {
            Some(q) => {
                if ch == q {
                    quote = None;
                } else if ch == '\\' && q == '"' {
                    if let Some(next) = chars.next() {
                        cur.push(next);
                    } else {
                        return Err("Trailing backslash in terminal shell command".to_string());
                    }
                } else {
                    cur.push(ch);
                }
            }
            None => {
                if ch == '"' || ch == '\'' {
                    quote = Some(ch);
                    has_token = true;
                } else if ch == '\\' {
                    if let Some(next) = chars.next() {
                        cur.push(next);
                        has_token = true;
                    } else {
                        return Err("Trailing backslash in terminal shell command".to_string());
                    }
                } else if ch.is_whitespace() {
                    if has_token || !cur.is_empty() {
                        out.push(std::mem::take(&mut cur));
                        has_token = false;
                    }
                } else {
                    cur.push(ch);
                }
            }
        }
    }
    if quote.is_some() {
        return Err("Unclosed quote in terminal shell command".to_string());
    }
    if has_token || !cur.is_empty() {
        out.push(cur);
    }
    Ok(out)
}

fn build_shell_candidates(
    configured: &str,
    cmd: Option<Vec<String>>,
) -> Result<(Vec<Vec<String>>, bool), String> {
    if let Some(c) = cmd.filter(|c| !c.is_empty()) {
        return Ok((vec![c], false));
    }
    let mut candidates: Vec<Vec<String>> = Vec::new();
    let parsed = split_shell_args(configured)?;
    if !parsed.is_empty() {
        candidates.push(parsed);
    }
    for fallback in [vec![DEFAULT_SHELL.to_string()], vec![FALLBACK_SHELL.to_string()]] {
        if !candidates.contains(&fallback) {
            candidates.push(fallback);
        }
    }
    Ok((candidates, true))
}

fn is_missing_shell_error(msg: &str) -> bool {
    let lower = msg.to_ascii_lowercase();
    lower.contains("executable file not found")
        || lower.contains("no such file or directory")
        || lower.contains("oci runtime exec failed")
        || lower.contains("stat /")
        || lower.contains("not found in $path")
}

/// Opens an interactive, TTY-backed exec session on a container that is
/// already running.
async fn open_session(
    state: &AppState,
    app: &AppHandle,
    id: &str,
    cmd: Option<Vec<String>>,
    cols: i32,
    rows: i32,
) -> Result<String, String> {
    let client = state.get_client().await?;
    let configured = state.config.read().await.terminal_shell.clone();
    let (candidates, is_default_shell) = build_shell_candidates(&configured, cmd)?;

    let mut chosen = None;
    let mut last_shell_err: Option<String> = None;

    for command in &candidates {
        let exec = match client
            .docker()
            .create_exec(
                id,
                ExecConfig {
                    attach_stdin: Some(true),
                    attach_stdout: Some(true),
                    attach_stderr: Some(true),
                    tty: Some(true),
                    cmd: Some(command.clone()),
                    ..Default::default()
                },
            )
            .await
        {
            Ok(e) => e,
            Err(e) => {
                let msg = e.to_string();
                if is_default_shell && is_missing_shell_error(&msg) {
                    last_shell_err = Some(msg);
                    continue;
                }
                return Err(msg);
            }
        };
        let exec_id = exec.id;

        let started = match client.docker().start_exec(&exec_id, None).await {
            Ok(s) => s,
            Err(e) => {
                let msg = e.to_string();
                if is_default_shell && is_missing_shell_error(&msg) {
                    last_shell_err = Some(msg);
                    continue;
                }
                return Err(msg);
            }
        };
        let StartExecResults::Attached { mut output, input } = started else {
            return Err(
                "The engine started this exec detached; an interactive session is unavailable"
                    .into(),
            );
        };

        let mut initial_bytes: Option<Vec<u8>> = None;
        let mut failed_shell = false;

        if is_default_shell {
            match tokio::time::timeout(Duration::from_millis(SHELL_PROBE_MS), output.next()).await
            {
                Err(_) => {
                    // Stream stayed open past the brief probe window: shell is alive.
                }
                Ok(None) => {
                    let exited_missing = client
                        .docker()
                        .inspect_exec(&exec_id)
                        .await
                        .ok()
                        .is_some_and(|ei| ei.running == Some(false));
                    if exited_missing {
                        last_shell_err = Some(format!("{} exited immediately", command.join(" ")));
                        failed_shell = true;
                    }
                }
                Ok(Some(Ok(log))) => {
                    let raw = log.as_ref().to_vec();
                    let text = String::from_utf8_lossy(&raw);
                    if is_missing_shell_error(&text) {
                        last_shell_err = Some(text.trim().to_string());
                        failed_shell = true;
                    } else {
                        let exited_missing = client
                            .docker()
                            .inspect_exec(&exec_id)
                            .await
                            .ok()
                            .is_some_and(|ei| {
                                ei.running == Some(false) && matches!(ei.exit_code, Some(126 | 127))
                            });
                        if exited_missing {
                            last_shell_err = Some(text.trim().to_string());
                            failed_shell = true;
                        } else if !raw.is_empty() {
                            initial_bytes = Some(raw);
                        }
                    }
                }
                Ok(Some(Err(e))) => {
                    let msg = e.to_string();
                    if is_missing_shell_error(&msg) {
                        last_shell_err = Some(msg);
                        failed_shell = true;
                    } else {
                        initial_bytes = Some(format!("exec stream error: {msg}\n").into_bytes());
                    }
                }
            }
        }

        if failed_shell {
            continue;
        }

        chosen = Some((exec_id, output, input, initial_bytes));
        break;
    }

    let Some((exec_id, mut output, input, initial_bytes)) = chosen else {
        let tried = candidates
            .iter()
            .map(|c| c.join(" "))
            .collect::<Vec<_>>()
            .join(", ");
        let detail = last_shell_err
            .filter(|d| !d.is_empty())
            .map(|d| format!(" ({d})"))
            .unwrap_or_default();
        return Err(format!(
            "No interactive shell found in this container (tried: {tried}). \
             Distroless or scratch images do not include a shell — inspect logs instead.{detail}"
        ));
    };

    // Size the pty once it exists (resizing before start is ignored by the
    // daemon) so the first lines don't wrap oddly.
    let _ = client
        .docker()
        .resize_exec(
            &exec_id,
            ResizeExecOptions {
                height: clamp_dim(rows),
                width: clamp_dim(cols),
            },
        )
        .await;

    let session_id = uuid::Uuid::new_v4().to_string();
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Vec<u8>>();

    // Input pump: owns the writer. It ends — and drops the writer, which closes
    // the container-side stdin — once the session is removed from the map and
    // the only sender goes away.
    tokio::spawn(async move {
        let mut input = input;
        while let Some(bytes) = rx.recv().await {
            if input.write_all(&bytes).await.is_err() {
                break;
            }
            let _ = input.flush().await;
        }
    });

    // Output pump: relays every chunk as an event, then signals EOF so the UI
    // can stop waiting for output (the shell exited, or the attach dropped).
    // Lock `exec_sessions` before spawning so the task cannot finish and attempt
    // self-cleanup before its `session_id` is inserted.
    let sessions_map = Arc::clone(&state.exec_sessions);
    let mut sessions = state.exec_sessions.write().await;
    sessions.retain(|_, s| !s.task.is_finished());

    let sid = session_id.clone();
    let emit_app = app.clone();
    let task = tokio::spawn(async move {
        let emit = |data: String| {
            emit_app.emit(
                "exec-output",
                ExecOutputPayload {
                    session_id: sid.clone(),
                    data: Some(data),
                    eof: false,
                },
            )
        };
        let mut emit_ok = true;
        if let Some(bytes) = initial_bytes {
            if emit(base64::engine::general_purpose::STANDARD.encode(&bytes)).is_err() {
                emit_ok = false;
            }
        }
        if emit_ok {
            while let Some(first) = output.next().await {
                // A burst (`cat` of a big file, `yes`, a build log) arrived as
                // thousands of tiny chunks, one IPC event each, which froze the
                // webview. Coalesce whatever is already buffered into one event;
                // interactive echo still goes out immediately.
                let mut buf: Vec<u8> = Vec::new();
                let mut pending = Some(first);
                while let Some(chunk) = pending.take() {
                    match chunk {
                        Ok(log) => buf.extend_from_slice(log.as_ref()),
                        Err(e) => {
                            buf.extend_from_slice(format!("exec stream error: {e}\n").as_bytes())
                        }
                    }
                    if buf.len() >= EXEC_BATCH_BYTES {
                        break;
                    }
                    pending = output.next().now_or_never().flatten();
                }
                if emit(base64::engine::general_purpose::STANDARD.encode(&buf)).is_err() {
                    break;
                }
            }
            let _ = emit_app.emit(
                "exec-output",
                ExecOutputPayload {
                    session_id: sid.clone(),
                    data: None,
                    eof: true,
                },
            );
        }
        // Self-clean so finished sessions (and their stdin senders) do not leak
        // in `exec_sessions` when the UI does not call `stop_exec_session`.
        sessions_map.write().await.remove(&sid);
    });

    sessions.insert(
        session_id.clone(),
        ExecSession {
            exec_id,
            stdin_tx: tx,
            task,
        },
    );
    drop(sessions);
    Ok(session_id)
}

/// Starts a stopped (or never-started) container if needed, then opens an
/// interactive shell in it. This is the "Debug" action for containers that are
/// not currently running.
async fn debug_session(
    state: &AppState,
    app: &AppHandle,
    id: &str,
    cmd: Option<Vec<String>>,
    cols: i32,
    rows: i32,
) -> Result<String, String> {
    ensure_running_for_debug(state, id).await?;
    open_session(state, app, id, cmd, cols, rows).await
}

async fn ensure_running_for_debug(state: &AppState, id: &str) -> Result<(), String> {
    let client = state.get_client().await?;
    let inspect = || async {
        client
            .docker()
            .inspect_container(
                id,
                None::<bollard::query_parameters::InspectContainerOptions>,
            )
            .await
            .map_err(|e| e.to_string())
    };

    let info = inspect().await?;
    let state_info = info.state;
    let status = state_info.as_ref().and_then(|s| s.status);
    let is_restarting = status == Some(ContainerStateStatusEnum::RESTARTING)
        || state_info.as_ref().and_then(|s| s.restarting).unwrap_or(false);
    if is_restarting {
        let code = state_info
            .as_ref()
            .and_then(|s| s.exit_code)
            .map(|c| c.to_string())
            .unwrap_or_else(|| "unknown".into());
        return Err(format!(
            "The container is restarting in a crash-loop (exit code {code}). \
             Inspect its logs instead of attaching a debug shell."
        ));
    }
    if state_info.as_ref().and_then(|s| s.running).unwrap_or(false) {
        return Ok(());
    }
    if state_info.as_ref().and_then(|s| s.paused).unwrap_or(false) {
        return Err("Container is paused — unpause it before debugging".into());
    }

    let cid = info.id.as_deref().unwrap_or(id);
    let claim = state
        .ops
        .claim_guard(cid, "start", None)
        .ok_or_else(|| "This container already has a lifecycle operation in flight".to_string())?;
    claim.running();

    let res = async {
        client
            .start_container(cid)
            .await
            .map_err(|e| e.to_string())?;

        // Wait for it to actually come up. A container whose main process exits
        // immediately never becomes debuggable, so report that honestly instead of
        // letting the exec fail with a confusing engine error.
        let deadline = Instant::now() + Duration::from_secs(DEBUG_START_TIMEOUT_SECS);
        loop {
            sleep(Duration::from_millis(DEBUG_POLL_INTERVAL_MS)).await;
            let info = inspect().await?;
            let state_info = info.state;
            let status = state_info.as_ref().and_then(|s| s.status);
            if status == Some(ContainerStateStatusEnum::RESTARTING)
                || state_info.as_ref().and_then(|s| s.restarting).unwrap_or(false)
            {
                let code = state_info
                    .as_ref()
                    .and_then(|s| s.exit_code)
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "unknown".into());
                return Err(format!(
                    "The container entered a restart crash-loop (exit code {code}). \
                     Its main process does not stay running, so a debug shell cannot attach."
                ));
            }
            if state_info.as_ref().and_then(|s| s.running).unwrap_or(false) {
                return Ok(());
            }
            if status == Some(ContainerStateStatusEnum::EXITED)
                || status == Some(ContainerStateStatusEnum::DEAD)
            {
                let code = state_info
                    .as_ref()
                    .and_then(|s| s.exit_code)
                    .map(|c| c.to_string())
                    .unwrap_or_else(|| "unknown".into());
                return Err(format!(
                    "The container exited immediately while starting (exit code {code}). \
                     Its main process does not stay running, so a debug shell cannot attach."
                ));
            }
            if Instant::now() >= deadline {
                return Err(format!(
                    "Container did not reach the running state within {DEBUG_START_TIMEOUT_SECS}s"
                ));
            }
        }
    }
    .await;
    claim.finish(res.clone());
    res
}

/// Opens an interactive terminal session on a running container.
#[tauri::command]
pub async fn start_interactive_exec(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    id: String,
    cmd: Option<Vec<String>>,
    cols: i32,
    rows: i32,
) -> Result<String, String> {
    open_session(&state, &app, &id, cmd, cols, rows).await
}

/// Starts the container if it isn't running, then opens an interactive session
/// in it. Used by the "Debug" action on stopped containers.
#[tauri::command]
pub async fn debug_container(
    state: State<'_, Arc<AppState>>,
    app: AppHandle,
    id: String,
    cmd: Option<Vec<String>>,
    cols: i32,
    rows: i32,
) -> Result<String, String> {
    debug_session(&state, &app, &id, cmd, cols, rows).await
}

/// Pushes keystrokes (or pasted text) into a live session's stdin.
#[tauri::command]
pub async fn write_exec_stdin(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    data: String,
) -> Result<(), String> {
    let sessions = state.exec_sessions.read().await;
    let session = sessions
        .get(&session_id)
        .ok_or_else(|| "No active terminal session with that id".to_string())?;
    // A session whose output pump ended (shell exited, attach dropped) has no
    // reader left; its input pump may still accept bytes, so say so instead.
    if session.task.is_finished() {
        return Err("The terminal session has closed".to_string());
    }
    session
        .stdin_tx
        .send(data.into_bytes())
        .map_err(|_| "The terminal session has closed".to_string())
}

/// Re-sizes the pty backing a session (called by the terminal's fit observer).
#[tauri::command]
pub async fn resize_exec_session(
    state: State<'_, Arc<AppState>>,
    session_id: String,
    cols: i32,
    rows: i32,
) -> Result<(), String> {
    let exec_id = {
        let sessions = state.exec_sessions.read().await;
        let session = sessions
            .get(&session_id)
            .ok_or_else(|| "No active terminal session with that id".to_string())?;
        if session.task.is_finished() {
            return Err("The terminal session has closed".to_string());
        }
        session.exec_id.clone()
    };
    let client = state.get_client().await?;
    client
        .docker()
        .resize_exec(
            &exec_id,
            ResizeExecOptions {
                height: clamp_dim(rows),
                width: clamp_dim(cols),
            },
        )
        .await
        .map_err(|e| e.to_string())
}

/// Tears a session down: interrupts whatever runs in the foreground, ends the
/// shell, closes stdin and aborts the output pump. Idempotent — a session that
/// already ended is a no-op.
///
/// The engine has no "kill exec" call, and closing stdin alone only ends an
/// idle shell: a `top` or `tail -f` left in the foreground kept running in the
/// container after the terminal tab was closed. Over the pty, Ctrl-C stops
/// the foreground job and Ctrl-D on the then-empty prompt exits the shell.
#[tauri::command]
pub async fn stop_exec_session(
    state: State<'_, Arc<AppState>>,
    session_id: String,
) -> Result<(), String> {
    let removed = state.exec_sessions.write().await.remove(&session_id);
    if let Some(session) = removed {
        end_session(session).await;
    }
    Ok(())
}

/// Tears down every live session. Called on app exit and by the frontend on
/// start-up (a reloaded page forgets its session ids).
pub async fn close_all_exec_sessions_core(state: &AppState) {
    let drained: Vec<ExecSession> = state
        .exec_sessions
        .write()
        .await
        .drain()
        .map(|(_, session)| session)
        .collect();
    futures_util::future::join_all(drained.into_iter().map(end_session)).await;
}

/// Tears down every live session. The webview calls this on start-up: a
/// reloaded page has forgotten its session ids, so the shells it left running
/// could never be reached or closed from the UI.
#[tauri::command]
pub async fn close_all_exec_sessions(state: State<'_, Arc<AppState>>) -> Result<(), String> {
    close_all_exec_sessions_core(&state).await;
    Ok(())
}

/// Same teardown as [`stop_exec_session`]: Ctrl-C, brief grace so foreground
/// jobs return to the shell prompt, Ctrl-D over the pty, close stdin, abort
/// the output pump.
async fn end_session(session: ExecSession) {
    let _ = session.stdin_tx.send(b"\x03".to_vec());
    sleep(Duration::from_millis(END_SESSION_SIGINT_GRACE_MS)).await;
    let _ = session.stdin_tx.send(b"\x04".to_vec());
    sleep(Duration::from_millis(END_SESSION_EOF_GRACE_MS)).await;
    drop(session.stdin_tx);
    session.task.abort();
}

#[cfg(test)]
mod tests {
    use super::*;
    use bollard::container::LogOutput;

    #[test]
    fn clamp_dim_keeps_terminal_sizes_sane() {
        assert_eq!(clamp_dim(80), 80);
        assert_eq!(clamp_dim(0), 1);
        assert_eq!(clamp_dim(-5), 1);
        assert_eq!(clamp_dim(10_000), 500);
    }

    #[test]
    fn stdout_chunks_encode_losslessly_as_base64() {
        let chunk = LogOutput::StdOut {
            message: bytes::Bytes::from_static(
                b"\x1b[32mchao\x0a ti\xe1\xba\xbfng vi\xe1\xbb\x87t",
            ),
        };
        let encoded = encode_output(&chunk);
        let decoded = base64::engine::general_purpose::STANDARD
            .decode(&encoded)
            .expect("valid base64");
        assert_eq!(
            decoded,
            b"\x1b[32mchao\x0a ti\xe1\xba\xbfng vi\xe1\xbb\x87t"
        );
    }

    #[test]
    fn stderr_and_console_chunks_encode() {
        for log in [
            LogOutput::StdErr {
                message: bytes::Bytes::from_static(b"boom"),
            },
            LogOutput::Console {
                message: bytes::Bytes::from_static(b"tty line"),
            },
        ] {
            let decoded = base64::engine::general_purpose::STANDARD
                .decode(encode_output(&log))
                .expect("valid base64");
            assert!(!decoded.is_empty());
        }
    }

    #[test]
    fn split_shell_args_handles_quotes_and_escapes() {
        assert_eq!(
            split_shell_args("/bin/bash -l").unwrap(),
            vec!["/bin/bash", "-l"]
        );
        assert_eq!(
            split_shell_args(r#"/bin/sh -c "echo 'hi there'""#).unwrap(),
            vec!["/bin/sh", "-c", "echo 'hi there'"]
        );
        assert!(split_shell_args("/bin/sh -c 'unclosed").is_err());
    }

    #[test]
    fn build_shell_candidates_falls_back_through_bin_sh_and_sh() {
        let (cands, is_def) = build_shell_candidates("/bin/bash -l", None).unwrap();
        assert!(is_def);
        assert_eq!(
            cands,
            vec![
                vec!["/bin/bash".to_string(), "-l".to_string()],
                vec!["/bin/sh".to_string()],
                vec!["sh".to_string()],
            ]
        );
        let (cands2, _) = build_shell_candidates("sh", None).unwrap();
        assert_eq!(
            cands2,
            vec![vec!["sh".to_string()], vec!["/bin/sh".to_string()]]
        );
    }
}
