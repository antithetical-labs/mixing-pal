// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { Header } from "./Header";

afterEach(cleanup);

describe("Header app menu", () => {
  it("opens Settings and Quit actions from the header menu", () => {
    const onOpenSettings = vi.fn();
    const onQuit = vi.fn();
    render(
      <Header
        connected
        onCollapse={() => {}}
        onOpenSettings={onOpenSettings}
        onQuit={onQuit}
      />,
    );

    const trigger = screen.getByRole("button", { name: "App menu" });
    expect(trigger.getAttribute("aria-expanded")).toBe("false");

    fireEvent.click(trigger);
    expect(trigger.getAttribute("aria-expanded")).toBe("true");
    fireEvent.click(screen.getByRole("menuitem", { name: /Settings/ }));
    expect(onOpenSettings).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(trigger);
    fireEvent.click(screen.getByRole("menuitem", { name: /Quit Mixing Pal/ }));
    expect(onQuit).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).toBeNull();
  });

  it("closes on Escape without bubbling to window-level card collapse", () => {
    const windowEscape = vi.fn();
    window.addEventListener("keydown", windowEscape);
    render(<Header connected onCollapse={() => {}} onQuit={() => {}} />);

    const trigger = screen.getByRole("button", { name: "App menu" });
    fireEvent.click(trigger);
    expect(screen.getByRole("menu")).toBeTruthy();

    fireEvent.keyDown(window, { key: "Escape" });
    window.removeEventListener("keydown", windowEscape);

    expect(screen.queryByRole("menu")).toBeNull();
    expect(windowEscape).not.toHaveBeenCalled();
    expect(document.activeElement).toBe(trigger);
  });

  it("closes on outside click, blur, and omits the trigger when neither action is provided", () => {
    const { rerender } = render(<Header connected onCollapse={() => {}} onQuit={() => {}} />);
    fireEvent.click(screen.getByRole("button", { name: "App menu" }));
    expect(screen.getByRole("menu")).toBeTruthy();

    fireEvent.mouseDown(document.body);
    expect(screen.queryByRole("menu")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "App menu" }));
    expect(screen.getByRole("menu")).toBeTruthy();
    fireEvent.blur(window);
    expect(screen.queryByRole("menu")).toBeNull();

    rerender(<Header connected onCollapse={() => {}} />);
    expect(screen.queryByRole("button", { name: "App menu" })).toBeNull();
  });

  it("yields Escape to an open modal dialog", () => {
    const dialog = document.createElement("dialog");
    dialog.setAttribute("open", "");
    document.body.appendChild(dialog);
    try {
      render(<Header connected onCollapse={() => {}} onQuit={() => {}} />);
      fireEvent.click(screen.getByRole("button", { name: "App menu" }));
      expect(screen.getByRole("menu")).toBeTruthy();

      fireEvent.keyDown(window, { key: "Escape" });
      expect(screen.getByRole("menu")).toBeTruthy();
    } finally {
      dialog.remove();
    }
  });
});
