import { expect, test } from "vitest";
import { createMemo, createResource, createRoot } from "solid-js";
import { settled } from "./resource";

async function settle() {
  for (let i = 0; i < 8; i++) await Promise.resolve();
  await new Promise((resolve) => setTimeout(resolve, 20));
}

test("an errored Solid resource reads as nothing on its first load", async () => {
  await createRoot(async (dispose) => {
    const [data] = createResource(() => Promise.reject(new Error("missing")));
    const value = createMemo(() => settled(data));
    await settle();
    expect(value()).toBeUndefined();
    dispose();
  });
});

test("an errored refresh keeps the last resolved value", async () => {
  await createRoot(async (dispose) => {
    const view = { id: "s" };
    let fail = false;
    const [data, { refetch }] = createResource(() =>
      fail ? Promise.reject(new Error("offline")) : Promise.resolve(view),
    );
    const value = createMemo(() => settled(data));
    await settle();
    expect(value()).toBe(view);
    fail = true;
    await refetch();
    await settle();
    expect(data.error).toBeDefined();
    expect(value()).toBe(view);
    dispose();
  });
});
