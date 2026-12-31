import { afterEach, describe, expect, test, vi } from "vitest";
import { createRoot, createSignal } from "solid-js";
import { render } from "solid-js/web";
import { commandForChord } from "./commands";
import { CommandPalette } from "./palette";
import { registerAppCommands } from "./use-app-commands";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

describe("one command/search panel and unified shortcuts", () => {
  test("Ctrl+K and Ctrl+Shift+P both toggle the same palette signal", () => {
    const [open, setOpen] = createSignal(false);
    dispose = createRoot((cleanup) => {
      registerAppCommands({
        setPaletteOpen: setOpen,
        requestNewSession: () => {},
        toggleSidebar: () => {},
        openFleet: () => {},
        sessionCount: () => 2,
        moveSession: () => {},
      });
      return cleanup;
    });

    const ctrlK = commandForChord(new KeyboardEvent("keydown", { key: "k", ctrlKey: true }));
    expect(ctrlK?.id).toBe("app.search");
    ctrlK?.run();
    expect(open()).toBe(true);

    const ctrlShiftP = commandForChord(
      new KeyboardEvent("keydown", { key: "p", ctrlKey: true, shiftKey: true }),
    );
    expect(ctrlShiftP?.id).toBe("app.palette");
    ctrlShiftP?.run();
    expect(open()).toBe(false);
  });

  test("typing in the mounted CommandPalette forwards the query to onQuery without local state shadow", () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const [query, setQuery] = createSignal("");
    const onQuery = vi.fn((next: string) => setQuery(next));

    dispose = render(
      () => (
        <CommandPalette
          open={true}
          query={query()}
          onQuery={onQuery}
          kind="all"
          onKind={() => {}}
          workspace=""
          workspaces={[]}
          currentWorkspace={undefined}
          onWorkspace={() => {}}
          archived={false}
          onArchived={() => {}}
          results={undefined}
          searching={false}
          loadingMore={false}
          searchWaiting={false}
          searchFailed={false}
          onRetrySearch={() => {}}
          onLoadMore={() => {}}
          onOpenSession={() => {}}
          onOpenHit={() => {}}
          onClose={() => {}}
        />
      ),
      host,
    );

    const input = document.querySelector("input");
    expect(input).toBeTruthy();
    input!.value = "refactor";
    input!.dispatchEvent(new Event("input", { bubbles: true }));
    expect(onQuery).toHaveBeenCalledWith("refactor");
    expect(query()).toBe("refactor");
  });
});
