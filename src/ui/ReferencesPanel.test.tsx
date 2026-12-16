// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { ReferencesPanel } from "./ReferencesPanel";
import { ReferenceSummary } from "../model/references";

afterEach(cleanup);

function track(id: string, name: string, note = ""): ReferenceSummary {
  return {
    id,
    name,
    note,
    seconds: 215,
    added_at: 1000,
    lufs: -8.4,
    low_peak_hz: 55,
    low_peak_note: "A1",
    dynamic_contrast_lu: 6.2,
  };
}

describe("ReferencesPanel", () => {
  it("renders the empty state and calls onAdd", async () => {
    const onAdd = vi.fn(async () => {});
    render(
      <ReferencesPanel
        tracks={[]}
        activeIds={[]}
        onAdd={onAdd}
        onToggleActive={async () => {}}
        onUpdate={async () => {}}
        onDelete={async () => {}}
        onClose={() => {}}
      />,
    );

    expect(screen.getByText(/Audio stays on your Mac/)).toBeTruthy();
    expect(screen.queryByRole("button", { name: "+ Add track" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Add reference track" }));
    await waitFor(() => expect(onAdd).toHaveBeenCalledTimes(1));
  });

  it("intercepts Escape during edit even when focus leaves the inputs", () => {
    const onClose = vi.fn();
    render(
      <ReferencesPanel
        tracks={[track("1", "Burial - Archangel")]}
        activeIds={["1"]}
        onAdd={async () => {}}
        onToggleActive={async () => {}}
        onUpdate={async () => {}}
        onDelete={async () => {}}
        onClose={onClose}
      />,
    );

    fireEvent.click(screen.getByRole("button", { name: "Burial - Archangel" }));
    expect(screen.getByLabelText("Reference track name")).toBeTruthy();
    // Move focus off the input onto the Save button, then press Escape.
    screen.getByRole("button", { name: "Save" }).focus();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByLabelText("Reference track name")).toBeNull();
    expect(onClose).not.toHaveBeenCalled();

    // Second Escape closes the panel.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });

  it("enforces the 3-active cap, edits name/note, deletes, and closes on Done or Escape", async () => {
    const onToggleActive = vi.fn(async () => {});
    const onUpdate = vi.fn(async () => {});
    const onDelete = vi.fn(async () => {});
    const onClose = vi.fn();

    render(
      <ReferencesPanel
        tracks={[
          track("1", "Burial - Archangel", "sub target"),
          track("2", "Bicep - Glue"),
          track("3", "Overmono - So U Kno"),
          track("4", "Four Tet - Baby"),
        ]}
        activeIds={["1", "2", "3"]}
        onAdd={async () => {}}
        onToggleActive={onToggleActive}
        onUpdate={onUpdate}
        onDelete={onDelete}
        onClose={onClose}
      />,
    );

    expect(screen.getByText("Active in this set: 3 of 3")).toBeTruthy();
    expect(screen.getByText("4 of 50")).toBeTruthy();
    expect(screen.getByText("sub target")).toBeTruthy();
    expect(screen.getAllByText("-8.4 LUFS · low peak 55 Hz (A1) · 3:35").length).toBe(4);

    // 4th unchecked track is disabled at the 3-active cap; active ones can still uncheck.
    const fourth = screen.getByLabelText("Use Four Tet - Baby in this set") as HTMLInputElement;
    expect(fourth.disabled).toBe(true);
    const first = screen.getByLabelText("Use Burial - Archangel in this set") as HTMLInputElement;
    expect(first.disabled).toBe(false);
    fireEvent.click(first);
    await waitFor(() => expect(onToggleActive).toHaveBeenCalledWith("1"));

    // Inline rename + note edit.
    fireEvent.click(screen.getByRole("button", { name: "Bicep - Glue" }));
    fireEvent.change(screen.getByLabelText("Reference track name"), { target: { value: "Glue (Master)" } });
    fireEvent.change(screen.getByLabelText("Reference note"), { target: { value: "bright top" } });
    fireEvent.click(screen.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onUpdate).toHaveBeenCalledWith("2", "Glue (Master)", "bright top"));

    // Delete.
    fireEvent.click(screen.getByLabelText("Delete Overmono - So U Kno"));
    await waitFor(() => expect(onDelete).toHaveBeenCalledWith("3"));

    // Escape closes when not editing.
    fireEvent.keyDown(window, { key: "Escape" });
    expect(onClose).toHaveBeenCalledTimes(1);
  });
});
