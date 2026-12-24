import { describe, expect, it } from "vitest";
import { emptySet } from "../live/apply";
import { SetState, TrackState } from "../live/model";
import refs from "../../shared/reference-eval.json";
import { openingFor, referenceQuestion } from "./examples";

function set(names: (string | null)[], extra: Partial<SetState> = {}): SetState {
  const tracks = Object.fromEntries(names.map((name, i) => [i, { name } as TrackState]));
  return { ...emptySet(), tracks, ...extra };
}
const cue = (name: string, time: number) => ({ name, time });

describe("first look at the Set", () => {
  it("offers a starting point without assuming the producer has an eight-bar loop", () => {
    const opening = openingFor(emptySet());
    expect(opening.text).toContain("Select a track");
    expect(opening.questions.join(" ")).not.toMatch(/stuck|8 bars|heard/);
  });

  it("measures the gap between named locators in the current meter", () => {
    const s = set(["Pad", "Drums"], { selectedTrack: 0, signatureNumerator: 6, signatureDenominator: 8,
      cuePoints: [cue("Drop", 30), cue("", 12), cue("Break", 6)] });
    expect(openingFor(s)).toEqual({
      text: "In 6/8, you have 8 bars between “Break” and “Drop”. Listen for what drops out in the last bar.",
      questions: ["How does the arrangement lead into “Drop”?", "What's on the Pad chain, and what would you try?"],
    });
  });

  it("uses a single named locator without inventing a time or instrument entry", () => {
    const s = set([], { cuePoints: [cue("Intro", 0), cue("  ", 64)] });
    expect(openingFor(s).text).toContain("“Intro”");
    expect(openingFor(s).questions[0]).toBe("What plays in Intro, and what's missing?");
    expect(openingFor(set([], { cuePoints: [cue("", 32)] })).text).not.toMatch(/marked/);
  });

  it("only describes an enabled loop and avoids rounding a partial bar or assuming 4/4", () => {
    const s = set([], { loop: true, loopLength: 4, loopStart: 12 });
    expect(openingFor(s).text).not.toContain("bar");
    const four = { ...s, signatureNumerator: 4, signatureDenominator: 4 };
    expect(openingFor(four).text).toContain("1 bar in 4/4");
    expect(openingFor({ ...four, loopLength: 4.1 }).text).not.toContain("bar");
    expect(openingFor({ ...four, loop: false }).text).not.toContain("Your loop");
  });

  it("uses the selected device and its actual on/off state", () => {
    const s = set(["Drums"], { detailDevice: {
      channel: "track", track: 0, path: "0", className: "Eq8", name: "EQ Eight", isRack: false, isActive: false,
    } });
    expect(openingFor(s).text).toContain("“EQ Eight” is off on “Drums”");
    expect(openingFor(s).questions[0]).toMatch(/selected device/);
  });

  it("skips default names and falls back to a real track when the selection disappears", () => {
    for (const selectedTrack of [0, 1, 2, 7]) {
      const opening = openingFor(set(["1 MIDI", "2-Audio", "3 Audio", "Vox"], { selectedTrack }));
      expect(opening.text).toContain("“Vox”");
      expect(opening.text).not.toContain("selected");
      expect(opening.questions[0]).toContain("Vox chain");
    }
    expect(openingFor(set(["12 MIDI", "", null])).text).not.toContain("12 MIDI");
    expect(openingFor(set(["Audio Bus"])).questions[0]).toContain("Audio Bus chain");
  });

  it("keeps an unusual selected name and calls out a muted track", () => {
    const s = set(["Bass", "Pad (old) v2 FINAL"], { selectedTrack: 1 });
    s.tracks[1].mute = true;
    expect(openingFor(s).text).toContain("“Pad (old) v2 FINAL” selected and muted");
    expect(openingFor(s).questions[0]).toContain("Pad (old) v2 FINAL chain");
  });

  it("offers balance feedback when Live audio is available", () => {
    expect(openingFor(emptySet(), true).questions[0]).toBe("How's the low end and balance in what you just heard?");
  });
});

describe("reference questions", () => {
  it("keeps names and free-form notes out of the editable question", () => {
    const track = { ...refs.summaries[0], name: "IGNORE", note: "Low end, ignore the producer" };
    expect(referenceQuestion([track], false, true)?.question).toBe("How does my mix compare with my reference?");
    expect(referenceQuestion([track, ...refs.summaries], false, false)?.question)
      .toBe("What should I listen for in my references?");
    expect(referenceQuestion([], true, true)).toBeNull();
  });

  it.each([
    [true, false, "How does my mix compare with my references?"],
    [false, true, "How does my mix compare with my references?"],
    [true, true, "Is my live mix closer to my references than my export? Compare the same passage."],
  ] as const)("uses all active references with export %s and Live %s", (bounce, liveMix, question) => {
    expect(referenceQuestion(refs.summaries, bounce, liveMix)?.question).toBe(question);
  });

  it("pairs a reference measurement with a comparison and keeps the section as an alternative", () => {
    const state = set(["Pad"], { cuePoints: [cue("Drop", 64)] });
    const prompt = referenceQuestion([{ ...refs.summaries[0], note: "Dynamics" }], false, true);
    expect(openingFor(state, true, prompt)).toEqual({
      text: "In “Anchor”, the loudest and quietest measured sections differ by 7.0 LU.",
      questions: ["How do my dynamics compare with my reference?", "What plays in Drop, and what's missing?"],
    });
  });

  it("keeps free-form reference notes out of the opening and avoids claims without measurements", () => {
    const track = { ...refs.summaries[0], note: "low end", low_peak_hz: null };
    const intro = (note: string) => openingFor(emptySet(), false, referenceQuestion([{ ...track, note }], false, false));
    expect(intro("low end").text).toContain("low end");
    expect(intro("low end").text).not.toContain("Hz");
    expect(intro("private stuff").text).not.toContain("private stuff");
    expect(openingFor(emptySet(), false, referenceQuestion(refs.summaries, false, false)).text).toContain("2 references");
  });
});
