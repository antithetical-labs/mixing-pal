import { useEffect, useState } from "react";
import {
  MAX_ACTIVE_REFERENCES,
  MAX_LIBRARY_REFERENCES,
  REFERENCE_NAME_MAX,
  REFERENCE_NOTE_MAX,
  ReferenceSummary,
} from "../model/references";
import "./ReferencesPanel.css";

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
    parts.push(`low peak ${Math.round(track.low_peak_hz)} Hz${note}`);
  }
  parts.push(formatDuration(track.seconds));
  return parts.join(" · ");
}

/**
 * Separate card view for the producer's local reference track library.
 * Follows Settings' fixed header + scrollable body + Done footer grammar
 * (DESIGN.md) while keeping the open conversation mounted underneath.
 */
export function ReferencesPanel({
  tracks,
  activeIds,
  busy = false,
  onAdd,
  onToggleActive,
  onUpdate,
  onDelete,
  onClose,
}: {
  tracks: ReferenceSummary[];
  activeIds: string[];
  busy?: boolean;
  onAdd: () => Promise<void>;
  onToggleActive: (id: string) => Promise<void>;
  onUpdate: (id: string, name: string, note: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onClose: () => void;
}) {
  const [adding, setAdding] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [draftName, setDraftName] = useState("");
  const [draftNote, setDraftNote] = useState("");
  const [savingId, setSavingId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (editingId !== null) {
        setEditingId(null);
      } else {
        onClose();
      }
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [editingId, onClose]);

  const activeSet = new Set(activeIds);
  const atActiveCap = activeIds.length >= MAX_ACTIVE_REFERENCES;
  const atLibraryCap = tracks.length >= MAX_LIBRARY_REFERENCES;

  async function handleAdd() {
    if (adding || atLibraryCap) return;
    setError(null);
    setAdding(true);
    try {
      await onAdd();
    } catch (e) {
      setError(String(e));
    } finally {
      setAdding(false);
    }
  }

  function startEdit(t: ReferenceSummary) {
    setError(null);
    setEditingId(t.id);
    setDraftName(t.name);
    setDraftNote(t.note);
  }

  async function commitEdit(id: string) {
    if (savingId !== null) return;
    const trimmed = draftName.trim();
    if (trimmed === "") {
      setError("Reference name cannot be empty.");
      return;
    }
    setError(null);
    setSavingId(id);
    try {
      await onUpdate(id, trimmed, draftNote.trim());
      setEditingId(null);
    } catch (e) {
      setError(String(e));
    } finally {
      setSavingId(null);
    }
  }

  async function handleToggle(id: string) {
    setError(null);
    try {
      await onToggleActive(id);
    } catch (e) {
      setError(String(e));
    }
  }

  async function handleDelete(id: string) {
    setError(null);
    try {
      if (editingId === id) setEditingId(null);
      await onDelete(id);
    } catch (e) {
      setError(String(e));
    }
  }

  return (
    <div className="refs" data-tauri-drag-region="false">
      <div className="refs__titlebar">
        <h2 className="refs__title">References</h2>
        {tracks.length > 0 && (
          <button
            type="button"
            className="refs__add-btn"
            disabled={adding || atLibraryCap}
            aria-busy={adding || undefined}
            onClick={() => void handleAdd()}
            title={atLibraryCap ? `Library holds up to ${MAX_LIBRARY_REFERENCES} tracks` : "Analyze and add a local audio track"}
          >
            {adding ? "Analyzing…" : "+ Add track"}
          </button>
        )}
      </div>

      <div className="refs__body">
        {error !== null && (
          <div className="refs__error" role="alert">
            {error}
          </div>
        )}

        {tracks.length === 0 ? (
          <div className="refs__empty">
            <p className="refs__empty-text">
              Add tracks you want this mix to sit beside. Audio stays on your Mac — only local
              loudness, spectrum, and stereo numbers enter a turn.
            </p>
            <button
              type="button"
              className="refs__primary"
              disabled={adding}
              aria-busy={adding || undefined}
              onClick={() => void handleAdd()}
            >
              {adding ? "Analyzing track…" : "Add reference track"}
            </button>
          </div>
        ) : (
          <>
            <div className="refs__hint">
              Active in this set: {activeIds.length} of {MAX_ACTIVE_REFERENCES}
              {busy ? " · applies on next question" : ""}
            </div>
            <ul className="refs__list">
              {tracks.map((t) => {
                const isActive = activeSet.has(t.id);
                const disableToggle = !isActive && atActiveCap;
                const isEditing = editingId === t.id;
                return (
                  <li key={t.id} className={`refs__item${isActive ? " refs__item--active" : ""}`}>
                    <label
                      className="refs__check-wrap"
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
                        className="refs__check"
                        checked={isActive}
                        disabled={disableToggle}
                        aria-label={`Use ${t.name} in this set`}
                        onChange={() => void handleToggle(t.id)}
                      />
                    </label>
                    <div className="refs__meta">
                      {isEditing ? (
                        <div className="refs__editor">
                          <input
                            className="refs__input"
                            aria-label="Reference track name"
                            autoFocus
                            value={draftName}
                            maxLength={REFERENCE_NAME_MAX}
                            onChange={(e) => setDraftName(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void commitEdit(t.id);
                            }}
                          />
                          <input
                            className="refs__input refs__input--note"
                            aria-label="Reference note"
                            value={draftNote}
                            maxLength={REFERENCE_NOTE_MAX}
                            placeholder="Optional note (e.g. sub weight, bright top)…"
                            onChange={(e) => setDraftNote(e.target.value)}
                            onKeyDown={(e) => {
                              if (e.key === "Enter") void commitEdit(t.id);
                            }}
                          />
                          <div className="refs__editor-actions">
                            <button
                              type="button"
                              className="refs__save-btn"
                              disabled={savingId === t.id}
                              onClick={() => void commitEdit(t.id)}
                            >
                              Save
                            </button>
                            <button
                              type="button"
                              className="refs__cancel-btn"
                              disabled={savingId === t.id}
                              onClick={() => setEditingId(null)}
                            >
                              Cancel
                            </button>
                          </div>
                        </div>
                      ) : (
                        <>
                          <button
                            type="button"
                            className="refs__name"
                            onClick={() => startEdit(t)}
                            title="Rename or add a note"
                          >
                            {t.name}
                          </button>
                          {t.note !== "" && <div className="refs__note">{t.note}</div>}
                          <div className="refs__stats">{statsLine(t)}</div>
                        </>
                      )}
                    </div>
                    {!isEditing && (
                      <button
                        type="button"
                        className="refs__delete"
                        aria-label={`Delete ${t.name}`}
                        title="Remove from library"
                        onClick={() => void handleDelete(t.id)}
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
      </div>

      <div className="refs__footer">
        <span className="refs__count">
          {tracks.length} of {MAX_LIBRARY_REFERENCES}
        </span>
        <button type="button" className="refs__done" onClick={onClose}>
          Done
        </button>
      </div>
    </div>
  );
}
