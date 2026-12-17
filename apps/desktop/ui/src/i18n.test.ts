import { describe, expect, test } from "bun:test";
import { compactNum, locale, num, setLocale, t, tn } from "./i18n";
import { zh, type MessageKey } from "./locales/zh";
import { en } from "./locales/en";

/** Run `body` in `lang`, then hand the window back the language it had. */
function withLocale(lang: "zh" | "en", body: () => void): void {
  const previous = locale();
  setLocale(lang);
  try {
    body();
  } finally {
    setLocale(previous);
  }
}

describe("a figure in a stat tile", () => {
  test("keeps its digits while they are the honest answer", () => {
    // A glance reads "twenty seven" or "four thousand"; rounding either of
    // those would only cost accuracy.
    expect(compactNum(27)).toBe(num(27));
    expect(compactNum(4169)).toBe(num(4169));
    expect(compactNum(99_999)).toBe(num(99_999));
  });

  test("stops counting digits once there are too many to glance at", () => {
    withLocale("en", () => {
      expect(compactNum(10_249_497)).toBe("10.2M");
      expect(compactNum(1_234_567)).toBe("1.2M");
    });
  });

  test("compacts in the window's language, not in the author's", () => {
    // Chinese reads ten million as 1024.9万, not as 10.2M.
    withLocale("zh", () => {
      expect(compactNum(10_249_497)).toBe("1024.9万");
    });
    withLocale("en", () => {
      expect(compactNum(10_249_497)).toBe("10.2M");
    });
  });

  test("a figure that is not a number reads as zero", () => {
    expect(compactNum(Number.NaN)).toBe(num(0));
  });
});

describe("interface copy", () => {
  test("both languages use the same interpolation variables", () => {
    const vars = (text: string) => Array.from(text.matchAll(/\{(\w+)\}/g), (m) => m[1]).sort();
    for (const key of Object.keys(zh) as MessageKey[]) {
      expect({ key, vars: vars(en[key]) }).toEqual({ key, vars: vars(zh[key]) });
    }
  });

  for (const lang of ["zh", "en"] as const) {
    test(`${lang} session lists and filters use the same status labels`, () => {
      withLocale(lang, () => {
        expect(t("sidebar.status.waiting")).toBe(t("session.status.needsInput"));
        expect(t("sidebar.project.filter.status.waiting")).toBe(t("session.status.needsInput"));
        expect(t("fleet.status.waiting")).toBe(t("session.status.needsInput"));
        expect(t("sidebar.status.running")).toBe(t("session.status.running"));
        expect(t("fleet.status.running")).toBe(t("session.status.running"));
      });
    });

    test(`${lang} counts tool calls, including repeated uses of the same tool`, () => {
      withLocale(lang, () => {
        expect(tn("compare.totals.tools", 1)).toBe(lang === "zh" ? "1 次工具调用" : "1 tool call");
        expect(tn("compare.totals.tools", 26)).toBe(lang === "zh" ? "26 次工具调用" : "26 tool calls");
      });
    });
  }
});
