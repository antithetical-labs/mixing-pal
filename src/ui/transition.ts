import { currentBeatsPerBar } from "../digest/build";
import type { SetState } from "../live/model";

export type Timeline = [start: number, end: number][][];

type Change = { starts: number[]; ends: number[] };

export function transitionIdea(state: SetState, timeline: Timeline) {
  const meter = currentBeatsPerBar(state);
  if (!meter) return null;
  const changes = new Map<number, Change>();
  function at(beat: number) {
    let change = changes.get(beat);
    if (!change) {
      change = { starts: [], ends: [] };
      changes.set(beat, change);
    }
    return change;
  }

  timeline.forEach((clips, track) => {
    if (state.tracks[track]?.mute == null || state.tracks[track].mute) return;
    // Adjacent copies of a loop are one continuous part. Ignore fills shorter than a bar.
    const runs: Timeline[number] = [];
    for (const [start, end] of [...clips].sort(([a], [b]) => a - b)) {
      const last = runs[runs.length - 1];
      if (last && start <= last[1]) last[1] = Math.max(last[1], end);
      else runs.push([start, end]);
    }
    for (const [start, end] of runs) {
      if (end - start < meter) continue;
      at(start).starts.push(track);
      at(end).ends.push(track);
    }
  });

  let active = 0;
  let best: { bar: number; change: Change; size: number } | null = null;
  for (const [beat, change] of [...changes].sort(([a], [b]) => a - b)) {
    const before = active;
    active += change.starts.length - change.ends.length;
    // Both sides need a part, otherwise this is the start or end of the arrangement or a gap.
    if (!before || !active || beat <= 0 || !Number.isInteger(beat / meter)) continue;
    const size = change.starts.length + change.ends.length;
    if (!best || size > best.size) best = { bar: beat / meter + 1, change, size };
  }
  if (!best) return null;

  const { bar, change: { starts, ends }, size } = best;
  function on(tracks: number[]) {
    if (size > 2) return tracks.length === 1 ? "one track" : `${tracks.length} tracks`;
    return tracks.map(i => {
      const name = state.tracks[i].name?.trim();
      return name ? `“${name}”` : `track ${i + 1}`;
    }).join(" and ");
  }
  const parts = [];
  if (ends.length) parts.push(`${ends.length === 1 ? "a clip ends" : "clips end"} on ${on(ends)}`);
  if (starts.length) {
    const subject = starts.length > 1 ? "clips start" : ends.length === 1 ? "one starts" : "a clip starts";
    parts.push(`${subject} on ${on(starts)}`);
  }
  return {
    text: `At bar ${bar} in ${state.signatureNumerator}/${state.signatureDenominator}, ${parts.join(" and ")}.`,
    question: `How could I set up the change at bar ${bar}?`,
  };
}
