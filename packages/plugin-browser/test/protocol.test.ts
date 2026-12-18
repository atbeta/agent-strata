import { describe, expect, test } from "bun:test";
import { loadManifest } from "@agent-strata/plugin-sdk";
import { manifest } from "../src/index";
import {
  BROWSER_PROTOCOL,
  displayPairingCode,
  isHttpUrl,
  normalizePairingCode,
  originOf,
  parseFrame,
  redactUrl,
} from "../src/protocol";

describe("browser plugin protocol", () => {
  test("the manifest loads and declares the self-authenticated bridge subpath", () => {
    const loaded = loadManifest(manifest);
    expect(loaded.id).toBe("browser");
    expect(loaded.default).toBe("disabled");
    expect(loaded.selfAuthenticatedUpgrade).toEqual(["/bridge"]);
    const names = loaded.tools.map((tool) => tool.name);
    expect(names.sort()).toEqual(
      [
        "status",
        "tabs",
        "snapshot_page",
        "wait_for",
        "click_element",
        "fill_element",
        "press_key",
        "scroll_page",
        "open",
        "navigate_page",
        "take_screenshot",
        "console_messages",
        "network",
        "release",
        "close",
      ].sort(),
    );
  });

  test("no browser tool name carries the app brand", () => {
    // White-label builds only change productName/identifier/dataDir; tool
    // names come from this manifest alone and must stay neutral. The names
    // that would collide with OpenCode 2's own `browser` namespace are
    // suffixed in the manifest (snapshot_page, click_element, …), never
    // prefixed with a brand.
    for (const tool of manifest.tools) {
      expect(tool.name).not.toMatch(/strata|carrier/i);
    }
  });

  test("pairing codes are forgiving to type and strict about shape", () => {
    expect(normalizePairingCode("abcd-efgh")).toBe("ABCDEFGH");
    expect(normalizePairingCode(" ab cd ef gh ")).toBe("ABCDEFGH");
    expect(normalizePairingCode("ABCDEFG")).toBeUndefined();
    expect(normalizePairingCode("ABCDEFGHI")).toBeUndefined();
    expect(normalizePairingCode(12345678)).toBeUndefined();
    expect(displayPairingCode("ABCDEFGH")).toBe("ABCD-EFGH");
  });

  test("only plain http(s) URLs without embedded credentials are grantable", () => {
    expect(isHttpUrl("https://example.com/a?b=1")).toBe(true);
    expect(isHttpUrl("http://localhost:3000")).toBe(true);
    expect(isHttpUrl("file:///etc/passwd")).toBe(false);
    expect(isHttpUrl("javascript:alert(1)")).toBe(false);
    expect(isHttpUrl("https://user:pass@example.com")).toBe(false);
    expect(isHttpUrl("not a url")).toBe(false);
  });

  test("originOf and redactUrl keep what a diagnostic needs and drop the rest", () => {
    expect(originOf("https://example.com:8443/path?token=1")).toBe("https://example.com:8443");
    expect(originOf("chrome://extensions")).toBeUndefined();
    expect(redactUrl("https://example.com/path?token=secret#frag")).toBe("https://example.com/path");
  });

  test("parseFrame rejects malformed frames", () => {
    expect(parseFrame("not json")).toBeUndefined();
    expect(parseFrame(JSON.stringify({ no: true }))).toBeUndefined();
    expect(parseFrame(JSON.stringify({ t: "hello", protocol: BROWSER_PROTOCOL }))?.t).toBe("hello");
  });
});
