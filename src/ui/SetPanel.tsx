import { useEffect, useRef, useState } from "react";
import { REFERENCE_FOCUSES } from "./examples";
import { GOAL_MAX_LENGTH } from "./goal";
import { BounceView } from "../model/threads";
import {
  BULLET_KINDS,
  BULLET_MAX_CHARS,
  Bullet,
  BulletKind,
  Note,
  addBullet,
  deleteBullet,
  editBullet,
} from "../notes/note";
import {
  MAX_ACTIVE_REFERENCES,
  MAX_LIBRARY_REFERENCES,
  REFERENCE_NAME_MAX,
  REFERENCE_NOTE_MAX,
  ReferenceSummary,
} from "../model/references";
import "./SetPanel.css";

function now(): number {
  return Math.floor(Date.now() / 1000);
}

function formatDuration(seconds: number): string {
  const total = Math.max(0, Math.round(seconds));
  const mins = Math.floor(total / 60);
  const secs = total % 60;
  return `${mins}:${secs.toString().padStart(2, "0")}`;
}

function statsLine(track: ReferenceSummary): string {
  const parts: string[] = [];
  if (typeof track.lufs === "number") {
    parts.push(`${track.lufs.toFixed(1)} LUFS`);
  }
  if (typeof track.low_peak_hz === "number") {
    const note = track.low_peak_note ? ` (${track.low_peak_note})` : "";
    parts.push(`${Math.round(track.low_peak_hz)} Hz${note}`);
  }
  parts.push(formatDuration(track.seconds));
  return parts.join(" · ");
}

function AttachFileIcon() {
  return (
    <svg className="set-panel__attach-icon" viewBox="0 0 12 12" aria-hidden="true">
      <path d="M8.6 3.7L4.7 7.6a1.15 1.15 0 0 0 1.63 1.63l4.2-4.2a2.25 2.25 0 0 0-3.18-3.18L2.9 6.3a3.3 3.3 0 0 0 4.67 4.67l3.6-3.6" />
    </svg>
  );
}

export interface SetPanelProps {
  open?: boolean;
  goal: string;
  onGoalChange: (value: string) => void;
  bounce: BounceView | null;
  pickingBounce: boolean;
  bounceDisabled: boolean;
  onPickBounce: () => Promise<void> | void;
  onClearBounce: () => Promise<void> | void;
  references: ReferenceSummary[];
  referenceAction?: { label: string; onClick: () => void; disabled: boolean; title?: string };
  activeRefIds: string[];
  busy: boolean;
  onAddReference?: () => Promise<void>;
  onToggleReference?: (id: string) => Promise<void>;
  onUpdateReference?: (id: string, name: string, note: string) => Promise<void>;
  onDeleteReference?: (id: string) => Promise<void>;
  note: Note;
  onNoteChange: (next: Note) => boolean;
}

/**
 * Collapsible right-hand inspector holding per-set context: Goal, Mix export,
 * References, and Notes. Keeps the 380px chat pane uncluttered while staying
 * one click (or Escape) away.
 *
 * Opts out of the card's deep drag region so scrolling, checkboxes, and inline
 * inputs never drag the window.
 */
export function SetPanel({
  open = true,
  goal,
  onGoalChange,
  bounce,
  pickingBounce,
  bounceDisabled,
  onPickBounce,
  onClearBounce,
  references,
  referenceAction,
  activeRefIds,
  busy,
  onAddReference,
  onToggleReference,
  onUpdateReference,
  onDeleteReference,
  note,
  onNoteChange,
}: SetPanelProps) {
  const [editingGoal, setEditingGoal] = useState(false);
  const [draftGoal, setDraftGoal] = useState(goal);
  const cancelGoalRef = useRef(false);

  const [addingRef, setAddingRef] = useState(false);
  const [editingRefId, setEditingRefId] = useState<string | null>(null);
  const [draftRefName, setDraftRefName] = useState("");
  const [draftRefNote, setDraftRefNote] = useState("");
  const [savingRefId, setSavingRefId] = useState<string | null>(null);
  const [refError, setRefError] = useState<string | null>(null);

  const [editingNoteId, setEditingNoteId] = useState<string | null>(null);
  const [draftNote, setDraftNote] = useState("");
  const cancelNoteRef = useRef(false);
  const [noteKind, setNoteKind] = useState<BulletKind>("heard");
  const [addingNote, setAddingNote] = useState("");

  useEffect(() => {
    if (!editingGoal) setDraftGoal(goal);
  }, [goal, editingGoal]);

  const hasInlineEdit = editingGoal || editingRefId !== null || editingNoteId !== null;

  // Cancel active inline edits before App's window Escape closes the panel.
  // Yield whenever the panel is hidden or a modal dialog is open.
  useEffect(() => {
    if (!open || !hasInlineEdit) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector("dialog[open]")) return;
      e.preventDefault();
      e.stopPropagation();
      if (editingGoal) {
        cancelGoalRef.current = true;
        setEditingGoal(false);
        setDraftGoal(goal);
      } else if (editingRefId !== null) {
        if (savingRefId === null) setEditingRefId(null);
      } else if (editingNoteId !== null) {
        cancelNoteRef.current = true;
        setEditingNoteId(null);
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [open, hasInlineEdit, editingGoal, editingRefId, savingRefId, editingNoteId, goal]);

  function startGoalEdit() {
    cancelGoalRef.current = false;
    setDraftGoal(goal);
    setEditingGoal(true);
  }

  function commitGoal() {
    if (cancelGoalRef.current) {
      cancelGoalRef.current = false;
      return;
    }
    const trimmed = draftGoal.trim();
    if (trimmed !== goal) onGoalChange(trimmed);
    setEditingGoal(false);
  }

  // Keep commas within numbers such as "1,000 Hz" when toggling a focus.
  const focusParts = (draftRefNote.match(/(?:\d+(?:,\d+)+|[^,])+/g) ?? [])
    .map((part) => part.trim()).filter(Boolean);
  const activeSet = new Set(activeRefIds);
  const atActiveCap = activeRefIds.length >= MAX_ACTIVE_REFERENCES;
  const atLibraryCap = references.length >= MAX_LIBRARY_REFERENCES;
  const canManageRefs =
    onAddReference !== undefined &&
    onToggleReference !== undefined &&
    onUpdateReference !== undefined &&
    onDeleteReference !== undefined;

  async function handleAddRef() {
    if (!onAddReference || addingRef || atLibraryCap) return;
    setRefError(null);
    setAddingRef(true);
    try {
      await onAddReference();
    } catch (e) {
      setRefError(String(e));
    } finally {
      setAddingRef(false);
    }
  }

  function startRefEdit(t: ReferenceSummary) {
    setRefError(null);
    setEditingRefId(t.id);
    setDraftRefName(t.name);
    setDraftRefNote(t.note);
  }

  async function commitRefEdit(id: string) {
    if (!onUpdateReference || savingRefId !== null) return;
    const trimmed = draftRefName.trim();
    if (trimmed === "") {
      setRefError("Reference name cannot be empty.");
      return;
    }
    setRefError(null);
    setSavingRefId(id);
    try {
      await onUpdateReference(id, trimmed, draftRefNote.trim());
      setEditingRefId(null);
    } catch (e) {
      setRefError(String(e));
    } finally {
      setSavingRefId(null);
    }
  }

  async function handleToggleRef(id: string) {
    if (!onToggleReference) return;
    setRefError(null);
    try {
      await onToggleReference(id);
    } catch (e) {
      setRefError(String(e));
    }
  }

  async function handleDeleteRef(id: string) {
    if (!onDeleteReference) return;
    setRefError(null);
    try {
      if (editingRefId === id) setEditingRefId(null);
      await onDeleteReference(id);
    } catch (e) {
      setRefError(String(e));
    }
  }

  function startNoteEdit(b: Bullet) {
    cancelNoteRef.current = false;
    setDraftNote(b.text);
    setEditingNoteId(b.id);
  }

  function commitNoteEdit(b: Bullet) {
    if (cancelNoteRef.current) {
      cancelNoteRef.current = false;
      return;
    }
    if (draftNote.trim() !== b.text && !onNoteChange(editBullet(note, b.id, draftNote, now()))) {
      return;
    }
    setEditingNoteId(null);
  }

  function handleAddNote() {
    if (addingNote.trim() === "") return;
    if (!onNoteChange(addBullet(note, noteKind, addingNote, true, now()))) return;
    setAddingNote("");
  }

  const goalEmpty = goal.trim() === "";

  return (
    <aside
      id="set-panel"
      className="set-panel"
      aria-label="Set context"
      hidden={!open}
      data-tauri-drag-region="false"
    >
      <div className="set-panel__body">
        <section className="set-panel__section" aria-labelledby="set-panel-goal-heading">
          <div className="set-panel__section-head">
            <label
              id="set-panel-goal-heading"
              htmlFor="set-panel-goal"
              className="set-panel__heading"
            >
              Goal
            </label>
          </div>
          {editingGoal ? (
            <textarea
              id="set-panel-goal"
              className="set-panel__goal-input"
              rows={2}
              autoFocus
              value={draftGoal}
              maxLength={GOAL_MAX_LENGTH}
              placeholder="What are you making?"
              onChange={(e) => setDraftGoal(e.target.value)}
              onBlur={commitGoal}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.shiftKey) {
                  e.preventDefault();
                  commitGoal();
                }
              }}
            />
          ) : (
            <button
              type="button"
              className={`set-panel__goal-btn${goalEmpty ? " set-panel__goal-btn--empty" : ""}`}
              onClick={startGoalEdit}
              title="Edit the goal"
            >
              <span className="set-panel__goal-text">
                {goalEmpty ? "Add a goal…" : goal}
              </span>
              <span className="set-panel__goal-pencil" aria-hidden="true">
                ✎
              </span>
            </button>
          )}
        </section>

        <section className="set-panel__section" aria-label="Mix export">
          <div className="set-panel__section-head">
            <span className="set-panel__heading">Mix export</span>
          </div>
          {bounce === null ? (
            <button
              type="button"
              className="set-panel__action-btn"
              disabled={bounceDisabled || pickingBounce}
              aria-busy={pickingBounce || undefined}
              aria-label="Attach mix export"
              title="Attach an exported mix for audio analysis"
              onClick={() => void onPickBounce()}
            >
              <AttachFileIcon />
              <span>{pickingBounce ? "Analyzing mix…" : "Attach mix export"}</span>
            </button>
          ) : (
            <div className="set-panel__bounce-row">
              <button
                type="button"
                className="set-panel__bounce-file"
                disabled={bounceDisabled || pickingBounce}
                aria-busy={pickingBounce || undefined}
                title={`Replace mix export (${bounce.name})`}
                onClick={() => void onPickBounce()}
              >
                <AttachFileIcon />
                <span className="set-panel__bounce-name">{bounce.name}</span>
              </button>
              <button
                type="button"
                className="set-panel__delete"
                disabled={bounceDisabled || pickingBounce}
                aria-label="Remove mix export"
                title="Remove mix export"
                onClick={() => void onClearBounce()}
              >
                ×
              </button>
            </div>
          )}
        </section>

        {canManageRefs && (
          <section className="set-panel__section" id="set-references" aria-label="References" tabIndex={-1}>
            <div className="set-panel__section-head">
              <span className="set-panel__heading">References</span>
              {references.length > 0 && (
                <span className="set-panel__count">
                  {activeRefIds.length}/{MAX_ACTIVE_REFERENCES}
                </span>
              )}
              {references.length > 0 && (
                <button
                  type="button"
                  className="set-panel__head-action"
                  disabled={addingRef || atLibraryCap}
                  aria-busy={addingRef || undefined}
                  onClick={() => void handleAddRef()}
                  title={
                    atLibraryCap
                      ? `Library holds up to ${MAX_LIBRARY_REFERENCES} tracks`
                      : "Analyze and add a local reference track"
                  }
                >
                  {addingRef ? "Analyzing…" : "+ Add"}
                </button>
              )}
            </div>

            {refError !== null && (
              <div className="set-panel__error" role="alert">
                {refError}
              </div>
            )}

            {references.length === 0 ? (
              <div className="set-panel__empty">
                <p className="set-panel__empty-text">
                  Pick a track and choose what you like about it. Audio stays on your Mac.
                </p>
                <button
                  type="button"
                  className="set-panel__action-btn"
                  disabled={addingRef}
                  aria-busy={addingRef || undefined}
                  onClick={() => void handleAddRef()}
                >
                  {addingRef ? "Analyzing track…" : "Add reference track"}
                </button>
              </div>
            ) : (
              <>
                {busy && (
                  <div className="set-panel__hint">Changes apply on next question</div>
                )}
                {referenceAction && editingRefId === null && (
                  <button
                    type="button"
                    className="set-panel__action-btn set-panel__reference-action"
                    disabled={referenceAction.disabled}
                    title={referenceAction.title}
                    onClick={referenceAction.onClick}
                  >
                    {referenceAction.label}
                  </button>
                )}
                <ul className="set-panel__ref-list">
                  {references.map((t) => {
                    const isActive = activeSet.has(t.id);
                    const disableToggle = !isActive && atActiveCap;
                    const isEditing = editingRefId === t.id;
                    return (
                      <li
                        key={t.id}
                        className={`set-panel__ref-item${isActive ? " set-panel__ref-item--active" : ""}`}
                      >
                        <label
                          className="set-panel__check-wrap"
                          title={
                            disableToggle
                              ? `Up to ${MAX_ACTIVE_REFERENCES} active references per set`
                              : isActive
                                ? "Remove from this set"
                                : "Use in this set"
                          }
                        >
                          <input
                            type="checkbox"
                            className="set-panel__check"
                            checked={isActive}
                            disabled={disableToggle}
                            aria-label={`Use ${t.name} in this set`}
                            onChange={() => void handleToggleRef(t.id)}
                          />
                        </label>
                        <div className="set-panel__ref-meta">
                          {isEditing ? (
                            <div className="set-panel__ref-editor">
                              <input
                                className="set-panel__input"
                                aria-label="Reference track name"
                                disabled={savingRefId === t.id}
                                value={draftRefName}
                                maxLength={REFERENCE_NAME_MAX}
                                onChange={(e) => setDraftRefName(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") void commitRefEdit(t.id);
                                }}
                              />
                              <div className="set-panel__focus-label">What stands out?</div>
                              <div className="set-panel__focus-options" role="group" aria-label="Reference focus">
                                {REFERENCE_FOCUSES.map((focus) => {
                                  const other = focusParts.filter((part) => part.toLowerCase() !== focus.toLowerCase());
                                  const selected = other.length < focusParts.length;
                                  const next = (selected ? other : [...focusParts, focus]).join(", ");
                                  return (
                                    <button
                                      type="button"
                                      key={focus}
                                      className="set-panel__focus-option"
                                      aria-pressed={selected}
                                      disabled={savingRefId === t.id || next.length > REFERENCE_NOTE_MAX}
                                      onClick={() => setDraftRefNote(next)}
                                    >
                                      {focus}
                                    </button>
                                  );
                                })}
                              </div>
                              <input
                                className="set-panel__input set-panel__input--note"
                                aria-label="Reference note"
                                autoFocus
                                disabled={savingRefId === t.id}
                                value={draftRefNote}
                                maxLength={REFERENCE_NOTE_MAX}
                                placeholder="Or describe it in your words"
                                onChange={(e) => setDraftRefNote(e.target.value)}
                                onKeyDown={(e) => {
                                  if (e.key === "Enter") void commitRefEdit(t.id);
                                }}
                              />
                              <span className="set-panel__ref-stats">Saved with this track across sets</span>
                              <div className="set-panel__editor-actions">
                                <button
                                  type="button"
                                  className="set-panel__save-btn"
                                  disabled={savingRefId === t.id}
                                  onClick={() => void commitRefEdit(t.id)}
                                >
                                  Save
                                </button>
                                <button
                                  type="button"
                                  className="set-panel__cancel-btn"
                                  disabled={savingRefId === t.id}
                                  onClick={() => setEditingRefId(null)}
                                >
                                  Cancel
                                </button>
                              </div>
                            </div>
                          ) : (
                            <>
                              <button
                                type="button"
                                className="set-panel__ref-name"
                                disabled={savingRefId !== null}
                                onClick={() => startRefEdit(t)}
                                title="Rename or edit focus"
                              >
                                {t.name}
                              </button>
                              {(isActive || t.note !== "") && (
                                <button
                                  type="button"
                                  className="set-panel__ref-note"
                                  aria-label={`${t.note ? "Edit" : "Choose"} focus for ${t.name}`}
                                  aria-description={t.note || undefined}
                                  disabled={savingRefId !== null}
                                  onClick={() => startRefEdit(t)}
                                >
                                  {t.note || "Choose focus…"}
                                </button>
                              )}
                              <div className="set-panel__ref-stats">{statsLine(t)}</div>
                            </>
                          )}
                        </div>
                        {!isEditing && (
                          <button
                            type="button"
                            className="set-panel__delete"
                            aria-label={`Delete ${t.name}`}
                            title="Remove from library"
                            onClick={() => void handleDeleteRef(t.id)}
                          >
                            ×
                          </button>
                        )}
                      </li>
                    );
                  })}
                </ul>
              </>
            )}
          </section>
        )}

        <section className="set-panel__section" aria-label="Notes">
          <div className="set-panel__section-head">
            <span className="set-panel__heading">Notes</span>
            <span className="set-panel__count">{note.bullets.length}</span>
          </div>
          {note.bullets.length > 0 && (
            <div className="set-panel__notes-list">
              {note.bullets.map((b) => (
                <div
                  key={b.id}
                  className={`set-panel__note${b.hers ? "" : " set-panel__note--model"}`}
                >
                  <span className="set-panel__note-kind">{b.kind}</span>
                  {editingNoteId === b.id ? (
                    <input
                      className="set-panel__input"
                      aria-label="Edit note"
                      autoFocus
                      value={draftNote}
                      maxLength={BULLET_MAX_CHARS}
                      onChange={(e) => setDraftNote(e.target.value)}
                      onBlur={() => commitNoteEdit(b)}
                      onKeyDown={(e) => {
                        if (e.key === "Enter") commitNoteEdit(b);
                      }}
                    />
                  ) : (
                    <button
                      type="button"
                      className="set-panel__note-text"
                      title="Edit"
                      onClick={() => startNoteEdit(b)}
                    >
                      {b.text}
                    </button>
                  )}
                  <button
                    type="button"
                    className="set-panel__delete"
                    title="Delete"
                    aria-label={`Delete note: ${b.text}`}
                    onClick={() => onNoteChange(deleteBullet(note, b.id))}
                  >
                    ×
                  </button>
                </div>
              ))}
            </div>
          )}
          <div className="set-panel__notes-add">
            <select
              className="set-panel__kind-pick"
              aria-label="Note kind"
              value={noteKind}
              onChange={(e) => setNoteKind(e.target.value as BulletKind)}
            >
              {BULLET_KINDS.map((k) => (
                <option key={k} value={k}>
                  {k}
                </option>
              ))}
            </select>
            <input
              className="set-panel__input"
              aria-label="Add a note"
              value={addingNote}
              maxLength={BULLET_MAX_CHARS}
              placeholder="Add a note…"
              onChange={(e) => setAddingNote(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") handleAddNote();
              }}
            />
          </div>
        </section>
      </div>
    </aside>
  );
}
