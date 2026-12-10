import { createEffect, ErrorBoundary, on, type JSX } from "solid-js";
import { Button } from "@/components/ui/button";
import { t } from "./i18n";
import { describeError, recordError } from "./error-log";

/** Which part of the window a guard stands in front of. */
export type GuardScope = "app" | "sidebar" | "main";

const BODY_KEY = {
  app: "crash.body.app",
  sidebar: "crash.body.sidebar",
  main: "crash.body.main",
} as const;

/**
 * The panel a caught failure draws.
 *
 * It shows the message and the stack rather than a plain sentence, because the
 * reader cannot open this window's console — the webview's own menu is
 * suppressed — so this is the one place the failure can be read. `select-text`
 * is deliberate for the same reason: the shell turns selection off everywhere
 * else.
 */
function CrashPanel(props: { scope: GuardScope; error: unknown; onRetry: () => void }) {
  const detail = () => describeError(props.error);
  return (
    <div role="alert" class="flex h-full min-h-0 flex-col gap-2 overflow-y-auto p-4">
      <p class="text-sm font-medium text-foreground">{t("crash.title")}</p>
      <p class="text-xs text-muted-foreground">{t(BODY_KEY[props.scope])}</p>
      <pre class="max-h-48 shrink-0 overflow-auto whitespace-pre-wrap break-all rounded-md bg-secondary/60 p-2 font-mono text-2xs leading-relaxed text-muted-foreground select-text">
        {detail().message}
        {detail().stack ? `\n\n${detail().stack}` : ""}
      </pre>
      <div class="shrink-0">
        <Button size="sm" variant="outline" onClick={() => props.onRetry()}>
          {t("crash.retry")}
        </Button>
      </div>
    </div>
  );
}

/**
 * A boundary that keeps one failure from freezing the window.
 *
 * Without an owner that answers for it, a computation that throws takes the
 * rest of its update batch with it: `runUpdates` drops the effects queue and
 * `writeSignal` never re-queues a node that is already stale, so every binding
 * queued behind the thrower stops being notified for good. That is the frozen
 * sidebar — the list stops redrawing while its data keeps moving, and the
 * route-driven pane beside it keeps working, which is what makes it read as a
 * selection that will not move.
 *
 * With a boundary above the thrower, `handleError` schedules the boundary
 * instead of rethrowing, the queue survives, and the rest of the batch still
 * runs. The subtree is disposed and replaced by the panel; `reset` rebuilds it,
 * which is also the only cure for a binding that has already gone dead.
 */
export function Guarded(props: { scope: GuardScope; resetOn?: () => unknown; children: JSX.Element }) {
  return (
    <ErrorBoundary
      fallback={(error, reset) => {
        // Written here rather than in an effect: this is the one moment the
        // failure is known, and an effect under an errored boundary is exactly
        // the thing that has just stopped being notified.
        recordError({ kind: "boundary", error, where: props.scope });
        if (props.resetOn) createEffect(on(props.resetOn, () => reset(), { defer: true }));
        return <CrashPanel scope={props.scope} error={error} onRetry={reset} />;
      }}
    >
      {props.children}
    </ErrorBoundary>
  );
}
