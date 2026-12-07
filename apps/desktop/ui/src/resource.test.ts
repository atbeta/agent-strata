import { describe, expect, test } from "bun:test";
import { settled } from "./resource";

describe("a failed refresh keeps the last answer", () => {
  test("an error with a previous value still shows that value", () => {
    const view = { id: "s" };
    const resource = Object.assign(() => view, { error: new Error("down"), latest: view });
    expect(settled(resource)).toBe(view);
  });

  test("the first load, which never arrived, still reads as nothing", () => {
    const resource = Object.assign(() => undefined as { id: string } | undefined, {
      error: new Error("down"),
      latest: undefined,
    });
    expect(settled(resource)).toBeUndefined();
  });

  test("a resource that is fine is read as itself", () => {
    const view = { id: "s" };
    const resource = Object.assign(() => view, { error: undefined, latest: view });
    expect(settled(resource)).toBe(view);
  });
});
