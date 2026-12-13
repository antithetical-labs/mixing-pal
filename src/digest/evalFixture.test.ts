import { describe, expect, it } from "vitest";
import { buildContext } from "./build";
import { fixtureState } from "./fixture";
import evalFixture from "../../shared/eval-set.json";
import evalContext from "../../shared/eval-context.txt?raw";
import craftFixture from "../../shared/craft-set.json";
import craftContext from "../../shared/craft-context.txt?raw";
import oneshotFixture from "../../shared/oneshot-set.json";
import oneshotContext from "../../shared/oneshot-context.txt?raw";
import loopFixture from "../../shared/loop-set.json";
import loopContext from "../../shared/loop-context.txt?raw";
import sampleFixture from "../../shared/sample-set.json";
import sampleContext from "../../shared/sample-context.txt?raw";
import kickBassFixture from "../../shared/kick-bass-set.json";
import kickBassContext from "../../shared/kick-bass-context.txt?raw";
import variationFixture from "../../shared/variation-set.json";
import variationContext from "../../shared/variation-context.txt?raw";
import openClipFixture from "../../shared/open-clip-set.json";
import openClipContext from "../../shared/open-clip-context.txt?raw";
import mutedLayerFixture from "../../shared/muted-layer-set.json";
import mutedLayerContext from "../../shared/muted-layer-context.txt?raw";
import starterFixture from "../../shared/starter-set.json";
import starterContext from "../../shared/starter-context.txt?raw";
import loopToTrackFixture from "../../shared/loop-to-track-set.json";
import loopToTrackContext from "../../shared/loop-to-track-context.txt?raw";

// Each fixture is one eval suite's set, and Rust builds its fake Live from
// the same file. Rust cannot call buildContext, so the rendered digest is
// checked in beside it and pinned here -- the same two-language pinning
// shared/wire-version.json already uses.
describe.each([
  ["eval-set.json", evalFixture, evalContext],
  ["craft-set.json", craftFixture, craftContext],
  ["oneshot-set.json", oneshotFixture, oneshotContext],
  ["loop-set.json", loopFixture, loopContext],
  ["sample-set.json", sampleFixture, sampleContext],
  ["kick-bass-set.json", kickBassFixture, kickBassContext],
  ["variation-set.json", variationFixture, variationContext],
  ["open-clip-set.json", openClipFixture, openClipContext],
  ["muted-layer-set.json", mutedLayerFixture, mutedLayerContext],
  ["starter-set.json", starterFixture, starterContext],
  ["loop-to-track-set.json", loopToTrackFixture, loopToTrackContext],
])("the fixture %s", (_name, fixture, context) => {
  it("renders to the checked-in context block", () => {
    const expected = context.replace(/\n$/, "");
    expect(buildContext(fixtureState(fixture), fixture.goal)).toBe(expected);
  });
});
