import { afterEach, describe, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";

const platformMock = vi.hoisted(() => ({ platform: "macos" as "macos" | "windows" | "linux" }));

vi.mock("@/shell", () => ({
  shellPlatform: () => platformMock.platform,
}));

import { CommandDialog } from "./components/ui/command-dialog";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  platformMock.platform = "macos";
});

describe("CommandDialog behavior", () => {
  test("applies backdrop blur on macOS and omits it on Windows", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);

    platformMock.platform = "macos";
    dispose = render(
      () => (
        <CommandDialog open={true} label="Palette" onClose={() => {}}>
          <div>Content</div>
        </CommandDialog>
      ),
      host,
    );
    const macOverlay = document.querySelector(".fixed.inset-0");
    expect(macOverlay?.className).toContain("backdrop-blur-[2px]");
    dispose();

    platformMock.platform = "windows";
    dispose = render(
      () => (
        <CommandDialog open={true} label="Palette" onClose={() => {}}>
          <div>Content</div>
        </CommandDialog>
      ),
      host,
    );
    const winOverlay = document.querySelector(".fixed.inset-0");
    expect(winOverlay?.className).not.toContain("backdrop-blur-[2px]");
  });

  async function mountFocusCase(focusVisible: boolean) {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const trigger = document.createElement("button");
    trigger.textContent = "Open";
    document.body.appendChild(trigger);

    const origMatches = trigger.matches.bind(trigger);
    trigger.matches = (selector: string) => (selector === ":focus-visible" ? focusVisible : origMatches(selector));

    const focusSpy = vi.spyOn(trigger, "focus");
    const [open, setOpen] = createSignal(false);
    dispose = render(
      () => (
        <CommandDialog open={open()} label="Palette" onClose={() => setOpen(false)}>
          <button type="button">Inside</button>
        </CommandDialog>
      ),
      host,
    );

    trigger.focus();
    expect(document.activeElement).toBe(trigger);
    focusSpy.mockClear();
    setOpen(true);
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Inside"));
    document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(open()).toBe(false));
    dispose();
    dispose = undefined;
    await new Promise((r) => setTimeout(r, 25));
    return focusSpy;
  }

  test("does not restore focus with preventScroll when trigger was not :focus-visible", async () => {
    const focusSpy = await mountFocusCase(false);
    expect(focusSpy).not.toHaveBeenCalledWith({ preventScroll: true });
  });

  test("restores focus with preventScroll when trigger was :focus-visible", async () => {
    const focusSpy = await mountFocusCase(true);
    expect(focusSpy).toHaveBeenCalledWith({ preventScroll: true });
  });
});
