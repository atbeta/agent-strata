import { afterEach, expect, test, vi } from "vitest";
import { Show } from "solid-js";
import { render } from "solid-js/web";
import { GoalButton, GoalStrip, goalButtonShown, useGoal } from "./goal-bar";
import { ComposerToolbar, type ComposerActionGroup } from "./composer-toolbar";
import { setLocale, t } from "./i18n";

let dispose: (() => void) | undefined;

const unmount = () => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
};

afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
  setLocale("zh");
});

function mount(state: { paused?: boolean; blocked?: boolean }) {
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
    writes.push(JSON.parse(String(init?.body ?? "null")));
    return Promise.resolve(Response.json({ ok: true }));
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => {
    const g = useGoal(
      () => "opencode:s1",
      () => "ship it",
      () => false,
      () => state.paused,
      () => state.blocked,
      () => "needs a key",
    );
    return <GoalStrip g={g} />;
  }, host);
  const button = (label: string) =>
    [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.getAttribute("aria-label") === label);
  return { writes, button };
}

test("resuming a blocked goal lifts the block instead of asking to pause it", async () => {
  const { writes, button } = mount({ blocked: true });
  const resume = button("继续")!;
  expect(resume.textContent?.trim()).toBe("");
  expect(resume.querySelector("svg")).not.toBeNull();
  resume.click();
  await vi.waitFor(() => expect(writes).toEqual([{ paused: false }]));
});

test("resuming a blocked goal clears the blocked strip before the view updates", async () => {
  setLocale("zh");
  const { button } = mount({ blocked: true });
  expect(document.body.textContent).toContain("已阻塞");
  button("继续")!.click();
  await vi.waitFor(() => {
    expect(document.body.textContent).not.toContain("已阻塞");
    expect(button("暂停")).toBeTruthy();
    expect(button("继续")).toBeUndefined();
  });
});

test("a running goal's button pauses it", async () => {
  const { writes, button } = mount({});
  const pause = button("暂停")!;
  expect(pause.textContent?.trim()).toBe("");
  expect(pause.querySelector("svg")).not.toBeNull();
  pause.click();
  await vi.waitFor(() => expect(writes).toEqual([{ paused: true }]));
});

test("the goal button appears for the menu-opened editor and disappears when closed empty", async () => {
  setLocale("zh");
  const host = document.body.appendChild(document.createElement("div"));
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  try {
    dispose = render(() => {
      const g = useGoal(
        () => "opencode:s1",
        () => undefined,
        () => undefined,
        () => undefined,
        () => undefined,
        () => undefined,
      );
      const groups: ComposerActionGroup[] = [
        {
          id: "session",
          label: "会话",
          items: [{ id: "goal", label: t("composer.actions.goal"), icon: "target", onSelect: g.openEditor }],
        },
      ];
      return (
        <ComposerToolbar
          actionGroups={groups}
          goal={() => (
            <Show when={goalButtonShown(g)}>
              <GoalButton g={g} />
            </Show>
          )}
          context={() => <span />}
          generating={false}
          stopping={false}
          canSend={false}
          onSend={() => {}}
          onStop={() => {}}
        />
      );
    }, host);
    const goalTrigger = () => host.querySelector(`button[aria-label="${t("goal.label")}"]`);
    expect(goalTrigger()).toBeNull();

    host.querySelector<HTMLButtonElement>(`button[aria-label="${t("composer.actions")}"]`)!.click();
    const item = await vi.waitFor(() => {
      const found = document.querySelector<HTMLButtonElement>('[data-action="goal"]');
      expect(found).toBeTruthy();
      return found!;
    });
    item.click();
    await vi.waitFor(() => expect(document.querySelector(`textarea[aria-label="${t("goal.label")}"]`)).toBeTruthy());
    expect(goalTrigger()).not.toBeNull();

    document.activeElement?.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    await vi.waitFor(() => expect(goalTrigger()).toBeNull());
  } finally {
    scroll.mockRestore();
  }
});

function mountEditor(state: { goal?: string; met?: boolean; blocked?: boolean; paused?: boolean }) {
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
    writes.push(JSON.parse(String(init?.body ?? "null")));
    return Promise.resolve(Response.json({ ok: true }));
  });
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => {
    const g = useGoal(
      () => "opencode:s1",
      () => state.goal,
      () => state.met,
      () => state.paused,
      () => state.blocked,
      () => undefined,
    );
    return <GoalButton g={g} />;
  }, host);
  const open = async () => {
    host.querySelector<HTMLButtonElement>(`button[aria-label="${t("goal.label")}"]`)!.click();
    await vi.waitFor(() => expect(document.querySelector(`textarea[aria-label="${t("goal.label")}"]`)).toBeTruthy());
  };
  return { writes, open };
}

test("quick goals show with no goal and with a met goal, but not while one is unfinished", async () => {
  const empty = mountEditor({});
  await empty.open();
  expect(document.querySelector('[data-goal-preset="checks"]')).toBeTruthy();
  unmount();

  const met = mountEditor({ goal: "ship it", met: true });
  await met.open();
  expect(document.querySelector('[data-goal-preset="checks"]')).toBeTruthy();
  unmount();

  const running = mountEditor({ goal: "ship it" });
  await running.open();
  expect(document.querySelector('[data-goal-preset="checks"]')).toBeNull();
});

test("a quick goal starts once with its exact text and closes the popover", async () => {
  const mounted = mountEditor({});
  await mounted.open();
  const text = "让这个项目的类型检查、lint 和测试全部通过。先从项目文档或配置里找到对应命令，逐个运行并修复失败。修复根本原因，不要跳过、删除或放宽测试和规则。全部通过才算完成。";
  document.querySelector<HTMLButtonElement>('[data-goal-preset="checks"]')!.click();
  await vi.waitFor(() => expect(mounted.writes).toEqual([{ text }]));
  // Kobalte keeps the closing panel mounted for its exit animation in jsdom;
  // the controlled state having closed is what the trigger reports.
  await vi.waitFor(() =>
    expect(document.querySelector(`button[aria-label="${t("goal.label")}"]`)?.getAttribute("aria-expanded")).toBe("false"),
  );
});

test("restarting a met goal with the same text clears the met badge before the view updates", async () => {
  setLocale("zh");
  const writes: unknown[] = [];
  vi.stubGlobal("fetch", (_url: string, init?: RequestInit) => {
    writes.push(JSON.parse(String(init?.body ?? "null")));
    return Promise.resolve(Response.json({ ok: true }));
  });
  const host = document.body.appendChild(document.createElement("div"));
  let ctl!: ReturnType<typeof useGoal>;
  dispose = render(() => {
    ctl = useGoal(
      () => "opencode:s1",
      () => "ship it",
      () => true,
      () => false,
      () => false,
      () => undefined,
    );
    return <GoalStrip g={ctl} />;
  }, host);
  expect(document.body.textContent).toContain(t("goal.met"));
  await ctl.start("ship it");
  await vi.waitFor(() => {
    expect(writes).toEqual([{ text: "ship it" }]);
    expect(document.body.textContent).not.toContain(t("goal.met"));
  });
});
