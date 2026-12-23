import { SetState } from "../live/model";
import type { ReferenceSummary } from "../model/references";

export const REFERENCE_FOCUSES = ["Low end", "Width", "Dynamics", "Brightness"];

export function referenceQuestion(refs: ReferenceSummary[], bounce: boolean, liveMix: boolean) {
  if (!refs.length) return null;
  const target = refs.length === 1 ? "my reference" : "my references";
  if (bounce && liveMix) {
    return {
      label: "Compare export and Live",
      question: `Is my live mix closer to ${target} than my export? Compare the same passage.`,
    };
  }
  // Only preset text can cross from a fenced library note into a question.
  const focus = refs.length === 1
    ? REFERENCE_FOCUSES.find((f) => f.toLowerCase() === refs[0].note.trim().toLowerCase())?.toLowerCase()
    : undefined;
  if (bounce || liveMix) {
    const subject = focus === "dynamics" ? "do my dynamics" : `does my ${focus ?? "mix"}`;
    return { label: "Compare my mix", question: `How ${subject} compare with ${target}?` };
  }
  return {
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

export function starterQuestions(state: SetState, listening = false, reference?: string): string[] {
  const cues = [...state.cuePoints].sort((a, b) => a.time - b.time);
  const named = cues.filter((c) => c.name.trim() !== "");
  // A locator at the very start is usually "Intro"; a later one makes a better question.
  const section = named.find((c) => c.time > 0) ?? named[0];
  const trackName = (i: number | null) => (i === null ? null : realName(state.tracks[i]?.name));
  const track = trackName(state.selectedTrack)
    ?? Object.keys(state.tracks).map(Number).sort((a, b) => a - b).map(trackName).find((n) => n !== null)
    ?? null;
  const fallback = listening
    ? "How's the low end and balance in what you just heard?"
    : cues.length === 0
      ? "I'm stuck at 8 bars. How do I turn this into a full track?"
      : "What should I work on next to finish this track?";
  const questions = [
    section ? `What plays in ${section.name.trim()}, and what's missing?` : "What comes in when in the first 16 bars?",
    track ? `What's on the ${track} chain, and what would you try?` : "What's on the selected track's chain, and what would you try?",
  ];
  return reference ? [reference, ...questions] : [...questions, fallback];
}
