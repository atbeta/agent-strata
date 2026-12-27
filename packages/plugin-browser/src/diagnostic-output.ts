import { isObject, redactUrl, textIn } from "./protocol";

export function formatConsoleMessages(pageId: string, result: { entries?: unknown }, levels: readonly string[]): string {
  const entries = Array.isArray(result?.entries) ? result.entries : [];
  if (entries.length === 0) {
    const levelNote = levels.length > 0 ? ` at level ${levels.join("/")}` : "";
    return `Page ${pageId}: no console messages${levelNote} since it was granted.`;
  }
  const lines = entries.map((raw) => {
    const entry = isObject(raw) ? raw : {};
    const seq = typeof entry.seq === "number" ? entry.seq : 0;
    const level = textIn(entry.level, "log", 20);
    const frameTag = typeof entry.frame === "string" && entry.frame && entry.frame !== "f0" ? ` ${entry.frame}` : "";
    const text = textIn(entry.text, "", 1200).replace(/\s+/g, " ");
    return `#${seq} [${level}${frameTag}] ${text}`;
  });
  return `Console for page ${pageId} (${entries.length}):\n${lines.join("\n")}`;
}

function timingLabel(entry: Record<string, unknown>): string {
  const duration = typeof entry.durationMs === "number" ? `, ${Math.round(entry.durationMs)} ms` : "";
  const type = typeof entry.type === "string" ? ` [${entry.type}]` : "";
  return duration + type;
}

export function formatNetworkSummary(pageId: string, result: { entries?: unknown; preAttach?: unknown }): string {
  const entries = Array.isArray(result?.entries) ? result.entries : [];
  const preAttach = Array.isArray(result?.preAttach) ? result.preAttach : [];
  if (entries.length === 0 && preAttach.length === 0) {
    return `Page ${pageId}: no network requests recorded since Agent attached to this tab. To capture the full page load with headers and bodies, call browser_navigate_page with action "reload".`;
  }
  const sections: string[] = [];
  if (entries.length > 0) {
    const lines = entries.map((raw) => {
      const entry = isObject(raw) ? raw : {};
      const seq = typeof entry.seq === "number" ? entry.seq : 0;
      const method = textIn(entry.method, "GET", 10);
      const url = redactUrl(textIn(entry.url, "", 2000));
      const status = typeof entry.status === "number" ? String(entry.status) : typeof entry.failed === "string" ? `failed: ${entry.failed}` : "pending";
      const frameTag = typeof entry.frame === "string" && entry.frame && entry.frame !== "f0" ? ` (${entry.frame})` : "";
      return `#${seq} ${method} ${url} → ${status}${timingLabel(entry)}${frameTag}`;
    });
    sections.push(`Network for page ${pageId} (${entries.length}):\n${lines.join("\n")}`);
  }
  if (preAttach.length > 0) {
    const preLines = preAttach.map((raw) => {
      const entry = isObject(raw) ? raw : {};
      const url = redactUrl(textIn(entry.url, "", 2000));
      const status = typeof entry.status === "number" ? ` → ${entry.status}` : "";
      return `${url}${status}${timingLabel(entry)}`;
    });
    sections.push(
      `Loaded before Agent attached (${preAttach.length}, performance timing only — headers and bodies require browser_navigate_page with action "reload"):\n${preLines.join("\n")}`,
    );
  }
  return sections.join("\n\n");
}
