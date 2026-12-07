import { describe, expect, test } from "bun:test";
import { parseRuntimeError, runtimeErrorText, runtimeFaultText } from "./runtime-error";

describe("parseRuntimeError", () => {
  test("splits a stored code from the detail that fills it in", () => {
    expect(parseRuntimeError("versionUnsupported:please download a new version")).toEqual({
      code: "versionUnsupported",
      detail: "please download a new version",
    });
  });

  test("a code with no detail is still a code", () => {
    expect(parseRuntimeError("notFound")).toEqual({ code: "notFound", detail: "" });
  });

  test("nothing is nothing", () => {
    expect(parseRuntimeError(undefined)).toBeUndefined();
  });
});

describe("runtimeErrorText", () => {
  test("an unsupported build says so instead of showing the code", () => {
    const text = runtimeErrorText("versionUnsupported:please download a new version");
    expect(text).toBeDefined();
    expect(text).not.toContain("versionUnsupported");
    expect(text).toContain("please download a new version");
  });

  test("an unknown code falls back to the stored text verbatim", () => {
    // A newer shell talking to an older page is a real combination, and the
    // stored text is still more use than nothing.
    expect(runtimeErrorText("somethingNew:detail")).toBe("somethingNew:detail");
  });
});

describe("runtimeFaultText", () => {
  test("names the faults the reader can act on", () => {
    for (const code of [
      "notFound",
      "notRunnable",
      "versionEmpty",
      "versionExited",
      "versionMismatch",
      "versionTimeout",
      "versionUnsupported",
    ]) {
      expect(runtimeFaultText(code)).toBeDefined();
    }
  });

  test("a parked login is not a fault in the install", () => {
    // The gate has a form for a login; this is not a broken binary.
    expect(runtimeFaultText("authParked")).toBeUndefined();
  });

  test("a question nobody can answer is not a fault either", () => {
    expect(runtimeFaultText("needsInput:unknown:are you sure?")).toBeUndefined();
  });

  test("nothing is nothing", () => {
    expect(runtimeFaultText(undefined)).toBeUndefined();
  });
});
