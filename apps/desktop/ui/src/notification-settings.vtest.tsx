import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { setLocale } from "./i18n";
import { NotificationSettings } from "./notification-settings";
import { THINKING_KEY } from "./thinking";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  localStorage.clear();
  document.body.innerHTML = "";
});

test("session notifications live together and thinking keeps its saved preference", async () => {
  setLocale("zh");
  const host = document.createElement("div");
  document.body.appendChild(host);
  const changed = vi.fn();
  window.addEventListener("strata-thinking", changed);
  dispose = render(() => <NotificationSettings />, host);

  expect(host.textContent).toContain("默认展开思考过程");
  expect(host.textContent).toContain("任务完成时通知");
  expect(host.textContent).toContain("需要授权或回复时通知");
  expect(host.textContent).toContain("音效");
  expect(host.textContent).not.toContain("配色方案");

  const thinking = host.querySelector<HTMLInputElement>("input[aria-label='默认展开思考过程']")!;
  thinking.click();
  expect(localStorage.getItem(THINKING_KEY)).toBe("open");
  expect(changed).toHaveBeenCalledOnce();
  window.removeEventListener("strata-thinking", changed);
});

test("the wait hint follows the selected delay", () => {
  setLocale("zh");
  const host = document.body.appendChild(document.createElement("div"));
  dispose = render(() => <NotificationSettings />, host);
  expect(host.textContent).toContain("仅在等待时");
  expect(host.textContent).toContain("连续 20 秒没有进度更新");
  const delays = host.querySelector('[role="radiogroup"][aria-label="等待提示时间"]')!;
  delays.querySelector<HTMLButtonElement>("button")!.click();
  expect(host.textContent).toContain("连续 10 秒没有进度更新");
  expect(host.textContent).not.toContain("静默");
});
