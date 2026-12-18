import { BusyContext, createBusyState, useUpdates } from "./model/updates";
import { useExperience } from "./model/experience";
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { listen } from "@tauri-apps/api/event";
import { invoke } from "@tauri-apps/api/core";
import { Delta } from "./live/model";
import { emptySet, applyDelta } from "./live/apply";
import { Card } from "./ui/Card";
import { Pill } from "./ui/Pill";
import { pillState } from "./ui/pillState";
import { CARD_MAX_HEIGHT, MODE_GEOMETRY, ModeEvent, WindowMode, nextMode, geometryApply, Measured } from "./ui/windowMode";
import { STALE_MS, ConnectionStatus } from "./ui/Connection";
import { getLiveAudioStatus } from "./model/liveAudio";
import { trackOnboarding } from "./model/onboardingEvents";
import { unnamedTracks } from "./rules/unnamedTracks";
import { EMPTY_NUDGE_STATE, dismiss, offer } from "./rules/nudges";
import wireVersion from "../shared/wire-version.json";
import { Setup } from "./setup/Setup";
import { SetupFacts, SetupStep, currentStep, needsSetup, wireReady } from "./setup/step";
import { loadSetupDone, saveSetupDone } from "./setup/setupDone";
import { useAccount } from "./model/account";

const PANEL_OPEN_KEY = "copilot.setPanelOpen";

function loadPanelOpen(): boolean {
  try {
    return localStorage.getItem(PANEL_OPEN_KEY) === "1";
  } catch {
    return false;
  }
}

function savePanelOpen(open: boolean): void {
  try {
    localStorage.setItem(PANEL_OPEN_KEY, open ? "1" : "0");
  } catch {
    // Best-effort only.
  }
}

export default function App() {
  const busy = useRef(createBusyState()).current;
  const updates = useUpdates(busy);
  const experience = useExperience(busy);
  const account = useAccount();
  const [state, setState] = useState(emptySet());
  const [lastSeen, setLastSeen] = useState<number | null>(null);
  const [mode, setMode] = useState<WindowMode>("card");
  const [nudges, setNudges] = useState(EMPTY_NUDGE_STATE);
  const [turnRunning, setTurnRunning] = useState(false);
  const [unread, setUnread] = useState(false);
  // Settings… from the app menu. The pane replaces the card's content and
  // opens the card if the producer picked it from the pill.
  const [settingsOpen, setSettingsOpen] = useState(false);
  const settingsOpenRef = useRef(false);
  settingsOpenRef.current = settingsOpen;
  const [panelOpen, setPanelOpenState] = useState(loadPanelOpen);
  const setPanelOpen = useCallback((next: boolean | ((prev: boolean) => boolean)) => {
    setPanelOpenState((prev) => {
      const resolved = typeof next === "function" ? next(prev) : next;
      savePanelOpen(resolved);
      return resolved;
    });
  }, []);
  const [canShowPanel, setCanShowPanel] = useState(false);

  const dispatch = useCallback((event: ModeEvent) => {
    setMode((current) => nextMode(current, event));
  }, []);

  useEffect(() => {
    // Rust never resends a subscription's initial value on its own -- it
    // arrives once, at subscribe time, and the emit loop can drain and
    // forward it before this listener even exists. Attach the listener
    // FIRST, then fetch the retained snapshot: nothing can slip through
    // the gap, because applyDelta is last-write-wins, so a delta that
    // arrives mid-fetch and also appears in the snapshot just gets applied
    // twice, harmlessly. Fetching first would risk the opposite.
    const stop = listen<Delta[]>("live://deltas", (event) => {
      setState((prev) => event.payload.reduce(applyDelta, prev));
      setLastSeen(Date.now());
    });

    invoke<Delta[]>("snapshot")
      .then((snapshot) => {
        if (snapshot.length === 0) return;
        setState((prev) => snapshot.reduce(applyDelta, prev));
        setLastSeen(Date.now());
      })
      .catch((err) => {
        console.error("failed to fetch initial snapshot", err);
      });

    return () => {
      stop.then((unlisten) => unlisten());
    };
  }, []);

  // Staleness is the absence of deltas, so no delta will ever arrive to
  // trigger the re-render that notices it. This forces the check.
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);

  const connected = lastSeen !== null && Date.now() - lastSeen <= STALE_MS;
  const panelVisible = panelOpen && !settingsOpen && connected && canShowPanel;

  const [folder, setFolder] = useState("");
  const [userLibrary, setUserLibrary] = useState<string | null>(null);
  const [connectorInstalled, setConnectorInstalled] = useState<boolean | null>(null);
  const [liveRunning, setLiveRunning] = useState(false);
  const liveRunningRef = useRef(false);
  liveRunningRef.current = liveRunning;
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus | null>(null);
  const [liveAudioSupported, setLiveAudioSupported] = useState(true);
  const [everConnected, setEverConnected] = useState(false);
  const [setupDone, setSetupDone] = useState(loadSetupDone);
  // Set only when the producer asks for a setup screen from a banner. The window
  // then opens on that screen whatever the derivation thinks, and clearing
  // it is the only way out -- so every path that sets it has one.
  const [wireCopied, setWireCopied] = useState(false);
  const [forcedStep, setForcedStep] = useState<SetupStep | null>(null);

  const refreshConnector = useCallback(() => {
    invoke<{ folder: string; installed: boolean; user_library?: string | null }>("connector_status")
      .then((s) => {
        setFolder(s.folder);
        setConnectorInstalled(s.installed);
        setUserLibrary(s.user_library ?? null);
      })
      .catch((err) => console.error("failed to read connector status", err));
  }, []);

  useEffect(refreshConnector, [refreshConnector]);

  useEffect(() => {
    invoke<ConnectionStatus>("connection_status")
      .then(setConnectionStatus)
      .catch(() => {});
    getLiveAudioStatus()
      .then((s) => {
        if (s && typeof s.supported === "boolean") setLiveAudioSupported(s.supported);
      })
      .catch(() => {});
  }, []);

  // A version mismatch means the app updated and the part inside Live did
  // not, and reinstalling is the fix -- the same fix as a missing
  // connector, so it is the same step.
  const connectorCurrent =
    state.scriptVersion === null || state.scriptVersion === wireVersion.version;
  const connectorCurrentRef = useRef(connectorCurrent);
  connectorCurrentRef.current = connectorCurrent;
  const deltasArriving = wireReady(connected, state.scriptVersion, wireVersion.version);

  useEffect(() => {
    if (deltasArriving) {
      setEverConnected(true);
      setWireCopied(false);
    }
  }, [deltasArriving]);

  const facts: SetupFacts = {
    connectorInstalled: connectorInstalled ?? true,
    connectorCurrent,
    connectorCopied: wireCopied,
    liveRunning,
    deltasArriving,
    everConnected,
    hasAccount: account.view != null && !["signed_out", "invitation_required"].includes(account.view.access),
    hasAccess: account.view?.access === "active" || account.view?.access === "development",
    experienceChosen: experience.experience != null,
  };

  const setupNeeded = needsSetup({ connectorInstalled, connectorCurrent, setupDone });
  const setupOpen = setupNeeded || forcedStep !== null;
  const step = forcedStep ?? currentStep(facts);

  // Bring the setup window forward when Live connects while the producer is
  // inside Live's Settings window, and record setup step transitions.
  const prevStepRef = useRef<SetupStep>(step);
  const stepEnteredAtRef = useRef<number>(Date.now());
  const setupStartedAtRef = useRef<number>(Date.now());
  const setupTrackedRef = useRef<boolean>(false);
  useEffect(() => {
    if (!setupOpen) {
      setupTrackedRef.current = false;
      prevStepRef.current = step;
      return;
    }
    const now = Date.now();
    if (!setupTrackedRef.current) {
      setupTrackedRef.current = true;
      prevStepRef.current = step;
      stepEnteredAtRef.current = now;
      setupStartedAtRef.current = now;
      trackOnboarding({ event: "setup_opened", to_step: step });
      return;
    }
    const prev = prevStepRef.current;
    if (prev !== step) {
      const elapsed_ms = now - stepEnteredAtRef.current;
      prevStepRef.current = step;
      stepEnteredAtRef.current = now;
      trackOnboarding({ event: "step_changed", from_step: prev, to_step: step, elapsed_ms });
      if (step === "connected" && (prev === "open_live" || prev === "control_surface")) {
        invoke("focus_window").catch(() => {});
      }
    }
  }, [setupOpen, step]);

  // What is actually on screen. `mode` is the state machine's answer and
  // setup is not one of its events, so the two are reconciled here rather
  // than by a render guard that can fail both ways -- which is how a
  // forced setup used to leave the app rendering a pill into a 44px window
  // with no way out.
  const view: WindowMode = settingsOpen ? "card" : setupOpen ? "setup" : mode === "setup" ? "card" : mode;

  const dockCardOnEntry = useRef(false);

  const finishSetup = useCallback(() => {
    trackOnboarding({
      event: "setup_finished",
      to_step: "done",
      elapsed_ms: Date.now() - setupStartedAtRef.current,
    });
    setSetupDone(true);
    saveSetupDone(true);
    setForcedStep(null);
    // Only dock right when transitioning directly out of the centered setup
    // window, not if the producer finished setup while Settings was open.
    if (!settingsOpenRef.current) dockCardOnEntry.current = true;
    dispatch({ type: "setup_finished" });
  }, [dispatch]);

  useEffect(() => {
    if (setupOpen) setMode("setup");
    else dispatch({ type: "setup_finished" });
  }, [setupOpen, dispatch]);

  // Setup has no "done" screen. Acknowledging the connected screen
  // records installation and hands over to the card.
  useEffect(() => {
    if (setupNeeded && forcedStep === null && step === "done") finishSetup();
  }, [setupNeeded, forcedStep, step, finishSetup]);

  // Polled only while setup is on screen. Once the producer is past it there is
  // nothing to decide, and a process scan every two seconds forever is a
  // cost with no buyer.
  useEffect(() => {
    if (!setupOpen) return;
    const poll = () => {
      invoke<boolean>("live_is_running")
        .then((running) => {
          setLiveRunning(running);
          // Once Live quits after a fresh install, clear the restart wait so
          // reopening Live moves to the Control Surface instructions. Keep it
          // set while a version-mismatch upgrade is still waiting for the new
          // script to report in.
          if (!running && connectorCurrentRef.current) setWireCopied(false);
        })
        .catch(() => setLiveRunning(false));
      refreshConnector();
    };
    poll();
    const id = setInterval(poll, 2000);
    return () => clearInterval(id);
  }, [setupOpen, refreshConnector]);

  // The producer opened the Control Surface step from the "not connected" banner.
  // Traffic arriving is exactly the thing they went there to fix, so the
  // screen has done its job and the card comes back on its own.
  useEffect(() => {
    if (forcedStep === "control_surface" && connected) setForcedStep(null);
  }, [forcedStep, connected]);

  // Rules run against every state change; `offer` is what stops a true
  // observation reappearing every two seconds.
  useEffect(() => {
    setNudges((n) => offer(n, unnamedTracks(state), Date.now()));
  }, [state]);

  const nudge = nudges.current;
  // A nudge never opens the card: it is unprompted, and taking the screen
  // from someone mid-take is the most intrusive thing this app could do. It
  // announces itself with the pill's glow instead, which means it MUST set
  // unread -- without this a nudge arriving while the card is shut is
  // completely silent until the producer happens to open it.
  //
  // viewRef rather than a `view` dependency: this must fire when a nudge
  // arrives, not every time the view changes while one is still on screen.
  const viewRef = useRef(view);
  viewRef.current = view;
  useEffect(() => {
    if (nudge !== null && viewRef.current !== "card") setUnread(true);
  }, [nudge]);

  // Nothing is unread while the producer is looking at it. Without this the first
  // answer left `unread` true forever, and the blur rule -- which requires
  // !unread -- never collapsed the card again.
  useEffect(() => {
    if (view === "card" && !settingsOpen) setUnread(false);
  }, [view, settingsOpen]);

  useEffect(() => {
    const stopSettings = listen("menu://settings", () => {
      setSettingsOpen(true);
      dispatch({ type: "settings_opened" });
    });
    const stopShow = listen("menu://show", () => {
      dispatch({ type: "pill_clicked" });
    });
    return () => {
      stopSettings.then((unlisten) => unlisten());
      stopShow.then((unlisten) => unlisten());
    };
  }, [dispatch]);

  const expanded = view === "card" && panelVisible;
  const expandedRef = useRef(false);
  expandedRef.current = expanded;

  const quitApp = useCallback(() => {
    void invoke("quit_app").catch(() => {});
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey) {
        if (e.key.toLowerCase() === "q") {
          e.preventDefault();
          quitApp();
          return;
        }
        if (e.key === ",") {
          e.preventDefault();
          setSettingsOpen(true);
          dispatch({ type: "settings_opened" });
          return;
        }
      }
      if (e.key !== "Escape") return;
      // One step back at a time: Escape leaves Settings, then the Set panel,
      // before collapsing the card to the pill.
      if (settingsOpenRef.current) setSettingsOpen(false);
      else if (expandedRef.current) setPanelOpen(false);
      else dispatch({ type: "escape" });
    };
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("keydown", onKey);
    };
  }, [dispatch, quitApp, setPanelOpen]);

  // The card's ceiling is one number, owned by MODE_GEOMETRY and published
  // to CSS here. Card.css used to say 100vh, which clamped the card to the
  // window before it could be measured -- so the window could only shrink,
  // and a card reopened from the pill measured 44 and stayed 44.
  useLayoutEffect(() => {
    document.documentElement.style.setProperty("--card-max-height", `${CARD_MAX_HEIGHT}px`);
  }, []);

  // Conversation updates its own state during a set switch, without rendering
  // App. Observe the root so its new content resizes the native window now.
  const root = useRef<HTMLDivElement>(null);
  const [measured, setMeasured] = useState<Measured | null>(null);
  useLayoutEffect(() => {
    const element = root.current;
    if (element === null) return;
    const measure = () => {
      const geometry = MODE_GEOMETRY[view];
      const height = Math.ceil(
        geometry.height ?? Math.min(element.scrollHeight, geometry.maxHeight ?? Infinity),
      );
      setMeasured((prev) =>
        prev !== null && prev.view === view && prev.height === height && (prev.expanded ?? false) === expanded
          ? prev
          : { view, height, expanded },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, [view, expanded]);

  // Resize before the frame paints, so the window never shows a card at
  // the pill's size or the reverse.
  //
  // The dependencies are load-bearing. The 1s staleness tick re-renders
  // this component for the life of the process; an unconditional apply
  // called set_window_mode on every one of those ticks, which re-centred
  // the setup window a second after the producer dragged it and enumerated their
  // monitors once a second forever.
  const centredFor = useRef<WindowMode | null>(null);
  useLayoutEffect(() => {
    // Returns null while `measured` still describes the mode we just left --
    // applying it there resized the incoming window to the outgoing
    // content, one visibly wrong frame per transition. See geometryApply.
    const apply = geometryApply(view, measured, centredFor.current, expanded, dockCardOnEntry.current);
    if (apply === null) return;
    centredFor.current = view;
    if (view === "card" && apply.dockRight) dockCardOnEntry.current = false;
    invoke("set_window_mode", apply).catch((err) =>
      console.error("failed to apply window mode", err),
    );
  }, [view, measured, expanded]);

  const trackNames = Object.keys(state.tracks)
    .map(Number)
    .sort((a, b) => a - b)
    .map((i) => state.tracks[i].name ?? "");

  return (
    <BusyContext.Provider value={busy}>
    <div ref={root}>
      {view === "setup" && (
        <Setup
          account={account}
          experience={experience}
          step={step}
          folder={folder}
          userLibrary={userLibrary}
          liveRunning={liveRunning}
          restartingLive={wireCopied}
          connectionStatus={connectionStatus}
          liveAudioSupported={liveAudioSupported}
          trackCount={trackNames.length}
          trackNames={trackNames}
          onFactsChanged={() => {
            refreshConnector();
            setWireCopied(liveRunningRef.current || !connectorCurrentRef.current);
            // The producer came here from a banner to reinstall. The install is
            // done, so the force is spent -- otherwise this screen would
            // be the only thing they could ever see again.
            setForcedStep(null);
          }}
          onChangeLibrary={() => setForcedStep("install")}
          onExit={forcedStep !== null ? () => setForcedStep(null) : undefined}
          onQuit={quitApp}
        />
      )}
      {/* Mounted whether or not it is showing. The conversation lives in
          here: the thread the producer reads and the history the model is sent both
          survive a collapse to the pill only if the component does. */}
      <div className={view === "card" ? undefined : "card-slot--hidden"}>
        <Card
          visible={view === "card"}
          account={account}
          experience={experience}
          updates={updates}
          onOpenSettings={() => setSettingsOpen(true)}
          onQuit={quitApp}
          state={state}
          lastSeen={lastSeen}
          connected={connected}
          nudge={nudge}
          onDismissNudge={(id) => setNudges((n) => dismiss(n, id))}
          onTurnRunningChange={setTurnRunning}
          onAnswer={() => {
            // Unread only if the producer was not watching it arrive. The card is not
            // reopened either way -- see nextMode's pill_clicked comment.
            if (view !== "card") setUnread(true);
          }}
          onCollapse={() => dispatch({ type: "chevron_closed" })}
          onShowSetup={setForcedStep}
          settingsOpen={settingsOpen}
          onCloseSettings={() => setSettingsOpen(false)}
          panelOpen={panelOpen}
          onTogglePanel={() => setPanelOpen((open) => !open)}
          onCanShowPanelChange={setCanShowPanel}
        />
      </div>
      {view === "pill" && (
        <Pill
          state={pillState({ connected, unread, turnRunning })}
          onClick={() => {
            setUnread(false);
            dispatch({ type: "pill_clicked" });
          }}
        />
      )}
    </div>
    </BusyContext.Provider>
  );
}
