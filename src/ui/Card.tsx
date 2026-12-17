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
  onTogglePanel,
  onCanShowPanelChange,
}: {
  account: AccountState;
  experience: ExperienceState;
  updates?: Updates;
  onOpenSettings?: () => void;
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
  onTogglePanel?: () => void;
  onCanShowPanelChange?: (canShow: boolean) => void;
}) {
  const [report, setReport] = useState<(ReportTarget & { accountId: string; email: string }) | null>(null);
  const [liveAudio, setLiveAudio] = useState<LiveAudioStatus | null>(null);
  const [togglingLiveAudio, setTogglingLiveAudio] = useState(false);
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

  useEffect(() => {
    let cancelled = false;
    getLiveAudioStatus().then(
      (s) => { if (!cancelled && s && typeof s.supported === "boolean") setLiveAudio(s); },
      () => {},
    );
    return () => { cancelled = true; };
  }, [connected]);

  useEffect(() => {
    if (!liveAudio?.enabled) return;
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
  }, [liveAudio?.enabled]);

  async function toggleLiveAudio() {
    if (togglingLiveAudio || !liveAudio?.supported) return;
    setTogglingLiveAudio(true);
    try {
      const next = await setLiveAudioEnabled(!liveAudio.enabled);
      if (next && typeof next.supported === "boolean") setLiveAudio(next);
    } catch {
      // Ignore transient IPC errors; next status poll reconciles.
    } finally {
      setTogglingLiveAudio(false);
    }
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
  const panelTitle = `${panelVisible ? "Hide" : "Show"} set panel${
    contextParts.length > 0 ? ` (${contextParts.join(", ")})` : ""
  }`;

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
        showPanelToggle={canShowPanel && onTogglePanel !== undefined}
        panelOpen={panelVisible}
        panelActive={panelActive}
        panelTitle={panelTitle}
        panelToggleRef={panelToggleRef}
        onTogglePanel={onTogglePanel}
      />
      {!needsAccount && connected && !settingsOpen && liveAudio?.enabled && liveAudio.permission_needed && (
        <div className="card__audio-warn" role="status">
          <span>No audio signal from Live. Allow System Audio Recording.</span>
          <button type="button" className="card__audio-warn-action" onClick={() => void openAudioCaptureSettings()}>
            System Settings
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
          <Advanced state={state} onReport={openReport} updates={updates} account={account} experience={experience} scriptVersion={state.scriptVersion} onClose={onCloseSettings} />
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
          onTurnRunningChange={onTurnRunningChange}
          onAnswer={onAnswer}
        />
      </div>
      </div>
      </div>
    </div>
  );
}
