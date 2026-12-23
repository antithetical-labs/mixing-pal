//! `get_references`: compact local DSP profiles of the reference tracks the
//! producer attached to this set (overall, loudest and quietest windows,
//! and dynamic contrast in LU).

use crate::references::{ReferenceStore, ReferenceTrack};
use crate::tools::fence::fence;
use crate::tools::ToolResult;
use serde_json::{json, Map, Value};

pub const ABOUT: &str = "Measured locally from the producer's attached reference tracks. Compare like measurements from get_live_audio or get_bounce, accounting for the time window.";

fn name_arg(args: &Value) -> Result<Option<String>, ()> {
    match args.get("name") {
        None | Some(Value::Null) => Ok(None),
        Some(v) => match v.as_str() {
            Some(s) if !s.trim().is_empty() => Ok(Some(s.trim().to_lowercase())),
            _ => Err(()),
        },
    }
}

fn render_track(track: &ReferenceTrack) -> Value {
    let mut obj = Map::new();
    obj.insert("name".into(), json!(fence(&track.name)));
    if !track.note.is_empty() {
        obj.insert("note".into(), json!(fence(&track.note)));
    }
    obj.insert("seconds".into(), json!(track.seconds));
    obj.insert("sample_rate".into(), json!(track.sample_rate));
    obj.insert("channels".into(), json!(track.channels));
    if let Ok(overall) = serde_json::to_value(&track.overall) {
        obj.insert("overall".into(), overall);
    }
    if let Some(loudest) = &track.loudest_section {
        if let Ok(v) = serde_json::to_value(loudest) {
            obj.insert("loudest_section".into(), v);
        }
    }
    if let Some(quietest) = &track.quietest_section {
        if let Ok(v) = serde_json::to_value(quietest) {
            obj.insert("quietest_section".into(), v);
        }
    }
    if let Some(contrast) = track.dynamic_contrast_lu {
        obj.insert("dynamic_contrast_lu".into(), json!(contrast));
    }
    Value::Object(obj)
}

/// Executes `get_references` against the open set's attached reference tracks.
pub fn execute(store: Option<&ReferenceStore>, args: &Value) -> ToolResult {
    let Ok(needle) = name_arg(args) else {
        return ToolResult::missing("bad_arguments");
    };
    let Some(store) = store else {
        return ToolResult::missing("no_references_attached");
    };
    let active = store.active_tracks();
    if active.is_empty() {
        return ToolResult::missing("no_references_attached");
    }

    let matched: Vec<ReferenceTrack> = match needle {
        Some(q) => active
            .into_iter()
            .filter(|t| t.name.to_lowercase().contains(&q) || t.note.to_lowercase().contains(&q))
            .collect(),
        None => active,
    };
    if matched.is_empty() {
        return ToolResult::live(
            json!({ "about": ABOUT }),
            Some("reference_not_found".into()),
        );
    }

    let rendered: Vec<Value> = matched.iter().map(render_track).collect();
    ToolResult::live(
        json!({
            "about": ABOUT,
            "references": rendered,
        }),
        None,
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::references::{BandShares, LowPeak, OverallProfile, SectionProfile};

    fn sample_track(id: &str, name: &str, note: &str, lufs: f64) -> ReferenceTrack {
        ReferenceTrack {
            id: id.into(),
            name: name.into(),
            note: note.into(),
            seconds: 210.0,
            sample_rate: 44_100,
            channels: 2,
            added_at: 100,
            overall: OverallProfile {
                lufs: Some(lufs),
                rms_dbfs: Some(lufs - 0.8),
                true_peak_dbfs: Some(-0.4),
                crest_db: Some(8.5),
                silent_share: 0.02,
                onsets_per_second: Some(3.4),
                band_shares: Some(BandShares {
                    sub: 0.24,
                    bass: 0.31,
                    low_mid: 0.14,
                    mid: 0.15,
                    upper_mid: 0.08,
                    presence: 0.05,
                    air: 0.03,
                }),
                low_peak_hz: Some(LowPeak { hz: 55.0, note: "A1".into(), cents: 0 }),
                centroid_hz: Some(1120.0),
                stereo: None,
            },
            loudest_section: Some(SectionProfile {
                start_seconds: 60.0,
                end_seconds: 75.0,
                lufs: Some(lufs + 1.4),
                rms_dbfs: Some(lufs + 0.6),
                band_shares: None,
                low_peak_hz: Some(LowPeak { hz: 55.0, note: "A1".into(), cents: 0 }),
                centroid_hz: Some(1300.0),
                below_150_hz_correlation: Some(0.99),
                below_150_hz_side_to_mid_db: Some(-28.0),
            }),
            quietest_section: Some(SectionProfile {
                start_seconds: 30.0,
                end_seconds: 45.0,
                lufs: Some(lufs - 5.2),
                rms_dbfs: Some(lufs - 6.0),
                band_shares: None,
                low_peak_hz: None,
                centroid_hz: Some(900.0),
                below_150_hz_correlation: None,
                below_150_hz_side_to_mid_db: None,
            }),
            dynamic_contrast_lu: Some(6.6),
        }
    }

    #[test]
    fn empty_and_missing_states_report_honest_reasons() {
        assert_eq!(execute(None, &json!({})).missing_reason.as_deref(), Some("no_references_attached"));
        let empty = ReferenceStore::with_test_tracks(vec![], vec![]);
        assert_eq!(execute(Some(&empty), &json!({})).missing_reason.as_deref(), Some("no_references_attached"));
        assert_eq!(execute(Some(&empty), &json!({ "name": "" })).missing_reason.as_deref(), Some("bad_arguments"));
    }

    #[test]
    fn returns_fenced_profiles_and_filters_by_name_or_note() {
        let store = ReferenceStore::with_test_tracks(
            vec![
                sample_track("1", "Burial - Archangel", "dark sub target", -9.2),
                sample_track("2", "Bicep - Glue", "bright top end", -7.4),
            ],
            vec!["1".into(), "2".into()],
        );

        let all = execute(Some(&store), &json!({ "name": null }));
        assert_eq!(all.missing_reason, None, "{all:?}");
        let refs = all.value["references"].as_array().unwrap();
        assert_eq!(refs.len(), 2);
        assert_eq!(refs[0]["name"], "«Burial - Archangel»");
        assert_eq!(refs[0]["note"], "«dark sub target»");
        assert_eq!(refs[0]["overall"]["lufs"], -9.2);
        assert_eq!(refs[0]["dynamic_contrast_lu"], 6.6);

        let one = execute(Some(&store), &json!({ "name": "glue" }));
        assert_eq!(one.missing_reason, None);
        let refs = one.value["references"].as_array().unwrap();
        assert_eq!(refs.len(), 1);
        assert_eq!(refs[0]["name"], "«Bicep - Glue»");

        let miss = execute(Some(&store), &json!({ "name": "nonexistent" }));
        assert_eq!(miss.missing_reason.as_deref(), Some("reference_not_found"));
    }
}
