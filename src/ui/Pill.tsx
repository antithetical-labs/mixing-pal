import "./Pill.css";
import { PillState } from "./pillState";

/**
 * The collapsed window. `data-tauri-drag-region` on the body makes the
 * whole pill a drag handle -- there is no titlebar, so without it the producer has
 * no way to move the window at all.
 */
export function Pill({ state, onClick }: { state: PillState; onClick: () => void }) {
  const label = state === "disconnected" ? "Not connected to Live. Open Mixing Pal" : "Open Mixing Pal";
  return (
    <div className={`pill pill--${state}`}>
      <button
        type="button"
        className="pill__body"
        data-tauri-drag-region
        onClick={onClick}
        aria-label={label}
        title={state === "disconnected" ? "Not connected to Live" : "Mixing Pal"}
      >
        <span className="pill__dot" />
      </button>
    </div>
  );
}
