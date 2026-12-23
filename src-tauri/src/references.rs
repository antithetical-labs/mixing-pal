//! Local library of analyzed reference tracks.
//!
//! Privacy invariant: audio files stay untouched where the producer keeps them
//! and full paths are discarded immediately after import. Only compact numeric
//! DSP profiles (`overall`, `loudest_section`, `quietest_section`) and editable
//! labels persist in `<config_dir>/references/library.json`.

use crate::analysis::decode::{AnalysisError, Source, MAX_REGION_FRAMES, MAX_REGION_SECONDS};
use crate::analysis::{analyse, pitch, Stats};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

pub const REFERENCES_DIR: &str = "references";
const LIBRARY_FILE: &str = "library.json";
pub const MAX_LIBRARY_TRACKS: usize = 50;
pub const MAX_ACTIVE_PER_SET: usize = 3;
pub const NAME_MAX_CHARS: usize = 80;
pub const NOTE_MAX_CHARS: usize = 120;

const SHORT_TRACK_THRESHOLD_S: f64 = 120.0;
const SHORT_WINDOW_S: f64 = 10.0;
const LONG_WINDOW_S: f64 = 15.0;
const MIN_TRAILING_WINDOW_S: f64 = 4.0;
const QUIET_FLOOR_LUFS: f64 = -40.0;
const ANALYSIS_TIMEOUT: Duration = Duration::from_secs(20);

fn r1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

fn r2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

fn whole(x: f64) -> f64 {
    x.round()
}

fn trim_chars(s: &str, max_chars: usize) -> String {
    s.trim().chars().take(max_chars).collect()
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LowPeak {
    pub hz: f64,
    pub note: String,
    pub cents: i64,
}

impl LowPeak {
    fn from_hz(hz: f64) -> Self {
        let (note, cents) = pitch::note(hz);
        LowPeak { hz: r1(hz), note, cents }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BandShares {
    pub sub: f64,
    pub bass: f64,
    pub low_mid: f64,
    pub mid: f64,
    pub upper_mid: f64,
    pub presence: f64,
    pub air: f64,
}

impl BandShares {
    fn from_array(s: [f64; 7]) -> Self {
        BandShares {
            sub: r2(s[0]),
            bass: r2(s[1]),
            low_mid: r2(s[2]),
            mid: r2(s[3]),
            upper_mid: r2(s[4]),
            presence: r2(s[5]),
            air: r2(s[6]),
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct StereoProfile {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub correlation: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub side_to_mid_db: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub below_150_hz_correlation: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub below_150_hz_side_to_mid_db: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OverallProfile {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lufs: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rms_dbfs: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub true_peak_dbfs: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub crest_db: Option<f64>,
    pub silent_share: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub onsets_per_second: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub band_shares: Option<BandShares>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub low_peak_hz: Option<LowPeak>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub centroid_hz: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub stereo: Option<StereoProfile>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct SectionProfile {
    pub start_seconds: f64,
    pub end_seconds: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lufs: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub rms_dbfs: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub band_shares: Option<BandShares>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub low_peak_hz: Option<LowPeak>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub centroid_hz: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub below_150_hz_correlation: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub below_150_hz_side_to_mid_db: Option<f64>,
}

/// Persisted numeric DSP profile of one reference track. Never carries a path.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct ReferenceTrack {
    pub id: String,
    pub name: String,
    #[serde(default, skip_serializing_if = "String::is_empty")]
    pub note: String,
    pub seconds: f64,
    pub sample_rate: u32,
    pub channels: usize,
    pub added_at: u64,
    pub overall: OverallProfile,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub loudest_section: Option<SectionProfile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub quietest_section: Option<SectionProfile>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub dynamic_contrast_lu: Option<f64>,
}

/// Compact library entry for the References panel and the question context.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct ReferenceSummary {
    pub id: String,
    pub name: String,
    pub note: String,
    pub seconds: f64,
    pub added_at: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub lufs: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub low_peak_hz: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub low_peak_note: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub sub_share: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub side_to_mid_db: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub below_150_hz_correlation: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub dynamic_contrast_lu: Option<f64>,
}

impl ReferenceTrack {
    pub fn summary(&self) -> ReferenceSummary {
        let stereo = self.overall.stereo.as_ref();
        ReferenceSummary {
            id: self.id.clone(),
            name: self.name.clone(),
            note: self.note.clone(),
            seconds: self.seconds,
            added_at: self.added_at,
            lufs: self.overall.lufs,
            low_peak_hz: self.overall.low_peak_hz.as_ref().map(|p| p.hz),
            low_peak_note: self.overall.low_peak_hz.as_ref().map(|p| p.note.clone()),
            sub_share: self.overall.band_shares.as_ref().map(|b| b.sub),
            side_to_mid_db: stereo.and_then(|s| s.side_to_mid_db),
            below_150_hz_correlation: stereo.and_then(|s| s.below_150_hz_correlation),
            dynamic_contrast_lu: self.dynamic_contrast_lu,
        }
    }
}

/// Builds uniform analysis windows across `[0, total_frames)` so one decode
/// pass identifies both the loudest (drop/chorus) and quietest (breakdown)
/// passages without requiring manual timestamps.
fn build_windows(total_frames: u64, rate: u32) -> Vec<(u64, u64)> {
    if rate == 0 || total_frames == 0 {
        return Vec::new();
    }
    let total_s = total_frames as f64 / f64::from(rate);
    let win_s = if total_s < SHORT_TRACK_THRESHOLD_S {
        SHORT_WINDOW_S
    } else {
        LONG_WINDOW_S
    };
    let win_frames = (win_s * f64::from(rate)).round() as u64;
    let min_tail = (MIN_TRAILING_WINDOW_S * f64::from(rate)).round() as u64;
    if win_frames == 0 || total_frames < win_frames {
        return Vec::new();
    }

    let mut windows = Vec::new();
    let mut start = 0u64;
    while start < total_frames && windows.len() < 48 {
        let end = (start + win_frames).min(total_frames);
        let rem = total_frames.saturating_sub(end);
        if rem > 0 && rem < min_tail {
            // Absorb tiny trailing sliver into the final window so fade-out
            // stubs do not skew quietest-section selection.
            windows.push((start, total_frames));
            break;
        }
        windows.push((start, end));
        start = end;
    }
    windows
}

fn section_from_stats(idx: usize, range: (u64, u64), stats: &Stats) -> SectionProfile {
    let rate = f64::from(stats.rate).max(1.0);
    let stereo = stats.stereo.as_ref().ok();
    SectionProfile {
        start_seconds: r1(range.0 as f64 / rate),
        end_seconds: r1(range.1 as f64 / rate),
        lufs: stats.levels.segment_lufs.get(idx).and_then(|s| s.ok()).map(r1),
        rms_dbfs: stats.levels.segment_rms_dbfs.get(idx).and_then(|s| s.ok()).map(r1),
        band_shares: stats
            .spectrum
            .segment_band_shares
            .get(idx)
            .and_then(|s| s.ok())
            .map(BandShares::from_array),
        low_peak_hz: stats
            .spectrum
            .segment_low_peak_hz
            .get(idx)
            .and_then(|s| s.ok())
            .map(LowPeak::from_hz),
        centroid_hz: stats.spectrum.segment_centroid_hz.get(idx).and_then(|s| s.ok()).map(whole),
        below_150_hz_correlation: stereo
            .and_then(|st| st.segment_low_correlation.get(idx))
            .and_then(|s| s.ok())
            .map(r2),
        below_150_hz_side_to_mid_db: stereo
            .and_then(|st| st.segment_low_side_to_mid_db.get(idx))
            .and_then(|s| s.ok())
            .map(r1),
    }
}

fn pick_sections(windows: &[(u64, u64)], stats: &Stats) -> (Option<SectionProfile>, Option<SectionProfile>, Option<f64>) {
    if windows.len() < 2 {
        return (None, None, None);
    }
    let loudest_idx = stats
        .levels
        .segment_lufs
        .iter()
        .enumerate()
        .filter_map(|(i, s)| s.ok().filter(|v| v.is_finite()).map(|v| (i, v)))
        .max_by(|a, b| a.1.total_cmp(&b.1))
        .map(|(i, _)| i);

    let Some(hi_idx) = loudest_idx else {
        return (None, None, None);
    };
    let loudest = section_from_stats(hi_idx, windows[hi_idx], stats);

    // Exclude outer fade-in/out windows when the track has >= 4 windows so the
    // quietest section finds an actual breakdown or verse rather than silence.
    let interior_range = if windows.len() >= 4 {
        1..(windows.len() - 1)
    } else {
        0..windows.len()
    };
    let pick_quiet = |range: std::ops::Range<usize>| {
        range
            .filter(|&i| i != hi_idx)
            .filter_map(|i| {
                let l = stats.levels.segment_lufs.get(i)?.ok()?;
                (l.is_finite() && l > QUIET_FLOOR_LUFS).then_some((i, l))
            })
            .min_by(|a, b| a.1.total_cmp(&b.1))
            .map(|(i, _)| i)
    };
    let quiet_idx = pick_quiet(interior_range).or_else(|| pick_quiet(0..windows.len()));

    let quietest = quiet_idx.map(|i| section_from_stats(i, windows[i], stats));
    let contrast = match (loudest.lufs, quietest.as_ref().and_then(|q| q.lufs)) {
        (Some(hi), Some(lo)) => Some(r1((hi - lo).max(0.0))),
        _ => None,
    };
    (Some(loudest), quietest, contrast)
}

fn default_name(path: &Path) -> String {
    let stem = path
        .file_stem()
        .and_then(|s| s.to_str())
        .map(|s| trim_chars(s, NAME_MAX_CHARS))
        .unwrap_or_default();
    if stem.is_empty() {
        "Reference track".to_string()
    } else {
        stem
    }
}

/// Decodes and analyzes one local audio file into a self-contained
/// `ReferenceTrack` profile. Blocking: call via `spawn_blocking`.
pub fn analyze_reference_file(path: &Path, added_at: u64) -> Result<ReferenceTrack, AnalysisError> {
    let source = Source::open(path)?;
    let max_frames = u64::from(source.rate)
        .saturating_mul(MAX_REGION_SECONDS)
        .min(MAX_REGION_FRAMES);
    if let Some(n) = source.n_frames {
        if n > max_frames {
            return Err(AnalysisError::RegionTooLong);
        }
    }
    let total_frames = source.n_frames.unwrap_or(max_frames);
    let windows = build_windows(total_frames, source.rate);
    let seg_arg = (!windows.is_empty()).then_some(windows.as_slice());

    let stats = analyse(path, &[(0, total_frames)], seg_arg, Instant::now() + ANALYSIS_TIMEOUT)?;

    let overall = OverallProfile {
        lufs: stats.levels.lufs.ok().map(r1),
        rms_dbfs: stats.levels.rms_dbfs.ok().map(r1),
        true_peak_dbfs: stats.levels.true_peak_dbfs.ok().map(r1),
        crest_db: stats.levels.crest_db.ok().map(r1),
        silent_share: r2(stats.levels.silent_share),
        onsets_per_second: stats.onsets_per_second.ok().map(r1),
        band_shares: stats.spectrum.band_shares.ok().map(BandShares::from_array),
        low_peak_hz: stats.spectrum.low_peak_hz.ok().map(LowPeak::from_hz),
        centroid_hz: stats.spectrum.centroid_hz.ok().map(whole),
        stereo: stats.stereo.as_ref().ok().map(|s| StereoProfile {
            correlation: s.correlation.ok().map(r2),
            side_to_mid_db: s.side_to_mid_db.ok().map(r1),
            below_150_hz_correlation: s.low_correlation.ok().map(r2),
            below_150_hz_side_to_mid_db: s.low_side_to_mid_db.ok().map(r1),
        }),
    };

    // Trim windows to what actually decoded (handles VBR/headerless files whose
    // `n_frames` was None or slightly longer than decoded audio), and drop a
    // partial final stub shorter than `MIN_TRAILING_WINDOW_S`.
    let decoded_frames = (stats.seconds * f64::from(stats.rate)).round() as u64;
    let min_tail_frames = (MIN_TRAILING_WINDOW_S * f64::from(stats.rate)).round() as u64;
    let mut valid_windows: Vec<(u64, u64)> = windows
        .into_iter()
        .filter(|(a, _)| *a < decoded_frames)
        .map(|(a, b)| (a, b.min(decoded_frames)))
        .collect();
    if valid_windows.len() >= 2
        && valid_windows
            .last()
            .is_some_and(|(a, b)| b.saturating_sub(*a) < min_tail_frames)
    {
        valid_windows.pop();
    }
    let (loudest_section, quietest_section, dynamic_contrast_lu) = pick_sections(&valid_windows, &stats);

    Ok(ReferenceTrack {
        id: uuid::Uuid::new_v4().to_string(),
        name: default_name(path),
        note: String::new(),
        seconds: r1(stats.seconds),
        sample_rate: stats.rate,
        channels: stats.channels,
        added_at,
        overall,
        loudest_section,
        quietest_section,
        dynamic_contrast_lu,
    })
}

#[derive(Debug, Default, Serialize, Deserialize)]
struct LibraryFile {
    tracks: Vec<ReferenceTrack>,
}

fn write_atomic(path: &Path, bytes: &[u8]) -> std::io::Result<()> {
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)?;
    }
    let tmp = path.with_extension(format!("tmp.{}", uuid::Uuid::new_v4()));
    std::fs::write(&tmp, bytes)?;
    if let Err(err) = std::fs::rename(&tmp, path) {
        let _ = std::fs::remove_file(&tmp);
        return Err(err);
    }
    Ok(())
}

/// Manages the persistent reference library and the open set's active selections.
pub struct ReferenceStore {
    library_path: PathBuf,
    tracks: Mutex<Vec<ReferenceTrack>>,
    active_ids: Mutex<Vec<String>>,
}

impl ReferenceStore {
    pub fn load(config_dir: &Path) -> Self {
        let library_path = config_dir.join(REFERENCES_DIR).join(LIBRARY_FILE);
        let tracks = match std::fs::read(&library_path) {
            Ok(bytes) => match serde_json::from_slice::<LibraryFile>(&bytes) {
                Ok(file) => file.tracks,
                Err(err) => {
                    eprintln!("references: ignoring unreadable library ({err})");
                    Vec::new()
                }
            },
            Err(err) if err.kind() == std::io::ErrorKind::NotFound => Vec::new(),
            Err(err) => {
                eprintln!("references: could not read library ({err})");
                Vec::new()
            }
        };
        ReferenceStore {
            library_path,
            tracks: Mutex::new(tracks),
            active_ids: Mutex::new(Vec::new()),
        }
    }

    #[cfg(any(test, feature = "evals"))]
    pub fn with_test_tracks(tracks: Vec<ReferenceTrack>, active_ids: Vec<String>) -> Self {
        let dir = std::env::temp_dir().join(format!("mixing-pal-refs-test-{}", uuid::Uuid::new_v4()));
        ReferenceStore {
            library_path: dir.join(LIBRARY_FILE),
            tracks: Mutex::new(tracks),
            active_ids: Mutex::new(active_ids),
        }
    }

    fn persist(path: &Path, tracks: &[ReferenceTrack]) -> Result<(), String> {
        let bytes = serde_json::to_vec_pretty(&LibraryFile { tracks: tracks.to_vec() })
            .map_err(|e| format!("Could not encode reference library: {e}"))?;
        write_atomic(path, &bytes).map_err(|e| format!("Could not save reference library: {e}"))
    }

    pub fn list(&self) -> Vec<ReferenceSummary> {
        self.tracks
            .lock()
            .map(|g| g.iter().map(ReferenceTrack::summary).collect())
            .unwrap_or_default()
    }

    pub fn active_ids(&self) -> Vec<String> {
        self.active_ids.lock().map(|g| g.clone()).unwrap_or_default()
    }

    /// Returns the open set's active reference tracks in selection order,
    /// skipping any IDs no longer present in the library.
    pub fn active_tracks(&self) -> Vec<ReferenceTrack> {
        let ids = self.active_ids();
        let Ok(tracks) = self.tracks.lock() else {
            return Vec::new();
        };
        ids.iter()
            .filter_map(|id| tracks.iter().find(|t| &t.id == id).cloned())
            .collect()
    }

    /// Filters a list of candidate IDs against known library tracks, deduplicating
    /// and enforcing `MAX_ACTIVE_PER_SET`, without mutating `active_ids`.
    pub fn sanitize_ids(&self, ids: Vec<String>) -> Vec<String> {
        let known: Vec<String> = self
            .tracks
            .lock()
            .map(|g| g.iter().map(|t| t.id.clone()).collect())
            .unwrap_or_default();
        let mut clean = Vec::new();
        for id in ids {
            if clean.len() >= MAX_ACTIVE_PER_SET {
                break;
            }
            if known.contains(&id) && !clean.contains(&id) {
                clean.push(id);
            }
        }
        clean
    }

    /// Replaces the open set's active reference IDs, deduplicating, dropping
    /// unknown IDs, and enforcing `MAX_ACTIVE_PER_SET`.
    pub fn set_active_ids(&self, ids: Vec<String>) -> Vec<String> {
        let clean = self.sanitize_ids(ids);
        if let Ok(mut active) = self.active_ids.lock() {
            *active = clean.clone();
        }
        clean
    }

    pub fn add_track(&self, track: ReferenceTrack) -> Result<ReferenceSummary, String> {
        let mut tracks = self.tracks.lock().map_err(|_| "Reference library unavailable.".to_string())?;
        if tracks.len() >= MAX_LIBRARY_TRACKS {
            return Err(format!(
                "Reference library is full ({MAX_LIBRARY_TRACKS} tracks). Remove one before adding another."
            ));
        }
        let summary = track.summary();
        tracks.insert(0, track);
        if let Err(err) = Self::persist(&self.library_path, &tracks) {
            tracks.remove(0);
            return Err(err);
        }
        Ok(summary)
    }

    pub fn update_track(&self, id: &str, name: String, note: String) -> Result<ReferenceSummary, String> {
        let clean_name = trim_chars(&name, NAME_MAX_CHARS);
        if clean_name.is_empty() {
            return Err("Reference name cannot be empty.".to_string());
        }
        let clean_note = trim_chars(&note, NOTE_MAX_CHARS);
        let mut tracks = self.tracks.lock().map_err(|_| "Reference library unavailable.".to_string())?;
        let idx = tracks
            .iter()
            .position(|t| t.id == id)
            .ok_or_else(|| "Reference track not found.".to_string())?;
        let prev_name = std::mem::replace(&mut tracks[idx].name, clean_name);
        let prev_note = std::mem::replace(&mut tracks[idx].note, clean_note);
        if let Err(err) = Self::persist(&self.library_path, &tracks) {
            tracks[idx].name = prev_name;
            tracks[idx].note = prev_note;
            return Err(err);
        }
        Ok(tracks[idx].summary())
    }

    pub fn delete_track(&self, id: &str) -> Result<Vec<String>, String> {
        let mut tracks = self.tracks.lock().map_err(|_| "Reference library unavailable.".to_string())?;
        let Some(idx) = tracks.iter().position(|t| t.id == id) else {
            return Ok(self.active_ids());
        };
        let removed = tracks.remove(idx);
        if let Err(err) = Self::persist(&self.library_path, &tracks) {
            tracks.insert(idx, removed);
            return Err(err);
        }
        drop(tracks);
        let mut active = self.active_ids.lock().map_err(|_| "Reference library unavailable.".to_string())?;
        active.retain(|a| a != id);
        Ok(active.clone())
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analysis::signals::{interleave, sine, wav};

    fn scratch_dir() -> PathBuf {
        let dir = std::env::temp_dir().join(format!("mixing-pal-refs-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    #[test]
    fn analyzes_multi_section_wav_and_finds_loudest_quietest_contrast_without_path() {
        // 40 s stereo file @ 16 kHz -> four 10 s windows:
        // [0..10s] fade-in / intro (-18 dB), [10..20s] quiet breakdown (-22 dB @ 440 Hz),
        // [20..30s] loud drop (-6 dB @ 55 Hz sub + 2 kHz top), [30..40s] outro (-26 dB).
        let rate = 16_000;
        let w0 = sine(rate, 440.0, 10.0, 0.12);
        let w1 = sine(rate, 440.0, 10.0, 0.08);
        let w2_sub = sine(rate, 55.0, 10.0, 0.45);
        let w2_top = sine(rate, 2000.0, 10.0, 0.25);
        let w2: Vec<f32> = w2_sub.iter().zip(&w2_top).map(|(a, b)| a + b).collect();
        let w3 = sine(rate, 440.0, 10.0, 0.05);

        let mut mono = Vec::new();
        mono.extend(w0);
        mono.extend(w1);
        mono.extend(w2);
        mono.extend(w3);
        let path = wav(rate, 2, &interleave(&mono, &mono));

        let track = analyze_reference_file(&path, 1_700_000_000).unwrap();
        let json = serde_json::to_string(&track).unwrap();
        assert!(!json.contains(path.parent().unwrap().to_str().unwrap()), "path leaked: {json}");
        assert!(track.overall.lufs.is_some());

        let hi = track.loudest_section.as_ref().expect("loudest section");
        let lo = track.quietest_section.as_ref().expect("quietest section");
        assert_eq!((hi.start_seconds, hi.end_seconds), (20.0, 30.0));
        // Interior breakdown [10..20s] wins over outer outro [30..40s].
        assert_eq!((lo.start_seconds, lo.end_seconds), (10.0, 20.0));
        assert!((hi.low_peak_hz.as_ref().unwrap().hz - 55.0).abs() < 2.0, "{hi:?}");
        assert!(track.dynamic_contrast_lu.unwrap() > 10.0, "{track:?}");
    }

    #[test]
    fn store_persists_crud_caps_active_to_three_and_prunes_deleted() {
        let dir = scratch_dir();
        let store = ReferenceStore::load(&dir);

        let make = |n: usize| ReferenceTrack {
            id: format!("ref-{n}"),
            name: format!("Track {n}"),
            note: String::new(),
            seconds: 180.0,
            sample_rate: 44_100,
            channels: 2,
            added_at: 100 + n as u64,
            overall: OverallProfile {
                lufs: Some(-8.5),
                rms_dbfs: Some(-9.2),
                true_peak_dbfs: Some(-0.5),
                crest_db: Some(8.7),
                silent_share: 0.01,
                onsets_per_second: Some(3.1),
                band_shares: None,
                low_peak_hz: Some(LowPeak::from_hz(55.0)),
                centroid_hz: Some(1200.0),
                stereo: None,
            },
            loudest_section: None,
            quietest_section: None,
            dynamic_contrast_lu: None,
        };

        for n in 1..=4 {
            store.add_track(make(n)).unwrap();
        }
        assert_eq!(store.list().len(), 4);

        let active = store.set_active_ids(vec![
            "ref-1".into(),
            "ref-2".into(),
            "ref-2".into(),
            "ref-3".into(),
            "ref-4".into(),
            "missing".into(),
        ]);
        assert_eq!(active, vec!["ref-1", "ref-2", "ref-3"]);

        let updated = store.update_track("ref-2", "  Bicep - Glue  ".into(), "sub weight".into()).unwrap();
        assert_eq!(updated.name, "Bicep - Glue");
        assert_eq!(updated.note, "sub weight");
        assert!(store.update_track("ref-2", "   ".into(), "".into()).is_err());

        let after_delete = store.delete_track("ref-2").unwrap();
        assert_eq!(after_delete, vec!["ref-1", "ref-3"]);

        // Reload from disk verifies atomic persistence.
        let reloaded = ReferenceStore::load(&dir);
        assert_eq!(reloaded.list().len(), 3);
        assert!(reloaded.list().iter().all(|t| t.id != "ref-2"));
        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn rejects_over_ten_minute_header_at_high_sample_rate() {
        // Synthetic 192 kHz WAV header claiming 6 minutes (> MAX_REGION_FRAMES)
        // must fail fast with RegionTooLong without allocating or truncating.
        let path = std::env::temp_dir().join(format!("mixing-pal-long-{}.wav", uuid::Uuid::new_v4()));
        let rate: u32 = 192_000;
        let channels: u16 = 2;
        let bits: u16 = 16;
        let frames: u32 = rate * 360; // 6 min at 192 kHz -> 69,120,000 > MAX_REGION_FRAMES
        let data_bytes: u32 = frames * u32::from(channels) * u32::from(bits / 8);
        let mut hdr = Vec::with_capacity(44);
        hdr.extend_from_slice(b"RIFF");
        hdr.extend_from_slice(&(36u32.saturating_add(data_bytes)).to_le_bytes());
        hdr.extend_from_slice(b"WAVEfmt ");
        hdr.extend_from_slice(&16u32.to_le_bytes());
        hdr.extend_from_slice(&1u16.to_le_bytes()); // PCM
        hdr.extend_from_slice(&channels.to_le_bytes());
        hdr.extend_from_slice(&rate.to_le_bytes());
        let byte_rate = rate * u32::from(channels) * u32::from(bits / 8);
        hdr.extend_from_slice(&byte_rate.to_le_bytes());
        hdr.extend_from_slice(&(channels * (bits / 8)).to_le_bytes());
        hdr.extend_from_slice(&bits.to_le_bytes());
        hdr.extend_from_slice(b"data");
        hdr.extend_from_slice(&data_bytes.to_le_bytes());
        std::fs::write(&path, &hdr).unwrap();

        let err = analyze_reference_file(&path, 1_700_000_000).unwrap_err();
        let _ = std::fs::remove_file(&path);
        assert_eq!(err, AnalysisError::RegionTooLong);
    }
}
