import { afterEach, expect, test } from "vitest";
import { render } from "solid-js/web";
import { SchedulePill } from "./schedule-pill";
import { setLocale } from "./i18n";

let dispose: (() => void) | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
});

test("the session pill announces existing schedules and opens their editor", () => {
  setLocale("zh");
  let opened = false;
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => (
    <SchedulePill
      count={() => 2}
      names={() => ["站会", "巡检"]}
      next={() => "下次 10 分钟后"}
      open={() => { opened = true; }}
    />
  ), host);
  expect(host.textContent).toContain("2 个定时任务");
  expect(host.textContent).toContain("下次 10 分钟后");
  host.querySelector<HTMLButtonElement>("button[aria-label='2 个定时任务']")!.click();
  expect(opened).toBe(true);
});

test("an empty session still has a quiet path to create a schedule", () => {
  setLocale("zh");
  const host = document.createElement("div");
  dispose = render(() => (
    <SchedulePill count={() => 0} names={() => []} next={() => ""} open={() => {}} />
  ), host);
  expect(host.textContent).toContain("定时任务");
  expect(host.querySelector("button")?.getAttribute("aria-label")).toBe("新建自动化");
});
