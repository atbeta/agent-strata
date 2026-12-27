# agent-strata

Cross-backend agent session layer: one canonical event format (CASF v0) that OpenCode (HTTP/SSE) and any ACP agent (stdio) map into, an event store, a pure projector, and a policy engine. The desktop app is a reader over that layer, not a client for one backend. All modules are independently testable with no network or LLM access. `packages/` holds the core libraries; `apps/` holds the UIs.

## Data model

- **The store is a rebuildable cache for imported sessions.** Events an adapter can reproduce from the backend's own record (session metadata, turns, tool calls and results, file changes) are replaced wholesale when that adapter's mapping version changes (`OPENCODE_MAPPER_VERSION`), or on `POST /sessions/:id/rebuild`.
- **Facts only strata saw are kept across rebuilds**: permission requests and decisions, questions and answers, status changes.
- **Streaming snapshots are never stored.** A message still being written lives in the service's memory and reaches readers over `/stream`; the completed message is what the log keeps.
- **Live workspace state is not part of the record.** `GET /sessions/:id/opencode/<path>` and `GET /connections/:id/opencode/<path>` read through to an allow-listed set of OpenCode endpoints (files, find, commands, agents, skills, VCS, LSP/MCP/formatter status, paths); the session form uses the session's workspace as the directory. Nothing read this way is stored.
- **Adapters own their backends' quirks.** Diffs, tool names and argument shapes are mapped in the adapter; the projector reads only CASF.
- `bun run scripts/check-store.ts` reports whether a store holds these invariants.

## Packages

| Package | Purpose |
| --- | --- |
| `@agent-strata/api` | Shared HTTP request/response contracts between the service and desktop UI |
| `@agent-strata/schema` | CASF v0 event schemas (zod), `parseEvent`/`makeEvent`, `redact` |
| `@agent-strata/store` | Append-only `bun:sqlite` event store with FTS5 search and subscriptions |
| `@agent-strata/projector` | Pure projections from events to `SessionView` + cross-session `aggregate` |
| `@agent-strata/policy` | Permission policy engine (rules, glob/regex conditions, shell segmentation) |
| `@agent-strata/adapter-acp` | ACP (ndjson subprocess) adapter: `AcpRecorder` + `connectAcpAgent` |
| `@agent-strata/core` | Event-log consumers: `exportEvents` (CASF JSONL + redaction), `compareSessions` (per-turn two-agent diff) |
| `@agent-strata/adapter-opencode` | OpenCode v1/v2 event-stream adapter: `OpencodeMapper` + `connectOpencode` |
| `@agent-strata/service` | Local HTTP/SSE service over the layer: sessions/views/events query, compare, CASF export, a one-way handoff (`POST /sessions/:id/handoff`) that opens the briefing as a new session on a chosen connected backend, including the current one, live `/stream`, `/connect` for OpenCode (`baseUrl`) and ACP agents (`backend: "acp"`, `command`, `args`) — the desktop UI's backend |

## Apps

`apps/desktop` — Tauri shell (v2 scaffold): spawns the strata service as a sidecar (and optionally an embedded `opencode serve` when `STRATA_OPENCODE_EMBED=1`), renders `ui/` (Vite + Solid): live fleet dashboard with FTS search, session detail timeline + replay scrubber, compare view, and a policy editor backed by `GET/PUT/DELETE /policy` + `POST /policy/test`. In an OpenCode session the composer completes workspace files with `@`, runs the backend's commands and the app's own session commands (`/compact`, `/undo`, `/share`, …) with `/`, takes pasted, dropped or picked images and PDFs (up to 5 MB each, 10 per prompt), and Tab switches the primary agent; ACP sessions send text. `bun run scripts/probe-composer.ts` sends the same parts through a running strata and OpenCode. See [Desktop app](#desktop-app) for the sidecar build step the shell requires.

### OpenCode event streams

`connectOpencode` waits for the event stream to attach within `connectTimeoutMs` (10 seconds by default). For v1, the [stream reader](packages/adapter-opencode/src/stream.ts) prefers `/global/event` across projects. If unavailable, it falls back to `/event`, follows individual directories and keeps retrying the global stream. The [v2 client](packages/adapter-opencode/src/v2-client.ts) uses the v2 event subscription and normalizes incoming frames for the same reader. Call `stop()` to close the connection.

A message arriving before `session.created` records a placeholder `session.started`. The later creation event supplies the directory, title and parent. During [session import](packages/adapter-opencode/src/import.ts), a fresh metadata read can update the archive flag or title without advancing the transcript revision past the messages already fetched. The [v1 sync tests](packages/adapter-opencode/test/v1-update.test.ts) exercise delayed reads, rebuilds and reconnects. Run `bun run scripts/probe-stream.ts` to check streaming against a running OpenCode and Strata.

## Connecting an ACP agent

Any agent that speaks ACP over stdio can be a backend:

```sh
curl -X POST http://127.0.0.1:7700/connect -H 'content-type: application/json' \
  -d '{"backend":"acp","command":"opencode","args":["acp"],"cwd":"/path/to/project"}'
```

v0 ACP limitations: sessions live as long as the agent process (no `session/load`), so a session from an earlier run is read-only; there are no model or agent pickers; replies appear when each step finishes rather than streaming.

## Security model

The policy engine performs advisory static analysis of commands — it is not a sandbox. Constructs it cannot analyze safely are downgraded to `ask`; real enforcement requires a sandboxed execution layer (future work). The HTTP API listens on the loopback address only and refuses any request whose Host is not `127.0.0.1`/`localhost` (a DNS-rebound page) or that another site's page made the browser send; only the desktop shell's origins can read its responses cross-origin. Extension reads (`/…/opencode/<path>`) reach files on this machine, so on top of that they are GET-only and allow-listed.

Web mode (`STRATA_WEB=1`, see [Web UI](#web-ui)) is the other door, and it is off unless asked for. It serves the built UI on the same origin as the API and accepts the host a reverse proxy forwards. A page from another site is still refused. `STRATA_WEB_PASSWORD` puts a session cookie in front of the API; without it, anyone who can open the host can drive agents.

On top of that, the desktop generates a **capability token** per launch (`STRATA_API_TOKEN`) and the service asks for it on every request but the health check: `Authorization: Bearer <token>` or `X-Strata-Token: <token>`, and `?token=` for the two requests a browser cannot put a header on (the event stream and the terminal socket). The loopback Host/Origin rules still apply on top of it. A service started by hand runs without a token and asks for nothing; the desktop always sets one.

The embedded OpenCode's basic-auth password is **not** stored in `connections.json` — that file keeps a reference (`credentials: "opencode-status"`) to the status file the shell writes it to instead. The files that hold a secret (`connections.json`, `opencode-status.json`, `desktop.json`, `policy.json`, `api-token`) are written with mode `0600`; `bun run scripts/check-secrets-perms.ts` reports the modes of the ones that are present.

### Permissions

The saved default is the posture for every session (`policy.json`, edited from Settings):

- **ask** — a call nobody wrote a rule for asks, including a shell construct the engine cannot analyse and a write through a redirect;
- **allow** — that same call is allowed, and the engine floor is lifted with it. This is saved and still in force after a restart, including while you are not at the keyboard;
- **deny** — that same call is denied. A session cannot open this.

A rule you wrote still wins in every posture. One that says `deny` denies, and one that says `ask` asks. A few tools declare an ask floor of their own (running script in a page); that floor also survives ask and allow until a rule allows that tool by name.

The shield in a session's composer is the temporary form of **allow**, and only while the saved posture is still ask (`GET/PUT/DELETE /sessions/:id/policy`, body `{ "mode": "auto" | "inherit" }`). It is not persisted and does not survive a service restart. It does not appear when the saved posture is already allow, and it does not appear for deny, because it cannot invert one. `autoAccept` only moves the fallback: rules are untouched, and a deny default is returned as itself.

Answering a permission card with **always** is narrower. For a tool the backend asked about, it is that backend's memory of one permission and pattern for the session. For a tool this service asked about, it writes an explicit allow rule for that tool into the shared policy, which is what makes the next call stop asking and what beats an ask floor.

## Run

```sh
bun install
bun test          # all package tests
bun run test:ui   # desktop UI tests
bun run typecheck # tsc --noEmit per package and the desktop UI
(cd apps/desktop/src-tauri && cargo test --locked)

# strata service (local API for UIs)
# STRATA_POLICY persists the live permission policy (default ~/.agent-strata/policy.json)
# STRATA_OPENCODE_URL auto-connects a backend on boot, retrying until it is up
#   (the Tauri shell sets this to its spawned `opencode serve` in embed mode);
#   otherwise attach later via POST /connect or the fleet "backends" panel
# STRATA_API_TOKEN makes the API ask for a capability token on every request
#   but the health check; the desktop sets one per launch
# STRATA_WEB=1 serves the built UI and accepts a public host (see Web UI)
# STRATA_WEB_PASSWORD asks the browser to sign in before it can call the API
STRATA_DB=~/.agent-strata/events.db STRATA_PORT=7700 bun run packages/service/src/index.ts

# desktop UI dev (proxies /api -> service) — in its own terminal
bun run --cwd apps/desktop/ui dev
```

On Windows, `STRATA_DB=~/.agent-strata/events.db` is POSIX syntax and `cmd.exe`
will not understand it. Use the platform's own syntax, or just run the service
with its defaults:

```powershell
$env:STRATA_DB="$HOME\.agent-strata\events.db"; $env:STRATA_PORT=7700
bun run packages/service/src/index.ts
```

## Web UI

One process serves the built page and the API, so a reverse proxy has a single upstream. The page and the API are the same origin: the browser calls `/api/...`, and the service strips that prefix. The desktop shell does not use this path.

```sh
# builds apps/desktop/ui, then listens on 127.0.0.1:7700
STRATA_WEB_PASSWORD='a long passphrase' bun run web

# the same thing in a container. the port is published on loopback;
# put the proxy in front of 127.0.0.1:7700 and name the public host.
STRATA_WEB_PASSWORD='a long passphrase' STRATA_WEB_HOSTS=hz.example \
  docker compose up -d --build
```

`bun run web --no-build` skips the UI build when `apps/desktop/ui/dist` is already current.

| Variable | Meaning |
| --- | --- |
| `STRATA_WEB` | `1` turns web mode on. `bun run web` and the image set it. |
| `STRATA_WEB_PASSWORD` | Optional. When set, the API requires a session cookie from `POST /auth/login`. Health, the login page and its assets stay open. Eight failures from one address pause that address for ten minutes. |
| `STRATA_WEB_HOSTS` | Optional comma-separated hostnames. When set, any other Host is refused. Leave it empty only behind a proxy that already routes by name. |
| `STRATA_HOST` | Bind address. The default is `127.0.0.1`. The image sets `0.0.0.0` so the published port works. |
| `STRATA_UI_DIR` | The built UI. Defaults to `apps/desktop/ui/dist`. |
| `STRATA_OPENCODE_URL` | An OpenCode to attach on boot. The container does not run OpenCode itself. |

The browser sign-in is a password form. The cookie is HttpOnly and lasts fourteen days; signing out is on the About page. A capability token (`STRATA_API_TOKEN`) still works beside the password, which is how a script gets in without the form. With neither set, web mode logs a warning and serves whoever can reach the port.

Data lives in `STRATA_DB` (the image uses `/data`, a volume). Restarting the container keeps the database and drops the session secret, so browsers sign in again.

## Desktop app

The Tauri shell spawns the service as a **sidecar**, so the binary has to exist
before `tauri dev` or `tauri build` is useful — otherwise the window opens and
then the app dies trying to spawn a file that was never compiled. Build it once
per checkout (and again after touching `packages/service`):

```sh
bun run sidecar        # compiles packages/service into src-tauri/binaries/
bun run sidecar:force  # rebuild even if the binary looks current
```

Then run the shell from the repo root:

```sh
bun run sidecar
bun run --cwd apps/desktop/ui dev     # optional: only for UI-only iteration in a browser
bun x tauri dev --config apps/desktop/src-tauri/tauri.conf.json
```

(`bun x tauri` uses the CLI pinned in the root lockfile. `cargo tauri dev
--config apps/desktop/src-tauri/tauri.conf.json` works too when tauri-cli is
installed through cargo.)

`tauri.conf.json` already starts the Vite dev server itself
(`beforeDevCommand`), so the second command is only needed if you want the UI in
a plain browser tab. Linux additionally needs the system `webkit2gtk` packages.

## OpenCode runtime

The app does not bundle an `opencode` binary. In embed mode it resolves one in this order: the path saved in `~/.agent-strata/desktop.json` (`opencodeBin`, set from Settings), `STRATA_OPENCODE_BIN`, `PATH`, then the official installer (`~/.opencode/bin`), Homebrew and bun directories. Windows also looks for `.exe`, `.cmd`, `.bat` and `.ps1`, and runs command shims through `cmd /C` or PowerShell. The shell records the source, path, version and last check in `opencode-runtime.json`; `GET /desktop/opencode` returns that beside the process state, which is what the settings page shows. `opencode.pid` names the embedded server it started, so the next launch can reap an orphan before choosing a port instead of opening a second server. Changing the path takes effect on the next launch — the running server keeps the binary it started with. In embedded mode the runtime card can restart that server (the supervisor replaces the child on the same plan). The About page's Diagnostics group opens the shared `service.log` and copies a report with the path, version, source, mode and state; the log belongs there because it covers the shell and service as well as OpenCode. The shell, the service and the embedded OpenCode all write through one timestamped sink, so every line carries a local date and time and concurrent streams cannot split a line. `cargo test` in `apps/desktop/src-tauri` covers discovery and version reading.

## Data maintenance

The log has two kinds of rows, and they are not interchangeable. **Rebuildable** rows — session metadata, turns, tool calls and results, file changes, compaction — can be re-read from the backend and rebuilt. **Local-only** rows — permission requests and decisions, questions and answers, status changes, goals, plans — exist only because strata saw them; no import can recreate them. `EVENT_DATA_CLASS` in `@agent-strata/schema` is the single classification every consumer uses.

Settings → Maintenance shows the database file and content sizes split by that classification, checks integrity, optimizes the WAL and FTS index, vacuums on request, writes `VACUUM INTO` backups under `<db dir>/backups`, and lists hand-made `.bak` snapshots separately for cleanup. Cleaning the rebuildable cache (previewed, optionally only archived sessions older than N days) never touches the local-only rows; a session the backend still has may be imported again on the next sync. Archived sessions live in a folded section near the top of the sidebar, under Search and Overview, not in Maintenance: restoring or deleting one is a session action. Deleting an archived session removes the backend copy when a connected backend can manage it and always purges the local record; `DELETE /sessions/:id?local=1` is the explicit local-only path, and `GET /sessions/:id/data` says how many local-only facts would be lost. Paging `GET /sessions?limit=…` reports `more` so the sidebar can offer the next page instead of silently cutting the list at 200.

## Waiting and finding

A background window notifies when a session finishes, and when it stops for a permission or a question; clicking the notice brings the window back to that session. In the desktop app this goes through `tauri-plugin-notification` (the webview's `Notification` is not wired to the OS), and the capability file grants `notification:default`. Desktop notification permission is implicit: the plugin reports it as granted without a prompt, so a missing banner is a system-settings or app-identity question, not an in-app permission gate. On macOS, `tauri dev` notifications use Terminal's legacy identity, which current macOS rejects; verify banners from a packaged build, where the app's own bundle identifier is used. About → Diagnostics can send a test and open the OS notification pane. Only the transition into “needs input” counts, so a request already on screen at startup does not announce twice. The global palette searches commands, sessions and the transcript; choosing a transcript hit opens the session's own search with the same query and jumps to the first turn that can be resolved, including tool results via their call id.

## Releasing

Pushing a `v*` tag is the release. GitHub Actions first runs the original
check (typecheck, package tests, desktop UI tests), then builds the
Windows NSIS installer and the signed, notarized macOS dmg in parallel, and
attaches both to that tag's GitHub release. The tag has to be either
`v<version>` or `v<version>-branded`, matching
`apps/desktop/src-tauri/tauri.conf.json` (`v0.1.0` or `v0.1.0-branded` for
`0.1.0`). Nothing else runs this build.
A `-branded` tag builds under the `branded` environment, whose variables carry
a custom brand; without them the build is the upstream one. A `-branded` tag
on this repository is still a public GitHub release. An internal build stays
internal when its own pipeline keeps the artifacts and does not push that tag
here.

The macOS job signs the `.app` with a Developer ID, notarizes and staples it,
then builds the dmg and notarizes and staples that too (the same pipeline as
lector). It reads these secrets from the repository or the `release` /
`branded` environment: `APPLE_CERTIFICATE` (base64 of the Developer ID
Application `.p12`), `APPLE_CERTIFICATE_PASSWORD`, `APPLE_SIGNING_IDENTITY`,
`APPLE_ID`, `APPLE_PASSWORD` (an app-specific password), `APPLE_TEAM_ID`. A
missing secret fails the macOS job rather than shipping an unsigned dmg.

Setting the repository (or `release` / `branded` environment) variable
`STRATA_SKIP_MACOS` to `1` (`true`, `yes`, `on` also work) builds Windows
only: the macOS job does not run, so the Apple secrets are not needed and the
release carries just the NSIS installer. A brand that ships only the Windows
installer sets this.

```sh
git tag v0.1.0
git push origin v0.1.0
```
