import { describe, expect, it } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import { Setup } from "./Setup";
import { SetupStep } from "./step";
import { AccountState } from "../model/account";
import { ExperienceState } from "../model/experience";

type Access = "signed_out" | "invitation_required" | "plan_required" | "expired" | "revoked" | "active";
const account = (access: Access): AccountState => ({
  view: { access, capture: false, email: "producer@example.com", trial_available: true },
  error: null, refresh: async () => {}, change: () => {}, observe: () => () => {},
});
const experience: ExperienceState = { experience: null, error: null, choose: async () => {} };

function render(
  step: SetupStep,
  opts: {
    access?: Access;
    experience?: ExperienceState;
    userLibrary?: string | null;
    liveRunning?: boolean;
    restartingLive?: boolean;
    connectionStatus?: { status: "bound" } | { status: "bind_failed"; port: number; error: string } | null;
    liveAudioSupported?: boolean;
    trackCount?: number;
    trackNames?: string[];
  } = {},
) {
  return renderToStaticMarkup(
    <Setup
      account={account(opts.access ?? "active")}
      experience={opts.experience ?? experience}
      step={step}
      folder="MixingPal"
      userLibrary={opts.userLibrary ?? null}
      liveRunning={opts.liveRunning ?? false}
      restartingLive={opts.restartingLive ?? false}
      connectionStatus={opts.connectionStatus ?? null}
      liveAudioSupported={opts.liveAudioSupported ?? true}
      trackCount={opts.trackCount ?? 3}
      trackNames={opts.trackNames ?? ["Pad", "Drums", "Vox"]}
      onFactsChanged={() => {}}
      onChangeLibrary={() => {}}
    />,
  );
}

describe("setup", () => {
  it.each([
    ["install", "Step 1 of 3"], ["open_live", "Step 1 of 3"],
    ["control_surface", "Step 1 of 3"], ["connected", "Step 2 of 3"],
    ["account", "Step 3 of 3"], ["plan", "Step 4 of 4"],
  ] as const)("labels %s as %s", (step, label) => {
    const access = step === "account" ? "signed_out" : step === "plan" ? "plan_required" : "active";
    expect(render(step, { access })).toContain(`>${label}</div>`);
  });

  it("shows the plan choice with no way to delete the account from first-run setup", () => {
    const html = render("plan", { access: "plan_required" });
    expect(html).toContain("Choose your plan");
    expect(html).toContain("Start 7-day free trial");
    expect(html).toContain("Sign out");
    expect(html).not.toContain("Delete account");
  });

  it("counts the invite code as part of step 3", () => {
    expect(render("account", { access: "invitation_required" })).toContain(">Step 3 of 3</div>");
  });

  it("draws three ticks on first-run steps and four when picking a plan", () => {
    expect(render("connected").match(/class="setup__tick/g)).toHaveLength(3);
    expect(render("plan", { access: "plan_required" }).match(/class="setup__tick/g)).toHaveLength(4);
  });

  it("asks how the producer works on the connected screen, with no separate Got it", () => {
    const html = render("connected");
    expect(html).toContain("I can see <b>3 tracks</b>: Pad, Drums, Vox…");
    expect(html).toContain("I read your Live set: tracks, devices, volume, routing, and notes.");
    expect(html).toContain("How do you work in Live?");
    for (const label of ["New to Live", "I finish tracks", "I mix for other people"]) expect(html).toContain(label);
    expect(html).not.toContain("Got it");
  });

  it("keeps the producer on the connected screen with the error when saving the level fails", () => {
    const html = render("connected", { experience: { ...experience, error: "Couldn't save that." } });
    expect(html).toContain("Couldn&#x27;t save that.");
    expect(html).toContain("How do you work in Live?");
  });

  it("shows an honest 4-step total from step 1 when the signed-in account needs a plan or lapsed", () => {
    for (const access of ["plan_required", "expired", "revoked"] as const) {
      expect(render("install", { access })).toContain(">Step 1 of 4</div>");
      expect(render("connected", { access })).toContain(">Step 2 of 4</div>");
      expect(render("install", { access }).match(/class="setup__tick/g)).toHaveLength(4);
    }
  });

  it("shows Restart Ableton Live when Live was already open, and Open Ableton Live when closed", () => {
    const restarting = render("open_live", { liveRunning: true, restartingLive: true });
    expect(restarting).toContain("Restart Ableton Live.");
    expect(restarting).toContain("Save your set first");
    expect(restarting).not.toContain("Open Ableton Live</button>");

    const closed = render("open_live", { liveRunning: false, restartingLive: false });
    expect(closed).toContain("Now open Ableton Live.");
    expect(closed).toContain(">Open Ableton Live</button>");
  });

  it("surfaces port conflicts on the waiting screens and custom library recovery on Control Surface", () => {
    const conflict = { status: "bind_failed" as const, port: 11001, error: "Address already in use" };
    expect(render("open_live", { connectionStatus: conflict })).toContain("Port 11001 is already in use.");
    const cs = render("control_surface", { connectionStatus: conflict, userLibrary: "/Volumes/Audio/User Library" });
    expect(cs).toContain("Port 11001 is already in use.");
    expect(cs).toContain("My User Library is somewhere else");
  });

  it("handles 0 tracks cleanly and avoids promising Listen when unsupported", () => {
    const html = render("connected", { trackCount: 0, trackNames: [], liveAudioSupported: false });
    expect(html).toContain("Connected to your Ableton Live set.");
    expect(html).not.toContain("0 tracks");
    expect(html).not.toContain("Turn on Listen in the top bar");
    expect(html).toContain("attach a mix export under Set");
  });

  it("shows the detected User Library path with a folder-picker trigger on install", () => {
    const html = render("install", { userLibrary: "/Users/demo/Music/Ableton/User Library" });
    expect(html).toContain("/Users/demo/Music/Ableton/User Library");
    expect(html).toContain(">Change folder</button>");
    expect(html).toContain("Requires Ableton Live 12.");
  });

  it("uses the new copy on every screen it changed", () => {
    expect(render("account", { access: "signed_out" })).toContain("A mentor for the track you&#x27;re writing.");
    expect(render("account", { access: "signed_out" })).toContain("Sign in with your email — new accounts get a 7-day free trial, no card required.");
    expect(render("account", { access: "invitation_required" })).toContain("Enter the invite code from your email.");
    expect(render("install")).toContain("Add Mixing Pal to Live.");
    expect(render("install")).toContain(">Install the connector</button>");
    expect(render("control_surface")).toContain("Waiting for Live to connect…");
    expect(render("control_surface")).toContain("Is MixingPal missing from the list? Quit Live and open it again.");
  });

  it("renders a quiet Quit button in the corner when onQuit is provided without onExit", () => {
    const base = {
      account: { view: { access: "signed_out" as const, capture: false }, error: null, refresh: async () => {}, change: () => {}, observe: () => () => {} },
      experience: { experience: null, error: null, choose: async () => {} },
      step: "install" as const,
      folder: "MixingPal",
      trackCount: 0,
      trackNames: [] as string[],
      onFactsChanged: () => {},
      onQuit: () => {},
    };
    expect(renderToStaticMarkup(<Setup {...base} />)).toContain('aria-label="Quit Mixing Pal"');
    expect(renderToStaticMarkup(<Setup {...base} onExit={() => {}} />)).not.toContain('aria-label="Quit Mixing Pal"');
  });
});
