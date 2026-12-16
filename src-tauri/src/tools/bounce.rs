//! `get_bounce`: local loudness, 7-band spectrum, low-end peak Hz, and stereo
//! width from a bounce audio file the producer attached to the set, aligned to
//! Live's tempo and `SECTIONS` locators when available.
//!
//! Privacy invariant: the file's full path stays inside `SourcePath` and never
//! leaves this module. Only the fenced file name and computed numbers reach
//! the model, traces, or the proxy.

use crate::analysis::cache::{Job, ANALYSES};
use crate::analysis::decode::{file_state, AnalysisError, Source, MAX_REGION_SECONDS};
use crate::analysis::pitch;
use crate::analysis::spectrum::BANDS;
use crate::analysis::{Stat, Stats};
use crate::tools::fence::fence;
use crate::tools::sample::{SourcePath, ANALYSIS_BUDGET, ANALYSIS_WAIT};
use crate::tools::ToolResult;
use serde::Serialize;
use serde_json::{json, Map, Value};
use std::path::PathBuf;
use std::time::{Instant, SystemTime};

pub const ABOUT: &str = "Measured locally from the bounce file the producer attached. Reflects the mix at export time, not edits made after export.";
const MAX_SECTIONS: usize = 16;

/// Safe view of an attached bounce for the UI: basename only, never its path.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct BounceView {
    pub name: String,
    pub exists: bool,
}

/// The producer's attached bounce for the active set. Kept behind `SourcePath`
/// so the path cannot be serialized or logged.
pub struct BounceAttachment {
    path: SourcePath,
}

impl Clone for BounceAttachment {
    fn clone(&self) -> Self {
        BounceAttachment {
            path: SourcePath(self.path.0.clone()),
        }
    }
}

impl BounceAttachment {
    pub fn new(path: String) -> Self {
        BounceAttachment {
            path: SourcePath(path),
        }
    }

    pub fn view(&self) -> BounceView {
        BounceView {
            name: self.path.file_name().to_string(),
            exists: self.path.as_path().is_file(),
        }
    }

    pub fn file_name(&self) -> &str {
        self.path.file_name()
    }

    pub(crate) fn path_str(&self) -> &str {
        &self.path.0
    }
}

/// Validates that `path` opens as a supported audio file (1–2 channels) and
/// returns its safe `BounceView`. Called when the producer picks a file.
pub fn validate_bounce_file(path: &str) -> Result<BounceView, AnalysisError> {
    let attachment = BounceAttachment::new(path.to_string());
    let _source = Source::open(attachment.path.as_path())?;
    Ok(attachment.view())
}

#[derive(Debug, Clone)]
struct SectionSpec {
    name: String,
    start_beats: f64,
    end_beats: f64,
    stream: (u64, u64),
}

fn r1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

fn r2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

fn whole(x: f64) -> f64 {
    x.round()
}

fn beats_per_bar(signature: Option<(i64, i64)>) -> Option<f64> {
    let (num, den) = signature?;
    if num <= 0 || den <= 0 {
        return None;
    }
    Some((num as f64) * 4.0 / (den as f64))
}

fn beats_to_frame(beats: f64, tempo: f64, rate: u32) -> u64 {
    let seconds = (beats * 60.0 / tempo).max(0.0);
    (seconds * f64::from(rate)).round() as u64
}

fn low_peak_json(hz: f64) -> Value {
    let (note, cents) = pitch::note(hz);
    json!({ "hz": r1(hz), "note": note, "cents": cents })
}

fn band_shares_json(shares: [f64; 7]) -> Value {
    Value::Object(
        BANDS
            .iter()
            .zip(shares)
            .map(|((name, _), s)| (name.to_string(), json!(r2(s))))
            .collect(),
    )
}

#[derive(Default)]
struct Block {
    fields: Map<String, Value>,
    why: Map<String, Value>,
}

impl Block {
    fn put(&mut self, key: &str, value: Value) {
        self.fields.insert(key.into(), value);
    }

    fn null(&mut self, key: &str, reason: &str) {
        self.fields.insert(key.into(), Value::Null);
        self.why.insert(key.into(), json!(reason));
    }

    fn set(&mut self, key: &str, stat: Stat, round: fn(f64) -> f64) {
        match stat {
            Ok(v) => self.put(key, json!(round(v))),
            Err(reason) => self.null(key, reason),
        }
    }

    fn into_value(mut self) -> Value {
        if !self.why.is_empty() {
            self.fields.insert("null_because".into(), Value::Object(self.why));
        }
        Value::Object(self.fields)
    }
}

fn overall_json(stats: &Stats) -> Value {
    let mut b = Block::default();
    let l = &stats.levels;
    b.set("lufs", l.lufs, r1);
    b.set("rms_dbfs", l.rms_dbfs, r1);
    b.set("true_peak_dbfs", l.true_peak_dbfs, r1);
    b.set("crest_db", l.crest_db, r1);
    b.put("silent_share", json!(r2(l.silent_share)));
    match stats.spectrum.band_shares {
        Ok(shares) => b.put("band_shares", band_shares_json(shares)),
        Err(reason) => b.null("band_shares", reason),
    }
    match stats.spectrum.low_peak_hz {
        Ok(hz) => b.put("low_peak_hz", low_peak_json(hz)),
        Err(reason) => b.null("low_peak_hz", reason),
    }
    b.set("centroid_hz", stats.spectrum.centroid_hz, whole);
    match &stats.stereo {
        Ok(s) => {
            let mut inner = Block::default();
            inner.set("correlation", s.correlation, r2);
            inner.set("side_to_mid_db", s.side_to_mid_db, r1);
            inner.set("below_150_hz_correlation", s.low_correlation, r2);
            inner.set("below_150_hz_side_to_mid_db", s.low_side_to_mid_db, r1);
            for (k, v) in inner.why {
                b.why.insert(format!("stereo.{k}"), v);
            }
            b.put("stereo", Value::Object(inner.fields));
        }
        Err(reason) => b.null("stereo", reason),
    }
    b.into_value()
}

fn section_json(
    spec: &SectionSpec,
    idx: usize,
    stats: &Stats,
    bpb: Option<f64>,
) -> Value {
    let mut b = Block::default();
    b.put("name", json!(fence(&spec.name)));
    if let Some(bpb) = bpb {
        b.put("start_bar", json!(r1(spec.start_beats / bpb + 1.0)));
        b.put("end_bar", json!(r1(spec.end_beats / bpb + 1.0)));
    } else {
        b.put("start_beats", json!(r1(spec.start_beats)));
        b.put("end_beats", json!(r1(spec.end_beats)));
    }
    let frames = spec.stream.1.saturating_sub(spec.stream.0);
    b.put("seconds", json!(r2(frames as f64 / f64::from(stats.rate))));
    if let Some(&lufs) = stats.levels.segment_lufs.get(idx) {
        b.set("lufs", lufs, r1);
    }
    if let Some(&rms) = stats.levels.segment_rms_dbfs.get(idx) {
        b.set("rms_dbfs", rms, r1);
    }
    if let Some(&shares) = stats.spectrum.segment_band_shares.get(idx) {
        match shares {
            Ok(s) => b.put("band_shares", band_shares_json(s)),
            Err(reason) => b.null("band_shares", reason),
        }
    }
    if let Some(&peak) = stats.spectrum.segment_low_peak_hz.get(idx) {
        match peak {
            Ok(hz) => b.put("low_peak_hz", low_peak_json(hz)),
            Err(reason) => b.null("low_peak_hz", reason),
        }
    }
    if let Some(&c) = stats.spectrum.segment_centroid_hz.get(idx) {
        b.set("centroid_hz", c, whole);
    }
    if let Ok(st) = &stats.stereo {
        if let Some(&corr) = st.segment_low_correlation.get(idx) {
            b.set("below_150_hz_correlation", corr, r2);
        }
        if let Some(&s2m) = st.segment_low_side_to_mid_db.get(idx) {
            b.set("below_150_hz_side_to_mid_db", s2m, r1);
        }
    }
    b.into_value()
}

struct ProbeInfo {
    rate: u32,
    channels: usize,
    n_frames: Option<u64>,
    modified: SystemTime,
}

async fn probe_bounce(path: PathBuf) -> Result<ProbeInfo, AnalysisError> {
    tokio::task::spawn_blocking(move || {
        let (_, modified) = file_state(&path)?;
        let source = Source::open(&path)?;
        Ok(ProbeInfo {
            rate: source.rate,
            channels: source.channels,
            n_frames: source.n_frames,
            modified,
        })
    })
    .await
    .map_err(|_| AnalysisError::AnalysisFailed)?
}

fn bar_arg(args: &Value, name: &str) -> Result<Option<f64>, ()> {
    match args.get(name) {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_f64() {
            Some(f) if f.is_finite() && f >= 1.0 => Ok(Some(f)),
            _ => Err(()),
        },
    }
}

fn section_arg(args: &Value) -> Result<Option<String>, ()> {
    match args.get("section") {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_str() {
            Some(s) if !s.trim().is_empty() => Ok(Some(s.trim().to_lowercase())),
            _ => Err(()),
        },
    }
}

/// Executes `get_bounce` against the producer's attached bounce file.
pub async fn execute(
    attachment: Option<&BounceAttachment>,
    tempo: Option<f64>,
    signature: Option<(i64, i64)>,
    locators: Option<&[(String, f64)]>,
    args: &Value,
) -> ToolResult {
    let (Ok(start_bar), Ok(end_bar), Ok(section_query)) =
        (bar_arg(args, "start_bar"), bar_arg(args, "end_bar"), section_arg(args))
    else {
        return ToolResult::missing("bad_arguments");
    };
    if let (Some(a), Some(b)) = (start_bar, end_bar) {
        if b <= a {
            return ToolResult::missing("bad_arguments");
        }
    }
    if section_query.is_some() && (start_bar.is_some() || end_bar.is_some()) {
        return ToolResult::missing("bad_arguments");
    }

    let Some(attachment) = attachment else {
        return ToolResult::missing("no_bounce_attached");
    };

    let file_name = fence(attachment.file_name());
    let path = attachment.path.as_path().to_path_buf();
    let probe = match probe_bounce(path.clone()).await {
        Ok(p) => p,
        Err(e) => {
            return ToolResult::live(
                json!({ "about": ABOUT, "file": file_name }),
                Some(e.code().to_string()),
            );
        }
    };

    let max_frames = u64::from(probe.rate) * MAX_REGION_SECONDS;
    let total_frames = probe.n_frames.unwrap_or(max_frames).min(max_frames);
    let tempo_ok = tempo.filter(|t| t.is_finite() && *t > 0.0);
    let bpb = beats_per_bar(signature);
    let sorted_locators: Vec<(String, f64)> = locators
        .map(|ls| {
            let mut v = ls.to_vec();
            v.sort_by(|a, b| a.1.total_cmp(&b.1));
            v
        })
        .unwrap_or_default();

    let (region, sections, alignment, slice_meta): (
        (u64, u64),
        Vec<SectionSpec>,
        &'static str,
        Option<Value>,
    ) = if let Some(needle) = section_query {
        let Some(bpm) = tempo_ok else {
            return ToolResult::live(
                json!({ "about": ABOUT, "file": file_name }),
                Some("tempo_unknown".to_string()),
            );
        };
        let Some(idx) = sorted_locators
            .iter()
            .position(|(name, _)| name.to_lowercase().contains(&needle))
        else {
            return ToolResult::live(
                json!({ "about": ABOUT, "file": file_name }),
                Some("section_not_found".to_string()),
            );
        };
        let (sec_name, start_beats) = &sorted_locators[idx];
        let start_frame = beats_to_frame(*start_beats, bpm, probe.rate);
        let end_frame = sorted_locators
            .get(idx + 1)
            .map(|(_, next_b)| beats_to_frame(*next_b, bpm, probe.rate).min(total_frames))
            .unwrap_or(total_frames);
        if start_frame >= end_frame {
            return ToolResult::live(
                json!({ "about": ABOUT, "file": file_name }),
                Some("section_past_bounce_end".to_string()),
            );
        }
        let end_beats = (end_frame as f64 / f64::from(probe.rate)) * bpm / 60.0;
        let meta = match bpb {
            Some(b) => json!({
                "section": fence(sec_name),
                "start_bar": r1(*start_beats / b + 1.0),
                "end_bar": r1(end_beats / b + 1.0),
            }),
            None => json!({
                "section": fence(sec_name),
                "start_beats": r1(*start_beats),
                "end_beats": r1(end_beats),
            }),
        };
        ((start_frame, end_frame), Vec::new(), "section", Some(meta))
    } else if start_bar.is_some() || end_bar.is_some() {
        let Some(bpm) = tempo_ok else {
            return ToolResult::live(
                json!({ "about": ABOUT, "file": file_name }),
                Some("tempo_unknown".to_string()),
            );
        };
        let eff_bpb = bpb.unwrap_or(4.0);
        let sb = start_bar.unwrap_or(1.0);
        let start_beats = (sb - 1.0) * eff_bpb;
        let start_frame = beats_to_frame(start_beats, bpm, probe.rate);
        let end_frame = match end_bar {
            Some(eb) => beats_to_frame((eb - 1.0) * eff_bpb, bpm, probe.rate).min(total_frames),
            None => total_frames,
        };
        if start_frame >= end_frame {
            return ToolResult::live(
                json!({ "about": ABOUT, "file": file_name }),
                Some("range_past_bounce_end".to_string()),
            );
        }
        let actual_end_bar = (end_frame as f64 / f64::from(probe.rate)) * bpm / 60.0 / eff_bpb + 1.0;
        let meta = json!({
            "start_bar": r1(sb),
            "end_bar": r1(actual_end_bar),
            "assumed_4_4": bpb.is_none(),
        });
        ((start_frame, end_frame), Vec::new(), "bar_range", Some(meta))
    } else if let Some(bpm) = tempo_ok {
        if sorted_locators.is_empty() {
            ((0, total_frames), Vec::new(), "no_locators", None)
        } else {
            let mut specs = Vec::new();
            for (i, (name, start_beats)) in sorted_locators.iter().enumerate() {
                if specs.len() >= MAX_SECTIONS {
                    break;
                }
                let start_frame = beats_to_frame(*start_beats, bpm, probe.rate);
                if start_frame >= total_frames {
                    break;
                }
                let end_frame = sorted_locators
                    .get(i + 1)
                    .map(|(_, nb)| beats_to_frame(*nb, bpm, probe.rate).min(total_frames))
                    .unwrap_or(total_frames);
                if end_frame <= start_frame {
                    continue;
                }
                let end_beats = (end_frame as f64 / f64::from(probe.rate)) * bpm / 60.0;
                specs.push(SectionSpec {
                    name: name.clone(),
                    start_beats: *start_beats,
                    end_beats,
                    stream: (start_frame, end_frame),
                });
            }
            let align = if specs.is_empty() { "no_locators" } else { "locators" };
            ((0, total_frames), specs, align, None)
        }
    } else {
        ((0, total_frames), Vec::new(), "tempo_unknown", None)
    };

    let segments = (!sections.is_empty()).then(|| sections.iter().map(|s| s.stream).collect());
    let job = Job {
        path,
        regions: vec![region],
        segments,
    };
    let stats = match ANALYSES
        .get(job, Instant::now() + ANALYSIS_WAIT, ANALYSIS_BUDGET)
        .await
    {
        Ok(s) => s,
        Err(e) => {
            return ToolResult::live(
                json!({ "about": ABOUT, "file": file_name }),
                Some(e.code().to_string()),
            );
        }
    };

    let exported_age_seconds = SystemTime::now()
        .duration_since(probe.modified)
        .map(|d| d.as_secs())
        .ok();

    let mut payload = Map::new();
    payload.insert("about".into(), json!(ABOUT));
    payload.insert("file".into(), json!(file_name));
    if let Some(age) = exported_age_seconds {
        payload.insert("exported_age_seconds".into(), json!(age));
    }
    payload.insert("seconds".into(), json!(r2(stats.seconds)));
    payload.insert("sample_rate".into(), json!(stats.rate));
    payload.insert("channels".into(), json!(probe.channels));
    payload.insert("alignment".into(), json!(alignment));
    if let Some(bpm) = tempo_ok {
        payload.insert("tempo_bpm".into(), json!(r1(bpm)));
    }
    if let Some((num, den)) = signature {
        payload.insert("time_signature".into(), json!({ "numerator": num, "denominator": den }));
    }
    if let Some(meta) = slice_meta {
        payload.insert("slice".into(), meta);
    }
    payload.insert("overall".into(), overall_json(&stats));

    if !sections.is_empty() {
        let rendered: Vec<Value> = sections
            .iter()
            .enumerate()
            .map(|(i, spec)| section_json(spec, i, &stats, bpb))
            .collect();
        payload.insert("sections".into(), Value::Array(rendered));
    }

    let missing = (sorted_locators.len() > MAX_SECTIONS && alignment == "locators")
        .then(|| format!("sections_capped: first {MAX_SECTIONS} of {} locators shown; pass section or start_bar/end_bar for later sections", sorted_locators.len()));

    ToolResult::live(Value::Object(payload), missing)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analysis::signals::{interleave, sine, wav};

    fn two_section_bounce() -> PathBuf {
        // 120 BPM, 4/4 -> 2 s/bar.
        // Bars 1-2 (0..4 s, Intro): mono 55 Hz sub (A0).
        // Bars 3-4 (4..8 s, Drop): anti-phase 110 Hz bass (A1) + in-phase 3 kHz top.
        let rate = 44_100;
        let intro = sine(rate, 55.0, 4.0, 0.4);
        let drop_bass = sine(rate, 110.0, 4.0, 0.35);
        let drop_top = sine(rate, 3000.0, 4.0, 0.35);
        let mut left = intro.clone();
        let mut right = intro;
        left.extend(drop_bass.iter().zip(&drop_top).map(|(b, t)| b + t));
        right.extend(drop_bass.iter().zip(&drop_top).map(|(b, t)| -b + t));
        wav(rate, 2, &interleave(&left, &right))
    }

    #[tokio::test]
    async fn no_bounce_attached_reports_missing_reason() {
        let res = execute(None, Some(120.0), Some((4, 4)), None, &json!({})).await;
        assert_eq!(res.missing_reason.as_deref(), Some("no_bounce_attached"));
    }

    #[tokio::test]
    async fn locator_aligned_bounce_reports_per_section_spectrum_low_peak_and_stereo_without_path() {
        let path = two_section_bounce();
        let att = BounceAttachment::new(path.to_string_lossy().into_owned());
        let locators = vec![("Intro".into(), 0.0), ("Drop".into(), 8.0)];
        let res = execute(Some(&att), Some(120.0), Some((4, 4)), Some(&locators), &json!({})).await;
        assert_eq!(res.missing_reason, None, "{res:?}");
        let v = &res.value;
        assert_eq!(v["alignment"], "locators");
        assert_eq!(v["channels"], 2);
        let text = v.to_string();
        assert!(!text.contains(path.parent().unwrap().to_str().unwrap()), "path leaked: {text}");

        let sections = v["sections"].as_array().unwrap();
        assert_eq!(sections.len(), 2);
        assert_eq!(sections[0]["name"], "«Intro»");
        assert_eq!(sections[0]["start_bar"], 1.0);
        assert_eq!(sections[0]["end_bar"], 3.0);
        assert!(v["overall"]["lufs"].as_f64().is_some(), "{}", v["overall"]);
        assert!(sections[0]["lufs"].as_f64().is_some(), "{}", sections[0]);
        assert!(sections[1]["lufs"].as_f64().is_some(), "{}", sections[1]);
        assert!(sections[0]["band_shares"]["sub"].as_f64().unwrap() > 0.85, "{}", sections[0]);
        assert!((sections[0]["low_peak_hz"]["hz"].as_f64().unwrap() - 55.0).abs() < 1.5, "{}", sections[0]);
        assert!(sections[0]["below_150_hz_correlation"].as_f64().unwrap() > 0.98, "{}", sections[0]);

        assert_eq!(sections[1]["name"], "«Drop»");
        assert_eq!(sections[1]["start_bar"], 3.0);
        assert!(sections[1]["band_shares"]["bass"].as_f64().unwrap() > 0.35, "{}", sections[1]);
        assert!(sections[1]["band_shares"]["upper_mid"].as_f64().unwrap() > 0.35, "{}", sections[1]);
        assert!((sections[1]["low_peak_hz"]["hz"].as_f64().unwrap() - 110.0).abs() < 1.5, "{}", sections[1]);
        assert!(sections[1]["below_150_hz_correlation"].as_f64().unwrap() < -0.9, "{}", sections[1]);
    }

    #[tokio::test]
    async fn section_and_bar_range_arguments_slice_the_bounce() {
        let path = two_section_bounce();
        let att = BounceAttachment::new(path.to_string_lossy().into_owned());
        let locators = vec![("Intro".into(), 0.0), ("Drop".into(), 8.0)];

        let drop = execute(Some(&att), Some(120.0), Some((4, 4)), Some(&locators), &json!({ "section": "drop" })).await;
        assert_eq!(drop.missing_reason, None, "{drop:?}");
        assert_eq!(drop.value["alignment"], "section");
        assert!((drop.value["overall"]["low_peak_hz"]["hz"].as_f64().unwrap() - 110.0).abs() < 1.5);

        let bars = execute(Some(&att), Some(120.0), Some((4, 4)), Some(&locators), &json!({ "start_bar": 1, "end_bar": 3 })).await;
        assert_eq!(bars.missing_reason, None, "{bars:?}");
        assert_eq!(bars.value["alignment"], "bar_range");
        assert!((bars.value["overall"]["low_peak_hz"]["hz"].as_f64().unwrap() - 55.0).abs() < 1.5);
    }

    #[tokio::test]
    async fn deleted_bounce_reports_file_missing_without_leaking_path() {
        let att = BounceAttachment::new("/nonexistent/secret-user-dir/my-bounce.wav".into());
        let res = execute(Some(&att), Some(120.0), Some((4, 4)), None, &json!({})).await;
        assert_eq!(res.missing_reason.as_deref(), Some("file_missing"));
        let text = res.value.to_string();
        assert!(!text.contains("secret-user-dir"), "{text}");
        assert_eq!(res.value["file"], "«my-bounce.wav»");
    }
}
