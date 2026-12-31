import type { ToolCallResult } from "@agent-strata/plugin-sdk";
import {
  consoleTool,
  doctorTool,
  downloadsTool,
  evaluateTool,
  framesTool,
  historyTool,
  networkTool,
  readTextTool,
  screenshotTool,
  snapshotTool,
  statusTool,
  tabsTool,
  textEventsTool,
} from "./inspect";
import {
  clickTool,
  dragTool,
  dropFilesTool,
  fillFieldsTool,
  fillTool,
  hoverTool,
  insertHtmlTool,
  pasteSecretTool,
  pressTool,
  scrollTool,
  setFilesTool,
} from "./interact";
import {
  activateTool,
  assertTool,
  batchTool,
  closeTool,
  emulateTool,
  handoffTool,
  navigateTool,
  openTool,
  pdfTool,
  releaseTool,
  resizeTool,
  routeTool,
  traceTool,
  unrouteTool,
  waitResponseTool,
  waitTool,
} from "./lifecycle";
import type { BridgeToolHost } from "./types";

export type { BridgeToolHost } from "./types";

export async function dispatchBrowserTool(
  host: BridgeToolHost,
  tool: string,
  input: Record<string, unknown>,
  sessionId: string,
  signal?: AbortSignal,
): Promise<ToolCallResult> {
  switch (tool) {
    case "status":
      return statusTool(host, sessionId);
    case "tabs":
      return tabsTool(host, sessionId);
    case "history":
      return historyTool(host, input, sessionId);
    case "doctor":
      return await doctorTool(host, input, sessionId, signal);
    case "list_frames":
      return await framesTool(host, input, sessionId, signal);
    case "activate":
      return await activateTool(host, input, sessionId, signal);
    case "set_files":
      return await setFilesTool(host, input, sessionId, signal);
    case "drop_files":
      return await dropFilesTool(host, input, sessionId, signal);
    case "fill_form_fields":
      return await fillFieldsTool(host, input, sessionId, signal);
    case "text_events":
      return await textEventsTool(host, input, sessionId, signal);
    case "snapshot_page":
      return await snapshotTool(host, input, sessionId, signal);
    case "read_text":
      return await readTextTool(host, input, sessionId, signal);
    case "evaluate_script":
      return await evaluateTool(host, input, sessionId, signal);
    case "resize":
      return await resizeTool(host, input, sessionId, signal);
    case "emulate":
      return await emulateTool(host, input, sessionId, signal);
    case "route":
      return await routeTool(host, input, sessionId, signal);
    case "unroute":
      return await unrouteTool(host, input, sessionId, signal);
    case "record_trace":
      return await traceTool(host, input, sessionId, signal);
    case "save_pdf":
      return await pdfTool(host, input, sessionId, signal);
    case "wait_for":
      return await waitTool(host, input, sessionId, signal);
    case "wait_response":
      return await waitResponseTool(host, input, sessionId, signal);
    case "assert":
      return await assertTool(host, input, sessionId, signal);
    case "batch":
      return await batchTool(host, input, sessionId, signal);
    case "click_element":
      return await clickTool(host, input, sessionId, signal);
    case "hover_element":
      return await hoverTool(host, input, sessionId, signal);
    case "drag_element":
      return await dragTool(host, input, sessionId, signal);
    case "fill_element":
      return await fillTool(host, input, sessionId, signal);
    case "insert_html":
      return await insertHtmlTool(host, input, sessionId, signal);
    case "press_key":
      return await pressTool(host, input, sessionId, signal);
    case "scroll_page":
      return await scrollTool(host, input, sessionId, signal);
    case "open":
      return await openTool(host, input, sessionId, signal);
    case "navigate_page":
      return await navigateTool(host, input, sessionId, signal);
    case "take_screenshot":
      return await screenshotTool(host, input, sessionId, signal);
    case "console_messages":
      return await consoleTool(host, input, sessionId, signal);
    case "network":
      return await networkTool(host, input, sessionId, signal);
    case "downloads":
      return await downloadsTool(host, input, sessionId, signal);
    case "paste_secret":
      return await pasteSecretTool(host, input, sessionId, signal);
    case "release":
      return releaseTool(host, input, sessionId);
    case "handoff":
      return await handoffTool(host, input, sessionId, signal);
    case "close":
      return await closeTool(host, input, sessionId, signal);
    default:
      return { output: `unknown browser tool ${tool}`, isError: true };
  }
}
