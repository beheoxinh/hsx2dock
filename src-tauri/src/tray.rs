//! System tray: live engine-state icon, Docker/cluster telemetry, and quick
//! actions.
//!
//! All async work funnels through one monitor task fed by a signal channel —
//! menu handlers and event listeners are sync closures, but toggling the engine
//! needs `AppState`'s async locks, so they only enqueue signals.

use std::collections::HashMap;
use std::sync::Mutex;
use std::time::{Duration, Instant};

use serde::Deserialize;
use tauri::image::Image;
use tauri::menu::{Menu, MenuItem, PredefinedMenuItem, Submenu};
use tauri::tray::{TrayIcon, TrayIconBuilder};
use tauri::{AppHandle, Emitter, Listener, Manager, Wry};
use tauri_plugin_notification::NotificationExt;

use crate::docker::models::DaemonState;
use crate::state::AppState;

/// A terminal stream event may re-emit `done` (chunked sends, retries); the
/// same logical outcome must toast once inside this window.
const NOTIFY_COOLDOWN: Duration = Duration::from_secs(15);
/// Menu + tooltip refresh cadence when nothing else is happening.
const REFRESH_INTERVAL: Duration = Duration::from_secs(15);

/// Tray id. The tray-icon crate also names the icon files it writes under
/// `$XDG_RUNTIME_DIR/tray-icon/` after it, and deletes the previous file on
/// every icon change, so it must be unique per app: with Hsx2 Agent Desk also
/// using "main-tray", each app deleted the other's icon and the panel showed a
/// placeholder.
const TRAY_ID: &str = "hsx2dock";

// Menu ids — matched in the tray's `on_menu_event` handler.
const ID_TOGGLE: &str = "engine-toggle";
const ID_RESTART: &str = "engine-restart";
const ID_OPEN_DASHBOARD: &str = "open-dashboard";
const ID_QUIT: &str = "quit";

// Dynamic action prefixes
const GROUP_START_PREFIX: &str = "grp-start-";
const GROUP_STOP_PREFIX: &str = "grp-stop-";
const CLUSTER_NAV_PREFIX: &str = "cls-nav-";
const CLUSTER_START_PREFIX: &str = "cls-start-";
const CLUSTER_STOP_PREFIX: &str = "cls-stop-";
const GATEWAY_ROUTE_PREFIX: &str = "gw-route-";

enum Signal {
    Engine(DaemonState),
    Build {
        tag: String,
        error: Option<String>,
        cancelled: bool,
    },
    Transfer {
        pushed: bool,
        image: String,
        error: Option<String>,
    },
    Kind {
        created: bool,
        name: String,
    },
    Menu(String),
    /// A spawned menu action finished; only triggers a refresh.
    Refresh,
}

/// Everything needed to mutate the tray in place. Menu items are `Clone`
/// (Arc-backed), so callers snapshot out of the mutex and never hold the
/// guard across an `.await`.
#[derive(Clone)]
struct TrayParts {
    tray: Option<TrayIcon<Wry>>,
    menu: Menu<Wry>,
    stats_row: MenuItem<Wry>,
    toggle: MenuItem<Wry>,
    restart: MenuItem<Wry>,
    group_items: Vec<(String, Submenu<Wry>)>,
    cluster_items: Vec<(String, Submenu<Wry>)>,
    menu_sig: String,
    last_color: Option<[u8; 3]>,
    last_tooltip: Option<String>,
    last_status_text: Option<String>,
    last_toggle_state: Option<(bool, bool)>,
    last_restart_enabled: Option<bool>,
    /// Last text written to each group/cluster submenu, keyed `g:<id>` /
    /// `c:<name>`. Every tick rewrote all of them, and each write bumps the
    /// DBusMenu revision, so the panel re-read the whole menu every few seconds.
    item_texts: HashMap<String, String>,
    tx: tokio::sync::mpsc::UnboundedSender<Signal>,
}

pub struct TrayState {
    parts: Mutex<TrayParts>,
}

impl TrayState {
    fn send(&self, signal: Signal) {
        if let Ok(parts) = self.parts.lock() {
            let _ = parts.tx.send(signal);
        }
    }
}

/// Hook for `commands/kind.rs` completion points: queues the success toast
/// through the monitor so prefs/dedup/history all run in one place.
pub fn notify_kind_event(app: &AppHandle, created: bool, name: &str) {
    if let Some(state) = app.try_state::<TrayState>() {
        state.send(Signal::Kind {
            created,
            name: name.to_string(),
        });
    }
}

/// Triggers an immediate tray menu/tooltip refresh (e.g. when UI language changes).
pub fn refresh_tray(app: &AppHandle) {
    if let Some(state) = app.try_state::<TrayState>() {
        state.send(Signal::Refresh);
    }
}

async fn is_vi_lang(app: &AppHandle) -> bool {
    match app.try_state::<std::sync::Arc<AppState>>() {
        Some(s) => s.config.read().await.language == "vi",
        None => false,
    }
}

/// Shown when "Close to tray" hides the window, so the close does not read as
/// a hang. Gated by Settings → Notifications → "Hidden to tray" like every
/// other category; the tray Quit path is what stops the app.
pub fn notify_hidden_to_tray(app: &AppHandle) {
    let app = app.clone();
    crate::runtime::spawn(async move {
        let prefs = notification_prefs(&app).await;
        if !prefs.tray_hidden {
            return;
        }
        let is_vi = is_vi_lang(&app).await;
        if is_vi {
            record_notice(
                &app,
                "Hsx2Dock vẫn đang chạy ngầm",
                "Cửa sổ đã thu nhỏ xuống khay hệ thống và Engine vẫn tiếp tục hoạt động. Nhấn vào biểu tượng khay để mở lại, hoặc chọn Thoát để tắt hoàn toàn.",
            );
        } else {
            record_notice(
                &app,
                "Hsx2Dock is still running",
                "The window is in the tray and the engine keeps running. Click the tray icon to reopen, or Quit there to stop everything.",
            );
        }
    });
}

struct MonitorCtx {
    notified: HashMap<String, Instant>,
    last_engine: Option<DaemonState>,
}

/// The freshly built menu plus the handles `refresh` mutates in place.
struct MenuParts {
    menu: Menu<Wry>,
    stats_row: MenuItem<Wry>,
    toggle: MenuItem<Wry>,
    restart: MenuItem<Wry>,
    group_items: Vec<(String, Submenu<Wry>)>,
    cluster_items: Vec<(String, Submenu<Wry>)>,
    /// Signature of dynamic sections (groups, clusters, gateway routes); changes trigger rebuild.
    menu_sig: String,
}

fn menu_signature(daemon: &DaemonState, stats: Option<&TrayStats>, is_vi: bool) -> String {
    let mut parts = vec![
        format!("lang:{}", if is_vi { "vi" } else { "en" }),
        format!("daemon:{:?}", daemon),
    ];
    let Some(s) = stats else {
        return parts.join("|");
    };
    // Only structural changes (membership, running/total counts, gateway routes)
    // trigger a full GTK/DBusMenu rebuild; CPU/RAM figures update in-place via
    // `Submenu::set_text` so an open tray menu never flickers or closes.
    for g in &s.groups {
        parts.push(format!("g:{}:{}:{}", g.id, g.running, g.total));
    }
    for c in &s.clusters {
        parts.push(format!("c:{}:{}:{}", c.name, c.running, c.nodes));
    }
    parts.push(format!("gw:{}:{}", s.gateway_running, s.active_routes.len()));
    for r in &s.active_routes {
        parts.push(format!("r:{}:{}", r.domain, r.target));
    }
    parts.join("|")
}

/// Status line under the title — engine state and summary.
fn format_status_row(daemon: &DaemonState, stats: Option<&TrayStats>, is_vi: bool) -> String {
    let label = state_label_i18n(daemon, is_vi);
    match stats {
        Some(s) => {
            if is_vi {
                format!(
                    "Engine {} · {} containers · {} đang chạy · {} images",
                    label, s.containers, s.running, s.images
                )
            } else {
                format!(
                    "Engine {} · {} containers · {} running · {} images",
                    label, s.containers, s.running, s.images
                )
            }
        }
        None => format!("Engine {label}"),
    }
}

/// Lays the menu out cleanly: Container Groups, Kubernetes Clusters, Gateway,
/// Open Dashboard, Engine controls, and Quit.
fn build_menu(
    app: &AppHandle,
    daemon: &DaemonState,
    stats: Option<&TrayStats>,
    is_vi: bool,
) -> tauri::Result<MenuParts> {
    let menu = Menu::new(app)?;
    populate_menu(&menu, app, daemon, stats, is_vi)
}

/// Clears `menu` in-place and populates it with fresh items.
///
/// Mutating the single `Menu` instance instead of calling `tray.set_menu(...)`
/// keeps the underlying `GtkMenu` / `DbusmenuServer` alive on Linux
/// (`libayatana-appindicator`), preventing GNOME Shell's AppIndicator extension
/// from losing the menu layout and rendering an empty popup.
fn populate_menu(
    menu: &Menu<Wry>,
    app: &AppHandle,
    daemon: &DaemonState,
    stats: Option<&TrayStats>,
    is_vi: bool,
) -> tauri::Result<MenuParts> {
    if let Ok(existing) = menu.items() {
        for item in existing {
            let _ = match item {
                tauri::menu::MenuItemKind::MenuItem(i) => menu.remove(&i),
                tauri::menu::MenuItemKind::Submenu(s) => menu.remove(&s),
                tauri::menu::MenuItemKind::Predefined(p) => menu.remove(&p),
                tauri::menu::MenuItemKind::Check(c) => menu.remove(&c),
                tauri::menu::MenuItemKind::Icon(i) => menu.remove(&i),
            };
        }
    }

    let stats_row = MenuItem::with_id(
        app,
        "tray-status",
        format_status_row(daemon, stats, is_vi),
        false,
        None::<&str>,
    )?;

    let transitioning = matches!(
        daemon,
        DaemonState::Starting | DaemonState::Stopping | DaemonState::Installing
    );
    let toggle = MenuItem::with_id(
        app,
        ID_TOGGLE,
        if *daemon == DaemonState::Running {
            if is_vi { "Dừng Engine" } else { "Stop Engine" }
        } else {
            if is_vi { "Khởi chạy Engine" } else { "Start Engine" }
        },
        !transitioning,
        None::<&str>,
    )?;
    let restart = MenuItem::with_id(
        app,
        ID_RESTART,
        if is_vi { "Khởi động lại Engine" } else { "Restart Engine" },
        *daemon == DaemonState::Running,
        None::<&str>,
    )?;
    let open_dashboard = MenuItem::with_id(
        app,
        ID_OPEN_DASHBOARD,
        if is_vi { "Mở Dashboard Hsx2Dock" } else { "Open Hsx2Dock Dashboard" },
        true,
        None::<&str>,
    )?;
    let quit = MenuItem::with_id(
        app,
        ID_QUIT,
        if is_vi { "Thoát" } else { "Quit" },
        true,
        None::<&str>,
    )?;

    menu.append(&stats_row)?;

    let mut group_items: Vec<(String, Submenu<Wry>)> = Vec::new();
    let mut cluster_items: Vec<(String, Submenu<Wry>)> = Vec::new();

    if let Some(s) = stats {
        // ================= Container Groups Section =================
        if !s.groups.is_empty() {
            menu.append(&PredefinedMenuItem::separator(app)?)?;
            let groups_header = MenuItem::with_id(
                app,
                "header-groups",
                if is_vi {
                    format!("Nhóm Container ({})", s.groups.len())
                } else {
                    format!("Container Groups ({})", s.groups.len())
                },
                false,
                None::<&str>,
            )?;
            menu.append(&groups_header)?;

            for g in &s.groups {
                let group_title = format_group_title(g, is_vi);
                let group_sub = Submenu::new(app, &group_title, true)?;

                let start_item = MenuItem::with_id(
                    app,
                    format!("{GROUP_START_PREFIX}{}", g.id),
                    if is_vi { "Khởi chạy nhóm" } else { "Start Group" },
                    g.running < g.total,
                    None::<&str>,
                )?;
                let stop_item = MenuItem::with_id(
                    app,
                    format!("{GROUP_STOP_PREFIX}{}", g.id),
                    if is_vi { "Dừng nhóm" } else { "Stop Group" },
                    g.running > 0,
                    None::<&str>,
                )?;

                group_sub.append(&start_item)?;
                group_sub.append(&stop_item)?;
                menu.append(&group_sub)?;
                group_items.push((g.id.clone(), group_sub));
            }
        }

        // ================= Kubernetes Clusters Section =================
        if !s.clusters.is_empty() {
            menu.append(&PredefinedMenuItem::separator(app)?)?;
            let active_cls = s.clusters.iter().filter(|c| c.running > 0).count();
            let cls_header = MenuItem::with_id(
                app,
                "header-clusters",
                if is_vi {
                    format!("Kubernetes Clusters ({}/{} đang hoạt động)", active_cls, s.clusters.len())
                } else {
                    format!("Kubernetes Clusters ({}/{} active)", active_cls, s.clusters.len())
                },
                false,
                None::<&str>,
            )?;
            menu.append(&cls_header)?;

            for c in &s.clusters {
                let cluster_title = format_cluster_title(c, is_vi);
                let cluster_sub = Submenu::new(app, &cluster_title, true)?;

                let nav_item = MenuItem::with_id(
                    app,
                    format!("{CLUSTER_NAV_PREFIX}{}", c.name),
                    if is_vi { "Mở trong ứng dụng" } else { "Open in App" },
                    true,
                    None::<&str>,
                )?;
                let start_item = MenuItem::with_id(
                    app,
                    format!("{CLUSTER_START_PREFIX}{}", c.name),
                    if is_vi { "Khởi chạy Cluster" } else { "Start Cluster" },
                    c.running < c.nodes,
                    None::<&str>,
                )?;
                let stop_item = MenuItem::with_id(
                    app,
                    format!("{CLUSTER_STOP_PREFIX}{}", c.name),
                    if is_vi { "Dừng Cluster" } else { "Stop Cluster" },
                    c.running > 0,
                    None::<&str>,
                )?;

                cluster_sub.append(&nav_item)?;
                cluster_sub.append(&start_item)?;
                cluster_sub.append(&stop_item)?;
                menu.append(&cluster_sub)?;
                cluster_items.push((c.name.clone(), cluster_sub));
            }
        }

        // ================= Gateway Section =================
        menu.append(&PredefinedMenuItem::separator(app)?)?;
        let gw_status_label = if s.gateway_running {
            if is_vi {
                format!("Gateway: Trực tuyến ({} route đang gắn)", s.active_routes.len())
            } else {
                format!("Gateway: Online ({} bound routes)", s.active_routes.len())
            }
        } else if is_vi {
            "Gateway: Ngoại tuyến".to_string()
        } else {
            "Gateway: Offline".to_string()
        };
        let gw_header = MenuItem::with_id(
            app,
            "header-gateway",
            gw_status_label,
            false,
            None::<&str>,
        )?;
        menu.append(&gw_header)?;

        if s.gateway_running && !s.active_routes.is_empty() {
            let routes_sub = Submenu::new(
                app,
                if is_vi {
                    format!("URL công khai ({})", s.active_routes.len())
                } else {
                    format!("Public URLs ({})", s.active_routes.len())
                },
                true,
            )?;
            for r in &s.active_routes {
                let container_info = r
                    .container_name
                    .as_deref()
                    .map(|c| format!(" [{}]", c))
                    .unwrap_or_default();
                let route_item = MenuItem::with_id(
                    app,
                    format!("{GATEWAY_ROUTE_PREFIX}{}", r.public_url),
                    format!("{} → {}{}", r.public_url, r.target, container_info),
                    true,
                    None::<&str>,
                )?;
                routes_sub.append(&route_item)?;
            }
            menu.append(&routes_sub)?;
        }
    }

    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&open_dashboard)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&restart)?;
    menu.append(&toggle)?;
    menu.append(&PredefinedMenuItem::separator(app)?)?;
    menu.append(&quit)?;

    Ok(MenuParts {
        menu: menu.clone(),
        stats_row,
        toggle,
        restart,
        group_items,
        cluster_items,
        menu_sig: menu_signature(daemon, stats, is_vi),
    })
}

fn format_group_title(g: &GroupStat, is_vi: bool) -> String {
    let res_str = if g.running > 0 && (g.cpu_percent > 0.0 || g.mem_usage_mb > 0.0) {
        format!(" · CPU: {:.1}% | RAM: {:.0} MB", g.cpu_percent, g.mem_usage_mb)
    } else {
        String::new()
    };
    if is_vi {
        format!("{} ({}/{} đang chạy){}", g.name, g.running, g.total, res_str)
    } else {
        format!("{} ({}/{} running){}", g.name, g.running, g.total, res_str)
    }
}

fn format_cluster_title(c: &ClusterStat, is_vi: bool) -> String {
    let phase = if c.running == 0 {
        if is_vi { "đã dừng" } else { "stopped" }
    } else if c.running == c.nodes {
        if is_vi { "đang chạy" } else { "running" }
    } else if is_vi {
        "suy giảm"
    } else {
        "degraded"
    };
    let res_str = if c.running > 0 && (c.cpu_percent > 0.0 || c.mem_usage_mb > 0.0) {
        format!(" · CPU: {:.1}% | RAM: {:.0} MB", c.cpu_percent, c.mem_usage_mb)
    } else {
        String::new()
    };
    format!("{} ({}/{} nodes, {}){}", c.name, c.running, c.nodes, phase, res_str)
}

/// Creates the tray + menu, manages [`TrayState`], wires event listeners, and
/// spawns the monitor task. Call from app setup, after `AppState` is managed.
pub fn init_tray(app: &AppHandle) -> tauri::Result<()> {
    let (tx, mut rx) = tokio::sync::mpsc::unbounded_channel::<Signal>();

    let daemon = app
        .try_state::<std::sync::Arc<AppState>>()
        .map(|s| s.daemon_state())
        .unwrap_or_default();
    let is_vi = app
        .try_state::<std::sync::Arc<AppState>>()
        .and_then(|s| s.config.try_read().ok().map(|c| c.language == "vi"))
        .unwrap_or(false);
    // Only the clusters that exist at build time get rows; `refresh` rebuilds
    // the menu when that set changes, so the tray never grows blank rows.
    let built = build_menu(app, &daemon, None, is_vi)?;

    let initial_color = state_color(&daemon);
    let initial_tooltip = format_tooltip_i18n(&state_label_i18n(&daemon, is_vi), None, is_vi);
    let tx_menu = tx.clone();
    let tray = TrayIconBuilder::with_id(TRAY_ID)
        .icon(state_icon(initial_color))
        .icon_as_template(false)
        .tooltip(&initial_tooltip)
        .menu(&built.menu)
        .show_menu_on_left_click(true)
        // Menu clicks only enqueue: engine ops and config writes are async and
        // must not block the GTK main loop.
        .on_menu_event(move |_app, event| {
            let _ = tx_menu.send(Signal::Menu(event.id().as_ref().to_string()));
        })
        .build(app)?;

    app.manage(TrayState {
        parts: Mutex::new(TrayParts {
            tray: Some(tray),
            menu: built.menu,
            stats_row: built.stats_row,
            toggle: built.toggle,
            restart: built.restart,
            group_items: built.group_items,
            cluster_items: built.cluster_items,
            // Leave empty so the first `refresh` on the running GTK main loop
            // always populates the menu and emits `LayoutUpdated` for GNOME
            // AppIndicator, even when the Docker engine is stopped.
            menu_sig: String::new(),
            last_color: Some(initial_color),
            last_tooltip: Some(initial_tooltip),
            last_status_text: None,
            last_toggle_state: None,
            last_restart_enabled: None,
            item_texts: HashMap::new(),
            tx: tx.clone(),
        }),
    });

    // Progress events are emitted from the image/kind commands; listeners
    // translate them into signals so dedup + prefs run once, in the task.
    listen_signal(app, "engine-state-changed", tx.clone(), |payload| {
        serde_json::from_str::<DaemonState>(payload)
            .ok()
            .map(Signal::Engine)
    });
    listen_signal(app, "build-progress", tx.clone(), |payload| {
        // Progress fires per layer chunk (hundreds/s); only the final event
        // matters here, so skip the full parse for the rest.
        if !payload.contains("\"done\":true") {
            return None;
        }
        serde_json::from_str::<BuildEvt>(payload)
            .ok()
            .filter(|e| e.done)
            .map(|e| Signal::Build {
                tag: e.tag,
                error: e.error,
                cancelled: e.cancelled,
            })
    });
    listen_signal(app, "pull-progress", tx.clone(), |payload| {
        // Progress fires per layer chunk (hundreds/s); only the final event
        // matters here, so skip the full parse for the rest.
        if !payload.contains("\"done\":true") {
            return None;
        }
        serde_json::from_str::<TransferEvt>(payload)
            .ok()
            .filter(|e| e.done)
            .map(|e| Signal::Transfer {
                pushed: false,
                image: e.image,
                error: e.error,
            })
    });
    listen_signal(app, "push-progress", tx.clone(), |payload| {
        // Progress fires per layer chunk (hundreds/s); only the final event
        // matters here, so skip the full parse for the rest.
        if !payload.contains("\"done\":true") {
            return None;
        }
        serde_json::from_str::<TransferEvt>(payload)
            .ok()
            .filter(|e| e.done)
            .map(|e| Signal::Transfer {
                pushed: true,
                image: e.image,
                error: e.error,
            })
    });

    let handle = app.clone();
    let tx_loop = tx.clone();
    crate::runtime::spawn(async move {
        let mut ctx = MonitorCtx {
            notified: HashMap::new(),
            // Deliberately None: the first `engine-state-changed` we hear is a
            // real transition (autostart, toggle, or death), so toast it.
            last_engine: None,
        };
        let mut ticker = tokio::time::interval(REFRESH_INTERVAL);
        ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
        refresh(&handle, &mut ctx).await;
        loop {
            tokio::select! {
                sig = rx.recv() => {
                    let Some(sig) = sig else { break };
                    if let Signal::Menu(id) = sig {
                        // Group/cluster power and engine toggles take minutes;
                        // awaited here they froze the tray's refresh and
                        // queued every other click (Quit included) behind
                        // them. They run on their own and ask for a refresh.
                        let app = handle.clone();
                        let tx = tx_loop.clone();
                        crate::runtime::spawn(async move {
                            handle_menu(&app, &id).await;
                            let _ = tx.send(Signal::Refresh);
                        });
                        continue;
                    }
                    handle_signal(&handle, &mut ctx, sig).await;
                    refresh(&handle, &mut ctx).await;
                }
                _ = ticker.tick() => refresh(&handle, &mut ctx).await,
            }
        }
    });

    Ok(())
}

/// Subscribes `parse` over an emitted event and forwards the signal; payloads
/// that fail to parse are dropped (never crash the tray on a shape change).
fn listen_signal<F>(
    app: &AppHandle,
    event: &str,
    tx: tokio::sync::mpsc::UnboundedSender<Signal>,
    parse: F,
) where
    F: Fn(&str) -> Option<Signal> + Send + 'static,
{
    app.listen(event, move |e| {
        if let Some(sig) = parse(e.payload()) {
            let _ = tx.send(sig);
        }
    });
}

#[derive(Deserialize)]
struct BuildEvt {
    tag: String,
    #[allow(dead_code)]
    done: bool,
    #[serde(default)]
    cancelled: bool,
    #[serde(default)]
    error: Option<String>,
}

#[derive(Deserialize)]
struct TransferEvt {
    image: String,
    #[allow(dead_code)]
    done: bool,
    #[serde(default)]
    error: Option<String>,
}

fn should_notify_engine_state(prev: Option<&DaemonState>, next: &DaemonState) -> bool {
    if prev == Some(next) {
        return false;
    }
    match next {
        DaemonState::Running | DaemonState::Error(_) => true,
        // Avoid firing a spurious "Engine stopped" toast on boot baseline (`None -> Stopped`).
        DaemonState::Stopped => prev.is_some(),
        _ => false,
    }
}

async fn handle_signal(app: &AppHandle, ctx: &mut MonitorCtx, signal: Signal) {
    let is_vi = is_vi_lang(app).await;
    match signal {
        Signal::Engine(state) => {
            let prefs = notification_prefs(app).await;
            if prefs.engine_state && should_notify_engine_state(ctx.last_engine.as_ref(), &state) {
                match &state {
                    DaemonState::Running => {
                        if is_vi {
                            record_notice(app, "Engine đã khởi chạy", "Docker Engine đang hoạt động");
                        } else {
                            record_notice(app, "Engine started", "Docker engine is running");
                        }
                    }
                    DaemonState::Stopped => {
                        if is_vi {
                            record_notice(app, "Engine đã dừng", "Docker Engine đã dừng hoạt động");
                        } else {
                            record_notice(app, "Engine stopped", "Docker engine has stopped");
                        }
                    }
                    DaemonState::Error(e) => {
                        record_notice(app, if is_vi { "Lỗi Engine" } else { "Engine error" }, e);
                    }
                    // Transient / install states are not worth a toast; the
                    // follow-up settled state covers the outcome.
                    _ => {}
                }
            }
            ctx.last_engine = Some(state);
        }
        Signal::Build {
            tag,
            error,
            cancelled,
        } => {
            if cancelled {
                return;
            }
            let prefs = notification_prefs(app).await;
            if !prefs.build_done {
                return;
            }
            if !should_notify(&mut ctx.notified, &format!("build:{tag}"), NOTIFY_COOLDOWN) {
                return;
            }
            match error {
                Some(err) => {
                    let last = err.lines().last().unwrap_or(err.as_str());
                    let title = if is_vi {
                        format!("Build thất bại — {tag}")
                    } else {
                        format!("Build failed — {tag}")
                    };
                    record_notice(app, &title, last);
                }
                None => record_notice(
                    app,
                    if is_vi { "Build thành công" } else { "Build succeeded" },
                    &tag,
                ),
            }
        }
        Signal::Transfer {
            pushed,
            image,
            error,
        } => {
            let prefs = notification_prefs(app).await;
            if !prefs.transfer_done {
                return;
            }
            let verb = if pushed { "push" } else { "pull" };
            if !should_notify(
                &mut ctx.notified,
                &format!("{verb}:{image}"),
                NOTIFY_COOLDOWN,
            ) {
                return;
            }
            match error {
                Some(err) => {
                    let last = err.lines().last().unwrap_or(err.as_str());
                    let title = if pushed {
                        if is_vi { "Đẩy Image thất bại" } else { "Image push failed" }
                    } else if is_vi {
                        "Tải Image thất bại"
                    } else {
                        "Image pull failed"
                    };
                    record_notice(app, title, &format!("{image}: {last}"));
                }
                None => {
                    let title = if pushed {
                        if is_vi { "Đã đẩy Image lên Registry" } else { "Image pushed" }
                    } else if is_vi {
                        "Đã tải Image"
                    } else {
                        "Image pulled"
                    };
                    record_notice(app, title, &image);
                }
            }
        }
        Signal::Kind { created, name } => {
            let prefs = notification_prefs(app).await;
            if !prefs.kind_events {
                return;
            }
            let verb = if created { "create" } else { "delete" };
            if !should_notify(
                &mut ctx.notified,
                &format!("kind:{verb}:{name}"),
                NOTIFY_COOLDOWN,
            ) {
                return;
            }
            if created {
                let title = if is_vi {
                    format!("Kind Cluster '{name}' đã sẵn sàng")
                } else {
                    format!("Kind cluster '{name}' is ready")
                };
                record_notice(app, &title, "");
            } else {
                let title = if is_vi {
                    format!("Đã xóa Kind Cluster '{name}'")
                } else {
                    format!("Kind cluster '{name}' deleted")
                };
                record_notice(app, &title, "");
            }
        }
        Signal::Menu(id) => handle_menu(app, &id).await,
        Signal::Refresh => {}
    }
}

async fn handle_menu(app: &AppHandle, id: &str) {
    let is_vi = is_vi_lang(app).await;
    match id {
        ID_TOGGLE => toggle_engine_from_tray(app).await,
        ID_RESTART => restart_engine_from_tray(app).await,
        ID_OPEN_DASHBOARD => {
            show_main_window(app);
            let _ = app.emit("tray-navigate", "dashboard");
        }
        ID_QUIT => app.exit(0),

        // Container Group start/stop actions
        id if id.starts_with(GROUP_START_PREFIX) => {
            let group_id = &id[GROUP_START_PREFIX.len()..];
            if let Some(state) = app.try_state::<std::sync::Arc<AppState>>() {
                match crate::commands::groups::start_container_group_core(&state, group_id).await {
                    Ok(summary) => record_notice(
                        app,
                        if is_vi { "Đã khởi chạy nhóm Container" } else { "Container Group Started" },
                        &summary,
                    ),
                    Err(e) => record_notice(
                        app,
                        if is_vi { "Khởi chạy nhóm thất bại" } else { "Start Group Failed" },
                        &e,
                    ),
                }
            }
        }
        id if id.starts_with(GROUP_STOP_PREFIX) => {
            let group_id = &id[GROUP_STOP_PREFIX.len()..];
            if let Some(state) = app.try_state::<std::sync::Arc<AppState>>() {
                match crate::commands::groups::stop_container_group_core(&state, group_id).await {
                    Ok(summary) => record_notice(
                        app,
                        if is_vi { "Đã dừng nhóm Container" } else { "Container Group Stopped" },
                        &summary,
                    ),
                    Err(e) => record_notice(
                        app,
                        if is_vi { "Dừng nhóm thất bại" } else { "Stop Group Failed" },
                        &e,
                    ),
                }
            }
        }

        // Kubernetes Cluster actions
        id if id.starts_with(CLUSTER_NAV_PREFIX) => {
            show_main_window(app);
            let cluster = &id[CLUSTER_NAV_PREFIX.len()..];
            let _ = app.emit("tray-navigate", format!("kubernetes:{cluster}"));
        }
        id if id.starts_with(CLUSTER_START_PREFIX) => {
            let cluster = &id[CLUSTER_START_PREFIX.len()..];
            if let Some(state) = app.try_state::<std::sync::Arc<AppState>>() {
                match crate::commands::kind::set_cluster_power(Some(app), &state, cluster, true).await {
                    Ok(()) => record_notice(
                        app,
                        if is_vi { "Đã khởi chạy Cluster" } else { "Cluster Started" },
                        &if is_vi {
                            format!("Kind Cluster '{cluster}' đã khởi chạy")
                        } else {
                            format!("Kind cluster '{cluster}' started")
                        },
                    ),
                    Err(e) => record_notice(
                        app,
                        if is_vi { "Khởi chạy Cluster thất bại" } else { "Start Cluster Failed" },
                        &e,
                    ),
                }
            }
        }
        id if id.starts_with(CLUSTER_STOP_PREFIX) => {
            let cluster = &id[CLUSTER_STOP_PREFIX.len()..];
            if let Some(state) = app.try_state::<std::sync::Arc<AppState>>() {
                match crate::commands::kind::set_cluster_power(Some(app), &state, cluster, false).await {
                    Ok(()) => record_notice(
                        app,
                        if is_vi { "Đã dừng Cluster" } else { "Cluster Stopped" },
                        &if is_vi {
                            format!("Kind Cluster '{cluster}' đã dừng")
                        } else {
                            format!("Kind cluster '{cluster}' stopped")
                        },
                    ),
                    Err(e) => record_notice(
                        app,
                        if is_vi { "Dừng Cluster thất bại" } else { "Stop Cluster Failed" },
                        &e,
                    ),
                }
            }
        }

        // Public Gateway Route item click -> open in default browser
        id if id.starts_with(GATEWAY_ROUTE_PREFIX) => {
            let url = &id[GATEWAY_ROUTE_PREFIX.len()..];
            // Reaped on a helper thread so each click does not leave a zombie.
            if let Ok(mut child) = std::process::Command::new("xdg-open").arg(url).spawn() {
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
            }
        }

        _ => {}
    }
}

/// Label "main" comes from tauri.conf.json; show+unminimize+focus covers every
/// way the window can be hidden.
fn show_main_window(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("main") {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
    }
}

/// Tray Start/Stop: same EngineManager path as `toggle_engine`, but hard-gated
/// on `engine_control_guard` so a remote endpoint can never be bypassed.
async fn toggle_engine_from_tray(app: &AppHandle) {
    let Some(state) = app.try_state::<std::sync::Arc<AppState>>() else {
        return;
    };
    if let Err(e) = state.engine_control_guard().await {
        // Immediate feedback to a click — not a preference-gated broadcast.
        record_notice(app, "Engine controls unavailable", &e);
        return;
    }
    let _lifecycle = match crate::runtime::claim_engine_lifecycle() {
        Ok(g) => g,
        Err(e) => return record_notice(app, "Engine busy", &e),
    };
    match state.daemon_state() {
        DaemonState::Running => {
            let engine = state.engine.clone();
            match crate::runtime::engine_op(move || engine.stop()).await {
                Ok(Ok(())) => {
                    state.invalidate_client();
                }
                Ok(Err(e)) => record_notice(app, "Engine stop failed", &e.to_string()),
                Err(e) => record_notice(app, "Engine stop failed", &e),
            }
        }
        DaemonState::Stopped | DaemonState::NotInstalled => {
            let engine = state.engine.clone();
            match crate::runtime::engine_op(move || engine.start()).await {
                Ok(Ok(())) => {
                    let _ = state.get_client().await;
                }
                Ok(Err(e)) => record_notice(app, "Engine start failed", &e.to_string()),
                Err(e) => record_notice(app, "Engine start failed", &e),
            }
        }
        // Mid-transition clicks are ignored; the running op owns the state.
        _ => {}
    }
}

/// Tray Restart: a stop followed by a start through the same gated path.
/// Refuses to run against a remote endpoint, exactly like the toggle.
async fn restart_engine_from_tray(app: &AppHandle) {
    let Some(state) = app.try_state::<std::sync::Arc<AppState>>() else {
        return;
    };
    if let Err(e) = state.engine_control_guard().await {
        record_notice(app, "Engine controls unavailable", &e);
        return;
    }
    let _lifecycle = match crate::runtime::claim_engine_lifecycle() {
        Ok(g) => g,
        Err(e) => return record_notice(app, "Engine busy", &e),
    };
    if state.daemon_state() != DaemonState::Running {
        return;
    }
    let engine = state.engine.clone();
    match crate::runtime::engine_op(move || engine.stop()).await {
        Ok(Ok(())) => {
            state.invalidate_client();
        }
        Ok(Err(e)) => {
            record_notice(app, "Engine restart failed", &e.to_string());
            return;
        }
        Err(e) => {
            record_notice(app, "Engine restart failed", &e);
            return;
        }
    }
    let engine = state.engine.clone();
    match crate::runtime::engine_op(move || engine.start()).await {
        Ok(Ok(())) => {
            let _ = state.get_client().await;
        }
        Ok(Err(e)) => record_notice(app, "Engine restart failed", &e.to_string()),
        Err(e) => record_notice(app, "Engine restart failed", &e),
    }
}

async fn notification_prefs(app: &AppHandle) -> crate::config::NotificationPrefs {
    // `try_read` fell back to the defaults whenever a writer held the lock,
    // so a notification the user turned off could still fire.
    match app.try_state::<std::sync::Arc<AppState>>() {
        Some(s) => s.config.read().await.notifications.clone(),
        None => Default::default(),
    }
}

/// Shows a desktop notification. Callers check the Settings prefs first;
/// interactive failures (guard errors, start/stop failures) bypass them.
fn record_notice(app: &AppHandle, title: &str, body: &str) {
    show_toast(app, title, body);
}

fn show_toast(app: &AppHandle, title: &str, body: &str) {
    if let Err(e) = app.notification().builder().title(title).body(body).show() {
        tracing::warn!("desktop notification failed: {e}");
    }
}

/// One-shot dedupe for terminal stream events: streams can re-emit `done`,
/// so the same logical outcome must toast once per cooldown window.
pub fn should_notify(seen: &mut HashMap<String, Instant>, key: &str, cooldown: Duration) -> bool {
    let now = Instant::now();
    if let Some(prev) = seen.get(key) {
        if now.duration_since(*prev) < cooldown {
            return false;
        }
    }
    seen.insert(key.to_string(), now);
    if seen.len() > 256 {
        seen.retain(|_, t| now.duration_since(*t) < cooldown);
    }
    true
}

struct TrayStats {
    containers: usize,
    running: usize,
    images: usize,
    kinds: usize,
    groups: Vec<GroupStat>,
    clusters: Vec<ClusterStat>,
    gateway_running: bool,
    active_routes: Vec<ActiveRouteStat>,
}

#[derive(Clone, Debug, PartialEq)]
struct GroupStat {
    id: String,
    name: String,
    total: usize,
    running: usize,
    cpu_percent: f64,
    mem_usage_mb: f64,
}

/// One kind cluster as the tray menu reports it.
#[derive(Clone, Debug, PartialEq)]
struct ClusterStat {
    name: String,
    nodes: usize,
    running: usize,
    cpu_percent: f64,
    mem_usage_mb: f64,
}

#[derive(Clone, Debug, PartialEq)]
struct ActiveRouteStat {
    domain: String,
    public_url: String,
    target: String,
    container_name: Option<String>,
}

async fn refresh(app: &AppHandle, _ctx: &mut MonitorCtx) {
    let Some(state) = app.try_state::<std::sync::Arc<AppState>>() else {
        return;
    };
    let is_vi = state.config.read().await.language == "vi";
    let remote = state.remote_endpoint_active().await;
    let daemon = if remote {
        match tokio::time::timeout(TRAY_CALL_TIMEOUT, state.get_client()).await {
            Ok(Ok(_)) => DaemonState::Running,
            _ => DaemonState::Stopped,
        }
    } else {
        state.daemon_state()
    };
    let stats = fetch_stats(&state, &daemon).await;

    let handle = app.clone();
    let _ = app.run_on_main_thread(move || {
        apply_tray_update(&handle, &daemon, stats.as_ref(), is_vi);
    });
}

/// Runs on the GTK/UI main thread so `Menu`, `Submenu`, `set_menu`, `set_icon`,
/// and `set_tooltip` never touch GTK3/libayatana-appindicator from a Tokio worker.
fn apply_tray_update(
    app: &AppHandle,
    daemon: &DaemonState,
    stats: Option<&TrayStats>,
    is_vi: bool,
) {
    let Some(ts) = app.try_state::<TrayState>() else {
        return;
    };
    let Ok(mut guard) = ts.parts.lock() else {
        return;
    };

    let label = state_label_i18n(daemon, is_vi);
    let color = state_color(daemon);
    let tooltip = format_tooltip_i18n(
        &label,
        stats.map(|s| (s.containers, s.running, s.images, s.kinds)),
        is_vi,
    );

    if guard.last_color != Some(color) {
        if let Some(tray) = &guard.tray {
            let _ = tray.set_icon(Some(state_icon(color)));
        }
        guard.last_color = Some(color);
    }
    if guard.last_tooltip.as_deref() != Some(tooltip.as_str()) {
        if let Some(tray) = &guard.tray {
            let _ = tray.set_tooltip(Some(&tooltip));
        }
        guard.last_tooltip = Some(tooltip);
    }

    let sig = menu_signature(daemon, stats, is_vi);
    if guard.menu_sig != sig {
        let menu = guard.menu.clone();
        if let Ok(built) = populate_menu(&menu, app, daemon, stats, is_vi) {
            guard.stats_row = built.stats_row;
            guard.toggle = built.toggle;
            guard.restart = built.restart;
            guard.group_items = built.group_items;
            guard.cluster_items = built.cluster_items;
            guard.menu_sig = built.menu_sig;
            guard.last_status_text = Some(format_status_row(daemon, stats, is_vi));
            let running = *daemon == DaemonState::Running;
            let transitioning = matches!(
                daemon,
                DaemonState::Starting | DaemonState::Stopping | DaemonState::Installing
            );
            guard.last_toggle_state = Some((running, !transitioning));
            guard.last_restart_enabled = Some(running);
            guard.item_texts.clear();
            return;
        }
    }

    update_rows(&mut guard, daemon, &label, stats, is_vi);
}

/// Writes the live values into the current menu handles. Row count and names
/// are owned by `populate_menu`; this only updates text and enabled state when
/// values actually change so DBusMenu revision does not churn every tick.
fn update_rows(
    parts: &mut TrayParts,
    daemon: &DaemonState,
    _label: &str,
    stats: Option<&TrayStats>,
    is_vi: bool,
) {
    let status_text = format_status_row(daemon, stats, is_vi);
    if parts.last_status_text.as_deref() != Some(status_text.as_str()) {
        let _ = parts.stats_row.set_text(&status_text);
        parts.last_status_text = Some(status_text);
    }

    let running = *daemon == DaemonState::Running;
    let transitioning = matches!(
        daemon,
        DaemonState::Starting | DaemonState::Stopping | DaemonState::Installing
    );
    let toggle_state = (running, !transitioning);
    if parts.last_toggle_state != Some(toggle_state) {
        let _ = parts.toggle.set_text(if running {
            if is_vi { "Dừng Engine" } else { "Stop Engine" }
        } else if is_vi {
            "Khởi chạy Engine"
        } else {
            "Start Engine"
        });
        let _ = parts.toggle.set_enabled(!transitioning);
        parts.last_toggle_state = Some(toggle_state);
    }

    if parts.last_restart_enabled != Some(running) {
        let _ = parts.restart.set_enabled(running);
        parts.last_restart_enabled = Some(running);
    }

    if let Some(s) = stats {
        for (id, sub) in &parts.group_items {
            if let Some(g) = s.groups.iter().find(|g| &g.id == id) {
                let text = format_group_title(g, is_vi);
                let key = format!("g:{id}");
                if parts.item_texts.get(&key) != Some(&text) {
                    let _ = sub.set_text(&text);
                    parts.item_texts.insert(key, text);
                }
            }
        }
        for (name, sub) in &parts.cluster_items {
            if let Some(c) = s.clusters.iter().find(|c| &c.name == name) {
                let text = format_cluster_title(c, is_vi);
                let key = format!("c:{name}");
                if parts.item_texts.get(&key) != Some(&text) {
                    let _ = sub.set_text(&text);
                    parts.item_texts.insert(key, text);
                }
            }
        }
    }
}

/// Image count for the status row, per endpoint. Listing images walks every
/// layer on the daemon side; the count rarely changes, so a minute-old figure
/// is fine. A failed listing falls back to the last good count for the same
/// endpoint (or 0), so one slow call does not blank every tray statistic.
async fn cached_image_count(
    client: &crate::docker::client::DockerClient,
    configured: &str,
    endpoint_key: &str,
) -> usize {
    static CACHE: Mutex<Option<HashMap<String, (Instant, usize)>>> = Mutex::new(None);
    const TTL: Duration = Duration::from_secs(60);
    let last = CACHE
        .lock()
        .ok()
        .and_then(|g| g.as_ref().and_then(|m| m.get(endpoint_key).copied()));
    if let Some((at, n)) = last {
        if at.elapsed() < TTL {
            return n;
        }
    }
    match tokio::time::timeout(TRAY_CALL_TIMEOUT, client.list_images_visible(Some(configured))).await
    {
        Ok(Ok(images)) => {
            let n = images.len();
            if let Ok(mut g) = CACHE.lock() {
                g.get_or_insert_with(HashMap::new)
                    .insert(endpoint_key.to_string(), (Instant::now(), n));
            }
            n
        }
        _ => last.map_or(0, |(_, n)| n),
    }
}

/// Upper bound for one docker call made for the tray, so a hung daemon cannot
/// hold the tray refresh forever. Same bound the background monitor uses.
const TRAY_CALL_TIMEOUT: Duration = Duration::from_secs(8);

/// Max age for reusing `state.cached_containers` in the tray refresh.
const TRAY_CONTAINERS_TTL: Duration = Duration::from_secs(15);

async fn fetch_stats(state: &AppState, daemon: &DaemonState) -> Option<TrayStats> {
    if *daemon != DaemonState::Running {
        return None;
    }
    let client = tokio::time::timeout(TRAY_CALL_TIMEOUT, state.get_client())
        .await
        .ok()?
        .ok()?;
    let cached = {
        let guard = state.cached_containers.read().await;
        guard
            .as_ref()
            .filter(|(ts, _)| ts.elapsed() < TRAY_CONTAINERS_TTL)
            .map(|(_, list)| list.clone())
    };
    let containers = match cached {
        Some(list) => list,
        None => tokio::time::timeout(TRAY_CALL_TIMEOUT, client.list_containers(true))
            .await
            .ok()?
            .ok()?,
    };
    let total = containers.len();
    let running = containers.iter().filter(|c| c.running).count();
    // Only the pieces of config the tray reads, in one lock: cloning the whole
    // config (endpoints, registries, kind prefs…) every tick was wasted work.
    let (configured, container_groups, gateway_routes, https_port, endpoint_key) = {
        let cfg = state.config.read().await;
        (
            cfg.kind_default_image.clone(),
            cfg.container_groups.clone(),
            cfg.gateway_routes.clone(),
            cfg.gateway_https_port,
            cfg.active_endpoint.clone().unwrap_or_else(|| "local".to_string()),
        )
    };
    let images = cached_image_count(&client, &configured, &endpoint_key).await;

    // 1. Group stats: read from cached_stats updated by background monitor
    // so tray refresh is instant and does not bombard the Docker socket with sequential HTTP calls
    let stats_by_id: HashMap<String, (f64, f64)> = {
        let guard = state.cached_stats.read().await;
        guard
            .iter()
            .map(|(id, s)| {
                let mem_mb = s.mem_usage as f64 / (1024.0 * 1024.0);
                (id.clone(), (s.cpu_percent, mem_mb))
            })
            .collect()
    };

    // Build container groups (compose projects + custom groups + isolated)
    let mut groups: Vec<GroupStat> = Vec::new();

    // Compose projects
    let mut compose_map: HashMap<String, Vec<&crate::docker::models::ContainerItem>> = HashMap::new();
    for c in &containers {
        if let Some(ref proj) = c.compose_project {
            compose_map.entry(proj.clone()).or_default().push(c);
        }
    }
    for (proj, members) in compose_map {
        let mut g_running = 0;
        let mut g_cpu = 0.0;
        let mut g_mem = 0.0;
        for m in &members {
            if m.running {
                g_running += 1;
                if let Some(&(cpu, mem)) = stats_by_id.get(&m.id) {
                    g_cpu += cpu;
                    g_mem += mem;
                }
            }
        }
        groups.push(GroupStat {
            id: format!("compose:{proj}"),
            name: format!("compose: {proj}"),
            total: members.len(),
            running: g_running,
            cpu_percent: (g_cpu * 10.0).round() / 10.0,
            mem_usage_mb: (g_mem * 10.0).round() / 10.0,
        });
    }

    // Custom user groups
    let mut custom_claimed_tokens = std::collections::HashSet::new();
    for cg in &container_groups {
        if cg.id.starts_with("compose:") || cg.id == "__isolated__" {
            continue;
        }
        for token in &cg.container_ids {
            custom_claimed_tokens.insert(token.as_str());
        }

        let mut members = Vec::new();
        for token in &cg.container_ids {
            if let Some(c) = containers.iter().find(|c| {
                c.id == *token || c.short_id == *token || c.name == *token || c.name.trim_start_matches('/') == *token
            }) {
                members.push(c);
            }
        }

        let mut g_running = 0;
        let mut g_cpu = 0.0;
        let mut g_mem = 0.0;
        for m in &members {
            if m.running {
                g_running += 1;
                if let Some(&(cpu, mem)) = stats_by_id.get(&m.id) {
                    g_cpu += cpu;
                    g_mem += mem;
                }
            }
        }
        groups.push(GroupStat {
            id: cg.id.clone(),
            name: cg.name.clone(),
            total: members.len(),
            running: g_running,
            cpu_percent: (g_cpu * 10.0).round() / 10.0,
            mem_usage_mb: (g_mem * 10.0).round() / 10.0,
        });
    }

    // Isolated (standalone) containers not in compose or custom groups, and not kind node containers
    let isolated: Vec<&crate::docker::models::ContainerItem> = containers
        .iter()
        .filter(|c| {
            c.compose_project.is_none()
                && c.kind_cluster.is_none()
                && !custom_claimed_tokens.contains(c.id.as_str())
                && !custom_claimed_tokens.contains(c.short_id.as_str())
                && !custom_claimed_tokens.contains(c.name.as_str())
                && !custom_claimed_tokens.contains(c.name.trim_start_matches('/'))
        })
        .collect();

    if !isolated.is_empty() {
        let mut g_running = 0;
        let mut g_cpu = 0.0;
        let mut g_mem = 0.0;
        for m in &isolated {
            if m.running {
                g_running += 1;
                if let Some(&(cpu, mem)) = stats_by_id.get(&m.id) {
                    g_cpu += cpu;
                    g_mem += mem;
                }
            }
        }
        groups.push(GroupStat {
            id: "__isolated__".to_string(),
            name: "Standalone Containers".to_string(),
            total: isolated.len(),
            running: g_running,
            cpu_percent: (g_cpu * 10.0).round() / 10.0,
            mem_usage_mb: (g_mem * 10.0).round() / 10.0,
        });
    }
    groups.sort_by(|a, b| a.name.cmp(&b.name));

    // 2. Kind Kubernetes Clusters
    let mut cluster_map: HashMap<String, Vec<&crate::docker::models::ContainerItem>> = HashMap::new();
    for c in &containers {
        if let Some(ref name) = c.kind_cluster {
            cluster_map.entry(name.clone()).or_default().push(c);
        }
    }
    let mut clusters: Vec<ClusterStat> = Vec::new();
    for (name, nodes) in cluster_map {
        let mut c_running = 0;
        let mut c_cpu = 0.0;
        let mut c_mem = 0.0;
        for n in &nodes {
            if n.running {
                c_running += 1;
                if let Some(&(cpu, mem)) = stats_by_id.get(&n.id) {
                    c_cpu += cpu;
                    c_mem += mem;
                }
            }
        }
        clusters.push(ClusterStat {
            name,
            nodes: nodes.len(),
            running: c_running,
            cpu_percent: (c_cpu * 10.0).round() / 10.0,
            mem_usage_mb: (c_mem * 10.0).round() / 10.0,
        });
    }
    clusters.sort_by(|a, b| a.name.cmp(&b.name));
    let kinds = clusters.len();

    // 3. Gateway status & active bound routes
    let gateway_running = state.caddy.is_running().await;
    let mut active_routes: Vec<ActiveRouteStat> = Vec::new();
    if gateway_running {
        for r in &gateway_routes {
            if !r.enabled {
                continue;
            }
            // Check if bound container is actively running
            if let Some(ref cname) = r.container_name {
                let is_running = containers.iter().any(|c| {
                    (c.name == *cname || c.name.trim_start_matches('/') == *cname || c.id == *cname || c.short_id == *cname)
                        && c.running
                });
                if !is_running {
                    continue;
                }
            }
            let host_port_str = if https_port == 443 {
                r.domain.clone()
            } else {
                format!("{}:{}", r.domain, https_port)
            };
            let path_str = r.path.as_deref().unwrap_or("");
            let public_url = format!("https://{}{}", host_port_str, path_str);
            active_routes.push(ActiveRouteStat {
                domain: r.domain.clone(),
                public_url,
                target: r.target.clone(),
                container_name: r.container_name.clone(),
            });
        }
    }

    Some(TrayStats {
        containers: total,
        running,
        images,
        kinds,
        groups,
        clusters,
        gateway_running,
        active_routes,
    })
}

pub fn state_label(state: &DaemonState) -> String {
    state_label_i18n(state, false)
}

pub fn state_label_i18n(state: &DaemonState, is_vi: bool) -> String {
    let s = match state {
        DaemonState::Running => {
            if is_vi { "Đang chạy" } else { "Running" }.to_string()
        }
        DaemonState::Stopped => {
            if is_vi { "Đã dừng" } else { "Stopped" }.to_string()
        }
        DaemonState::Starting => {
            if is_vi { "Đang khởi động…" } else { "Starting…" }.to_string()
        }
        DaemonState::Stopping => {
            if is_vi { "Đang dừng…" } else { "Stopping…" }.to_string()
        }
        DaemonState::NotInstalled => {
            if is_vi { "Chưa cài đặt" } else { "Not installed" }.to_string()
        }
        DaemonState::Installing => {
            if is_vi { "Đang cài đặt…" } else { "Installing…" }.to_string()
        }
        DaemonState::Error(e) => {
            if is_vi {
                format!("Lỗi — {e}")
            } else {
                format!("Error — {e}")
            }
        }
    };
    // Keep the menu bar readable when the daemon reports a long error.
    if s.chars().count() > 80 {
        let cut: String = s.chars().take(77).collect();
        format!("{cut}…")
    } else {
        s
    }
}

/// Glyph tint per state. Running uses the same near-white as the other
/// symbolic icons in the GNOME panel so the tray blends in; Stopped is dimmed,
/// transitions are amber and errors rose red.
fn state_color(state: &DaemonState) -> [u8; 3] {
    match state {
        DaemonState::Running => [238, 238, 238],
        DaemonState::Stopped | DaemonState::NotInstalled => [128, 136, 148],
        DaemonState::Starting | DaemonState::Stopping | DaemonState::Installing => {
            [245, 158, 11] // #F59E0B
        }
        DaemonState::Error(_) => [239, 68, 68], // #EF4444
    }
}

fn state_icon(rgb: [u8; 3]) -> Image<'static> {
    static ICON_CACHE: std::sync::OnceLock<Mutex<HashMap<[u8; 3], Image<'static>>>> =
        std::sync::OnceLock::new();
    let cache = ICON_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(guard) = cache.lock() {
        if let Some(img) = guard.get(&rgb) {
            return img.clone();
        }
    }
    let img = badge_icon(rgb).unwrap_or_else(|| Image::new_owned(vec![0u8; 64 * 64 * 4], 64, 64));
    if let Ok(mut guard) = cache.lock() {
        guard.insert(rgb, img.clone());
    }
    img
}

/// The VirtualBox-style hexagon glyph, rasterized once from
/// `icons/tray/folder-vbox-symbolic.svg` (the system theme's symbolic icon) as a
/// white 64x64 mask. It already fills its square, so it is shown as large as the
/// panel slot allows. Only its alpha is used; the colour comes from the daemon state.
const GLYPH_PNG: &[u8] = include_bytes!("../icons/tray/tray-glyph.png");

/// A 64x64 symbolic tray icon: the glyph mask tinted with `rgb`. Flat and
/// monochrome on purpose, like every other symbolic icon in the panel.
fn badge_icon(rgb: [u8; 3]) -> Option<Image<'static>> {
    let mask = Image::from_bytes(GLYPH_PNG).ok()?;
    let mut out = mask.rgba().to_vec();
    for px in out.as_chunks_mut::<4>().0 {
        px[0] = rgb[0];
        px[1] = rgb[1];
        px[2] = rgb[2];
    }
    Some(Image::new_owned(out, mask.width(), mask.height()))
}

/// Tooltip shown on hover (and, on Linux, whatever the host honours — many
/// StatusNotifier implementations ignore it; the menu carries the same data).
pub fn format_tooltip(label: &str, stats: Option<(usize, usize, usize, usize)>) -> String {
    format_tooltip_i18n(label, stats, false)
}

pub fn format_tooltip_i18n(
    label: &str,
    stats: Option<(usize, usize, usize, usize)>,
    is_vi: bool,
) -> String {
    match stats {
        Some((total, running, images, kinds)) => {
            if is_vi {
                format!(
                    "Hsx2Dock — Engine {label} · {total} containers ({running} đang chạy) · \
                     {images} images · {kinds} kind cluster"
                )
            } else {
                format!(
                    "Hsx2Dock — Engine {label} · {total} containers ({running} running) · \
                     {images} images · {kinds} kind {}",
                    if kinds == 1 { "cluster" } else { "clusters" }
                )
            }
        }
        None => format!("Hsx2Dock — Engine {label}"),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn should_notify_coalesces_repeats_but_not_other_keys() {
        let mut seen = HashMap::new();
        let cd = Duration::from_secs(15);
        assert!(should_notify(&mut seen, "build:img:1", cd));
        assert!(
            !should_notify(&mut seen, "build:img:1", cd),
            "a repeated done for the same key must be swallowed"
        );
        assert!(
            should_notify(&mut seen, "pull:img:1", cd),
            "a different event key still notifies"
        );
    }

    #[test]
    fn tooltip_carries_stats_and_pluralizes() {
        assert_eq!(format_tooltip("Running", None), "Hsx2Dock — Engine Running");
        assert_eq!(
            format_tooltip("Running", Some((12, 7, 3, 1))),
            "Hsx2Dock — Engine Running · 12 containers (7 running) · 3 images · 1 kind cluster"
        );
        let two = format_tooltip("Running", Some((1, 1, 0, 2)));
        assert!(two.ends_with("2 kind clusters"), "got: {two}");
    }

    #[test]
    fn tray_glyph_is_tinted_with_the_state_colour() {
        let rgb = state_color(&DaemonState::Error("x".into()));
        let img = badge_icon(rgb).expect("glyph icon must render");
        assert_eq!((img.width(), img.height()), (64, 64));
        let visible: Vec<&[u8]> = img.rgba().chunks(4).filter(|p| p[3] > 200).collect();
        // The hexagon fills most of the square but not all of it, not a full badge.
        assert!(visible.len() > 600, "glyph must be visible, got {}", visible.len());
        assert!(visible.len() < 3200, "glyph must not be a filled badge, got {}", visible.len());
        assert!(visible.iter().all(|p| p[..3] == rgb), "every pixel carries the state colour");
        let rgba = img.rgba();
        assert_eq!(rgba[3], 0, "corner stays transparent");
        assert_eq!(rgba[(64 * 64 - 1) * 4 + 3], 0, "bottom-right corner stays transparent");
    }

    #[test]
    fn state_colors_distinguish_running_stopped_transition() {
        assert_ne!(
            state_color(&DaemonState::Running),
            state_color(&DaemonState::Stopped)
        );
        assert_ne!(
            state_color(&DaemonState::Starting),
            state_color(&DaemonState::Error("x".into()))
        );
        assert_ne!(
            state_color(&DaemonState::Running),
            state_color(&DaemonState::Starting)
        );
    }

    #[test]
    fn status_row_shows_counts_only_with_live_stats() {
        let stats = TrayStats {
            containers: 4,
            running: 2,
            images: 9,
            kinds: 0,
            groups: vec![],
            clusters: vec![],
            gateway_running: false,
            active_routes: vec![],
        };
        assert_eq!(
            format_status_row(&DaemonState::Running, Some(&stats), false),
            "Engine Running · 4 containers · 2 running · 9 images"
        );
        assert_eq!(
            format_status_row(&DaemonState::Stopped, None, false),
            "Engine Stopped"
        );
        assert_eq!(
            format_status_row(&DaemonState::Starting, None, false),
            "Engine Starting…"
        );
    }

    #[test]
    fn menu_signature_tracks_dynamic_changes() {
        let mut stats = TrayStats {
            containers: 4,
            running: 2,
            images: 9,
            kinds: 1,
            groups: vec![GroupStat {
                id: "grp1".into(),
                name: "Web Stack".into(),
                total: 2,
                running: 2,
                cpu_percent: 1.5,
                mem_usage_mb: 120.0,
            }],
            clusters: vec![ClusterStat {
                name: "kind-local".into(),
                nodes: 3,
                running: 3,
                cpu_percent: 4.2,
                mem_usage_mb: 850.0,
            }],
            gateway_running: true,
            active_routes: vec![ActiveRouteStat {
                domain: "app.localhost".into(),
                public_url: "https://app.localhost".into(),
                target: "127.0.0.1:8080".into(),
                container_name: Some("web".into()),
            }],
        };
        let sig1 = menu_signature(&DaemonState::Running, Some(&stats), false);
        assert!(sig1.contains("Web Stack") || sig1.contains("grp1"));
        assert!(sig1.contains("kind-local"));
        assert!(sig1.contains("app.localhost"));

        // Changing container count or resource updates the signature
        stats.groups[0].running = 1;
        let sig2 = menu_signature(&DaemonState::Running, Some(&stats), false);
        assert_ne!(sig1, sig2);

        // Switching language updates the signature too
        let sig_vi = menu_signature(&DaemonState::Running, Some(&stats), true);
        assert_ne!(sig2, sig_vi);
    }

    #[test]
    fn engine_state_toast_skips_initial_stopped_baseline() {
        assert!(!should_notify_engine_state(None, &DaemonState::Stopped));
        assert!(should_notify_engine_state(None, &DaemonState::Running));
        assert!(should_notify_engine_state(
            Some(&DaemonState::Running),
            &DaemonState::Stopped
        ));
        assert!(!should_notify_engine_state(
            Some(&DaemonState::Stopped),
            &DaemonState::Stopped
        ));
    }
}
