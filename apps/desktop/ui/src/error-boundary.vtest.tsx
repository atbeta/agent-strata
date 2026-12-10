import { afterEach, expect, test, vi } from "vitest";
import { createEffect, createSignal } from "solid-js";
import { render } from "solid-js/web";
import { Guarded } from "./error-boundary";
import { readLoggedErrors } from "./error-log";
import { t } from "./i18n";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  document.body.innerHTML = "";
  localStorage.clear();
  vi.restoreAllMocks();
});

/**
 * The shape of the failure that froze the list: a subtree whose own effect
 * throws once, while a binding outside it is queued in the same batch.
 */
function Boom(props: { n: () => number }) {
  createEffect(() => {
    if (props.n() === 1) throw new TypeError("x is not a function");
  });
  return <span data-boom="">boom {props.n()}</span>;
}

function mount() {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const [n, setN] = createSignal(0);
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => (
      <>
        <Guarded scope="sidebar">
          <Boom n={n} />
        </Guarded>
        <span data-sibling="">{n()}</span>
      </>
    ),
    host,
  );
  return { host, setN };
}

test("a throw inside a guarded subtree leaves the binding beside it running", async () => {
  const { host, setN } = mount();
  await vi.waitFor(() => expect(host.querySelector("[data-boom]")).toBeTruthy());

  // Without a boundary this is where the queue behind the thrower is dropped:
  // the sibling below would never run again.
  setN(1);
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).toBeTruthy());
  expect(host.querySelector("[data-boom]")).toBeNull();

  setN(2);
  await vi.waitFor(() => expect(host.querySelector("[data-sibling]")?.textContent).toBe("2"));
  setN(3);
  await vi.waitFor(() => expect(host.querySelector("[data-sibling]")?.textContent).toBe("3"));
});

test("the panel says what failed and reload rebuilds the subtree", async () => {
  const { host, setN } = mount();
  setN(1);
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).toBeTruthy());
  expect(host.textContent).toContain("x is not a function");
  expect(host.textContent).toContain(t("crash.body.sidebar"));

  setN(2);
  const retry = [...host.querySelectorAll("button")].find((item) => item.textContent === t("crash.retry"));
  expect(retry).toBeTruthy();
  retry!.click();

  await vi.waitFor(() => expect(host.querySelector("[data-boom]")).toBeTruthy());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector("[data-boom]")?.textContent).toBe("boom 2");
});

test("a caught failure is recorded with the scope it came from", async () => {
  const { setN } = mount();
  setN(1);
  await vi.waitFor(() => expect(readLoggedErrors()).toHaveLength(1));
  const [entry] = readLoggedErrors();
  expect(entry?.kind).toBe("boundary");
  expect(entry?.where).toBe("sidebar");
  expect(entry?.message).toBe("TypeError: x is not a function");
});

test("changing resetOn rebuilds the crashed subtree; an unrelated update does not", async () => {
  vi.spyOn(console, "error").mockImplementation(() => {});
  const [n, setN] = createSignal(0);
  const [place, setPlace] = createSignal("here");
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(
    () => (
      <Guarded scope="main" resetOn={place}>
        <Boom n={n} />
      </Guarded>
    ),
    host,
  );

  setN(1);
  await vi.waitFor(() => expect(host.querySelector('[role="alert"]')).toBeTruthy());
  expect(host.querySelector("[data-boom]")).toBeNull();

  setN(2);
  await new Promise((resolve) => setTimeout(resolve, 20));
  expect(host.querySelector('[role="alert"]')).toBeTruthy();
  expect(host.querySelector("[data-boom]")).toBeNull();

  setPlace("there");
  await vi.waitFor(() => expect(host.querySelector("[data-boom]")).toBeTruthy());
  expect(host.querySelector('[role="alert"]')).toBeNull();
  expect(host.querySelector("[data-boom]")?.textContent).toBe("boom 2");
});
