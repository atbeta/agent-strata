import { afterEach, expect, test, vi } from "vitest";
import { Show } from "solid-js";
import { render } from "solid-js/web";
import { GoalButton, GoalStrip, goalButtonShown, useGoal } from "./goal-bar";
import { ComposerToolbar, type ComposerActionGroup } from "./composer-toolbar";
import { setLocale, t } from "./i18n";

let dispose: (() => void) | undefined;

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
    [...host.querySelectorAll<HTMLButtonElement>("button")].find((b) => b.textContent === label);
  return { writes, button };
}

test("resuming a blocked goal lifts the block instead of asking to pause it", async () => {
  const { writes, button } = mount({ blocked: true });
  button("继续")!.click();
  await vi.waitFor(() => expect(writes).toEqual([{ paused: false }]));
});

test("a running goal's button pauses it", async () => {
  const { writes, button } = mount({});
  button("暂停")!.click();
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

    const cancel = [...document.querySelectorAll<HTMLButtonElement>("button")].find(
      (button) => button.textContent === t("goal.cancel"),
    )!;
    cancel.click();
    await vi.waitFor(() => expect(goalTrigger()).toBeNull());
  } finally {
    scroll.mockRestore();
  }
});
