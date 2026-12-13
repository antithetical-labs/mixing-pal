import { SetState, TrackState } from "../live/model";
import { emptySet } from "../live/apply";

// An eval fixture (shared/*-set.json, or a set converted by
// scripts/evals/als_to_fixture.py). Rust builds its fake Live from the same file.
export interface EvalFixture {
  goal: string;
  song: Partial<Omit<SetState, "tracks">>;
  tracks: Array<{ name: string; mute: boolean; solo: boolean; volumeDb: string }>;
}

export function fixtureState(fixture: EvalFixture): SetState {
  const tracks: Record<number, TrackState> = {};
  fixture.tracks.forEach((t, i) => {
    tracks[i] = {
      name: t.name,
      mute: t.mute,
      solo: t.solo,
      volume: null,
      volumeDb: t.volumeDb,
      panning: null,
      meter: null,
    };
  });
  return { ...emptySet(), ...fixture.song, tracks };
}
