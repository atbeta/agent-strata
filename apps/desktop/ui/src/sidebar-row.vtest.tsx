import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import type { SessionSource } from "./api";
import { t } from "./i18n";
import { sessionStatus } from "./session-status";
import { SessionListItem } from "./sidebar-row";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  localStorage.clear();
  document.body.innerHTML = "";
});

test("session actions keep editing together and separate removal from navigation", async () => {
  // jsdom defaults animationName to an empty string, so solid-presence
  // otherwise waits for an animationend that will never arrive.
  document.body.appendChild(document.createElement("style")).textContent = "[role=menu] { animation-name: none }";
  const requestDelete = vi.fn(() => document.querySelector("[role=menu]"));
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => (
      <SessionListItem
        id="session-1"
        title="Nightly"
        active={false}
        status={sessionStatus({})}
        time="12:00"
        onOpen={() => {}}
        onRename={async () => {}}
        onArchive={async () => {}}
        onDelete={requestDelete}
        pinned={false}
        onTogglePin={() => {}}
        onCompare={() => {}}
        onSplitOpen={() => {}}
      />
    ),
    host,
  );

  const trigger = host.querySelector<HTMLButtonElement>("[data-row-menu]")!;
  // The menu anchors to the button on pointerdown. Keep centering independent
  // of translate so a press cannot move the anchor by half its height.
  expect(trigger.classList.contains("inset-y-0")).toBe(true);
  expect(trigger.classList.contains("my-auto")).toBe(true);
  expect(trigger.className).not.toContain("translate-y-");
  trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  trigger.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
  trigger.click();

  const items = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
    expect(found).toHaveLength(6);
    return found;
  });
  expect(items.map((item) => item.textContent)).toEqual([
    t("sidebar.session.rename"),
    t("sidebar.session.pin"),
    t("pane.split.right"),
    t("sidebar.session.compare"),
    t("sidebar.session.archive"),
    t("sidebar.session.delete"),
  ]);
  expect(document.querySelectorAll("hr")).toHaveLength(1);
  expect(items[0]!.querySelector("svg path")?.getAttribute("d")).toBe(
    "M12 3H5a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h14a2 2 0 0 0 2-2v-7",
  );
  expect(items[1]!.querySelector("svg")?.classList.contains("rotate-45")).toBe(true);
  expect(items[4]!.classList.contains("text-destructive")).toBe(false);
  expect(items[5]!.classList.contains("text-destructive")).toBe(true);
  items[5]!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  await vi.waitFor(() => expect(document.querySelector("[role=menu]")).toBeNull());
  await vi.waitFor(() => expect(requestDelete).toHaveBeenCalledOnce());
  expect(requestDelete).toHaveReturnedWith(null);
});

test("the rename field has an accessible name and a keyboard focus ring", async () => {
  document.body.appendChild(document.createElement("style")).textContent = "[role=menu] { animation-name: none }";
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => (
      <SessionListItem
        id="session-1"
        title="Nightly"
        active={false}
        status={sessionStatus({})}
        time="12:00"
        onOpen={() => {}}
        onRename={async () => {}}
        onArchive={async () => {}}
        onDelete={() => {}}
        pinned={false}
        onTogglePin={() => {}}
      />
    ),
    host,
  );

  const trigger = host.querySelector<HTMLButtonElement>("[data-row-menu]")!;
  trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  trigger.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
  trigger.click();
  const rename = await vi.waitFor(() => {
    const found = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")].find(
      (item) => item.textContent === t("sidebar.session.rename"),
    );
    expect(found).toBeTruthy();
    return found!;
  });
  rename.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));

  const input = await vi.waitFor(() => {
    const found = host.querySelector<HTMLInputElement>("input");
    expect(found).toBeTruthy();
    return found!;
  });
  expect(input.getAttribute("aria-label")).toBe(t("sidebar.session.rename"));
  await vi.waitFor(() => expect(document.activeElement).toBe(input));
  expect(input.className).toContain("focus-visible:ring-2");
  expect(input.className).toContain("focus-visible:ring-ring");
});

test("a pinned row draws no mark of its own, so its title cannot shift", () => {
  // A pinned row only ever renders inside the 置顶 group, whose header already
  // says so. The pin here repeated that and pushed the title 20px right of
  // every other row's. jsdom has no layout to measure, so compare what each
  // row draws instead: the same children, and no rotated mark among them.
  const drawn = (pinned: boolean) => {
    const host = document.createElement("div");
    document.body.appendChild(host);
    dispose = render(
      () => (
        <SessionListItem
          id="session-1"
          title="Nightly"
          active={false}
          status={sessionStatus({})}
          time="12:00"
          onOpen={() => {}}
          onRename={async () => {}}
          onArchive={async () => {}}
          onDelete={() => {}}
          pinned={pinned}
          onTogglePin={() => {}}
        />
      ),
      host,
    );
    const row = host.querySelector<HTMLElement>('[role="button"]')!;
    return {
      kids: [...row.children].map((child) => `${child.tagName}|${child.getAttribute("class") ?? ""}`),
      rotatedMarks: host.querySelectorAll("svg.rotate-45").length,
    };
  };

  const pinnedRow = drawn(true);
  expect(pinnedRow.rotatedMarks).toBe(0);
  expect(pinnedRow.kids).toEqual(drawn(false).kids);
});

test("the status mark keeps a fixed icon column so titles line up with their folder", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => (
      <SessionListItem
        id="session-1"
        title="Nightly"
        active={false}
        status={sessionStatus({})}
        time="12:00"
        onOpen={() => {}}
        onRename={async () => {}}
        onArchive={async () => {}}
        onDelete={() => {}}
        pinned={false}
        onTogglePin={() => {}}
      />
    ),
    host,
  );

  const mark = host.querySelector<HTMLElement>('[role="button"]')!.firstElementChild!;
  expect(mark.className).toContain("w-3.5");
  expect(mark.className).toContain("justify-center");
});

test("a deleting row stays visible but cannot be opened or changed", () => {
  const host = document.createElement("div");
  document.body.appendChild(host);
  const onOpen = vi.fn();
  dispose = render(
    () => (
      <SessionListItem
        id="session-1"
        title="Nightly"
        active={false}
        status={sessionStatus({})}
        time="12:00"
        onOpen={onOpen}
        onRename={async () => {}}
        onArchive={async () => {}}
        onDelete={() => {}}
        deleting={true}
        pinned={false}
        onTogglePin={() => {}}
      />
    ),
    host,
  );

  expect(host.textContent).toContain(t("sidebar.session.deleting"));
  expect(host.querySelector<HTMLButtonElement>("[data-row-menu]")?.disabled).toBe(true);
  host.querySelector<HTMLElement>("[role=button]")?.click();
  expect(onOpen).not.toHaveBeenCalled();
});

function sourced(source: SessionSource | undefined, showSource: boolean) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose?.();
  dispose = render(
    () => (
      <SessionListItem
        id="session-1"
        title="Nightly"
        active={false}
        status={sessionStatus({})}
        time="12:00"
        onOpen={() => {}}
        onRename={async () => {}}
        onArchive={async () => {}}
        onDelete={() => {}}
        pinned={false}
        onTogglePin={() => {}}
        source={source}
        showSource={showSource}
      />
    ),
    host,
  );
  const row = host.querySelector<HTMLElement>("[role=button]")!;
  return { row, bar: row.querySelector<HTMLElement>("[title]") };
}

test("a server's sessions carry its colour, named on hover, and never its port", () => {
  const { row, bar } = sourced({ color: 1, name: "192.168.5.101", connected: true }, true);
  expect(bar?.title).toBe("192.168.5.101");
  expect(bar?.querySelector("span")?.style.backgroundColor).toBe("var(--chart-5)");
  expect(row.textContent).not.toContain("14198");
  expect(row.classList.contains("opacity-55")).toBe(false);
});

test("the local engine and a single-source list draw no colour", () => {
  expect(sourced({ local: true, name: "", connected: true }, true).bar).toBeNull();
  expect(sourced({ color: 0, name: "101", connected: true }, false).bar).toBeNull();
});

test("a disconnected server's sessions stay, dimmed, and say so", () => {
  const { row, bar } = sourced({ color: 0, name: "192.168.5.101", connected: false }, true);
  expect(row.classList.contains("opacity-55")).toBe(true);
  expect(bar?.title).toBe(t("sidebar.source.offline", { name: "192.168.5.101" }));
  // the local engine has no colour, but off is still off
  expect(sourced({ local: true, name: "", connected: false }, true).row.classList.contains("opacity-55")).toBe(true);
});

test("choosing an action in a row's own menu never opens that row", async () => {
  // jsdom defaults animationName to an empty string, so solid-presence would
  // otherwise wait for an animationend that never arrives.
  document.body.appendChild(document.createElement("style")).textContent = "[role=menu] { animation-name: none }";
  const onOpen = vi.fn();
  const onDelete = vi.fn();
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => (
      <SessionListItem
        id="session-1"
        title="Nightly"
        active={false}
        status={sessionStatus({})}
        time="12:00"
        onOpen={onOpen}
        onRename={async () => {}}
        onArchive={async () => {}}
        onDelete={onDelete}
        pinned={false}
        onTogglePin={() => {}}
        onCompare={() => {}}
        onSplitOpen={() => {}}
      />
    ),
    host,
  );

  const trigger = host.querySelector<HTMLButtonElement>("[data-row-menu]")!;
  const openMenu = async () => {
    trigger.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
    trigger.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
    trigger.click();
    return vi.waitFor(() => {
      const found = [...document.querySelectorAll<HTMLElement>("[role=menuitem]")];
      expect(found.length).toBeGreaterThan(0);
      return found;
    });
  };
  const item = (items: HTMLElement[], label: string) => items.find((el) => el.textContent === label)!;

  // The menu is portalled out of the row, and Solid's delegated events walk a
  // portal back to its logical parent: without a guard the row saw a press on
  // a menu item as a press on itself and opened the session the menu belonged
  // to — choosing 删除 on another session jumped to it and only then asked.
  const byKeyboard = await openMenu();
  item(byKeyboard, t("sidebar.session.delete")).dispatchEvent(
    new KeyboardEvent("keydown", { key: "Enter", bubbles: true }),
  );
  await vi.waitFor(() => expect(onDelete).toHaveBeenCalledOnce());
  expect(onOpen).not.toHaveBeenCalled();

  // A menu item selects on press-up and closes a tick later, so the click that
  // follows still belongs to the item — and, through the portal, to the row.
  const byPointer = await openMenu();
  const archive = item(byPointer, t("sidebar.session.archive"));
  archive.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, button: 0 }));
  archive.dispatchEvent(new MouseEvent("pointerup", { bubbles: true, button: 0 }));
  archive.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  await vi.waitFor(() => expect(document.querySelector("[role=menu]")).toBeNull());
  expect(onOpen).not.toHaveBeenCalled();

  // The row itself still answers a press on it.
  host.querySelector<HTMLElement>('[role="button"]')!.click();
  expect(onOpen).toHaveBeenCalledOnce();
});
