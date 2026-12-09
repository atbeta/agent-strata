import { beforeEach, expect, test } from "vitest";
import { createRoot, createRenderEffect } from "solid-js";
import { lastEventOf, lastFrameAt, noteFrame, resetActivityClock } from "./activity-clock";

/**
 * How often a clock wakes the pane reading it.
 *
 * This lives under vitest rather than `bun test` because it is the one thing
 * about the clock that only exists at runtime: under `bun test` `solid-js`
 * resolves to the SSR build, where a signal has no subscribers and every count
 * below would read as one no matter what the module did.
 */

const NOW = 1_700_000_000_000;

beforeEach(() => {
  resetActivityClock();
});

function watch(read: () => unknown): { wakes: () => number; stop: () => void } {
  let wakes = 0;
  const stop = createRoot((dispose) => {
    createRenderEffect(() => {
      read();
      wakes += 1;
    });
    return dispose;
  });
  return { wakes: () => wakes, stop };
}

test("a pane watching a session is woken once a second, not once a frame", () => {
  const pane = watch(() => lastEventOf("a"));
  expect(pane.wakes()).toBe(1);
  // A streaming reply: a frame every 50ms for a second.
  for (let i = 0; i < 20; i += 1) noteFrame({ session_id: "a", type: "turn.assistant" }, NOW + i * 50);
  expect(pane.wakes()).toBe(2);
  noteFrame({ session_id: "a", type: "turn.assistant" }, NOW + 1_000);
  expect(pane.wakes()).toBe(3);
  pane.stop();
});

test("another session's frames do not wake it at all", () => {
  const pane = watch(() => lastEventOf("a"));
  for (let i = 0; i < 20; i += 1) noteFrame({ session_id: "b", type: "turn.assistant" }, NOW + i * 50);
  expect(pane.wakes()).toBe(1);
  pane.stop();
});

test("the frame clock wakes every pane at most once a second", () => {
  const pane = watch(() => lastFrameAt());
  expect(pane.wakes()).toBe(1);
  for (let i = 0; i < 20; i += 1) noteFrame({ session_id: "a", type: "turn.assistant" }, NOW + i * 50);
  expect(pane.wakes()).toBe(2);
  pane.stop();
});
