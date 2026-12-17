import { invoke } from "@tauri-apps/api/core";
import { SetupStep } from "../setup/step";

export type ListenOnboardingEvent =
  | "listen_primed"
  | "listen_on"
  | "listen_permission_needed"
  | "listen_settings_opened"
  | "listen_heard";

export type OnboardingEventName =
  | "setup_opened"
  | "step_changed"
  | "install_ok"
  | "install_failed"
  | "open_live_failed"
  | "setup_finished"
  | ListenOnboardingEvent;

export type OnboardingErrorKind =
  | "library_not_found"
  | "permission_denied"
  | "port_in_use"
  | "live_not_found"
  | "other";

export interface OnboardingEventPayload {
  event: OnboardingEventName;
  from_step?: SetupStep;
  to_step?: SetupStep;
  elapsed_ms?: number;
  error_kind?: OnboardingErrorKind;
}

const LISTEN_MILESTONES_KEY = "mixing-pal:onboarding-listen-milestones";

function loadListenMilestones(): Set<string> {
  try {
    const raw = localStorage.getItem(LISTEN_MILESTONES_KEY);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed)
      ? new Set(parsed.filter((v): v is string => typeof v === "string"))
      : new Set();
  } catch {
    return new Set();
  }
}

function saveListenMilestones(seen: Set<string>): void {
  try {
    localStorage.setItem(LISTEN_MILESTONES_KEY, JSON.stringify([...seen]));
  } catch {
    // Best-effort only.
  }
}

/** Maps a raw install error into a coarse enum so no filesystem path ever leaves the Mac. */
export function classifyInstallError(error: unknown): OnboardingErrorKind {
  const msg = String(error).toLowerCase();
  if (msg.includes("user library") || msg.includes("no folder at")) return "library_not_found";
  if (msg.includes("permission") || msg.includes("denied") || msg.includes("not permitted")) {
    return "permission_denied";
  }
  return "other";
}

/** Maps a raw `open_ableton_live` error into a coarse enum. */
export function classifyOpenLiveError(error: unknown): OnboardingErrorKind {
  const msg = String(error).toLowerCase();
  if (msg.includes("couldn't find ableton live")) return "live_not_found";
  if (msg.includes("permission") || msg.includes("denied") || msg.includes("not permitted")) {
    return "permission_denied";
  }
  return "other";
}

/** Best-effort funnel event. Never throws, never carries Live set content. */
export function trackOnboarding(payload: OnboardingEventPayload): void {
  const clean: Record<string, unknown> = { event: payload.event };
  if (payload.from_step !== undefined) clean.from_step = payload.from_step;
  if (payload.to_step !== undefined) clean.to_step = payload.to_step;
  if (payload.elapsed_ms !== undefined) {
    clean.elapsed_ms = Math.max(0, Math.min(86_400_000, Math.round(payload.elapsed_ms)));
  }
  if (payload.error_kind !== undefined) clean.error_kind = payload.error_kind;
  void Promise.resolve(invoke("onboarding_event", { payload: clean })).catch(() => {});
}

/**
 * Emits a Listen onboarding milestone at most once per install and stops all
 * Listen telemetry once the producer reaches `listen_heard`.
 */
export function trackListenOnboardingOnce(event: ListenOnboardingEvent): void {
  const seen = loadListenMilestones();
  if (seen.has("listen_heard") || seen.has(event)) return;
  seen.add(event);
  saveListenMilestones(seen);
  trackOnboarding({ event });
}
