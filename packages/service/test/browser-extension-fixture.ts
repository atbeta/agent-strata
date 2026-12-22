// A fake Chrome extension for service-level browser-plugin tests.
//
// It opens the same WebSocket the real MV3 service worker does, completes the
// hello/welcome handshake, and answers bridge requests with test-supplied
// values. It is deliberately not a second implementation of the protocol —
// just enough wire to drive the real bridge.

export const EXTENSION_ID = "a".repeat(32);
export const EXTENSION_ORIGIN = `chrome-extension://${EXTENSION_ID}`;

export interface AnyFrame {
  t: string;
  [key: string]: unknown;
}

export class FakeExtension {
  readonly ws: WebSocket;
  readonly received: AnyFrame[] = [];
  readonly handlers = new Map<string, (params: Record<string, unknown>) => unknown | Promise<unknown>>();
  private waiters: { pred: (frame: AnyFrame) => boolean; resolve: (frame: AnyFrame) => void }[] = [];
  private closeWaiters: (() => void)[] = [];
  closed = false;

  private constructor(ws: WebSocket) {
    this.ws = ws;
    ws.onmessage = (event) => {
      if (typeof event.data !== "string") return;
      let frame: AnyFrame;
      try {
        frame = JSON.parse(event.data) as AnyFrame;
      } catch {
        return;
      }
      this.received.push(frame);
      for (const waiter of [...this.waiters]) {
        if (!waiter.pred(frame)) continue;
        this.waiters = this.waiters.filter((candidate) => candidate !== waiter);
        waiter.resolve(frame);
      }
      if (frame.t === "req") void this.answer(frame);
    };
    ws.onclose = () => {
      this.closed = true;
      for (const waiter of this.closeWaiters.splice(0)) waiter();
    };
  }

  static connect(url: string, origin = EXTENSION_ORIGIN): Promise<FakeExtension> {
    return new Promise((resolve, reject) => {
      const ws = new (WebSocket as unknown as new (url: string, options: unknown) => WebSocket)(url, {
        headers: { Origin: origin },
      });
      const timer = setTimeout(() => reject(new Error("extension socket did not open")), 4000);
      ws.addEventListener("open", () => {
        clearTimeout(timer);
        resolve(new FakeExtension(ws));
      });
      ws.addEventListener("error", () => {
        clearTimeout(timer);
        reject(new Error("extension socket failed to open"));
      });
    });
  }

  private async answer(frame: AnyFrame): Promise<void> {
    const id = typeof frame.id === "string" ? frame.id : "";
    const handler = this.handlers.get(String(frame.method));
    try {
      if (!handler) throw new Error(`the fake extension has no handler for ${String(frame.method)}`);
      const value = await handler((frame.params ?? {}) as Record<string, unknown>);
      this.ws.send(JSON.stringify({ t: "res", id, ok: true, value }));
    } catch (error) {
      this.ws.send(
        JSON.stringify({
          t: "res",
          id,
          ok: false,
          error: { code: "test_error", message: error instanceof Error ? error.message : String(error) },
        }),
      );
    }
  }

  send(frame: Record<string, unknown>): void {
    this.ws.send(JSON.stringify(frame));
  }

  hello(options: {
    clientId: string;
    code?: string;
    token?: string;
    protocol?: number;
    stoppedAt?: number;
    browserSessionId?: string;
  }): void {
    this.send({
      t: "hello",
      protocol: options.protocol ?? 1,
      extensionVersion: "1.7.0-test",
      clientId: options.clientId,
      ...(options.browserSessionId !== undefined ? { browserSessionId: options.browserSessionId } : {}),
      ...(options.code !== undefined ? { code: options.code } : {}),
      ...(options.token !== undefined ? { token: options.token } : {}),
      ...(options.stoppedAt !== undefined ? { stoppedAt: options.stoppedAt } : {}),
    });
  }

  event(event: Record<string, unknown>): void {
    this.send({ t: "event", event });
  }

  waitFor(pred: (frame: AnyFrame) => boolean, timeoutMs = 4000): Promise<AnyFrame> {
    const existing = this.received.find(pred);
    if (existing) return Promise.resolve(existing);
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.waiters = this.waiters.filter((waiter) => waiter !== wrapped);
        reject(new Error("timed out waiting for a bridge frame"));
      }, timeoutMs);
      const wrapped = {
        pred,
        resolve: (frame: AnyFrame) => {
          clearTimeout(timer);
          resolve(frame);
        },
      };
      this.waiters.push(wrapped);
    });
  }

  waitClosed(timeoutMs = 4000): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error("timed out waiting for the socket to close")), timeoutMs);
      this.closeWaiters.push(() => {
        clearTimeout(timer);
        resolve();
      });
    });
  }

  /** New grant state frames only, in arrival order. */
  states(): AnyFrame[] {
    return this.received.filter((frame) => frame.t === "state");
  }

  lastState(): { grants: { id: string; tabId: number; mode: string; status: string; origin: string; createdAt: number }[] } | undefined {
    const frame = this.states().at(-1);
    return frame ? (frame as unknown as { grants: { id: string; tabId: number; mode: string; status: string; origin: string; createdAt: number }[] }) : undefined;
  }

  close(): void {
    try {
      this.ws.close();
    } catch {}
  }
}

export function testTab(tabId: number, url: string, title = `Tab ${tabId}`) {
  return { tabId, title, url, windowId: 1 };
}
