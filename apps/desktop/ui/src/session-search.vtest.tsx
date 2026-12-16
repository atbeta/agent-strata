import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { emptySessionView } from "@agent-strata/projector";
import { SearchPanel, useSessionSearch } from "./session-search";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

function mountSearch() {
  Element.prototype.scrollIntoView ??= () => {};
  const view = emptySessionView("opencode:test", "opencode");
  view.turns = ["first", "second"].map((turn_id) => ({ turn_id, assistant: [], tool_calls: [] }));
  const jump = vi.fn();
  const host = document.createElement("div");
  document.body.appendChild(host);
  const fetch = vi.fn(async () => Response.json({
    hits: view.turns.map(({ turn_id }) => ({ turn_id, snippet: "[text]" })),
    more: false,
    partial: false,
  }));
  vi.stubGlobal("fetch", fetch);
  let search!: ReturnType<typeof useSessionSearch>;
  dispose = render(() => {
    search = useSessionSearch({ sessionId: () => "opencode:test", view: () => view, jumpToHit: jump });
    return <SearchPanel search={search} bindPanel={() => {}} />;
  }, host);
  return { search, jump, host, fetch };
}

test("a changed query resets the selection and cannot step through the previous hits", async () => {
  const { search, jump, host, fetch } = mountSearch();
  search.openSearch("text");
  await vi.waitFor(() => expect(search.targets()).toHaveLength(2));
  host.querySelector("input")!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", isComposing: true, bubbles: true }));
  expect(jump).not.toHaveBeenCalled();
  search.step(1);
  expect(jump).toHaveBeenCalledWith(expect.objectContaining({ turn_id: "second" }), "text");
  search.onQuery("another");
  expect(search.hitAt()).toBe(0);
  search.step(1);
  expect(jump).toHaveBeenCalledTimes(1);
  search.closeSearch();
  search.openSearch();
  await new Promise((resolve) => setTimeout(resolve, 220));
  expect(fetch).toHaveBeenCalledTimes(1);
  expect(search.loading()).toBe(false);
});

test("a failed session lookup can be retried without closing the panel", async () => {
  const { search, host, fetch } = mountSearch();
  fetch.mockRejectedValueOnce(new Error("offline"));
  search.openSearch("text");
  await vi.waitFor(() => expect(host.querySelector('[role="alert"] button')).toBeTruthy());
  host.querySelector<HTMLButtonElement>('[role="alert"] button')!.click();
  expect(document.activeElement).toBe(host.querySelector("input"));
  await vi.waitFor(() => expect(host.querySelectorAll("[data-hit]")).toHaveLength(2));
  expect(host.querySelector('[role="alert"]')).toBeNull();
});

test("two hits in the same turn keep their individual message identities in reading order", async () => {
  const { search, jump, fetch, host } = mountSearch();
  const hits = [9, 3].map((seq) => ({
    turn_id: "first", seq, message_id: "reply-" + seq, type: "turn.assistant", snippet: "[needle]",
  }));
  fetch.mockImplementationOnce(async () => Response.json({ hits, more: false, partial: false }));
  search.openSearch("needle");
  await vi.waitFor(() => expect(search.targets()).toHaveLength(2));
  const input = host.querySelector("input")!;
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({ message_id: "reply-3" }), "needle");
  input.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(jump).toHaveBeenLastCalledWith(expect.objectContaining({ message_id: "reply-9" }), "needle");
});
