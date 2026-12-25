# Agent Strata branding

## Concept

**重叠 / Overlap — Slate Metal.** Two satin metal frames share a small jade
square on a graphite tile.

- The 896-unit tile sits 64 units inside the 1024 canvas. Its corner radius
  stays at 208. A radial gradient from `#4B5664` through `#242B35` to `#12161C`
  lights the upper left, with a 3-unit rim around the tile.
- Both frames use the same 320-unit square with a 192-unit opening. The outer
  corners have a radius of 24 and the inner corners a radius of 10. The frames
  sit 144 units apart on each axis. The entire mark scales 1.12× about the
  centre, preserving the original margins and weight.
- The silver front frame and steel back frame have separate gradients so the
  back frame stays distinct against the darker tile. A 3-unit bevel reverses
  direction at the inner edge. Both frames cast a short shadow (`dy="12"`,
  `stdDeviation="13"`, 48% opacity).
- The overlap spans 176 units on each axis. The front frame leaves 112 units
  visible inside its opening. The jade extends under the front frame to avoid
  seams and brightens toward its exposed lower-left corner.

### Small sizes

Check the frames and the green overlap at 16px and 32px on light and dark
surfaces. The broad faces of the two frames carry the contrast at those sizes.
The bevel and tile rim can disappear at small sizes without affecting the mark.

Earlier taskbar tests found that a white sheen across the top of the tile can
read as a bright horizontal line. The radial gradient supplies the light here.
Keep shadows short too, since a wide shadow can double the edges at 16px.

The earlier **Interlock** mark (pearl/ice/brand blue on a transparent field) and
the **Jade strata** mark are both gone, and so is any single-colour
`strata-mark.svg` — nothing referenced it, and tinting a mark this faceted does
not preserve it. The caption bar uses the full-colour window icon instead.

## Sources

- `icon-source.svg` — the artwork itself, viewBox 1024×1024.
- `icon-source.png` — a 1024px rasterisation of the same, regenerated alongside
  the bundled sizes.
- `icon-source-windows.svg` — the artwork scaled to bleed, for Windows. It is
  generated, not drawn; see [Windows](#windows).

## Windows

Windows draws an `.ico` tile edge to edge — it adds no padding of its own — so
an icon that keeps a margin inside its canvas reads smaller than every other
app in the same taskbar. The plate here is inset 64 on every side, and that
inset is the Apple icon grid: it belongs to the macOS `.icns` and nowhere else.
Measured on the `.ico` that shipped, the plate covered 87.5% of the tile at 16px,
32px, 48px and 256px; Lector's, LM Studio's and MiniMax Code's all cover 100%.
That missing 12.5% is the whole of "the icon looks a bit small".

Windows therefore gets the same artwork scaled by `1024/896` about the canvas
centre, so the plate bleeds to the edge while the composition inside it stays
exactly as designed. The scale applies equally to the frames, rim and shadows. The
corner radius lands at 23.2% of the side, next to Lector's 22.5%.

`icon-source-windows.svg` is that scaled artwork. It is **generated, not
drawn** — edit `icon-source.svg` and re-run the script rather than editing it,
or the two will drift apart silently.

## Regenerating

### Full icon set

From the repository root, generate the platform sets with the Tauri CLI.
The macOS script then renders the 1024px master and bundled sizes, builds
the ICNS and Windows ICO, and copies the SVG into the UI.

```sh
icons=apps/desktop/src-tauri/icons
bunx @tauri-apps/cli icon "$icons/icon-source.svg" -o "$icons"
bash scripts/generate-icons.sh
rsvg-convert -w 512 -h 512 "$icons/icon-source.svg" -o apps/desktop/ui/public/favicon.png
```

The last command preserves the 512px PNG fallback used by the UI. The shell
script requires Bun, `rsvg-convert` and `iconutil`. On other platforms, copy
`icon-source.svg` to `apps/desktop/ui/public/favicon.svg` and use the next
command to replace the generic ICO written by the Tauri CLI.

### The Windows icon

```sh
bun run icons:windows
```

That renders `icon-source-windows.svg` from `icon-source.svg` and writes
`icon.ico` with the sizes Windows asks for — 16, 20, 24, 32, 40, 48, 64, 96,
128 and 256. 20, 40, 96 and 128 are the ones a 125%, 150% or 200% display asks
for that the Tauri CLI's set does not carry. Every size is rendered straight
from the vector, so nothing is resampled, and the entries are PNG-compressed:
the same form the Tauri CLI writes, so nothing downstream learns a new shape.

The script also **measures** what it produced — it reports how much of each
tile the artwork covers, and fails if the plate stops reaching the edge. "The
icon looks small" is exactly the kind of complaint that a wrong assumption
survives, so the one thing this script assumes is checked rather than trusted.

Whichever path runs, the five files named in `tauri.conf.json` → `bundle.icon`
must exist afterwards.

### Changing the icon while `tauri dev` is running

`tauri-cli` watches the icons directory and relaunches on every change, but the
relaunch is not a rebuild. `tauri-build` declares `rerun-if-changed` for
`tauri.conf.json` only, never for the icon files, so cargo reports `Finished in
0.2s`, relinks nothing, and hands back the same binary with the old resource
still inside it.

Nudge the file it does watch, then let tauri-cli rebuild:

```sh
touch src-tauri/tauri.conf.json
```

Check `target/debug/agent-strata-desktop.exe`'s mtime afterwards — if it did not
move, the build script was skipped and `cargo clean -p agent-strata-desktop`
is the next step.

## Updating the installed app

The bundle icons are embedded into `Agent Strata.app` at build time
(`src-tauri/tauri.conf.json` → `bundle.icon`). An already-installed copy keeps
its old icon — including the icon the shell serves to the window caption bar,
which comes from `apps/desktop/ui/public/favicon.svg`. Updating either means
rebuilding and reinstalling the app; replacing files inside
`/Applications/Agent Strata.app` by hand is not supported.
