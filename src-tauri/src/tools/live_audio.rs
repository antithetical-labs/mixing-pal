//! `get_live_audio`: local in-memory DSP on recent Ableton Live audio captured
//! passively via CoreAudio Process Tap (`audio_tap`).
//!
//! Returns spectral balance, 20–250 Hz low-end peak Hz/note, pitch, centroid
//! (brightness), loudness, and `<150 Hz` stereo width for the latest full mix
//! playback and up to 3 recent soloed-track playbacks.

use crate::analysis::pitch::{self, Pitch};
use crate::analysis::spectrum::BANDS;
use crate::analysis::{analyse_pcm, Stat, Stats};
use crate::audio_tap::buffer::LiveSnapshot;
use crate::audio_tap::LiveAudioState;
use crate::tools::fence::fence;
use crate::tools::ToolResult;
use serde_json::{json, Map, Value};
use std::time::Instant;

pub const ABOUT: &str = "Measured locally from Ableton Live's live audio output while playing. Reflects what played at capture time, not edits made afterward.";

fn r1(x: f64) -> f64 {
    (x * 10.0).round() / 10.0
}

fn r2(x: f64) -> f64 {
    (x * 100.0).round() / 100.0
}

fn whole(x: f64) -> f64 {
    x.round()
}

fn target_arg(args: &Value) -> Result<Option<String>, ()> {
    match args.get("target") {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_str() {
            Some(s) if !s.trim().is_empty() => Ok(Some(s.trim().to_lowercase())),
            _ => Err(()),
        },
    }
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

fn pitch_json(p: &Pitch) -> Value {
    match p {
        Pitch::Steady(hz) => {
            let (note, cents) = pitch::note(*hz);
            json!({ "hz": r1(*hz), "note": note, "cents": cents })
        }
        Pitch::Sweep { from_hz, tail_hz } => {
            let (from_note, _) = pitch::note(*from_hz);
            let (tail_note, _) = pitch::note(*tail_hz);
            json!({
                "sweep": true,
                "from_hz": r1(*from_hz),
                "from_note": from_note,
                "tail_hz": r1(*tail_hz),
                "tail_note": tail_note
            })
        }
        Pitch::Unknown(reason) => json!(reason),
    }
}

fn put_stat(fields: &mut Map<String, Value>, why: &mut Map<String, Value>, key: &str, stat: Stat, round: fn(f64) -> f64) {
    match stat {
        Ok(v) => {
            fields.insert(key.into(), json!(round(v)));
        }
        Err(reason) => {
            fields.insert(key.into(), Value::Null);
            why.insert(key.into(), json!(reason));
        }
    }
}

fn render_snapshot(snap: &LiveSnapshot, stats: &Stats, now: Instant) -> Value {
    let mut fields = Map::new();
    let mut why = Map::new();

    if snap.is_mix {
        fields.insert("kind".into(), json!("mix"));
        if let Some(sec) = &snap.section {
            fields.insert("section".into(), json!(fence(sec)));
        }
        if !snap.muted_tracks.is_empty() {
            fields.insert(
                "muted_tracks".into(),
                Value::Array(snap.muted_tracks.iter().map(|t| json!(fence(t))).collect()),
            );
        }
    } else {
        fields.insert("kind".into(), json!("solo"));
        fields.insert("track".into(), json!(fence(&snap.label)));
        if let Some(sec) = &snap.section {
            fields.insert("section".into(), json!(fence(sec)));
        }
    }

    if let (Some(sb), Some(eb)) = (snap.start_beat, snap.end_beat) {
        if let Some(bpb) = snap.beats_per_bar.filter(|b| b.is_finite() && *b > 0.0) {
            fields.insert("start_bar".into(), json!(r1(sb / bpb + 1.0)));
            fields.insert("end_bar".into(), json!(r1(eb / bpb + 1.0)));
        } else {
            fields.insert("start_beats".into(), json!(r1(sb)));
            fields.insert("end_beats".into(), json!(r1(eb)));
        }
    }

    let age_s = now.saturating_duration_since(snap.captured_at).as_secs_f64();
    fields.insert("age_seconds".into(), json!(r1(age_s)));
    fields.insert("seconds".into(), json!(r2(stats.seconds)));

    put_stat(&mut fields, &mut why, "lufs", stats.levels.lufs, r1);
    put_stat(&mut fields, &mut why, "rms_dbfs", stats.levels.rms_dbfs, r1);
    put_stat(&mut fields, &mut why, "true_peak_dbfs", stats.levels.true_peak_dbfs, r1);
    put_stat(&mut fields, &mut why, "crest_db", stats.levels.crest_db, r1);
    fields.insert("silent_share".into(), json!(r2(stats.levels.silent_share)));
    put_stat(&mut fields, &mut why, "onsets_per_second", stats.onsets_per_second, r1);

    match stats.spectrum.band_shares {
        Ok(shares) => {
            fields.insert("band_shares".into(), band_shares_json(shares));
        }
        Err(reason) => {
            fields.insert("band_shares".into(), Value::Null);
            why.insert("band_shares".into(), json!(reason));
        }
    }
    match stats.spectrum.low_peak_hz {
        Ok(hz) => {
            fields.insert("low_peak_hz".into(), low_peak_json(hz));
        }
        Err(reason) => {
            fields.insert("low_peak_hz".into(), Value::Null);
            why.insert("low_peak_hz".into(), json!(reason));
        }
    }
    put_stat(&mut fields, &mut why, "centroid_hz", stats.spectrum.centroid_hz, whole);
    fields.insert("pitch".into(), pitch_json(&stats.pitch));

    match &stats.stereo {
        Ok(s) => {
            let mut st = Map::new();
            let mut st_why = Map::new();
            put_stat(&mut st, &mut st_why, "correlation", s.correlation, r2);
            put_stat(&mut st, &mut st_why, "side_to_mid_db", s.side_to_mid_db, r1);
            put_stat(&mut st, &mut st_why, "below_150_hz_correlation", s.low_correlation, r2);
            put_stat(&mut st, &mut st_why, "below_150_hz_side_to_mid_db", s.low_side_to_mid_db, r1);
            for (k, v) in st_why {
                why.insert(format!("stereo.{k}"), v);
            }
            fields.insert("stereo".into(), Value::Object(st));
        }
        Err(reason) => {
            fields.insert("stereo".into(), Value::Null);
            why.insert("stereo".into(), json!(reason));
        }
    }

    if !why.is_empty() {
        fields.insert("null_because".into(), Value::Object(why));
    }
    Value::Object(fields)
}

/// Executes `get_live_audio` against the in-memory CoreAudio live ring store.
pub async fn execute(state: Option<&LiveAudioState>, args: &Value) -> ToolResult {
    let Ok(target) = target_arg(args) else {
        return ToolResult::missing("bad_arguments");
    };
    let Some(state) = state else {
        return ToolResult::missing("live_audio_disabled");
    };
    if !state.is_enabled() {
        return ToolResult::missing("live_audio_disabled");
    }
    if state.permission_needed() {
        return ToolResult::live(
            json!({ "about": ABOUT }),
            Some("audio_permission_needed".into()),
        );
    }

    let (mut selected_mixes, mut selected_solos) = state.snapshots();

    if let Some(needle) = target {
        if needle == "mix" || needle == "master" || needle == "main" {
            selected_solos.clear();
        } else {
            selected_mixes.retain(|m| {
                m.section.as_deref().is_some_and(|s| s.to_lowercase().contains(&needle))
                    || m.label.to_lowercase().contains(&needle)
            });
            selected_solos.retain(|s| {
                s.label.to_lowercase().contains(&needle)
                    || s.section.as_deref().is_some_and(|sec| sec.to_lowercase().contains(&needle))
            });
        }
    }

    if selected_mixes.is_empty() && selected_solos.is_empty() {
        return ToolResult::live(
            json!({ "about": ABOUT }),
            Some("no_live_audio_captured".into()),
        );
    }

    let now = Instant::now();
    let analysed = tokio::task::spawn_blocking(move || {
        let mix_vals: Vec<Value> = selected_mixes
            .into_iter()
            .filter_map(|snap| {
                let stats = analyse_pcm(snap.rate, snap.channels, &snap.samples, None)?;
                Some(render_snapshot(&snap, &stats, now))
            })
            .collect();
        let solo_vals: Vec<Value> = selected_solos
            .into_iter()
            .filter_map(|snap| {
                let stats = analyse_pcm(snap.rate, snap.channels, &snap.samples, None)?;
                Some(render_snapshot(&snap, &stats, now))
            })
            .collect();
        (mix_vals, solo_vals)
    })
    .await;

    let Ok((mix_vals, solo_vals)) = analysed else {
        return ToolResult::missing("analysis_failed");
    };
    if mix_vals.is_empty() && solo_vals.is_empty() {
        return ToolResult::live(
            json!({ "about": ABOUT }),
            Some("no_live_audio_captured".into()),
        );
    }

    let mut payload = Map::new();
    payload.insert("about".into(), json!(ABOUT));
    if !mix_vals.is_empty() {
        payload.insert("mixes".into(), Value::Array(mix_vals));
    }
    if !solo_vals.is_empty() {
        payload.insert("solos".into(), Value::Array(solo_vals));
    }
    ToolResult::live(Value::Object(payload), None)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::analysis::signals::{interleave, sine};

    #[tokio::test]
    async fn disabled_and_empty_states_report_honest_missing_reasons() {
        let disabled = execute(None, &json!({})).await;
        assert_eq!(disabled.missing_reason.as_deref(), Some("live_audio_disabled"));

        let state = LiveAudioState::new();
        let off = execute(Some(&state), &json!({})).await;
        assert_eq!(off.missing_reason.as_deref(), Some("live_audio_disabled"));
    }

    #[tokio::test]
    async fn compares_soloed_drums_and_bright_high_bass_with_nullable_target() {
        let rate = 44_100;
        let kick = sine(rate, 60.0, 1.0, 0.5);
        let bass_fund = sine(rate, 110.0, 1.0, 0.35);
        let bass_bright = sine(rate, 1320.0, 1.0, 0.25);
        let bass: Vec<f32> = bass_fund.iter().zip(&bass_bright).map(|(a, b)| a + b).collect();

        let now = Instant::now();
        let state = LiveAudioState::with_test_snapshots(vec![
            LiveSnapshot {
                label: "Drums".into(),
                is_mix: false,
                section: Some("Drop".into()),
                start_beat: Some(64.0),
                end_beat: Some(68.0),
                beats_per_bar: Some(4.0),
                rate,
                channels: 2,
                samples: interleave(&kick, &kick),
                captured_at: now,
                muted_tracks: vec![],
            },
            LiveSnapshot {
                label: "Bass".into(),
                is_mix: false,
                section: None,
                start_beat: None,
                end_beat: None,
                beats_per_bar: None,
                rate,
                channels: 2,
                samples: interleave(&bass, &bass),
                captured_at: now,
                muted_tracks: vec![],
            },
        ]);

        let out = execute(Some(&state), &json!({ "target": null })).await;
        assert_eq!(out.missing_reason, None, "{out:?}");
        let solos = out.value["solos"].as_array().unwrap();
        assert_eq!(solos.len(), 2);

        let drums = solos.iter().find(|s| s["track"] == "«Drums»").unwrap();
        let bass_v = solos.iter().find(|s| s["track"] == "«Bass»").unwrap();
        assert!((drums["low_peak_hz"]["hz"].as_f64().unwrap() - 60.0).abs() < 2.0, "{drums}");
        assert_eq!(drums["section"], "«Drop»");
        assert_eq!(drums["start_bar"], 17.0);
        assert_eq!(drums["end_bar"], 18.0);
        assert!(drums["lufs"].as_f64().is_some(), "{drums}");
        assert!(drums["onsets_per_second"].as_f64().is_some(), "{drums}");
        assert!(drums["silent_share"].as_f64().is_some(), "{drums}");
        assert!((bass_v["low_peak_hz"]["hz"].as_f64().unwrap() - 110.0).abs() < 2.0, "{bass_v}");
        assert!(bass_v["centroid_hz"].as_f64().unwrap() > 400.0, "{bass_v}");
    }

    #[tokio::test]
    async fn filters_multi_section_mixes_by_mix_or_section_name() {
        let rate = 48_000;
        let intro = sine(rate, 997.0, 1.0, 0.1);
        let drop = sine(rate, 997.0, 1.0, 0.5);
        let now = Instant::now();
        let state = LiveAudioState::with_test_snapshots(vec![
            LiveSnapshot {
                label: "Intro".into(),
                is_mix: true,
                section: Some("Intro".into()),
                start_beat: Some(0.0),
                end_beat: Some(8.0),
                beats_per_bar: Some(4.0),
                rate,
                channels: 2,
                samples: interleave(&intro, &intro),
                captured_at: now - std::time::Duration::from_secs(5),
                muted_tracks: vec![],
            },
            LiveSnapshot {
                label: "Drop".into(),
                is_mix: true,
                section: Some("Drop".into()),
                start_beat: Some(64.0),
                end_beat: Some(72.0),
                beats_per_bar: Some(4.0),
                rate,
                channels: 2,
                samples: interleave(&drop, &drop),
                captured_at: now,
                muted_tracks: vec![],
            },
        ]);

        let all_mixes = execute(Some(&state), &json!({ "target": "mix" })).await;
        assert_eq!(all_mixes.missing_reason, None, "{all_mixes:?}");
        let mixes = all_mixes.value["mixes"].as_array().unwrap();
        assert_eq!(mixes.len(), 2);
        assert_eq!(mixes[0]["section"], "«Drop»");
        assert_eq!(mixes[1]["section"], "«Intro»");
        assert!(mixes[0]["lufs"].as_f64().unwrap() > mixes[1]["lufs"].as_f64().unwrap() + 12.0);

        let drop_only = execute(Some(&state), &json!({ "target": "drop" })).await;
        assert_eq!(drop_only.missing_reason, None, "{drop_only:?}");
        let filtered = drop_only.value["mixes"].as_array().unwrap();
        assert_eq!(filtered.len(), 1);
        assert_eq!(filtered[0]["section"], "«Drop»");
        assert_eq!(filtered[0]["start_bar"], 17.0);
        assert_eq!(filtered[0]["end_bar"], 19.0);
    }
}
