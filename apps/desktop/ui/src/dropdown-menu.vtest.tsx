import { expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "./components/ui/dropdown-menu";

// Both the app shell and modal overlays lock the document. The @kobalte/utils
// patch keeps scrollIntoViewport moving past each scrolling ancestor.
for (const key of ["Enter", " ", "ArrowDown"]) {
  const name = key === " " ? "Space" : key;
  test(`${name} opens a dropdown in a scrolling pane under a locked root`, async () => {
    const root = document.documentElement;
    const previous = root.style.overflow;
    root.style.overflow = "hidden";
    const pane = document.body.appendChild(document.createElement("div"));
    pane.style.overflowY = "auto";
    const dispose = render(
      () => (
        <DropdownMenu>
          <DropdownMenuTrigger>Open</DropdownMenuTrigger>
          <DropdownMenuContent>
            <DropdownMenuItem>First</DropdownMenuItem>
            <DropdownMenuItem>Second</DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ),
      pane,
    );
    const trigger = pane.querySelector("button")!;
    trigger.focus();

    // A test timeout can't interrupt a synchronous loop. If Kobalte keeps
    // rediscovering the pane as its own scroll parent, let it escape and fail.
    const limit = 8;
    let reads = 0;
    const read = window.getComputedStyle;
    const guard = vi.spyOn(window, "getComputedStyle").mockImplementation((el, pseudo) => {
      if (el === pane && ++reads >= limit) return read(root);
      return read(el, pseudo);
    });
    const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
    try {
      trigger.dispatchEvent(new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }));
      expect(reads, "scroll parent traversal did not advance").toBeLessThan(limit);
      await vi.waitFor(() => {
        const highlighted = document.querySelector("[role=menuitem][data-highlighted]");
        expect(highlighted?.textContent).toBe("First");
      });
      expect(root.style.overflow).toBe("hidden");
    } finally {
      guard.mockRestore();
      dispose();
      scroll.mockRestore();
      pane.remove();
      root.style.overflow = previous;
    }
  }, 2000);
}
