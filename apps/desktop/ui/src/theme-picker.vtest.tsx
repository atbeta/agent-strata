import { expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { setLocale, t } from "./i18n";
import { ThemePicker } from "./settings";

test("theme groups replace the list in place, restore focus on back and commit only a palette", async () => {
  setLocale("zh");
  const host = document.body.appendChild(document.createElement("div"));
  const pick = vi.fn();
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const dispose = render(() => <ThemePicker label="Theme" value="one" scheme="dark" onChange={pick} />, host);
  const press = (key: string) => document.activeElement!.dispatchEvent(
    new KeyboardEvent("keydown", { key, bubbles: true, cancelable: true }),
  );
  const items = () => Array.from(document.querySelectorAll<HTMLElement>('[role="menuitem"]'));
  try {
    host.querySelector("button")!.focus();
    press("Enter");
    await vi.waitFor(() => expect(items()).toHaveLength(9));
    const menu = document.querySelector('[role="menu"]');
    items()[7]!.focus();
    press("ArrowRight");
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Dracula"));
    expect(document.querySelectorAll('[role="menu"]')).toHaveLength(1);
    expect(menu?.textContent).toContain("Monokai");
    press("ArrowLeft");
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe(t("settings.theme.classic")));
    expect(pick).not.toHaveBeenCalled();
    items()[8]!.focus();
    press("Enter");
    await vi.waitFor(() => expect(document.activeElement?.textContent).toBe("Aurora Vivid"));
    press("Enter");
    expect(pick).toHaveBeenCalledExactlyOnceWith("aurora-vivid");
    await vi.waitFor(() => expect(document.querySelector('[role="menu"][data-expanded]')).toBeNull());
  } finally {
    dispose();
    scroll.mockRestore();
    host.remove();
  }
});

test("an active theme inside a subgroup marks that group with a dot rather than a second trailing icon", async () => {
  setLocale("zh");
  const host = document.body.appendChild(document.createElement("div"));
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const dispose = render(
    () => <ThemePicker label="Theme" value="palenight-vivid" scheme="dark" onChange={() => {}} />,
    host,
  );
  try {
    host.querySelector("button")!.focus();
    document.activeElement!.dispatchEvent(
      new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }),
    );
    await vi.waitFor(() => expect(document.querySelector('[data-theme-group="vivid"]')).toBeTruthy());
    const vivid = document.querySelector<HTMLElement>('[data-theme-group="vivid"]')!;
    const classic = document.querySelector<HTMLElement>('[data-theme-group="classic"]')!;
    expect(vivid.querySelector("[data-active-theme-group]")).toBeTruthy();
    expect(classic.querySelector("[data-active-theme-group]")).toBeNull();
    // Only the chevron-right sits on the trailing edge (no competing checkmark).
    expect(vivid.querySelectorAll("svg")).toHaveLength(1);
  } finally {
    dispose();
    scroll.mockRestore();
    host.remove();
  }
});
