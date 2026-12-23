//! Passive macOS 14.2+ CoreAudio Process Tap for Ableton Live.
//!
//! Captures Live's post-FX audio output into an in-memory solo-aware ring buffer
//! (`buffer.rs`) with zero disk writes and zero impact on Live's audio output
//! (`CATapUnmuted`). Safe no-op on non-macOS and macOS < 14.2.

pub mod buffer;

use crate::deltas::Coalescer;
use buffer::{AudioRing, CaptureContext, LiveAudioStore, LiveSnapshot};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, AtomicU32, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};

#[cfg(target_os = "macos")]
mod ffi {
    use std::ffi::c_void;

    #[repr(C)]
    pub struct MpAudioTapHandle {
        _private: [u8; 0],
    }

    pub type MpAudioCallback =
        extern "C" fn(interleaved: *const f32, frame_count: u32, channels: u32, ctx: *mut c_void);

    extern "C" {
        pub fn mp_audio_tap_supported() -> bool;
        pub fn mp_audio_tap_find_live(out_obj_id: *mut u32, out_pid: *mut i32) -> i32;
        pub fn mp_audio_tap_start(
            proc_obj_id: u32,
            cb: MpAudioCallback,
            ctx: *mut c_void,
            out_rate: *mut u32,
            out_channels: *mut u32,
            out_status: *mut i32,
        ) -> *mut MpAudioTapHandle;
        pub fn mp_audio_tap_stop(handle: *mut MpAudioTapHandle);
    }
}

/// Safe status returned to the webview header and context builder.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct LiveAudioStatus {
    pub supported: bool,
    pub enabled: bool,
    pub listening: bool,
    pub hearing_audio: bool,
    pub permission_needed: bool,
    pub captures: Vec<String>,
    pub mix_capture_count: usize,
    pub has_mix_bars: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub error: Option<String>,
}

struct ActiveTap {
    #[cfg(target_os = "macos")]
    handle: *mut ffi::MpAudioTapHandle,
    #[cfg(target_os = "macos")]
    ctx_ptr: *mut AudioRing,
    live_pid: i32,
}

// SAFETY: `ActiveTap` is only accessed while holding `LiveAudioState::tap` mutex.
unsafe impl Send for ActiveTap {}

impl Drop for ActiveTap {
    fn drop(&mut self) {
        #[cfg(target_os = "macos")]
        unsafe {
            ffi::mp_audio_tap_stop(self.handle);
            // `mp_audio_tap_stop` stops and destroys the IOProc synchronously,
            // so no further callbacks can reference `ctx_ptr`.
            drop(Arc::from_raw(self.ctx_ptr));
        }
    }
}

#[cfg(target_os = "macos")]
extern "C" fn audio_callback(
    interleaved: *const f32,
    frame_count: u32,
    channels: u32,
    ctx: *mut std::ffi::c_void,
) {
    if interleaved.is_null() || ctx.is_null() || frame_count == 0 || channels == 0 {
        return;
    }
    let len = (frame_count as usize).saturating_mul(channels as usize);
    // SAFETY: CoreAudio guarantees `interleaved` holds `frame_count * channels` floats
    // for the duration of the IOProc, and `ctx` stays alive until `mp_audio_tap_stop`.
    let slice = unsafe { std::slice::from_raw_parts(interleaved, len) };
    let ring = unsafe { &*(ctx as *const AudioRing) };
    ring.push(slice);
}

pub struct LiveAudioState {
    enabled: AtomicBool,
    rate: AtomicU32,
    channels: AtomicU32,
    ring: Arc<AudioRing>,
    store: Mutex<LiveAudioStore>,
    tap: Mutex<Option<ActiveTap>>,
    error: Mutex<Option<String>>,
}

impl Default for LiveAudioState {
    fn default() -> Self {
        Self::new()
    }
}

impl LiveAudioState {
    pub fn new() -> Self {
        LiveAudioState {
            enabled: AtomicBool::new(false),
            rate: AtomicU32::new(48_000),
            channels: AtomicU32::new(2),
            ring: Arc::new(AudioRing::new(262_144)),
            store: Mutex::new(LiveAudioStore::new()),
            tap: Mutex::new(None),
            error: Mutex::new(None),
        }
    }

    pub fn supported() -> bool {
        #[cfg(target_os = "macos")]
        {
            unsafe { ffi::mp_audio_tap_supported() }
        }
        #[cfg(not(target_os = "macos"))]
        {
            false
        }
    }

    pub fn is_enabled(&self) -> bool {
        self.enabled.load(Ordering::Acquire)
    }

    pub fn set_enabled(&self, on: bool) -> LiveAudioStatus {
        self.enabled.store(on, Ordering::Release);
        if !on {
            self.stop_tap();
            if let Ok(mut err) = self.error.lock() {
                *err = None;
            }
            if let Ok(mut store) = self.store.lock() {
                store.clear();
                store.reset_permission_probe();
            }
            return self.status();
        }

        if !Self::supported() {
            self.enabled.store(false, Ordering::Release);
            if let Ok(mut err) = self.error.lock() {
                *err = Some("Live listening requires macOS 14.2 or later.".into());
            }
            return self.status();
        }

        // If the previous tap has never delivered a non-zero sample (for
        // example because macOS System Audio Recording was denied, even if
        // Live's transport was stopped before granting access), drop it so a
        // newly granted permission takes effect without restarting Live.
        let never_heard = self
            .store
            .lock()
            .map(|s| !s.seen_any_nonzero())
            .unwrap_or(true);
        if never_heard {
            self.stop_tap();
        }
        if let Ok(mut store) = self.store.lock() {
            store.reset_permission_probe();
        }
        self.ensure_tap_attached();
        self.status()
    }

    /// Clears captured snapshots (e.g. when the producer switches Ableton sets).
    pub fn clear_captures(&self) {
        self.ring.clear();
        if let Ok(mut store) = self.store.lock() {
            store.clear();
        }
    }

    pub fn status(&self) -> LiveAudioStatus {
        let now = Instant::now();
        let enabled = self.is_enabled();
        let listening = self.tap.lock().map(|g| g.is_some()).unwrap_or(false);
        let (hearing_audio, permission_needed, (captures, mix_capture_count, has_mix_bars)) = self
            .store
            .lock()
            .map(|s| (s.hearing_audio(now), s.permission_needed(now), s.capture_labels()))
            .unwrap_or_default();
        let error = self.error.lock().ok().and_then(|e| e.clone());
        LiveAudioStatus {
            supported: Self::supported(),
            enabled,
            listening,
            hearing_audio,
            permission_needed,
            captures,
            mix_capture_count,
            has_mix_bars,
            error,
        }
    }

    pub fn snapshots(&self) -> (Vec<LiveSnapshot>, Vec<LiveSnapshot>) {
        self.store
            .lock()
            .map(|s| (s.mix_snapshots(), s.solo_snapshots()))
            .unwrap_or((Vec::new(), Vec::new()))
    }

    pub fn permission_needed(&self) -> bool {
        self.store
            .lock()
            .map(|s| s.permission_needed(Instant::now()))
            .unwrap_or(false)
    }

    fn stop_tap(&self) {
        if let Ok(mut guard) = self.tap.lock() {
            *guard = None;
        }
        self.ring.clear();
    }

    /// Attaches (or re-attaches if Live restarted) the macOS process tap.
    pub fn ensure_tap_attached(&self) {
        if !self.is_enabled() || !Self::supported() {
            return;
        }
        #[cfg(target_os = "macos")]
        {
            let mut obj_id: u32 = 0;
            let mut pid: i32 = 0;
            let found = unsafe { ffi::mp_audio_tap_find_live(&mut obj_id, &mut pid) };
            let Ok(mut guard) = self.tap.lock() else { return };
            if found != 1 {
                *guard = None;
                return;
            }
            if let Some(active) = guard.as_ref() {
                if active.live_pid == pid {
                    return;
                }
                // Live restarted under a new PID: drop the stale tap first.
                *guard = None;
            }
            self.ring.clear();
            let ctx_ptr = Arc::into_raw(Arc::clone(&self.ring)) as *mut AudioRing;
            let mut rate: u32 = 0;
            let mut channels: u32 = 0;
            let mut os_status: i32 = 0;
            let handle = unsafe {
                ffi::mp_audio_tap_start(
                    obj_id,
                    audio_callback,
                    ctx_ptr as *mut std::ffi::c_void,
                    &mut rate,
                    &mut channels,
                    &mut os_status,
                )
            };
            if handle.is_null() {
                // SAFETY: start failed so no IOProc will reference ctx_ptr.
                unsafe { drop(Arc::from_raw(ctx_ptr)); }
                if let Ok(mut err) = self.error.lock() {
                    *err = Some(format!("Could not listen to Live (CoreAudio error {os_status})."));
                }
                return;
            }
            self.rate.store(rate.max(8_000), Ordering::Release);
            self.channels.store(channels.clamp(1, 2), Ordering::Release);
            if let Ok(mut err) = self.error.lock() {
                *err = None;
            }
            *guard = Some(ActiveTap {
                handle,
                ctx_ptr,
                live_pid: pid,
            });
        }
    }

    /// Drains queued audio into the solo-aware snapshot store using Live's
    /// current OSC mirror state. Called every ~50 ms while the app runs.
    pub fn drain_with_context(&self, ctx: &CaptureContext, now: Instant) {
        if !self.is_enabled() {
            return;
        }
        let mut scratch = Vec::new();
        self.ring.drain_into(&mut scratch);
        let rate = self.rate.load(Ordering::Acquire);
        let channels = self.channels.load(Ordering::Acquire) as usize;
        if let Ok(mut store) = self.store.lock() {
            store.push_chunk(rate, channels, &scratch, ctx, now);
        }
    }

    #[cfg(any(test, feature = "evals"))]
    pub fn with_test_snapshots(snaps: Vec<LiveSnapshot>) -> Arc<Self> {
        let state = Arc::new(Self::new());
        state.enabled.store(true, Ordering::Release);
        if let Ok(mut store) = state.store.lock() {
            for snap in snaps {
                store.insert_snapshot(snap);
            }
        }
        state
    }
}

/// Returns the locator section covering `beat` (snapped to sixteenths, matching
/// `SECTIONS` and `add_sections`), or `None` if `beat` precedes the first locator.
fn section_for_beat(locators: &[(String, f64)], beat: f64) -> Option<String> {
    let snap = |b: f64| (b * 4.0).round();
    let b = snap(beat);
    locators
        .iter()
        .rev()
        .find(|(_, start)| snap(*start) <= b)
        .map(|(name, _)| name.clone())
}

/// Reads `is_playing`, soloed/muted track names, playhead beat, active section,
/// time signature, and the latest complete `TrackState` timestamp out of the
/// OSC mirror without sending any OSC traffic.
pub fn capture_context_from_mirror(coalescer: &Arc<Mutex<Coalescer>>) -> CaptureContext {
    let Ok(mirror) = coalescer.lock() else {
        return CaptureContext::default();
    };
    let is_playing_entry = mirror.lookup("/live/song/get/is_playing", &[]);
    let is_playing = is_playing_entry
        .as_ref()
        .and_then(|r| r.args.first().map(|v| v.as_bool() == Some(true) || v.as_i64() == Some(1)))
        .unwrap_or(false);
    let num_tracks_entry = mirror.lookup("/live/song/get/num_tracks", &[]);
    let num_tracks = num_tracks_entry
        .as_ref()
        .and_then(|r| r.args.first().and_then(|v| v.as_u64()))
        .unwrap_or(0) as usize;

    let mut solo_tracks = Vec::new();
    let mut muted_tracks = Vec::new();
    let mut oldest_solo_at: Option<Instant> = None;
    let mut all_tracks_observed = num_tracks > 0;
    for i in 0..num_tracks {
        let key = [serde_json::json!(i)];
        let name = mirror
            .lookup("/live/track/get/name", &key)
            .and_then(|r| r.args.get(1).and_then(|v| v.as_str()).map(|s| s.trim().to_string()))
            .unwrap_or_default();
        let label = if name.is_empty() {
            format!("Track {}", i + 1)
        } else {
            name
        };
        let solo_entry = mirror.lookup("/live/track/get/solo", &key);
        if let Some(ref entry) = solo_entry {
            oldest_solo_at = Some(match oldest_solo_at {
                Some(prev) => prev.min(entry.observed_at),
                None => entry.observed_at,
            });
        } else {
            all_tracks_observed = false;
        }
        let solo = solo_entry
            .and_then(|r| r.args.get(1).map(|v| v.as_bool() == Some(true) || v.as_i64() == Some(1)))
            .unwrap_or(false);
        let mute = mirror
            .lookup("/live/track/get/mute", &key)
            .and_then(|r| r.args.get(1).map(|v| v.as_bool() == Some(true) || v.as_i64() == Some(1)))
            .unwrap_or(false);
        if solo {
            solo_tracks.push(label.clone());
        }
        if mute {
            muted_tracks.push(label);
        }
    }
    let track_state_at = if num_tracks == 0 {
        num_tracks_entry.map(|r| r.observed_at)
    } else if all_tracks_observed {
        oldest_solo_at
    } else {
        None
    };

    let beat = if is_playing {
        let play_at = is_playing_entry.as_ref().map(|r| r.observed_at);
        mirror
            .lookup("/live/song/get/beat", &[])
            .filter(|r| play_at.is_none_or(|p| r.observed_at >= p))
            .and_then(|r| r.args.first().and_then(|v| v.as_f64()))
            .filter(|b| b.is_finite() && *b >= 0.0)
    } else {
        None
    };
    let beats_per_bar = match (
        mirror
            .lookup("/live/song/get/signature_numerator", &[])
            .and_then(|r| r.args.first().and_then(|v| v.as_i64())),
        mirror
            .lookup("/live/song/get/signature_denominator", &[])
            .and_then(|r| r.args.first().and_then(|v| v.as_i64())),
    ) {
        (Some(num), Some(den)) if num > 0 && den > 0 => Some((num as f64) * 4.0 / (den as f64)),
        _ => None,
    };
    let section = beat.and_then(|b| {
        let args = mirror.lookup("/live/mixingpal/get/cue_points", &[])?.args;
        let locs = crate::tools::parse_locators(&args)?;
        section_for_beat(&locs, b)
    });

    CaptureContext {
        is_playing,
        solo_tracks,
        muted_tracks,
        beat,
        section,
        beats_per_bar,
        track_state_at,
    }
}

/// Spawns the lightweight 50 ms background loop that drains CoreAudio frames
/// into `LiveAudioStore` and re-attaches the tap if Ableton Live launches or restarts.
pub fn spawn_drainer(state: Arc<LiveAudioState>, coalescer: Arc<Mutex<Coalescer>>) {
    tauri::async_runtime::spawn(async move {
        let mut tick: u64 = 0;
        let mut interval = tokio::time::interval(Duration::from_millis(50));
        loop {
            interval.tick().await;
            tick = tick.wrapping_add(1);
            if !state.is_enabled() {
                continue;
            }
            // Check every 2 seconds if Live launched or restarted under a new PID.
            if tick % 40 == 0 {
                state.ensure_tap_attached();
            }
            let ctx = capture_context_from_mirror(&coalescer);
            state.drain_with_context(&ctx, Instant::now());
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::deltas::Delta;
    use serde_json::json;

    #[test]
    fn mirror_context_resolves_section_beat_signature_and_track_state_timestamp() {
        let mut c = Coalescer::new();
        for (addr, args) in [
            ("/live/song/get/is_playing", vec![json!(true)]),
            ("/live/song/get/num_tracks", vec![json!(2)]),
            ("/live/track/get/name", vec![json!(0), json!("Drums")]),
            ("/live/track/get/solo", vec![json!(0), json!(false)]),
            ("/live/track/get/mute", vec![json!(0), json!(false)]),
            ("/live/track/get/name", vec![json!(1), json!("Bass")]),
            ("/live/track/get/solo", vec![json!(1), json!(true)]),
            ("/live/track/get/mute", vec![json!(1), json!(false)]),
            ("/live/song/get/beat", vec![json!(68)]),
            ("/live/song/get/signature_numerator", vec![json!(4)]),
            ("/live/song/get/signature_denominator", vec![json!(4)]),
            (
                "/live/mixingpal/get/cue_points",
                vec![json!(2), json!("Intro"), json!(0.0), json!("Drop"), json!(64.0)],
            ),
        ] {
            c.observe_delta(Delta { addr: addr.into(), args });
        }

        let mirror = Arc::new(Mutex::new(c));
        let ctx = capture_context_from_mirror(&mirror);
        assert!(ctx.is_playing);
        assert_eq!(ctx.solo_tracks, vec!["Bass"]);
        assert_eq!(ctx.beat, Some(68.0));
        assert_eq!(ctx.section.as_deref(), Some("Drop"));
        assert_eq!(ctx.beats_per_bar, Some(4.0));
        assert!(ctx.track_state_at.is_some());
    }

    #[test]
    fn mirror_context_ignores_stale_beat_observed_before_play_started() {
        let mut c = Coalescer::new();
        c.observe_delta(Delta {
            addr: "/live/mixingpal/get/cue_points".into(),
            args: vec![json!(2), json!("Intro"), json!(0.0), json!("Drop"), json!(64.0)],
        });
        // Previous playback stopped at beat 71 (Drop).
        c.observe_delta(Delta { addr: "/live/song/get/beat".into(), args: vec![json!(71)] });
        // Ensure monotonic Instant advances before Play starts.
        std::thread::sleep(Duration::from_millis(2));
        c.observe_delta(Delta { addr: "/live/song/get/is_playing".into(), args: vec![json!(true)] });

        let mirror = Arc::new(Mutex::new(c));
        let ctx = capture_context_from_mirror(&mirror);
        assert!(ctx.is_playing);
        assert_eq!(ctx.beat, None);
        assert_eq!(ctx.section, None);

        // Once the post-play beat packet lands, beat and section populate.
        mirror
            .lock()
            .unwrap()
            .observe_delta(Delta { addr: "/live/song/get/beat".into(), args: vec![json!(0)] });
        let ctx2 = capture_context_from_mirror(&mirror);
        assert_eq!(ctx2.beat, Some(0.0));
        assert_eq!(ctx2.section.as_deref(), Some("Intro"));
    }
}
