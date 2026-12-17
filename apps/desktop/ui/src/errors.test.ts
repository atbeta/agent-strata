import { describe, expect, test } from "bun:test";
import { setLocale, t } from "./i18n";
import { DisplayError, explain, fadeKeyed, fadeSignal, ServiceError } from "./errors";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("fadeSignal", () => {
  test("a message fades on its own; the empty value clears at once", async () => {
    const [err, setErr] = fadeSignal("", 20);
    setErr("nope");
    expect(err()).toBe("nope");
    setErr("");
    expect(err()).toBe("");
    setErr("again");
    await sleep(40);
    expect(err()).toBe("");
  });

  test("a new message resets the clock instead of dying under the old one", async () => {
    const [err, setErr] = fadeSignal("", 40);
    setErr("first");
    await sleep(25);
    setErr("second");
    await sleep(25);
    // 50ms in — the first timer would have fired; the second message is still fresh
    expect(err()).toBe("second");
    await sleep(25);
    expect(err()).toBe("");
  });
});

describe("fadeKeyed", () => {
  test("each key fades on its own clock; empty text clears it", async () => {
    const [errs, setErr] = fadeKeyed(25);
    setErr("a", "one");
    setErr("b", "two");
    expect(errs()).toEqual({ a: "one", b: "two" });
    setErr("a", "");
    expect(errs()).toEqual({ b: "two" });
    await sleep(45);
    expect(errs()).toEqual({});
  });
});

describe("localized action failures", () => {
  for (const lang of ["zh", "en"] as const) {
    test(`${lang} never echoes untrusted messages, even on credential and prompt failures`, () => {
      setLocale(lang);
      try {
        const raw = "server echoed a private draft or API key";
        expect(explain(new Error(raw), "err.send")).toBe(t("err.send"));
        expect(explain("Error: prompt was not accepted", "err.send")).toBe(t("err.send"));
        const error = new ServiceError(raw, "constructor", 502);
        expect(explain(error, "settings.provider.failed")).toBe(
          t("error.status", { status: 502, message: t("settings.provider.failed") }),
        );
        expect(error.message).toBe(raw);
        expect(explain(new ServiceError(raw, "skill_exists", 409))).toBe(t("error.skillExists"));
        expect(explain(new ServiceError(raw, "inbox-gone", 404))).toBe(t("message.queued.gone"));
        expect(explain(new ServiceError(raw, undefined, 503))).toBe(t("error.busy"));
        expect(explain(new TypeError("Load failed"))).toBe(t("error.serviceUnreachable"));
        expect(explain(new DOMException("time", "TimeoutError"))).toBe(t("error.timeout"));
        expect(explain(new DisplayError(t("cmd.rename.missing")))).toBe(t("cmd.rename.missing"));
      } finally {
        setLocale("zh");
      }
    });
  }
});
