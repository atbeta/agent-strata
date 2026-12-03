import { afterEach, expect, test, vi } from "vitest";
import { render } from "solid-js/web";
import { AttachmentStrip } from "./composer-menu";
import { openImage } from "./image-viewer";
import type { Attachment } from "./composer-input";

vi.mock("./image-viewer", () => ({
  openImage: vi.fn(),
  ImageViewerHost: () => null,
}));

let dispose: (() => void) | undefined;
let host: HTMLDivElement | undefined;

afterEach(() => {
  dispose?.();
  dispose = undefined;
  host?.remove();
  host = undefined;
  vi.clearAllMocks();
});

const image: Attachment = {
  id: "a1",
  name: "dot.png",
  mime: "image/png",
  url: "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==",
};
const file: Attachment = { id: "a2", name: "notes.ts", mime: "text/plain", url: "data:text/plain;base64,aGVsbG8K" };

function mount() {
  host = document.createElement("div");
  document.body.append(host);
  const removed: string[] = [];
  dispose = render(() => <AttachmentStrip items={[image, file]} onRemove={(id) => removed.push(id)} />, host);
  return { host, removed };
}

test("clicking an image attachment opens the viewer", () => {
  const { host } = mount();
  const img = host.querySelector("img")!;
  expect(img.getAttribute("role")).toBe("button");
  img.click();
  expect(openImage).toHaveBeenCalledWith(image.url, image.name);
});

test("pressing Enter on an image attachment opens the viewer", () => {
  const { host } = mount();
  const img = host.querySelector("img")!;
  img.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  expect(openImage).toHaveBeenCalledWith(image.url, image.name);
});

test("the remove button calls onRemove and not the viewer", () => {
  const { host, removed } = mount();
  const img = host.querySelector("img")!;
  const chip = img.closest(".group")!;
  const button = chip.querySelector("button")!;
  button.click();
  expect(removed).toEqual(["a1"]);
  expect(openImage).not.toHaveBeenCalled();
});

test("a non-image attachment has no button role", () => {
  const { host } = mount();
  const chip = [...host.querySelectorAll(".group")].find((el) => el.textContent?.includes("notes.ts"))!;
  expect(chip.querySelector("img")).toBeNull();
  expect(chip.querySelector('[role="button"]')).toBeNull();
});
