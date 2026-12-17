import { describe, it, expect } from "vitest";
import { currentStep, needsSetup, SetupFacts } from "./step";

const DONE: SetupFacts = {
  connectorInstalled: true,
  connectorCurrent: true,
  liveRunning: true,
  deltasArriving: true,
  hasAccount: true,
  hasAccess: true,
  experienceChosen: true,
};

describe("currentStep", () => {
  it("finishes after Live, experience, and account are ready", () => {
    expect(currentStep(DONE)).toBe("done");
  });

  // Connect Live first so the producer sees Mixing Pal read their open set
  // before we ever ask for an email.
  it("starts a clean machine on Live install before asking to sign in", () => {
    expect(
      currentStep({
        connectorInstalled: false,
        connectorCurrent: false,
        liveRunning: false,
        deltasArriving: false,
        hasAccount: false,
        hasAccess: false,
        experienceChosen: false,
      }),
    ).toBe("install");
  });

  it("shows the connected screen until the producer picks a level, then asks to sign in", () => {
    expect(currentStep({ ...DONE, hasAccount: false, hasAccess: false, experienceChosen: false })).toBe("connected");
    expect(currentStep({ ...DONE, hasAccount: false, hasAccess: false })).toBe("account");
    expect(currentStep(DONE)).toBe("done");
  });

  // Choosing in Settings while setup is open moves setup on too: both read App's state.
  it("finishes once a level exists and access is granted, wherever the producer chose it", () => {
    expect(currentStep({ ...DONE, experienceChosen: true })).toBe("done");
  });

  // A lapsed account without access sees the plan step only after Live, level, and sign-in.
  it("asks for a plan only after Live is connected, a level is chosen, and the producer signed in", () => {
    expect(currentStep({ ...DONE, hasAccess: false })).toBe("plan");
    expect(currentStep({ ...DONE, hasAccess: false, hasAccount: false })).toBe("account");
    expect(currentStep({ ...DONE, hasAccess: false, hasAccount: false, experienceChosen: false })).toBe("connected");
    expect(currentStep({ ...DONE, hasAccess: false, connectorInstalled: false, deltasArriving: false })).toBe("install");
  });

  // Sharing is asked in the chat after the first rated move, so setup ends once access holds.
  it("finishes once there is access, with no sharing step", () => {
    expect(currentStep({ ...DONE, hasAccess: false })).toBe("plan");
    expect(currentStep(DONE)).toBe("done");
    expect(currentStep({ ...DONE, sharingChosen: false } as SetupFacts)).toBe("done");
  });

  // The app updated and the part inside Live did not. Reinstalling is the
  // fix, so it is the same step, not a special case.
  it("returns to install when the connector is out of date", () => {
    expect(currentStep({ ...DONE, connectorCurrent: false })).toBe("install");
  });

  it("asks the producer to open Live when it is not running", () => {
    expect(
      currentStep({ ...DONE, liveRunning: false, deltasArriving: false }),
    ).toBe("open_live");
  });

  it("asks the producer to select the Control Surface when Live is up but silent", () => {
    expect(
      currentStep({ ...DONE, deltasArriving: false }),
    ).toBe("control_surface");
  });

  // Deltas are the only real evidence. If they are arriving, whether we
  // managed to spot the Live process is irrelevant -- and a process check
  // that fails on some machine must never strand someone whose setup works.
  it("trusts arriving deltas over a failed process check", () => {
    expect(
      currentStep({ ...DONE, liveRunning: false, experienceChosen: false }),
    ).toBe("connected");
  });

  // Whether setup opens is needsSetup's question, not this one.
  it("shows the connected screen while setup is open and no level is chosen", () => {
    expect(currentStep({ ...DONE, experienceChosen: false })).toBe("connected");
    expect(
      needsSetup({ connectorInstalled: true, connectorCurrent: true, setupDone: true }),
    ).toBe(false);
  });

  // The whole point of deriving rather than storing. The producer uninstalls the
  // connector months later; setup must reopen at install, not at done.
  it("reopens at install when a finished setup is later broken", () => {
    expect(currentStep({ ...DONE, connectorInstalled: false })).toBe("install");
  });

  // Nothing after the Live steps may pre-empt them. Being logged in does
  // not make a disconnected app usable.
  it("never skips the Live steps because the later ones are satisfied", () => {
    expect(
      currentStep({
        ...DONE,
        connectorInstalled: false,
        liveRunning: false,
        deltasArriving: false,
      }),
    ).toBe("install");
  });

  it("holds Sign-in or Plan if Live quits or pauses after connecting", () => {
    expect(
      currentStep({
        ...DONE,
        hasAccount: false,
        hasAccess: false,
        everConnected: true,
        deltasArriving: false,
        liveRunning: false,
      }),
    ).toBe("account");
    expect(
      currentStep({
        ...DONE,
        hasAccess: false,
        everConnected: true,
        deltasArriving: false,
        liveRunning: false,
      }),
    ).toBe("plan");
    // Without having connected yet, Live setup still runs first.
    expect(
      currentStep({
        ...DONE,
        hasAccess: false,
        everConnected: false,
        deltasArriving: false,
        liveRunning: false,
      }),
    ).toBe("open_live");
  });
});

describe("needsSetup", () => {
  const READY = { connectorInstalled: true, connectorCurrent: true, setupDone: true };

  it("stays out of the way once setup is finished", () => {
    expect(needsSetup(READY)).toBe(false);
  });

  it("opens on a clean machine", () => {
    expect(needsSetup({ ...READY, connectorInstalled: false, setupDone: false })).toBe(true);
  });

  it("opens when the producer has never finished setup", () => {
    expect(needsSetup({ ...READY, setupDone: false })).toBe(true);
  });

  it("opens when the connector is too old to talk to this app", () => {
    expect(needsSetup({ ...READY, connectorCurrent: false })).toBe(true);
  });

  it("opens when the connector was uninstalled after setup finished", () => {
    expect(needsSetup({ ...READY, connectorInstalled: false })).toBe(true);
  });

  it("waits for connector_status rather than guessing", () => {
    // Guessing "not installed" would flash the setup window at someone
    // whose setup has been done for months.
    expect(needsSetup({ ...READY, connectorInstalled: null, setupDone: false })).toBe(false);
  });

  // Setup must never reopen the 600x680 window on top of the producer's work.
  it("does not reopen setup when Live goes quiet", () => {
    // Quitting Live, or five seconds of lost traffic, is a card-level
    // state: the not_connected banner and the pill's disconnected state.
    // deltasArriving is not an input here either.
    expect(needsSetup(READY)).toBe(false);
    expect(currentStep({ ...DONE, deltasArriving: false })).toBe("control_surface");
  });
});

it("waits for Live after copying a repair, and finishes only after matching traffic arrives", () => {
  const repaired = { ...DONE, connectorCopied: true, connectorCurrent: false, deltasArriving: false };
  expect(currentStep(repaired)).toBe("open_live");
  expect(currentStep({ ...repaired, connectorCurrent: true })).toBe("open_live");
  // Even if the producer is signed out after a prior connection, a fresh
  // connector copy requires restarting Live before continuing.
  expect(currentStep({ ...repaired, connectorCurrent: true, hasAccount: false })).toBe("open_live");
  expect(currentStep({ ...repaired, connectorCurrent: true, deltasArriving: true })).toBe("done");
});
