import { checkHtmlOnJsonEndpoint, CompatObserver, type CompatSignal } from "./compat-observe";
import { OpencodeApiMismatch, type OpencodeStreamError } from "./stream";
import { createVersionedOpencodeClient } from "./v2-client";

/**
 * How long one background read may take, body download included. Generous
 * because a big session's messages can cross a slow remote link; prompts,
 * commands and the event stream never go through it.
 */
export const READ_REQUEST_MS = 120_000;
/** A call to the server that takes this long earns a line in the log. */
const SLOW_REQUEST_MS = 2_000;
/**
 * A call that has not answered by now is hung, and nothing else will ever say
 * so: the request has no timeout, so a socket that never replies leaves no
 * trace at all. The watchdog only writes a line — it never ends the call.
 */
const IN_FLIGHT_MS = 10_000;

export interface TransportOptions {
  baseUrl: string;
  apiVersion?: "v1" | "v2";
  directory?: string;
  // HTTP basic auth for `opencode serve --username/--password`
  username?: string;
  password?: string;
  onError?: (entry: OpencodeStreamError) => void;
  /** How long one background read may take, body download included. */
  readRequestMs?: number;
  fetch?: typeof fetch;
}

function createConnectionFetch(
  rawFetch: typeof fetch,
  connectionSignal: AbortSignal,
  onCompatSignal: (signal: CompatSignal) => void,
) {
  // The SDK builds the SSE request with its own internal signal and ignores a
  // caller-provided one. Wrap fetch so stop() truly ends the stream: an
  // in-flight request is aborted via our signal, an already-open response body
  // has its reader cancelled, and any later retried fetch hangs so the
  // abandoned generator goes inert instead of reconnecting forever.
  const openReaders = new Set<ReadableStreamDefaultReader<Uint8Array>>();
  const abortingFetch = async (request: Request): Promise<Response> => {
    const url = new URL(request.url);
    if (connectionSignal.aborted) {
      // A call that is never made is the one cause of "the send just stopped"
      // that leaves no other trace: the promise below never settles, so the
      // caller waits out its own timeout and reports that instead.
      console.log(
        `opencode request dropped, the connection is closed: ${request.method} ${url.pathname}`,
      );
      return new Promise<Response>(() => {});
    }
    // Bun cuts a request quiet for 5 minutes, and a command answers only when its run is done
    const signal = request.signal ? AbortSignal.any([connectionSignal, request.signal]) : connectionSignal;
    // The event stream is a socket held open for the life of the connection;
    // every other call is a question the server owes an answer to, and how
    // long it took is the only way to tell a slow server from a wedged app.
    const timed = !url.pathname.endsWith("/event");
    const started = performance.now();
    const hung = timed
      ? setTimeout(
          () =>
            console.log(
              `opencode request still in flight after ${IN_FLIGHT_MS} ms: ${request.method} ${url.pathname} (${url.host})`,
            ),
          IN_FLIGHT_MS,
        )
      : undefined;
    (hung as unknown as { unref?: () => void } | undefined)?.unref?.();
    try {
      const res = await rawFetch(new Request(request, { signal }), { timeout: false } as RequestInit);
      const mime = res.headers.get("content-type") ?? "";
      if (res.ok && mime.includes("text/html") && url.pathname.endsWith("/event")) {
        throw new OpencodeApiMismatch();
      }
      if (res.ok && mime.toLowerCase().includes("text/html")) {
        const signal = checkHtmlOnJsonEndpoint(res.status, mime, url.pathname);
        if (signal) onCompatSignal(signal);
      }
      if (!res.body) return res;
      const real = res.body.getReader();
      if (!timed) openReaders.add(real);
      const body = new ReadableStream<Uint8Array>({
        async pull(ctrl) {
          try {
            const { done, value } = await real.read();
            if (done) {
              openReaders.delete(real);
              ctrl.close();
            } else {
              ctrl.enqueue(value);
            }
          } catch (err) {
            openReaders.delete(real);
            // The SDK's SSE client cancels its reader inside an abort listener
            // without awaiting or catching the returned promise. Closing the
            // event stream cleanly when its signal aborts prevents an errored
            // pipe from turning that unawaited cancel into an unhandled
            // AbortError rejection.
            if (!timed && signal.aborted) {
              try {
                ctrl.close();
              } catch {
                // Stream may already be closed or cancelled.
              }
              return;
            }
            throw err;
          }
        },
        cancel() {
          openReaders.delete(real);
          void real.cancel().catch(() => {});
        },
      });
      return new Response(body, {
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
      });
    } finally {
      if (hung !== undefined) clearTimeout(hung);
      const took = performance.now() - started;
      if (timed && took >= SLOW_REQUEST_MS) {
        console.log(
          `opencode slow request: ${request.method} ${url.pathname} took ${Math.round(took)} ms (${url.host})`,
        );
      }
    }
  };
  connectionSignal.addEventListener("abort", () => {
    for (const reader of openReaders) {
      try {
        void reader.cancel().catch(() => {});
      } catch {
        // reader may already be released
      }
    }
    openReaders.clear();
  });
  return abortingFetch as typeof fetch;
}

export function createOpencodeTransport(opts: TransportOptions, connectionSignal: AbortSignal) {
  const rawFetch = opts.fetch ?? globalThis.fetch;
  // Passive compatibility observation only: throttled warning logs plus the
  // existing pure-notification onError sink (ErrorCollector). Never alters
  // responses, capabilities, retries or control flow.
  const compatObserver = new CompatObserver({
    warn: (w) => {
      const suffix = w.suppressed > 0 ? ` (${w.suppressed} similar suppressed)` : "";
      console.warn(`[opencode-compat] ${w.code} at ${w.probe}: ${w.detail}${suffix}`);
      opts.onError?.({
        code: w.code,
        kind: "env",
        error: new Error(`opencode API contract drift at ${w.probe}`),
      });
    },
  });
  const onCompatSignal = (signal: CompatSignal) => compatObserver.report(signal);
  const abortingFetch = createConnectionFetch(rawFetch, connectionSignal, onCompatSignal);
  const authHeaders = opts.username !== undefined || opts.password !== undefined
    ? { Authorization: `Basic ${btoa(`${opts.username ?? ""}:${opts.password ?? ""}`)}` }
    : undefined;
  const clientConfig = {
    baseUrl: opts.baseUrl,
    apiVersion: opts.apiVersion,
    directory: opts.directory,
    headers: authHeaders,
    fetch: abortingFetch,
    // The SDK catches a failed event fetch and retries it, so a web page
    // where the event stream should be would otherwise wait out the connect
    // budget and be reported as silence. The hook runs inside that catch;
    // throwing here rejects the read with the mismatch. The client type does
    // not list the hook; the runtime config still forwards it.
    onSseError: (error: unknown) => {
      if (error instanceof OpencodeApiMismatch) throw error;
    },
    onCompatSignal,
  };
  const client = createVersionedOpencodeClient(clientConfig);
  const readRequestMs = opts.readRequestMs ?? READ_REQUEST_MS;
  const readClient = createVersionedOpencodeClient({
    ...clientConfig,
    fetch: ((request: Request) => {
      const deadline = AbortSignal.timeout(readRequestMs);
      return abortingFetch(new Request(request, { signal: AbortSignal.any([request.signal, deadline]) }));
    }) as typeof fetch,
  });
  return { client, readClient, rawFetch, authHeaders };
}
