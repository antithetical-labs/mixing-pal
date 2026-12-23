// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { InstallScreen, OpenLiveScreen } from "./screens";
import { Card } from "../ui/Card";
import { SWITCH_HOLD_MS } from "../ui/threadStore";
import refs from "../../shared/reference-eval.json";
import { emptySet } from "../live/apply";
import { AccountState } from "../model/account";
import { ExperienceState } from "../model/experience";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(),
}));

const activeAccount: AccountState = {
  view: { access: "active", capture: false, can_ask: true, email: "producer@example.com" },
  error: null,
  refresh: async () => {},
  change: () => {},
  observe: () => () => {},
};
const experience: ExperienceState = { experience: "finishes_tracks", error: null, choose: async () => {} };

describe("InstallScreen folder picker and OpenLiveScreen actions", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    localStorage.clear();
  });
  afterEach(cleanup);

  it("lets the producer pick a custom User Library folder and installs into it", async () => {
    const onInstalled = vi.fn();
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "pick_user_library") return "/Volumes/Studio/User Library";
      if (cmd === "install_connector") return { destination: "/Volumes/Studio/User Library/Remote Scripts/MixingPal" };
      return null;
    });

    render(
      <InstallScreen
        folder="MixingPal"
        userLibrary="/Users/demo/Music/Ableton/User Library"
        onInstalled={onInstalled}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Change folder" }));
    await waitFor(() => {
      expect(screen.getByText("/Volumes/Studio/User Library")).toBeTruthy();
    });

    fireEvent.click(screen.getByRole("button", { name: "Install the connector" }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("install_connector", {
        userLibrary: "/Volumes/Studio/User Library",
      });
      expect(onInstalled).toHaveBeenCalledTimes(1);
    });
  });

  it("invokes open_ableton_live from OpenLiveScreen and surfaces an error if Live is missing", async () => {
    vi.mocked(invoke).mockRejectedValueOnce("Couldn't find Ableton Live in Applications.");
    render(<OpenLiveScreen liveRunning={false} restarting={false} />);

    fireEvent.click(screen.getByRole("button", { name: "Open Ableton Live" }));
    await waitFor(() => {
      expect(screen.getByRole("alert").textContent).toContain("Couldn't find Ableton Live");
    });
  });
});

describe("Card Listen primer, error banner, and permission recovery", () => {
  beforeEach(() => {
    vi.mocked(invoke).mockReset();
    localStorage.clear();
  });
  afterEach(cleanup);

  it("drops the previous set's captured mix before the next Listen poll", async () => {
    vi.useFakeTimers();
    try {
      const audio = {
        supported: true, enabled: true, listening: true, hearing_audio: true, permission_needed: false,
        captures: ["Mix (Drop)"], mix_capture_count: 1, has_mix_bars: true,
      };
      let blockRefresh = false;
      let switched = false;
      let finishPoll!: (s: typeof audio) => void;
      const late = new Promise<typeof audio>((resolve) => { finishPoll = resolve; });
      vi.mocked(invoke).mockImplementation(async (cmd) => {
        if (cmd === "get_live_audio_status") {
          if (switched) return { ...audio, captures: [], mix_capture_count: 0, has_mix_bars: false };
          return blockRefresh ? late : audio;
        }
        if (cmd === "list_references") return { tracks: refs.summaries, active_ids: [] };
        if (cmd === "load_thread") return {
          exchanges: [], saved_at: 1, goal: "", note: [], next_bullet: 1,
          reference_ids: ["ref-1"], bounce: { name: "mix.wav", exists: true },
        };
        return null;
      });
      const card = (id: string) => <Card
        account={activeAccount} experience={experience} state={{ ...emptySet(), tempo: 132, setId: id }}
        lastSeen={Date.now()} connected nudge={null} onDismissNudge={() => {}} onTurnRunningChange={() => {}}
        onAnswer={() => {}} onCollapse={() => {}} onShowSetup={() => {}} settingsOpen={false} onCloseSettings={() => {}}
      />;
      const view = render(card("first"));
      await act(() => vi.advanceTimersByTimeAsync(SWITCH_HOLD_MS));
      expect(screen.getByRole("button", { name: /closer/ })).toBeTruthy();
      blockRefresh = true;
      await act(() => vi.advanceTimersByTimeAsync(600));
      view.rerender(card("second"));
      switched = true;
      await act(() => vi.advanceTimersByTimeAsync(SWITCH_HOLD_MS));
      expect(screen.queryByRole("button", { name: /closer/ })).toBeNull();
      expect(screen.getByRole("button", { name: /How does my low end/ })).toBeTruthy();
      await act(() => vi.advanceTimersByTimeAsync(600));
      await act(async () => { finishPoll(audio); });
      expect(screen.queryByRole("button", { name: /closer/ })).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("primes the producer once before enabling Live Listening and renders errors", async () => {
    const baseStatus = {
      supported: true,
      enabled: false,
      listening: false,
      hearing_audio: false,
      permission_needed: false,
      captures: [],
      error: null,
    };
    vi.mocked(invoke).mockImplementation(async (cmd, args) => {
      if (cmd === "get_live_audio_status") return baseStatus;
      if (cmd === "list_references") return { tracks: [], active_ids: [] };
      if (cmd === "connection_status") return { status: "bound" };
      if (cmd === "set_live_audio_enabled") {
        const enabled = (args as { enabled: boolean }).enabled;
        return { ...baseStatus, enabled, listening: enabled };
      }
      return null;
    });

    render(
      <Card
        account={activeAccount}
        experience={experience}
        state={emptySet()}
        lastSeen={Date.now()}
        connected={true}
        nudge={null}
        onDismissNudge={() => {}}
        onTurnRunningChange={() => {}}
        onAnswer={() => {}}
        onCollapse={() => {}}
        onShowSetup={() => {}}
        settingsOpen={false}
        onCloseSettings={() => {}}
      />,
    );

    const listenBtn = await screen.findByRole("button", { name: "Listen" });
    const windowEscape = vi.fn();
    window.addEventListener("keydown", windowEscape);
    try {
      fireEvent.click(listenBtn);
      expect(screen.getByRole("region", { name: "Live listening permission" })).toBeTruthy();
      expect(invoke).not.toHaveBeenCalledWith("set_live_audio_enabled", expect.anything());

      // Escape dismisses the primer without bubbling to App.
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByRole("region", { name: "Live listening permission" })).toBeNull();
      expect(windowEscape).not.toHaveBeenCalled();

      // Open again and confirm.
      fireEvent.click(listenBtn);
      fireEvent.click(screen.getByRole("button", { name: "Continue" }));
      await waitFor(() => {
        expect(invoke).toHaveBeenCalledWith("set_live_audio_enabled", { enabled: true });
        expect(localStorage.getItem("copilot.listenPrimed")).toBe("1");
      });
    } finally {
      window.removeEventListener("keydown", windowEscape);
    }
  });

  it("shows Can't hear Live + Open System Settings on denial and retries on window focus", async () => {
    const deniedStatus = {
      supported: true,
      enabled: true,
      listening: true,
      hearing_audio: false,
      permission_needed: true,
      captures: [],
      error: null,
    };
    vi.mocked(invoke).mockImplementation(async (cmd) => {
      if (cmd === "get_live_audio_status") return deniedStatus;
      if (cmd === "list_references") return { tracks: [], active_ids: [] };
      if (cmd === "connection_status") return { status: "bound" };
      if (cmd === "open_audio_capture_settings") return null;
      if (cmd === "set_live_audio_enabled") return { ...deniedStatus, permission_needed: false, hearing_audio: true };
      return null;
    });

    render(
      <Card
        account={activeAccount}
        experience={experience}
        state={emptySet()}
        lastSeen={Date.now()}
        connected={true}
        nudge={null}
        onDismissNudge={() => {}}
        onTurnRunningChange={() => {}}
        onAnswer={() => {}}
        onCollapse={() => {}}
        onShowSetup={() => {}}
        settingsOpen={false}
        onCloseSettings={() => {}}
      />,
    );

    await screen.findByRole("button", { name: "Can't hear Live" });
    fireEvent.click(screen.getByRole("button", { name: "Open System Settings" }));
    expect(invoke).toHaveBeenCalledWith("open_audio_capture_settings");

    fireEvent.focus(window);
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith("set_live_audio_enabled", { enabled: true });
    });
  });
});
