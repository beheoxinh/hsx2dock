use std::collections::HashMap;
use std::path::Path;
use std::sync::Arc;
use tauri::State;

use crate::docker::models::VolumeItem;
use crate::fsutil::{dir_size_with_deadline, DirSize};
use crate::state::AppState;

/// Lists volumes and, for each one whose mountpoint is a readable local
/// directory, attaches the on-disk size. Drivers that expose a non-local path
/// (or an unreadable one) get `size: None` rather than failing the whole list.
#[tauri::command]
pub async fn list_volumes(state: State<'_, Arc<AppState>>) -> Result<Vec<VolumeItem>, String> {
    list_volumes_core(&state).await
}

/// App-free core of [`list_volumes`], shared with the MCP server.
pub(crate) async fn list_volumes_core(state: &AppState) -> Result<Vec<VolumeItem>, String> {
    let client = state.get_client().await?;
    let mut volumes = client.list_volumes().await.map_err(|e| e.to_string())?;

    // A remote daemon's mountpoints are paths on *its* host. Walking them here
    // read whatever happened to sit at the same path locally (often the
    // system Docker's own volumes) and reported that as the remote size.
    if state.engine_control_guard().await.is_err() {
        for v in volumes.iter_mut() {
            v.size = None;
            v.restricted_dirs = 0;
        }
        return Ok(volumes);
    }

    let mountpoints: Vec<String> = volumes.iter().map(|v| v.mountpoint.clone()).collect();
    let sizes = get_volume_sizes(mountpoints).await?;
    for v in volumes.iter_mut() {
        match sizes.get(&v.mountpoint).copied().flatten() {
            Some(ds) => {
                v.size = Some(ds.bytes);
                v.restricted_dirs = ds.restricted_dirs;
            }
            // Unreadable / non-local mountpoint: leave size unknown.
            None => {
                v.size = None;
                v.restricted_dirs = 0;
            }
        }
    }
    Ok(volumes)
}

/// How long a walked size is reused. Every list used to walk every volume in
/// series — hundreds of volumes (or one big database) made each refresh of
/// the Volumes page and the Dashboard take seconds of disk I/O.
const VOLUME_SIZE_TTL: std::time::Duration = std::time::Duration::from_secs(120);
const VOLUME_SIZE_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(10);
const VOLUME_WALKERS: usize = 6;

type SizeEntry = (std::time::Instant, Option<DirSize>);
static VOLUME_SIZES: std::sync::Mutex<Option<HashMap<String, SizeEntry>>> =
    std::sync::Mutex::new(None);
static VOLUME_SIZING: tokio::sync::Mutex<()> = tokio::sync::Mutex::const_new(());
static VOLUME_REVALIDATING: std::sync::atomic::AtomicBool =
    std::sync::atomic::AtomicBool::new(false);

fn invalidate_volume_sizes() {
    if let Ok(mut guard) = VOLUME_SIZES.lock() {
        *guard = None;
    }
}

fn cached_mountpoints() -> HashMap<String, Option<DirSize>> {
    VOLUME_SIZES
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .as_ref()
        .map(|cache| cache.iter().map(|(k, (_, s))| (k.clone(), *s)).collect())
        .unwrap_or_default()
}

/// Inspects `VOLUME_SIZES` for `mountpoints`, returning `(snapshot, has_missing, has_stale)`.
fn inspect_volume_cache(
    mountpoints: &[String],
) -> (HashMap<String, Option<DirSize>>, bool, bool) {
    let guard = VOLUME_SIZES.lock().unwrap_or_else(|e| e.into_inner());
    let mut snapshot = HashMap::with_capacity(mountpoints.len());
    let mut has_missing = false;
    let mut has_stale = false;
    for m in mountpoints {
        match guard.as_ref().and_then(|c| c.get(m)) {
            Some((ts, size)) => {
                snapshot.insert(m.clone(), *size);
                if ts.elapsed() >= VOLUME_SIZE_TTL {
                    has_stale = true;
                }
            }
            None => {
                has_missing = true;
            }
        }
    }
    (snapshot, has_missing, has_stale)
}

/// Triggers a single-flight background refresh for stale volume sizes.
fn spawn_volume_revalidation(mountpoints: Vec<String>) {
    if VOLUME_REVALIDATING.swap(true, std::sync::atomic::Ordering::AcqRel) {
        return;
    }
    crate::runtime::spawn(async move {
        struct Reset;
        impl Drop for Reset {
            fn drop(&mut self) {
                VOLUME_REVALIDATING.store(false, std::sync::atomic::Ordering::Release);
            }
        }
        let _reset = Reset;
        let _sizing = VOLUME_SIZING.lock().await;
        let deadline = std::time::Instant::now() + VOLUME_SIZE_TIMEOUT;
        let _ = tokio::time::timeout(
            VOLUME_SIZE_TIMEOUT + std::time::Duration::from_secs(1),
            tokio::task::spawn_blocking(move || sized_mountpoints(&mountpoints, deadline)),
        )
        .await;
    });
}

/// Stale-while-revalidate lookup for volume sizes: returns immediately with
/// cached values when every mountpoint is already known (revalidating stale ones
/// in the background), and only blocks (bounded by `VOLUME_SIZE_TIMEOUT`) on a
/// cold miss for uncached mountpoints.
async fn get_volume_sizes(
    mountpoints: Vec<String>,
) -> Result<HashMap<String, Option<DirSize>>, String> {
    let (snapshot, has_missing, has_stale) = inspect_volume_cache(&mountpoints);
    if !has_missing {
        if has_stale {
            spawn_volume_revalidation(mountpoints);
        }
        return Ok(snapshot);
    }

    // Single flight: the Dashboard and the Volumes page list together, and
    // each used to walk every volume on disk on its own.
    let _sizing = VOLUME_SIZING.lock().await;
    let (snapshot, has_missing, has_stale) = inspect_volume_cache(&mountpoints);
    if !has_missing {
        if has_stale {
            spawn_volume_revalidation(mountpoints);
        }
        return Ok(snapshot);
    }

    let deadline = std::time::Instant::now() + VOLUME_SIZE_TIMEOUT;
    match tokio::time::timeout(
        VOLUME_SIZE_TIMEOUT + std::time::Duration::from_secs(1),
        tokio::task::spawn_blocking(move || sized_mountpoints(&mountpoints, deadline)),
    )
    .await
    {
        Ok(Ok(map)) => Ok(map),
        Ok(Err(e)) => Err(format!("size calculation task failed: {e}")),
        Err(_) => {
            tracing::warn!(
                "Volume size calculation timed out after {}s; returning cached sizes only",
                VOLUME_SIZE_TIMEOUT.as_secs()
            );
            Ok(cached_mountpoints())
        }
    }
}

/// Sizes for `mountpoints`: fresh cache entries as they are, stale or new
/// ones walked in parallel until `deadline`. Entries for volumes that no longer
/// exist are dropped. `None` = unreadable mountpoint.
fn sized_mountpoints(
    mountpoints: &[String],
    deadline: std::time::Instant,
) -> HashMap<String, Option<DirSize>> {
    let wanted: std::collections::HashSet<&String> = mountpoints.iter().collect();
    let stale: Vec<String> = {
        let mut guard = VOLUME_SIZES.lock().unwrap_or_else(|e| e.into_inner());
        let cache = guard.get_or_insert_with(HashMap::new);
        cache.retain(|k, _| wanted.contains(k));
        mountpoints
            .iter()
            .filter(|m| {
                cache
                    .get(*m)
                    .is_none_or(|(ts, _)| ts.elapsed() >= VOLUME_SIZE_TTL)
            })
            .cloned()
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect()
    };

    let walked = walk_parallel_outcomes(&stale, Some(deadline));

    let mut guard = VOLUME_SIZES.lock().unwrap_or_else(|e| e.into_inner());
    let cache = guard.get_or_insert_with(HashMap::new);
    cache.retain(|k, _| wanted.contains(k));
    let now = std::time::Instant::now();
    for (m, timed_out, size) in walked {
        if timed_out {
            // Keep any previously known size instead of replacing it with `None`
            // on timeout, while advancing the timestamp so a giant volume
            // does not stall subsequent calls immediately.
            let prev = cache.get(&m).and_then(|(_, s)| *s);
            cache.insert(m, (now, prev));
        } else {
            cache.insert(m, (now, size));
        }
    }
    cache.iter().map(|(k, (_, s))| (k.clone(), *s)).collect()
}

fn walk_parallel_outcomes(
    paths: &[String],
    deadline: Option<std::time::Instant>,
) -> Vec<(String, bool, Option<DirSize>)> {
    if paths.is_empty() {
        return Vec::new();
    }
    let next = std::sync::atomic::AtomicUsize::new(0);
    let workers = VOLUME_WALKERS.min(paths.len());
    std::thread::scope(|scope| {
        let handles: Vec<_> = (0..workers)
            .map(|_| {
                scope.spawn(|| {
                    let mut done = Vec::new();
                    loop {
                        if deadline.is_some_and(|d| std::time::Instant::now() >= d) {
                            break;
                        }
                        let i = next.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
                        let Some(p) = paths.get(i) else { break };
                        match dir_size_with_deadline(Path::new(p), deadline) {
                            Ok(ds) => done.push((p.clone(), false, Some(ds))),
                            Err(e) if e.kind() == std::io::ErrorKind::TimedOut => {
                                done.push((p.clone(), true, None));
                            }
                            Err(_) => done.push((p.clone(), false, None)),
                        }
                    }
                    done
                })
            })
            .collect();
        handles
            .into_iter()
            .flat_map(|h| h.join().unwrap_or_default())
            .collect()
    })
}

#[cfg_attr(not(test), allow(dead_code))]
fn walk_parallel(
    paths: &[String],
    deadline: Option<std::time::Instant>,
) -> Vec<(String, Option<DirSize>)> {
    walk_parallel_outcomes(paths, deadline)
        .into_iter()
        .map(|(p, _, s)| (p, s))
        .collect()
}

#[tauri::command]
pub async fn create_volume(
    state: State<'_, Arc<AppState>>,
    name: String,
    driver: String,
    driver_opts: Option<HashMap<String, String>>,
    labels: Option<HashMap<String, String>>,
) -> Result<(), String> {
    let client = state.get_client().await?;
    client
        .create_volume(
            &name,
            &driver,
            driver_opts.unwrap_or_default(),
            labels.unwrap_or_default(),
        )
        .await
        .map_err(|e| e.to_string())?;
    invalidate_volume_sizes();
    Ok(())
}

#[tauri::command]
pub async fn remove_volume(
    state: State<'_, Arc<AppState>>,
    name: String,
    force: bool,
) -> Result<(), String> {
    remove_volume_core(&state, &name, force).await
}

/// App-free core of [`remove_volume`].
pub(crate) async fn remove_volume_core(
    state: &AppState,
    name: &str,
    force: bool,
) -> Result<(), String> {
    let client = state.get_client().await?;
    let volumes = client.list_volumes().await.map_err(|e| e.to_string())?;
    if volumes.iter().any(|v| v.protected && v.name == name) {
        return Err(
            "This volume is managed by kind. Remove the cluster from the \
             Kubernetes page instead."
                .to_string(),
        );
    }
    client
        .remove_volume(name, force)
        .await
        .map_err(|e| e.to_string())?;
    invalidate_volume_sizes();
    Ok(())
}

#[tauri::command]
pub async fn prune_volumes(state: State<'_, Arc<AppState>>) -> Result<u64, String> {
    prune_volumes_core(&state).await
}

/// App-free core of [`prune_volumes`].
pub(crate) async fn prune_volumes_core(state: &AppState) -> Result<u64, String> {
    let client = state.get_client().await?;
    let removed = client.prune_volumes().await.map_err(|e| e.to_string())?;
    if removed > 0 {
        invalidate_volume_sizes();
    }
    Ok(removed)
}

#[cfg(test)]
mod size_cache_tests {
    use super::*;

    #[test]
    fn parallel_walk_sizes_every_path_and_marks_missing_ones() {
        let base = std::env::temp_dir().join(format!("hsx-volwalk-{}", std::process::id()));
        let paths: Vec<String> = (0..9)
            .map(|i| {
                let d = base.join(format!("v{i}"));
                std::fs::create_dir_all(&d).unwrap();
                std::fs::write(d.join("f"), vec![0u8; i * 10]).unwrap();
                d.display().to_string()
            })
            .chain(std::iter::once(base.join("missing").display().to_string()))
            .collect();
        let got: HashMap<String, Option<DirSize>> = walk_parallel(&paths, None).into_iter().collect();
        assert_eq!(got.len(), 10);
        for i in 0..9 {
            assert_eq!(got[&paths[i]].unwrap().bytes, (i * 10) as u64);
        }
        assert!(got[&paths[9]].is_none());
        let _ = std::fs::remove_dir_all(&base);
    }
}
