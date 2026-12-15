import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { ComposerToolbar, type ComposerActionGroup } from "./composer-toolbar";
import { setLocale, t } from "./i18n";

let dispose: (() => void) | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  host?.remove();
  host = undefined;
  vi.restoreAllMocks();
});

function mount(groups: ComposerActionGroup[]) {
  host = document.body.appendChild(document.createElement("div"));
  dispose = render(
    () => (
      <ComposerToolbar
        actionGroups={groups}
        context={() => <span />}
        generating={false}
        stopping={false}
        canSend={false}
        onSend={() => {}}
        onStop={() => {}}
      />
    ),
    host,
  );
  return host;
}

function openMenu() {
  host!.querySelector<HTMLButtonElement>(`button[aria-label="${t("composer.actions")}"]`)!.click();
  return vi.waitFor(() => expect(document.querySelectorAll('[role="menuitem"]')).toHaveLength(3));
}

test("the plus menu groups actions and runs the selected capability", async () => {
  setLocale("zh");
  const attach = vi.fn();
  const compact = vi.fn();
  mount([
    {
      id: "add",
      label: "添加",
      items: [
        { id: "attach", label: "添加文件", detail: "图片、文档或其他文件", icon: "attach", onSelect: attach },
        { id: "mention", label: "引用项目文件", detail: "@", icon: "files", onSelect: () => {} },
      ],
    },
    {
      id: "commands",
      label: "命令",
      items: [{ id: "compact", label: "压缩", icon: "compact", onSelect: compact }],
    },
  ]);
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  try {
    await openMenu();
    const trigger = host!.querySelector(`button[aria-label="${t("composer.actions")}"]`)!;
    expect(trigger.querySelector("svg")?.classList.contains("rotate-45")).toBe(true);
    const menu = document.querySelector('[role="menu"]')!;
    expect(menu.textContent).toContain("添加");
    expect(menu.textContent).toContain("命令");
    document.querySelector<HTMLButtonElement>('[data-action="attach"]')!.click();
    expect(attach).toHaveBeenCalledOnce();
    expect(compact).not.toHaveBeenCalled();
    await vi.waitFor(() => {
      expect(host!.querySelector(`button[aria-label="${t("composer.actions")}"]`)?.getAttribute("aria-expanded")).toBe("false");
    });
    expect(trigger.querySelector("svg")?.classList.contains("rotate-45")).toBe(false);
  } finally {
    scroll.mockRestore();
  }
});

test("arrow keys cross section boundaries and Enter activates the focused action", async () => {
  setLocale("zh");
  const compact = vi.fn();
  mount([
    {
      id: "add",
      label: "添加",
      items: [
        { id: "attach", label: "添加文件", icon: "attach", onSelect: () => {} },
        { id: "mention", label: "引用项目文件", icon: "files", onSelect: () => {} },
      ],
    },
    {
      id: "commands",
      label: "命令",
      items: [{ id: "compact", label: "压缩", icon: "compact", onSelect: compact }],
    },
  ]);
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  try {
    await openMenu();
    const items = () => Array.from(document.querySelectorAll<HTMLButtonElement>('[role="menuitem"]'));
    items()[0]!.focus();
    const press = (key: string) => document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
    );
    press("ArrowDown");
    expect(document.activeElement).toBe(items()[1]);
    press("ArrowDown");
    expect(document.activeElement).toBe(items()[2]);
    press("Enter");
    expect(compact).toHaveBeenCalledOnce();
  } finally {
    scroll.mockRestore();
  }
});

test("a composer without available actions has no empty plus menu", () => {
  const host = mount([]);
  expect(host.querySelector(`button[aria-label="${t("composer.actions")}"]`)).toBeNull();
});
