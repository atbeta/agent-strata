// One-off generator for the extension icons (kept so the PNGs are reproducible).
import { Resvg } from "@resvg/resvg-js";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";

const out = join(import.meta.dir, "icons");
mkdirSync(out, { recursive: true });
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#3b82f6"/><stop offset="1" stop-color="#1d4ed8"/></linearGradient></defs>
  <rect x="4" y="4" width="120" height="120" rx="28" fill="url(#g)"/>
  <circle cx="64" cy="64" r="36" fill="none" stroke="#fff" stroke-width="9"/>
  <ellipse cx="64" cy="64" rx="16" ry="36" fill="none" stroke="#fff" stroke-width="8"/>
  <path d="M30 52h68M30 76h68" fill="none" stroke="#fff" stroke-width="8" stroke-linecap="round"/>
</svg>`;
for (const size of [16, 32, 48, 128]) {
  const png = new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng();
  writeFileSync(join(out, `icon-${size}.png`), png);
}
console.log("icons written");
