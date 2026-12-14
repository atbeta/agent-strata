import { afterEach, expect, test } from "vitest";
import { createSignal } from "solid-js";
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

test("the pill appears with the first related task and leaves with the last", () => {
  setLocale("zh");
  const host = document.body.appendChild(document.createElement("div"));
  const [count, setCount] = createSignal(0);
  dispose = render(() => (
    <SchedulePill count={count} names={() => ["巡检"]} next={() => ""} open={() => {}} />
  ), host);
  expect(host.querySelector("button")).toBeNull();
  setCount(1);
  expect(host.querySelector("button")?.getAttribute("aria-label")).toBe("1 个定时任务");
  setCount(0);
  expect(host.querySelector("button")).toBeNull();
  expect(host.textContent).toBe("");
});
