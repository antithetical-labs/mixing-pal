import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { ReportProblem } from "./ReportProblem";
import { ReportTarget } from "../model/reports";
import { UpdateNotice } from "./UpdateNotice";
import { Updates } from "../model/updates";
import "./Card.css";
import { SetState } from "../live/model";
import { Nudge } from "../rules/nudges";
import { SetupStep } from "../setup/step";
import { Header } from "./Header";
import { Noticed } from "./Noticed";
import { Conversation, SetContextSummary } from "./Conversation";
import { Connection } from "./Connection";
import { Advanced } from "./Advanced";
import { AccountState } from "../model/account";
import { ExperienceState } from "../model/experience";
import { LiveAudioStatus, getLiveAudioStatus, openAudioCaptureSettings, setLiveAudioEnabled } from "../model/liveAudio";
import { trackListenOnboardingOnce } from "../model/onboardingEvents";
import {
  MAX_ACTIVE_REFERENCES,
  ReferenceSummary,
  deleteReference,
  listReferences,
  pickReference,
  setActiveReferences,
  updateReference,
} from "../model/references";
import { AccountPanel } from "./AccountPanel";

const useIsomorphicLayoutEffect = typeof window !== "undefined" ? useLayoutEffect : useEffect;
const LISTEN_PRIMED_KEY = "copilot.listenPrimed";

function loadListenPrimed(): boolean {
  try {
    return localStorage.getItem(LISTEN_PRIMED_KEY) === "1";
  } catch {
    return false;
  }
}

function saveListenPrimed(): void {
  try {
    localStorage.setItem(LISTEN_PRIMED_KEY, "1");
  } catch {
    // Best-effort only.
  }
}

const EMPTY_SET_CONTEXT: SetContextSummary = {
  ready: false,
  hasGoal: false,
  hasBounce: false,
  noteCount: 0,
};

export function Card({
  account,
  experience,
  updates,
  onOpenSettings,
  onQuit,
  visible = true,
  state,
  lastSeen,
  connected,
  nudge,
  onDismissNudge,
  onTurnRunningChange,
  onAnswer,
  onCollapse,
  onShowSetup,
  settingsOpen,
  onCloseSettings,
  panelOpen = false,
  onPanelOpenChange,
  onCanShowPanelChange,
}: {
  account: AccountState;
  experience: ExperienceState;
  updates?: Updates;
  onOpenSettings?: () => void;
  onQuit?: () => void;
  visible?: boolean;
  state: SetState;
  lastSeen: number | null;
  connected: boolean;
  nudge: Nudge | null;
  onDismissNudge: (id: string) => void;
  onTurnRunningChange: (running: boolean) => void;
  onAnswer: () => void;
  onCollapse: () => void;
  onShowSetup: (step: SetupStep) => void;
  settingsOpen: boolean;
  onCloseSettings: () => void;
  panelOpen?: boolean;
  onPanelOpenChange?: (open: boolean) => void;
  onCanShowPanelChange?: (canShow: boolean) => void;
}) {
  const [report, setReport] = useState<(ReportTarget & { accountId: string; email: string }) | null>(null);
  const [liveAudio, setLiveAudio] = useState<LiveAudioStatus | null>(null);
  const [togglingLiveAudio, setTogglingLiveAudio] = useState(false);
  const [listenPrimerOpen, setListenPrimerOpen] = useState(false);
  const [listenError, setListenError] = useState<string | null>(null);
  const [awaitingAudioSettings, setAwaitingAudioSettings] = useState(false);
  const [references, setReferences] = useState<ReferenceSummary[]>([]);
  const [activeRefIds, setActiveRefIds] = useState<string[]>([]);
  const activeRefIdsRef = useRef<string[]>([]);
  const [refsSaveSeq, setRefsSaveSeq] = useState(0);
  const [setContext, setSetContext] = useState<SetContextSummary>(EMPTY_SET_CONTEXT);

  function applyActiveRefIds(ids: string[]) {
    activeRefIdsRef.current = ids;
    setActiveRefIds(ids);
  }

  useEffect(() => {
    let cancelled = false;
    listReferences().then(
      (lib) => {
        if (!cancelled && lib && Array.isArray(lib.tracks)) {
          setReferences(lib.tracks);
          applyActiveRefIds(Array.isArray(lib.active_ids) ? lib.active_ids : []);
        }
      },
      () => {},
    );
    return () => { cancelled = true; };
  }, [connected]);

  async function handleAddReference() {
    const added = await pickReference();
    if (!added) return;
    setReferences((prev) => [added, ...prev.filter((t) => t.id !== added.id)]);
    const current = activeRefIdsRef.current;
    if (current.length < MAX_ACTIVE_REFERENCES && !current.includes(added.id)) {
      const next = [...current, added.id];
      activeRefIdsRef.current = next;
      const confirmed = await setActiveReferences(next);
      applyActiveRefIds(confirmed);
      setRefsSaveSeq((n) => n + 1);
    }
  }

  async function handleToggleReference(id: string) {
    const current = activeRefIdsRef.current;
    const next = current.includes(id)
      ? current.filter((x) => x !== id)
      : [...current, id];
    activeRefIdsRef.current = next;
    const confirmed = await setActiveReferences(next);
    applyActiveRefIds(confirmed);
    setRefsSaveSeq((n) => n + 1);
  }

  async function handleUpdateReference(id: string, name: string, note: string) {
    const updated = await updateReference(id, name, note);
    setReferences((prev) => prev.map((t) => (t.id === id ? updated : t)));
  }

  async function handleDeleteReference(id: string) {
    const wasActive = activeRefIdsRef.current.includes(id);
    const nextActive = await deleteReference(id);
    setReferences((prev) => prev.filter((t) => t.id !== id));
    applyActiveRefIds(nextActive);
    if (wasActive) setRefsSaveSeq((n) => n + 1);
  }

  const activeReferences = activeRefIds
    .map((id) => references.find((t) => t.id === id))
    .filter((t): t is ReferenceSummary => t !== undefined);

  useIsomorphicLayoutEffect(() => {
    // load_thread clears the native store. Drop the old labels before the new set paints.
    if (setContext.ready) {
      setLiveAudio((s) => s?.enabled
        ? { ...s, captures: [], mix_capture_count: 0, has_mix_bars: false, hearing_audio: false }
        : s);
    }
    let cancelled = false;
    getLiveAudioStatus().then(
      (s) => { if (!cancelled && s && typeof s.supported === "boolean") setLiveAudio(s); },
      () => {},
    );
    return () => { cancelled = true; };
  }, [connected, setContext.ready]);

  useEffect(() => {
    if (!liveAudio?.enabled || !setContext.ready) return;
    let cancelled = false;
    const id = setInterval(() => {
      getLiveAudioStatus().then(
        (s) => { if (!cancelled && s && typeof s.supported === "boolean") setLiveAudio(s); },
        () => {},
      );
    }, 600);
    return () => {
      cancelled = true;
      clearInterval(id);
    };
  }, [liveAudio?.enabled, setContext.ready]);

  useEffect(() => {
    if (!listenPrimerOpen) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector("dialog[open]")) return;
      e.preventDefault();
      e.stopPropagation();
      setListenPrimerOpen(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [listenPrimerOpen]);

  useEffect(() => {
    if (!awaitingAudioSettings || !liveAudio?.enabled) return;
    const onFocus = () => {
      setAwaitingAudioSettings(false);
      setLiveAudioEnabled(true)
        .then((next) => {
          if (next && typeof next.supported === "boolean") setLiveAudio(next);
        })
        .catch(() => {});
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [awaitingAudioSettings, liveAudio?.enabled]);

  useEffect(() => {
    if (liveAudio?.enabled && liveAudio.permission_needed) {
      trackListenOnboardingOnce("listen_permission_needed");
    }
    if (liveAudio?.enabled && liveAudio.hearing_audio) {
      trackListenOnboardingOnce("listen_heard");
    }
  }, [liveAudio?.enabled, liveAudio?.permission_needed, liveAudio?.hearing_audio]);

  async function applyLiveAudio(enabled: boolean) {
    if (togglingLiveAudio || !liveAudio?.supported) return;
    setTogglingLiveAudio(true);
    setListenError(null);
    try {
      const next = await setLiveAudioEnabled(enabled);
      if (next && typeof next.supported === "boolean") {
        setLiveAudio(next);
        if (enabled && next.enabled) trackListenOnboardingOnce("listen_on");
      }
    } catch (e) {
      setListenError(typeof e === "string" ? e : `Could not change listening: ${String(e)}`);
    } finally {
      setTogglingLiveAudio(false);
    }
  }

  async function toggleLiveAudio() {
    if (togglingLiveAudio || !liveAudio?.supported) return;
    if (!liveAudio.enabled && !loadListenPrimed()) {
      const nextOpen = !listenPrimerOpen;
      setListenPrimerOpen(nextOpen);
      if (nextOpen) trackListenOnboardingOnce("listen_primed");
      return;
    }
    setListenPrimerOpen(false);
    await applyLiveAudio(!liveAudio.enabled);
  }

  async function enableLiveAudio() {
    if (!connected || togglingLiveAudio || !liveAudio?.supported || liveAudio.enabled) return;
    if (!loadListenPrimed()) {
      if (!listenPrimerOpen) {
        setListenPrimerOpen(true);
        trackListenOnboardingOnce("listen_primed");
      }
      return;
    }
    setListenPrimerOpen(false);
    await applyLiveAudio(true);
  }

  async function confirmListenPrimer() {
    saveListenPrimed();
    setListenPrimerOpen(false);
    await applyLiveAudio(true);
  }
  const openReport = account.view?.id && account.view.email ? (target: ReportTarget) =>
    setReport({ ...target, accountId: account.view!.id!, email: account.view!.email! }) : undefined;
  useEffect(() => { setReport(null); }, [account.view?.id]);
  const activeReport = report?.accountId === account.view?.id ? report : null;
  // Until the member can use chat, the account panel holds the whole card:
  // signing in, picking a plan, fixing a payment, or reading that access was revoked.
  const needsAccount =
    account.view === null ||
    account.view.access === "signed_out" ||
    account.view.access === "invitation_required" ||
    account.view.access === "plan_required" ||
    account.view.access === "revoked";

  const canShowPanel = !needsAccount && connected && !settingsOpen && setContext.ready;
  const panelVisible = panelOpen && canShowPanel;
  const panelToggleRef = useRef<HTMLButtonElement>(null);
  const wasPanelVisibleRef = useRef(panelVisible);

  // Sync readiness before paint so App measures and resizes in one commit.
  useIsomorphicLayoutEffect(() => {
    onCanShowPanelChange?.(!needsAccount && setContext.ready);
  }, [needsAccount, setContext.ready, onCanShowPanelChange]);

  // Restore focus to the Set toggle when closing the panel leaves focus inside
  // the now-hidden panel or dropped to document.body.
  useEffect(() => {
    const wasVisible = wasPanelVisibleRef.current;
    wasPanelVisibleRef.current = panelVisible;
    if (wasVisible && !panelVisible && canShowPanel) {
      const active = document.activeElement;
      const panelEl = document.getElementById("set-panel");
      if (
        active === null ||
        active === document.body ||
        (panelEl !== null && panelEl.contains(active))
      ) {
        panelToggleRef.current?.focus();
      }
    }
  }, [panelVisible, canShowPanel]);

  const panelActive = setContext.hasBounce || activeReferences.length > 0;
  const contextParts: string[] = [];
  if (setContext.hasGoal) contextParts.push("goal");
  if (setContext.hasBounce) contextParts.push("mix export");
  if (activeReferences.length > 0) {
    contextParts.push(`${activeReferences.length} ref${activeReferences.length === 1 ? "" : "s"}`);
  }
  if (setContext.noteCount > 0) {
    contextParts.push(`${setContext.noteCount} note${setContext.noteCount === 1 ? "" : "s"}`);
  }
  const panelTitle =
    contextParts.length > 0
      ? `${panelVisible ? "Hide" : "Show"} set panel (${contextParts.join(", ")})`
      : panelVisible
        ? "Hide set panel"
        : "Goal, mix export, references, and notes for this set";

  const audioErrorText = listenError ?? liveAudio?.error ?? null;

  // One drag mechanism for the whole card: everything inside drags the
  // window, except buttons, inputs, and summaries (Tauri blocks those
  // itself), the answer and error text the producer may want to select, and the
  // scrollable body's own box, so the scrollbar thumb still scrolls. Each
  // exchange opts back in. See dragRegions.test.ts.
  return (
    <div
      className="card"
      data-panel-open={panelVisible ? "true" : undefined}
      data-tauri-drag-region="deep"
    >
      <Header
        connected={connected}
        onCollapse={onCollapse}
        showConnection={!needsAccount}
        liveAudio={settingsOpen ? null : liveAudio}
        togglingLiveAudio={togglingLiveAudio}
        onToggleLiveAudio={() => void toggleLiveAudio()}
        showPanelToggle={canShowPanel && onPanelOpenChange !== undefined}
        panelOpen={panelVisible}
        panelActive={panelActive}
        panelTitle={panelTitle}
        panelToggleRef={panelToggleRef}
        onTogglePanel={() => onPanelOpenChange?.(!panelOpen)}
        onOpenSettings={settingsOpen ? undefined : onOpenSettings}
        onQuit={onQuit}
      />
      {!needsAccount && connected && !settingsOpen && listenPrimerOpen && !liveAudio?.enabled && (
        <div className="card__audio-primer" role="region" aria-label="Live listening permission">
          <span>Listening stays on this Mac. macOS will ask once for System Audio Recording.</span>
          <div className="card__audio-primer-actions">
            <button
              type="button"
              className="card__audio-primer-go"
              disabled={togglingLiveAudio}
              onClick={() => void confirmListenPrimer()}
            >
              Continue
            </button>
            <button
              type="button"
              className="card__dismiss"
              aria-label="Cancel listening"
              onClick={() => setListenPrimerOpen(false)}
            >
              ×
            </button>
          </div>
        </div>
      )}
      {!needsAccount && connected && !settingsOpen && audioErrorText !== null && (
        <div className="card__audio-warn" role="alert">
          <span>{audioErrorText}</span>
        </div>
      )}
      {!needsAccount && connected && !settingsOpen && audioErrorText === null && liveAudio?.enabled && liveAudio.permission_needed && (
        <div className="card__audio-warn" role="status">
          <span>I hear nothing from Live. Press Play, or allow System Audio Recording.</span>
          <button
            type="button"
            className="card__audio-warn-action"
            onClick={() => {
              setAwaitingAudioSettings(true);
              trackListenOnboardingOnce("listen_settings_opened");
              void openAudioCaptureSettings();
            }}
          >
            Open System Settings
          </button>
        </div>
      )}
      {updates && onOpenSettings && <UpdateNotice view={updates.view}
        visible={visible && !settingsOpen && !needsAccount && !activeReport} onReview={onOpenSettings} />}
      {activeReport && <ReportProblem key={activeReport.accountId} target={activeReport} accountId={activeReport.accountId}
        email={activeReport.email} onClose={() => setReport(null)} />}
      {/* Settings replaces what is below the header, hiding the main pane
          rather than unmounting it so the conversation and any answer in
          flight stay intact. */}
      {settingsOpen && (
        <div className="card__settings">
          <Advanced state={state} onReport={openReport} updates={updates} account={account} experience={experience} scriptVersion={state.scriptVersion} onClose={onCloseSettings} onQuit={onQuit} />
        </div>
      )}
      <div className={`card__main${settingsOpen ? " card__main--hidden" : ""}`}>
      {needsAccount && <div className="card__account card__account--solo"><AccountPanel account={account} /></div>}
      <div className={`card__session${needsAccount ? " card__session--hidden" : ""}`}>
      {!needsAccount && <Connection lastSeen={lastSeen} scriptVersion={state.scriptVersion} onShowSetup={onShowSetup} />}
      {nudge !== null && connected && (
        <Noticed nudge={nudge} onDismiss={() => onDismissNudge(nudge.id)} />
      )}
      {/* Preserve the conversation through brief Live interruptions. */}
      <div className={`card__conversation${connected ? "" : " card__conversation--hidden"}`}>
        <Conversation
          account={account}
          onOpenSettings={onOpenSettings}
          onReport={openReport}
          connected={connected}
          state={state}
          liveAudio={liveAudio}
          panelOpen={panelVisible}
          onOpenReferences={onPanelOpenChange && (() => onPanelOpenChange(true))}
          references={references}
          activeRefIds={activeRefIds}
          activeReferences={activeReferences}
          refsSaveSeq={refsSaveSeq}
          onAddReference={handleAddReference}
          onToggleReference={handleToggleReference}
          onUpdateReference={handleUpdateReference}
          onDeleteReference={handleDeleteReference}
          onSyncActiveReferences={applyActiveRefIds}
          onSetContextChange={setSetContext}
          onEnableLiveAudio={() => void enableLiveAudio()}
          onTurnRunningChange={onTurnRunningChange}
          onAnswer={onAnswer}
        />
      </div>
      </div>
      </div>
    </div>
  );
}
