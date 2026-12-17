import { afterEach, expect, test, vi } from "vitest";
import { createResource } from "solid-js";
import { render } from "solid-js/web";
import { useSessionAsks } from "./session-asks";
import { AskCard } from "./session-prompts";
import { setLocale, t } from "./i18n";
import type { PendingAsk, SessionView } from "./api";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  vi.unstubAllGlobals();
  document.body.replaceChildren();
  setLocale("zh");
});

function ask(id: string, local?: boolean): PendingAsk {
  return { session_id: id, request_id: id, tool: "edit", input: {}, asked_at: "", local };
}

test.each([
  [true, "permission.scope.shared", "permission.alwaysTool"],
  [false, "permission.scope.backend", "permission.always"],
  [undefined, "permission.scope.unknown", "permission.always"],
] as const)("shows the scope before approval for local=%s", (local, scope, label) => {
  const respond = vi.fn();
  dispose = render(() => <AskCard ask={ask("a", local)} onRespond={respond} />, document.body);
  for (const lang of ["zh", "en"] as const) {
    setLocale(lang);
    expect(document.body.textContent).toContain(t(scope));
    const button = [...document.querySelectorAll("button")].find((b) => b.textContent === t(label));
    respond.mockClear();
    button!.click();
    expect(respond).toHaveBeenCalledWith("a", "allow", "always");
  }
});

test("auto-approval only answers pending requests from this session and its children", async () => {
  const replies: string[] = [];
  let reads = 0;
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/permissions")) {
      reads++;
      return Response.json({ pending: [ask("root"), ask("child"), ask("other")] });
    }
    if (url.endsWith("/questions")) return Response.json({ pending: [] });
    if (url.endsWith("/respond")) replies.push(url.split("/").at(-2)!);
    return Response.json({ mode: "inherit", posture: "ask", known: true });
  });
  const sessions = ["root", "child", "other"].map((id) => ({
    summary: { session_id: id }, status: "active", parent: id === "child" ? "root" : undefined,
  }));
  dispose = render(() => {
    const [view] = createResource(async (): Promise<SessionView | undefined> => undefined);
    const ctl = useSessionAsks({ id: "root", sessions }, view, vi.fn());
    return <>{ctl.autoAcceptToggle()}<span>{ctl.openAsks().length}</span></>;
  }, document.body);
  await vi.waitFor(() => expect(document.body.textContent).toContain("2"));
  document.querySelector<HTMLButtonElement>("button[aria-pressed]")!.click();
  // The final refresh follows every reply, including any unintended ones.
  await vi.waitFor(() => expect(reads).toBeGreaterThan(1));
  expect(replies).toEqual(["root", "child"]);
});
