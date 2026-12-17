// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { invoke } from "@tauri-apps/api/core";
import { InstallScreen, OpenLiveScreen } from "./screens";
import { Card } from "../ui/Card";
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
