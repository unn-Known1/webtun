<p align="center">
  <img src="public/icon.svg" width="80" height="80" alt="WebTun">
</p>

<h1 align="center">WebTun</h1>

<p align="center">
  <strong>Self-hosted web terminal with file explorer, Cloudflare Tunnel, and PWA support</strong><br>
  Access your server from any browser — no VPN, no SSH client, no installing anything.
</p>

<p align="center">
  <a href="https://github.com/unn-known1/webtun/releases/latest"><img src="https://img.shields.io/github/v/release/unn-known1/webtun?style=flat-square&logo=github" alt="Release"></a>
  <img src="https://img.shields.io/badge/Terminal-xterm.js-2D5B8E?style=flat-square" alt="Terminal">
  <img src="https://img.shields.io/badge/PWA-Installable-6BA428?style=flat-square" alt="PWA">
  <img src="https://img.shields.io/badge/Tunnel-Cloudflare-F38020?style=flat-square" alt="Tunnel">
  <img src="https://img.shields.io/badge/Desktop-Electron-47848F?style=flat-square" alt="Electron">
  <img src="https://img.shields.io/badge/License-PolyForm_Noncommercial-6BA428?style=flat-square" alt="License">
</p>

---

## Quick Start

```bash
npx webtun
```

That's it. Open `http://localhost:3000` in your browser.

```bash
npx webtun --pin secret123        # With PIN protection
npx webtun --tunnel               # With Cloudflare Tunnel (public URL)
npx webtun -p 8080 -t             # Custom port + tunnel
npx webtun --help                 # Show all options
npx webtun --version              # Show version
```

### Install globally

```bash
npm install -g webtun
webtun
```

### Upgrade directly

```bash
webtun update                 # Check and upgrade to latest version
webtun update --check         # Check if an update is available without installing
webtun upgrade --force        # Force reinstall latest version
```

> **Install scripts note:** `webtun update` runs `npm install --ignore-scripts` by default (WebTun ships zero install scripts). For manual global installs with the same safeguard:
> ```bash
> npm install -g --ignore-scripts webtun
> ```
> If you want the native `node-pty` module built locally, ensure build tools are installed (`sudo apt-get install -y python3 make g++` on Debian/Ubuntu, or `xcode-select --install` on macOS) and run `npm run rebuild:pty`.

### Other install methods

```bash
# Docker (multi-arch linux/amd64 + linux/arm64)
docker compose -f docker-compose.example.yml up -d

# Homebrew (macOS / Linux)
brew install --formula Formula/webtun.rb

# One-command install
bash -c "$(curl -fsSL https://raw.githubusercontent.com/unn-Known1/webtun/main/install.sh)"

# Manual setup (setup.sh starts the server itself)
git clone https://github.com/unn-Known1/webtun.git && cd webtun && ./setup.sh
```

> **Windows note:** `setup.sh` / `install.sh` / `stop.sh` are bash-only and support Linux and macOS (Git Bash on Windows is not supported — the scripts exit with "Unsupported OS"). On Windows, use the Electron app above, WSL, or `npx webtun` directly (the server itself is cross-platform; only the provisioning scripts are not).

---

## User Guide

New here? Read the visual guide: **[unn-known1.github.io/webtun/public/docs.html](https://unn-known1.github.io/webtun/public/docs.html)** — every feature (terminal, editor, files, git, tunnels, sessions, shortcuts) in one page, ~5 minutes cover to cover.

It's also built into the app: open `/docs` on any running instance, or Settings → About → **User guide & docs**.

---

## Features

### Terminal
- **Real shell sessions** — node-pty backed, full bash/zsh/PowerShell support
- **Multi-tab** — drag to reorder, side-by-side sessions, new-tab button next to last tab
- **Bracketed paste** — Ctrl+V works in TUI apps (vim, nano, htop) — 60KB chunked
- **Command history** — keystroke-based capture, strips ANSI/control sequences
- **Session persistence** — tmux or in-memory PTY; tabs survive page reload (all platforms)
- **Keyboard Shortcuts** — reference dialog in the overflow menu (Ctrl+P/T/W/B/F, etc.)

### File Explorer
- Browse, upload, download, rename, delete files — **full filesystem access** (`ALLOW_FULL_FS=true` by default)
- **Multi-select** — batch delete, download, zip, cut, copy
- **Zip/Extract** — right-click any file or folder
- **Image viewer** — preview inline (png, jpg, gif, svg, webp)
- **Conflict resolution** — replace, merge, keep both, skip
- **Unified path bar** — tappable breadcrumb segments + click current folder (or pencil) to type any path, `Enter` to go, `Esc` to cancel
- **Rich rows** — type-tinted icons, live photo thumbnails, size + modified dates, hover quick-download, sortable sticky folder/file groups
- **Git mini-panel** — branch switching/creation, stash, discard, repo init, staged/unstaged/untracked/conflict groups, colorized diffs, commit, push/pull; auto-shows inside repos; Simple mode hides rarely-used actions
- **Settings control deck** — collapsible groups with live search, runtime PIN set/change/disable (saved to `.env`)
- **Editor** — CodeMirror with autosave draft, `F11` fullscreen (covers terminal area only, never the file explorer), `horizontal/vertical` split toggle, markdown/HTML preview
- **File tabs** — open any file in its own tab beside your terminals (button in the editor header, or **Open in Tab** in the file context menu); up to 10 at once, each code file with its own live editor, cursor, scroll and undo history — so **Tile view shows several files at once**. Per-tab Save/Reload, and **Panel** hands the file (buffer and undo history included) to the split editor

### Mobile
- **Touch gestures** — swipe to close tabs, pull-to-refresh
- **Mobile keyboard bar** — ESC, Tab, arrows, Ctrl combos
- **Pinch-to-zoom** — adjust font size with two fingers
- **Virtual keyboard aware** — no overlap when keyboard opens
- **Selection mode** — toggle between interaction and text selection

### Cloudflare Tunnel
- **Quick & Named Tunnels** — spin up instant `trycloudflare.com` quick tunnels or persistent **Named Cloudflare Tunnels** on your own custom domain from Settings → Tunnel (tokens passed via `TUNNEL_TOKEN` env, never CLI args, and redacted from API responses)
- Built-in health check before tunnel creation; live status indicators and restart persistence
- Headless startup via `CLOUDFLARE_TUNNEL_TOKEN` or `--tunnel-token-file <path>`

### Services & Containers
- Auto-detects **Docker**, **Podman**, and **systemd** (`user` and `system` scopes)
- Filterable container/unit lists with Start, Stop, Restart, real-time SSE log streaming, and 1-click **Container Exec** terminal attachment via single-use auth-bound tickets

### Unified Command Palette & Multi-Server Hub
- **`Ctrl+K` / `Cmd+K` / `Ctrl+P` Command Palette** — instant zero-char recents, fuzzy matching, and prefix filters (`>` commands/themes, `@` tabs/sessions, `:` snippets, `#` services/ports/servers, `/` files)
- **Tile View layout presets** — switch between Grid, Columns, Rows, and Main + Side with inactive-tile dimming and responsive touch headers
- **Multi-Server Hub** — save and group multiple WebTun instances, run SSRF-safe health/version probes, and switch hosts from the header, Launchpad, or dedicated Electron windows

### Passkeys & Multi-User RBAC
- **WebAuthn / Passkeys** — zero-dependency Touch ID, Face ID, Windows Hello, and security-key sign-in (ES256, RS256, EdDSA)
- **Role-Based Access Control** — optional per-user accounts (`admin`, `operator`, `viewer`) with salted `scrypt` hashes, workspace confinement for viewers, and role/actor-filtered formula-safe CSV audit export

### Live File Push & Performance
- **Server-side `fs.watch` SSE push** — instant directory & open-file change updates surviving atomic editor renames, automatically pausing 10 s polling and falling back gracefully under watcher caps
- **Virtualized large folders & progressive Office viewers** — windowed rendering for 200+ file directories, lazy `IntersectionObserver` DOCX images, and chunked XLSX/CSV tables

### SSH Access
- On-demand key-only credentials for Termius, VS Code Remote-SSH, plain `ssh`/`rsync`/`sftp` — nothing created until you ask (header SSH button → Generate, after enabling SSH once in Settings → Features)
- ed25519 per device, private key shown once and never stored; per-key revoke; requires PIN protection
- Same user as your web terminals, so files and permissions match; host fingerprints + LAN/Tailscale addresses shown for first-connect verification
- SSH provisioning needs a Pro or Team license once billing is configured on the server (Settings → Security → License); the terminal itself is never gated

### System Stats
- CPU, Memory, Disk, Uptime — real-time with progress bars
- GPU detection (nvidia-smi, system_profiler, WMI)
- Multi-GPU support with VRAM, utilization, temperature
- Top processes sorted by CPU — **Kill** button per row (`POST /api/system/kill`)

### Desktop (Electron)
- Cross-platform app for Linux, Windows, macOS
- Native window with system tray, file dialogs, and multi-host window switching
- Self-updating: checks GitHub releases after launch and daily, installs on quit (merged multi-arch `latest*.yml` manifests)
- Portable `.exe` and AppImage builds cannot self-update (no installer to apply the update) — update failures are logged, and a manual update check is exposed to the UI; grab the next release from GitHub for those builds
- Platform support: **Windows** (`x64` + `arm64`), **Linux** (`x64` + `arm64`), **macOS** (`arm64` + `x64`, hardened runtime + entitlements)
- Build: `npm run dist:linux` / `npm run dist:win` / `npm run dist:mac`
- [Download latest release](https://github.com/unn-known1/webtun/releases/latest)
- **Code signing (Windows & macOS)**: builds succeed unsigned by default. To ship signed builds, configure `WIN_CSC_LINK` + `WIN_CSC_KEY_PASSWORD` for Windows Authenticode, and `MAC_CSC_LINK` + `MAC_CSC_KEY_PASSWORD` + `APPLE_ID` + `APPLE_APP_SPECIFIC_PASSWORD` + `APPLE_TEAM_ID` for macOS Developer ID signing & notarization in repository Actions secrets.

### PWA
- Install to iOS/Android home screen
- Works offline with last session state
- Install banner with iOS instructions fallback

---

## Configuration

### CLI Flags

| Flag | Description | Default |
|------|-------------|---------|
| `--port, -p` | Server port | `3000` |
| `--host, -h` | Bind address | `0.0.0.0` |
| `--pin` | Authentication PIN | none |
| `--tunnel, -t` | Start Cloudflare quick tunnel | off |
| `--tunnel-token-file <path>` | Start Named Cloudflare Tunnel using token read from file | none |
| `--help` | Show help | — |
| `--version` | Show version | — |

### Environment Variables

| Variable | Description | Default |
|----------|-------------|---------|
| `PORT` | Server port | `3000` |
| `HOST` | Bind address | `0.0.0.0` |
| `PIN` | Auth PIN (empty = no auth; non-empty owner PINs require ≥ 4 chars) | none |
| `SHELL` | Shell to use | platform default |
| `WORKSPACE_ROOT` | File explorer root | `~` |
| `ALLOW_FULL_FS` | Allow browsing outside `WORKSPACE_ROOT` (full FS) | `true` |
| `TRUST_PROXY` | Trust `X-Forwarded-For` from first proxy | `false` |
| `WEBTUN_SHELL` | Override shell on Windows | PowerShell |
| `ALLOWED_ORIGINS` | Extra WebSocket origins (comma-separated) when served from another hostname | same-origin only |
| `PREVIEW_PORTS` | Allow-list of ports the app preview may proxy (comma-separated) | any port except WebTun's own |
| `SSH_PORT` | Expected SSH port shown in Settings → SSH Access | `2222` |
| `CLOUDFLARE_TUNNEL_TOKEN` | Auto-start a persistent Named Cloudflare Tunnel on boot (requires `PIN`) | none |
| `WEBTUN_LICENSE_PUBLIC_KEY` | PEM public key that activates license caps (Free 2 tunnels / 3 devices) and Pro/Team keys | unset (caps dormant) |
| `WEBTUN_REQUIRE_MACHINE_ID` | Require license keys to include this server's unique Machine ID (`true`/`1`) | `false` |
| `WEBTUN_UPDATE_CHECK` | Check npm registry on startup and every 12 h for newer WebTun releases | `true` |
| `LICENSE_PRIVATE_KEY` | PEM private key for minting keys via webhook or `scripts/mint-license.js` (signer only, never on the server) | none |
| `APP_URL` | Canonical public URL (`https://...`) required for Stripe billing checkout/portal redirects (or match `ALLOWED_ORIGINS`) | none |
| `STRIPE_SECRET_KEY` | Enables `POST /api/billing/checkout` (Checkout Sessions via Stripe API) | none |
| `STRIPE_WEBHOOK_SECRET` | Verifies `POST /api/billing/webhook` signatures (HMAC, no Stripe SDK) | none |
| `STRIPE_PRICE_PRO_MONTHLY` / `_YEARLY`, `STRIPE_PRICE_TEAM_MONTHLY` / `_YEARLY` | Price ids used by checkout per plan and term | none |

---

## Tech Stack

| Layer | Technology |
|-------|------------|
| Frontend | Vanilla JS, xterm.js, CodeMirror, PWA |
| Backend | Node.js, Express, node-pty |
| Tunnel | Cloudflare Tunnel (cloudflared) |
| Desktop | Electron + electron-builder |
| Archives | stdlib zip writer + reader (`lib/zip-store.js`, `lib/zip-read.js`) |

---

## Development and verification

The backend services live in `lib/server/`; `server.js` wires them into the existing HTTP and WebSocket entrypoints. The frontend uses classic deferred scripts without a bundler. `editor-buffers.js` owns file content, saves, and drafts across editor surfaces; `actions.js` connects named controls to handlers in each feature script.

Use Node.js 20 or later for browser development checks; the application runtime still supports Node.js 18 or later.

```bash
npm ci
npm test                         # version, source, API, editor, WS, and import checks
npx playwright install chromium # once per machine
npm run test:e2e                  # desktop and mobile browser regressions
npm run test:all                  # both suites
npm start                        # run the app for manual checks
```

Tests use temporary files and substitute the operating-system PTY. Browser checks exercise the real frontend and file/auth/Git/terminal handlers, including slow saves, draft recovery, file handovers, and blocked editor dependencies. PR and release verification run both suites before Electron packaging. Playwright is a development dependency and does not ship in the npm runtime.

User-facing changes belong in the built-in [user guide](public/docs.html).

---

## Security

- PIN authentication on all API endpoints (`x-pin-token` header or `?token=` query)
- Change the PIN anytime from Settings → Security (applies instantly, saved to `.env`; fresh sessions need another session's approval while others are signed in)
- New devices sign in with the PIN but stay locked until an existing session approves them — see active sessions in Settings → Security
- **Remember this browser once** — check "Remember this browser once" to allow one automatic PIN-less resume (each distinct browser is saved separately without duplicating the same browser, and each token is consumed on use); view or revoke in Settings → Security
- CSP headers restrict script sources to CDN
- WebSocket origin check prevents cross-site hijacking
- Per-IP rate limiting on auth and search endpoints
- npm audit clean — 0 known vulnerabilities

---

## Troubleshooting

| Problem | Solution |
|---------|----------|
| Tunnel not loading | Check quota at [dash.cloudflare.com](https://dash.cloudflare.com) |
| Port 3000 in use | `PORT=3001 npm start` |
| Shell permission denied | `chsh -s /bin/bash` |
| Behind reverse proxy | Set `TRUST_PROXY=true` in `.env` |
| Windows shell wrong | Set `WEBTUN_SHELL=/usr/bin/bash` in `.env` |
| Windows "Unknown publisher" | Unsigned build — see Desktop (Electron) signing setup |
| Tunnel persists after restart | `kill $(pgrep -f 'cloudflared tunnel')` |

---

## Changelog

### v2.5.1
- **Security hardening** — enforced symlink confinement for `viewer` sessions across file read/image/search routes, gated command history and active sessions to `operator`/`admin`, prevented fallback PTY sessions from inheriting server secrets, preserved proxy headers on preview WebSocket revalidation, required `APP_URL` (or an `ALLOWED_ORIGINS` match) for billing redirects, validated and confined Docker Compose paths/flags, aligned WebAuthn user verification with duplicate-credential protection, enforced a 4-character minimum on non-empty owner PINs, and hardened ZIP size limits, `O_NOFOLLOW` reads, CSV export neutralization, IPv4 shorthand/multicast/reserved blocking, CSP `FRAME_ANCESTORS` sanitization, and Tailscale archive verification.
- **Reliability & boot ordering** — ran legacy state migration before auth/license state loading, switched `webtun update` to `--ignore-scripts`, persisted Stripe customer IDs in `billing-customer.json` (plus optional `machineId` binding on webhook keys), serialized compression backpressure, made preview proxy aborts, `/proc` descendant scans, and Electron log writes non-blocking, fixed CLI `--ssh` boot order, guarded SSH setup actions with an in-flight lock and anchored firewall checks, and fixed remembered-browser rotation and pending `deviceId` creation.
- **Polish & release readiness** — fixed Launchpad host latency display (`st.ms`), disconnected prior spreadsheet `IntersectionObserver` instances, fixed offline fallback retry styling, hid Retry on already-claimed (`410`) billing pages, extended inline-handler source checks, pinned the `Dockerfile` `node:22-bookworm-slim` multi-arch index digest, and synced docs and `.env.example`.

### v2.5.0
- **Self-hosted CodeMirror 6 & diagnostics** — bundled CodeMirror 6 locally (`public/vendor/cm6.bundle.js`) for full offline editing with multi-cursor, folding, Web Worker symbol indexing/autocomplete, Git diff gutter, and save diagnostics (`JS`/`JSON`/`Python`/`Shell`) with jump-to-line drawer.
- **Workspace presets, cross-tab sync & fleet tools** — added named Workspace Presets, `BroadcastChannel` theme/state sync across tabs, Docker/Podman Compose stack grouping, Scheduled Jobs (`systemd` timers + `cron`), structured log severity filtering, and Team multi-host batch snippet execution.
- **Historical telemetry & resource alerts** — added 15 m / 1 h / 24 h telemetry history SVG charts, sustained threshold alerting to Launchpad/notifications, and background npm update alerts (responsive banner, Settings badge, modal, and `WEBTUN_UPDATE_CHECK` toggle).
- **Machine-locked licensing & hot-reloaded keys** — added persistent unique per-install Machine ID (`DATA_DIR/.machine-id`, `wtm_...`) with `--machine` minting, optional `WEBTUN_REQUIRE_MACHINE_ID=true` enforcement, `.env` hot-reload for `WEBTUN_LICENSE_PUBLIC_KEY`, 3-tier comparison matrix, and 7-day grace banner.
- **Security, reliability & UI polish** — made "Remember this browser once" save distinct browsers separately without duplicating the same browser and consume each token on use, fixed proxied HTTP response compression backpressure for large static bundles, wrapped mobile Security quick-jump chips inside the Settings drawer, and fixed desktop/mobile Launchpad/Settings regressions.

### v2.4.9
- **Open-Air Dial sign-in & offline screens** — redesigned both `#pin-screen` and `#offline-screen` with frameless Vault Aperture rings, a responsive mobile crown layout (with soft-keyboard collapse), show/hide PIN toggle, automatic Caps Lock hint, and a corner light/dark theme switcher.
- **Quick-lock workflow & docs** — added a Lock button in `Settings → System`, a **Lock Workspace** item in the overflow menu, and the universal `Alt+L` shortcut; updated `docs.html` and the Keyboard Shortcuts modal.
- **UI polish & sharpness pass** — modernized semantic tokens, theme contrast, sentence-case micro-headings, and static badge styling across the workspace; fixed subpixel text blur on `#settings-panel`, `#sidebar`, and `#notif-panel`, and tightened sticky file group headers.

### v2.4.8
- **Security & reliability hardening** — unified session, passkey, safe-device resume, and WebSocket auth/RBAC checks; tightened CSP and WebSocket origin rules (with `FRAME_ANCESTORS` support for embedded previews) and removed remaining inline handlers.
- **Supply-chain, file, and network safety** — gated remote installer scripts and project-local ESLint execution, hardened SSRF/DNS checks on tunnels and host pings, switched state persistence to atomic temp-file writes, and added optimistic conflict checks on file saves.
- **Frontend isolation & desktop hardening** — cleared open sockets and user-scoped caches on sign-out, added opt-in terminal clipboard write gating, masked remote host PIN prompts, guarded Electron window navigation, and tightened CLI/service-worker safety checks.

### v2.4.7
- **Trash recovery & Undo** — deleted files/folders (including batch delete) move to a 7-day server-side Trash instead of permanent removal; Undo toasts cover delete, rename, and copy/move paste. Trash overlay supports restore, restore-as-copy when the original path is occupied, permanent delete, and empty (disabled when empty), with a sidebar trash badge and an “Open Trash” command palette action.
- **UI/UX & accessibility fixes** — added missing aria labels for icon-only controls/inputs, synced the palette shortcut label/title with pass-Ctrl+K mode, fixed coarse-pointer 44px hit targets so they no longer collide with header/mobile-key chrome, and made Security quick-jump chips move focus and expose `aria-current`.
- **Safety & feedback hardening** — SSH once-key dismiss is confirm-gated across close/Esc/backdrop and copy only marks the key saved after clipboard success; action toasts (Undo) still render when banners are off and are protected from toast-cap eviction; pending-PIN banner wording now matches the actual session/device approval model.

### v2.4.6
- **Notification Center, Preferences & Terminal Alerts** — added live search, type filter chips (Errors, Warnings, Success), and quick preferences tray (sound alerts, toast banners, desktop alerts) to the Notification Center drawer; fixed shared `AudioContext` reuse, backdrop inert handling, and unread badge sync; added terminal OSC 9 / OSC 777 notification dispatch and background tab process-exit alerts.
- **Dependencies & Codebase Maintenance** — updated runtime, dev, and override dependencies to latest versions and cleaned up obsolete audit/review artifacts and inline reference comments.
- **CI Release Build Fixes** — disabled auto-publish in the CI pack step, fixed the Windows `npm` spawn in the PTY rebuild script, unset empty signing/notarization env vars so unsigned builds don't attempt signing, and synced `fsevents` in the lockfile.

### v2.4.5
- **Build & Verification Tooling** — added standard `lint` verification script in `package.json` linked to codebase integrity assertions, verified native `node-pty` compilation with Python PTY fallback, and confirmed complete headless browser test coverage.

### v2.4.4
- **Persistent Named Tunnels & Tailscale awareness** — added Cloudflare Named Tunnel support (`--tunnel-token`, `CF_TUNNEL_TOKEN`, `POST /api/tunnel` with `mode: "named"` and custom HTTPS hostname, automatic restart with backoff, token redaction) alongside a Tailscale detection provider (`GET /api/tunnel/providers`).
- **Docker / Podman & systemd Services Panel** — inspect containers and user/system systemd units, start/stop/restart services, stream live logs over capped SSE, and launch one-click interactive `Exec` shells backed by single-use 30 s exec tickets.
- **Unified Command Palette & Multi-Server Hub** — `Ctrl+K` / `Cmd+K` fuzzy palette covering actions, open tabs, snippets, history, containers, and files (`>`, `#`, `@` prefixes), plus a Multi-Server Hub (`GET/POST/DELETE /api/hosts`, SSRF-hardened `/api/hosts/ping`, Launchpad card, and Electron server switcher).
- **Passkeys (WebAuthn), Per-User RBAC & Audit Export** — zero-dependency FIDO2/WebAuthn passkey login (ES256, RS256, EdDSA), multi-user accounts with `admin` / `operator` / `viewer` roles (workspace-confined viewers and last-admin protection), and filterable CSV/JSON audit log export with formula-injection neutralization.
- **Live File Push, Virtualized Explorer & Tiles Polish** — ref-counted `fs.watch` SSE file change push (`/api/files/events`) pausing 10 s polling with automatic fallback, virtualized 10,000+ entry file explorer, editor adapter abstraction with lazy DOCX image hydration and chunked 200-row XLSX/CSV rendering, and multi-pane tile layout presets with drag-and-drop reordering.
- **Docker, Homebrew & Multi-Arch Signed Desktop Builds** — added `Dockerfile`, `docker-compose.example.yml`, Homebrew formula (`Formula/webtun.rb`), GHCR multi-arch container publishing, and `x64` + `arm64` Electron builds with optional macOS signing/notarization and merged auto-updater manifests.

### v2.4.3
- **Dependency & security updates** — updated runtime and build dependencies (`express` 5.3.0, `multer` 2.5.0, `ws` 8.23.0, `electron-updater` 6.8.11, `electron` 45.3.3, `electron-builder` 26.18.0, `@playwright/test` 1.65.1) and transitive overrides (`qs` 6.17.1, `body-parser` 2.4.0, `@electron/asar` 4.3.2), clearing all `npm audit --omit=dev` advisories.
- **CI release action update** — updated `softprops/action-gh-release` to `v3.0.4` in the release workflow.

### v2.4.2
- **Screensaver background watcher disabled** — deactivated the idle screensaver timer and document-level mouse/keyboard listeners in Launchpad, avoiding unexpected tab switches and reducing runtime event overhead.
- **Package bloat cleanup** — stripped legacy video media, unused high-resolution promotional screenshots, and redundant Bun lockfiles from the repository to optimize clone size and release tarballs.

### v2.4.1
- **Search worker lifecycle management** — added idle timeout termination and explicit worker shutdown for multi-file regex searches, preventing lingering background threads.
- **Safe browser device ID compatibility** — relaxed browser device identifier validation to support 8–64 character device identifiers across authentication and security settings.
- **Cross-platform verification & updater stability** — hardened Windows platform contract tests, package update workflows, and terminal session cap policy checks.

### v2.4.0
- **Email-based license requests** — at this stage, buying a plan generates a ready-made email to ptelgm.yt@gmail.com with plan, term, seats, server URL and date pre-filled; copy or open directly in your email app, then paste the received key to activate. The Stripe checkout button is hidden by default.
- **Billing UI polish** — fixed the "open checkout (pop-up was blocked)" fallback to render as a clear full-width button.

### v2.3.9
- **Remember safe browsers** — opt to mark trusted browsers as safe when signing in with a PIN; remembered browsers bypass PIN entry on subsequent visits; view active safe browsers and revoke individual or remote browsers anytime in Settings → Security; PIN rotation automatically purges all remembered browsers.
- **Direct package upgrade CLI** — upgrade WebTun directly from the terminal via `webtun update` or `webtun upgrade` whenever a new version is available; check updates with `--check`, force reinstall with `--force`, specify custom tags with `--tag`, preview commands with `--dry-run`, and choose global (`-g`) or local (`-l`) upgrade targets.

### v2.3.8
- **Tiles Mode reliability** — zoom state reconciles on tab close/remove so the grid never blanks; file/preview tabs created mid-session get headers immediately; activating or opening a tab while zoomed auto-unzooms instead of hiding the active tile; entering tiles mounts text and image tabs in the background with no modal prompts — large files, differing drafts, and read errors show inline review/error cards with retry instead of destructive dialogs or vanishing tabs.
- **Tile headers & layout** — live connection dot with disconnected/dirty/connected priority plus pin, color, activity, bell, and exit markers mirrored from the tab strip; tile order follows strip reorder and pin regrouping; one shared refit (terminals + CodeMirror + docked editor) with debounced resize handling; usable 220px row minimum with scroll instead of squished tiles; compact preview toolbar in tiles; active zoom button state.
- **Tile controls & memory** — column picker (Auto / 1 / 2 / 3 / 4) in the overflow menu, `Alt+G` toggle, `Esc` un-zoom, arrow-key tile navigation, and Tile View (mode, columns, zoom target) remembered across reloads.

### v2.3.7
- **Code editor workflows** — in-editor Find, Replace, and Go-to-Line (`Ctrl+F` / `Ctrl+H` / `Ctrl+G`) with case and regex toggles across both the split panel and file tabs; cursor `Ln X, Col Y` indicator; Word Wrap and Tab Size (`2`–`8`) settings; and content search results jumping directly to the matched line.
- **Git conflict resolution & file history** — automatic merge-conflict detection banner in the editor with 1-click **Accept Ours / Accept Theirs / Accept Both** actions, plus a per-file Git History modal showing commit log and per-commit diffs.
- **Live log tail & CSV/TSV table viewer** — real-time SSE log streaming (`Live Tail`) with Pause/Resume and Clear for `.log`/`.out`/`.err`/`.txt` files, and interactive spreadsheet table preview with live row filtering for `.csv`, `.tsv`, and `.xlsx` files.
- **Multi-terminal broadcast, tile zoom & snippets** — Broadcast Input mode to send keystrokes to all open terminals simultaneously; per-tile connection status dot and Maximize/Restore (`⤢`) toggle in Tiles Mode; parameterized command snippets (`{{var=default}}` and `<placeholder>`); and a non-blocking themed prompt modal replacing `window.prompt`.
- **Preview & mobile ergonomics** — editable URL path bar, quick port switcher, and responsive viewport width presets (`100%`, `768px`, `375px`) in App Preview tabs; floating sticky modifier pill (`CTRL`/`ALT`/`SHIFT` latched) above the mobile key bar; stacked modal focus restoration; and static `data-action` verification in `npm run check`.

### v2.3.6
- **Billing correctness** — checkout/renewal claim IDs, verified plan/seat/period entitlements, and webhook idempotency, plus plan/term/seat purchase and renewal activation UI.
- **File safety** — shared copy/move guards against self-paste and descendant overwrites, conflict accounting, occupied-rename refusal, complete merge rollback, symlink-accurate metadata, aligned ZIP limits, byte-range downloads, preserved folder uploads, and rate-limit-aware upload retries.
- **Preview isolation and transport** — session-bound port capabilities replacing IP leases, WebTun credential stripping on HTTP and HMR WebSocket targets, and original request-body forwarding.
- **Terminal and editor integrity** — per-connection PTY subscriptions, exit tombstones with explicit restart, cross-chunk history parsing, fallback PTY resize, descendant-aware renames, generation-guarded previews, draft-preserving lock teardown, and working viewer downloads.
- **Git, SSH, and coverage** — branch creation/deletion/merge/continue/abort, NUL-delimited Unicode paths, paginated history and bounded blame; OpenSSH-compatible key export without signaling foreign PIDs; worker-isolated regex search, rotation-aware log tail, native PTY tests, and remediation browser specs.

### v2.3.5
- **Mobile keyboard and viewport** — the ESC/TAB/CTRL bar is no longer clipped when the iPhone keyboard opens, and the workspace fills the screen edge-to-edge in Home Screen mode instead of leaving a dead strip under the bottom navigation.
- **Mobile tab strip and hostname** — tabs snap to whole slots instead of scrolling mid-name, and a long hostname truncates with an ellipsis (full name in the tooltip).
- **Compact mobile chrome** — a shorter bottom navigation row and tighter Settings panel spacing, with touch targets unchanged.

### v2.3.4
- **Fonts and offline previews fixed** — the CSP blocked `fonts.googleapis.com`, so the app silently rendered in fallback fonts; it also blocked the CDN asset loads the service worker proxied, breaking every PDF/EPUB/DOCX/XLSX preview in an installed PWA.
- **About card rebuilt** — aligned rows with the app's own icon, a themed version pill, and a monospace repo URL that wraps instead of overflowing.
- **Clean command history** — terminal escape-sequence introducers were recorded as typed text, so stray device-reply bytes ended up prepended to saved commands.

### v2.3.3
- **Offline file previews** — Markdown and HTML preview libraries bundled; the Preview button targets the right editor when file tabs are open.
- **Accessibility and polish** — dialog focus handling, named controls, better light-theme contrast, larger mobile touch targets.
- **Startup and motion** — deferred editor/preview assets and fewer persistent effects, without losing interaction feedback.

### v2.3.2
- **Mobile keyboard correctness** — the keyboard inset is applied to one layout owner instead of two, which was collapsing the terminal to a few pixels while keystrokes still reached the shell.
- **Desktop toolbar & stacking** — the editor's Save button no longer clips at the default panel width, the fullscreen editor no longer paints over the drawers, and Keyboard Shortcuts / Listening Ports are reachable on desktop again.
- **Layout integrity** — the file explorer no longer collapses under the git panel, the git header no longer clips at tablet width, and tab-strip buttons no longer jump on overflow.
- **Touch targets** — the tab close button and inline row actions gained full-size hit areas without changing their look.
- **Theming & accessibility** — per-theme amber (three light themes measured 1.63–2.07:1), real `prefers-reduced-motion`, focus rings on 19 ringless controls, and Windows High Contrast support.
- **Design system** — one type scale (23 sizes → 10 tokens), one icon scale, a unified count badge, and a single key-bar state reconciler.
- **Reachable OLED theme** — Midnight OLED existed in CSS but not in the picker or the settings allowlist, so a stored value silently reset.

### v2.3.1
- **Terminal Sessions manager** — list, attach and label sessions from one place (`Alt+S`), with live state synced across windows.
- **Listening Ports dashboard** — scan local TCP servers, see process names and PIDs, and launch a preview tab in one click.

### v2.3.0
- **Context-scoped keyboard routing** — shortcuts route by focus (terminal, explorer, editor, launchpad) with full pass-through for TUI apps (`tmux`, `vim`, `fzf`) and explorer-native keys for navigation, rename and delete.
- **Identity and UI polish** — new vector mark, hostname badge with network state, live system metrics on the Launchpad, a filterable process table with two-step kill confirmation, 1-click SSH config, and the OLED Midnight theme.

### v2.2.8
- **Two new light themes** — Catppuccin Latte and Nord Light, both WCAG-AA compliant.
- **Theme engine fixes** — theme state is applied consistently on boot, with a `tokyo-night` alias and immediate terminal re-render on palette change.

### v2.2.7
- **Desktop readiness** — single-instance lock, global hotkeys routed through xterm, submenu edge clamping, focus refresh for the Git panel, and Solarized Dark contrast fixes.
- **Mobile tabs and editor resilience** — mobile tab chrome aligned with desktop, and a native `<textarea>` fallback when CodeMirror cannot load.

### v2.2.6
- **Mobile ergonomics** — stopped the keyboard popping up while scrolling, stopped PTY resize churn during keyboard animation, docked the key ribbon above the keyboard, added a thumb-zone bottom bar with haptics, and turned context menus into bottom sheets.

### v2.2.5
- **SSH access (opt-in)** — one-time ed25519 keys for Termius/mobile/`ssh`, one-click setup checks with per-check fixes, and copy-ready LAN/Tailscale recipes. Server-enforced toggle, off by default.
- **Login and file properties** — Enter-to-unlock works on every PIN screen, and file permissions gained a live octal/symbolic decode.

### v2.2.4
- **Security hardening** — reflected XSS escaped in preview errors, raw-PIN path fails closed, PIN rotation persists before applying, and preview sockets are reaped on rotate/revoke.
- **Backend** — tunnel and upload SSRF closed, upload depth caps, zip bomb caps, git route guards, capped/sandboxed search, and new JSON body limits.
- **Frontend** — terminal title forwarding, streaming decode, paste/history fixes, forced re-login on revoke, tab state persistence, and WCAG-AA theme contrast.
- **CLI/infra** — `npm ci`, a systemd double-start guard, `=`-style flags, host-aware healthcheck, and a strict version/tag/README release gate.

### v2.2.3
- **Tabs** — pin protection, context menus, middle-click and right-click handling, and keyboard reachability.
- **File explorer** — audit pass over listing, selection and rows, plus zip/unzip jobs in the Transfer Center.
- **Settings, stats and docs** — settings audit corrections, terminal context-menu work, stats panel additions, and updated guides/screenshots.

### v2.2.2
- **Terminal directory follows `cd`** — "Go to terminal directory" resolves the session's live path via `/api/sessions/:id/cwd` instead of the stale launch directory.
- **Open files track external changes** — buffers re-stat every 10s: clean files auto-reload, dirty files keep your edits and raise a "Changed on disk" marker.
- **Dependency bumps** — `electron-builder`, `actions/checkout` and `actions/setup-node`.

### v2.2.1
- **Express 5** — upgraded with the new wildcard-route syntax; `/`, `/docs`, file/git/system APIs and the preview proxy smoke-tested.
- **Dependencies and automation** — current `node-pty`/`ws`, a clean `npm audit`, weekly Dependabot, a PR check workflow, and a CodeRabbit review config.

### v2.2.0
> Never tagged or published — this tree first shipped as v2.2.1; kept for history (as with the v2.1.x sections below).

- **Frontend split** — the single 10.5k-line `app.js` became 15 concern-sized scripts, moved verbatim with no behavior change.
- **tmux ownership tracking** — shutdown kills exactly the sessions this process created; a claim file arbitrates orphan sweeps between live siblings.
- **Readable long filenames** — rows truncate in the middle so the extension stays visible; selection reveals the full name.
- **Per-tab previews** — preview state is per file tab and the editor theme no longer leaks across tabs.
- **Dependency slimming and fixes** — stdlib zip code replaced two packages, stuck tunnel rows fixed, and build config moved to `electron-builder.yml`.

### v2.1.2
- **Zero install scripts** — the `postinstall` hook is gone (rebuild `node-pty` manually, repo-only); nothing executes at install time.
- **App preview hardening** — the `?token=` bearer is stripped before reaching your app, preview auth matches the main gate, cookies are port-scoped, and docs no longer claim proxied WebSocket hot-reload.
- **Per-instance tmux sessions** — `wt-webtun-<port>-<id>` so separate installs never adopt or kill each other's sessions.
- **Fixes** — the command library panel was inert, HTML preview renders through blob URLs, and Git panel actions share one row.

### v2.1.1
- **Transfer Center** — live uploads, downloads and copy/move jobs with real bytes, speed, ETA and per-job Stop/Dismiss.
- **Full HTML preview** — a Full mode beside Safe that renders files verbatim in an isolated opaque-origin frame with no app access.
- **Preview robustness** — URL rewriting skips `<script>` bodies, and a failed render explains itself instead of going blank.

### v2.1.0
> **First release since v2.0.4.** The 2.0.5 tree was never tagged or published, so its changes ship here — nothing was ever released under 2.0.5.

- **Full audit remediation** — all 113 actionable findings from the 2026-09-14 code review landed (25 deliberate behaviours, like empty-PIN-is-open, were left alone).
- **Security** — concurrent logins need approval, revoked sessions have their WebSockets actively closed, per-session rate limiters, archive-link refusal, and errors no longer leak absolute paths.
- **App preview** — served on an opaque origin under a sandbox policy, with normalized proxy errors and a new `PREVIEW_PORTS` allow-list.
- **File tabs** — open any file in its own live tab (Tile view shows several side by side); heavy viewers share one viewer; drafts and unsaved guards never diverge.
- **Editor & docs** — unsaved-draft restore on reopen, sandboxed EPUB previews, a keyboard-reachable tab strip, and the in-app guide at `/docs`.
- **Reliability & performance** — dead tunnels back off and give up, the history cap survives restarts, stats are cached and shared, and previews render on edit instead of polling.
- **Packaging, config and gates** — a version/lockfile/tag guard blocks stale publishes, safer setup/install/stop scripts, `ALLOWED_ORIGINS` and `PREVIEW_PORTS`, and JSON bodies capped at 2 MB.

### v2.0.0
- Launchpad home dashboard — zero-tab hero, recent commands launchable by number key, places, live system pulse, optional screensaver.
- Sessions — revocable per-device login tokens where a new login stays pending until an active session approves it, plus device revoke and PIN-rotation approval.
- Hardening — loopback-only first PIN setup, PIN required to kill processes, WebSocket brute-force throttle, opaque-origin previews, bounded retries, and output caps across uploads/downloads.
- Packaging — runtime state moved to `~/.config/webtun`, PWA update flow, Electron single-instance and sandbox, and license change to PolyForm Noncommercial (≤v1.5.6 stays MIT).

### v1.5.7
- Explorer overhaul — unified path bar, rich rows with thumbnails and dates, sortable sticky groups, skeleton loading, quick download and hover-peek bookmarks.
- Git mini-panel — branch, stash, discard, diffs, commit and push/pull with ahead/behind badges.
- Settings control deck — collapsible groups with live search and runtime PIN set/change/disable.
- Lock screen redesign, animated keep-awake indicator, PDF lazy rendering and download progress; dependency audit clean.

### v1.5.6
- Fixed preview for unsupported file types and for HTML; PDF/EPUB preview with vertical scroll, instant setup, and EPUB/PDF paging fixes.

### v1.5.5
- Explorer — full filesystem access by default, navigable symlinks, fixed 403 bounce on `..`, fixed breadcrumb/history desync and stale-closure bugs, rename dialog no longer closes on error.
- Settings — drawer flicker fixed via isolation hints and deferred `inert`/focus traps.
- Editor — `F11` fullscreen contained inside the terminal area instead of covering the sidebar or header.
- Terminal — removed the `Shift+F11` fullscreen mode.

### v1.5.4
- Security — path sandbox, symlink containment, traversal blocks, zip/unzip bomb guards, header sanitization, tunnel SSRF protection, and constant-time PIN comparison with per-IP rate limits.
- UI/UX — touch target sizing, ARIA roles and focus traps, pull-to-refresh, safe-area handling, and autosaved editor drafts.
- Explorer and editor — compact unified headers, middle-truncating file rows, and contained editor fullscreen with split support.
- System stats — per-row process kill with self/cloudflared protection; PWA stale-while-revalidate caching.

### v1.5.3
- Terminal session persistence without tmux (in-memory PTY on Windows and Linux); tabs survive reload on all platforms.

### v1.5.2
- Replaced native `confirm()` with a focus-trapped dialog; added explorer keyboard navigation, context-menu keyboard support, and a pull-to-refresh indicator.
- Typography — JetBrains Mono for code surfaces paired with IBM Plex Sans for chrome, plus an explicit Tokyo Night theme and `color-scheme` for all six.
- Accessibility — dialog semantics, toast icons, busy-spinner buttons, inline field errors, unsaved-changes indicators, skip link and landmark roles.
- Deferred CDN scripts for faster first paint; fixed the CodeMirror mode and addon-webgl load errors.

### v1.5.1
- Fixed command history saving terminal garbage and VT/ANSI reply bytes, and 401s on Cloudflare tunnel URLs.
- Fixed a CodeMirror `defineSimpleMode` error and console accessibility warnings; added a safe `localStorage` wrapper for Tracking Prevention.

### v1.5.0
- Initial release

---

## License

- Versions up to and including **v1.5.6**: MIT License.
- **v1.5.7 and later**: [PolyForm Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0) — free for noncommercial use (personal, research, education, charities, government).
- **Commercial use** needs a Pro or Team key: **Community** (free, noncommercial, 2 tunnels, 3 devices), **Pro** ($3/server/month, unlimited tunnels, SSH keys), **Team** ($19/admin/month, up to 10 admins, audit export). Keys work offline — paste one in Settings → Security → License. See `/docs` → Plans & license. For manual invoicing instead of self-serve checkout, contact [ptelgm.yt@gmail.com](mailto:ptelgm.yt@gmail.com). See [LICENSE](LICENSE).

---

<p align="center">
  <sub>Built by <a href="https://github.com/unn-Known1">Gaurang Patel</a> · PolyForm Noncommercial 1.0.0 (v1.5.7+; ≤v1.5.6 MIT)</sub>
</p>
