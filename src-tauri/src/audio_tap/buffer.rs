//! Lock-free audio handoff ring and solo-aware snapshot store for live listening.
//!
//! Real-time safety: CoreAudio's IOProc writes into `AudioRing` using only
//! atomic indices and zero heap allocations. A background drainer task moves
//! samples into `LiveAudioStore` alongside Live's mirrored playback/solo state.

use std::cell::UnsafeCell;
use std::collections::VecDeque;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::time::{Duration, Instant};

/// Rolling capture window per snapshot slot (mix section or one soloed track).
pub const MAX_SNAPSHOT_SECONDS: usize = 8;
/// Minimum captured duration worth analysing.
pub const MIN_SNAPSHOT_SECONDS: f64 = 0.35;
/// Maximum number of distinct section-tagged mix snapshots kept in memory.
pub const MAX_MIX_SLOTS: usize = 4;
/// Maximum number of distinct soloed track snapshots kept alongside mixes.
pub const MAX_SOLO_SLOTS: usize = 3;
/// Pause gap after which new playback starts a clean take for that slot so a
/// newly auditioned synth preset never blends with the previous one.
const NEW_TAKE_GAP: Duration = Duration::from_millis(1_200);
/// Maximum time a freshly started playback take waits for a post-start
/// `TrackState` poll before committing with the last known solo state.
const PENDING_MAX_WAIT: Duration = Duration::from_millis(2_500);
/// How long after the last non-zero audio chunk the UI still reports active signal.
const HEARING_HOLD: Duration = Duration::from_millis(750);
const SIGNAL_THRESHOLD: f32 = 1e-6;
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
#[derive(Debug, Clone, Default, PartialEq)]
pub struct CaptureContext {
    pub is_playing: bool,
    pub solo_tracks: Vec<String>,
    pub muted_tracks: Vec<String>,
    /// Current song beat from `/live/song/get/beat` (meaningful while playing).
    pub beat: Option<f64>,
    /// Locator section name covering `beat`, when locators exist while playing.
    pub section: Option<String>,
    /// Beats per bar from Live's time signature (e.g. 4.0 for 4/4), when known.
    pub beats_per_bar: Option<f64>,
    /// Latest complete `TrackState` observation timestamp from the OSC mirror.
    /// `None` in synthetic tests or before the first track-state poll completes.
    pub track_state_at: Option<Instant>,
}

/// Snapshot handed to `get_live_audio` for in-memory DSP.
#[derive(Debug, Clone)]
pub struct LiveSnapshot {
    pub label: String,
    pub is_mix: bool,
    pub section: Option<String>,
    pub start_beat: Option<f64>,
    pub end_beat: Option<f64>,
    pub beats_per_bar: Option<f64>,
    pub rate: u32,
    pub channels: usize,
    pub samples: Vec<f32>,
    pub captured_at: Instant,
    pub muted_tracks: Vec<String>,
}

impl LiveSnapshot {
    pub fn bar_range(&self) -> Option<(f64, f64)> {
        let beats = self.beats_per_bar.filter(|b| b.is_finite() && *b > 0.0)?;
        let start = self.start_beat? / beats + 1.0;
        let end = self.end_beat? / beats + 1.0;
        (start >= 1.0 && end.is_finite() && end > start).then_some((start, end))
    }
}

#[derive(Debug, Clone)]
struct Slot {
    label: String,
    is_mix: bool,
    section: Option<String>,
    beats_per_bar: Option<f64>,
    rate: u32,
    channels: usize,
    samples: VecDeque<f32>,
    /// Monotonic sample count dropped from the front of `samples` for this take.
    base_sample: u64,
    /// `(sample_offset, beat)` marks covering the exact audio still in `samples`.
    beat_marks: VecDeque<(u64, f64)>,
    /// Prefix of `samples` confirmed by a `TrackState` poll matching this slot.
    confirmed_len: usize,
    captured_at: Instant,
    muted_tracks: Vec<String>,
}

impl Slot {
    fn new(
        label: String,
        is_mix: bool,
        section: Option<String>,
        beats_per_bar: Option<f64>,
        rate: u32,
        channels: usize,
        now: Instant,
        muted_tracks: Vec<String>,
    ) -> Self {
        Slot {
            label,
            is_mix,
            section,
            beats_per_bar,
            rate,
            channels,
            samples: VecDeque::new(),
            base_sample: 0,
            beat_marks: VecDeque::new(),
            confirmed_len: 0,
            captured_at: now,
            muted_tracks,
        }
    }

    fn reset_take(&mut self, rate: u32, channels: usize) {
        self.samples.clear();
        self.base_sample = 0;
        self.beat_marks.clear();
        self.confirmed_len = 0;
        self.rate = rate;
        self.channels = channels;
    }

    #[allow(clippy::too_many_arguments)]
    fn append(
        &mut self,
        rate: u32,
        channels: usize,
        chunk: &[f32],
        now: Instant,
        muted_tracks: &[String],
        beat: Option<f64>,
        section: Option<&str>,
        beats_per_bar: Option<f64>,
        fresh_take: bool,
    ) {
        let format_changed = self.rate != rate || self.channels != channels;
        let gap = now.saturating_duration_since(self.captured_at) >= NEW_TAKE_GAP;
        if format_changed || gap || fresh_take {
            self.reset_take(rate, channels);
            if !self.is_mix {
                self.section = section.map(str::to_owned);
            }
            self.beats_per_bar = beats_per_bar;
        }
        let max_samples = (rate as usize).saturating_mul(channels).saturating_mul(MAX_SNAPSHOT_SECONDS);
        if max_samples == 0 {
            return;
        }
        if chunk.len() >= max_samples {
            self.samples.clear();
            self.beat_marks.clear();
            self.base_sample = self.base_sample.saturating_add((chunk.len() - max_samples) as u64);
            self.samples.extend(&chunk[chunk.len() - max_samples..]);
            self.confirmed_len = 0;
        } else {
            let overflow = self.samples.len().saturating_add(chunk.len()).saturating_sub(max_samples);
            if overflow > 0 {
                self.samples.drain(..overflow);
                self.base_sample = self.base_sample.saturating_add(overflow as u64);
                self.confirmed_len = self.confirmed_len.saturating_sub(overflow);
                // Keep the newest mark at or before `base_sample` as the beat active at window start.
                while self.beat_marks.len() >= 2 && self.beat_marks[1].0 <= self.base_sample {
                    self.beat_marks.pop_front();
                }
            }
            let chunk_start = self.base_sample.saturating_add(self.samples.len() as u64);
            self.samples.extend(chunk);
            if let Some(b) = beat {
                if self.beat_marks.back().is_none_or(|(_, prev)| (*prev - b).abs() > 1e-6) {
                    self.beat_marks.push_back((chunk_start, b));
                }
            }
        }
        if let Some(b) = beat.filter(|_| self.beat_marks.is_empty()) {
            self.beat_marks.push_back((self.base_sample, b));
        }
        if !self.is_mix {
            if let Some(s) = section {
                self.section = Some(s.to_owned());
            }
        }
        if let Some(bpb) = beats_per_bar {
            self.beats_per_bar = Some(bpb);
        }
        self.captured_at = now;
        self.muted_tracks = muted_tracks.to_vec();
    }

    fn confirm_all(&mut self) {
        self.confirmed_len = self.samples.len();
    }

    /// Drops the unconfirmed tail captured between the previous `TrackState`
    /// poll and a solo/mute change so audio from the new state never bleeds in.
    fn truncate_to_confirmed(&mut self) {
        if self.confirmed_len < self.samples.len() {
            self.samples.truncate(self.confirmed_len);
            let end_offset = self.base_sample.saturating_add(self.samples.len() as u64);
            while self.beat_marks.back().is_some_and(|(off, _)| *off >= end_offset) {
                self.beat_marks.pop_back();
            }
        }
    }

    fn beat_range(&self) -> (Option<f64>, Option<f64>) {
        if self.beat_marks.is_empty() {
            return (None, None);
        }
        let mut min_b = f64::INFINITY;
        let mut max_b = f64::NEG_INFINITY;
        for &(_, b) in &self.beat_marks {
            if b < min_b {
                min_b = b;
            }
            if b > max_b {
                max_b = b;
            }
        }
        // `/live/song/get/beat` reports integer beat floor, so beat `k` spans `[k, k+1)`.
        (Some(min_b), Some(max_b + 1.0))
    }

    fn duration_seconds(&self) -> f64 {
        if self.rate == 0 || self.channels == 0 {
            return 0.0;
        }
        (self.samples.len() / self.channels) as f64 / f64::from(self.rate)
    }

    fn to_snapshot(&self) -> Option<LiveSnapshot> {
        if self.duration_seconds() < MIN_SNAPSHOT_SECONDS
            || !self.samples.iter().any(|s| s.abs() > SIGNAL_THRESHOLD)
        {
            return None;
        }
        let (start_beat, end_beat) = self.beat_range();
        Some(LiveSnapshot {
            label: self.label.clone(),
            is_mix: self.is_mix,
            section: self.section.clone(),
            start_beat,
            end_beat,
            beats_per_bar: self.beats_per_bar,
            rate: self.rate,
            channels: self.channels,
            samples: self.samples.iter().copied().collect(),
            captured_at: self.captured_at,
            muted_tracks: self.muted_tracks.clone(),
        })
    }
}

/// Holds audio from a newly started playback take until a fresh post-start
/// `TrackState` poll confirms which track (if any) is soloed. Prevents
/// stop → solo → immediate play from overwriting the previous `Mix` snapshot.
#[derive(Debug, Clone)]
struct PendingTake {
    play_started_at: Instant,
    rate: u32,
    channels: usize,
    samples: Vec<f32>,
    beat_marks: Vec<(u64, f64)>,
    section: Option<String>,
    beats_per_bar: Option<f64>,
    captured_at: Instant,
}

impl PendingTake {
    fn new(
        play_started_at: Instant,
        rate: u32,
        channels: usize,
        section: Option<String>,
        beats_per_bar: Option<f64>,
        now: Instant,
    ) -> Self {
        PendingTake {
            play_started_at,
            rate,
            channels,
            samples: Vec::new(),
            beat_marks: Vec::new(),
            section,
            beats_per_bar,
            captured_at: now,
        }
    }

    fn push(&mut self, rate: u32, channels: usize, chunk: &[f32], beat: Option<f64>, section: Option<&str>, beats_per_bar: Option<f64>, now: Instant) {
        let section_changed = beat.is_some()
            && self.section.is_some()
            && self.section.as_deref() != section;
        if self.rate != rate || self.channels != channels || section_changed {
            self.rate = rate;
            self.channels = channels;
            self.samples.clear();
            self.beat_marks.clear();
            if section_changed {
                self.section = section.map(str::to_owned);
            }
        }
        let max_samples = (rate as usize).saturating_mul(channels).saturating_mul(MAX_SNAPSHOT_SECONDS);
        if max_samples == 0 {
            return;
        }
        let offset = self.samples.len() as u64;
        if self.samples.len().saturating_add(chunk.len()) <= max_samples {
            self.samples.extend_from_slice(chunk);
            if let Some(b) = beat {
                if self.beat_marks.last().is_none_or(|(_, prev)| (*prev - b).abs() > 1e-6) {
                    self.beat_marks.push((offset, b));
                }
            }
        }
        if beat.is_some() {
            self.section = section.map(str::to_owned);
        } else if let Some(s) = section {
            self.section = Some(s.to_owned());
        }
        if let Some(bpb) = beats_per_bar {
            self.beats_per_bar = Some(bpb);
        }
        self.captured_at = now;
    }
}

/// Stores up to `MAX_MIX_SLOTS` section-tagged mix captures and up to
/// `MAX_SOLO_SLOTS` recent soloed track captures in memory, plus active-signal
/// and permission-denial heuristics.
pub struct LiveAudioStore {
    mixes: Vec<Slot>,
    solos: Vec<Slot>,
    pending: Option<PendingTake>,
    last_nonzero_at: Option<Instant>,
    seen_any_nonzero: bool,
    playing_zero_since: Option<Instant>,
    playing_zero_samples: u64,
    last_playing: bool,
    last_target_key: Option<String>,
    last_track_state_at: Option<Instant>,
    last_solo_sig: Option<(Vec<String>, Vec<String>)>,
}

impl Default for LiveAudioStore {
    fn default() -> Self {
        Self::new()
    }
}

impl LiveAudioStore {
    pub fn new() -> Self {
        LiveAudioStore {
            mixes: Vec::new(),
            solos: Vec::new(),
            pending: None,
            last_nonzero_at: None,
            seen_any_nonzero: false,
            playing_zero_since: None,
            playing_zero_samples: 0,
            last_playing: false,
            last_target_key: None,
            last_track_state_at: None,
            last_solo_sig: None,
        }
    }

    pub fn clear(&mut self) {
        self.mixes.clear();
        self.solos.clear();
        self.pending = None;
        self.last_nonzero_at = None;
        self.last_playing = false;
        self.last_target_key = None;
        self.last_track_state_at = None;
        self.last_solo_sig = None;
    }

    pub fn reset_permission_probe(&mut self) {
        self.seen_any_nonzero = false;
        self.playing_zero_since = None;
        self.playing_zero_samples = 0;
    }

    fn slot_mut_by_key(&mut self, key: &str) -> Option<&mut Slot> {
        if let Some(sec) = key.strip_prefix("mix:section:") {
            self.mixes.iter_mut().find(|s| s.section.as_deref() == Some(sec))
        } else if key == "mix" {
            self.mixes.iter_mut().find(|s| s.section.is_none())
        } else if let Some(label) = key.strip_prefix("solo:") {
            self.solos.iter_mut().find(|s| s.label == label)
        } else {
            None
        }
    }

    fn prune_empty_slot(&mut self, key: &str) {
        if let Some(sec) = key.strip_prefix("mix:section:") {
            self.mixes.retain(|s| s.section.as_deref() != Some(sec) || !s.samples.is_empty());
        } else if key == "mix" {
            self.mixes.retain(|s| s.section.is_some() || !s.samples.is_empty());
        } else if let Some(label) = key.strip_prefix("solo:") {
            self.solos.retain(|s| s.label != label || !s.samples.is_empty());
        }
    }

    fn target_for(ctx: &CaptureContext, section_override: Option<&str>) -> (bool, String, Option<String>, String) {
        if ctx.solo_tracks.is_empty() {
            let section = section_override
                .map(str::to_owned)
                .or_else(|| ctx.is_playing.then(|| ctx.section.clone()).flatten());
            match section {
                Some(sec) => {
                    let key = format!("mix:section:{sec}");
                    (true, sec.clone(), Some(sec), key)
                }
                None => (true, "Mix".to_string(), None, "mix".to_string()),
            }
        } else {
            let label = ctx.solo_tracks.join(" + ");
            let section = section_override
                .map(str::to_owned)
                .or_else(|| ctx.is_playing.then(|| ctx.section.clone()).flatten());
            let key = format!("solo:{label}");
            (false, label, section, key)
        }
    }

    #[allow(clippy::too_many_arguments)]
    fn write_to_slot(
        &mut self,
        is_mix: bool,
        label: String,
        section: Option<String>,
        target_key: String,
        rate: u32,
        channels: usize,
        chunk: &[f32],
        now: Instant,
        muted_tracks: &[String],
        beat: Option<f64>,
        beats_per_bar: Option<f64>,
        fresh_take: bool,
        confirm_now: bool,
    ) {
        if is_mix {
            let existing = self.mixes.iter_mut().find(|s| s.section == section);
            if let Some(slot) = existing {
                slot.append(rate, channels, chunk, now, muted_tracks, beat, section.as_deref(), beats_per_bar, fresh_take);
                if confirm_now {
                    slot.confirm_all();
                }
            } else {
                let mut slot = Slot::new(label, true, section.clone(), beats_per_bar, rate, channels, now, muted_tracks.to_vec());
                slot.append(rate, channels, chunk, now, muted_tracks, beat, section.as_deref(), beats_per_bar, false);
                if confirm_now {
                    slot.confirm_all();
                }
                self.mixes.push(slot);
                if self.mixes.len() > MAX_MIX_SLOTS {
                    if let Some((oldest_idx, _)) = self
                        .mixes
                        .iter()
                        .enumerate()
                        .min_by_key(|(_, s)| s.captured_at)
                    {
                        self.mixes.remove(oldest_idx);
                    }
                }
            }
        } else if let Some(slot) = self.solos.iter_mut().find(|s| s.label == label) {
            slot.append(rate, channels, chunk, now, muted_tracks, beat, section.as_deref(), beats_per_bar, fresh_take);
            if confirm_now {
                slot.confirm_all();
            }
        } else {
            let mut slot = Slot::new(label, false, section.clone(), beats_per_bar, rate, channels, now, muted_tracks.to_vec());
            slot.append(rate, channels, chunk, now, muted_tracks, beat, section.as_deref(), beats_per_bar, false);
            if confirm_now {
                slot.confirm_all();
            }
            self.solos.push(slot);
            if self.solos.len() > MAX_SOLO_SLOTS {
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
        self.last_target_key = Some(target_key);
    }

    fn commit_pending(&mut self, pending: PendingTake, ctx: &CaptureContext, confirmed: bool) {
        if pending.samples.is_empty() {
            return;
        }
        let (is_mix, label, section, target_key) = Self::target_for(ctx, pending.section.as_deref());
        self.write_to_slot(
            is_mix,
            label,
            section,
            target_key.clone(),
            pending.rate,
            pending.channels,
            &pending.samples,
            pending.captured_at,
            &ctx.muted_tracks,
            None,
            pending.beats_per_bar.or(ctx.beats_per_bar),
            true,
            confirmed,
        );
        if let Some(slot) = self.slot_mut_by_key(&target_key) {
            slot.beat_marks = pending.beat_marks.into();
        }
    }

    /// If Live just stopped and a reverb/delay tail arrives within `NEW_TAKE_GAP`
    /// while no track is soloed, keep routing it to the active section slot instead
    /// of spawning a phantom section-less `"Mix"` capture.
    fn recent_mix_section_for_tail(&self, now: Instant) -> Option<String> {
        let sec = self.last_target_key.as_deref()?.strip_prefix("mix:section:")?;
        let slot = self.mixes.iter().find(|s| s.section.as_deref() == Some(sec))?;
        (now.saturating_duration_since(slot.captured_at) < NEW_TAKE_GAP).then(|| sec.to_owned())
    }

    /// Ingests a drained chunk of interleaved PCM samples under `ctx`.
    pub fn push_chunk(&mut self, rate: u32, channels: usize, chunk: &[f32], ctx: &CaptureContext, now: Instant) {
        let cur_sig = (ctx.solo_tracks.clone(), ctx.muted_tracks.clone());

        // 1. Check whether a staged post-start take now has a confirmed TrackState poll
        // (or exceeded its wait bound), even if playback already stopped or `chunk` is empty.
        let mut committed_pending = false;
        let mut committed_confirmed = false;
        if let Some(pending) = self.pending.as_ref() {
            let confirmed = ctx.track_state_at.is_some_and(|ts| ts >= pending.play_started_at);
            let timed_out = now.saturating_duration_since(pending.play_started_at) >= PENDING_MAX_WAIT;
            if confirmed || timed_out {
                let take = self.pending.take().unwrap();
                if confirmed {
                    if self.last_solo_sig.as_ref().is_some_and(|prev| prev != &cur_sig) {
                        if let Some(prev_key) = self.last_target_key.clone() {
                            if let Some(slot) = self.slot_mut_by_key(&prev_key) {
                                slot.truncate_to_confirmed();
                            }
                            self.prune_empty_slot(&prev_key);
                        }
                    }
                    self.commit_pending(take, ctx, true);
                    if let Some(ts_at) = ctx.track_state_at {
                        self.last_track_state_at = Some(ts_at);
                        self.last_solo_sig = Some(cur_sig.clone());
                    }
                    committed_confirmed = true;
                } else {
                    // Timeout fallback: commit unconfirmed (`confirmed_len = 0`) and keep
                    // `last_solo_sig` intact so a delayed poll can still confirm or prune it.
                    self.commit_pending(take, ctx, false);
                }
                committed_pending = true;
            }
        }

        // 2. Track mid-playback solo/mute confirmations and trim unconfirmed bleed on transitions.
        let mut sig_changed_now = false;
        if !committed_pending {
            if let Some(ts_at) = ctx.track_state_at {
                if self.last_track_state_at.is_none_or(|prev| ts_at > prev) {
                    let changed = self.last_solo_sig.as_ref().is_some_and(|prev| prev != &cur_sig);
                    if let Some(prev_key) = self.last_target_key.clone() {
                        if changed {
                            if let Some(slot) = self.slot_mut_by_key(&prev_key) {
                                slot.truncate_to_confirmed();
                            }
                            self.prune_empty_slot(&prev_key);
                            sig_changed_now = true;
                        } else if self.pending.is_none() {
                            if let Some(slot) = self.slot_mut_by_key(&prev_key) {
                                slot.confirm_all();
                            }
                        }
                    }
                    self.last_track_state_at = Some(ts_at);
                    self.last_solo_sig = Some(cur_sig);
                }
            }
        }

        if rate == 0 || channels == 0 || chunk.is_empty() {
            if !ctx.is_playing {
                self.last_playing = false;
                self.playing_zero_since = None;
            }
            return;
        }

        let peak = chunk.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        let has_signal = peak > SIGNAL_THRESHOLD;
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

        let play_just_started = !self.last_playing && ctx.is_playing;
        self.last_playing = ctx.is_playing;

        let beat = ctx.is_playing.then_some(ctx.beat).flatten();
        let section = ctx.is_playing.then(|| ctx.section.as_deref()).flatten();
        let bpb = ctx.is_playing.then_some(ctx.beats_per_bar).flatten();

        // 3. If playback just started and the OSC mirror's TrackState poll predates
        // play start, stage into `pending` so a stop → solo → immediate play never
        // overwrites the previous confirmed Mix snapshot.
        if play_just_started && ctx.track_state_at.is_some_and(|ts| ts < now) {
            let mut take = PendingTake::new(now, rate, channels, section.map(str::to_owned), bpb, now);
            take.push(rate, channels, chunk, beat, section, bpb, now);
            self.pending = Some(take);
            return;
        }

        if let Some(pending) = self.pending.as_mut() {
            if ctx.is_playing || now.saturating_duration_since(pending.captured_at) < NEW_TAKE_GAP {
                pending.push(rate, channels, chunk, beat, section, bpb, now);
                return;
            }
        }

        let tail_section = if !ctx.is_playing && ctx.solo_tracks.is_empty() {
            self.recent_mix_section_for_tail(now)
        } else {
            None
        };
        let (is_mix, label, slot_section, target_key) = Self::target_for(ctx, tail_section.as_deref());
        let fresh_take = (play_just_started && !committed_pending)
            || sig_changed_now
            || self.last_target_key.as_deref() != Some(target_key.as_str());
        let confirm_now = ctx.track_state_at.is_none() || sig_changed_now || committed_confirmed;
        self.write_to_slot(
            is_mix,
            label,
            slot_section,
            target_key,
            rate,
            channels,
            chunk,
            now,
            &ctx.muted_tracks,
            beat,
            bpb,
            fresh_take,
            confirm_now,
        );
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

    /// Whether the current tap has ever delivered a non-zero audio sample.
    /// Used on retry to drop a tap that has only seen silence (even if Live's
    /// transport was stopped before granting System Audio Recording).
    pub fn seen_any_nonzero(&self) -> bool {
        self.seen_any_nonzero
    }

    pub fn mix_snapshots(&self) -> Vec<LiveSnapshot> {
        let mut out: Vec<LiveSnapshot> = self.mixes.iter().filter_map(Slot::to_snapshot).collect();
        out.sort_by(|a, b| b.captured_at.cmp(&a.captured_at));
        out
    }

    pub fn solo_snapshots(&self) -> Vec<LiveSnapshot> {
        let mut out: Vec<LiveSnapshot> = self.solos.iter().filter_map(Slot::to_snapshot).collect();
        out.sort_by(|a, b| b.captured_at.cmp(&a.captured_at));
        out
    }

    pub fn capture_labels(&self) -> (Vec<String>, usize, bool) {
        let mixes = self.mix_snapshots();
        let has_mix_bars = mixes.first().is_some_and(|mix| mix.bar_range().is_some());
        let mut out = Vec::new();
        for m in mixes {
            match &m.section {
                Some(sec) => out.push(format!("Mix ({sec})")),
                None => out.push("Mix".to_string()),
            }
        }
        let mix_count = out.len();
        for s in self.solo_snapshots() {
            out.push(s.label);
        }
        (out, mix_count, has_mix_bars)
    }

    /// Test/eval helper: inserts a ready snapshot directly.
    #[cfg(any(test, feature = "evals"))]
    pub fn insert_snapshot(&mut self, snap: LiveSnapshot) {
        let mut slot = Slot::new(
            snap.label,
            snap.is_mix,
            snap.section,
            snap.beats_per_bar,
            snap.rate,
            snap.channels,
            snap.captured_at,
            snap.muted_tracks,
        );
        slot.samples = snap.samples.into();
        slot.confirmed_len = slot.samples.len();
        if let Some(sb) = snap.start_beat {
            slot.beat_marks.push_back((0, sb));
            if let Some(eb) = snap.end_beat {
                let last_beat = (eb - 1.0).max(sb);
                if (last_beat - sb).abs() > 1e-6 {
                    slot.beat_marks.push_back((slot.samples.len() as u64, last_beat));
                }
            }
        }
        if slot.is_mix {
            self.mixes.retain(|m| m.section != slot.section);
            self.mixes.push(slot);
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

    fn ctx_playing(solo: &[&str]) -> CaptureContext {
        CaptureContext {
            is_playing: true,
            solo_tracks: solo.iter().map(|s| (*s).to_string()).collect(),
            ..CaptureContext::default()
        }
    }

    #[test]
    fn silent_playback_never_becomes_a_capture_even_after_stop_or_rollover() {
        let mut store = LiveAudioStore::new();
        let t = Instant::now();
        let zeros = vec![0.0; 48_000];
        for i in 0..=4 {
            let now = t + Duration::from_millis(i * 500);
            store.push_chunk(48_000, 2, &zeros, &ctx_playing(&[]), now);
            assert!(store.capture_labels().0.is_empty());
            assert_eq!(store.permission_needed(now), i >= 3);
        }
        let stop = t + Duration::from_secs(3);
        store.push_chunk(48_000, 2, &[], &CaptureContext::default(), stop);
        assert!(!store.permission_needed(stop));
        assert!(store.mix_snapshots().is_empty());
        store.push_chunk(48_000, 2, &tone(48_000, 0.5, 0.2), &ctx_playing(&[]), stop);
        assert_eq!(store.mix_snapshots().len(), 1);
        let silent_window = vec![0.0; 48_000 * 2 * MAX_SNAPSHOT_SECONDS];
        store.push_chunk(48_000, 2, &silent_window, &ctx_playing(&[]), stop);
        assert!(store.mix_snapshots().is_empty());
    }

    #[test]
    fn a_stopped_audition_is_audible_but_has_no_bars_to_match() {
        let mut store = LiveAudioStore::new();
        let now = Instant::now();
        let audio = tone(48_000, 0.5, 0.2);
        let mut ctx = CaptureContext {
            is_playing: true, beat: Some(64.0), beats_per_bar: Some(4.0),
            section: Some("Drop".into()), ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &audio, &ctx, now);
        assert!(store.capture_labels().2);
        ctx.is_playing = false;
        store.push_chunk(48_000, 2, &audio, &ctx, now + Duration::from_secs(3));
        let (labels, count, has_bars) = store.capture_labels();
        assert_eq!(labels, vec!["Mix", "Mix (Drop)"]);
        assert_eq!(count, 2);
        assert!(!has_bars, "an older section cannot supply bars for the latest take");
    }

    #[test]
    fn a_solo_track_named_mix_does_not_enable_mix_comparisons() {
        let mut store = LiveAudioStore::new();
        store.push_chunk(48_000, 2, &tone(48_000, 0.5, 0.2), &ctx_playing(&["Mix"]), Instant::now());
        let (labels, mix_count, has_bars) = store.capture_labels();
        assert!(!has_bars);
        assert_eq!(labels, vec!["Mix"]);
        assert_eq!(mix_count, 0);
    }

    #[test]
    fn store_separates_mix_and_solo_takes_and_overwrites_stale_preset() {
        let mut store = LiveAudioStore::new();
        let t0 = Instant::now();
        let bass_old = tone(48_000, 0.5, 0.2);
        let drums = tone(48_000, 0.5, 0.4);
        let bass_new = tone(48_000, 0.5, 0.8);
        let mix = tone(48_000, 0.5, 0.5);

        store.push_chunk(48_000, 2, &bass_old, &ctx_playing(&["Bass"]), t0);
        store.push_chunk(48_000, 2, &drums, &ctx_playing(&["Drums"]), t0 + Duration::from_millis(600));
        // Replay Bass after switching away -> must start a fresh take, not append onto bass_old.
        store.push_chunk(48_000, 2, &bass_new, &ctx_playing(&["Bass"]), t0 + Duration::from_millis(1200));
        store.push_chunk(48_000, 2, &mix, &ctx_playing(&[]), t0 + Duration::from_millis(1800));

        let (labels, mix_count, has_bars) = store.capture_labels();
        assert!(!has_bars);
        assert_eq!(mix_count, 1);
        assert_eq!(labels, vec!["Mix", "Bass", "Drums"]);
        let bass = store.solo_snapshots().into_iter().find(|s| s.label == "Bass").unwrap();
        assert_eq!(bass.samples.len(), bass_new.len(), "fresh solo take replaced old preset");
        let peak = bass.samples.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(peak > 0.75, "expected new louder take, got {peak}");
    }

    #[test]
    fn store_keeps_separate_mix_slots_per_section_and_tracks_bar_ranges() {
        let mut store = LiveAudioStore::new();
        let t0 = Instant::now();
        let intro_a = tone(48_000, 0.4, 0.2);
        let intro_b = tone(48_000, 0.4, 0.2);
        let drop_a = tone(48_000, 0.5, 0.7);
        let drop_b = tone(48_000, 0.5, 0.7);

        store.push_chunk(
            48_000,
            2,
            &intro_a,
            &CaptureContext {
                is_playing: true,
                beat: Some(0.0),
                section: Some("Intro".into()),
                beats_per_bar: Some(4.0),
                ..CaptureContext::default()
            },
            t0,
        );
        store.push_chunk(
            48_000,
            2,
            &intro_b,
            &CaptureContext {
                is_playing: true,
                beat: Some(7.0),
                section: Some("Intro".into()),
                beats_per_bar: Some(4.0),
                ..CaptureContext::default()
            },
            t0 + Duration::from_millis(400),
        );
        store.push_chunk(
            48_000,
            2,
            &drop_a,
            &CaptureContext {
                is_playing: true,
                beat: Some(64.0),
                section: Some("Drop".into()),
                beats_per_bar: Some(4.0),
                ..CaptureContext::default()
            },
            t0 + Duration::from_millis(800),
        );
        store.push_chunk(
            48_000,
            2,
            &drop_b,
            &CaptureContext {
                is_playing: true,
                beat: Some(71.0),
                section: Some("Drop".into()),
                beats_per_bar: Some(4.0),
                ..CaptureContext::default()
            },
            t0 + Duration::from_millis(1200),
        );

        let (labels, _, has_bars) = store.capture_labels();
        assert_eq!(labels, vec!["Mix (Drop)", "Mix (Intro)"]);
        assert!(has_bars);
        let mixes = store.mix_snapshots();
        assert_eq!(mixes.len(), 2);
        let drop_snap = mixes.iter().find(|m| m.section.as_deref() == Some("Drop")).unwrap();
        let intro_snap = mixes.iter().find(|m| m.section.as_deref() == Some("Intro")).unwrap();
        assert_eq!((intro_snap.start_beat, intro_snap.end_beat), (Some(0.0), Some(8.0)));
        assert_eq!((drop_snap.start_beat, drop_snap.end_beat), (Some(64.0), Some(72.0)));
    }

    #[test]
    fn mid_playback_solo_toggle_trims_unconfirmed_bleed_from_previous_slot() {
        let mut store = LiveAudioStore::new();
        let t0 = Instant::now();
        let mix_chunk = tone(48_000, 0.5, 0.25);
        let bleed_bass = tone(48_000, 0.5, 0.9);
        let clean_bass = tone(48_000, 0.5, 0.9);

        // Poll 0 confirms Mix at t0.
        let mix_poll0 = CaptureContext {
            is_playing: true,
            track_state_at: Some(t0),
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &mix_chunk, &mix_poll0, t0);
        // Poll 1 at t0 + 1s confirms Mix still active -> locks in confirmed_len.
        let mix_poll1 = CaptureContext {
            is_playing: true,
            track_state_at: Some(t0 + Duration::from_secs(1)),
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &mix_chunk, &mix_poll1, t0 + Duration::from_secs(1));

        // Producer clicks Solo on Bass at t0 + 1.2s; mirror hasn't polled yet (still mix_poll1).
        store.push_chunk(48_000, 2, &bleed_bass, &mix_poll1, t0 + Duration::from_millis(1500));

        // Poll 2 arrives at t0 + 2s reporting solo = ["Bass"].
        let bass_poll2 = CaptureContext {
            is_playing: true,
            solo_tracks: vec!["Bass".into()],
            track_state_at: Some(t0 + Duration::from_secs(2)),
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &clean_bass, &bass_poll2, t0 + Duration::from_secs(2));

        // Mix snapshot must have trimmed the 0.9-amplitude bass bleed back to the confirmed 0.25 mix.
        let mix_snap = store.mix_snapshots().into_iter().next().expect("mix preserved");
        let mix_peak = mix_snap.samples.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(mix_peak < 0.3, "expected bass bleed trimmed from Mix, got peak {mix_peak}");

        let bass_snap = store.solo_snapshots().into_iter().next().expect("bass captured");
        let bass_peak = bass_snap.samples.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(bass_peak > 0.85, "expected clean bass take, got peak {bass_peak}");
    }

    #[test]
    fn stop_solo_immediate_play_preserves_previous_mix_and_routes_staged_take_to_solo() {
        let mut store = LiveAudioStore::new();
        let t0 = Instant::now();
        let mix_audio = tone(48_000, 0.6, 0.3);
        let bass_audio = tone(48_000, 0.6, 0.85);

        // 1. Confirmed Mix playback.
        let mix_ctx = CaptureContext {
            is_playing: true,
            track_state_at: Some(t0),
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &mix_audio, &mix_ctx, t0);
        store.push_chunk(
            48_000,
            2,
            &[],
            &CaptureContext {
                is_playing: false,
                track_state_at: Some(t0 + Duration::from_millis(600)),
                ..CaptureContext::default()
            },
            t0 + Duration::from_millis(700),
        );

        // 2. While stopped, producer clicks Solo on Bass and hits Play at t0 + 1.0s
        // BEFORE the next TrackState poll (mirror still reports solo=[] from t0 + 600ms).
        let stale_mix_ctx = CaptureContext {
            is_playing: true,
            track_state_at: Some(t0 + Duration::from_millis(600)),
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &bass_audio, &stale_mix_ctx, t0 + Duration::from_secs(1));

        // 3. Fresh TrackState poll lands at t0 + 1.6s showing solo=["Bass"] (even if stopped now).
        let fresh_bass_ctx = CaptureContext {
            is_playing: false,
            solo_tracks: vec!["Bass".into()],
            track_state_at: Some(t0 + Duration::from_millis(1600)),
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &[], &fresh_bass_ctx, t0 + Duration::from_millis(1650));

        // Both Mix (original 0.3 peak) and Bass (staged 0.85 peak) must exist cleanly!
        let mix_snap = store.mix_snapshots().into_iter().next().expect("previous Mix must survive");
        let mix_peak = mix_snap.samples.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!((mix_peak - 0.3).abs() < 0.02, "Mix was overwritten: peak {mix_peak}");

        let bass_snap = store.solo_snapshots().into_iter().next().expect("staged Bass must commit");
        assert_eq!(bass_snap.label, "Bass");
        let bass_peak = bass_snap.samples.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(bass_peak > 0.8, "Bass peak {bass_peak}");
    }

    #[test]
    fn stopped_midi_audition_does_not_attach_stale_section_or_beats() {
        let mut store = LiveAudioStore::new();
        let t0 = Instant::now();
        let note = tone(48_000, 0.5, 0.4);
        store.push_chunk(
            48_000,
            2,
            &note,
            &CaptureContext {
                is_playing: false,
                solo_tracks: vec!["Synth".into()],
                beat: Some(64.0),
                section: Some("Drop".into()),
                beats_per_bar: Some(4.0),
                ..CaptureContext::default()
            },
            t0,
        );
        let snap = store.solo_snapshots().into_iter().next().expect("audition captured");
        assert_eq!(snap.section, None);
        assert_eq!((snap.start_beat, snap.end_beat), (None, None));
    }

    #[test]
    fn reverb_tail_after_stop_stays_in_section_slot_instead_of_spawning_plain_mix() {
        let mut store = LiveAudioStore::new();
        let t0 = Instant::now();
        let drop_audio = tone(48_000, 0.5, 0.7);
        let tail = tone(48_000, 0.5, 0.05);

        store.push_chunk(
            48_000,
            2,
            &drop_audio,
            &CaptureContext {
                is_playing: true,
                beat: Some(64.0),
                section: Some("Drop".into()),
                beats_per_bar: Some(4.0),
                ..CaptureContext::default()
            },
            t0,
        );
        // Live stops, reverb tail continues for 500 ms (within NEW_TAKE_GAP).
        store.push_chunk(
            48_000,
            2,
            &tail,
            &CaptureContext {
                is_playing: false,
                ..CaptureContext::default()
            },
            t0 + Duration::from_millis(500),
        );

        assert_eq!(store.capture_labels().0, vec!["Mix (Drop)"]);
        let mixes = store.mix_snapshots();
        assert_eq!(mixes.len(), 1);
        assert_eq!(mixes[0].section.as_deref(), Some("Drop"));
        assert_eq!((mixes[0].start_beat, mixes[0].end_beat), (Some(64.0), Some(65.0)));
    }

    #[test]
    fn pending_commit_still_trims_unconfirmed_bleed_and_boundary_beat_mark_on_previous_slot() {
        let mut store = LiveAudioStore::new();
        let t0 = Instant::now();
        let mix_ok = tone(48_000, 0.5, 0.25);
        let bleed_bass = tone(48_000, 0.4, 0.9);
        let new_bass = tone(48_000, 0.5, 0.85);

        // Confirmed Mix at beat 64.
        let poll0 = CaptureContext {
            is_playing: true,
            beat: Some(64.0),
            section: Some("Drop".into()),
            beats_per_bar: Some(4.0),
            track_state_at: Some(t0),
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &mix_ok, &poll0, t0);
        let poll1 = CaptureContext {
            track_state_at: Some(t0 + Duration::from_millis(500)),
            ..poll0.clone()
        };
        store.push_chunk(48_000, 2, &[], &poll1, t0 + Duration::from_millis(500));

        // Producer solos Bass at T+600ms (beat 65), then quickly stops at T+700ms and hits Play at T+800ms.
        let stale_bleed = CaptureContext {
            beat: Some(65.0),
            ..poll1.clone()
        };
        store.push_chunk(48_000, 2, &bleed_bass, &stale_bleed, t0 + Duration::from_millis(600));
        store.push_chunk(
            48_000,
            2,
            &[],
            &CaptureContext { is_playing: false, track_state_at: poll1.track_state_at, ..CaptureContext::default() },
            t0 + Duration::from_millis(700),
        );
        // Immediate Play enters PendingTake before next TrackState poll.
        store.push_chunk(48_000, 2, &new_bass, &poll1, t0 + Duration::from_millis(800));

        // Next TrackState poll at T+1200ms confirms solo=["Bass"].
        let poll2 = CaptureContext {
            is_playing: true,
            solo_tracks: vec!["Bass".into()],
            beat: Some(64.0),
            section: Some("Drop".into()),
            beats_per_bar: Some(4.0),
            track_state_at: Some(t0 + Duration::from_millis(1200)),
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &[], &poll2, t0 + Duration::from_millis(1200));

        let mix_snap = store.mix_snapshots().into_iter().next().expect("mix survived");
        let mix_peak = mix_snap.samples.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(mix_peak < 0.3, "pending commit must trim previous Mix bleed: peak {mix_peak}");
        // Boundary beat mark (65) on the trimmed bleed chunk must also be dropped.
        assert_eq!((mix_snap.start_beat, mix_snap.end_beat), (Some(64.0), Some(65.0)));

        let bass_snap = store.solo_snapshots().into_iter().next().expect("bass committed");
        assert_eq!(bass_snap.label, "Bass");
    }

    #[test]
    fn mute_only_change_starts_fresh_take_instead_of_splicing_mute_states() {
        let mut store = LiveAudioStore::new();
        let t0 = Instant::now();
        let unmuted = tone(48_000, 0.5, 0.8);
        let muted = tone(48_000, 0.5, 0.25);

        let poll0 = CaptureContext {
            is_playing: true,
            track_state_at: Some(t0),
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &unmuted, &poll0, t0);
        let poll1 = CaptureContext {
            track_state_at: Some(t0 + Duration::from_millis(500)),
            ..poll0
        };
        store.push_chunk(48_000, 2, &[], &poll1, t0 + Duration::from_millis(500));

        // Track "Lead" is muted mid-playback -> TrackState poll reports muted_tracks=["Lead"].
        let poll2 = CaptureContext {
            is_playing: true,
            muted_tracks: vec!["Lead".into()],
            track_state_at: Some(t0 + Duration::from_secs(1)),
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &muted, &poll2, t0 + Duration::from_secs(1));

        let mix = store.mix_snapshots().into_iter().next().expect("mix captured");
        assert_eq!(mix.muted_tracks, vec!["Lead"]);
        let peak = mix.samples.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(peak < 0.3, "pre-mute audio spliced into muted take: peak {peak}");
    }

    #[test]
    fn timed_out_pending_take_stays_unconfirmed_until_delayed_poll_arrives() {
        let mut store = LiveAudioStore::new();
        let t0 = Instant::now();
        let bass = tone(48_000, 0.5, 0.85);
        let stale_ts = Some(t0);

        // Start playback with stale TrackState timestamp -> enters PendingTake.
        let stale_ctx = CaptureContext {
            is_playing: true,
            track_state_at: stale_ts,
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &bass, &stale_ctx, t0 + Duration::from_millis(500));

        // 3 s pass without a TrackState poll -> times out and commits unconfirmed into Mix.
        store.push_chunk(48_000, 2, &bass, &stale_ctx, t0 + Duration::from_millis(3100));
        assert_eq!(store.mix_snapshots().len(), 1);

        // Delayed poll arrives reporting Bass was actually soloed -> unconfirmed Mix is pruned!
        let delayed_poll = CaptureContext {
            is_playing: true,
            solo_tracks: vec!["Bass".into()],
            track_state_at: Some(t0 + Duration::from_millis(3500)),
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &bass, &delayed_poll, t0 + Duration::from_millis(3500));

        assert!(store.mix_snapshots().is_empty(), "timed-out unconfirmed Mix should be pruned");
        assert_eq!(store.solo_snapshots().len(), 1);
    }

    #[test]
    fn pending_take_clears_section_when_beat_jumps_before_first_locator() {
        let mut store = LiveAudioStore::new();
        let t0 = Instant::now();
        let drop_chunk = tone(48_000, 0.4, 0.8);
        let pre_locator_chunk = tone(48_000, 0.5, 0.25);

        let start_drop = CaptureContext {
            is_playing: true,
            beat: Some(64.0),
            section: Some("Drop".into()),
            beats_per_bar: Some(4.0),
            track_state_at: Some(t0),
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &drop_chunk, &start_drop, t0 + Duration::from_millis(200));

        // Playhead jumps to beat 0 (before first locator -> section = None) while still pending.
        let pre_locator = CaptureContext {
            is_playing: true,
            beat: Some(0.0),
            section: None,
            beats_per_bar: Some(4.0),
            track_state_at: Some(t0),
            ..CaptureContext::default()
        };
        store.push_chunk(48_000, 2, &pre_locator_chunk, &pre_locator, t0 + Duration::from_millis(700));

        // Poll confirms Mix.
        let confirmed = CaptureContext {
            track_state_at: Some(t0 + Duration::from_secs(1)),
            ..pre_locator
        };
        store.push_chunk(48_000, 2, &[], &confirmed, t0 + Duration::from_secs(1));

        let mix = store.mix_snapshots().into_iter().next().expect("mix committed");
        assert_eq!(mix.section, None, "pre-locator audio must not inherit Drop section");
        let peak = mix.samples.iter().fold(0.0f32, |m, &s| m.max(s.abs()));
        assert!(peak < 0.3, "old Drop samples must be cleared on section jump: peak {peak}");
    }

    #[test]
    fn exact_zero_playback_flags_permission_needed_until_signal_arrives() {
        let mut store = LiveAudioStore::new();
        let t0 = Instant::now();
        let zeros = vec![0.0f32; 20_000];
        let playing = ctx_playing(&[]);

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
