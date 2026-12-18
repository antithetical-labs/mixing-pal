#[derive(Debug, Clone, Copy, PartialEq)]
pub struct Rect {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

/// Area of the overlap between two rectangles, as i64 so a large monitor
/// times a large window cannot overflow.
fn overlap_area(a: Rect, b: Rect) -> i64 {
    let x = (a.x + a.width as i32).min(b.x + b.width as i32) - a.x.max(b.x);
    let y = (a.y + a.height as i32).min(b.y + b.height as i32) - a.y.max(b.y);
    if x <= 0 || y <= 0 {
        return 0;
    }
    x as i64 * y as i64
}

/// Where to actually put a window that would like to be at `desired`.
///
/// The failure this exists to prevent: the producer docks the card on an external
/// display, unplugs it, and reopens the app. The remembered position is on
/// a monitor that no longer exists, the window renders off-screen, and
/// because it is frameless there is no titlebar to drag it back with. The
/// only recovery would be deleting a settings file.
///
/// Picks the monitor holding the most of the window -- not the nearest
/// corner, which puts a window straddling the seam on the wrong screen.
pub fn clamp_to_visible(desired: Rect, monitors: &[Rect]) -> (i32, i32) {
    // An empty list means the platform did not tell us, not that there are
    // no screens. Trusting the caller beats inventing a screen.
    let Some(first) = monitors.first() else {
        return (desired.x, desired.y);
    };

    let home = monitors
        .iter()
        .max_by_key(|m| overlap_area(desired, **m))
        .copied()
        .unwrap_or(*first);

    // saturating_sub on the u32 subtraction: a window wider than its
    // monitor would otherwise wrap around to a vast positive number, and
    // the clamp below would shove it off the far edge.
    let max_x = home.x + home.width.saturating_sub(desired.width) as i32;
    let max_y = home.y + home.height.saturating_sub(desired.height) as i32;

    (
        desired.x.clamp(home.x, max_x),
        desired.y.clamp(home.y, max_y),
    )
}

/// Docks a newly entered card near the top-right edge of the monitor work area
/// holding the window so it clears Live's central Arrangement view on first launch.
pub fn dock_right_position(
    desired: Rect,
    monitors: &[Rect],
    right_margin: i32,
    top_margin: i32,
) -> (i32, i32) {
    let Some(first) = monitors.first() else {
        return (desired.x, desired.y);
    };
    let home = monitors
        .iter()
        .filter(|m| overlap_area(desired, **m) > 0)
        .max_by_key(|m| overlap_area(desired, **m))
        .copied()
        .unwrap_or(*first);
    let max_x = home.x + home.width.saturating_sub(desired.width) as i32;
    let max_y = home.y + home.height.saturating_sub(desired.height) as i32;
    let target_x = (max_x - right_margin).clamp(home.x, max_x);
    let target_y = (home.y + top_margin).clamp(home.y, max_y);
    (target_x, target_y)
}

use std::sync::Mutex;
use tauri::{LogicalSize, Manager, PhysicalPosition};

/// Horizontal shift applied by `clamp_to_visible` when the window widened near
/// the right edge of a monitor, so shrinking it back returns to the producer's
/// docked position instead of drifting left on every open/close cycle.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ClampShift {
    clamped_x: i32,
    shift_x: i32,
    width: u32,
}

static LAST_CLAMP: Mutex<Option<ClampShift>> = Mutex::new(None);

/// Reconciles `current_x` with any previous clamp shift before running
/// `clamp_to_visible` for a resize to `new_width`.
fn adjust_for_clamp_history(
    current_x: i32,
    new_width: u32,
    prior: Option<ClampShift>,
) -> (i32, Option<ClampShift>) {
    let Some(saved) = prior else {
        return (current_x, None);
    };
    // Only undo a leftward clamp when shrinking and the producer has not
    // dragged the window away from where the clamp put it.
    if new_width < saved.width && saved.shift_x < 0 && (current_x - saved.clamped_x).abs() <= 2 {
        let restore = (-saved.shift_x).min((saved.width - new_width) as i32);
        return (current_x + restore, None);
    }
    if new_width != saved.width || (current_x - saved.clamped_x).abs() > 2 {
        return (current_x, None);
    }
    (current_x, Some(saved))
}

fn record_clamp_shift(
    desired_x: i32,
    clamped_x: i32,
    width: u32,
    prior: Option<ClampShift>,
) -> Option<ClampShift> {
    let shift_x = clamped_x - desired_x;
    if shift_x < 0 {
        Some(ClampShift { clamped_x, shift_x, width })
    } else {
        prior
    }
}

#[cfg(target_os = "macos")]
extern "C" {
    fn mp_window_set_space_behavior(ns_window_ptr: *mut std::ffi::c_void, floating_overlay: bool);
    fn mp_window_clear_auto_hide();
    fn mp_window_hold_auto_hide();
    #[cfg(test)]
    fn mp_window_compute_collection_behavior(current: u64, floating_overlay: bool) -> u64;
    #[cfg(test)]
    fn mp_window_visibility_action(
        floating_overlay: bool,
        live_running: bool,
        frontmost_is_live: bool,
        frontmost_is_self: bool,
        hidden_by_observer: bool,
        app_hidden: bool,
        hold_auto_hide: bool,
    ) -> i32;
    #[cfg(test)]
    fn mp_window_behavior_can_join_all_spaces() -> u64;
    #[cfg(test)]
    fn mp_window_behavior_move_to_active_space() -> u64;
    #[cfg(test)]
    fn mp_window_behavior_full_screen_primary() -> u64;
    #[cfg(test)]
    fn mp_window_behavior_full_screen_auxiliary() -> u64;
    #[cfg(test)]
    fn mp_window_behavior_full_screen_none() -> u64;
}

/// Temporarily holds Live-scoped auto-hiding when Mixing Pal itself launches
/// an external helper (osascript file picker, System Settings, or browser page)
/// so the card does not vanish mid-flow. Cleared automatically once the
/// producer returns to Live or Mixing Pal.
pub fn hold_auto_hide() {
    #[cfg(target_os = "macos")]
    unsafe {
        mp_window_hold_auto_hide();
    }
}

/// Configures macOS Space behavior so floating modes (Pill / Card) stay visible
/// across every desktop Space and over native full-screen Ableton Live Spaces,
/// while Setup stays scoped to its normal desktop Space.
pub fn apply_space_behavior(window: &tauri::WebviewWindow, floating_overlay: bool) {
    #[cfg(target_os = "macos")]
    {
        if let Ok(ns_window) = window.ns_window() {
            unsafe {
                mp_window_set_space_behavior(ns_window, floating_overlay);
            }
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (window, floating_overlay);
    }
}

/// Applies a window geometry.
///
/// Every field comes from the frontend, because src/ui/windowMode.ts's
/// MODE_GEOMETRY is the one owner of what each mode looks like -- only the
/// frontend knows how tall the card's content is, and deriving
/// always-on-top and centring here as well gave one fact two owners that
/// nothing checked against each other. Rust owns only what the webview
/// cannot see: putting the window somewhere a human can actually reach it.
///
/// `center` is a one-shot, sent when the frontend enters a centred mode.
/// Centring on every call re-centred the setup window a second after the producer
/// dragged it, because the frontend re-renders on a 1s staleness tick.
#[tauri::command]
pub fn set_window_mode(
    app: tauri::AppHandle,
    width: u32,
    height: u32,
    always_on_top: bool,
    center: bool,
    dock_right: Option<bool>,
) -> Result<(), String> {
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "no main window".to_string())?;

    window
        .set_size(LogicalSize::new(width as f64, height as f64))
        .map_err(|e| e.to_string())?;

    window
        .set_always_on_top(always_on_top)
        .map_err(|e| e.to_string())?;

    apply_space_behavior(&window, always_on_top);

    if center {
        if let Ok(mut guard) = LAST_CLAMP.lock() {
            *guard = None;
        }
        window.center().map_err(|e| e.to_string())?;
        // Entering Setup from a floating card on a full-screen Space clears
        // FullScreenAuxiliary; reveal the window so Setup always surfaces.
        let _ = reveal_main_window(&app);
        return Ok(());
    }

    // Keep the pill and the card wherever the producer last dragged them, but never
    // outside a screen that currently exists.
    let Ok(current) = window.outer_position() else {
        return Ok(());
    };
    let Ok(size) = window.outer_size() else {
        return Ok(());
    };

    let monitors: Vec<Rect> = window
        .available_monitors()
        .unwrap_or_default()
        .iter()
        .map(|m| {
            let p = m.position();
            let s = m.size();
            Rect { x: p.x, y: p.y, width: s.width, height: s.height }
        })
        .collect();

    if dock_right.unwrap_or(false) {
        // Compute from the requested logical size * scale rather than `outer_size()`,
        // because tao queues `set_size` asynchronously on macOS and `outer_size()`
        // can still report the outgoing 600x680 setup window right after `set_size`.
        // Prefer `current_monitor().work_area()` so a right-side macOS Dock and the
        // menu bar are excluded and the monitor the producer finished setup on wins.
        let work_areas: Vec<Rect> = if let Ok(Some(m)) = window.current_monitor() {
            let wa = m.work_area();
            vec![Rect {
                x: wa.position.x,
                y: wa.position.y,
                width: wa.size.width,
                height: wa.size.height,
            }]
        } else {
            window
                .available_monitors()
                .unwrap_or_default()
                .iter()
                .map(|m| {
                    let wa = m.work_area();
                    Rect {
                        x: wa.position.x,
                        y: wa.position.y,
                        width: wa.size.width,
                        height: wa.size.height,
                    }
                })
                .collect()
        };
        let scale = window.scale_factor().unwrap_or(1.0);
        let phys_width = (width as f64 * scale).round().max(1.0) as u32;
        let phys_height = (height as f64 * scale).round().max(1.0) as u32;
        let right_margin = (24.0 * scale).round() as i32;
        let top_margin = (40.0 * scale).round() as i32;
        let (x, y) = dock_right_position(
            Rect { x: current.x, y: current.y, width: phys_width, height: phys_height },
            &work_areas,
            right_margin,
            top_margin,
        );
        if let Ok(mut guard) = LAST_CLAMP.lock() {
            *guard = None;
        }
        if (x, y) != (current.x, current.y) {
            window
                .set_position(PhysicalPosition::new(x, y))
                .map_err(|e| e.to_string())?;
        }
        return Ok(());
    }

    let prior = LAST_CLAMP.lock().ok().and_then(|g| *g);
    let (desired_x, remaining_prior) = adjust_for_clamp_history(current.x, size.width, prior);

    let (x, y) = clamp_to_visible(
        Rect { x: desired_x, y: current.y, width: size.width, height: size.height },
        &monitors,
    );

    if let Ok(mut guard) = LAST_CLAMP.lock() {
        *guard = record_clamp_shift(desired_x, x, size.width, remaining_prior);
    }

    if (x, y) != (current.x, current.y) {
        window
            .set_position(PhysicalPosition::new(x, y))
            .map_err(|e| e.to_string())?;
    }

    Ok(())
}

/// Unhides the application (recovering from ⌘H or Hide Others on macOS), then
/// unminimizes, shows, and focuses the main window. Used by the menu-bar tray
/// icon, macOS Reopen events, and setup's connect transition.
pub fn reveal_main_window(app: &tauri::AppHandle) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        unsafe { mp_window_clear_auto_hide() };
        let _ = app.show();
    }
    let window = app
        .get_webview_window("main")
        .ok_or_else(|| "no main window".to_string())?;
    let _ = window.unminimize();
    let _ = window.show();
    window.set_focus().map_err(|e| e.to_string())
}

/// Brings the main window to the front when setup transitions to Connected
/// while the producer is in Ableton Live's Settings window.
#[tauri::command]
pub fn focus_window(app: tauri::AppHandle) -> Result<(), String> {
    reveal_main_window(&app)
}

#[cfg(test)]
mod tests {
    use super::*;

    /// The window is created with `decorations: false`, so the ONLY way to
    /// move it is `data-tauri-drag-region`, which calls the core window
    /// plugin's `start_dragging` command. That command is NOT in
    /// `core:window`'s default permission set -- the default grants read-only
    /// getters and `internal-toggle-maximize` and nothing else. Without the
    /// explicit grant the drag is denied by the ACL and the window cannot be
    /// moved at all, with no titlebar to fall back on. This shipped once;
    /// the producer reported "I can't really move the window around".
    #[test]
    fn the_capability_grants_start_dragging() {
        let capability = include_str!("../capabilities/default.json");
        assert!(
            capability.contains("core:window:allow-start-dragging"),
            "capabilities/default.json must grant core:window:allow-start-dragging, \
             or a frameless window cannot be dragged"
        );
    }

    const LAPTOP: Rect = Rect { x: 0, y: 0, width: 1440, height: 900 };
    // A second display placed to the right, as macOS reports it.
    const EXTERNAL: Rect = Rect { x: 1440, y: 0, width: 2560, height: 1440 };

    #[test]
    fn a_window_fully_on_screen_is_left_alone() {
        let desired = Rect { x: 100, y: 100, width: 320, height: 480 };
        assert_eq!(clamp_to_visible(desired, &[LAPTOP]), (100, 100));
    }

    #[test]
    fn a_window_hanging_off_the_right_edge_is_pulled_back_in() {
        let desired = Rect { x: 1400, y: 100, width: 320, height: 480 };
        // 1440 - 320 = 1120.
        assert_eq!(clamp_to_visible(desired, &[LAPTOP]), (1120, 100));
    }

    #[test]
    fn a_window_hanging_off_the_bottom_is_pulled_back_in() {
        let desired = Rect { x: 100, y: 880, width: 320, height: 480 };
        assert_eq!(clamp_to_visible(desired, &[LAPTOP]), (100, 420));
    }

    #[test]
    fn a_negative_position_is_pulled_back_to_the_origin() {
        let desired = Rect { x: -50, y: -80, width: 320, height: 480 };
        assert_eq!(clamp_to_visible(desired, &[LAPTOP]), (0, 0));
    }

    #[test]
    fn a_position_on_the_second_monitor_is_clamped_to_that_monitor() {
        // Mostly on the external display, hanging off its right edge.
        let desired = Rect { x: 3900, y: 200, width: 320, height: 480 };
        // 1440 + 2560 - 320 = 3680.
        assert_eq!(clamp_to_visible(desired, &[LAPTOP, EXTERNAL]), (3680, 200));
    }

    #[test]
    fn a_position_on_a_monitor_that_is_gone_lands_on_the_one_that_is_left() {
        // Remembered from a session with the external display attached; the producer
        // is now on the laptop alone. Without this the card is invisible and
        // they have no titlebar to drag it back with.
        let desired = Rect { x: 3000, y: 400, width: 320, height: 480 };
        assert_eq!(clamp_to_visible(desired, &[LAPTOP]), (1120, 400));
    }

    #[test]
    fn the_monitor_holding_most_of_the_window_wins() {
        // Straddling the seam, with more area on the external display.
        let desired = Rect { x: 1380, y: 100, width: 320, height: 480 };
        // 60px on the laptop, 260px on the external -- so it belongs to the
        // external, whose left edge is 1440.
        assert_eq!(clamp_to_visible(desired, &[LAPTOP, EXTERNAL]), (1440, 100));
    }

    #[test]
    fn a_window_wider_than_its_monitor_pins_to_the_origin_rather_than_going_negative() {
        let small = Rect { x: 0, y: 0, width: 200, height: 200 };
        let desired = Rect { x: 50, y: 50, width: 320, height: 480 };
        assert_eq!(clamp_to_visible(desired, &[small]), (0, 0));
    }

    #[test]
    fn with_no_monitors_reported_the_desired_position_is_used_unchanged() {
        // Guessing is worse than trusting: an empty monitor list means the
        // platform did not tell us, not that there are no screens.
        let desired = Rect { x: 700, y: 300, width: 320, height: 480 };
        assert_eq!(clamp_to_visible(desired, &[]), (700, 300));
    }

    #[test]
    fn expanding_at_the_right_edge_and_collapsing_restores_docked_x() {
        // Card docked flush to the right edge of LAPTOP (1440 - 380 = 1060).
        // Expanding to 640 clamps left to 800 (shift = -260).
        let (clamped_x, _) = clamp_to_visible(
            Rect { x: 1060, y: 100, width: 640, height: 520 },
            &[LAPTOP],
        );
        assert_eq!(clamped_x, 800);
        let saved = record_clamp_shift(1060, clamped_x, 640, None);
        assert!(saved.is_some());

        // Collapsing back to 380 restores x = 1060 so the card does not drift.
        let (restored_x, next_saved) = adjust_for_clamp_history(800, 380, saved);
        assert_eq!(restored_x, 1060);
        assert_eq!(next_saved, None);
    }

    #[test]
    fn dragging_while_expanded_cancels_the_clamp_restore() {
        let saved = record_clamp_shift(1060, 800, 640, None);
        // Producer dragged the expanded card to x = 400 before closing the panel.
        let (restored_x, next_saved) = adjust_for_clamp_history(400, 380, saved);
        assert_eq!(restored_x, 400);
        assert_eq!(next_saved, None);
    }

    #[test]
    fn dock_right_places_card_near_top_right_of_its_monitor() {
        let centered_card = Rect { x: 420, y: 110, width: 380, height: 420 };
        // LAPTOP is 1440x900: max_x = 1060, 1060 - 24 = 1036; top = 0 + 72.
        assert_eq!(dock_right_position(centered_card, &[LAPTOP], 24, 72), (1036, 72));
    }

    #[test]
    fn dock_right_stays_on_external_monitor_when_setup_was_there() {
        let on_external = Rect { x: 2400, y: 200, width: 380, height: 420 };
        // EXTERNAL is x=1440, w=2560 -> max_x = 1440 + 2560 - 380 = 3620, minus 24 = 3596.
        assert_eq!(dock_right_position(on_external, &[LAPTOP, EXTERNAL], 24, 72), (3596, 72));
    }

    #[test]
    fn dock_right_with_no_monitors_leaves_desired_position_unchanged() {
        let desired = Rect { x: 420, y: 110, width: 380, height: 420 };
        assert_eq!(dock_right_position(desired, &[], 24, 40), (420, 110));
    }

    #[test]
    fn dock_right_pins_oversized_window_to_monitor_origin() {
        let tiny = Rect { x: 0, y: 25, width: 300, height: 300 };
        let desired = Rect { x: 50, y: 50, width: 380, height: 420 };
        assert_eq!(dock_right_position(desired, &[tiny], 24, 40), (0, 25));
    }

    #[test]
    fn dock_right_offscreen_window_falls_back_to_first_monitor_not_last() {
        let offscreen = Rect { x: -2000, y: -2000, width: 380, height: 420 };
        // Overlap is 0 on both monitors, so the primary (first) monitor wins.
        assert_eq!(dock_right_position(offscreen, &[LAPTOP, EXTERNAL], 24, 40), (1036, 40));
    }

    #[test]
    fn macos_info_plist_enables_lsuielement_for_fullscreen_spaces() {
        let compact: String = include_str!("../Info.plist")
            .chars()
            .filter(|c| !c.is_whitespace())
            .collect();
        assert!(
            compact.contains("<key>LSUIElement</key><true/>"),
            "Info.plist must set LSUIElement to true so macOS starts the app in Accessory mode for full-screen Spaces"
        );
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_collection_behavior_sets_fullscreen_auxiliary_and_clears_conflicts() {
        unsafe {
            let join_all = mp_window_behavior_can_join_all_spaces();
            let move_active = mp_window_behavior_move_to_active_space();
            let fs_primary = mp_window_behavior_full_screen_primary();
            let fs_aux = mp_window_behavior_full_screen_auxiliary();
            let fs_none = mp_window_behavior_full_screen_none();
            let unrelated: u64 = 1 << 4; // NSWindowCollectionBehaviorStationary

            // Entering floating overlay mode sets CanJoinAllSpaces | FullScreenAuxiliary,
            // strips mutually exclusive flags, and preserves unrelated flags.
            let starting = move_active | fs_primary | fs_none | unrelated;
            let floating = mp_window_compute_collection_behavior(starting, true);
            assert_eq!(floating & join_all, join_all);
            assert_eq!(floating & fs_aux, fs_aux);
            assert_eq!(floating & move_active, 0);
            assert_eq!(floating & fs_primary, 0);
            assert_eq!(floating & fs_none, 0);
            assert_eq!(floating & unrelated, unrelated);

            // Leaving floating overlay mode (Setup) clears CanJoinAllSpaces | FullScreenAuxiliary
            // while keeping unrelated bits intact.
            let setup = mp_window_compute_collection_behavior(floating, false);
            assert_eq!(setup & join_all, 0);
            assert_eq!(setup & fs_aux, 0);
            assert_eq!(setup & unrelated, unrelated);
        }
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_live_scoped_visibility_hides_for_other_apps_and_restores_for_live() {
        const NOOP: i32 = 0;
        const SHOW: i32 = 1;
        const HIDE: i32 = 2;
        unsafe {
            // Floating + Live running + switched to Chrome/Desktop -> hide.
            assert_eq!(mp_window_visibility_action(true, true, false, false, false, false, false), HIDE);
            // Already hidden while still in Chrome -> no-op.
            assert_eq!(mp_window_visibility_action(true, true, false, false, true, false, false), NOOP);
            // External flow started by Mixing Pal (picker, System Settings, billing) -> hold visible.
            assert_eq!(mp_window_visibility_action(true, true, false, false, false, false, true), NOOP);
            // Switched back to Ableton Live -> show without stealing focus.
            assert_eq!(mp_window_visibility_action(true, true, true, false, true, false, false), SHOW);
            // Clicked Mixing Pal itself (e.g. menu bar) -> show.
            assert_eq!(mp_window_visibility_action(true, true, false, true, true, false, false), SHOW);
            // Live is active and window is already visible -> no-op.
            assert_eq!(mp_window_visibility_action(true, true, true, false, false, false, false), NOOP);
            // Live is NOT running -> never auto-hide when switching apps; restore if previously auto-hidden.
            assert_eq!(mp_window_visibility_action(true, false, false, false, false, false, false), NOOP);
            assert_eq!(mp_window_visibility_action(true, false, false, false, true, false, false), SHOW);
            // Setup mode -> never auto-hide; restore if previously auto-hidden.
            assert_eq!(mp_window_visibility_action(false, true, false, false, false, false, false), NOOP);
            assert_eq!(mp_window_visibility_action(false, true, false, false, true, false, false), SHOW);
            // Producer manually hid the app with Cmd+H -> always respect it.
            assert_eq!(mp_window_visibility_action(true, true, true, false, true, true, false), NOOP);
            assert_eq!(mp_window_visibility_action(true, false, false, false, true, true, false), NOOP);
        }
    }
}
