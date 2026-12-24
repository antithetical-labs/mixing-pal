import { describe, expect, it } from "vitest";
import { emptySet } from "../live/apply";
import { emptyTrack } from "../live/model";
import { transitionIdea } from "./transition";

const state = {
  ...emptySet(), signatureNumerator: 4, signatureDenominator: 4,
  tracks: ["Drums", "Pad", "Bass", "FX"].map(name => ({ ...emptyTrack(), name, mute: name === "FX" })),
};

describe("unmarked arrangement", () => {
  it("picks the biggest interior change, ignoring muted tracks and repeated clips", () => {
    const idea = transitionIdea(state, [
      [[0, 16], [16, 64], [64, 96]], [[16, 64]], [[64, 96]], [[16, 24], [32, 48]],
    ]);
    expect(idea).toEqual({
      text: "At bar 17 in 4/4, a clip ends on “Pad” and one starts on “Bass”.",
      question: "How could I set up the change at bar 17?",
    });
  });

  it("counts entries and exits against a continuing track using the current meter", () => {
    const six = { ...state, signatureNumerator: 6, signatureDenominator: 8 };
    expect(transitionIdea(six, [[[0, 48]], [[24, 48]], [[24, 48]], []])?.text)
      .toBe("At bar 9 in 6/8, clips start on “Pad” and “Bass”.");
    expect(transitionIdea(six, [[[0, 48]], [[0, 24]], [], []])?.text)
      .toBe("At bar 9 in 6/8, a clip ends on “Pad”.");
  });

  it("skips empty timelines, edits on one track, gaps, short fills and off-grid changes", () => {
    expect(transitionIdea(state, [[], [], [], []])).toBeNull();
    expect(transitionIdea(state, [[[0, 32], [32, 64]], [[0, 64]], [], []])).toBeNull();
    expect(transitionIdea(state, [[[0, 32]], [[64, 96]], [], []])).toBeNull();
    expect(transitionIdea(state, [[[0, 64]], [[32, 33]], [[16.2, 43]], []])).toBeNull();
    expect(transitionIdea({ ...state, signatureNumerator: null }, [[[0, 64]], [[32, 64]], [], []])).toBeNull();
  });
});
