import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { ProviderSettings } from "./providers";
import { t } from "./i18n";
import type { ConnectionsCtl } from "./use-connections";
import type { Connection } from "./api";
import { Guarded } from "./error-boundary";

let dispose: (() => void) | undefined;
afterEach(() => {
  dispose?.();
  dispose = undefined;
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

const engine: Connection = { id: "eng", backend: "opencode", baseUrl: "http://127.0.0.1:4096", placement: "embed" };
const remote: Connection = {
  id: "rem",
  backend: "opencode",
  baseUrl: "http://192.168.5.101:14198",
  placement: "external",
  name: "家里 101",
};

function ctl(connections: Connection[], forNew: string) {
  const resource = Object.assign(() => ({ connections }), { latest: { connections }, error: undefined });
  return { conns: resource, newSessionConnection: () => forNew } as unknown as ConnectionsCtl;
}

function providersOf() {
  const asked: string[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL) => {
    const url = String(input);
    asked.push(url);
    const provider = url.includes("/connections/rem/") ? "openai" : "anthropic";
    return Response.json({
      providers: [{ id: provider, name: provider, connected: true, canKey: true, methods: [] }],
    });
  });
  return asked;
}

async function mount(conns: ConnectionsCtl) {
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <ProviderSettings conns={conns} />, host);
  await vi.waitFor(() => expect(host.textContent).toMatch(/anthropic|openai/));
  return host;
}

test("one server shows its list with no switch", async () => {
  providersOf();
  const host = await mount(ctl([engine], "eng"));
  expect(host.querySelector('[role="radiogroup"]')).toBeNull();
  expect(host.textContent).toContain("anthropic");
});

test("a missing providers route reports the row error without unmounting the page, then retries", async () => {
  let reads = 0;
  vi.stubGlobal("fetch", async () => {
    reads += 1;
    if (reads === 1) return Response.json({ error: "not found" }, { status: 404 });
    return Response.json({ providers: [{ id: "anthropic", name: "anthropic", connected: false, canKey: true, methods: [] }] });
  });
  const host = document.createElement("div");
  document.body.appendChild(host);
  dispose = render(() => <Guarded scope="main"><ProviderSettings conns={ctl([engine], "eng")} /></Guarded>, host);
  await vi.waitFor(() => expect(host.textContent).toContain(t("settings.provider.loadFailed")));
  expect(host.textContent).toContain(t("settings.provider.title"));
  expect(host.textContent).not.toContain(t("crash.title"));
  const retry = [...host.querySelectorAll("button")].find((button) => button.textContent === t("common.retry"));
  retry!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("anthropic"));
  expect(host.textContent).not.toContain(t("settings.provider.loadFailed"));
});

test("several servers show one list at a time, starting on the one new sessions go to", async () => {
  const asked = providersOf();
  const host = await mount(ctl([engine, remote], "rem"));
  const radios = [...host.querySelectorAll<HTMLButtonElement>('[role="radio"]')];
  expect(radios.map((radio) => radio.textContent)).toEqual([t("sidebar.source.local"), "家里 101"]);
  expect(radios[1]!.getAttribute("aria-checked")).toBe("true");
  expect(host.textContent).toContain("openai");
  expect(host.textContent).not.toContain("anthropic");

  radios[0]!.click();
  await vi.waitFor(() => expect(host.textContent).toContain("anthropic"));
  expect(host.textContent).not.toContain("openai");
  expect(asked.some((url) => url.includes("/connections/eng/providers"))).toBe(true);
});


function removalFixture(result: (calls: { method: string; url: string }[]) => Response | Promise<Response>) {
  const calls: { method: string; url: string }[] = [];
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    calls.push({ method, url });
    if (method === "DELETE") return result(calls);
    return Response.json({
      providers: [{ id: "openai", name: "openai", connected: true, canKey: false, methods: [] }],
    });
  });
  return calls;
}

async function openRemovalDialog(host: HTMLElement) {
  const trigger = host.querySelector<HTMLButtonElement>(
    `button[aria-label='${t("settings.provider.actions", { name: "openai" })}']`,
  );
  expect(trigger).toBeTruthy();
  trigger!.dispatchEvent(new PointerEvent("pointerdown", { bubbles: true, button: 0 }));
  const item = await vi.waitFor(() => {
    const value = [...document.body.querySelectorAll("[role='menuitem']")].find(
      (node) => node.textContent === t("settings.provider.remove"),
    );
    expect(value).toBeTruthy();
    return value!;
  });
  item.dispatchEvent(new PointerEvent("pointerup", { bubbles: true, button: 0 }));
  const title = t("settings.provider.removeTitle", { name: "openai" });
  return vi.waitFor(() => {
    const value = document.body.querySelector(`[aria-label='${title}']`);
    expect(value).toBeTruthy();
    return value!;
  });
}

test("removing credentials waits for confirmation and names the server", async () => {
  const calls = removalFixture(() => Response.json({ ok: true }));
  const host = await mount(ctl([remote], "rem"));
  const dialog = await openRemovalDialog(host);
  expect(dialog.textContent).toContain(t("settings.provider.removeTitle", { name: "openai" }));
  expect(dialog.textContent).toContain("家里 101");
  expect(calls.some((call) => call.method === "DELETE")).toBe(false);

  const title = t("settings.provider.removeTitle", { name: "openai" });
  const cancel = [...dialog.querySelectorAll("button")].find((button) => button.textContent === t("confirm.cancel"));
  cancel!.click();
  await vi.waitFor(() => expect(document.body.querySelector(`[aria-label='${title}']`)).toBeNull());
  expect(calls.some((call) => call.method === "DELETE")).toBe(false);

  const reopened = await openRemovalDialog(host);
  const confirm = [...reopened.querySelectorAll("button")].find(
    (button) => button.textContent === t("settings.provider.remove"),
  );
  confirm!.click();
  await vi.waitFor(() =>
    expect(calls.filter((call) => call.method === "DELETE")).toEqual([
      { method: "DELETE", url: "/api/connections/rem/providers/openai" },
    ]),
  );
});

test("a failed removal is visible on a provider row with no sign-in method, without the raw response", async () => {
  const calls = removalFixture(() => Response.json({ error: "raw secret backend detail" }, { status: 500 }));
  const host = await mount(ctl([remote], "rem"));
  const dialog = await openRemovalDialog(host);
  const confirm = [...dialog.querySelectorAll("button")].find(
    (button) => button.textContent === t("settings.provider.remove"),
  );
  confirm!.click();
  await vi.waitFor(() => expect(calls.some((call) => call.method === "DELETE")).toBe(true));
  await vi.waitFor(() => expect(host.querySelector("[role='alert']")?.textContent).toContain(t("error.providerRemove")));
  expect(host.textContent).not.toContain("raw secret backend detail");
});
