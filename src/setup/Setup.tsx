import "./Setup.css";
import { SetupStep } from "./step";
import {
  ConnectedScreen,
  ControlSurfaceScreen,
  InstallScreen,
  OpenLiveScreen,
} from "./screens";
import { AccountState } from "../model/account";
import { ExperienceState } from "../model/experience";
import { AccountPanel } from "../ui/AccountPanel";
import { ConnectionStatus } from "../ui/Connection";

const TICK: Record<SetupStep, number> = {
  install: 0,
  open_live: 0,
  control_surface: 0,
  connected: 1,
  account: 2,
  plan: 3,
  done: 3,
};

export function Setup({
  account,
  experience,
  step,
  folder,
  userLibrary = null,
  liveRunning = false,
  restartingLive = false,
  connectionStatus = null,
  liveAudioSupported = true,
  trackCount,
  trackNames,
  onFactsChanged,
  onChangeLibrary,
  onExit,
  onQuit,
}: {
  account: AccountState;
  experience: ExperienceState;
  step: SetupStep;
  folder: string;
  userLibrary?: string | null;
  liveRunning?: boolean;
  restartingLive?: boolean;
  connectionStatus?: ConnectionStatus | null;
  liveAudioSupported?: boolean;
  trackCount: number;
  trackNames: string[];
  onFactsChanged: () => void;
  onChangeLibrary?: () => void;
  /** Present only when the producer opened setup from a banner rather than because
      first run is unfinished. Then this is their way back to the card. */
  onExit?: () => void;
  onQuit?: () => void;
}) {
  const here = TICK[step];
  // When the producer is already signed in without active access (for example a
  // lapsed account), show 4 steps from the start so the plan step is never a surprise.
  const signedIn =
    account.view !== null && !["signed_out", "invitation_required"].includes(account.view.access);
  const hasAccess =
    account.view?.access === "active" || account.view?.access === "development";
  const totalSteps = step === "plan" || (signedIn && !hasAccess) ? 4 : 3;
  const ticks = totalSteps === 4 ? [0, 1, 2, 3] : [0, 1, 2];

  return (
    <div className="setup" data-tauri-drag-region>
      <div className="setup__bar">
        {ticks.map((i) => (
          <span
            key={i}
            className={`setup__tick ${
              i < here ? "setup__tick--done" : i === here ? "setup__tick--here" : ""
            }`}
          />
        ))}
      </div>
      {/* "done" is deliberately absent: App finishes setup rather than
          rendering it, so this component never sees that step. */}
      <div className="setup__main">
        {step === "install" && (
          <InstallScreen
            folder={folder}
            userLibrary={userLibrary}
            totalSteps={totalSteps}
            onInstalled={onFactsChanged}
          />
        )}
        {step === "open_live" && (
          <OpenLiveScreen
            liveRunning={liveRunning}
            restarting={restartingLive}
            connectionStatus={connectionStatus}
            totalSteps={totalSteps}
          />
        )}
        {step === "control_surface" && (
          <ControlSurfaceScreen
            folder={folder}
            userLibrary={userLibrary}
            connectionStatus={connectionStatus}
            totalSteps={totalSteps}
            onChangeLibrary={onChangeLibrary}
          />
        )}
        {step === "connected" && (
          <ConnectedScreen
            trackCount={trackCount}
            trackNames={trackNames}
            experience={experience}
            liveAudioSupported={liveAudioSupported}
            totalSteps={totalSteps}
          />
        )}
        {step === "account" && (
          <>
            <div className="setup__label">Step 3 of {totalSteps}</div>
            <AccountPanel account={account} onboarding />
          </>
        )}
        {step === "plan" && (
          <>
            <div className="setup__label">Step 4 of 4</div>
            <AccountPanel account={account} onboarding />
          </>
        )}
      </div>
      {onExit !== undefined && (
        <div className="setup__footer">
          <button className="setup__secondary" onClick={onExit}>
            Back to Mixing Pal
          </button>
        </div>
      )}
      {/* Placed after main content so it is not the first Tab stop, and omitted
          when Back to Mixing Pal is available so × never reads as "go back". */}
      {onQuit && onExit === undefined && (
        <button
          type="button"
          className="setup__close"
          aria-label="Quit Mixing Pal"
          title="Quit Mixing Pal (⌘Q)"
          onClick={onQuit}
        >
          ×
        </button>
      )}
    </div>
  );
}
