import { useBusyState, beginMutation } from "../model/updates";
import { useEffect, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { EXPERIENCES, ExperienceState } from "../model/experience";
import { ConnectionStatus } from "../ui/Connection";
import { SupportContact } from "../ui/ReportProblem";
import { classifyInstallError, classifyOpenLiveError, trackOnboarding } from "../model/onboardingEvents";

const WAIT_HELP_MS = 45_000;

function useSlowWaitHelp(active: boolean): boolean {
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (!active) {
      setShow(false);
      return;
    }
    const id = setTimeout(() => setShow(true), WAIT_HELP_MS);
    return () => clearTimeout(id);
  }, [active]);
  return show;
}

function PortConflict({ status }: { status: ConnectionStatus | null }) {
  if (status?.status !== "bind_failed") return null;
  return (
    <div className="setup__error" role="alert">
      <b>Port {status.port} is already in use.</b> Something else is using Mixing Pal's
      Ableton port — usually AbletonOSC or a second copy of Mixing Pal. Close it, then
      reopen Mixing Pal.
    </div>
  );
}

/** Every screen after "install" names the connector as Live shows it. */
export function InstallScreen({
  folder,
  userLibrary = null,
  totalSteps = 3,
  onInstalled,
}: {
  folder: string;
  userLibrary?: string | null;
  totalSteps?: number;
  onInstalled: () => void;
}) {
  const operations = useBusyState();
  const [busy, setBusy] = useState(false);
  const [picking, setPicking] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [customLibrary, setCustomLibrary] = useState<string | null>(null);
  const [needsLibrary, setNeedsLibrary] = useState(false);

  const chosenLibrary = customLibrary ?? userLibrary;

  async function pickFolder() {
    if (picking || busy || operations.install) return;
    setPicking(true);
    setError(null);
    try {
      const picked = await invoke<string | null>("pick_user_library");
      if (picked && picked.trim() !== "") {
        setCustomLibrary(picked.trim());
        setNeedsLibrary(false);
      }
    } catch (e) {
      setError(String(e));
    } finally {
      setPicking(false);
    }
  }

  async function install() {
    if (!beginMutation(operations, "wireInstall")) return;
    setBusy(true);
    setError(null);
    try {
      await invoke("install_connector", {
        userLibrary: customLibrary,
      });
      trackOnboarding({ event: "install_ok" });
      onInstalled();
    } catch (e) {
      setError(String(e));
      trackOnboarding({ event: "install_failed", error_kind: classifyInstallError(e) });
      // The one failure the producer can fix themselves: their User Library is
      // somewhere other than the default location.
      setNeedsLibrary(true);
    } finally {
      setBusy(false);
      operations.wireInstall = false;
    }
  }

  return (
    <>
      <div className="setup__label">Step 1 of {totalSteps}</div>
      <h1 className="setup__title">Add Mixing Pal to Live.</h1>
      <p className="setup__body">
        It's a small connector that goes in your Ableton User Library. Nothing else on
        your computer changes. Requires Ableton Live 12.
      </p>
      {error !== null && (
        <div className="setup__error" role="alert">
          {error}
        </div>
      )}
      {chosenLibrary !== null && (
        <div className="setup__path-row">
          <span className="setup__path" title={chosenLibrary}>
            {chosenLibrary}
          </span>
          <button
            type="button"
            className="setup__link"
            onClick={() => void pickFolder()}
            disabled={picking || busy || operations.install}
          >
            {picking ? "Choosing…" : "Change folder"}
          </button>
        </div>
      )}
      <div className="setup__actions">
        <button
          className="setup__primary"
          onClick={() => void install()}
          disabled={busy || picking || operations.install}
        >
          {busy ? "Installing…" : needsLibrary ? "Try again" : "Install the connector"}
        </button>
        {(chosenLibrary === null || needsLibrary) && (
          <button
            type="button"
            className="setup__outline"
            onClick={() => void pickFolder()}
            disabled={picking || busy || operations.install}
          >
            {picking ? "Choosing…" : "Choose User Library folder…"}
          </button>
        )}
      </div>
      <p className="setup__note">
        It shows up in Live as <b>{folder}</b>. If Live is open, save your set first —
        Live needs a quick restart after this.
      </p>
    </>
  );
}

export function OpenLiveScreen({
  liveRunning = false,
  restarting = false,
  connectionStatus = null,
  totalSteps = 3,
}: {
  liveRunning?: boolean;
  restarting?: boolean;
  connectionStatus?: ConnectionStatus | null;
  totalSteps?: number;
}) {
  const [opening, setOpening] = useState(false);
  const [openError, setOpenError] = useState<string | null>(null);
  const showHelp = useSlowWaitHelp(true);
  const isRestart = restarting && liveRunning;

  async function openLive() {
    if (opening) return;
    setOpening(true);
    setOpenError(null);
    try {
      await invoke("open_ableton_live");
    } catch (e) {
      setOpenError(String(e));
      trackOnboarding({ event: "open_live_failed", error_kind: classifyOpenLiveError(e) });
    } finally {
      setOpening(false);
    }
  }

  return (
    <>
      <div className="setup__label">Step 1 of {totalSteps}</div>
      <h1 className="setup__title">
        {isRestart ? "Restart Ableton Live." : "Now open Ableton Live."}
      </h1>
      <p className="setup__body">
        {isRestart
          ? "Save your set first, then quit Live and open it again. Live only looks for new connectors when it starts."
          : "Live only looks for new connectors when it starts. If Live is open, save your set, quit it, and open it again."}
      </p>
      <PortConflict status={connectionStatus} />
      {openError !== null && (
        <div className="setup__error" role="alert">
          {openError}
        </div>
      )}
      {!liveRunning && (
        <div className="setup__actions">
          <button
            type="button"
            className="setup__primary"
            onClick={() => void openLive()}
            disabled={opening}
          >
            {opening ? "Opening Live…" : "Open Ableton Live"}
          </button>
        </div>
      )}
      <div className="setup__waiting">
        <span className="setup__waiting-dot" />
        {isRestart ? "Waiting for Live to quit…" : "Waiting for Live…"}
      </div>
      {showHelp && (
        <div className="setup__help">
          <p className="setup__note">
            Still waiting? Make sure you are running Ableton Live 12, then quit Live
            completely (⌘Q) and reopen it.
          </p>
          <SupportContact />
        </div>
      )}
    </>
  );
}

export function ControlSurfaceScreen({
  folder,
  userLibrary = null,
  connectionStatus = null,
  totalSteps = 3,
  onChangeLibrary,
}: {
  folder: string;
  userLibrary?: string | null;
  connectionStatus?: ConnectionStatus | null;
  totalSteps?: number;
  onChangeLibrary?: () => void;
}) {
  const showHelp = useSlowWaitHelp(true);

  return (
    <>
      <div className="setup__label">Step 1 of {totalSteps}</div>
      <h1 className="setup__title">Turn it on in Live.</h1>
      <p className="setup__body">
        Open Live's <b>Settings → Link, Tempo &amp; MIDI</b> (called{" "}
        <b>Preferences</b> in Live 12.0 and earlier), and choose <b>{folder}</b> as a
        Control Surface.
      </p>
      <PortConflict status={connectionStatus} />
      <img
        className="setup__shot"
        src="/control-surface.png"
        alt={`Live's Link, Tempo and MIDI settings, with ${folder} chosen as a Control Surface and Input and Output left as None`}
      />
      {/* The thing people get wrong, and the reason this screen has a
          callout rather than just a picture. */}
      <div className="setup__callout">Leave Input and Output set to None.</div>
      <div className="setup__waiting">
        <span className="setup__waiting-dot" />
        Waiting for Live to connect…
      </div>
      <p className="setup__note">
        Is {folder} missing from the list? Quit Live and open it again.
        {onChangeLibrary !== undefined && (
          <>
            {" "}
            <button
              type="button"
              className="setup__link"
              onClick={onChangeLibrary}
              title={userLibrary ? `Installed in ${userLibrary}` : undefined}
            >
              My User Library is somewhere else
            </button>
          </>
        )}
      </p>
      {showHelp && (
        <div className="setup__help">
          <p className="setup__note">
            Still not connecting? Check that you are on Ableton Live 12, Input and Output
            are set to None, and no other AbletonOSC script is active.
          </p>
          <SupportContact />
        </div>
      )}
    </>
  );
}

export function ConnectedScreen({
  trackCount,
  trackNames,
  experience,
  liveAudioSupported = true,
  totalSteps = 3,
}: {
  trackCount: number;
  trackNames: string[];
  experience: ExperienceState;
  liveAudioSupported?: boolean;
  totalSteps?: number;
}) {
  const named = trackNames.filter((n) => n.trim() !== "").slice(0, 4);
  return (
    <>
      <div className="setup__label">Step 2 of {totalSteps}</div>
      <h1 className="setup__title">
        <span className="setup__ok-dot" />
        Connected.
      </h1>
      {/* Proof, and the moment the setup pays for itself. This is the one
          place in the product where mirroring Live earns its keep. */}
      <p className="setup__body">
        {trackCount > 0 ? (
          <>
            I can see <b>{trackCount} {trackCount === 1 ? "track" : "tracks"}</b>
            {named.length > 0 && <>: {named.join(", ")}…</>}
          </>
        ) : (
          "Connected to your Ableton Live set."
        )}
      </p>
      {/* Sets clear expectations before chat starts: Mixing Pal reads Live's
          settings directly, and audio listening is an explicit opt-in toggle. */}
      <p className="setup__body">
        I read your Live set: tracks, devices, volume, routing, and notes.{" "}
        {liveAudioSupported
          ? "I don't hear your audio by default. Turn on Listen in the top bar anytime you want me to measure what Live is playing."
          : "I don't hear your audio unless you attach a mix export under Set."}
      </p>
      {/* Picking a level is how the producer moves on; it finishes setup. */}
      <h2 className="setup__question">How do you work in Live?</h2>
      <p className="setup__body">This sets which words I use. You can change it later in Settings.</p>
      <div className="setup__choices">
        {EXPERIENCES.map((option) => (
          <button
            key={option.value}
            className="setup__choice"
            onClick={() => void experience.choose(option.value)}
          >
            <span className="setup__choice-label">{option.label}</span>
            <span className="setup__choice-hint">{option.hint}</span>
          </button>
        ))}
      </div>
      {experience.error !== null && <div className="setup__error">{experience.error}</div>}
    </>
  );
}
