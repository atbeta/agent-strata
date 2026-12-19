// One-off generator for the extension icons (kept so the PNGs are reproducible).
// A crisp "Tab Handoff" mark on a Strata-indigo rounded tile: a minimalist
// page card with a clean top-right handoff arrow in Strata's emerald accent,
// tuned with generous breathing room so every stroke stays sharp at 16px/32px.
import { Resvg } from "@resvg/resvg-js";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";

const out = join(import.meta.dir, "icons");
mkdirSync(out, { recursive: true });

const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 128 128">
  <defs>
    <linearGradient id="bg" x1="0.18" y1="0" x2="0.82" y2="1">
      <stop offset="0" stop-color="#4e74df"/>
      <stop offset="1" stop-color="#2846a3"/>
    </linearGradient>
    <linearGradient id="sheen" x1="0" y1="0" x2="0" y2="1">
      <stop offset="0" stop-color="#ffffff" stop-opacity="0.20"/>
      <stop offset="0.5" stop-color="#ffffff" stop-opacity="0"/>
    </linearGradient>
    <linearGradient id="arrow" x1="0" y1="1" x2="1" y2="0">
      <stop offset="0" stop-color="#6ee7b7"/>
      <stop offset="1" stop-color="#a7f3d0"/>
    </linearGradient>
  </defs>
  <rect x="4" y="4" width="120" height="120" rx="28" fill="url(#bg)"/>
  <rect x="4" y="4" width="120" height="120" rx="28" fill="url(#sheen)"/>
  <rect x="5.5" y="5.5" width="117" height="117" rx="26.5" fill="none" stroke="#ffffff" stroke-opacity="0.22" stroke-width="2.5"/>

  <!-- Subtle frosted page body inside the frame -->
  <rect x="30" y="34" width="64" height="64" rx="11" fill="#ffffff" fill-opacity="0.14"/>

  <!-- Crisp open window frame with generous gap around the handoff arrow -->
  <path
    d="M54 34H40a10 10 0 0 0-10 10v44a10 10 0 0 0 10 10h44a10 10 0 0 0 10-10V74"
    fill="none"
    stroke="#ffffff"
    stroke-width="9.5"
    stroke-linecap="round"
    stroke-linejoin="round"
  />

  <!-- Handoff arrow floating cleanly in the top-right quadrant -->
  <path
    d="M62 66L96 32"
    fill="none"
    stroke="url(#arrow)"
    stroke-width="10"
    stroke-linecap="round"
  />
  <path
    d="M72 32h24v24"
    fill="none"
    stroke="url(#arrow)"
    stroke-width="10"
    stroke-linecap="round"
    stroke-linejoin="round"
  />
</svg>`;

for (const size of [16, 32, 48, 128]) {
  const png = new Resvg(svg, { fitTo: { mode: "width", value: size } }).render().asPng();
  writeFileSync(join(out, `icon-${size}.png`), png);
}
console.log("icons written");
