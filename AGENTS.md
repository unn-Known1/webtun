# WebTun — Agent Instructions

**Repo**: `github.com/unn-Known1/webtun` — maintained by [Gaurang Patel](https://github.com/unn-Known1) (unn-Known1) — ptelgm.yt@gmail.com

**Audit status**: the 2026-09-14 audit (`CODEBASE_AUDIT_REPORT.md`, v2.0.5) is fully remediated — all 113 actionable findings landed. That file is historical input, not a backlog: do not re-file a finding that `git log` shows was already fixed, and do not implement anything in its *Intentional by design* table (those are deliberate product decisions — empty PIN, full-FS default, token in URL for WS/`img`/`iframe`, etc.).

## Entrypoints
- **Server**: `node server.js` (Express + WebSocket + node-pty); `server.js` composes auth, terminal, files, Git, and tunnels from `lib/server/` with explicit dependencies and service cleanup.
- **CLI**: `bin/webtun.js` — parses flags (`--port`, `--host`, `--pin`, `--tunnel`, `--help`, `--version`), loads `.env`, spawns `server.js`
- **Electron**: `electron/main.js` (forks `server.js` as child process, `HOST=127.0.0.1`)
- **Frontend**: `public/index.html` + `public/css/styles.css` + `public/js/*.js` (+ tiny `public/js/theme-init.js` first in `<body>` against theme flash) — vanilla, split by asset type, no bundler. xterm.js + CodeMirror loaded from CDN (all `<script defer>`).

## Commands
| Action | Command |
|--------|---------|
| Run server | `npm start` |
| Dev (nodemon) | `npm run dev` — honours `nodemon.json`, which ignores runtime state files (`.tunnels.json`/`.cmdhist.json`/`license.json`/`pending-licenses.json`) so their writes don't restart the server |
| Mint license key | `node scripts/mint-license.js --gen` (keypair) then `--plan pro|team --seats N --days N` (signs with `LICENSE_PRIVATE_KEY`) — owner use, private key stays offline |
| Stop server | `./stop.sh` |
| Setup (first time) | `./setup.sh` (installs Node ≥18, cloudflared, npm deps, optional systemd) |
| Rebuild node-pty | `npm run rebuild:pty` (manual — no install hook runs it) |
| Electron dev | `npm run electron` |
| Build Electron (Linux) | `npm run dist:linux` |
| Build Electron (Windows) | `npm run dist:win` |
| Build Electron (macOS) | `npm run dist:mac` |
| Build all platforms | `npm run dist` |

Verification commands: `npm run check` compiles server/client/test scripts and checks shared frontend declarations, named controls, and service-worker entries. `npm test` runs version checks, source checks, Node regressions, and the server import smoke. `npm run test:e2e` runs Chromium on desktop and mobile; install it once with `npx playwright install chromium`. `npm run test:all` runs both suites. Tests use temporary workspaces and a fake PTY; they never start or delete real shell sessions. Also verify a running app with `npm start` when changing bootstrap behavior.

## Config
`.env` controls: `PORT` (default 3000), `HOST`, `PIN`, `SHELL`, `WORKSPACE_ROOT` (defaults to `os.homedir()`).

Optional env vars:
- `TRUST_PROXY=true` — trust `X-Forwarded-For` from first proxy (default: loopback only)
- `WEBTUN_SHELL` — override shell on Windows (default: PowerShell; set to `/usr/bin/bash` for Git Bash)
- `ALLOWED_ORIGINS` — comma-separated extra WebSocket origins for reverse-proxy/custom hostnames (same-origin is always allowed). Without it, `ALLOWED_WS_ORIGINS` stays empty and only same-origin WS upgrades pass.
- `PREVIEW_PORTS` — comma-separated allow-list for app preview targets; unset means any port 1–65535.
- License/billing (all optional; unset means Community behavior with caps dormant):
  - `WEBTUN_LICENSE_PUBLIC_KEY` — PEM public key that switches caps on (Free: 2 tunnels / 3 devices / 200 history) and validates Pro/Team keys
  - `LICENSE_PRIVATE_KEY` — PEM private key for the Stripe webhook minter + `scripts/mint-license.js`; signer-side only, never put it on the server
  - `STRIPE_SECRET_KEY` + `STRIPE_WEBHOOK_SECRET` — enable `POST /api/billing/checkout` + webhook; without them those routes answer 501
  - `STRIPE_PRICE_PRO_MONTHLY` / `_YEARLY`, `STRIPE_PRICE_TEAM_MONTHLY` / `_YEARLY` — price ids per plan and term
- `JSON_LIMIT` note: the global JSON body limit is **2 MB**; only `POST /api/files/write` gets 12 MB (`LARGE_JSON_ROUTES` in `server.js`). Add a path there before raising the global limit.

PIN auth via `x-pin-token` header or `?token=` query param. Empty `PIN=` means no auth. Quoted values in `.env` are stripped (e.g., `PIN="secret"` works).

## Key Details
- **`scripts/rebuild-pty.js`** (manual `npm run rebuild:pty`, repo-only — not shipped in the tarball) rebuilds `node-pty` if its native binding is missing. It never downloads anything and is deliberately not a postinstall hook, so the package ships zero install scripts.
- **cloudflared on demand** (`lib/cloudflared.js`): the binary is fetched on first tunnel use only (tunnel API / `webtun --tunnel`), HTTPS-only from official Cloudflare releases, with tar-slip + HTML-page validation. `findCloudflared()` is re-exported by `server.js` for back-compat.
- **Tunnel cleanup** after server restart: `kill $(pgrep -f 'cloudflared tunnel')`
- **System stats** (`GET /api/system`) are cached 2 s server-side (`SYS_STATS_TTL_MS`); the frontend has a matching client-side memo (`fetchSystemStats()`) shared by the launchpad pulse, the header sys icon and the stats panel. Poll them through that helper, never `api('/api/system')` directly.
- **Build output**: `dist/` (AppImage, deb, dmg, exe, zip), `release/`. Git-ignored.
- **CI**: GitHub Actions builds Electron packages on `v*` tag push (Linux, macOS, Windows). A `verify` job gates every build: version/lockfile sync, `npm pack --dry-run`, `npm test` and desktop/mobile `npm run test:e2e` regressions, `npm audit --omit=dev`. Release job uploads explicit asset globs (`*.exe`, `*.AppImage`, `*.deb`, `*.dmg`, `*.zip`), fails on missing files.
- **Release checklist**: `npm version <patch|minor|major>` (bumps `package.json` **and** `package-lock.json`, commits, creates the `vX.Y.Z` tag) → `git push --follow-tags` (tag MUST have the `v` prefix or CI ignores it) → `npm publish` (manual).
- **A changelog entry describes a *release*, not a working tree**: a `### vX.Y.Z` heading in `README.md` must correspond to a real tag, or it advertises a version nobody can install. 2.0.5 was bumped and documented but never tagged or published, so its changes had to be folded into 2.1.0. Check `git describe --tags --abbrev=0` before writing a heading; skipping versions entirely is fine (`v2.0.4` → `v2.1.0`).
- **Version guard** (`verify-version.js`, `npm run version:check`): fails when `package.json`, `package-lock.json` and a `v*` tag disagree. It also runs via `prepublishOnly`, so publishing with a stale lockfile is refused rather than silently shipping a mismatched tarball.
- **npm tarball contents**: the `files` whitelist plus npm's always-included set (`package.json`, `README.md`, `LICENSE`, and the `main` entry). LICENSE/README ship **without** being listed in `files` — verify with `npm pack --dry-run` before "fixing" that. `robots.txt`/`sitemap.xml` are GitHub Pages assets for the published docs site (they reference the `github.io` URL), deliberately not part of the tarball.
- **Systemd**: `setup.sh` optionally creates `/etc/systemd/system/webtun.service`.
- **CSP** in `server.js` allows CDN scripts from `cdn.jsdelivr.net`.
- **File API** workspace root: `WORKSPACE_ROOT` env var, falls back to `os.homedir()`.
- **Commercial license** (`lib/license.js`, no new deps): offline Ed25519 keys (`wt1.payload.sig`, `signLicense`/`verifyKey`), stored as `DATA_DIR/license.json` (0600 atomic, migrated from legacy dir like its siblings). `status()` reports `{plan, seats, expiry, grace}` with a 7-day grace window; caps stay **dormant** until `WEBTUN_LICENSE_PUBLIC_KEY` is set, so unconfigured installs behave exactly as before. `requirePro` gates all SSH provisioning routes (loopback bypass — local shell already equals access — answers **402** with `{upgrade:true}`, which `api()` in `core.js` turns into a Settings → Security toast). Tunnel cap (Free 2, live entries only) sits in `POST /api/tunnel`; device cap (Free 3 / Pro 5 / Team seats) sits in the session-approve route with a loopback bypass so the owner can always approve-or-revoke back under the cap; history ceiling is per-plan via `historyMaxAllowed()` (Free 200 / Pro 1000 / Team 5000, legacy 500 when dormant — the `10-500` clamps in `server.js` + `misc.js` moved with it). Never gate the terminal itself. Stripe billing (`/api/billing/checkout`, raw-body `/api/billing/webhook` registered before the JSON parser, one-time `GET /api/billing/claim`, authed renewal queue) uses fetch + HMAC with node:crypto — no Stripe SDK. License UI lives in `public/js/security.js` (`refreshLicense()` runs on settings open, `saveLicenseKey()`/`removeLicenseKey()`/`startCheckout()`); `public/billing-success.html` claims keys after checkout.
- `public/sw.js` enables PWA installability. Versioned `webtun-v*` cache (precaches `/`, `/index.html`, `/css/styles.css`, `/vendor/*`, `/js/*.js`, `/docs.html`, `/billing-success.html`, `/manifest.json`, `/commands.js`, `/favicon.png`, `/icon.svg`, `/icon-192.png`, `/icon-512.png`, added per-entry so one missing asset can't empty the cache); client `registerSW()` toasts on `updatefound` + `skipWaiting` (no auto-reload — live terminal). Bump `CACHE` whenever `PRECACHE` changes, or the new entries never install.
- **Favicon/Icons**: `public/favicon.png` (32px), `public/icon-192.png` (192px), `public/icon-512.png` (512px), `public/icon.svg` — all generated from the same terminal SVG logo.
- **Safe localStorage** (`public/js/theme-init.js`): `safeStorage` wrapper catches errors when Edge Tracking Prevention blocks storage on Cloudflare tunnel domains. All `localStorage` calls go through this wrapper.
- **Editor drafts** (`public/js/editor-buffers.js`): autosave writes `wt-draft:<path>` 2 s after an edit; `openFileEditor()` offers to restore it when it differs from disk; `saveFile()` and an explicit discard in `closeEditor()` purge it. Do not remove any of those three without also dropping the auto-draft claim in `/docs`.
- **External-change watcher** (`public/js/editor-panel.js` → `startOpenFileWatcher()`, booted once in `core.js`): open text buffers (panel + file tabs) snapshot `mtime`/`size` from `GET /api/files/read` (which now returns `mtime`) and are re-statted every 10s (+ on refocus) via `GET /api/files/stat`. Clean buffers auto-reload (`Updated from disk`); dirty ones keep edits and raise a persistent cyan `Changed on disk` indicator (`editor-ext` / `fte-dot.ext` / `has-ext`, click-to-reload via `reloadPanelFile()` / `reloadTabFile()`), cleared by save/reload. Save refreshes the snapshot via a post-write stat so it never self-flags.
- **Crash semantics** (`server.js`): both `uncaughtException` and `unhandledRejection` log, run `cleanup()`, and `exit(1)` — an unhandled rejection deliberately no longer swallows the error and keeps running.
- **User guide** (`public/docs.html`, served at `/docs`, published to GitHub Pages from repo root — root `.nojekyll` required, do not remove): whenever you add, change, or remove a user-facing feature, update `/docs` in the same change (new section/bullet/FAQ + TOC link + `data-title` keywords). Keep it single-file, zero-dependency, offline-safe (no CDN). Keep asset paths relative and app links on `a.app-link` with `href="/"` (auto-rewritten to the repo URL on `github.io`); no other root-absolute `/…` URLs in that file or they break on Pages.

## Frontend Architecture

### UI Conventions
- **Named actions**: `public/js/actions.js` delegates `data-action`, `data-change-action`, `data-input-action`, and `data-keydown-action`. Register handlers in the owning feature script, return async work so failures reach the dispatcher, and use element IDs/classes for selection. Do not add inline handler attributes or selectors that inspect handler source. `actions.js` loads before `core.js`.
- **Editor state**: `editor-buffers.js` owns one buffer per path. `panelState` and `tab.document` are surfaces; transfer with `take()` then `open(..., buffer)`, rather than copying save/draft/disk fields. Saves capture path/content and serialize; reloads must match the buffer and edit revision. Watchers skip a saving buffer. Keep CodeMirror history/cursor in the view layer.
- **Terminal recovery**: `terminal-connection.js` owns each tab's retry policy. Successful open/manual retry reset it; auth and policy rejections stop immediately. Network failures back off with jitter, permit one fresh-session fallback, then stop until manual reconnect.
- **Fonts**: `--font-ui` = IBM Plex Sans (chrome: buttons, inputs, labels, panels), `--font` = JetBrains Mono (code/path surfaces: `.file-name`, `#path-input`, `#file-breadcrumb`, `#editor-filename`, `.tunnel-url`, `.cmd-lib-cmd`, `.cmd-hist-cmd`).
- **CDN scripts are deferred** (`<script defer>`). Don't rely on them at parse time; lazy-init (CodeMirror via `initCodeMirror()`, `marked` guarded by `typeof marked !== 'undefined'`). `ensureCodeMirrorLoaded()` guards against CDN failures with a native `<textarea>` fallback. Terminal init happens after async unlock, so xterm is available.
- **Mobile UI & Terminal Tabs Alignment**: The mobile terminal tab bar (`#tab-bar`, `.tab`, `#new-tab-btn`) maintains desktop-aligned tab chrome (rectangular rounded-top tabs, active top accent line `inset 0 2px 0 var(--accent)`, direct `#new-tab-btn` creation). Future Mobile UI updates must preserve this desktop tab styling and target hierarchy rather than compressing tabs into pill capsule tags.
- **Themes**: all built-in themes define explicit `color-scheme`. `:root`/`data-theme="tokyonight"` share the same palette. Keep every theme's `--fg1/2/3` WCAG-AA readable.
- **Shared UI helpers** (`ui.js`, `editor-panel.js`, `misc.js`, and their feature scripts):
  - `setBtnBusy(btn, busy)` + `.btn.loading` — spinner state for async buttons
  - `showFieldError(id, msg)` / `clearFieldError(id)` + `.field-error` — inline field errors
  - `updateEditorDirty()` + `.editor-dirty` dot on `#editor-filename-wrap`
  - `openShortcuts()` — Keyboard Shortcuts dialog (`#shortcuts-overlay`)
  - `resetSettings()` — restores `DEFAULT_SETTINGS`
  - `hideTermLoading(tab)` / `tab.loadingEl` — terminal "Connecting…" overlay
  - `hideTabMenus()` / `hideAllCtxMenus()` — close tab menus / every context menu (tab, terminal, file); outside click/right-click/scroll/resize/blur auto-dismiss is wired once in `ui.js` (`setupCtxAutoDismiss`), openers call the central hide first
  - `setupMoreMenuKeyboard()` — arrow/Home/End/Escape nav in overflow menu
- **Dialogs**: `openOverlay(id)` sets `role="dialog"`, `aria-modal="true"`, `aria-labelledby` from the modal `h2`. Overlays without an `h2` need `aria-label`.
- **Toasts**: `toast(msg, type)` supports `info|success|warning|error` with icons; stack capped at 4. Every toast is also logged to the Notification Center (`logNotification`, cap 100, in `ui.js`) — bell drawer mirroring the settings panel, entries persist until cleared (✕, swipe, or Clear all), badge counts unread.
- **Security header UI** (`security.js` + `core.js`): `#security-alert-btn` + `#security-alert-count` — persistent triangle for unreviewed logins (`wt-security-alerts` in storage, cleared by `openSecurityReview()`); `#sess-cup-num` — live session count drawn on the keep-awake cup (`updateSessionCupCount()`); `handleClientEvent()` handles `0x03` pushes (approve/deny modals via `confirmDialog`, pending rows in `refreshSessions()`).

### Terminal
- **xterm.js** with addons: fit, search, web-links, unicode11, webgl (canvas fallback)
- **CodeMirror** with modes: javascript, python, htmlmixed, xml, css, clike, shell, markdown, yaml, sql, go, rust, properties. Requires `simple.min.js` addon for rust mode.
- **WebSocket binary protocol** (not JSON):
  - Server→Client: `0x00` data, `0x01` exit (1B code), `0x02` error, `0x03` event (JSON: `new-login` alerts, `session-revoked` kicks — handled by `handleClientEvent()`)
  - Client→Server: `0x00` input (chunked ≤60KB via `sendWsInput()`), `0x01` resize (4B: cols/rows uint16LE), `0x02` ping
- **xterm textarea**: Each terminal gets a unique `id="xterm-helper-{tabId}"` for accessibility.
- **Editor preview iframe**: `sandbox="allow-scripts"` (opaque origin — no `allow-same-origin`). Markdown + Safe-mode HTML previews require DOMPurify (vendored in `public/vendor/purify.min.js`); Safe render is refused when it's missing. Full HTML mode (`htmlFullPreview`, per-file, Safe default) renders raw bytes verbatim — scripts run, but the frame stays opaque-origin with no storage/popups/top-navigation, and asset URLs are still rewritten through the authed image endpoint.

### File tabs
- **Third tab type**: `tabs[]` entries carry `type: 'term' | 'preview' | 'file'`; a file tab adds `path`, `viewer` (`text|image|pdf|epub|office` from `fileTabViewerKind()`), `cm`, `document`, `seed`, `viewState`, `dirty`. `newFileTab(path)` dedupes by path, caps at `MAX_FILE_TABS` (10), and persists via `saveTabState()` (`type:'file'` entries store `path`; restore reopens them parked and re-activates the last tab).
- **Text tabs own a real CodeMirror** (`ensureTabEditor(tab, seed)` → `tab.cm`), which is what lets Tile view show several code files at once; `layoutTiles()` mounts every text tab when tiles mode is on. Switching tabs never re-reads or re-renders. Per-tab chrome is built by `buildTabEditorChrome()`: dirty dot, name, status, **Save** (Ctrl+S → `saveTabFile`), **Reload** (`reloadTabFile`, disk only — never offers the draft again), **Panel** (`moveTabToPanel`, carries buffer+history into the split panel). `markTabDirty()` mirrors the dot on the tab strip (`.tab.has-dirty`); `scheduleTabDraft()` uses the shared buffer store's `wt-draft:<path>` keys and 2s debounce, so drafts are interchangeable between surfaces.
- **The split panel is *relocated*, not re-implemented** — but only for the heavy viewers (PDF/EPUB/Office), which hold whole documents in memory and so stay **single-live**: `dockEditorToTab(tab)` *moves* `#editor-view` into that tab's `.file-tab-body`, `undockEditor()` moves it back to its park position (`_editorParkParent`/`_editorParkNext`). All five openers, ids and toolbars thus keep working. Invariants: `_dockedFileTabId` is the owner; `body.editor-docked` hides the split handle; `mountFileTab()` returns early when the tab already owns the live viewer (re-opening would re-fetch the doc and lose scroll). A parked heavy tab shows an “Open” card; **image tabs render their own `<img>`** (`mountImageIntoTab`, blob URL revoked on close).
- **Shared read path**: `readTextForEditor(path)` owns the binary/size guards and the draft-restore prompt for *both* surfaces; `showTextInPanel(path, content, original, history)` installs a buffer into the panel. **Never write buffer A to path B**: `openFileAsTab(path)` is the single entry point (header button + `#ctx-open-tab`) and carries the panel's live buffer over when the paths match; `openFileEditor()` focuses an existing tab for the same path and redirects a *different* file opened while a tab is docked into its own tab; `mountFileTab()` calls `abandonFileTab()` when an opener refused the file (`panelState.path !== tab.path` — every opener sets `panelState.path` before its async work). `releasePanelSurface()` blanks the panel after a handover so one path is never editable in two surfaces (they would diverge, last save wins).
- **`closeTab(e, id, opts)`** is type-aware: per-tab dirty check against `tab.cm`, `opts.force` skips both prompts (used by `moveTabToPanel`, which has taken ownership of the buffer), undock + `cleanupDocViewers()` + `releaseFileTabResources()` (nulls `tab.cm`, clears the draft timer), and no WS/session teardown for file tabs. CodeMirror `Esc` and the panel × route through `closeEditor()` into `closeTab()` when a heavy tab is docked.

### Command History
- **Keystroke tracking** (client-side): `sendInput()` maintains `tab._currentInput` buffer tracking typed characters.
- **Escape sequence filtering**: ESC sequences (CSI, SS3, OSC, DCS) are skipped entirely. Control characters (0x00–0x1F, 0x7F) are dropped.
- **VT parameter cleanup**: Patterns like `>0;276;0` (Device Attributes responses) are stripped before saving.
- **Server-side storage**: `POST /api/history` saves to `cmdHistory` array (max configurable). `GET /api/history` returns list.

### Session Persistence
- **tmux sessions**: When tmux is available, WS `session` query param attaches to a `wt-webtun-<port>-{id}` tmux session (`tmuxOwnName()` — note the namespace follows `$PORT`, not the effective listen port, so two flag-port CLI instances still share one namespace). Ownership is tracked, never inferred: every session this process creates is recorded in `ownTmuxSessions`, and shutdown kills exactly those. A box-shared claim file (`os.tmpdir()/webtun-tmux-<port>.json`, pid+token) records the live namespace owner; both sweeps stand down while another live process holds it, and the startup sweep runs only after the port binds. Legacy `wt-webtun-{id}` / `wt-{id}` names are still adopted for reconnect; sweeps reap clientless legacy orphans only when armed, never a foreign port-namespace. Crafted ids can't escape the namespace (`tmuxAdoptableNames()` filters foreign names on attach/resize/delete). Caveats: claim coordination is mutual only once every instance on the box runs this build (pre-fix siblings are invisible to it — their *attached* sessions were always safe from the startup sweep, but their *detached* ones are exposed to it), and changing an instance's port strands its old-namespace sessions (clean once with `tmux kill-session`).
- **In-memory PTY persistence**: When tmux is unavailable (e.g. Windows), the server keeps PTY processes alive in a `ptySessions` Map across WebSocket disconnects and reattaches on reconnect. Same lifecycle as tmux: sessions are lost on server restart.

## Architecture Notables

- **Tunnel persistence** (`lib/server/tunnels.js`): `.tunnels.json` persists cloudflared tunnel info across restarts. On startup, loads file and validates PIDs are still cloudflared processes.
- **Rate limiting** (`server.js`): in-memory, per-IP. Auth: 5 req/10s (stricter). `/api/search`: 20 req/10s.
- **File API routes** (`lib/server/files.js`): all under `checkPin` middleware.
  - `GET /api/files?path=` — list directory
  - `GET /api/files/read?path=` — read file content
  - `POST /api/files/write` — write file
  - `POST /api/files/upload?path=` — multer upload (500MB limit, 100 files)
  - `GET /api/files/download?path=` — single file or directory-as-zip download
  - `GET /api/files/image?path=` — stream image for inline viewing
  - `POST /api/files/rename` — rename file/folder
  - `POST /api/files/copy` / `move` — with conflict resolution (`replace`, `skip`, `keep_both`, `merge`, `cancel`)
  - `DELETE /api/files?path=` — delete file or recursive directory
  - `POST /api/files/mkdir` / `touch` — create directory / empty file
  - `POST /api/files/zip` / `unzip` — create or extract zip archives
  - `GET /api/search?q=&path=` — async file search (max depth 4, max 50 results)
- **Auth endpoint** (`lib/server/auth.js`): `POST /api/auth` (`{pin, device}`) issues a revocable 64-hex session token — `active` immediately when nobody else is signed in, else `pending` until a different active session approves it via `POST /api/auth/sessions/:id/approve` (deny = `DELETE`, i.e. revoke; pending lapses after 5min). Pending tokens can only poll `GET /api/auth/me` (and cancel themselves); remote raw-PIN callers are gated the same way (loopback always trusted). Broadcasts `new-login` / `session-pending` to WS clients; raw PIN still accepted everywhere for back-compat. `GET /api/auth/required`; `GET /api/auth/me` (resume trusted devices); `GET /api/auth/sessions` (list with `current` flag + pending rotation); `DELETE /api/auth/sessions/:id` (revoke + `session-revoked` push to that client's sockets). `POST /api/pin` (`{currentPin, newPin}`) sets/changes/disables the PIN at runtime under `checkPin` + auth limiter — instant for trusted callers (session ≥10min, sole session, first setup), else 60s pending approval via `POST /api/pin/approve` / `veto` (a different session must decide; expiry denies + kicks requester). Rotation revokes all sessions and persists to the writable `.env` (repo-local `__dirname/.env`, else `~/.config/webtun/.env`, atomic 0600 write). Session tokens persist in browser `localStorage` (`wt-session-token` = trusted device). First PIN setup on an open instance is loopback-only. `POST /api/system/kill` requires PIN protection to be enabled.
- **Runtime state dir**: `DATA_DIR` = `$XDG_CONFIG_HOME/webtun` / `~/.config/webtun` for checkouts and installs; `__dirname` is only the legacy migration source and a fallback if the config directory cannot be created. Holds `.env`, `.cmdhist.json` (`{max, items}` — a legacy bare array is still readable, so the history cap survives restarts), `.tunnels.json` (entries carry `startKey`, the process start time, so a recycled PID can't pass as a live tunnel), `license.json` + `pending-licenses.json` (commercial keys + unclaimed Stripe mintings, same 0600 atomic pattern), `tunnel-url.txt`. The legacy-location migration runs from `migrateLegacyState()` inside `startServer()` — not at import — so `require('./server.js')` does not copy files into the user's config dir.
- **Error responses are sanitized centrally** (`lib/server/errors.js`): `redactPaths` → `safeErr(e, fallbackStatus)` → `sendErr` / `errText` / `gitErrText`. Raw filesystem messages become fixed code-derived sentences (`ENOENT` → "Path not found") and absolute paths are redacted; full detail goes to the server log only. Route handlers should call `sendErr(res, e)` rather than hand-building `{ error: e.message }`.
- **Tunnel watchdog backoff**: the 30s liveness sweep retries a dead tunnel with exponential backoff (30s → 60s → 120s → 240s → 300s cap), gives up after 5 attempts, and marks the entry `dead` (surfaced by `GET /api/tunnel`) so it stops churning. The sweep interval is `unref`ed.
- **History endpoint**: `GET /api/history`, `POST /api/history`, `DELETE /api/history`, `DELETE /api/history/:index` — all under `checkPin`. Max is per-plan via `historyMaxAllowed()` (see license bullet above).
- **Git endpoints** (`lib/server/git.js`): all under `checkPin` + rate limiter; a missing `git` binary returns **501** (not 400) so clients can tell "no git" from "not a repo"; no-shell `git -C <root>` via `spawnRead` (supports `opts.input` for stdin, e.g. `git apply`), file args validated inside repo root (repo-root itself rejected).
  - `GET /api/git/status?path=` — repo detect (`rev-parse`), porcelain `-b` parse, 20s timeout for large repos
  - `GET /api/git/diff?path=&file=[&cached=1][&head=1]` — capped 200KB, binary flag (`head=1` diffs vs HEAD so conflicts show)
  - `GET /api/git/log?path=[&n=]` — last 1-20 commits; `GET /api/git/show?path=&ref=` — commit detail, ref verified via `rev-parse --verify <ref>^{commit}`, capped 200KB
  - `GET /api/git/hunks?path=&file=[&cached=1]` — per-hunk split (cap 200 hunks / 200KB); `POST /api/git/stage-hunk` / `unstage-hunk` — `{path, file, index}` (server re-derives the patch; client never sends patch content)
  - `POST /api/git/stage` / `unstage` / `discard` — `{path, files[]}` max 100 files
  - `POST /api/git/commit` — `{path, message≤1000, all}`; `POST /api/git/amend` — `{path, message?}` (`--no-edit` when empty)
  - `GET` + `POST /api/git/identity` — repo-local author name/email (validated, email format-checked)
  - `POST /api/git/pull` — `{path, mode: merge|rebase|ff-only}`; `POST /api/git/push` — `{path, upstream?}` (`push -u origin HEAD` on consent); `POST /api/git/fetch` — 60s timeout (frontend uses 90s raw fetch, `api()` caps at 30s)
  - `GET /api/git/branches`, `POST /api/git/switch` / `branch` (names via `check-ref-format`); `GET /api/git/tags`, `POST /api/git/tag` / `untag` (tags via `check-ref-format refs/tags/…`)
  - `GET /api/git/stash`, `POST /api/git/stash`, `POST /api/git/stash/pop` (`{ref?}` validated `stash@{n}`); `POST /api/git/reset` (`{mode: mixed|soft|hard, ref?}` verified to a commit); `POST /api/git/init`
- **Startup cleanup**: loads persisted tunnels, kills orphan `wt-webtun-*` tmux sessions (own port-namespace + clientless legacy only — foreign instances' sessions are left alone).
- **Filesystem access**: full filesystem by design (`ALLOW_FULL_FS` defaults to `true`; set `ALLOW_FULL_FS=false` to restrict the File API to `WORKSPACE_ROOT` via `pathContained()`). Terminal shells are always unconfined.
- **Cross-platform**: All file operations, process management, and system commands have Windows (PowerShell), macOS (BSD tools), and Linux (GNU tools) code paths.
