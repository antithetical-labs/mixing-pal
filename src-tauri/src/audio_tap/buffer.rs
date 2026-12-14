//! Lock-free audio handoff ring and solo-aware snapshot store for live listening.
//!
//! Real-time safety: CoreAudio's IOProc writes into `AudioRing` using only
//! atomic indices and zero heap allocations. A background drainer task moves
//! samples into `LiveAudioStore` alongside Live's mirrored playback/solo state.

use std::cell::UnsafeCell;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

/// Rolling capture window per snapshot slot (mix or one soloed track).
pub const MAX_SNAPSHOT_SECONDS: usize = 8;
/// Minimum captured duration worth analysing.
pub const MIN_SNAPSHOT_SECONDS: f64 = 0.35;
/// Maximum number of distinct soloed track snapshots kept alongside `mix`.
pub const MAX_SOLO_SLOTS: usize = 3;
/// Pause gap after which new playback starts a clean take for that slot so a
/// newly auditioned synth preset never blends with the previous one.
const NEW_TAKE_GAP: Duration = Duration::from_millis(1_200);
/// How long after the last non-zero audio chunk the UI still reports active signal.
const HEARING_HOLD: Duration = Duration::from_millis(750);
/// How long Live must be playing with exact bit-zero CoreAudio samples before
/// we suspect macOS System Audio Recording permission is denied.
const PERMISSION_SILENCE_MS: u64 = 1_500;
const PERMISSION_MIN_SAMPLES: u64 = 16_000;

/// Single-producer single-consumer lock-free ring buffer of interleaved `f32`
/// samples. Producer is CoreAudio's IOProc; consumer is the 50 ms drainer.
pub struct AudioRing {
    buf: Box<[UnsafeCell<f32>]>,
    mask: usize,
    write: AtomicUsize,
    read: AtomicUsize,
}

// SAFETY: Single producer writes only to slots between `write` and `read + cap`,
// synchronized via Release/Acquire on `write` and `read`.
unsafe impl Sync for AudioRing {}
unsafe impl Send for AudioRing {}

impl AudioRing {
    /// Creates a ring whose capacity is rounded up to a power of two (at least
    /// `min_samples`). Default 262,144 floats ≈ 2.7 s @ 48 kHz stereo (~1 MB).
    pub fn new(min_samples: usize) -> Self {
        let cap = min_samples.max(1024).next_power_of_two();
        let buf = (0..cap).map(|_| UnsafeCell::new(0.0)).collect::<Vec<_>>().into_boxed_slice();
        AudioRing {
            buf,
            mask: cap - 1,
            write: AtomicUsize::new(0),
            read: AtomicUsize::new(0),
        }
    }

    pub fn capacity(&self) -> usize {
        self.buf.len()
    }

    /// Lock-free, wait-free write for the real-time audio callback. Drops the
    /// incoming overflow tail if the drainer ever falls behind rather than blocking.
    pub fn push(&self, samples: &[f32]) {
        let cap = self.capacity();
        let w = self.write.load(Ordering::Relaxed);
        let r = self.read.load(Ordering::Acquire);
        let avail = cap.saturating_sub(w.wrapping_sub(r));
        let n = samples.len().min(avail);
        if n == 0 {
            return;
        }
        let mut idx = w;
        for &s in &samples[..n] {
            // SAFETY: slot is exclusively owned by producer until `write` advances.
            unsafe { *self.buf[idx & self.mask].get() = s; }
            idx = idx.wrapping_add(1);
        }
        self.write.store(idx, Ordering::Release);
    }

    /// Drains all currently queued samples into `out`.
    pub fn drain_into(&self, out: &mut Vec<f32>) {
        let r = self.read.load(Ordering::Relaxed);
        let w = self.write.load(Ordering::Acquire);
        let count = w.wrapping_sub(r);
        if count == 0 {
            return;
        }
        out.reserve(count);
        let mut idx = r;
        for _ in 0..count {
            // SAFETY: slot was published by producer before `write` Release store.
            let s = unsafe { *self.buf[idx & self.mask].get() };
            out.push(s);
            idx = idx.wrapping_add(1);
        }
        self.read.store(idx, Ordering::Release);
    }

    pub fn clear(&self) {
        let w = self.write.load(Ordering::Acquire);
        self.read.store(w, Ordering::Release);
    }
}

/// What Live's OSC mirror says is happening at the moment a drained chunk lands.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CaptureContext {
    pub is_playing: bool,
    pub solo_tracks: Vec<String>,
    pub muted_tracks: Vec<String>,
}

/// Snapshot handed to `get_live_audio` for in-memory DSP.
#[derive(Debug, Clone)]
pub struct LiveSnapshot {
    pub label: String,
    pub is_mix: bool,
    pub rate: u32,
    pub channels: usize,
    pub samples: Vec<f32>,
    pub captured_at: Instant,
    pub muted_tracks: Vec<String>,
}

#[derive(Debug, Clone)]
struct Slot {
    label: String,
    is_mix: bool,
    rate: u32,
    channels: usize,
    samples: VecDeque<f32>,
    captured_at: Instant,
    muted_tracks: Vec<String>,
}

impl Slot {
    fn new(label: String, is_mix: bool, rate: u32, channels: usize, now: Instant, muted_tracks: Vec<String>) -> Self {
        Slot {
            label,
            is_mix,
            rate,
            channels,
            samples: VecDeque::new(),
            captured_at: now,
            muted_tracks,
        }
    }

    fn append(&mut self, rate: u32, channels: usize, chunk: &[f32], now: Instant, muted_tracks: &[String], fresh_take: bool) {
        let format_changed = self.rate != rate || self.channels != channels;
        let gap = now.saturating_duration_since(self.captured_at) >= NEW_TAKE_GAP;
        if format_changed || gap || fresh_take {
            self.samples.clear();
            self.rate = rate;
            self.channels = channels;
        }
        let max_samples = (rate as usize).saturating_mul(channels).saturating_mul(MAX_SNAPSHOT_SECONDS);
        if max_samples == 0 {
            return;
        }
        if chunk.len() >= max_samples {
            self.samples.clear();
            self.samples.extend(&chunk[chunk.len() - max_samples..]);
        } else {
            let overflow = self.samples.len().saturating_add(chunk.len()).saturating_sub(max_samples);
            if overflow > 0 {
                self.samples.drain(..overflow);
            }
            self.samples.extend(chunk);
        }
        self.captured_at = now;
        self.muted_tracks = muted_tracks.to_vec();
    }

    fn duration_seconds(&self) -> f64 {
        if self.rate == 0 || self.channels == 0 {
            return 0.0;
        }
        (self.samples.len() / self.channels) as f64 / f64::from(self.rate)
    }

    fn to_snapshot(&self) -> Option<LiveSnapshot> {
        if self.duration_seconds() < MIN_SNAPSHOT_SECONDS {
            return None;
        }
        Some(LiveSnapshot {
            label: self.label.clone(),
            is_mix: self.is_mix,
            rate: self.rate,
            channels: self.channels,
            samples: self.samples.iter().copied().collect(),
            captured_at: self.captured_at,
            muted_tracks: self.muted_tracks.clone(),
        })
    }
}

/// Stores the latest mix capture and up to `MAX_SOLO_SLOTS` recent soloed track
/// captures in memory, plus active-signal and permission-denial heuristics.
pub struct LiveAudioStore {
    mix: Option<Slot>,
    solos: Vec<Slot>,
    last_nonzero_at: Option<Instant>,
    seen_any_nonzero: bool,
    playing_zero_since: Option<Instant>,
    playing_zero_samples: u64,
    last_playing: bool,
    last_target_key: Option<String>,
}

impl Default for LiveAudioStore {
    fn default() -> Self {
        Self::new()
    }
}

impl LiveAudioStore {
    pub fn new() -> Self {
        LiveAudioStore {
            mix: None,
            solos: Vec::new(),
            last_nonzero_at: None,
            seen_any_nonzero: false,
            playing_zero_since: None,
            playing_zero_samples: 0,
            last_playing: false,
            last_target_key: None,
        }
    }

    pub fn clear(&mut self) {
        self.mix = None;
        self.solos.clear();
        self.last_nonzero_at = None;
        self.last_playing = false;
        self.last_target_key = None;
    }

    pub fn reset_permission_probe(&mut self) {
        self.seen_any_nonzero = false;
        self.playing_zero_since = None;
        self.playing_zero_samples = 0;
    }

    /// Ingests a drained chunk of interleaved PCM samples under `ctx`.
    pub fn push_chunk(&mut self, rate: u32, channels: usize, chunk: &[f32], ctx: &CaptureContext, now: Instant) {
        if rate == 0 || channels == 0 || chunk.is_empty() {
            if !ctx.is_playing {
                self.last_playing = false;
                self.playing_zero_since = None;
            }
            return;
        }

        let peak = chunk.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        let has_signal = peak > 1e-6;
        if has_signal {
            self.last_nonzero_at = Some(now);
            self.seen_any_nonzero = true;
            self.playing_zero_since = None;
            self.playing_zero_samples = 0;
        } else if ctx.is_playing && !self.seen_any_nonzero {
            let exact_zero = chunk.iter().all(|&s| s == 0.0);
            if exact_zero {
                self.playing_zero_since.get_or_insert(now);
                self.playing_zero_samples = self.playing_zero_samples.saturating_add(chunk.len() as u64);
            }
        } else if !ctx.is_playing {
            self.playing_zero_since = None;
        }

        // Only record into snapshots while Live is playing (or when real audio
        // is arriving while auditioning a MIDI keyboard/pad stopped!).
        if !ctx.is_playing && !has_signal {
            self.last_playing = false;
            return;
        }

        let (is_mix, label) = if ctx.solo_tracks.is_empty() {
            (true, "Mix".to_string())
        } else {
            (false, ctx.solo_tracks.join(" + "))
        };
        let target_key = if is_mix {
            "mix".to_string()
        } else {
            format!("solo:{label}")
        };

        let fresh_take = (!self.last_playing && ctx.is_playing)
            || self.last_target_key.as_deref() != Some(target_key.as_str());
        self.last_playing = ctx.is_playing;
        self.last_target_key = Some(target_key);

        if is_mix {
            match &mut self.mix {
                Some(slot) => slot.append(rate, channels, chunk, now, &ctx.muted_tracks, fresh_take),
                None => {
                    let mut slot = Slot::new(label, true, rate, channels, now, ctx.muted_tracks.clone());
                    slot.append(rate, channels, chunk, now, &ctx.muted_tracks, false);
                    self.mix = Some(slot);
                }
            }
        } else {
            if let Some(slot) = self.solos.iter_mut().find(|s| s.label == label) {
                slot.append(rate, channels, chunk, now, &ctx.muted_tracks, fresh_take);
            } else {
                let mut slot = Slot::new(label, false, rate, channels, now, ctx.muted_tracks.clone());
                slot.append(rate, channels, chunk, now, &ctx.muted_tracks, false);
                self.solos.push(slot);
                if self.solos.len() > MAX_SOLO_SLOTS {
                    // Evict the oldest solo slot.
                    if let Some((oldest_idx, _)) = self
                        .solos
                        .iter()
                        .enumerate()
                        .min_by_key(|(_, s)| s.captured_at)
                    {
                        self.solos.remove(oldest_idx);
                    }
                }
            }
        }
    }

    /// True if non-silent audio arrived within `HEARING_HOLD`.
    pub fn hearing_audio(&self, now: Instant) -> bool {
        self.last_nonzero_at
            .map(|t| now.saturating_duration_since(t) <= HEARING_HOLD)
            .unwrap_or(false)
    }

    /// True when Live has been playing long enough to produce audio, yet every
    /// captured sample since tap start was identically `0.0` (macOS's behavior
    /// when System Audio Recording permission is denied).
    pub fn permission_needed(&self, now: Instant) -> bool {
        if self.seen_any_nonzero {
            return false;
        }
        let Some(since) = self.playing_zero_since else {
            return false;
        };
        now.saturating_duration_since(since) >= Duration::from_millis(PERMISSION_SILENCE_MS)
            && self.playing_zero_samples >= PERMISSION_MIN_SAMPLES
    }

    pub fn mix_snapshot(&self) -> Option<LiveSnapshot> {
        self.mix.as_ref().and_then(Slot::to_snapshot)
    }

    pub fn solo_snapshots(&self) -> Vec<LiveSnapshot> {
        let mut out: Vec<LiveSnapshot> = self.solos.iter().filter_map(Slot::to_snapshot).collect();
        out.sort_by(|a, b| b.captured_at.cmp(&a.captured_at));
        out
    }

    pub fn capture_labels(&self) -> Vec<String> {
        let mut out = Vec::new();
        if self.mix_snapshot().is_some() {
            out.push("Mix".to_string());
        }
        for s in self.solo_snapshots() {
            out.push(s.label);
        }
        out
    }

    /// Test/eval helper: inserts a ready snapshot directly.
    #[cfg(any(test, feature = "evals"))]
    pub fn insert_snapshot(&mut self, snap: LiveSnapshot) {
        let mut slot = Slot::new(
            snap.label,
            snap.is_mix,
            snap.rate,
            snap.channels,
            snap.captured_at,
            snap.muted_tracks,
        );
        slot.samples = snap.samples.into();
        if slot.is_mix {
            self.mix = Some(slot);
        } else {
            self.solos.retain(|s| s.label != slot.label);
            self.solos.push(slot);
        }
        self.seen_any_nonzero = true;
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn tone(rate: u32, secs: f64, amp: f32) -> Vec<f32> {
        let frames = (f64::from(rate) * secs) as usize;
        let mut out = Vec::with_capacity(frames * 2);
        for i in 0..frames {
            let s = amp * (std::f32::consts::TAU * 110.0 * i as f32 / rate as f32).sin();
            out.push(s);
            out.push(s);
        }
        out
    }

    #[test]
    fn audio_ring_wraps_without_losing_order() {
        let ring = AudioRing::new(1024);
        let a: Vec<f32> = (0..700).map(|i| i as f32).collect();
        ring.push(&a);
        let mut out = Vec::new();
        ring.drain_into(&mut out);
        assert_eq!(out, a);

        let b: Vec<f32> = (700..1500).map(|i| i as f32).collect();
        ring.push(&b);
        out.clear();
        ring.drain_into(&mut out);
        assert_eq!(out, b);
    }

    #[test]
    fn store_separates_mix_and_solo_takes_and_overwrites_stale_preset() {
        let mut store = LiveAudioStore::new();
        let t0 = Instant::now();
        let bass_old = tone(48_000, 0.5, 0.2);
        let drums = tone(48_000, 0.5, 0.4);
        let bass_new = tone(48_000, 0.5, 0.8);
        let mix = tone(48_000, 0.5, 0.5);

        store.push_chunk(48_000, 2, &bass_old, &CaptureContext { is_playing: true, solo_tracks: vec!["Bass".into()], muted_tracks: vec![] }, t0);
        store.push_chunk(48_000, 2, &drums, &CaptureContext { is_playing: true, solo_tracks: vec!["Drums".into()], muted_tracks: vec![] }, t0 + Duration::from_millis(600));
        // Replay Bass after switching away -> must start a fresh take, not append onto bass_old.
        store.push_chunk(48_000, 2, &bass_new, &CaptureContext { is_playing: true, solo_tracks: vec!["Bass".into()], muted_tracks: vec![] }, t0 + Duration::from_millis(1200));
        store.push_chunk(48_000, 2, &mix, &CaptureContext { is_playing: true, solo_tracks: vec![], muted_tracks: vec![] }, t0 + Duration::from_millis(1800));

        assert_eq!(store.capture_labels(), vec!["Mix", "Bass", "Drums"]);
        let bass = store.solo_snapshots().into_iter().find(|s| s.label == "Bass").unwrap();
        assert_eq!(bass.samples.len(), bass_new.len(), "fresh solo take replaced old preset");
        let peak = bass.samples.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(peak > 0.75, "expected new louder take, got {peak}");
    }

    #[test]
    fn exact_zero_playback_flags_permission_needed_until_signal_arrives() {
        let mut store = LiveAudioStore::new();
        let t0 = Instant::now();
        let zeros = vec![0.0f32; 20_000];
        let playing = CaptureContext { is_playing: true, solo_tracks: vec![], muted_tracks: vec![] };

        store.push_chunk(48_000, 2, &zeros, &playing, t0);
        assert!(!store.permission_needed(t0 + Duration::from_millis(500)));
        store.push_chunk(48_000, 2, &zeros, &playing, t0 + Duration::from_secs(2));
        assert!(store.permission_needed(t0 + Duration::from_secs(2)));

        let real = tone(48_000, 0.1, 0.3);
        store.push_chunk(48_000, 2, &real, &playing, t0 + Duration::from_secs(3));
        assert!(!store.permission_needed(t0 + Duration::from_secs(3)));
        assert!(store.hearing_audio(t0 + Duration::from_secs(3)));
    }
}
