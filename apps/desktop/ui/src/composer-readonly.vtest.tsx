import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { createSignal } from "solid-js";
import { render } from "solid-js/web";

const sendPromptMock = vi.hoisted(() => vi.fn());

vi.mock("./api", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./api")>();
  return {
    ...actual,
    sendPrompt: (...args: unknown[]) => sendPromptMock(...args),
    readCommands: async () => [],
    findFiles: async () => [],
  };
});

import { SessionComposer, useSessionComposer } from "./session-composer";

let dispose: (() => void) | undefined;
const origResizeObserver = globalThis.ResizeObserver;

beforeEach(() => {
  if (!globalThis.ResizeObserver) {
    globalThis.ResizeObserver = class {
      observe() {}
      unobserve() {}
      disconnect() {}
    } as typeof ResizeObserver;
  }
});

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  sendPromptMock.mockReset();
  globalThis.ResizeObserver = origResizeObserver;
});

describe("read-only SessionComposer", () => {
  test("locks the textarea, shows the read-only reason, hides mutating controls, and blocks send", async () => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    const [readOnly] = createSignal<string | undefined>("This session is archived");
    let ctl!: ReturnType<typeof useSessionComposer>;

    dispose = render(() => {
      ctl = useSessionComposer({
        sessionId: () => "opencode:s1",
        view: () => undefined,
        booting: () => false,
        caps: () => ({
          connected: true,
          connection_id: "c1",
          prompt: true,
          abort: true,
          attachments: true,
        }),
        commands: () => [],
        onBuiltin: () => {},
        readOnly,
        options: () => ({
          models: [{ providerID: "p1", modelID: "m1", name: "Model 1" }],
          agents: [{ name: "build" }],
        }),
        replayPos: () => null,
        refreshView: async () => {},
        sessionActivity: () => [],
      });

      return (
        <SessionComposer
          c={ctl}
          sessionId={() => "opencode:s1"}
          plan={[]}
          title="Demo"
          readOnly={readOnly}
          permission={() => <button data-testid="perm-switch">Auto</button>}
          goal="Keep going"
        />
      );
    }, host);

    const textarea = host.querySelector("textarea");
    expect(textarea).toBeTruthy();
    expect(textarea!.readOnly).toBe(true);
    expect(textarea!.placeholder).toBe("This session is archived");
    // Mutating permission switch is withheld in read-only mode.
    expect(host.querySelector('[data-testid="perm-switch"]')).toBeNull();
    // Controller gates block send and attach even if invoked programmatically.
    expect(ctl.canSend()).toBe(false);
    expect(ctl.canAttach()).toBe(false);
    ctl.startInput("/");
    await ctl.send();
    expect(sendPromptMock).not.toHaveBeenCalled();
  });
});
