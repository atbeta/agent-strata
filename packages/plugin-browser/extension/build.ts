// Build the MV3 extension into extension/dist.
//
// This is a separate artifact from the sidecar: the service import graph
// never pulls this directory in, and Chrome loads the unpacked dist folder
// (or a zip it is packaged into). Run from the repo root:
//   bun run packages/plugin-browser/extension/build.ts
// or via `bun run extension`.

import { join } from "node:path";
import { mkdirSync, copyFileSync, existsSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { deflateRawSync } from "node:zlib";

const root = import.meta.dir;
const dist = join(root, "dist");
rmSync(dist, { recursive: true, force: true });
mkdirSync(join(dist, "icons"), { recursive: true });

const result = await Bun.build({
  entrypoints: [join(root, "src/background.ts"), join(root, "src/popup.ts"), join(root, "src/offscreen.ts")],
  outdir: dist,
  target: "browser",
  format: "esm",
  minify: false,
  sourcemap: "none",
  naming: "[name].js",
});
if (!result.success) {
  for (const log of result.logs) console.error(log);
  process.exit(1);
}

for (const file of ["manifest.json", "popup.html", "offscreen.html", "ui.css", "INSTALL.txt"]) {
  copyFileSync(join(root, file), join(dist, file));
}
const icons = join(root, "icons");
if (!existsSync(icons)) {
  console.error("extension/icons is missing — run packages/plugin-browser/extension/make-icons.ts first");
  process.exit(1);
}
for (const name of ["icon-16.png", "icon-32.png", "icon-48.png", "icon-128.png"]) {
  copyFileSync(join(icons, name), join(dist, "icons", name));
}

// Optional: the Chrome Web Store item's public key.
//
// A development/unpacked extension ID is derived from its absolute path. After
// the store item exists, open its Package tab, click "View public key", paste
// the base64 line (between the BEGIN/END markers, newlines removed) into
// extension/store-key.txt and rebuild. The manifest "key" field then pins the
// same ID for the unpacked copy, so Chrome treats it as the store extension
// and an existing pairing keeps working. Before the item exists the file is
// absent and the build is a plain store zip.
const keyFile = join(root, "store-key.txt");
if (existsSync(keyFile)) {
  const key = readFileSync(keyFile, "utf8").replace(/-----BEGIN PUBLIC KEY-----|-----END PUBLIC KEY-----|\s+/g, "");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(key)) {
    console.error("extension/store-key.txt is not a base64 public key");
    process.exit(1);
  }
  const manifestPath = join(dist, "manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8")) as Record<string, unknown>;
  manifest.key = key;
  writeFileSync(manifestPath, `${JSON.stringify(manifest, null, 2)}\n`);
}

// ---------------------------------------------------------------------------
// Zip for the Chrome Web Store upload (files at the archive root, no folder).
// Written with node:zlib so the build does not need a system zip binary.
// ---------------------------------------------------------------------------

function crc32(data: Uint8Array): number {
  let crc = 0xffffffff;
  for (const byte of data) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function collectFiles(dir: string, prefix = ""): { name: string; data: Uint8Array }[] {
  const out: { name: string; data: Uint8Array }[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...collectFiles(join(dir, entry.name), rel));
    else out.push({ name: rel, data: readFileSync(join(dir, entry.name)) });
  }
  return out;
}

function makeZip(files: { name: string; data: Uint8Array }[]): Buffer {
  const chunks: Buffer[] = [];
  const central: Buffer[] = [];
  let offset = 0;
  // A fixed DOS timestamp keeps the archive reproducible.
  const dosTime = 0;
  const dosDate = ((2026 - 1980) << 9) | (1 << 5) | 1;
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const data = Buffer.from(file.data);
    const compressed = deflateRawSync(data);
    const crc = crc32(data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);
    local.writeUInt16LE(0, 6);
    local.writeUInt16LE(8, 8);
    local.writeUInt16LE(dosTime, 10);
    local.writeUInt16LE(dosDate, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(compressed.length, 18);
    local.writeUInt32LE(data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    chunks.push(local, name, compressed);

    const entry = Buffer.alloc(46);
    entry.writeUInt32LE(0x02014b50, 0);
    entry.writeUInt16LE(20, 4);
    entry.writeUInt16LE(20, 6);
    entry.writeUInt16LE(0, 8);
    entry.writeUInt16LE(8, 10);
    entry.writeUInt16LE(dosTime, 12);
    entry.writeUInt16LE(dosDate, 14);
    entry.writeUInt32LE(crc, 16);
    entry.writeUInt32LE(compressed.length, 20);
    entry.writeUInt32LE(data.length, 24);
    entry.writeUInt16LE(name.length, 28);
    entry.writeUInt16LE(0, 30);
    entry.writeUInt16LE(0, 32);
    entry.writeUInt16LE(0, 34);
    entry.writeUInt16LE(0, 36);
    entry.writeUInt32LE(0, 38);
    entry.writeUInt32LE(offset, 42);
    central.push(entry, name);
    offset += local.length + name.length + compressed.length;
  }
  const centralSize = central.reduce((total, chunk) => total + chunk.length, 0);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(0, 4);
  end.writeUInt16LE(0, 6);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(centralSize, 12);
  end.writeUInt32LE(offset, 16);
  end.writeUInt16LE(0, 20);
  return Buffer.concat([...chunks, ...central, end]);
}

const manifest = JSON.parse(readFileSync(join(dist, "manifest.json"), "utf8")) as {
  version: string;
  key?: string;
};
const zipPath = join(root, `strata-extension-${manifest.version}.zip`);

// Chrome Web Store rejects a manifest that contains "key". The key's only job
// is to make the unpacked dist/ copy use the store item's ID; the store item
// already has that public key on its own Package tab. So the upload zip must
// carry the same files with the key removed, while dist/ keeps it.
const uploadManifest = { ...manifest };
delete uploadManifest.key;
const uploadFiles = collectFiles(dist).map((file) =>
  file.name === "manifest.json"
    ? { ...file, data: Buffer.from(`${JSON.stringify(uploadManifest, null, 2)}\n`) }
    : file,
);
writeFileSync(zipPath, makeZip(uploadFiles));
console.log(`extension built: ${dist}`);
console.log(`store upload zip (manifest key stripped): ${zipPath}`);
