// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from "vitest";
import { invoke } from "@tauri-apps/api/core";
import {
  classifyInstallError,
  classifyOpenLiveError,
  trackListenOnboardingOnce,
  trackOnboarding,
} from "./onboardingEvents";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

describe("onboardingEvents", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    localStorage.clear();
  });

  it("classifies install errors without leaking raw filesystem paths", () => {
    expect(classifyInstallError("Couldn't find your Ableton User Library where Live usually keeps it.")).toBe("library_not_found");
    expect(classifyInstallError("There's no folder at /Users/alex/Music/Missing.")).toBe("library_not_found");
    expect(classifyInstallError("Couldn't install the connector: Operation not permitted (os error 1)")).toBe("permission_denied");
    expect(classifyInstallError("Couldn't install the connector: Permission denied (os error 13)")).toBe("permission_denied");
    // "supported" contains "port" — must never misclassify as port_in_use.
    expect(classifyInstallError("Feature not supported on this filesystem")).toBe("other");
    expect(classifyInstallError("disk full")).toBe("other");
  });

  it("classifies open_ableton_live errors accurately", () => {
    expect(classifyOpenLiveError("Couldn't find Ableton Live in Applications. Open it from Spotlight or your Dock.")).toBe("live_not_found");
    expect(classifyOpenLiveError("Could not open Ableton Live: Operation not permitted (os error 1)")).toBe("permission_denied");
    expect(classifyOpenLiveError("Could not open Ableton Live: spawn failed")).toBe("other");
  });

  it("sends clean payloads, clamps elapsed_ms, and swallows invoke failures", () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error("offline"));
    expect(() =>
      trackOnboarding({
        event: "step_changed",
        from_step: "install",
        to_step: "open_live",
        elapsed_ms: -42.7,
      }),
    ).not.toThrow();
    expect(invoke).toHaveBeenCalledWith("onboarding_event", {
      payload: {
        event: "step_changed",
        from_step: "install",
        to_step: "open_live",
        elapsed_ms: 0,
      },
    });

    trackOnboarding({ event: "setup_finished", elapsed_ms: 999_999_999 });
    expect(invoke).toHaveBeenLastCalledWith("onboarding_event", {
      payload: {
        event: "setup_finished",
        elapsed_ms: 86_400_000,
      },
    });
  });

  it("emits each Listen onboarding milestone once and stops after listen_heard", () => {
    trackListenOnboardingOnce("listen_primed");
    trackListenOnboardingOnce("listen_primed");
    trackListenOnboardingOnce("listen_on");
    trackListenOnboardingOnce("listen_on");
    trackListenOnboardingOnce("listen_heard");
    // After reaching listen_heard once, even unseen Listen milestones no longer fire.
    trackListenOnboardingOnce("listen_permission_needed");
    trackListenOnboardingOnce("listen_settings_opened");

    expect(vi.mocked(invoke).mock.calls).toEqual([
      ["onboarding_event", { payload: { event: "listen_primed" } }],
      ["onboarding_event", { payload: { event: "listen_on" } }],
      ["onboarding_event", { payload: { event: "listen_heard" } }],
    ]);
  });
});
