import { afterEach, expect, test, vi } from "vitest";
import { createResource } from "solid-js";
import { render } from "solid-js/web";
import { useSessionAsks } from "./session-asks";
import { AskCard, QuestionCard } from "./session-prompts";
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

function openDialog(title: string): Element | undefined {
  return [...document.body.querySelectorAll(`[aria-label='${title}']`)].find(
    (node) => !node.hasAttribute("data-closed"),
  );
}

test.each([
  [true, "permission.scope.shared", "permission.alwaysTool"],
  [false, "permission.scope.backend", "permission.always"],
  [undefined, "permission.scope.unknown", "permission.always"],
] as const)("asks before an always approval for local=%s", async (local, scope, label) => {
  const respond = vi.fn();
  dispose?.();
  dispose = render(() => <AskCard ask={ask("a", local)} onRespond={respond} />, document.body);
  for (const lang of ["zh", "en"] as const) {
    setLocale(lang);
    expect(document.body.textContent).toContain(t(scope));
    const button = [...document.querySelectorAll("button")].find((b) => b.textContent === t(label));
    respond.mockClear();
    button!.click();
    expect(respond).not.toHaveBeenCalled();
    const title = t("permission.confirmAlways", { tool: "edit" });
    const dialog = await vi.waitFor(() => {
      const value = openDialog(title);
      expect(value).toBeTruthy();
      return value!;
    });
    expect(dialog.textContent).toContain(t(scope));
    const cancel = [...dialog.querySelectorAll("button")].find((b) => b.textContent === t("confirm.cancel"));
    cancel!.click();
    await vi.waitFor(() => expect(openDialog(title)).toBeUndefined());
    expect(respond).not.toHaveBeenCalled();

    button!.click();
    const reopened = await vi.waitFor(() => {
      const value = openDialog(title);
      expect(value).toBeTruthy();
      return value!;
    });
    const confirm = [...reopened.querySelectorAll("button")].find((b) => b.textContent === t(label));
    confirm!.click();
    expect(respond).toHaveBeenCalledTimes(1);
    expect(respond).toHaveBeenCalledWith("a", "allow", "always");
    await vi.waitFor(() => expect(openDialog(title)).toBeUndefined());
  }
});

test("once and deny answer directly", () => {
  const respond = vi.fn();
  dispose = render(() => <AskCard ask={ask("direct", true)} onRespond={respond} />, document.body);
  const once = [...document.querySelectorAll("button")].find((b) => b.textContent === t("permission.once"));
  once!.click();
  expect(respond).toHaveBeenCalledWith("direct", "allow", "once");
  const deny = [...document.querySelectorAll("button")].find((b) => b.textContent === t("permission.deny"));
  deny!.click();
  expect(respond).toHaveBeenCalledWith("direct", "deny");
  expect(respond).toHaveBeenCalledTimes(2);
});

test("a fresh-approval ask hides always and explains why", () => {
  const respond = vi.fn();
  dispose = render(() => <AskCard ask={{ ...ask("fresh", true), fresh: true }} onRespond={respond} />, document.body);
  expect(document.body.textContent).toContain(t("permission.scope.fresh"));
  expect([...document.querySelectorAll("button")].some((b) => b.textContent === t("permission.alwaysTool"))).toBe(false);
  const once = [...document.querySelectorAll("button")].find((b) => b.textContent === t("permission.once"));
  once!.click();
  expect(respond).toHaveBeenCalledWith("fresh", "allow", "once");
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

test.each([
  ["allow", "header.posture.allow.short", "text-muted-foreground"],
  ["deny", "header.posture.deny.short", "text-destructive"],
] as const)("a global %s posture keeps the shield, names it, and leads to the setting", async (posture, label, tone) => {
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/permissions") || url.endsWith("/questions")) return Response.json({ pending: [] });
    return Response.json({ mode: "inherit", posture });
  });
  window.location.hash = "#/session/root";
  dispose = render(() => {
    const [view] = createResource(async (): Promise<SessionView | undefined> => undefined);
    return <>{useSessionAsks({ id: "root", sessions: [] }, view, vi.fn()).autoAcceptToggle()}</>;
  }, document.body);
  const badge = await vi.waitFor(() => {
    const found = document.querySelector<HTMLButtonElement>(`button[data-posture='${posture}']`);
    expect(found).toBeTruthy();
    return found!;
  });
  expect(badge.textContent).toBe(t(label));
  expect(badge.className).toContain(tone);
  expect(badge.classList.contains("text-event-permission")).toBe(false);
  if (posture === "allow") expect(badge.className).toContain("hover:bg-accent");
  expect(badge.hasAttribute("aria-pressed")).toBe(false);
  badge.click();
  expect(window.location.hash).toBe("#/settings/permission");
});

test("a failed reply stays editable and can be retried without exposing the response", async () => {
  setLocale("zh");
  const done = vi.fn();
  const send = vi.fn().mockResolvedValueOnce(Response.json({ error: "private answer" }, { status: 502 }))
    .mockResolvedValueOnce(Response.json({ ok: true }));
  vi.stubGlobal("fetch", send);
  const q = { request_id: "q", questions: [{ question: "Which?", header: "", options: [] }] };
  dispose = render(() => <QuestionCard q={q} onDone={done} />, document.body);
  const input = document.querySelector("input")!;
  input.value = "keep this";
  input.dispatchEvent(new InputEvent("input", { bubbles: true }));
  const reply = [...document.querySelectorAll("button")].find((b) => b.textContent === t("question.reply"))!;
  reply.click();
  await vi.waitFor(() => expect(document.querySelector('[role="alert"]')?.textContent).toContain(t("error.question")));
  expect(document.body.textContent).not.toContain("private answer");
  expect(input.value).toBe("keep this");
  expect(done).not.toHaveBeenCalled();
  reply.click();
  await vi.waitFor(() => expect(done).toHaveBeenCalledOnce());
  expect(JSON.parse(send.mock.calls[1]![1].body)).toEqual({ decision: "reply", answers: [["keep this"]] });
});
