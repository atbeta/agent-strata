import type { PluginManifest } from "@agent-strata/plugin-sdk";

const page = {
  type: "string",
  description: "Page id from browser_tabs (or browser_open). Omit to use this session's current page — the last page it chose.",
};

const frame = {
  type: "string",
  description:
    "Optional frame target from browser_list_frames: short alias (e.g. f0 for top frame, f1/f2 for child iframes including cross-origin OOPIFs), raw frameId, frame name, or unique URL substring. Omit for the top document (or when ref already carries a frame prefix such as f2:e12).",
};

const ref = {
  type: "string",
  description:
    "Element ref from the latest browser_snapshot_page, such as e3 (top document) or f2:e12 (inside frame f2).",
};
const selector = {
  type: "string",
  description:
    "CSS selector instead of ref; it must match exactly one element. Needs no snapshot. When the document itself has no match, open shadow roots are searched; \"host >>> inner\" steps into one component.",
};
const targetText = {
  type: "string",
  description: "Visible element text to locate instead of ref/selector (exact or substring match; must resolve to one element).",
};
const exact = {
  type: "boolean",
  description: "With text targeting: require an exact match instead of substring match. Default false.",
};
const actionWait = {
  type: "integer",
  minimum: 0,
  maximum: 30000,
  description:
    "Auto-wait in ms (default 5000): keep retrying while the element is missing (selector), hidden, disabled, moving or covered by another element.",
};
const dialog = {
  type: "object",
  description:
    "Handle the JavaScript dialog this action may open: accept or dismiss it, optionally filling a prompt. Without this, a dialog is dismissed automatically and reported.",
  properties: {
    action: { type: "string", enum: ["accept", "dismiss"], description: "Accept or dismiss the dialog." },
    prompt_text: { type: "string", description: "Text to enter when accepting a prompt dialog." },
  },
  required: ["action"],
  additionalProperties: false,
};

export const BATCH_TOOL_NAMES = [
  "assert",
  "click_element",
  "console_messages",
  "fill_element",
  "hover_element",
  "insert_html",
  "list_frames",
  "network",
  "press_key",
  "read_text",
  "scroll_page",
  "snapshot_page",
  "text_events",
  "wait_for",
  "wait_response",
] as const;

const responseCondition = {
  type: "object",
  description:
    "Match a network response by full-URL glob (* and ?), optional HTTP method, status and frame. The URL match may include a query string, but the result is redacted.",
  properties: {
    url: { type: "string", description: "Full-URL glob, for example *://*/api/save*." },
    method: { type: "string", description: "HTTP method, case-insensitive; omit for any method." },
    status: { type: "integer", minimum: 100, maximum: 599, description: "Required HTTP status; omit for any response or network failure." },
    frame: { type: "string", description: "Optional frame alias from browser_list_frames; omit to match every frame." },
  },
  required: ["url"],
  additionalProperties: false,
};
const expectation = {
  type: "object",
  description:
    "Verify the action before treating it as successful. response is matched from a network-sequence baseline captured before the action; DOM conditions reuse browser_wait_for. All supplied conditions must pass within one shared timeout (default 5000 ms). If the action itself succeeds but a condition fails, the call reports an expectation failure and history marks it unverified: the action already ran, so do not retry it automatically.",
  properties: {
    text: { type: "string" },
    text_gone: { type: "string" },
    selector: { type: "string" },
    state: { type: "string", enum: ["attached", "detached", "visible", "hidden"] },
    url_contains: { type: "string" },
    response: responseCondition,
    timeout_ms: { type: "integer", minimum: 50, maximum: 30000 },
  },
  additionalProperties: false,
};

export const manifest: PluginManifest = {
  id: "browser",
  name: "Chrome browser",
  version: "1.6.2",
  description:
    "Work with tabs in the reader's own Chrome — every normal tab in shared mode, or the tabs the reader hands over in handoff mode: read page structure, click, type, navigate, screenshot, and inspect console or network output. Off until the reader enables it and pairs the Chrome extension.",
  summary: "Use tabs in the reader's Chrome",
  icon: "globe",
  default: "disabled",
  entry: { kind: "builtin" },
  provides: ["tools"],
  resources: [],
  permissions: { browser: true, net: ["*"], fs: [], shell: false, capabilities: ["session.locality"] },
  hooks: { systemPrompt: true, beforeTool: [] },
  settings: {
    type: "object",
    properties: {
      protectedOrigins: {
        type: "string",
        title: "Protected origins",
        description: "Comma- or newline-separated exact http(s) origins. Every write/exec on these pages needs fresh approval. Framed actions are conservative.",
        default: "",
      },
    },
  },
  // The extension cannot hold the service's API token. It authenticates with
  // a pairing credential of its own; the plugin checks the peer, Origin and
  // credential, so the service admits only this named subpath without a token.
  selfAuthenticatedUpgrade: ["/bridge"],
  ui: {
    settings: { component: "browser" },
    toolRenderers: {
      status: { kind: "generic", icon: "globe" },
      tabs: { kind: "generic", icon: "globe" },
      history: { kind: "generic", icon: "globe" },
      doctor: { kind: "generic", icon: "globe" },
      list_frames: { kind: "generic", icon: "globe" },
      activate: { kind: "generic", icon: "globe" },
      set_files: { kind: "generic", icon: "globe" },
      drop_files: { kind: "generic", icon: "globe" },
      text_events: { kind: "generic", icon: "globe" },
      snapshot_page: { kind: "generic", icon: "globe" },
      read_text: { kind: "generic", icon: "globe" },
      evaluate_script: { kind: "generic", icon: "globe" },
      resize: { kind: "generic", icon: "globe" },
      emulate: { kind: "generic", icon: "globe" },
      route: { kind: "generic", icon: "globe" },
      unroute: { kind: "generic", icon: "globe" },
      record_trace: { kind: "generic", icon: "globe" },
      save_pdf: { kind: "generic", icon: "globe" },
      wait_for: { kind: "generic", icon: "globe" },
      wait_response: { kind: "generic", icon: "globe" },
      assert: { kind: "generic", icon: "globe" },
      batch: { kind: "generic", icon: "globe" },
      click_element: { kind: "generic", icon: "globe" },
      hover_element: { kind: "generic", icon: "globe" },
      drag_element: { kind: "generic", icon: "globe" },
      fill_element: { kind: "generic", icon: "globe" },
      insert_html: { kind: "generic", icon: "globe" },
      press_key: { kind: "generic", icon: "globe" },
      scroll_page: { kind: "generic", icon: "globe" },
      open: { kind: "web", icon: "globe" },
      navigate_page: { kind: "web", icon: "globe" },
      take_screenshot: { kind: "generic", icon: "globe" },
      console_messages: { kind: "generic", icon: "globe" },
      network: { kind: "generic", icon: "globe" },
      downloads: { kind: "generic", icon: "globe" },
      paste_secret: { kind: "generic", icon: "globe" },
      release: { kind: "generic", icon: "globe" },
      handoff: { kind: "generic", icon: "globe" },
      close: { kind: "generic", icon: "globe" },
    },
  },
  tools: [
    {
      name: "status",
      description:
        "Report whether the reader's Chrome extension is paired and connected, the access mode, and the available pages. Pages are shared by every allowed session. No page data is read.",
      input: { type: "object", properties: {}, additionalProperties: false },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 30_000,
    },
    {
      name: "tabs",
      description:
        "List the Chrome pages available to Agent: page id, title, URL and status. In handoff mode only tabs the reader handed over appear; in shared mode every normal tab does. Pages are shared by every allowed session; this session's current page is marked.",
      input: { type: "object", properties: {}, additionalProperties: false },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 30_000,
    },
    {
      name: "history",
      description:
        "List this session's recent browser calls for recovery: tool, opaque page id, duration, outcome (completed, failed, unverified, not_sent, unknown) and stable error code. Keeps at most 50 entries in memory. Input text, selectors, URLs, cookies, headers and bodies are never recorded. Optionally filter by page or failed_only.",
      input: {
        type: "object",
        properties: {
          page: { type: "string", description: "Optional page id to filter; omit for every page used by this session." },
          limit: { type: "integer", minimum: 1, maximum: 50, description: "Default 20, newest first." },
          failed_only: { type: "boolean" },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 30_000,
    },
    {
      name: "doctor",
      description:
        "Diagnose an authorized page without changing it: extension/grant/attach state, current document, recent failed requests and console errors, active routes/emulation/trace, and this session's recent failures. Works while a page is paused or blocked. Returns seq pointers for browser_network/browser_console_messages; never runs a repair or returns headers, cookies or bodies.",
      input: {
        type: "object",
        properties: { page },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 30_000,
    },
    {
      name: "list_frames",
      description:
        "List all frames in an authorized page (top document f0 and all child iframes, including cross-origin OOPIFs): short frame alias (f0, f1…), raw frameId, parent frame, URL, name, and whether it is cross-origin. Use the alias, frameId, name, or a unique URL substring as the frame parameter on snapshot_page, read_text, evaluate_script, click_element, fill_element, press_key, wait_for, scroll_page, take_screenshot, or set_files.",
      input: {
        type: "object",
        properties: { page },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 30_000,
    },
    {
      name: "activate",
      description:
        "Bring an authorized Chrome tab to the foreground (and optionally focus its Chrome window) so Chrome lifts background rAF/timer throttling. Returns visibilityState before and after activation plus a short rAF frame-rate sample. Call this before visual, transition, or animation assertions on a background tab.",
      input: {
        type: "object",
        properties: {
          page,
          focus_window: {
            type: "boolean",
            description: "Also focus the Chrome window holding this tab so OS window-occlusion throttling lifts. Default true.",
          },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "set_files",
      description:
        "Attach one or more local files to an <input type=\"file\"> element (including hidden file inputs and inputs inside cross-origin iframes). Name the input by ref (e.g. e5 or f2:e5) or a unique CSS selector, optionally targeting a child frame. Pass an empty paths array to clear selected files. Triggers standard browser input/change events so the page reads File[].",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          ref,
          selector,
          paths: {
            type: "array",
            items: { type: "string" },
            maxItems: 50,
            description: "Local file paths to attach (resolved to absolute paths on this machine). Pass [] to clear.",
          },
          check_accept: {
            type: "boolean",
            description: "Validate file extensions/types against the input's accept attribute and fail on mismatch. Default true.",
          },
          timeout_ms: actionWait,
        },
        required: ["paths"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "drop_files",
      description:
        "Drag-and-drop one or more local files onto a dropzone element (for upload areas without an <input type=\"file\">, including inside cross-origin iframes). Dispatches trusted CDP dragEnter/dragOver/drop events with real local File objects.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          ref,
          selector,
          text: targetText,
          exact,
          paths: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            maxItems: 50,
            description: "Local file paths to drop onto the target element.",
          },
          timeout_ms: actionWait,
        },
        required: ["paths"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "text_events",
      description:
        "Read transient text events passively captured since Agent attached to this page — short-lived toasts, snackbars, aria-live/status announcements, role=alert banners, and JavaScript alert/confirm/prompt dialogs that disappear in 1–3 seconds before a follow-up snapshot. Filter by frame, kinds, text (substring), since (epoch ms), or after (seq). Set wait_ms to wait (up to 30000 ms) when no matching event is buffered yet: already-captured events are checked first (a toast that already vanished still matches), then new events are polled until one matches or the wait times out.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          kinds: {
            type: "array",
            uniqueItems: true,
            items: { type: "string", enum: ["toast", "aria-live", "dialog", "alert"] },
            description: "Filter to specific event kinds; omit to return all.",
          },
          text: {
            type: "string",
            description: "Only return events whose text contains this substring (case-sensitive).",
            maxLength: 500,
          },
          wait_ms: {
            type: "integer",
            minimum: 0,
            maximum: 30000,
            description:
              "If no matching event is available now, wait this many milliseconds for one to appear (default 0 = return immediately). Checks already-captured events first.",
          },
          since: {
            type: "integer",
            minimum: 0,
            description: "Only return events with timestamp >= since (epoch ms).",
          },
          after: {
            type: "integer",
            minimum: 0,
            description: "Only return events with sequence number > after.",
          },
          limit: {
            type: "integer",
            minimum: 1,
            maximum: 200,
            description: "Maximum events to return; default 50.",
          },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 45_000,
    },
    {
      name: "snapshot_page",
      description:
        "Read a page's (or child frame's) interactive elements (not its full text — use browser_read_text for that). Each gets a short ref (e1, e2… in the top frame; f2:e1… in child frames) for click/fill/press/set_files. Hidden <input type=\"file\"> controls are also included (marked hidden) so browser_set_files can target them by ref. When two or more controls share the same role and name (e.g. multiple 'Delete' buttons), nearest row/card context is attached automatically. Use detail='with-text' for context on every element, or detail='tree' to also include a compact accessibility outline with static text (the tree detail stays frame-wide). Besides native controls and ARIA roles it keeps cursor: pointer / onclick heuristics for custom div/li controls. Only the first max_elements (default 200, max 500) matching controls are listed, in document order: pass offset to page through a long list, or root (a unique CSS selector or a ref from the previous snapshot) to snapshot just one container — pagination and footer controls at the end of a long list are reachable that way instead of being cut off. Pass filter to narrow a dense page to controls whose role, tag or name contains one of the given case-insensitive substrings (plain text, no regex; offset pages the filtered set). Refs belong to one document: take a fresh snapshot after a refresh, navigation or page change. Password values are never returned.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          root: {
            type: "string",
            description:
              "Only list interactive controls inside this container: a unique CSS selector (e.g. #pager) or an element ref from the previous snapshot (the ref is consumed by this snapshot; use a selector to page repeatedly). Refs are numbered from e1 within the container.",
            maxLength: 1000,
          },
          offset: {
            type: "integer",
            minimum: 0,
            maximum: 10000,
            description:
              "Skip this many interactive controls before listing (default 0). Use with max_elements to page through long lists; the output gives the next offset.",
          },
          filter: {
            oneOf: [
              { type: "string", maxLength: 200 },
              {
                type: "array",
                items: { type: "string", maxLength: 200 },
                minItems: 1,
                maxItems: 20,
                uniqueItems: true,
              },
            ],
            description:
              "Only list controls whose role, tag name or accessible name contains one of these case-insensitive substrings (plain text, not a regular expression). Accepts one string or an array; offset/max_elements apply to the filtered set.",
          },
          detail: {
            type: "string",
            enum: ["interactive", "with-text", "tree"],
            description: "Snapshot detail: interactive (default, compact with auto-disambiguation for duplicates), with-text (context snippet on every control), or tree (interactive list + compact accessibility outline with static text).",
          },
          max_elements: {
            type: "integer",
            minimum: 1,
            maximum: 500,
            description: "How many interactive elements to return per page; default 200.",
          },
          locators: {
            type: "boolean",
            description:
              "Also suggest a Playwright locator per element (getByRole / getByTestId / getByPlaceholder …) and a unique CSS selector when one exists — for writing tests or acting by selector.",
          },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 60_000,
    },
    {
      name: "wait_for",
      description:
        "Wait until the page (or target frame) shows some text (or stops showing it), a CSS selector reaches a state, or its URL contains a substring — the assertion step after an action. Conditions are checked about every 200 ms until timeout_ms (default 5000, maximum 30000). All the conditions you give must hold at once. A timeout is reported as a normal negative result.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          text: { type: "string", description: "Visible page text that must appear." },
          text_gone: { type: "string", description: "Visible page text that must disappear (a spinner, an error, 'Saving…')." },
          selector: { type: "string", description: "CSS selector whose element must reach state; reaches into open shadow roots like the action tools." },
          state: {
            type: "string",
            enum: ["attached", "detached", "visible", "hidden"],
            description: "For selector: attached (default, in the DOM), detached (gone), visible, or hidden (gone or invisible).",
          },
          url_contains: { type: "string", description: "Substring the page/frame URL must contain." },
          timeout_ms: { type: "integer", minimum: 50, maximum: 30000, description: "Default 5000." },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 45_000,
    },
    {
      name: "wait_response",
      description:
        "Wait for a network response or network failure in an authorized page, including cross-origin iframes. Match the full URL with a glob (* and ?), optionally method, status and frame. The recent buffer is checked first, so a fast response is not missed; after=<seq> excludes older requests (use a #number from browser_network). Returns the request seq, redacted URL, status/failure and duration, never headers or bodies. A timeout is a normal negative result.",
      input: {
        type: "object",
        properties: {
          page,
          ...responseCondition.properties,
          after: { type: "integer", minimum: 0, description: "Only match requests newer than this network sequence number. Default 0." },
          timeout_ms: { type: "integer", minimum: 50, maximum: 30000, description: "Default 5000." },
        },
        required: ["url"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 45_000,
    },
    {
      name: "assert",
      description:
        "Assert page state or a network response, waiting up to timeout_ms (default 5000) like browser_wait_for. Give at least one of text, text_gone, selector+state, url_contains, or response. All conditions must hold. A response condition normally matches only requests newer than this session's last action on the page; pass after to choose a network sequence (0 re-checks the buffered history). A failed assertion returns isError with the unmet conditions; unlike a thrown action failure, the page action itself is not unknown. No arbitrary JavaScript is executed.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          after: { type: "integer", minimum: 0, description: "Optional response sequence baseline; default is after the last action on this page." },
          ...expectation.properties,
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 45_000,
    },
    {
      name: "batch",
      description:
        'Run 1–12 whitelisted browser calls sequentially on one page in a single round trip. Allowed: snapshot_page, read_text, list_frames, text_events, console_messages, network, wait_for, wait_response, assert, click_element, hover_element, fill_element, insert_html, press_key and scroll_page. Each step MUST wrap that tool\'s arguments in its "input" object — e.g. { "steps": [{ "tool": "click_element", "input": { "selector": "#save" } }, { "tool": "press_key", "input": { "key": "Enter" } }] }. Never put selector/ref on the step itself. Prefer selector or text targeting inside "input" (or refs from an earlier snapshot). Steps missing required action arguments fail validation before any step runs. The host expands and authorizes every step independently before execution, including protected-site and deny rules. Stops on the first failure, cancellation, navigation, or 90-second total budget. No navigate/open/evaluate/route/close steps.',
      input: {
        type: "object",
        properties: {
          page,
          steps: {
            type: "array",
            minItems: 1,
            maxItems: 12,
            items: {
              type: "object",
              properties: {
                tool: { type: "string", enum: [...BATCH_TOOL_NAMES] },
                input: {
                  type: "object",
                  additionalProperties: true,
                  description:
                    'Required for action steps. That tool\'s normal arguments object with real JSON numbers and booleans (e.g. { "selector": "#save" } for click_element, { "amount": 400 } for scroll_page, not quoted "400"); page is inherited from the batch and cannot differ.',
                },
              },
              required: ["tool"],
              additionalProperties: false,
            },
          },
        },
        required: ["steps"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 120_000,
    },
    {
      name: "click_element",
      description:
        "Click an element with a real trusted mouse event, named by ref (including frame-prefixed refs like f2:e12), unique CSS selector, visible text, or explicit viewport position {x, y} (with optional frame). By default it waits until the element is visible, enabled, holding still and not covered; pass force: true for continuously animating elements or custom overlays (e.g. cdk-overlay). Refs are stale after a refresh or navigation; take a fresh snapshot instead of guessing. A click may submit data — only act on what the reader authorized.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          ref,
          selector,
          text: targetText,
          exact,
          force: {
            type: "boolean",
            description: "Skip occlusion and animation-stability waits (useful for continuously animating items or overlays). Default false.",
          },
          position: {
            type: "object",
            description: "Optional CSS-pixel click coordinates: offset from the target element's top-left when ref/selector/text is given, or frame viewport coordinates when no target is given.",
            properties: {
              x: { type: "number" },
              y: { type: "number" },
            },
            required: ["x", "y"],
            additionalProperties: false,
          },
          button: {
            type: "string",
            enum: ["left", "right", "middle"],
            description: "Mouse button; default left. right opens context menus, middle opens new-tab links.",
          },
          click_count: {
            type: "integer",
            minimum: 1,
            maximum: 3,
            description: "Number of clicks to send; 2 double-clicks (rename fields, open rows). Default 1.",
          },
          modifiers: {
            type: "array",
            uniqueItems: true,
            items: { type: "string", enum: ["alt", "control", "meta", "shift"] },
            description: "Keys held during the click, e.g. [\"control\"] for multi-select or [\"shift\", \"control\"].",
          },
          dialog,
          expect: expectation,
          timeout_ms: actionWait,
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 60_000,
    },
    {
      name: "hover_element",
      description:
        "Move the real mouse pointer over an element, named by ref, unique CSS selector, or visible text (with optional frame). Fires CSS :hover, mouseenter/mouseover and tooltips or hover-revealed row actions; waits until the element is visible, enabled, stable and not covered unless force: true.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          ref,
          selector,
          text: targetText,
          exact,
          force: {
            type: "boolean",
            description: "Skip occlusion checks when hovering overlay items. Default false.",
          },
          dwell_ms: {
            type: "integer",
            minimum: 0,
            maximum: 5000,
            description: "How long to leave the pointer there after moving; default 100. Useful for open delays.",
          },
          timeout_ms: actionWait,
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 30_000,
    },
    {
      name: "drag_element",
      description:
        "Drag one element onto another with a real trusted mouse drag, named by refs from the latest browser_snapshot_page or unique CSS selectors (with optional frame): ref/selector is the element to grab and to_ref/to_selector is the drop target (both are scrolled/measured into the viewport before pressing the mouse; increase steps for long lists or virtualized drag libraries). Sends mousePressed, several mouseMoved steps with the button held, then mouseReleased. HTML5 drop targets must call preventDefault() on dragover for the browser to fire drop; the result notes whether a drop event fired. Use expect (or browser_assert afterwards) to verify the resulting order/state before claiming success. Use for row sorting, kanban cards, layer lists and drag-to-resize handles.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          ref,
          selector,
          to_ref: { type: "string", description: "Drop target element ref from the latest browser_snapshot_page." },
          to_selector: { type: "string", description: "Drop target CSS selector (unique)." },
          steps: { type: "integer", minimum: 2, maximum: 60, description: "Mouse move steps between press and release; default 12." },
          hold_ms: {
            type: "integer",
            minimum: 0,
            maximum: 1000,
            description: "Pause after pressing before moving, for drag thresholds; default 100.",
          },
          timeout_ms: actionWait,
          expect: expectation,
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 45_000,
    },
    {
      name: "fill_element",
      description:
        "Fill one form control or a batch of fields in one call. Single field: pass ref/selector (including f2:e12 for child frames) and text to fill a text input, textarea, select or contenteditable element from the latest snapshot or a unique CSS selector (optional frame); it waits until the field is visible and editable. With html:true (single field, contenteditable only) text is sanitized rich HTML pasted through the editor's clipboard path, replacing contents (for replace:false or at placement, use browser_insert_html); html:false is plain text. Batch: pass fields (1–50 items) to fill multiple controls in one call. Each field uses value (string for text/select/contenteditable or HTML when mode='paste'; boolean for checkbox/radio) or paths (files for <input type=\"file\">). Batch fields support mode='text' (native setter + input/change; contenteditable stays plain text), mode='paste' (sanitized rich HTML through the editor's clipboard paste path; html:true shorthand) and mode='keys' (real per-character keydown/keyup typing with optional delay_ms, for chips/typeahead). Every batch field is attempted and returned individually as one JSON line with selector, ok, mode, paragraphs (for text/paste contenteditable), lists (for paste), and error on failure — one bad field does not hide the others. contenteditable text mode flattens newlines/lists; use mode='paste', html:true or browser_insert_html to preserve paragraphs/lists. dialog applies only to a single-field plain-text fill (batches and html:true reject it). Does not submit the form.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          ref,
          selector,
          text: { type: "string", description: "Single-field content. Cannot be combined with fields." },
          html: {
            type: "boolean",
            description:
              "Single-field only: true treats text as sanitized rich HTML and pastes it into a contenteditable editor (same as browser_insert_html with replace:true); false fills plain text (default). With fields, set html on each field instead.",
          },
          fields: {
            type: "array",
            minItems: 1,
            maxItems: 50,
            description: "Batch mode: each item fills one field and gets its own result line.",
            items: {
              type: "object",
              properties: {
                frame,
                ref,
                selector,
                value: {
                  oneOf: [{ type: "string" }, { type: "boolean" }],
                  description:
                    "String for text/textarea/select/contenteditable (or HTML when mode='paste'); boolean for checkbox/radio checked state.",
                },
                paths: {
                  type: "array",
                  items: { type: "string" },
                  maxItems: 50,
                  description: "Local file paths for an <input type=\"file\">; cannot be combined with value.",
                },
                check_accept: {
                  type: "boolean",
                  description: "With paths: validate against input accept attribute (default true).",
                },
                html: {
                  type: "boolean",
                  description:
                    "Shorthand for string values: true = rich HTML paste (mode 'paste'); false = plain text (mode 'text'). Cannot conflict with mode.",
                },
                mode: {
                  type: "string",
                  enum: ["text", "paste", "keys"],
                  description:
                    "How to apply a string value: text = native setter + input/change (default; contenteditable plain text); paste = rich HTML clipboard paste (contenteditable only); keys = real per-character keydown/keyup typing (for chips/typeahead; needs a text-selectable input or contenteditable — number/date controls are rejected, use text mode). In keys mode a line break presses Enter: allowed in a textarea or contenteditable, refused in a single-line input; tabs are refused.",
                },
                delay_ms: {
                  type: "integer",
                  minimum: 0,
                  maximum: 500,
                  description: "With mode='keys': delay between typed characters in ms (default 0; total across fields ≤ 20000 ms).",
                },
                wait_ms: {
                  type: "integer",
                  minimum: 0,
                  maximum: 5000,
                  description: "With mode='paste': max time to wait for the editor to apply the paste (default 1500 ms).",
                },
              },
              additionalProperties: false,
            },
          },
          dialog,
          expect: expectation,
          timeout_ms: actionWait,
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 90_000,
    },
    {
      name: "insert_html",
      description:
        "Paste rich HTML (paragraphs, lists, headings, links, inline formatting) into a contenteditable or rich-text editor (e.g. Quill) by dispatching a paste event carrying clipboard text/html and text/plain — the editor's normal clipboard path, not innerHTML assignment. If the page does not handle the paste event, falls back to document.execCommand('insertHTML') at the same selection (works for plain contenteditable editors too). Use this instead of browser_fill_element when newlines must become separate paragraphs or lists, or when appending with replace:false. It focuses the target, selects all first when replace is true (default), waits for the editor to change (up to wait_ms, default 1500 ms), and returns the resulting innerHTML, paragraph-block count and list count. The HTML is sanitized first: script/style/iframe/form elements, event-handler attributes and javascript:/vbscript:/data: URLs are removed. Target must be the contenteditable element itself (ref or unique CSS selector, optional frame). A paste can add external links/images — only insert content the reader authorized.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          ref,
          selector,
          html: {
            type: "string",
            description: "HTML to paste into the editor; sanitized before dispatch (dangerous tags/attributes are removed).",
            maxLength: 200000,
          },
          replace: {
            type: "boolean",
            description:
              "Replace all editor contents (default true). false inserts at the current caret/selection; pair with at:'end' or at:'new-block' to append.",
          },
          at: {
            type: "string",
            enum: ["caret", "end", "new-block"],
            description:
              "With replace:false: caret (default) inserts at the current caret/selection; end collapses the selection to the end of the editor (inline with the trailing block); new-block creates a fresh top-level sibling block after the last child (escaping a trailing list, blockquote, or pre block) before pasting. Only valid with replace:false.",
          },
          wait_ms: {
            type: "integer",
            minimum: 0,
            maximum: 5000,
            description: "How long to wait for the editor to apply the paste (default 1500 ms). Returns early once the content changes.",
          },
          timeout_ms: actionWait,
        },
        required: ["html"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "press_key",
      description:
        "Press a key or chord in the page (or target frame): Enter, Tab, Escape, Backspace, Delete, ArrowUp / ArrowDown / ArrowLeft / ArrowRight, Home, End, PageUp, PageDown, Space, or a single character. Chords join modifiers with +, such as ctrl+a, shift+Tab or meta+k. Standard editing chords (select all: ctrl+a or meta+a; copy, cut, paste, undo, and redo with ctrl or meta, e.g. meta+c / ctrl+c / meta+z) execute the browser editing command reliably on all platforms while still firing trusted keydown events. On macOS, reader-style text selection shortcuts normally use meta (Cmd). Give ref (or selector) to focus that element first. To type text one character at a time with real keydown/keyup events, pass text (and optional delay_ms) instead of key — use this for chips/ng-select/typeahead widgets that only react to keystrokes or need a per-key delay. To replace an input's whole value prefer fill_element, or press_key select-all followed by text. A key press can submit data.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          key: { type: "string", description: 'Key name or modifier+key chord, e.g. Enter, ctrl+a or meta+a (both select all). Omit when using text.' },
          text: {
            type: "string",
            description:
              "Type this text one character at a time using real key events (max 1000 characters). A line break presses Enter (which can submit a form) and a tab presses Tab. Types at the caret after optional focus; does not clear existing text. Cannot be combined with key.",
            maxLength: 1000,
          },
          delay_ms: {
            type: "integer",
            minimum: 0,
            maximum: 500,
            description:
              "Delay between typed characters in milliseconds (0–500, default 0). Only valid with text; total delay is capped at 20000 ms.",
          },
          ref: { type: "string", description: "Optional element ref from the latest browser_snapshot_page to focus first." },
          selector: { type: "string", description: "Optional unique CSS selector to focus first, instead of ref." },
          dialog,
          expect: expectation,
          timeout_ms: actionWait,
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 60_000,
    },
    {
      name: "scroll_page",
      description:
        "Scroll an authorized page, child frame, or a specific scrollable container (via ref or selector) with the mouse wheel. direction is up, down, left, or right (default down); amount is 1–3000 pixels (default 600).",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          ref,
          selector,
          direction: { type: "string", enum: ["up", "down", "left", "right"] },
          amount: { type: "integer", minimum: 1, maximum: 3000 },
          timeout_ms: actionWait,
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "open",
      description:
        "Open an http(s) URL in a new background tab. The tab is under Agent's control before it loads, so browser_network and browser_console_messages include the first document and every resource it pulled in. The new page is shared with every allowed session. A small blue dot on the extension toolbar icon marks the controlled tab. Use this when the page should not disturb the reader's own tab. localhost and 127.0.0.1 work. When an action's result says the page opened a new tab, pass that tab's id as tab instead of url to take it over.",
      input: {
        type: "object",
        properties: {
          url: { type: "string", description: "An http(s) URL." },
          tab: { type: "string", description: "Instead of url: the t_… id of a new tab that this session's own action opened." },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "network" },
      guards: { url: "net" },
      timeout_ms: 60_000,
    },
    {
      name: "navigate_page",
      description:
        "Navigate an authorized page: to an http(s) URL, back, forward, or reload. Reports the main document's HTTP status. A failed load or an HTTP error with no body leaves the tab on Chrome's error page; the page stays usable and this tool is the way out. The page stays active when it moves to another origin — the tab is the whole grant. Reload a page the reader handed over to record its first load in browser_network. A page with unsaved changes stays open and says so; discard_unsaved leaves it anyway. Take a fresh snapshot after navigating.",
      input: {
        type: "object",
        properties: {
          page,
          url: { type: "string", description: "An http(s) URL (for action goto, the default)." },
          action: { type: "string", enum: ["goto", "back", "forward", "reload"], description: "Default goto." },
          ignore_cache: { type: "boolean", description: "With reload: bypass the cache." },
          discard_unsaved: {
            type: "boolean",
            description: "Leave even when the page warns about unsaved changes, losing them (default false: the page stays open and nothing is lost).",
          },
          expect: expectation,
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "network" },
      guards: { url: "net" },
      timeout_ms: 90_000,
    },
    {
      name: "read_text",
      description:
        "Read what a page (or child frame) says: its visible text (innerText) — the body of an article, a table, a JSON or plain-text response — or, with format html, its sanitized HTML (no scripts, styles, or password values). Scope it to one element with ref or selector. Long pages come in slices of max_chars (default 20000); the answer says which offset to ask for next.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          ref,
          selector,
          format: { type: "string", enum: ["text", "html"], description: "Default text." },
          offset: { type: "integer", minimum: 0, description: "Character offset to start from; default 0." },
          max_chars: { type: "integer", minimum: 100, maximum: 100000, description: "Default 20000." },
          timeout_ms: actionWait,
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 45_000,
    },
    {
      name: "evaluate_script",
      description:
        "Run JavaScript in the page (or a target frame, including cross-origin OOPIFs with their own DOM and localStorage) and return its result as JSON — to extract structured data, read app state, or set up a scenario. expression is either an expression / statements (the last value is returned; top-level await works) or a function: () => …, or (el) => … together with ref or selector to receive that element. Promises are awaited. It runs as the page, in the reader's logged-in session: never read or send credentials, and change state only as the task requires.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          expression: { type: "string", description: "JavaScript expression, statements, or a function." },
          ref,
          selector,
          eval_timeout_ms: { type: "integer", minimum: 100, maximum: 60000, description: "How long the script may run; default 10000." },
          timeout_ms: actionWait,
        },
        required: ["expression"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "exec" },
      timeout_ms: 90_000,
    },
    {
      name: "resize",
      description:
        "Emulate a viewport size on an authorized page for responsive checks: width × height in CSS pixels, optional device_scale_factor and mobile (touch, mobile viewport rules). The emulation applies to the tab itself until reset: true, release, or the reader stops the page. Pair with browser_take_screenshot to compare breakpoints.",
      input: {
        type: "object",
        properties: {
          page,
          width: { type: "integer", minimum: 200, maximum: 4000 },
          height: { type: "integer", minimum: 200, maximum: 4000 },
          device_scale_factor: { type: "number", minimum: 0.5, maximum: 4, description: "Default 1." },
          mobile: { type: "boolean", description: "Emulate a mobile device: touch events and mobile viewport behavior." },
          reset: { type: "boolean", description: "Clear the emulation and return to the window's own size." },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "emulate",
      description:
        "Change per-tab test conditions: color_scheme light/dark/no-preference, reduced_motion reduce/no-preference, forced_colors, network online/offline/slow-3g/fast-3g, and cpu_rate 1–20. Only supplied fields change; reset:true clears all of these (viewport remains controlled by browser_resize). Overrides are visible to the reader and clear on release, stop or detach. Offline/throttling can affect task completion, so restore them when finished.",
      input: {
        type: "object",
        properties: {
          page,
          color_scheme: { type: "string", enum: ["light", "dark", "no-preference"] },
          reduced_motion: { type: "string", enum: ["reduce", "no-preference"] },
          forced_colors: { type: "boolean" },
          network: { type: "string", enum: ["online", "offline", "slow-3g", "fast-3g"] },
          cpu_rate: { type: "number", minimum: 1, maximum: 20 },
          reset: { type: "boolean", description: "Clear all media, network and CPU overrides." },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "route",
      description:
        "Intercept this page's requests whose URL matches a pattern (* matches anything, ? one character, e.g. *://*/api/users*) and optionally whose HTTP method matches `method`: fulfill them with a mocked response (status, json or body, headers), abort them with a network error, or continue them with request headers added or replaced (a Cookie or Authorization header scoped to this tab, without touching the reader's cookie jar). Only this tab is affected, including its cross-origin frames; routes end on browser_unroute, release, or stop. The newest matching route wins; times limits how often it applies.",
      input: {
        type: "object",
        properties: {
          page,
          url: { type: "string", description: "URL glob pattern, e.g. *://*/api/users*." },
          method: { type: "string", description: "Optional HTTP method to match (case-insensitive, e.g. GET or POST). Only matching requests are intercepted; other methods on the same URL pass through untouched. Needs extension 1.6.2+." },
          action: { type: "string", enum: ["fulfill", "abort", "continue"], description: 'fulfill (default) returns a mock response, abort fails the request, continue forwards it with optional headers.' },
          status: { type: "integer", minimum: 100, maximum: 599, description: "With fulfill: HTTP status code; default 200." },
          content_type: { type: "string", description: "With fulfill: Content-Type header (default application/json for json, text/plain for body)." },
          body: { type: "string", description: "With fulfill: response body text. Cannot be combined with json." },
          json: {
            description:
              'With fulfill: response body as JSON (Content-Type defaults to application/json). Pass a JSON-serializable value (object, array, string, number, boolean, null) OR a pre-serialized JSON string like \'{"ok":true}\' — a string that parses as JSON is sent verbatim without double-encoding; a plain non-JSON string is encoded as a JSON string. Cannot be combined with body.',
          },
          error: {
            type: "string",
            description: "With abort: Chrome network error reason (e.g. Failed, TimedOut, ConnectionRefused, InternetDisconnected).",
          },
          headers: {
            type: "object",
            additionalProperties: { type: "string" },
            description: "With fulfill: response headers. With continue: request headers to add or replace (header values are redacted in tool output).",
          },
          request_headers: {
            type: "object",
            additionalProperties: { type: "string" },
            description: "With continue: request headers to add or replace (alias for headers).",
          },
          times: { type: "integer", minimum: 1, maximum: 1000, description: "Stop matching after this many requests; omit for every matching request." },
        },
        required: ["url"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "unroute",
      description: "Remove one active request route by id (from browser_route), or omit id to clear every route on this page.",
      input: {
        type: "object",
        properties: {
          page,
          id: { type: "string", description: "Route id from browser_route; omit to clear all routes on this page." },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "record_trace",
      description:
        "Record a Chrome DevTools performance trace on an authorized page (action start, then action stop). Returns a compact summary (duration, main-thread long tasks > 50 ms, layout/paint counts and categories) and saves the raw trace JSON under the browser plugin's data directory for Chrome DevTools → Performance or ui.perfetto.dev; the reply gives its path, not its contents.",
      input: {
        type: "object",
        properties: {
          page,
          action: { type: "string", enum: ["start", "stop"], description: "start begins recording; stop ends it and saves the trace file." },
          screenshots: { type: "boolean", description: "With start: include filmstrip screenshots in the trace. Default false." },
        },
        required: ["action"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 60_000,
    },
    {
      name: "save_pdf",
      description:
        "Print an authorized page to a PDF file under the browser plugin's data directory and return its path and size (never inline bytes). Supports landscape, print_background, scale (0.1–2) and page_ranges.",
      input: {
        type: "object",
        properties: {
          page,
          landscape: { type: "boolean", description: "Landscape orientation; default false." },
          background: { type: "boolean", description: "Include CSS background colors and images; default true." },
          print_background: { type: "boolean", description: "Alias for background; default true." },
          scale: { type: "number", minimum: 0.1, maximum: 2, description: "Page scale; default 1." },
          page_ranges: { type: "string", description: "Optional page ranges, e.g. 1-3,5." },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 60_000,
    },
    {
      name: "take_screenshot",
      description:
        "Capture the visible page, the full scrollable page (full_page: true), or one element (by ref or selector, optionally inside a child frame) as an image attached to the tool result. Use format jpeg or webp with quality (1–100) for smaller images.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          ref,
          selector,
          full_page: { type: "boolean", description: "Capture the full document height instead of the viewport; cannot be combined with ref/selector." },
          format: { type: "string", enum: ["png", "jpeg", "webp"], description: "Image format; default png." },
          quality: { type: "integer", minimum: 1, maximum: 100, description: "Compression quality for jpeg/webp; default 85." },
          timeout_ms: actionWait,
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 45_000,
    },
    {
      name: "console_messages",
      description:
        "Read recent console messages and uncaught page exceptions recorded since Agent attached to this page (including cross-origin iframes). Filter by frame, level, or after (seq). Reload the page first if you need messages from its initial load.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          level: {
            anyOf: [
              { type: "string", enum: ["all", "error", "warning", "info", "log", "debug", "warn", "verbose"] },
              {
                type: "array",
                minItems: 1,
                items: { type: "string", enum: ["all", "error", "warning", "info", "log", "debug", "warn", "verbose"] },
              },
            ],
            description:
              'Filter by level: "all" (default, same as omitting) or one of "error", "warning", "info", "log", "debug" ("warn"/"verbose" accepted as aliases), or a non-empty array of those levels. Omit to get everything.',
          },
          after: { type: "integer", minimum: 0, description: "Only return messages with sequence number > after." },
          limit: { type: "integer", minimum: 1, maximum: 200, description: "Default 50." },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 30_000,
    },
    {
      name: "network",
      description:
        "Read recent network requests recorded since Agent attached to this page (including cross-origin iframes): seq, frame, method, redacted URL, status or failure reason, resource type and duration. Headers, cookies, query values and bodies are never returned. Filter by frame, failed_only, url (glob * and ?), method, resource_type, or after (seq). Reload the page first if you need its initial load.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          seq: { type: "integer", minimum: 1, description: "Inspect one request by its #number from a previous browser_network listing." },
          max_chars: { type: "integer", minimum: 100, maximum: 100000, description: "With seq: maximum body characters to return; default 20000." },
          failed_only: { type: "boolean", description: "Only failed requests or HTTP >= 400." },
          url: { type: "string", description: "Optional full-URL glob filter (* and ?), e.g. *://*/api/*." },
          method: { type: "string", description: "Optional HTTP method filter, case-insensitive." },
          resource_type: { type: "string", description: "Optional resource type filter, e.g. Fetch, XHR, Document." },
          after: { type: "integer", minimum: 0, description: "Only return requests with sequence number > after." },
          limit: { type: "integer", minimum: 1, maximum: 200, description: "Default 50." },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 30_000,
    },
    {
      name: "downloads",
      description:
        "Confirm downloads newly triggered by actions on this authorized page. The extension correlates CDP download events by frame and the action time window, then queries only matching Chrome download ids. Returns an opaque download id, redacted URL, a redacted filename/path (home directory shown as ~) when Chrome provides it, state, bytes and exists; never lists prior/unrelated downloads or reads file contents. Pass id and wait_ms to wait for completion or interruption.",
      input: {
        type: "object",
        properties: {
          page,
          id: { type: "string", description: "Opaque d_… id from an earlier downloads result." },
          wait_ms: { type: "integer", minimum: 0, maximum: 30000, description: "Wait for a matching/new download to finish; default 0." },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "read" },
      timeout_ms: 45_000,
    },
    {
      name: "paste_secret",
      description:
        "Paste the reader's current clipboard into a password or secret input directly inside Chrome — the secret never enters the conversation, service logs or tool output. Always requires explicit reader approval. Ask the reader to copy the secret first, then call this naming the target by ref or unique CSS selector.",
      input: {
        type: "object",
        properties: {
          page,
          frame,
          ref,
          selector,
          replace: { type: "boolean", description: "Select existing field contents before pasting (default true)." },
          timeout_ms: actionWait,
        },
        additionalProperties: false,
      },
      policy: { default: "ask", risk: "write" },
      timeout_ms: 60_000,
    },
    {
      name: "release",
      description: "Stop controlling an authorized page (or all pages with page: \"all\") while leaving the Chrome tab open. Detaches the debugger, clears routes/emulation and restores the tab to the reader.",
      input: {
        type: "object",
        properties: {
          page: { type: "string", description: "Page id, \"all\", or omitted for the only page." },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "handoff",
      description:
        "Pause automation on a page, detach the debugger, and bring the Chrome tab to the foreground so the reader can complete a human-only step (login, CAPTCHA, 2FA, payment or confirmation). Tell the reader why in reason and wait for them to hand the page back before continuing.",
      input: {
        type: "object",
        properties: {
          page,
          reason: { type: "string", description: "Short reason shown to the reader, e.g. 'Complete 2FA login'." },
        },
        required: ["reason"],
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
    {
      name: "close",
      description:
        "Close an authorized Chrome tab (or all authorized tabs with page: \"all\"). A tab with unsaved changes stays open and says so; discard_unsaved closes it anyway.",
      input: {
        type: "object",
        properties: {
          page: { type: "string", description: "Page id, \"all\", or omitted for the only page." },
          discard_unsaved: { type: "boolean", description: "Close even when the page warns about unsaved changes, losing them." },
        },
        additionalProperties: false,
      },
      policy: { default: "allow", risk: "write" },
      timeout_ms: 30_000,
    },
  ],
};
