import { describe, expect, test } from "bun:test";
import { loadManifest } from "@agent-strata/plugin-sdk";
import { createBrowserPlugin, manifest } from "../src/index";
import {
  BROWSER_PROTOCOL,
  displayPairingCode,
  isHttpUrl,
  normalizePairingCode,
  originOf,
  parseElementRef,
  parseFrame,
  redactUrl,
} from "../src/protocol";

describe("browser plugin protocol", () => {
  test("the manifest loads and declares the self-authenticated bridge subpath", () => {
    const loaded = loadManifest(manifest);
    expect(loaded.id).toBe("browser");
    expect(loaded.default).toBe("disabled");
    expect(loaded.selfAuthenticatedUpgrade).toEqual(["/bridge"]);
    expect(loaded.hooks?.systemPrompt).toBe(true);
    const names = loaded.tools.map((tool) => tool.name);
    expect(names.sort()).toEqual(
      [
        "status",
        "tabs",
        "history",
        "doctor",
        "list_frames",
        "activate",
        "set_files",
        "drop_files",
        "text_events",
        "snapshot_page",
        "wait_for",
        "wait_response",
        "assert",
        "batch",
        "click_element",
        "hover_element",
        "drag_element",
        "fill_element",
        "insert_html",
        "press_key",
        "scroll_page",
        "open",
        "navigate_page",
        "take_screenshot",
        "console_messages",
        "network",
        "downloads",
        "paste_secret",
        "release",
        "handoff",
        "close",
        "read_text",
        "evaluate_script",
        "resize",
        "emulate",
        "route",
        "unroute",
        "record_trace",
        "save_pdf",
      ].sort(),
    );
  });

  test("runtime guidance teaches recovery and is withheld from blocked sessions", async () => {
    const plugin = createBrowserPlugin({ sessionBlocked: (sessionId) => sessionId.startsWith("remote:") ? "remote" : undefined });
    const guidance = await plugin.systemPrompt?.("local:one");
    expect(guidance).toContain("browser_handoff");
    expect(guidance).toContain("browser_batch");
    expect(guidance).toContain("browser_fill_element");
    expect(guidance).toContain("browser_press_key");
    expect(guidance).toContain("browser_insert_html");
    expect(guidance).toContain("never retry");
    expect(await plugin.systemPrompt?.("remote:one")).toBeUndefined();
  });

  test("no tool name collides with OpenCode's own browser namespace", () => {
    // OpenCode 2.4.3 registers these as browser_<name> (dots become
    // underscores). Its registry keys tools by that name, so a plugin tool
    // with the same one is dropped silently — the model then never sees it.
    const opencode = [
      "back", "check", "click", "console", "cpu.analyze", "cpu.start", "cpu.stop", "dialog", "drag", "evaluate",
      "files.drop", "files.get", "files.list", "files.upload", "fill", "fill_form", "find", "forward", "frames", "heap.compare",
      "heap.object", "heap.query", "heap.snapshot", "heap.summary", "hover", "lighthouse", "navigate", "network.get",
      "network.list", "press", "reload", "screenshot", "scroll", "select", "snapshot", "stop", "tabs.close",
      "tabs.focus", "tabs.list", "tabs.open", "trace.analyze", "trace.start", "trace.stop", "wait",
    ].map((name) => `browser_${name.replace(/\./g, "_")}`);
    const ours = manifest.tools.map((tool) => `browser_${tool.name}`);
    expect(ours.filter((name) => opencode.includes(name))).toEqual([]);
  });

  test("tools follow the reader's posture except clipboard secrets, which always ask", () => {
    for (const tool of manifest.tools) expect(tool.policy?.default).toBe(tool.name === "paste_secret" ? "ask" : "allow");
  });

  test("every browser tool declares a uniform globe renderer icon", () => {
    const renderers = manifest.ui?.toolRenderers ?? {};
    for (const tool of manifest.tools) {
      expect(renderers[tool.name]?.icon).toBe("globe");
      expect(renderers[tool.name]?.kind).not.toBe("read");
    }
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

  test("parseElementRef parses top-level and frame-prefixed refs", () => {
    expect(parseElementRef("e3")).toEqual({ ref: "e3" });
    expect(parseElementRef("f2:e12")).toEqual({ ref: "f2:e12", frameAlias: "f2" });
    expect(parseElementRef("f0:e1")).toEqual({ ref: "f0:e1", frameAlias: "f0" });
    expect(parseElementRef("bad")).toBeUndefined();
    expect(parseElementRef("f:e1")).toBeUndefined();
    expect(parseElementRef("f1:x1")).toBeUndefined();
  });
});
