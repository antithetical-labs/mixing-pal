import { useEffect, useRef, useState, type RefObject } from "react";
import { BrandMark } from "./BrandMark";
import { LiveAudioStatus } from "../model/liveAudio";

function ListenIcon() {
  return (
    <svg className="card__listen-icon" viewBox="0 0 12 12" aria-hidden="true">
      <line x1="2" y1="4.5" x2="2" y2="7.5" />
      <line x1="4" y1="2.5" x2="4" y2="9.5" />
      <line x1="6" y1="1.5" x2="6" y2="10.5" />
      <line x1="8" y1="3.5" x2="8" y2="8.5" />
      <line x1="10" y1="5" x2="10" y2="7" />
    </svg>
  );
}

function PanelIcon() {
  return (
    <svg className="card__panel-icon" viewBox="0 0 12 12" aria-hidden="true">
      <rect x="1.5" y="2" width="9" height="8" rx="1.5" />
      <line x1="7.5" y1="2" x2="7.5" y2="10" />
    </svg>
  );
}

/**
 * The top bar: the mark, the Live connection, an optional quiet Live Listening
 * toggle (macOS 14.2+), an optional Set panel toggle, a compact app menu
 * (Settings and Quit), and the collapse chevron.
 *
 * The connection is a dot with the word "Live" beside it. A dot alone
 * asked the producer to guess what it measured; the word says which connection,
 * the colour says whether it holds, and the title says both in a sentence.
 * The failure banner under the header carries the words on failure.
 */
export function Header({
  connected,
  onCollapse,
  showConnection = true,
  liveAudio = null,
  togglingLiveAudio = false,
  onToggleLiveAudio,
  showPanelToggle = false,
  panelOpen = false,
  panelActive = false,
  panelTitle,
  panelToggleRef,
  onTogglePanel,
  onOpenSettings,
  onQuit,
}: {
  connected: boolean;
  onCollapse: () => void;
  showConnection?: boolean;
  liveAudio?: LiveAudioStatus | null;
  togglingLiveAudio?: boolean;
  onToggleLiveAudio?: () => void;
  showPanelToggle?: boolean;
  panelOpen?: boolean;
  panelActive?: boolean;
  panelTitle?: string;
  panelToggleRef?: RefObject<HTMLButtonElement | null>;
  onTogglePanel?: () => void;
  onOpenSettings?: () => void;
  onQuit?: () => void;
}) {
  const [menuOpen, setMenuOpen] = useState(false);
  const menuRoot = useRef<HTMLDivElement>(null);
  const menuButton = useRef<HTMLButtonElement>(null);
  const hasMenu = onOpenSettings !== undefined || onQuit !== undefined;

  useEffect(() => {
    if (!menuOpen) return;
    // Capture phase on window so clicks on draggable regions still close the
    // menu before Tauri's document-level drag listener stops propagation.
    const onMouseDown = (e: MouseEvent) => {
      if (!menuRoot.current?.contains(e.target as Node)) setMenuOpen(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      if (document.querySelector("dialog[open]")) return;
      e.preventDefault();
      e.stopImmediatePropagation();
      setMenuOpen(false);
      menuButton.current?.focus();
    };
    const onBlur = () => setMenuOpen(false);
    window.addEventListener("mousedown", onMouseDown, true);
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("mousedown", onMouseDown, true);
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
    };
  }, [menuOpen]);

  // Close the menu if Settings opens via ⌘, or the menu bar while it is open.
  useEffect(() => {
    if (onOpenSettings === undefined) setMenuOpen(false);
  }, [onOpenSettings]);

  const showListen = showConnection && connected && liveAudio?.supported === true && onToggleLiveAudio !== undefined;
  const listenLabel = !liveAudio?.enabled
    ? "Listen"
    : liveAudio.permission_needed
      ? "Can't hear Live"
      : "Listening";
  const listenTitle = !liveAudio?.enabled
    ? "Let Mixing Pal hear what Live plays. Audio stays on this Mac."
    : liveAudio.permission_needed
      ? "I hear nothing from Live. Click to stop listening, or press Play / allow System Audio Recording."
      : liveAudio.captures.length > 0
        ? `Listening to Live (heard: ${liveAudio.captures.join(", ")}). Click to stop.`
        : "Listening to Live. Press Play in Live to capture audio. Click to stop.";
  const listenClass = [
    "card__listen",
    liveAudio?.enabled ? "card__listen--on" : "",
    liveAudio?.enabled && liveAudio.hearing_audio ? "card__listen--hearing" : "",
    liveAudio?.enabled && liveAudio.permission_needed ? "card__listen--warn" : "",
  ]
    .filter(Boolean)
    .join(" ");

  return (
    <div className="card__header">
      <BrandMark />
      {showConnection && (
        <span
          className={`card__label card__live${connected ? "" : " card__live--error"}`}
          title={connected ? "Connected to Live" : "Not connected to Live"}
        >
          <span className={`card__dot ${connected ? "card__dot--ok" : "card__dot--error"}`} />
          Live
        </span>
      )}
      {showListen && (
        <button
          type="button"
          className={listenClass}
          aria-pressed={liveAudio.enabled}
          disabled={togglingLiveAudio}
          onClick={onToggleLiveAudio}
          title={listenTitle}
        >
          <ListenIcon />
          <span>{listenLabel}</span>
        </button>
      )}
      {showPanelToggle && onTogglePanel !== undefined && (
        <button
          ref={panelToggleRef}
          type="button"
          className={`card__panel-toggle${panelOpen ? " card__panel-toggle--open" : ""}`}
          aria-expanded={panelOpen}
          aria-controls="set-panel"
          onClick={onTogglePanel}
          title={panelTitle ?? (panelOpen ? "Hide set panel" : "Show set panel")}
        >
          <PanelIcon />
          <span>Set</span>
          {panelActive && <span className="card__panel-dot" aria-hidden="true" />}
        </button>
      )}
      <div className="card__header-actions">
        {hasMenu && (
          <div className="card__menu-wrap" ref={menuRoot} data-tauri-drag-region="false">
            <button
              ref={menuButton}
              type="button"
              className={`card__menu-button${menuOpen ? " card__menu-button--open" : ""}`}
              aria-label="App menu"
              title="Settings and Quit"
              aria-haspopup="menu"
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((o) => !o)}
            >
              ⋯
            </button>
            {menuOpen && (
              <div className="card__menu-list" role="menu">
                {onOpenSettings && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onOpenSettings();
                    }}
                  >
                    <span>Settings…</span>
                    <span className="card__menu-key" aria-hidden="true">⌘,</span>
                  </button>
                )}
                {onQuit && (
                  <button
                    type="button"
                    role="menuitem"
                    onClick={() => {
                      setMenuOpen(false);
                      onQuit();
                    }}
                  >
                    <span>Quit Mixing Pal</span>
                    <span className="card__menu-key" aria-hidden="true">⌘Q</span>
                  </button>
                )}
              </div>
            )}
          </div>
        )}
        <button type="button" className="card__chevron" onClick={onCollapse} title="Collapse">
          ⌄
        </button>
      </div>
    </div>
  );
}
