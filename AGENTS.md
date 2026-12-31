# Agent notes

## Checks
- `bun run typecheck` (root): every package, the desktop UI, and `apps/desktop/ui/bench`.
- `bun run lint` (root): oxlint (`--deny-warnings`, including `no-empty` and production `typescript/no-explicit-any`), `scripts/check-boundaries.ts`, and `scripts/check-file-budget.ts` (1,000 LOC default cap with shrinking baseline allowlist). Warnings fail the run.
- `bun run audit` (root): `bun audit` for the single workspace install (`apps/desktop/ui` is a workspace member; the root lockfile covers it); critical/high advisories fail unless a dated exception with a reason is listed in `scripts/audit.ts`.
- `bun test packages`: all package tests.
- `bun run test:ui`: desktop UI tests — `bun test` for pure logic (includes `apps/desktop/ui/bench/metrics.test.ts`), then `vitest run` for component mounts.
  - DOM tests: `bun:test` has no DOM. `src/dom-env.ts` sets up jsdom — it must be the test file's FIRST import (`dompurify` binds `window` at module load). Not a global preload: `typeof document === "undefined"` guards elsewhere must keep their branch. happy-dom is not a substitute — DOMPurify silently stops sanitising under it.
  - Component tests: `bun test` cannot compile Solid JSX (the tsconfig keeps `"jsx": "preserve"`, bun has no solid transform), so `*.vtest.tsx` files mount components via vitest + vite-plugin-solid + jsdom (`vitest.config.ts`). The `.vtest.` suffix keeps them out of `bun test`'s `.test.` glob. Mount a component there when a bug could only surface at render time.
- `cargo test --locked` in `apps/desktop/src-tauri`: Tauri shell tests. Push and pull request run these; a release runs the check job only, so a shell-test failure does not skip the installers.

## Dev loop (`tauri dev`)
- Two hot paths, two rules. `apps/desktop/ui/src/**` updates through vite HMR while the dev server runs. `packages/service/**` does not: the shell spawns the service as its own `bun` process without `--watch` (`apps/desktop/src-tauri/src/main.rs`), so a change there needs a dev restart to take effect. The sidecar binary is not what dev runs — the binary is for the packaged build only.
- `bun run sidecar` writes into `apps/desktop/src-tauri/binaries/`, and `tauri dev` watches the whole `src-tauri` directory. Rebuilding the sidecar while dev runs therefore triggers a needless Rust rebuild and a window restart. Run it before starting dev, never during.
- Editing anything under `apps/desktop/src-tauri/src/` makes `tauri dev` rebuild and relaunch the shell, so the window, the service and the embedded opencode all restart together. A loop of `---- agent-strata shell starting ----` in `service.log` is that, not a crash.
- The shell reaps whatever holds port 7700 before it starts, then reports `port 7700 is in use by another program` when the old service has not let go yet. That message during a relaunch is the cleanup talking, not the new instance failing.

## Settings sections (`apps/desktop/ui/src/settings-sections.ts`)
- A section's `id` is not its meaning: `notifications` is labelled 「会话与通知」/「Sessions & notifications」 and hosts the 「会话」 group (thinking toggle, notify switches) plus `SoundSettings`. Judge where a setting belongs by the label and what the section actually contains, never by the id or the icon. The worktree-folder setting lives inside the `worktree` plugin's Settings tab (`plugin-settings-registry.tsx`).

## Package boundaries
- Import workspace packages by name (`@agent-strata/*`), never by path. A specifier containing `packages/` fails `no-restricted-imports`; a relative hop into another package's directory fails `scripts/check-boundaries.ts` (runs inside `bun run lint`).
- Each package's `package.json` `exports` map is the whole reachable surface. To expose a module outside `src/index.ts`, add a subpath there (see `@agent-strata/service`'s `./prompt-parts`); deep imports not listed fail resolution.
- `@agent-strata/*` imports must be declared in the importer's `package.json`; the boundary check verifies both the declaration and the exports-map entry.

## Desktop UI organization (`apps/desktop/ui/src`)
- New or refactored UI modules belong in domain subfolders (`src/api/`, `src/composer/`, `src/components/ui/`, or feature subfolders) with thin root barrels where needed to preserve imports. Do not do a mass rename/move of existing root files in one PR.
- Do not refactor `src/transcript.tsx` without before/after Playwright WebKit transcript bench numbers (`cd apps/desktop/ui && bun run bench --engines webkit`).
- Prefer behavioral component tests (`*.vtest.tsx` via Vitest) or pure-logic unit tests over `readFileSync` source-text substring assertions. Keep `readFileSync` tests only for genuine static engineering invariants (e.g., icon stroke weights, bundle fonts, brand naming).

## Chrome browser extension (`packages/plugin-browser/extension`)
- `bun run extension` builds `extension/dist/` (gitignored; its manifest gets `key` from `extension/store-key.txt` when that exists) and the Chrome Web Store upload zip `extension/strata-extension-<version>.zip` (gitignored; the zip's manifest never has `key` because the Web Store rejects it). `build.rs` runs the same build before compiling the shell, which embeds every dist file (`chrome_extension.rs`) and writes it to `<dataDir>/chrome-extension` for Chrome's Load unpacked; `chrome://extensions` → Reload after it changes. There is no hot reload for the extension.
- `bun run test:browser-e2e` launches a Chrome for Testing (Playwright cache or `CHROME_PATH`; branded Chrome ignores `--load-extension`) and drives the real tools against a local site. It is not part of `bun test packages`; run it when changing `extension/src`, the bridge, or the page scripts. CI also runs it in `ci.yml`'s `browser-e2e` job on push/PR with a pinned Chrome for Testing (skipped on release `only_check`); `ci.yml`'s UI step runs `bun run test` (`bun test && vitest run`) so `.vtest.tsx` component mounts gate merges too.
- First release ships the extension only through the bundled unpacked install (developer mode); the Chrome Web Store submission is postponed. `docs/chrome-extension-release.md` keeps the store materials for later; the privacy policy is `docs/chrome-extension-privacy-policy.md`. Set `CHROME_EXTENSION_STORE_URL` in `apps/desktop/ui/src/browser-api.ts` only after a store item is actually published.

## Transcript bench (`apps/desktop/ui/bench`)
Replays a reader's journeys (cold open, scroll up, wheel, outline jump, session switches) in Playwright WebKit and Chromium against an isolated service + Vite on random ports (temp HOME and DB, never `~/.agent-strata`).
- `cd apps/desktop/ui && bun run bench` — deterministic synthetic fixtures (1,600-turn `long`, 38 heavy turns, 4 small, 30-turn `giant` with two 200-message turns), 3 reps, flows A/B/C.
- `--flows D` — running long session: latest-turn assistant partials every 50ms while following the tail and scrolling old content; continuous steps end with the gesture, not quiet settle.
- `--flows E` — hundred-message turns: scroll into one from below, jump straight onto another, revisit the first (markdown-cache territory). Real stores need `--giant <id> --giant-turns <turnId>,<turnId>`.
- `--flows F` — entrance correctness: a turn arrives live (must play rise-in), grows past a segment boundary (continuation rows must not), then scrolls away and back (remount replay is informational).
- `--flows Z` — zoom: two panes are already open; maximising one must leave a single section per pane (the maximised transcript is the same mount, not a second copy).
- `--flows S` — a ~9KB markdown reply (prose, lists, code, tables) streams into the followed tail at 64 chars / 50ms, then finishes: what markdown parsing costs per frame.
- `--engines webkit --reps 5 --flows C`, `--compare bench/results/<baseline>.json`, `--headed`, `--dev` (Vite dev server instead of the default production build; dev-mode Solid and HMR wrappers distort costs).
- `bun run bench/profile.ts [--flows A,B]`: Chromium JS CPU profile per step (self/inclusive top functions + .cpuprofile files) to find what to change; judge the change with the bench in WebKit.
- Real store: `--db ~/.agent-strata/events.db --long <id> --heavy <id> --small <id>,<id>,<id>` (copied with `VACUUM INTO`, read-only).
- Exit code 1 means a correctness check failed (wrong landing, stale/blank frames, page errors). Everything else is a quality metric to read against a baseline.
- WebKit is what ships (Tauri/WKWebView on macOS); judge performance changes there first. Measure before and after every transcript performance change, one variable at a time.
- Chromium dies on the long session's cold open — the 1,600-turn view is ~13MB of JSON that lands as one ~800k-pixel tree, and the renderer goes with it (`Target page, context or browser has been closed`). It happens on an unmodified checkout too, and it hits the first Chromium flow of a run, so a Chromium failure is a machine, not a change: judge in WebKit and say so rather than chasing it.
- A cold open that never gets its full view leaves the tail preview standing, and the outline rail never appears — the jump step then waits 30s for a locator that will not come. That is what an aborted Chromium flow looks like from the outside.
- Results and caches are gitignored: `bench/results/`, `bench/.cache/`.

## Icons (`apps/desktop/ui/src/icons.tsx`)
- New or replaced glyphs come from Lucide (`lucide-static`) verbatim: `<Glyph box="0 0 24 24" weight="2.25">`, upstream elements unchanged. Don't hand-draw or re-fit; that is how the old marks ended up mismatched in size and weight.
- Exceptions on purpose: brand marks (`mcp`, `opencode`), Tabler `layout`, the small filled media marks (`stop`, `play`, `pause`), `target`, and hand-drawn primitives identical to Lucide's (chevrons, arrows, `plus`, `x`, `check`).
- Judge a change at real size (12–16px) in WebKit against its neighbours; matching bounding boxes is not enough — compare ink and centroid.
