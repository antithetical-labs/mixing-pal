import { currentBeatsPerBar } from "../digest/build";
import type { transitionIdea } from "./transition";
import { SetState } from "../live/model";
import type { ReferenceSummary } from "../model/references";

export const REFERENCE_FOCUSES = ["Low end", "Width", "Dynamics", "Brightness"];

function referenceFocus(track: ReferenceSummary) {
  return REFERENCE_FOCUSES.find((f) => f.toLowerCase() === track.note.trim().toLowerCase())?.toLowerCase();
}

export function referenceQuestion(refs: ReferenceSummary[], bounce: boolean, liveMix: boolean) {
  if (!refs.length) return null;
  const observation = referenceObservation(refs);
  const target = refs.length === 1 ? "my reference" : "my references";
  if (bounce && liveMix) {
    return {
      observation,
      label: "Compare export and Live",
      question: `Is my live mix closer to ${target} than my export? Compare the same passage.`,
    };
  }
  // Only preset text can cross from a fenced library note into a question.
  const focus = refs.length === 1 ? referenceFocus(refs[0]) : undefined;
  if (bounce || liveMix) {
    const subject = focus === "dynamics" ? "do my dynamics" : `does my ${focus ?? "mix"}`;
    return { observation, label: "Compare my mix", question: `How ${subject} compare with ${target}?` };
  }
  return {
    observation,
    label: refs.length === 1 ? "Ask about reference" : "Ask about references",
    question: focus ? `What can I learn from my reference’s ${focus}?` : `What should I listen for in ${target}?`,
  };
}

/** Live's names for a new track ("1 MIDI", "2-Audio"), which say nothing about the music. */
const DEFAULT_NAME = /^\d+[\s-]+(midi|audio)$/i;

function realName(name: string | null | undefined): string | null {
  const trimmed = name?.trim() ?? "";
  return trimmed === "" || DEFAULT_NAME.test(trimmed) ? null : trimmed;
}

function referenceObservation(refs: ReferenceSummary[]): string {
  if (refs.length > 1) return `You have ${refs.length} references for this Set. Pick one part of the mix to compare first.`;
  const track = refs[0];
  const focus = referenceFocus(track);
  const name = `“${track.name}”`;
  if (focus === "low end" && track.low_peak_hz != null && track.low_peak_hz > 0) {
    return `The low end of ${name} peaks at ${Math.round(track.low_peak_hz)} Hz.`;
  }
  if (focus === "dynamics" && track.dynamic_contrast_lu != null) {
    return `In ${name}, the loudest and quietest measured sections differ by ${track.dynamic_contrast_lu.toFixed(1)} LU.`;
  }
  return focus ? `You picked ${name} for its ${focus}.` : `You picked ${name} as your reference for this Set.`;
}

// Bar counts assume a constant meter because the Set mirror only has the current time signature.
function span(state: SetState, beats: number): string | null {
  const meter = currentBeatsPerBar(state);
  if (meter === null || !Number.isInteger(beats / meter) || beats <= 0) return null;
  const bars = beats / meter;
  return `${bars} ${bars === 1 ? "bar" : "bars"}`;
}

function arrangementIdea(state: SetState) {
  if (state.loop && state.loopLength !== null && state.loopLength > 0) {
    const length = span(state, state.loopLength);
    return {
      text: length ? `Your loop spans ${length} in ${state.signatureNumerator}/${state.signatureDenominator}. Listen to the last beat as it comes back around.`
        : "Loop is on. Listen to the last beat as it comes back around.",
      question: "How could I vary this loop on the next pass?",
    };
  }
  const named = state.cuePoints.filter((c) => c.name.trim() && Number.isFinite(c.time)).sort((a, b) => a.time - b.time);
  const section = named[1] ?? named[0];
  if (!section) return null;
  const name = section.name.trim();
  const first = named[0];
  const gap = span(state, section.time - first.time);
  if (gap) {
    return {
      text: `In ${state.signatureNumerator}/${state.signatureDenominator}, you have ${gap} between “${first.name.trim()}” and “${name}”. Listen for what drops out in the last bar.`,
      question: `How does the arrangement lead into “${name}”?`,
    };
  }
  return {
    text: `You marked “${name}” in the arrangement. What changes when you cross that marker?`,
    question: `What plays in ${name}, and what's missing?`,
  };
}

export function openingFor(
  state: SetState,
  listening = false,
  reference: ReturnType<typeof referenceQuestion> = null,
  transition: ReturnType<typeof transitionIdea> = null,
) {
  const arrangement = arrangementIdea(state) ?? transition;
  const selected = state.selectedTrack === null ? null : state.tracks[state.selectedTrack];
  const name = realName(selected?.name);
  const track = name ?? Object.values(state.tracks).map((t) => realName(t.name)).find(Boolean);
  const chain = track ? `What's on the ${track} chain, and what would you try?`
    : "What's on the selected track's chain, and what would you try?";
  const byEar = "How's the low end and balance in what you just heard?";
  const explore = "Which parts come in during the first 16 bars?";
  if (reference) {
    return { text: reference.observation, questions: [reference.question, arrangement?.question ?? (track ? chain : explore)] };
  }
  if (arrangement) {
    return { text: arrangement.text, questions: [arrangement.question, listening ? byEar : chain] };
  }
  const device = state.detailDevice;
  const host = device?.channel === "track" && realName(state.tracks[device.track]?.name);
  if (device && device.name.trim() && host) {
    return {
      text: `“${device.name}” is ${device.isActive ? "active" : "off"} on “${host}”.`,
      questions: ["What does the selected device do at these settings?", listening ? byEar : explore],
    };
  }
  const text = name ? `You have “${name}” selected${selected?.mute ? " and muted" : ""}. I can walk you through its device chain.`
    : track ? `I can see “${track}” in this Set. We can start with its device chain.`
    : "Select a track or set a loop in Live and I’ll follow along.";
  return { text, questions: listening ? [byEar, chain] : [chain, explore] };
}
