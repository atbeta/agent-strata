import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { TurnBlock } from "./transcript";
import { setLocale, t } from "./i18n";
import type { Turn } from "./api";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  setLocale("zh");
  vi.restoreAllMocks();
});

function failed(error: string): Turn {
  return {
    turn_id: "failed-turn",
    user: [],
    assistant: [{ msg_id: "failed-message", content: [], error }],
    tool_calls: [],
  };
}

function mount(
  error: string,
  over: {
    tail?: boolean;
    live?: boolean;
    onOpenModelSettings?: () => void;
    onCompact?: () => void;
    onContinue?: () => void;
    continueDisabled?: () => boolean;
  } = {},
) {
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <TurnBlock
        turn={failed(error)}
        tailTurn={() => over.tail ?? true}
        live={() => over.live ?? false}
        onOpenModelSettings={over.onOpenModelSettings}
        onCompact={over.onCompact}
        onContinue={over.onContinue}
        continueDisabled={over.continueDisabled}
      />
    ),
    host,
  );
  return host;
}

test("an auth failure on the idle tail offers the model settings", () => {
  setLocale("zh");
  const open = vi.fn();
  const host = mount("unexpected status 401 Unauthorized: Missing bearer authentication", {
    onOpenModelSettings: open,
  });
  const button = [...host.querySelectorAll("button")].find(
    (el) => el.textContent === t("message.replyError.openModelSettings"),
  );
  expect(host.textContent).toContain(t("message.replyError.auth"));
  expect(button).toBeDefined();
  button!.click();
  expect(open).toHaveBeenCalledOnce();
});

test("an error in history keeps the headline but no action buttons", () => {
  setLocale("zh");
  const host = mount("unexpected status 401 Unauthorized", {
    tail: false,
    onOpenModelSettings: vi.fn(),
  });
  expect(host.textContent).toContain(t("message.replyError.auth"));
  expect(host.querySelector(`button`)).toBeNull();
  expect(host.querySelector("details")).not.toBeNull();
});

test("a live tail is not actionable yet", () => {
  setLocale("zh");
  const host = mount("unexpected status 401 Unauthorized", {
    live: true,
    onOpenModelSettings: vi.fn(),
  });
  expect(host.querySelector("button")).toBeNull();
});

test("continue is disabled rather than overwriting an unsent draft", () => {
  setLocale("zh");
  const continueReply = vi.fn();
  const host = mount("fetch failed: socket hang up", {
    onContinue: continueReply,
    continueDisabled: () => true,
  });
  const button = [...host.querySelectorAll<HTMLButtonElement>("button")].find(
    (el) => el.textContent === t("message.replyError.continue"),
  );
  expect(host.textContent).toContain(t("message.replyError.network"));
  expect(button?.disabled).toBe(true);
  button!.click();
  expect(continueReply).not.toHaveBeenCalled();
});
