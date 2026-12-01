import { describe, expect, test } from "bun:test";
import { shouldRestart } from "./service-watch";

/** Long enough that the cooldown is not what decided it. */
const LONG_AGO = 60_000;

describe("when the shell is asked to start the service again", () => {
  test("one failure is a hiccup, not a dead service", () => {
    expect(shouldRestart({ failures: 1, restarting: false, msSinceLastRestart: LONG_AGO })).toBe(false);
    expect(shouldRestart({ failures: 2, restarting: false, msSinceLastRestart: LONG_AGO })).toBe(false);
  });

  test("a service that keeps failing is put back", () => {
    expect(shouldRestart({ failures: 3, restarting: false, msSinceLastRestart: LONG_AGO })).toBe(true);
    expect(shouldRestart({ failures: 9, restarting: false, msSinceLastRestart: LONG_AGO })).toBe(true);
  });

  test("a restart already under way is not started twice", () => {
    expect(shouldRestart({ failures: 9, restarting: true, msSinceLastRestart: LONG_AGO })).toBe(false);
  });

  test("a service that dies again straight away is left alone", () => {
    // Restarting it again and again is its own kind of damage.
    expect(shouldRestart({ failures: 9, restarting: false, msSinceLastRestart: 1_000 })).toBe(false);
    expect(shouldRestart({ failures: 9, restarting: false, msSinceLastRestart: LONG_AGO })).toBe(true);
  });
});
