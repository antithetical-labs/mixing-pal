// @vitest-environment jsdom
import { describe, it, expect, vi, afterEach } from "vitest";
import { render, screen, fireEvent, cleanup, waitFor } from "@testing-library/react";
import { SetPanel, SetPanelProps } from "./SetPanel";
import { ReferenceSummary } from "../model/references";
import { Note, emptyNote } from "../notes/note";

function makeTrack(n: number, overrides: Partial<ReferenceSummary> = {}): ReferenceSummary {
  return {
    id: `ref-${n}`,
    name: `Reference ${n}`,
    note: n === 1 ? "tight sub" : "",
    added_at: 1700000000 + n,
    seconds: 215,
    lufs: -8.5,
    low_peak_hz: 49,
    low_peak_note: "G1",
    ...overrides,
  };
}

function makeProps(overrides: Partial<SetPanelProps> = {}): SetPanelProps {
  return {
    goal: "dark garage, 2am",
    onGoalChange: vi.fn(),
    bounce: null,
    pickingBounce: false,
    bounceDisabled: false,
    onPickBounce: vi.fn(),
    onClearBounce: vi.fn(),
    references: [],
    activeRefIds: [],
    busy: false,
    onAddReference: vi.fn().mockResolvedValue(undefined),
    onToggleReference: vi.fn().mockResolvedValue(undefined),
    onUpdateReference: vi.fn().mockResolvedValue(undefined),
    onDeleteReference: vi.fn().mockResolvedValue(undefined),
    note: emptyNote(),
    onNoteChange: vi.fn().mockReturnValue(true),
    ...overrides,
  };
}

describe("SetPanel", () => {
  afterEach(cleanup);

  it("displays and edits the goal, reverting cleanly on Escape without bubbling", () => {
    const props = makeProps();
    const windowEscape = vi.fn();
    window.addEventListener("keydown", windowEscape);
    try {
      render(<SetPanel {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "dark garage, 2am" }));
      const textarea = screen.getByRole("textbox", { name: "Goal" }) as HTMLTextAreaElement;
      fireEvent.change(textarea, { target: { value: "half-typed goal" } });
      fireEvent.keyDown(window, { key: "Escape" });

      expect(screen.queryByRole("textbox", { name: "Goal" })).toBeNull();
      expect(props.onGoalChange).not.toHaveBeenCalled();
      expect(windowEscape).not.toHaveBeenCalled();

      // Now commit a real edit via Enter.
      fireEvent.click(screen.getByRole("button", { name: "dark garage, 2am" }));
      const editor = screen.getByRole("textbox", { name: "Goal" });
      fireEvent.change(editor, { target: { value: "warmer low end" } });
      fireEvent.keyDown(editor, { key: "Enter" });
      expect(props.onGoalChange).toHaveBeenCalledWith("warmer low end");
    } finally {
      window.removeEventListener("keydown", windowEscape);
    }
  });

  it("handles mix export attach, replace, and clear", () => {
    const props = makeProps();
    const { rerender } = render(<SetPanel {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Attach mix export" }));
    expect(props.onPickBounce).toHaveBeenCalledTimes(1);

    rerender(<SetPanel {...props} bounce={{ name: "NightDrive_v4.wav", exists: true }} />);
    fireEvent.click(screen.getByRole("button", { name: "NightDrive_v4.wav" }));
    expect(props.onPickBounce).toHaveBeenCalledTimes(2);
    fireEvent.click(screen.getByRole("button", { name: "Remove mix export" }));
    expect(props.onClearBounce).toHaveBeenCalledTimes(1);
  });

  it("lets an active reference carry a focus alongside a custom note", async () => {
    const props = makeProps({ references: [makeTrack(1), makeTrack(2)], activeRefIds: ["ref-1", "ref-2"] });
    render(<SetPanel {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Choose focus for Reference 2" }));
    fireEvent.click(screen.getByRole("button", { name: "Low end" }));
    fireEvent.click(screen.getByRole("button", { name: "Width" }));
    expect((screen.getByLabelText("Reference note") as HTMLInputElement).value).toBe("Low end, Width");
    fireEvent.click(screen.getByRole("button", { name: "Low end" }));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(props.onUpdateReference).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole("button", { name: "Edit focus for Reference 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Dynamics" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(props.onUpdateReference).toHaveBeenCalledWith("ref-1", "Reference 1", "tight sub, Dynamics"));
  });

  it("keeps long custom notes intact and leaves a failed focus edit open for retry", async () => {
    const props = makeProps({
      references: [makeTrack(1, { note: "a".repeat(119) })],
      activeRefIds: ["ref-1"],
      onUpdateReference: vi.fn().mockRejectedValueOnce(new Error("Disk full")),
    });
    render(<SetPanel {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Edit focus for Reference 1" }));
    const width = screen.getByRole("button", { name: "Width" }) as HTMLButtonElement;
    expect(width.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText("Reference note"), { target: { value: "" } });
    fireEvent.click(width);
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    expect((await screen.findByRole("alert")).textContent).toContain("Disk full");
    expect((screen.getByLabelText("Reference note") as HTMLInputElement).value).toBe("Width");
  });

  it.each([
    ["tight sub, ", false, "tight sub, Low end"],
    ["Dip at 1,000 Hz,Width", false, "Dip at 1,000 Hz, Width, Low end"],
    ["low end,width", true, "width"],
    ["  Low end  , , Width, low END", true, "Width"],
    ["wide low end, warm tone", false, "wide low end, warm tone, Low end"],
  ] as const)("toggles focus in a typed note %j", (note, pressed, next) => {
    render(<SetPanel {...makeProps({ references: [makeTrack(1)] })} />);
    fireEvent.click(screen.getByRole("button", { name: "Reference 1" }));
    const field = screen.getByLabelText("Reference note") as HTMLInputElement;
    fireEvent.change(field, { target: { value: note } });
    const focus = screen.getByRole("button", { name: "Low end" });
    expect(focus.getAttribute("aria-pressed")).toBe(String(pressed));
    fireEvent.click(focus);
    expect(field.value).toBe(next);
  });

  it("protects a pending save from Escape and a second editor, then retries the same draft", async () => {
    let reject!: (e: Error) => void;
    const pending = new Promise<void>((_, fail) => { reject = fail; });
    const onUpdateReference = vi.fn().mockReturnValueOnce(pending).mockResolvedValue(undefined);
    const props = makeProps({ references: [makeTrack(1), makeTrack(2)], activeRefIds: ["ref-1", "ref-2"], onUpdateReference });
    render(<SetPanel {...props} />);
    fireEvent.click(screen.getByRole("button", { name: "Reference 1" }));
    fireEvent.click(screen.getByRole("button", { name: "Width" }));
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    fireEvent.keyDown(window, { key: "Escape" });
    fireEvent.click(screen.getByRole("button", { name: "Choose focus for Reference 2" }));
    reject(new Error("Disk full"));
    await screen.findByRole("alert");
    expect((screen.getByLabelText("Reference note") as HTMLInputElement).value).toBe("tight sub, Width");
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(screen.queryByLabelText("Reference note")).toBeNull());
    expect(onUpdateReference).toHaveBeenLastCalledWith("ref-1", "Reference 1", "tight sub, Width");
  });

  it("enforces the 3-active reference cap, edits name/note, cancels on Escape, and deletes", async () => {
    const tracks = [makeTrack(1), makeTrack(2), makeTrack(3), makeTrack(4)];
    const props = makeProps({
      references: tracks,
      activeRefIds: ["ref-1", "ref-2", "ref-3"],
      busy: true,
    });
    const windowEscape = vi.fn();
    window.addEventListener("keydown", windowEscape);
    try {
      render(<SetPanel {...props} />);
      expect(screen.getByText("3/3")).toBeTruthy();
      expect(screen.getByText("Changes apply on next question")).toBeTruthy();

      const fourth = screen.getByLabelText("Use Reference 4 in this set") as HTMLInputElement;
      expect(fourth.disabled).toBe(true);

      const first = screen.getByLabelText("Use Reference 1 in this set") as HTMLInputElement;
      expect(first.checked).toBe(true);
      fireEvent.click(first);
      expect(props.onToggleReference).toHaveBeenCalledWith("ref-1");

      // Edit Reference 1 and verify Escape cancels even when focus moved to Save.
      fireEvent.click(screen.getByRole("button", { name: "Reference 1" }));
      screen.getByRole("button", { name: "Save" }).focus();
      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.queryByLabelText("Reference track name")).toBeNull();
      expect(windowEscape).not.toHaveBeenCalled();

      // Re-open and save.
      fireEvent.click(screen.getByRole("button", { name: "Reference 1" }));
      fireEvent.change(screen.getByLabelText("Reference track name"), { target: { value: "Burial - Archangel" } });
      fireEvent.change(screen.getByLabelText("Reference note"), { target: { value: "2-step groove" } });
      fireEvent.click(screen.getByRole("button", { name: "Save" }));
      await waitFor(() => {
        expect(props.onUpdateReference).toHaveBeenCalledWith("ref-1", "Burial - Archangel", "2-step groove");
      });

      fireEvent.click(screen.getByRole("button", { name: "Delete Reference 2" }));
      expect(props.onDeleteReference).toHaveBeenCalledWith("ref-2");

      // With no inline edit open, Escape bubbles to App to close the panel.
      fireEvent.keyDown(window, { key: "Escape" });
      expect(windowEscape).toHaveBeenCalledTimes(1);
    } finally {
      window.removeEventListener("keydown", windowEscape);
    }
  });

  it("adds, edits, cancels on Escape, and deletes notes", () => {
    const note: Note = {
      next: 2,
      bullets: [{ id: "b1", kind: "decided", text: "Keep vocal dry", at: 10, hers: true }],
    };
    const props = makeProps({ note });
    render(<SetPanel {...props} />);

    // Add a new note.
    fireEvent.change(screen.getByLabelText("Note kind"), { target: { value: "tried" } });
    fireEvent.change(screen.getByLabelText("Add a note"), { target: { value: "High-passed pad at 160 Hz" } });
    fireEvent.keyDown(screen.getByLabelText("Add a note"), { key: "Enter" });
    expect(props.onNoteChange).toHaveBeenCalledTimes(1);

    // Edit existing note, cancel on Escape.
    fireEvent.click(screen.getByRole("button", { name: "Keep vocal dry" }));
    fireEvent.change(screen.getByLabelText("Edit note"), { target: { value: "Changed" } });
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByLabelText("Edit note")).toBeNull();
    expect(props.onNoteChange).toHaveBeenCalledTimes(1);

    // Delete existing note.
    fireEvent.click(screen.getByRole("button", { name: "Delete note: Keep vocal dry" }));
    expect(props.onNoteChange).toHaveBeenCalledTimes(2);
  });

  it("yields Escape to an open modal dialog while an inline editor is active", () => {
    const props = makeProps();
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.appendChild(dialog);
    try {
      render(<SetPanel {...props} />);
      fireEvent.click(screen.getByRole("button", { name: "dark garage, 2am" }));
      fireEvent.keyDown(window, { key: "Escape" });
      // Inline editor stayed open because the modal dialog owns Escape first.
      expect(screen.getByRole("textbox", { name: "Goal" })).toBeTruthy();
    } finally {
      dialog.remove();
    }
  });

  it("preserves drafts across hide/show and stops intercepting Escape while hidden", () => {
    const props = makeProps();
    const windowEscape = vi.fn();
    window.addEventListener("keydown", windowEscape);
    try {
      const { rerender } = render(<SetPanel {...props} open={true} />);
      fireEvent.click(screen.getByRole("button", { name: "dark garage, 2am" }));
      fireEvent.change(screen.getByRole("textbox", { name: "Goal" }), { target: { value: "unsaved goal draft" } });
      fireEvent.change(screen.getByLabelText("Add a note"), { target: { value: "unsaved note draft" } });

      rerender(<SetPanel {...props} open={false} />);
      fireEvent.keyDown(window, { key: "Escape" });
      expect(windowEscape).toHaveBeenCalledTimes(1);

      rerender(<SetPanel {...props} open={true} />);
      expect((screen.getByRole("textbox", { name: "Goal" }) as HTMLTextAreaElement).value).toBe("unsaved goal draft");
      expect((screen.getByLabelText("Add a note") as HTMLInputElement).value).toBe("unsaved note draft");
    } finally {
      window.removeEventListener("keydown", windowEscape);
    }
  });
});
