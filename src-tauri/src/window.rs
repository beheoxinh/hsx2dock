use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};

/// Default window width as a fraction of the target monitor's width.
pub const DEFAULT_WIDTH_RATIO: f64 = 0.90;
/// Default window height as a fraction of the target monitor's height.
pub const DEFAULT_HEIGHT_RATIO: f64 = 0.90;
/// Minimum inner/content width matching `tauri.conf.json`.
pub const MIN_WINDOW_WIDTH: i32 = 960;
/// Minimum inner/content height matching `tauri.conf.json`.
pub const MIN_WINDOW_HEIGHT: i32 = 640;

static OPEN_GENERATION: AtomicU64 = AtomicU64::new(0);
static PROBING: AtomicBool = AtomicBool::new(false);

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Dim {
    pub width: i32,
    pub height: i32,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct WindowGeometryPlan {
    pub content_width: i32,
    pub content_height: i32,
    pub outer_width: i32,
    pub outer_height: i32,
    pub x: i32,
    pub y: i32,
}

/// Computes the exact window content/outer dimensions (90% of `monitor.width` × 90% of
/// `monitor.height`, clamped to `work_area` and compensating for `chrome` such as CSD
/// headerbar or WM frame extents) and the centered outer `(x, y)` coordinates.
pub fn compute_window_geometry(
    monitor: Rect,
    work_area: Rect,
    chrome: Dim,
    min_content: Dim,
) -> WindowGeometryPlan {
    let raw_outer_w = (monitor.width as f64 * DEFAULT_WIDTH_RATIO).round() as i32;
    let raw_outer_h = (monitor.height as f64 * DEFAULT_HEIGHT_RATIO).round() as i32;

    let clamped_outer_w = raw_outer_w.min(work_area.width).max(1);
    let clamped_outer_h = raw_outer_h.min(work_area.height).max(1);

    let max_content_w = (work_area.width - chrome.width).max(1);
    let max_content_h = (work_area.height - chrome.height).max(1);

    let content_width = (clamped_outer_w - chrome.width)
        .max(min_content.width.min(max_content_w))
        .max(1);
    let content_height = (clamped_outer_h - chrome.height)
        .max(min_content.height.min(max_content_h))
        .max(1);

    let outer_width = content_width + chrome.width;
    let outer_height = content_height + chrome.height;

    let mon_x = monitor.x + (monitor.width - outer_width) / 2;
    let mon_y = monitor.y + (monitor.height - outer_height) / 2;

    let x = if mon_x >= work_area.x && mon_x + outer_width <= work_area.x + work_area.width {
        mon_x
    } else {
        work_area.x + (work_area.width - outer_width) / 2
    };

    let y = if mon_y >= work_area.y && mon_y + outer_height <= work_area.y + work_area.height {
        mon_y
    } else {
        work_area.y + (work_area.height - outer_height) / 2
    };

    WindowGeometryPlan {
        content_width,
        content_height,
        outer_width,
        outer_height,
        x,
        y,
    }
}

/// Invalidates any in-flight Wayland monitor probe or post-map adjustment so hiding the
/// window to the tray cannot be raced by a pending open callback.
pub fn cancel_pending_open() {
    OPEN_GENERATION.fetch_add(1, Ordering::AcqRel);
    PROBING.store(false, Ordering::Release);
}

/// Opens the main window on the UI main thread. When the window is currently hidden, it
/// detects the target monitor it opens on, resizes to 90% × 90% of that monitor, and
/// centers it. When already visibly open, it simply unminimizes and focuses without
/// overriding the user's current size or position.
pub fn open_main_window(window: &tauri::WebviewWindow) {
    let win = window.clone();
    if let Err(e) = window.run_on_main_thread(move || {
        open_main_window_on_main_thread(&win);
    }) {
        tracing::warn!("failed to dispatch window open to main thread: {e}");
    }
}

#[cfg(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
))]
fn open_main_window_on_main_thread(win: &tauri::WebviewWindow) {
    use std::cell::{Cell, RefCell};
    use std::rc::Rc;
    use std::time::Duration;

    use gtk::gdk::prelude::{DeviceExt, DisplayExtManual, MonitorExt, SeatExt};
    use gtk::glib;
    use gtk::glib::ObjectExt;
    use gtk::prelude::{ContainerExt, GtkWindowExt, WidgetExt};

    let Ok(gtk_window) = win.gtk_window() else {
        let _ = win.show();
        let _ = win.unminimize();
        let _ = win.set_focus();
        return;
    };

    if PROBING.load(Ordering::Acquire) {
        return;
    }

    if gtk_window.is_visible() {
        gtk_window.deiconify();
        gtk_window.present();
        let _ = win.set_focus();
        return;
    }

    let is_wayland = gtk_window.display().backend().is_wayland();

    if is_wayland {
        let gen = OPEN_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
        PROBING.store(true, Ordering::Release);

        // Step 1: Invisible compact probe so Mutter assigns the window to the active
        // target monitor and dispatches `wl_surface.enter(wl_output)` without flicker.
        gtk_window.unmaximize();
        gtk_window.set_default_size(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT);
        gtk_window.resize(MIN_WINDOW_WIDTH, MIN_WINDOW_HEIGHT);
        WidgetExt::set_opacity(&gtk_window, 0.0);
        gtk_window.show_all();

        let done = Rc::new(Cell::new(false));
        let gtk_win_for_finalize = gtk_window.clone();
        let done_for_finalize = done.clone();

        let finalize: Rc<dyn Fn()> = Rc::new(move || {
            if done_for_finalize.replace(true) {
                return;
            }
            PROBING.store(false, Ordering::Release);

            if OPEN_GENERATION.load(Ordering::Acquire) != gen {
                if gtk_win_for_finalize.is_visible() {
                    WidgetExt::set_opacity(&gtk_win_for_finalize, 1.0);
                }
                return;
            }

            let display = gtk_win_for_finalize.display();
            display.sync();

            let monitor = gtk_win_for_finalize
                .window()
                .and_then(|gw| display.monitor_at_window(&gw))
                .or_else(|| display.primary_monitor())
                .or_else(|| display.monitor(0));

            let headerbar_h = measure_csd_headerbar_height(&gtk_win_for_finalize);

            if let Some(monitor) = monitor {
                let g = monitor.geometry();
                let w = monitor.workarea();
                let plan = compute_window_geometry(
                    Rect {
                        x: g.x(),
                        y: g.y(),
                        width: g.width(),
                        height: g.height(),
                    },
                    Rect {
                        x: w.x(),
                        y: w.y(),
                        width: w.width(),
                        height: w.height(),
                    },
                    Dim {
                        width: 0,
                        height: headerbar_h,
                    },
                    Dim {
                        width: MIN_WINDOW_WIDTH,
                        height: MIN_WINDOW_HEIGHT,
                    },
                );

                tracing::info!(
                    monitor = ?monitor.model(),
                    monitor_geom = ?(g.x(), g.y(), g.width(), g.height()),
                    workarea = ?(w.x(), w.y(), w.width(), w.height()),
                    headerbar_h,
                    content_size = ?(plan.content_width, plan.content_height),
                    outer_size = ?(plan.outer_width, plan.outer_height),
                    "sizing and centering main window on Wayland monitor"
                );

                // Unmap and remap at the exact target size so GNOME Mutter freshly
                // centers the final 90% × 90% window on that monitor.
                gtk_win_for_finalize.hide();
                gtk_win_for_finalize.unmaximize();
                gtk_win_for_finalize.set_default_size(plan.content_width, plan.content_height);
                gtk_win_for_finalize.resize(plan.content_width, plan.content_height);
                WidgetExt::set_opacity(&gtk_win_for_finalize, 1.0);
                gtk_win_for_finalize.show_all();
                gtk_win_for_finalize.deiconify();
                gtk_win_for_finalize.present();
            } else {
                WidgetExt::set_opacity(&gtk_win_for_finalize, 1.0);
                gtk_win_for_finalize.deiconify();
                gtk_win_for_finalize.present();
            }
        });

        if let Some(fc) = gtk_window.frame_clock() {
            let signal_id: Rc<RefCell<Option<glib::SignalHandlerId>>> =
                Rc::new(RefCell::new(None));
            let signal_id_cb = signal_id.clone();
            let finalize_cb = finalize.clone();
            let id = fc.connect_after_paint(move |frame_clock| {
                if let Some(id) = signal_id_cb.borrow_mut().take() {
                    frame_clock.disconnect(id);
                }
                let finalize_timer = finalize_cb.clone();
                glib::timeout_add_local_once(Duration::from_millis(50), move || {
                    finalize_timer();
                });
            });
            *signal_id.borrow_mut() = Some(id);
        } else {
            let finalize_timer = finalize.clone();
            glib::timeout_add_local_once(Duration::from_millis(80), move || {
                finalize_timer();
            });
        }

        // Safety fallback so the window can never stay invisible if `after-paint`
        // does not fire on an unusual compositor.
        glib::timeout_add_local_once(Duration::from_millis(400), move || {
            finalize();
        });
    } else {
        // X11 path: resolve monitor from pointer (fallback current/primary/0), apply
        // initial geometry, then refine after WM frame_extents are known.
        let gen = OPEN_GENERATION.fetch_add(1, Ordering::AcqRel) + 1;
        let display = gtk_window.display();

        let pointer_monitor = display
            .default_seat()
            .and_then(|seat| seat.pointer())
            .and_then(|ptr| {
                let (_, px, py) = ptr.position();
                display.monitor_at_point(px, py)
            });

        let initial_monitor = pointer_monitor
            .or_else(|| {
                gtk_window
                    .window()
                    .and_then(|gw| display.monitor_at_window(&gw))
            })
            .or_else(|| display.primary_monitor())
            .or_else(|| display.monitor(0));

        if let Some(monitor) = initial_monitor {
            let g = monitor.geometry();
            let w = monitor.workarea();
            let plan = compute_window_geometry(
                Rect {
                    x: g.x(),
                    y: g.y(),
                    width: g.width(),
                    height: g.height(),
                },
                Rect {
                    x: w.x(),
                    y: w.y(),
                    width: w.width(),
                    height: w.height(),
                },
                Dim {
                    width: 0,
                    height: 0,
                },
                Dim {
                    width: MIN_WINDOW_WIDTH,
                    height: MIN_WINDOW_HEIGHT,
                },
            );

            gtk_window.unmaximize();
            gtk_window.set_default_size(plan.content_width, plan.content_height);
            gtk_window.resize(plan.content_width, plan.content_height);
            gtk_window.move_(plan.x, plan.y);
            gtk_window.show_all();
            gtk_window.deiconify();
            gtk_window.present();

            let gtk_win_post = gtk_window.clone();
            let prev_plan = plan;
            glib::timeout_add_local_once(Duration::from_millis(50), move || {
                if OPEN_GENERATION.load(Ordering::Acquire) != gen || !gtk_win_post.is_visible() {
                    return;
                }
                let display = gtk_win_post.display();
                let mon = gtk_win_post
                    .window()
                    .and_then(|gw| display.monitor_at_window(&gw))
                    .or(Some(monitor));
                let Some(mon) = mon else {
                    return;
                };
                let chrome = if let Some(gw) = gtk_win_post.window() {
                    let fe = gw.frame_extents();
                    let (cw, ch) = gtk_win_post.size();
                    Dim {
                        width: (fe.width() - cw).clamp(0, 80),
                        height: (fe.height() - ch).clamp(0, 120),
                    }
                } else {
                    Dim {
                        width: 0,
                        height: 0,
                    }
                };
                let g = mon.geometry();
                let w = mon.workarea();
                let refined = compute_window_geometry(
                    Rect {
                        x: g.x(),
                        y: g.y(),
                        width: g.width(),
                        height: g.height(),
                    },
                    Rect {
                        x: w.x(),
                        y: w.y(),
                        width: w.width(),
                        height: w.height(),
                    },
                    chrome,
                    Dim {
                        width: MIN_WINDOW_WIDTH,
                        height: MIN_WINDOW_HEIGHT,
                    },
                );
                if refined != prev_plan {
                    gtk_win_post.resize(refined.content_width, refined.content_height);
                    gtk_win_post.move_(refined.x, refined.y);
                }
            });
        } else {
            gtk_window.show_all();
            gtk_window.deiconify();
            gtk_window.present();
        }
    }

    fn measure_csd_headerbar_height(gtk_window: &gtk::ApplicationWindow) -> i32 {
        if !gtk_window.is_decorated() {
            return 0;
        }
        if let Some(tb) = gtk_window.titlebar() {
            if tb.is_visible() && tb.allocated_height() > 0 {
                return tb.allocated_height().clamp(0, 120);
            }
        }
        let mut h = 0;
        gtk_window.forall(|child| {
            if h == 0 && child.is::<gtk::HeaderBar>() && child.is_visible() {
                let ah = child.allocated_height();
                if ah > 0 {
                    h = ah.clamp(0, 120);
                }
            }
        });
        h
    }
}

#[cfg(not(any(
    target_os = "linux",
    target_os = "dragonfly",
    target_os = "freebsd",
    target_os = "openbsd",
    target_os = "netbsd"
)))]
fn open_main_window_on_main_thread(win: &tauri::WebviewWindow) {
    if win.is_visible().unwrap_or(false) {
        let _ = win.unminimize();
        let _ = win.set_focus();
        return;
    }

    let monitor = win
        .cursor_position()
        .ok()
        .and_then(|p| win.monitor_from_point(p.x, p.y).ok().flatten())
        .or_else(|| win.current_monitor().ok().flatten())
        .or_else(|| win.primary_monitor().ok().flatten())
        .or_else(|| {
            win.available_monitors()
                .ok()
                .and_then(|v| v.into_iter().next())
        });

    if let Some(monitor) = monitor {
        let scale = monitor.scale_factor();
        let m_pos = monitor.position();
        let m_size = monitor.size();
        let wa = monitor.work_area();

        let chrome = match (win.outer_size(), win.inner_size()) {
            (Ok(outer), Ok(inner)) => Dim {
                width: (outer.width as i32 - inner.width as i32).clamp(0, 80),
                height: (outer.height as i32 - inner.height as i32).clamp(0, 160),
            },
            _ => Dim {
                width: 0,
                height: 0,
            },
        };

        let min_w = ((MIN_WINDOW_WIDTH as f64) * scale).round() as i32;
        let min_h = ((MIN_WINDOW_HEIGHT as f64) * scale).round() as i32;

        let plan = compute_window_geometry(
            Rect {
                x: m_pos.x,
                y: m_pos.y,
                width: m_size.width as i32,
                height: m_size.height as i32,
            },
            Rect {
                x: wa.position.x,
                y: wa.position.y,
                width: wa.size.width as i32,
                height: wa.size.height as i32,
            },
            chrome,
            Dim {
                width: min_w,
                height: min_h,
            },
        );

        let _ = win.unmaximize();
        let _ = win.set_size(tauri::Size::Physical(tauri::PhysicalSize {
            width: plan.content_width as u32,
            height: plan.content_height as u32,
        }));
        let _ = win.set_position(tauri::Position::Physical(tauri::PhysicalPosition {
            x: plan.x,
            y: plan.y,
        }));
    }

    let _ = win.show();
    let _ = win.unminimize();
    let _ = win.set_focus();
}

#[cfg(test)]
mod tests {
    use super::*;

    fn min_dim() -> Dim {
        Dim {
            width: MIN_WINDOW_WIDTH,
            height: MIN_WINDOW_HEIGHT,
        }
    }

    #[test]
    fn hd_1080p_with_30px_csd_headerbar() {
        let mon = Rect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let plan = compute_window_geometry(
            mon,
            mon,
            Dim {
                width: 0,
                height: 30,
            },
            min_dim(),
        );
        assert_eq!(plan.outer_width, 1728);
        assert_eq!(plan.outer_height, 972);
        assert_eq!(plan.content_width, 1728);
        assert_eq!(plan.content_height, 942);
        assert_eq!(plan.x, 96);
        assert_eq!(plan.y, 54);
    }

    #[test]
    fn wuxga_1200p_or_fractional_edp1_logical_with_30px_csd_headerbar() {
        let mon = Rect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1200,
        };
        let plan = compute_window_geometry(
            mon,
            mon,
            Dim {
                width: 0,
                height: 30,
            },
            min_dim(),
        );
        assert_eq!(plan.outer_width, 1728);
        assert_eq!(plan.outer_height, 1080);
        assert_eq!(plan.content_width, 1728);
        assert_eq!(plan.content_height, 1050);
        assert_eq!(plan.x, 96);
        assert_eq!(plan.y, 60);
    }

    #[test]
    fn uhd_4k_monitor() {
        let mon = Rect {
            x: 0,
            y: 0,
            width: 3840,
            height: 2160,
        };
        let plan = compute_window_geometry(
            mon,
            mon,
            Dim {
                width: 0,
                height: 0,
            },
            min_dim(),
        );
        assert_eq!(plan.outer_width, 3456);
        assert_eq!(plan.outer_height, 1944);
        assert_eq!(plan.content_width, 3456);
        assert_eq!(plan.content_height, 1944);
        assert_eq!(plan.x, 192);
        assert_eq!(plan.y, 108);
    }

    #[test]
    fn multi_monitor_positive_and_negative_offsets() {
        let right = Rect {
            x: 1920,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let p_right = compute_window_geometry(
            right,
            right,
            Dim {
                width: 0,
                height: 30,
            },
            min_dim(),
        );
        assert_eq!(p_right.x, 1920 + 96);
        assert_eq!(p_right.y, 54);

        let far_right = Rect {
            x: 3840,
            y: 0,
            width: 1920,
            height: 1200,
        };
        let p_far = compute_window_geometry(
            far_right,
            far_right,
            Dim {
                width: 0,
                height: 30,
            },
            min_dim(),
        );
        assert_eq!(p_far.x, 3840 + 96);
        assert_eq!(p_far.y, 60);

        let left = Rect {
            x: -1920,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let p_left = compute_window_geometry(
            left,
            left,
            Dim {
                width: 0,
                height: 30,
            },
            min_dim(),
        );
        assert_eq!(p_left.x, -1920 + 96);
        assert_eq!(p_left.y, 54);
    }

    #[test]
    fn work_area_top_bar_fits_full_monitor_center_vs_tall_panel_fallback() {
        // 32px GNOME top bar on 1920x1080: 90% height is 972px, margin is 54px >= 32px,
        // so full-monitor centering (y=54) still fits cleanly inside work_area (y>=32).
        let mon = Rect {
            x: 0,
            y: 0,
            width: 1920,
            height: 1080,
        };
        let wa_thin = Rect {
            x: 0,
            y: 32,
            width: 1920,
            height: 1048,
        };
        let p_thin = compute_window_geometry(
            mon,
            wa_thin,
            Dim {
                width: 0,
                height: 30,
            },
            min_dim(),
        );
        assert_eq!(p_thin.outer_height, 972);
        assert_eq!(p_thin.y, 54);

        // Tall 80px top panel: full-monitor center y=54 would clip behind the 80px panel,
        // so it falls back to work_area centering: 80 + (1000 - 972)/2 = 94.
        let wa_tall = Rect {
            x: 0,
            y: 80,
            width: 1920,
            height: 1000,
        };
        let p_tall = compute_window_geometry(
            mon,
            wa_tall,
            Dim {
                width: 0,
                height: 30,
            },
            min_dim(),
        );
        assert_eq!(p_tall.outer_height, 972);
        assert_eq!(p_tall.y, 94);
    }

    #[test]
    fn small_monitors_respect_min_content_without_exceeding_work_area() {
        // 1366x768: 90% = 1229x691; with 30px chrome -> content 1229x661 (>= 960x640)
        let mon_1366 = Rect {
            x: 0,
            y: 0,
            width: 1366,
            height: 768,
        };
        let p_1366 = compute_window_geometry(
            mon_1366,
            mon_1366,
            Dim {
                width: 0,
                height: 30,
            },
            min_dim(),
        );
        assert_eq!(p_1366.outer_width, 1229);
        assert_eq!(p_1366.outer_height, 691);
        assert_eq!(p_1366.content_width, 1229);
        assert_eq!(p_1366.content_height, 661);

        // 1024x768: 90% = 922x691 -> clamped up to min_content 960x640 (outer 960x670)
        let mon_1024 = Rect {
            x: 0,
            y: 0,
            width: 1024,
            height: 768,
        };
        let p_1024 = compute_window_geometry(
            mon_1024,
            mon_1024,
            Dim {
                width: 0,
                height: 30,
            },
            min_dim(),
        );
        assert_eq!(p_1024.content_width, 960);
        assert_eq!(p_1024.content_height, 661);
        assert_eq!(p_1024.outer_width, 960);
        assert_eq!(p_1024.outer_height, 691);
        assert!(p_1024.outer_width <= mon_1024.width);
        assert!(p_1024.outer_height <= mon_1024.height);
    }
}
