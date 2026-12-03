# WebTun — Future Features & Implementation Roadmap

**Version:** v2.4.4 (implemented from v2.4.3 baseline)  
**Date:** 2026-12-02  
**Status:** Implemented (F-01 through F-07, F-09 through F-11 complete; F-08 Phase 1 & Phase 2 complete, Phase 3 offline CM6 bundle swap tracked as follow-up).

This report documents the implemented roadmap features for WebTun along with their **verified requirements**, **implementation inventory**, **security safeguards**, and **verification status**.

---

## Global Requirements (Applies to Every Feature)

Every feature implemented against this codebase must satisfy these invariants:
- **Zero frontend bundler:** Vanilla classic `<script defer>` files under `public/js/` (must parse cleanly as classic scripts under `new vm.Script()` — no top-level ESM `import`/`export`), zero inline HTML handlers (`data-action` / `data-change-action` / `data-input-action` / `data-keydown-action` registered via `uiActions.register()` in `public/js/actions.js`, verified by `npm run check`).
- **PWA & Service Worker parity:** Every new script in `public/js/` must be added to `PRECACHE` in `public/sw.js` (or `lazyScripts` in `scripts/check-source.js`) and `CACHE` (`webtun-v*`) must be bumped.
- **Packaging & CI gates:** Register any new critical backend service (`lib/server/*.js`) or core frontend module in `REQUIRED` inside `scripts/ci-gate.js`. Never add npm `postinstall` scripts. If a new top-level runtime directory is added, update `"files"` in `package.json` and `electron-builder.yml`; any native `.node` addon must also be added to `asarUnpack` in `electron-builder.yml` and stay within `.github/workflows/build.yml` artifact size caps.
- **Service factory & shutdown lifecycle:** Backend modules in `lib/server/` must be factory functions receiving explicit dependencies (`app`, `checkPin`, `requirePinSet`, `rateLimiter`, `authRateLimiter`, `logAudit`, etc.) rather than importing `server.js`, and expose a `dispose()` method wired into `server.js` shutdown cleanup to release timers, watchers, and child processes.
- **Security defaults:** Protect all routes with `checkPin` (plus `requirePinSet` + `authRateLimiter` for privileged/mutating actions), sanitize errors via `sendErr()`, avoid shell interpolation (`spawnRead` with argument arrays), and never echo secrets in API responses or logs.
- **Core terminal stays free:** Commercial plan checks (`requirePro` / Team) gate only optional Pro/Team features — never basic terminal access.
- **Docs & test parity:** Update `public/docs.html` (TOC + section + `data-title` keywords, offline-safe, relative paths only) and keep `npm test` (`version:check`, `check`, `test:unit`, `test:smoke`) and `npm run test:e2e` passing.

---

## 1. High-Impact Product Features

### F-01. Named Cloudflare Tunnels & Alternative Tunnel Providers — ✅ Implemented

- **Implementation:** `lib/server/tunnels.js` (`mode: 'named'`, `TUNNEL_TOKEN` env passing, `sanitizeTunnelForClient()`, `GET /api/tunnel/providers`, `startNamedTunnel`), `server.js` (`CLOUDFLARE_TUNNEL_TOKEN` auto-start), `bin/webtun.js` (`--tunnel-token-file`), `.env.example`, `public/js/security.js`, `public/index.html`, `tests/future-features.test.js`.
- **Problem:** Quick tunnels (`trycloudflare.com`) generate a new random hostname on every restart, breaking mobile PWA home-screen bookmarks, Remembered Safe Browsers, and WebAuthn `rpId` stability (blocks F-05 over tunnels).

#### Requirements
- **Functional:**
  - Support token-based Named Cloudflare Tunnels (`cloudflared tunnel --no-autoupdate run`) alongside existing quick tunnels (`--url`).
  - Handle Named Tunnel lifecycle differences cleanly: `localUrl` is optional (ingress routes are configured in Cloudflare Zero Trust dashboard), `cloudflared` does **not** emit a `trycloudflare.com` URL, and readiness is detected from cloudflared's `Registered tunnel connection` log output instead of the quick-tunnel URL regex.
  - Generate stable internal IDs (e.g. `named-<8hex>`) and store a user-supplied `label` and optional `hostname` (for UI display/copy link and reachability probes).
  - Optional secondary provider detection for **Tailscale Serve / Funnel** (reusing existing Tailscale detection patterns in `lib/ssh-setup.js`).
- **Security & Storage:**
  - Inject `requirePinSet` and `logAudit` into `createTunnelService()` in `server.js` (neither is currently passed to `lib/server/tunnels.js`). Require PIN protection before starting a persistent public named tunnel.
  - Pass the tunnel token via child process `env: { ...process.env, TUNNEL_TOKEN: token }` (never as a CLI `--token` arg exposed in `ps` / `/proc/<pid>/cmdline`).
  - Persist named tunnel metadata in `DATA_DIR/.tunnels.json` (`0600` atomic write). Never write tokens to `tunnel-url.txt`, and strip `token` via `sanitizeTunnelForClient()` in `GET /api/tunnel` (return `tokenConfigured: true`).
  - Preserve Free-tier live tunnel caps (`lib/license.js`) and SSRF checks (`canonicalizeIp` / `isBlockedTunnelIp`) whenever a `localUrl` is provided.
  - Provide a 1-click prompt or automatic check to add the custom tunnel hostname to `ALLOWED_ORIGINS` (via existing `POST /api/policy`) if accessed behind a custom reverse proxy/origin.
- **CLI Safety:** Support `CLOUDFLARE_TUNNEL_TOKEN` env var and `--tunnel-token-file <path>` in `bin/webtun.js` (avoid encouraging inline `--tunnel-token` CLI flags that leak to process listings).
- **Dependencies:** Zero new npm packages (reuses on-demand `lib/cloudflared.js`).

#### Implementation Steps
1. **Wire missing dependencies (`server.js`, `lib/server/tunnels.js`):**
   - Pass `requirePinSet` and `logAudit` into `createTunnelService(options)`.
2. **Refactor tunnel lifecycle for dual modes (`lib/server/tunnels.js`):**
   - Extend `.tunnels.json` records with `mode: 'quick' | 'named'`, `label`, `hostname`, and server-only `token`.
   - Branch `POST /api/tunnel` on `mode === 'named'`: validate non-empty token format (length/charset), validate optional `hostname` (`https://…`), skip `url` requirement when dashboard-managed, spawn `cloudflared tunnel --no-autoupdate run` with `TUNNEL_TOKEN` in `env`, and resolve readiness on `Registered tunnel connection` (with 20 s timeout and clean kill on failure).
   - Update all 5 lifecycle helpers (`saveTunnels`, `loadTunnels`, `updateTunnelUrlFile`, `restartTunnel`, and `GET /api/tunnel`) so named entries restart with `TUNNEL_TOKEN` in `env`, skip `localUrl` HEAD probes when unset, probe `hostname` when provided, and never expose `token`.
   - Add `GET /api/tunnel/providers` reporting `cloudflared` and `tailscale` availability.
3. **CLI & `.env` (`bin/webtun.js`, `.env.example`):**
   - Add `CLOUDFLARE_TUNNEL_TOKEN` and `--tunnel-token-file <path>` (respecting `splitEq` `--flag=value` parsing) for headless/systemd auto-start.
4. **Frontend UI (`public/index.html`, `public/js/settings.js` / `misc.js`, `public/css/styles.css`):**
   - Add `Quick` / `Named` mode toggle inside Settings → Tunnels with Label, Custom URL (optional), and Token (password input, cleared after submit) fields, wired via `uiActions.register()`.
   - Render mode badge (`Named` vs `Quick`), stable URL copy action, and optional `ALLOWED_ORIGINS` hint.
5. **Docs & Tests:**
   - Update `public/docs.html` and `README.md`.
   - Add unit tests in `scripts/test.js` covering token redaction in `GET /api/tunnel`, `tunnel-url.txt` hygiene, named-tunnel readiness/restart logic, and invalid token/hostname rejection.

#### Verification Criteria
- `GET /api/tunnel` and `tunnel-url.txt` never contain raw token bytes; `ps aux` does not show the token.
- Named tunnel survives WebTun restart and network blips with exponential backoff and retains its stable hostname.

---

### F-02. Docker / Podman & Systemd Services Panel — ✅ Implemented

- **Implementation:** `lib/server/services.js` (NDJSON container listing, `systemctl` user/system units, strict ID/unit regex validation, capped SSE logs, single-use 30 s `exec-ticket`), `lib/server/terminal.js` (`?execTicket=` container PTY spawn), `server.js`, `public/js/services.js`, `public/js/terminal.js`, `public/js/tabs.js`, `public/index.html`, `scripts/ci-gate.js`, `tests/future-features.test.js`.
- **Problem:** Homelab and server-admin users have System Stats and Listening Ports, but must still drop into a shell to inspect containers/services, stream service logs, restart units, or exec into a container.

#### Requirements
- **Functional:**
  - Auto-detect available runtimes (`docker`, `podman`, `systemctl` system & `--user`) and cache detection for 60 s; fail gracefully when none exist.
  - Display filterable tables for Containers (name, image, state, ports, uptime) and Systemd Units (unit, scope `system`/`user`, active/sub state, description).
  - Actions: **Start**, **Stop**, **Restart** (with two-step confirmation for Stop/Restart), **Live Logs** (SSE stream), and **Exec Shell** (opens a terminal tab attached to the container).
- **Security:**
  - All routes under `checkPin`; mutating actions (`start`/`stop`/`restart`) and `exec-ticket` minting require `requirePinSet` + `authRateLimiter` (and `requireRole('operator', 'admin')` once F-06 lands), logged via `logAudit()`.
  - Validate container IDs/names and systemd unit names against strict allow-list regexes (`^[a-zA-Z0-9][a-zA-Z0-9_.@-]{0,127}$`). Zero shell interpolation (`spawnRead` argument arrays only).
  - **Safe Exec Handshake:** Do **not** let WebSocket clients pass arbitrary shell commands. Instead, `POST /api/services/containers/:id/exec-ticket` mints a single-use, 30 s TTL ticket bound to `req.authToken` and the validated container ID/runtime; the WS upgrade exchanges that ticket to spawn `docker`/`podman exec -it <id> /bin/sh -c "command -v bash >/dev/null && exec bash || exec sh"` via `node-pty` (bypassing `tmux` session adoption).
  - Cap concurrent log streams (e.g., max 4 per session, 16 globally) and kill child processes immediately on `req.on('close')` and server `dispose()`.
- **Portability Edge Cases:**
  - Use `docker ps -a --format '{{json .}}'` parsed as **NDJSON** (line-by-line) rather than `--format json` (which fails on Docker <23).
  - Pass `--no-pager` to `systemctl` and `journalctl`; distinguish `systemctl --user` (controllable by non-root WebTun user) from system units (which may be read-only without polkit/sudo — surface clear permission feedback instead of generic 500 errors).
- **Dependencies:** Zero new npm packages.

#### Implementation Steps
1. **Backend service factory (`lib/server/services.js`):**
   - Implement `createServicesService({ app, checkPin, requirePinSet, rateLimiter, authRateLimiter, spawnRead, logAudit, sendErr })` with `dispose()` killing all active log stream child processes.
   - Add routes:
     - `GET /api/services/status` (available runtimes + scopes)
     - `GET /api/services/containers` (`docker`/`podman ps -a --format '{{json .}}'` NDJSON parse)
     - `POST /api/services/containers/:id/:action` (`start|stop|restart`)
     - `GET /api/services/containers/:id/logs` (SSE stream via `docker/podman logs -f --tail 200`)
     - `POST /api/services/containers/:id/exec-ticket` (mints single-use 30 s exec ticket bound to `req.authToken`)
     - `GET /api/services/units?scope=user|system` (`systemctl list-units --type=service --all --no-pager --no-legend`)
     - `POST /api/services/units/:name/:action` (`start|stop|restart`)
     - `GET /api/services/units/:name/logs` (SSE stream via `journalctl -u <name> -f -n 200 --no-pager`)
   - Wire `createServicesService` in `server.js` (and register `lib/server/services.js` in `scripts/ci-gate.js`).
2. **Terminal Exec ticket exchange (`lib/server/terminal.js`):**
   - Support `?execTicket=<id>` on WS upgrade: verify ticket matches `req.authToken`, consume once, and spawn the validated container exec PTY directly (no tmux wrapping).
3. **Reusable Live Log Stream UI (`public/js/editor-panel.js`, `public/js/services.js`):**
   - Extract a path-agnostic live-log SSE viewer helper (decoupled from `panelState.path` in `/api/files/tail`) so both file tailing and container/unit log streaming share Pause/Resume/Clear/Autoscroll logic.
   - Create `public/js/services.js` + drawer/modal markup in `public/index.html` (reachable from overflow menu & Launchpad), register `data-action` handlers, add to `PRECACHE`, and bump `CACHE` in `public/sw.js`.
4. **Docs & Tests:**
   - Update `public/docs.html` and add unit tests in `scripts/test.js` covering NDJSON parsing, ID/unit injection rejection, ticket replay/expiry, and SSE child-process cleanup on abort.

#### Verification Criteria
- Container IDs or unit names with metacharacters (`;`, `$(…)`, `..`) return HTTP 400.
- Exec tickets cannot be reused or redeemed by a different `authToken`.
- Closing the logs drawer terminates the underlying `docker logs`/`journalctl` PID immediately.

---

### F-03. Unified Command Palette (Upgrading the Existing `Ctrl+K` / `Ctrl+P` Finder) — ✅ Implemented

- **Implementation:** `public/js/palette.js` (zero-char recents/tabs/commands, fuzzy scoring, `>` `@` `:` `#` `/` prefix filters, incremental `/api/search` merge), `public/js/misc.js` (legacy finder removed), `public/index.html`, `public/css/styles.css`, `public/sw.js` (`webtun-v60`), `scripts/ci-gate.js`.
- **Problem:** WebTun already has a Fuzzy Finder (`#finder-overlay` in `public/js/misc.js:157-277`) bound to `Ctrl+K` / `Cmd+K` and `Ctrl+P` (with `settings.passCtrlK` and `Ctrl+Shift+K` TUI pass-through in `public/js/terminal.js:745, 1571`), **but** it currently requires typing ≥2 characters, waits 200 ms for a server `/api/search` round-trip before rendering anything, and only surfaces files plus two hardcoded entries ("Terminal Sessions" and "Listening Ports").

#### Requirements
- **Functional:**
  - **Unify, do not duplicate:** Upgrade `#finder-overlay` (preserving `Ctrl+K` / `Cmd+K`, `Ctrl+P`, `settings.passCtrlK`, and `Ctrl+Shift+K` TUI pass-through — zero conflicting modals).
  - **Zero-latency local results on open (`q === ''`):** Immediately show recent tabs, recent commands, and top workspace actions without waiting for `/api/search`.
  - **Multi-provider fuzzy indexing:**
    1. Open tabs (terminals, files, previews — switch & focus)
    2. Registered workspace commands/actions (declarative command catalog with label, category, shortcut hint, `when` predicate, and `uiActions` target)
    3. Command library snippets & recent command history (insert/run in active terminal)
    4. Listening ports (open App Preview tab) and Git branches (switch branch when inside a repo)
    5. Themes (instant switch)
    6. Async workspace file search (`/api/search`, merged incrementally without clobbering the user's active arrow-key selection)
  - Support optional prefix filters (`>` commands, `@` tabs, `:` ports, `/` files, `#` git branches).
- **Accessibility & UX:** Maintain `openOverlay('finder-overlay')` dialog semantics, `aria-activedescendant`, `role="listbox"` / `role="option"`, `Home`/`End` navigation, and focus restoration back to the active terminal or CodeMirror view on close.
- **Dependencies:** Zero external libraries.

#### Implementation Steps
1. **Extract & upgrade palette engine (`public/js/palette.js`, `public/js/misc.js`):**
   - Move `openFinder()` / `doFinderSearch()` / `finderKeydown()` from `public/js/misc.js` into a focused `public/js/palette.js` (keeping global `openFinder` compatibility for existing bindings and tests).
   - Implement a fast subsequence + word-boundary fuzzy scorer and a `registerPaletteProvider(id, { prefix, priority, getItems })` registry.
   - Define a declarative command catalog referencing existing `uiActions` / handlers (`new-tab`, `toggle-tiles`, `open-settings`, `open-shortcuts`, `open-ports`, `open-sessions`, `open-services`, `toggle-git`, `toggle-broadcast-input`, etc.).
2. **Incremental async merge:**
   - Render synchronous local providers immediately on every keystroke (`input` event), while keeping the existing 200 ms debounced + `AbortController`-guarded `/api/search` call appending a "Files" group without resetting `finderIdx` if the user already navigated.
3. **Markup, Styles & SW (`public/index.html`, `public/css/styles.css`, `public/sw.js`):**
   - Add subtle category headers and prefix-hint chips inside `#finder-overlay` (zero-pill rectangular design tokens, IBM Plex Sans labels + JetBrains Mono paths/shortcuts, responsive bottom-sheet on mobile).
   - Register `/js/palette.js` in `PRECACHE` and bump `CACHE` in `public/sw.js`.
4. **Docs & Tests:**
   - Update `public/docs.html` and `#shortcuts-overlay`.
   - Update/add Playwright E2E specs verifying `Ctrl+K` zero-char open, `>` command filtering, tab switching, `settings.passCtrlK` pass-through, and focus restoration.

#### Verification Criteria
- Opening `#finder-overlay` immediately displays local tabs/actions with 0 network latency.
- Existing `passCtrlK` and `Ctrl+Shift+K` TUI pass-through tests continue to pass unchanged.

---

### F-04. Multi-Server Hub / Host Switcher — ✅ Implemented

- **Implementation:** `lib/server/audit.js` (`GET/POST /api/hosts` atomic `0600` to `hosts.json`, SSRF-guarded `POST /api/hosts/ping`), `public/js/hosts.js`, `public/js/launchpad.js`, `public/js/core.js`, `public/index.html`, `electron/main.js` & `electron/preload.js` (origin-guarded `hosts:probe`, `hosts:switch`, `hosts:openWindow`), `tests/future-features.test.js`.
- **Problem:** Users managing multiple WebTun servers (homelab, cloud VPS, workstation) must juggle separate URLs and browser tabs manually.

#### Requirements
- **Functional:**
  - Saved-hosts registry storing `{ id, name, url, tags, color, lastConnectedAt }` — **never** storing raw PINs or session tokens for other hosts.
  - Accessible from the Launchpad ("Servers" card) and top-bar hostname dropdown switcher.
  - **Cross-device sync:** Follow the existing `/api/library` and `/api/bookmarks` pattern in `lib/server/audit.js` (`DATA_DIR/hosts.json`, `0600` atomic write, `GET/POST /api/hosts`) so a user's saved hosts sync across desktop and mobile browsers (with `safeStorage` `wt-hosts` local cache).
- **Browser CORS & Mixed-Content Reality:**
  - Direct browser `fetch()` probes to other WebTun origins will fail under **CORS** (and HTTP LAN targets from an HTTPS tunnel fail under **Mixed Content**).
  - Therefore:
    - **Web browser mode:** Do not spam failing cross-origin fetches; display saved hosts as instant switch/open targets (navigating or opening a new tab, each origin keeping its own auth/safe-browser state), with optional server-side reachability ping **only** when explicitly requested (`POST /api/hosts/ping`, strictly gated by `checkPin`, `rateLimiter`, `ALLOW_FULL_FS=true`, and `isBlockedTunnelIp()` SSRF validation).
    - **Electron desktop mode:** Perform health/latency probes (`GET /api/auth/required`, 3 s timeout) from the **Electron Main process** via IPC (no CORS/Mixed-Content restrictions) and allow switching active host views cleanly.
- **Security (Electron Origin Isolation):**
  - Validate host URLs (`http:` / `https:` only; reject `javascript:`, `file:`, `data:`, embedded credentials).
  - **Critical Electron boundary:** When Electron displays a remote WebTun origin, restrict local-host-only IPC channels (e.g., local server lifecycle, native host filesystem paths) in `electron/main.js` by checking `event.senderFrame.url` matches the local `127.0.0.1:<localPort>` origin so a compromised remote host can never invoke local Electron privileges.

#### Implementation Steps
1. **Server-side host bookmark sync (`lib/server/audit.js`):**
   - Add `GET /api/hosts` and `POST /api/hosts` (max 100 entries, URL protocol/length validation, `DATA_DIR/hosts.json` atomic `0600` write), mirroring `/api/bookmarks`.
   - Optionally add `POST /api/hosts/ping` (`checkPin`, `rateLimiter`, SSRF-checked via `isBlockedTunnelIp` + 3 s timeout, HEAD/GET `/api/auth/required` only).
2. **Frontend switcher (`public/js/hosts.js`, `public/js/launchpad.js`, `public/index.html`, `public/sw.js`):**
   - Build `hosts.js` with CRUD UI, inline URL validation (`showFieldError`), Launchpad Servers card, and header hostname dropdown.
   - Precache `/js/hosts.js` and bump `CACHE` in `public/sw.js`.
3. **Electron IPC & origin-guarded switcher (`electron/main.js`, `electron/preload.js`):**
   - Add origin-checked IPC handlers (`hosts:probe`, `hosts:switch`, `hosts:openWindow`) preserving `contextIsolation: true` and `nodeIntegration: false`.
4. **Docs & Tests:**
   - Update `public/docs.html`; unit test host URL validation, `/api/hosts` caps, and Electron origin-guard logic.

#### Verification Criteria
- Non-HTTP(S) URLs and URLs containing credentials are rejected with HTTP 400 and inline UI errors.
- Remote origins loaded in Electron cannot invoke local-only IPC channels.

---

## 2. Auth, Security & Team Readiness

### F-05. Passkeys / WebAuthn Biometric Unlock — ✅ Implemented

- **Implementation:** `lib/webauthn.js` (zero-dep CBOR + COSE→SPKI verifier for ES256/RS256/EdDSA, single-use 2-min challenges, `TRUST_PROXY`-aware origin/`rpId` check rejecting raw IP literals, `signCount` regression check, `0600` persistence), `lib/server/auth.js` (7 `/api/auth/webauthn/*` routes + optional `revokePasskeys` on PIN change), `public/js/security.js`, `public/js/core.js`, `public/index.html`, `scripts/ci-gate.js`, `tests/future-features.test.js`.
- **Problem:** Entering a PIN repeatedly on mobile PWAs or desktop browsers adds friction compared to Face ID, Touch ID, or Windows Hello.

#### Requirements
- **Functional:**
  - Register, label, list, and revoke one or more Passkeys in Settings → Security (requires active authenticated session + PIN set).
  - Show "Unlock with Passkey" on the lock screen only when `window.PublicKeyCredential` is present, the page is in a secure context (`https:` or `localhost` — **not** raw LAN IP addresses, which W3C WebAuthn forbids as `rpId`), and at least one credential exists for the current `rpId`.
  - Keep PIN as the bootstrap and recovery path (no cloud IdP required; works 100% offline/LAN).
- **Security & Cryptographic Requirements:**
  - **Algorithm coverage:** Must verify **ES256 (-7 / P-256)**, **RS256 (-257 / RSA PKCS#1 v1.5 — required for Windows Hello / many TPMs)**, and **EdDSA (-8 / Ed25519)** using Node's native `node:crypto` (`crypto.createPublicKey` + `crypto.verify`).
  - **Challenge & replay protection:** Issue 32-byte `crypto.randomBytes(32)` challenges stored in memory with 2-minute TTL, bound to `rpId` and `purpose` (`register` vs `login`), and deleted immediately on first verification attempt.
  - **Assertion verification:** Verify `clientDataJSON` (`type`, `challenge`, exact `origin`), `authenticatorData` (`SHA-256(rpId)` match, User Present `UP` bit set, `UV` recorded), and `signCount` monotonic increase (when non-zero, flagging potential cloned authenticators).
  - **Reverse proxy compatibility:** Respect `TRUST_PROXY=true` (`X-Forwarded-Proto` + `Host`) when computing expected `origin` and `rpId`, otherwise HTTPS tunnels/reverse proxies will fail origin matching.
  - **Registration options:** Use `attestation: 'none'`, `authenticatorSelection: { residentKey: 'preferred', userVerification: 'preferred' }`, and pass `allowCredentials` filtered by current `rpId` on login.
  - **Session & PIN-rotation policy:** A verified Passkey assertion proves possession of a previously registered credential, so it mints an `active` revocable 64-hex session token directly (bypassing pending-device approval). PIN rotation offers an explicit checkbox to either preserve or revoke registered Passkeys (audited via `logAudit()`).
  - **Storage:** Persist public keys and metadata in `DATA_DIR/.webauthn.json` (`0600` atomic write). Never store private keys (they never leave the authenticator).
  - **Dependency on F-01:** Document clearly that WebAuthn credentials bind to `rpId`, so Cloudflare Tunnel users should pair Passkeys with **F-01 Named Tunnels** (quick `trycloudflare.com` subdomains change on restart).

#### Implementation Steps
1. **Pure-Node WebAuthn verifier (`lib/webauthn.js`):**
   - Implement minimal CBOR decoder (supporting maps, byte strings, ints, arrays for COSE public keys & `attestationObject`), COSE → SPKI/JWK conversion for `ES256`, `RS256`, and `EdDSA`, and `node:crypto` signature verification.
   - Implement challenge store (TTL + max cap to prevent memory DoS) and atomic `0600` persistence for `DATA_DIR/.webauthn.json`.
   - Register `lib/webauthn.js` in `scripts/ci-gate.js`.
2. **Auth endpoints (`lib/server/auth.js`):**
   - `GET /api/auth/webauthn/status` (unauthenticated `{ supported, available, count, rpId }` — returns `supported: false` for raw IP hosts)
   - `POST /api/auth/webauthn/register/options` & `POST /api/auth/webauthn/register/verify` (`checkPin`, `requirePinSet`, `authRateLimiter`)
   - `POST /api/auth/webauthn/login/options` & `POST /api/auth/webauthn/login/verify` (`authRateLimiter` — mints `active` session token + audits `auth.webauthn.login`)
   - `GET /api/auth/webauthn/credentials` & `DELETE /api/auth/webauthn/credentials/:id` (`checkPin`, `authRateLimiter`)
3. **Frontend UI (`public/js/security.js`, `public/index.html`):**
   - Add Base64URL helpers, lock-screen "Unlock with Passkey" button (`navigator.credentials.get()`), and Settings → Security Passkeys list (`navigator.credentials.create()`, device label, created/last-used timestamps, revoke button).
4. **Docs & Tests:**
   - Document HTTPS/`localhost`/Named-Tunnel `rpId` rules in `public/docs.html`.
   - Unit test CBOR/COSE decoding for ES256 + RS256 + EdDSA, challenge expiry/replay rejection, `origin`/`rpIdHash` mismatch, and `signCount` regression in `scripts/test.js`.

#### Verification Criteria
- Replaying a captured valid WebAuthn assertion fails immediately.
- ES256 (Touch ID / Face ID / YubiKey) and RS256 (Windows Hello) assertions verify cleanly with zero external crypto dependencies.
- Plain HTTP LAN IP access hides Passkey UI cleanly and falls back to PIN without console errors.

---

### F-06. Per-User Identities, RBAC & Enhanced Audit Export (Team Tier) — ✅ Implemented

- **Implementation:** `lib/server/auth.js` (opt-in `.users.json` salted `scryptSync` accounts, `admin`/`operator`/`viewer` roles, last-admin guard, Team seat cap, `requireRole`/`isViewerReq`/`wsRoleAllowed`), `lib/server/paths.js` (`{ confine }` for viewers), `lib/server/files.js`, `lib/server/git.js`, `lib/server/terminal.js`, `lib/server/tunnels.js`, `lib/server/audit.js` (`csvSafeCell()`, `role`/`actor`/`action`/`from`/`to` export filters), `public/js/core.js`, `public/js/security.js`, `public/css/styles.css`, `tests/future-features.test.js`.
- **Problem:** Team licensing advertises up to 10 admins and audit exports, while authentication currently uses a single shared PIN. *(Note: `GET /api/audit/export?format=csv|json` already exists in `lib/server/audit.js:145`, but lacks per-user `actor`/`role` attribution, query filters, and CSV spreadsheet formula-injection neutralization.)*

#### Requirements
- **Functional:**
  - Opt-in multi-user mode (dormant by default; single-PIN Community installs behave identically until users are created).
  - Three roles:
    - `admin`: full access (terminal, files, git, SSH, tunnels, services, security, users, policy, billing, shutdown).
    - `operator`: terminal, files, git, previews, services; blocked from PIN/user management, SSH provisioning, tunnel creation/deletion, policy/audit clearing, license/billing, and server shutdown.
    - `viewer`: read-only file browser/viewer, Git status/diff/log, system stats, and read-only log/FS events; **blocked** from PTY WebSocket spawn/write, file write/upload/delete/rename/zip, Git mutations, and settings mutations; **strictly confined** to `WORKSPACE_ROOT` via `pathContained()` even when `ALLOW_FULL_FS=true`.
  - Refuse deleting or demoting the last remaining `admin` user (`400 Cannot remove last admin`).
  - Extend `describeChanger(req)` in `lib/server/auth.js:705` to include `username` + `role` alongside `device`, enriching every existing `logAudit()` call automatically.
  - Upgrade existing `GET /api/audit/export` (`lib/server/audit.js:145`) to support `?format=csv|json&actor=&role=&action=&from=&to=`, include `role` column, and neutralize CSV formula prefixes (`=`, `+`, `-`, `@`, `\t`, `\r`) by prefixing a single quote before quoting.
- **Security & Backward Compatibility:**
  - Hash user credentials with `crypto.scryptSync(secret, salt, 64)` + per-user 16-byte random salt and `crypto.timingSafeEqual`; persist in `DATA_DIR/.users.json` (`0600` atomic write).
  - **Legacy raw-PIN handling (`lib/server/auth.js:317`):** Legacy root-PIN requests (`req.authSession === null`) map to `role: 'admin'` only when multi-user mode is off (or explicitly allowed for loopback); once multi-user mode is enabled, remote raw-PIN bypass is disabled for non-admin identities.
  - Enforce `requireRole(...)` on **both** Express routes and WebSocket upgrades (`server.js` / `lib/server/terminal.js`), plus preview capability minting (`lib/server/preview-auth.js`).
  - Gate >1 named user behind Team license seat limits (`lib/license.js`) when `WEBTUN_LICENSE_PUBLIC_KEY` is configured (dormant otherwise).

#### Implementation Steps
1. **User store & role middleware (`lib/server/auth.js`):**
   - Add `DATA_DIR/.users.json` persistence, scrypt verification, `requireRole(...roles)` middleware, and admin-only routes `GET/POST/PATCH/DELETE /api/auth/users` (with last-admin guard and license seat check).
   - Extend `POST /api/auth` to accept optional `{ username, pin, device }`, attach `{ userId, username, role }` to `req.authSession`, and update `describeChanger(req)`.
2. **Enforce RBAC across routes, WS & path confinement (`server.js`, `lib/server/files.js`, `lib/server/git.js`, `lib/server/terminal.js`, `lib/server/tunnels.js`, `lib/server/audit.js`):**
   - Apply `requireRole('admin')` to `/api/pin*`, `/api/policy`, `DELETE /api/audit`, `/api/ssh/*`, `/api/tunnel*`, `/api/license*`, `/api/billing/*`, `/api/system/kill`, `/api/system/shutdown`.
   - Apply `requireRole('operator', 'admin')` to mutating file/git/library/bookmark/service routes and PTY WebSocket upgrades.
   - Pass `req.authSession.role === 'viewer'` into `paths.js` resolution to force `pathContained()` confinement on `viewer` reads.
3. **Harden & extend audit export (`lib/server/audit.js`):**
   - Record `role` on new audit entries; update `GET /api/audit/export` with filter query params, `role` column, and spreadsheet formula-injection neutralization in `csvEsc`.
4. **Frontend UI (`public/js/security.js`, `public/js/core.js`, `public/index.html`):**
   - Show Username input on the lock screen when `/api/auth/required` reports `multiUser: true`.
   - Store current `sessionRole` from `/api/auth/me` to cleanly hide/disable write controls for `viewer` sessions (UI polish only — server remains authoritative).
   - Add Team Users management UI and filtered CSV/JSON export controls in Settings → Security.
5. **Docs & Tests:**
   - Update `public/docs.html` and add a full RBAC authorization matrix test suite in `scripts/test.js` (including CSV formula-injection neutralization and `viewer` workspace-escape rejection).

#### Verification Criteria
- `viewer` tokens receive HTTP 403 on all write/git-mutate/SSH/settings routes, fail PTY WebSocket upgrades, and cannot read paths outside `WORKSPACE_ROOT`.
- Deleting the last admin returns HTTP 400; CSV export neutralizes `=CMD(...)` / `+1` / `-1` / `@SUM(...)` cells.

---

## 3. Architecture, Editor & Tiles Mode Enhancements

### F-07. Push-Based File & Editor Sync (`fs.watch`) — ✅ Implemented

- **Implementation:** `lib/server/file-watcher.js` (ref-counted parent-directory `fs.watch`, 200 ms debounce, stat verification, 64 global / 16 per-client caps, `fallback` signal, `dispose()`), `lib/server/files.js` (`GET /api/files/events` SSE + `POST /api/files/watch`), `public/js/editor-panel.js`, `public/js/files.js`, `public/js/core.js`, `scripts/ci-gate.js`, `tests/future-features.test.js`.
- **Problem:** Directory refresh and open-file external-change detection currently poll every 10 seconds (`PERFORMANCE_IMPROVEMENTS.md`, P-017).

#### Requirements
- **Transport Architecture (Critical — Zero-Terminal-Tab Case):**
  - WebTun only opens a WebSocket when a **terminal tab** is open (`type: 'term'`). Users browsing files or editing File Tabs with zero terminal tabs have **no active WebSocket**.
  - Therefore, deliver push events over a dedicated **SSE stream** (`GET /api/files/events?dir=...&files=...`, matching the existing `/api/files/tail` SSE pattern and working cleanly for both zero-terminal workspaces and `viewer` RBAC roles).
- **Linux Atomic-Save Reliability (Critical):**
  - Atomic saves (`write tmp → rename`, used by WebTun, `vim`, and `git checkout`) replace a file's inode and silently break direct `fs.watch(filePath)` handles on Linux.
  - Always watch the **parent directory** (`path.dirname(filePath)`) and filter events by `filename === path.basename(filePath)`, then `fsPromises.stat()` to confirm `mtimeMs`/`size` actually changed.
- **Resource Caps & Fallback:**
  - Ref-count shared directory watchers across sessions; enforce strict global (max 64) and per-session (max 16) watcher caps so WebTun never hits `EMFILE` / Linux `inotify` `ENOSPC`.
  - Debounce bursty directory events (200 ms per watched dir).
  - On watcher error (`ENOSPC`, NFS/SMB, unsupported OS) or SSE disconnect, emit `watchFallback: true` and seamlessly resume the existing 10 s polling timer.
  - Enforce `pathContained()` when `ALLOW_FULL_FS=false` (or `viewer` role); never trigger "Changed on disk" for WebTun's own saves (keep `editor-buffers.js` saving-state skip + post-write `mtime` refresh).
- **Dependencies:** None (Node built-in `fs.watch`).

#### Implementation Steps
1. **Ref-counted watcher service (`lib/server/file-watcher.js`):**
   - Implement `createFileWatcherService({ resolvePath, maxGlobalWatchers: 64, maxSessionWatchers: 16 })` watching parent directories with 200 ms debounce, stat verification, error fallback events, and `dispose()` closing every watcher cleanly.
   - Register `lib/server/file-watcher.js` in `scripts/ci-gate.js`.
2. **SSE endpoint (`lib/server/files.js`, `server.js`):**
   - Add `GET /api/files/events` (`checkPin`) accepting `dir` and up to 10 open `file` paths (or pairing with `POST /api/files/watch` to update subscriptions dynamically without reconnecting SSE), emitting `dir-changed`, `file-changed`, and `fallback` SSE events, with 25 s heartbeat comments and full cleanup on `req.on('close')`.
3. **Frontend integration (`public/js/files.js`, `public/js/editor-panel.js`, `public/js/core.js`):**
   - Open SSE stream after unlock; pause the 10 s `fileWatch` / `openFileWatcher` polling intervals while SSE is connected and healthy; automatically re-enable polling if SSE errors or sends `fallback`.
   - Route `file-changed` into the existing clean-auto-reload / dirty-cyan-badge logic in `editor-panel.js` without bypassing `editor-buffers.js` revision guards.
4. **Tests:**
   - Unit test parent-dir atomic-rename detection, global/per-session cap enforcement, debounce coalescing, disconnect cleanup, and `ENOSPC` fallback in `scripts/test.js`.

#### Verification Criteria
- Modifying an open file from a shell (including atomic rename via `mv`/`vim`) updates a clean editor tab within ~300 ms even when zero terminal tabs are open.
- Exceeding watcher caps degrades gracefully to 10 s polling with zero unhandled errors.

---

### F-08. Large-Workspace Scaling & Editor Modernization — 🟡 Phase 1 & Phase 2 Implemented (Phase 3 Pending Offline CM6 Vendoring)

- **Implementation:**
  - **Phase 1 (Complete):** Windowed file-list virtualization (≥200 items, cached `div._refs`) in `public/js/files.js` + `.vfl-spacer` in `public/css/styles.css`; lazy `IntersectionObserver` DOCX embedded image hydration and progressive 200-row chunked XLSX/CSV rendering in `public/js/viewers.js`.
  - **Phase 2 (Complete):** Uniform editor adapter layer (`window.WebTunEditorAdapter` in `public/js/editor-adapter.js`, precached in `public/sw.js` and wired into `public/js/editor-panel.js`).
  - **Phase 3 (Deferred follow-up):** Building and vendoring an offline classic-JS IIFE CodeMirror 6 bundle (`public/vendor/cm6/`) requires external npm/esbuild packaging outside the runtime repo; the Phase 2 adapter isolates the eventual swap cleanly.
- **Problem:** Directories with thousands of entries build full DOM trees (`P-027`) with repeated per-row DOM lookups (`P-023`/`P-024`), EPUB/Office viewers render whole documents (`P-026`, whereas PDF already uses `_pdfLazyObserver`), and CodeMirror 5 is in maintenance mode with weaker mobile touch editing. *(Note: Lazy CodeMirror release `P-025` is already shipped via `releaseTabEditor()` in `public/js/file-tabs.js:528`.)*

#### Requirements
- **Phase 1 — Virtualized File Explorer & Viewer Pagination:**
  - Windowed row virtualization in `#file-list` keeping <60 rendered DOM rows even for 10,000+ entries.
  - Refactor selection (`Shift+Click` range select), keyboard navigation (`ArrowUp`/`ArrowDown`/`Home`/`End`), inline rename, drag-and-drop, and sticky Folders/Files section headers to operate on **model indices** (`filteredFiles[idx]`) rather than `querySelectorAll('.file-row')`.
  - Cache direct sub-element refs (`row._nameEl`, `row._metaEl`, `row._thumbEl`) on recycled row nodes (`P-023`/`P-024`).
  - Add page/chapter windowing for Office/EPUB viewers (`public/js/viewers.js`) matching the existing PDF `_pdfLazyObserver`.
- **Phase 2 — CodeMirror 5 → CodeMirror 6 Migration:**
  - Preserve all 13 syntax modes (JS, Python, HTML, XML, CSS, C-like, Shell, Markdown, YAML, SQL, Go, Rust, Properties), Find/Replace/Go-to-Line, Word Wrap, Tab Size, merge-conflict 1-click actions, all 9 themes, dual-surface `editor-buffers.js` handover, and `<textarea>` fallback.
  - **Classic-script & CI-gate compatibility (Critical):** Both `scripts/check-source.js` and `scripts/ci-gate.js` parse bundled `.js` files with `new vm.Script()` (classic script mode, rejecting ESM `import`/`export`). Any vendored CM6 bundle MUST be built via an offline maintainer script (`scripts/vendor-cm6.js`) as a **classic IIFE/UMD script** (exposing `window.WebTunCM6`) stored in `public/vendor/` — never adding a dev-time bundler — and stay well under Electron size budgets.

#### Implementation Steps
1. **Phase 1 — Virtualized File List (`public/js/files.js`, `public/css/styles.css`):**
   - Introduce fixed-height virtual scroller (spacer + recycled viewport pool + 10-row overscan) preserving sticky Folders/Files headers.
   - Move selection/keyboard focus tracking to item path/index state; attach recycled sub-element refs directly on row elements and revoke thumbnail blob URLs on row recycle.
2. **Phase 2 — Editor Adapter Layer (`public/js/editor-adapter.js`, `public/js/editor-panel.js`, `public/js/file-tabs.js`):**
   - Extract a thin uniform editor adapter (`createCodeEditor(el, opts)` exposing `getValue`, `setValue`, `getCursor`, `setCursor`, `getHistory`, `setHistory`, `setTheme`, `refresh`, `destroy`, `openSearch`, `focus`) backed initially by CM5.
3. **Phase 3 — Vendored CM6 Swap (`scripts/vendor-cm6.js`, `public/vendor/`, `public/index.html`, `public/sw.js`):**
   - Build an offline maintainer-only script producing a single classic-JS vendored CM6 bundle + language packs under `public/vendor/cm6/`, swap the adapter backend, update `public/sw.js` `PRECACHE`/`CACHE`, and verify `npm run check` + `scripts/ci-gate.js`.
4. **Tests:**
   - Benchmark 10,000-entry directory render (<50 ms) and scroll FPS; run full editor Playwright regression suite (slow saves, draft recovery, panel↔tab handover, merge conflicts, fallback textarea, mobile touch selection).

#### Verification Criteria
- A 10,000-file directory renders <60 DOM rows at once with working keyboard nav, sticky headers, and `Shift+Click` range selection.
- `npm run check` and `scripts/ci-gate.js` pass with zero ESM parse errors and within Electron size caps.

---

### F-09. Tiles Mode — Remaining UX Enhancements — ✅ Implemented

- **Implementation:** `public/js/tabs.js` (`tilesLayout` `grid|columns|rows|main-side` persisted in `wt-tiles-mode`, `cycleTilesLayout()`, `syncTileActiveStates()` with roving `tabindex`), `public/index.html` (More menu layout control), `public/css/styles.css` (layout grid rules, inactive tile dimming, compact `.file-tab-card` in tiles mode, `@media (max-width: 560px)` ≥34 px tile headers & ≥28 px touch buttons).
*(Verified against `public/js/tabs.js:1640-2180`: bugs B1–B10, column picker, `Alt+G`, `Esc` un-zoom, arrow nav, state persistence, per-tile `⋯` menu, per-tile Broadcast Input exclude `⊘`, direct grid drag-to-reorder, `IntersectionObserver` lazy tile mounting, merged file-tile chrome, exit-tiles editor release, and narrow-screen 1-column override are **already shipped**. Only the items below remain unbuilt.)*

#### Requirements
- **Layout Presets:** Add `Columns` (horizontal strip), `Rows` (vertical stack), and `Main + Side` (one wide primary tile + stacked secondary column) alongside `Auto / 1 / 2 / 3 / 4` columns, persisted in `wt-tiles-mode`.
- **Visual Focus & Heavy-Viewer Cards:** Subtle inactive-tile dimming in Tiles Mode so the focused shell/editor is obvious at a glance; compact parked cards for heavy viewers (PDF/EPUB/Office) or in-place docking so parked docs don't waste a full tile slot.
- **Keyboard Focus Hygiene:** Implement roving `tabindex` across tile headers so 10 open tiles do not inject 30+ redundant Tab stops duplicating the tab strip.
- **Mobile Touch Ergonomics:** Raise mobile-breakpoint `.term-tile-header` height to 32–36 px with ≥28 px button hit targets, and optionally offer a horizontal snap-scroll carousel mode alongside the existing 1-column stack.

#### Implementation Steps
1. **Layout presets (`public/js/tabs.js`, `public/css/styles.css`, `public/index.html`):**
   - Add `tilesLayout` (`grid | columns | rows | main-side`) persisted inside `wt-tiles-mode` (`persistTilesState()`), applied via `data-tiles-layout` on `#terminals` with responsive CSS grid rules and More-menu picker.
2. **Focus polish, roving tabindex & mobile hit targets (`public/js/tabs.js`, `public/css/styles.css`):**
   - Add subtle `.tiles-mode .term-wrapper:not(.active)` border/opacity cue (respecting WCAG-AA contrast across all 9 themes).
   - Switch `.term-tile-header` controls to roving `tabindex` (`0` on active tile, `-1` on others, moved via existing arrow-key handler).
   - Add `@media (max-width: 560px)` tile header height/touch-target sizing and compact `.file-tab-parked` layout in Tiles Mode.
3. **Docs & Tests:**
   - Update Tiles Mode section in `public/docs.html` and add desktop + mobile Playwright tests for layout presets, persistence across reload, and roving keyboard navigation.

#### Verification Criteria
- `Main + Side`, `Columns`, and `Rows` presets persist across reload and refit terminals + CodeMirror cleanly via `refitTiles()`.
- Mobile tile header buttons meet ≥28 px hit targets; tabbing through the header grid uses a single roving Tab stop.

---

## 4. Distribution & Platform Coverage

### F-10. Official Docker Image (GHCR) & Homebrew Formula — ✅ Implemented

- **Implementation:** `Dockerfile` (multi-stage `node:22-bookworm-slim`, `tini` PID 1, non-root `webtun` user, `/config` + `/workspace` volumes, `HEALTHCHECK`), `.dockerignore`, `docker-compose.example.yml`, `Formula/webtun.rb`, and multi-arch `docker` job in `.github/workflows/build.yml`.
- **Problem:** Global npm installs can fail on machines without Python/C++ build tools or due to npm blocking `node-pty` install scripts by default.

#### Requirements
- **Docker Image (`ghcr.io/unn-known1/webtun`):**
  - Multi-arch (`linux/amd64`, `linux/arm64`) multi-stage Dockerfile (`node:22-bookworm-slim` builder with `python3 make g++` → clean slim runtime image with `tini`, `tmux`, `git`, `openssh-client`, `curl`, and optional `cloudflared`).
  - **PID 1 & zombie reaping (Critical):** Use `tini` as `ENTRYPOINT` so `SIGTERM` triggers `server.js` graceful cleanup and exited PTY/shell children never accumulate as zombies.
  - Non-root runtime user (`webtun`, UID/GID 1000), volumes `/config` (`XDG_CONFIG_HOME`) and `/workspace` (`WORKSPACE_ROOT`), `EXPOSE 3000`, and `HEALTHCHECK` probing `http://127.0.0.1:${PORT:-3000}/api/auth/required`.
  - `.dockerignore` excluding `node_modules`, `dist`, `release`, `tests`, `brag-output`, `.git`.
  - Document security warning clearly if users opt into mounting `/var/run/docker.sock` (host-root equivalence; requires strong PIN + HTTPS).
  - **CI Supply-Chain Parity:** Pin all new GitHub Actions by full commit SHA (matching `.github/workflows/build.yml`), scope `packages: write` strictly to the `docker` job, and attest the pushed image digest via `actions/attest-build-provenance`.
- **Homebrew Formula (`unn-known1/homebrew-tap`):**
  - Automated tag-triggered update installing the npm release tarball, `depends_on "node"`, optional `tmux`/`cloudflared` caveats, a `service` block for `brew services start webtun`, and a `test do` block checking `webtun --version`.

#### Implementation Steps
1. **Container files (`Dockerfile`, `.dockerignore`, `docker-compose.example.yml`):**
   - Author multi-stage `Dockerfile` with `tini` entrypoint, non-root `webtun` user, and `HEALTHCHECK` (note: `package.json` `"files"` whitelist keeps Docker files out of the npm tarball automatically).
   - Provide `docker-compose.example.yml` showing PIN config, volume mounts, and optional `CLOUDFLARE_TUNNEL_TOKEN`.
2. **CI publishing (`.github/workflows/build.yml`):**
   - Add a `docker` job (`needs: verify`, `if: startsWith(github.ref, 'refs/tags/')`, `permissions: { contents: read, packages: write, id-token: write, attestations: write }`) using SHA-pinned `setup-qemu-action`, `setup-buildx-action`, `build-push-action`, and `attest-build-provenance`.
3. **Homebrew tap (`Formula/webtun.rb`):**
   - Publish formula + tag bump automation and test on macOS arm64/x64 + Linuxbrew.
4. **Docs:**
   - Add Docker Compose and Homebrew quick-start sections to `README.md` and `public/docs.html`.

#### Verification Criteria
- `docker run -p 3000:3000 -e PIN=test ghcr.io/unn-known1/webtun` passes `HEALTHCHECK`, spawns an interactive PTY shell, and shuts down cleanly on `docker stop` within 5 s on both `amd64` and `arm64`.

---

### F-11. Electron Desktop Platform Expansion & Code Signing — ✅ Implemented

- **Implementation:** `build/entitlements.mac.plist`, `electron-builder.yml` (hardened runtime, entitlements, arch-qualified dotted artifact names), `scripts/merge-updater-yml.js`, `scripts/ci-gate.js` (`winpty-agent.exe` guarded for x64 Windows), `.github/workflows/build.yml` (`x64` + `arm64` matrices across Win/Linux/macOS, optional macOS signing/notarization secrets, updater manifest merging before `SHA256SUMS.txt`), `tests/future-features.test.js`.
- **Problem:** Electron releases currently ship Windows x64, Linux x64, and macOS arm64; macOS Intel, Windows ARM64, and Linux ARM64 are unserved, and macOS builds are unsigned/unnotarized. *(Note: Windows Authenticode signing via `WIN_CSC_LINK` / `WIN_CSC_KEY_PASSWORD` is already wired in `.github/workflows/build.yml:129-130`.)*

#### Requirements
- **Architecture Matrix (Separate Arch Artifacts — Avoid Bloated Universal):**
  - Ship **separate `arm64` and `x64` macOS builds** rather than a single Universal binary (a Universal bundle doubles Electron + `pty.node` size to ~250–300 MB and violates the `build.yml` 165 MB `.dmg` / 160 MB `.zip` size budgets).
  - Add **Windows ARM64** (`windows-11-arm`) and **Linux ARM64** (`ubuntu-24.04-arm`) targets alongside existing `x64` builds.
  - Pin architecture-qualified dotted `artifactName` templates in `electron-builder.yml` (e.g. `${productName}.Setup.${version}.${arch}.${ext}`) so artifacts never collide on upload or break `SHA256SUMS.txt`.
- **Auto-Updater Metadata Merge (Critical):**
  - `.github/workflows/build.yml:400-403` downloads artifacts with `merge-multiple: true`. If `x64` and `arm64` jobs both emit `latest.yml` / `latest-linux.yml` / `latest-mac.yml`, one overwrites the other and breaks `electron-updater`!
  - Either upload arch-prefixed update manifests (`latest-mac-arm64.yml`, `latest-mac-x64.yml`) and merge their `files:` arrays into a single canonical `latest-*.yml` in the `release` job before `SHA256SUMS.txt`, or configure channel-per-arch in `electron-builder.yml`.
- **CI Gate & Native Binary Verification:**
  - Verify `scripts/ci-gate.js:155` (`winpty-agent.exe` check on `win32`) against Windows ARM64 `node-pty` output (ConPTY-only builds may omit `winpty-agent.exe`) and update `ci-gate.js` if needed.
- **macOS Signing & Notarization:**
  - Add `build/entitlements.mac.plist` (`com.apple.security.cs.allow-jit`, `com.apple.security.cs.allow-unsigned-executable-memory`, `com.apple.security.cs.disable-library-validation` for `node-pty.node`).
  - Wire optional `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`, `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD`, `APPLE_TEAM_ID` in `build-mac` so tag builds sign & notarize when secrets exist while forks/manual runs still build unsigned gracefully.

#### Implementation Steps
1. **macOS entitlements & builder config (`build/entitlements.mac.plist`, `electron-builder.yml`):**
   - Create `build/entitlements.mac.plist` and configure `mac.hardenedRuntime: true`, `mac.entitlements`, `mac.entitlementsInherit`, and arch-qualified dotted `artifactName` rules for Win/Linux/macOS.
2. **CI matrix & manifest merger (`.github/workflows/build.yml`, `scripts/merge-updater-yml.js`, `scripts/ci-gate.js`):**
   - Convert `build-mac`, `build-windows`, and `build-linux` to arch matrices (`arm64` + `x64`) with per-arch artifact names and size budgets.
   - Add a small Node script (`scripts/merge-updater-yml.js`) run inside the `release` job to merge multi-arch `latest*.yml` entries cleanly before `sha256sum` and `attest-build-provenance`.
   - Pass macOS signing/notarization secrets conditionally in `build-mac`.
   - Confirm `scripts/ci-gate.js` passes on Windows ARM64 and Linux ARM64 staged bundles.
3. **Docs:**
   - Update Electron platform matrix and macOS/Windows signing secret docs in `README.md` and `public/docs.html`.

#### Verification Criteria
- Signed macOS `.dmg` passes `codesign --verify --deep --strict` and `spctl -a -vv`.
- Merged `latest.yml`, `latest-linux.yml`, and `latest-mac.yml` list SHA-512 hashes for both `x64` and `arm64` artifacts, and `SHA256SUMS.txt` verifies every uploaded release file verbatim.

---

## 5. Implementation Status Summary

| # | Item | Status | Primary Modules / Artifacts |
|---|---|---|---|
| 1 | **F-01** Named Cloudflare Tunnels | ✅ Implemented | `lib/server/tunnels.js`, `bin/webtun.js`, `public/js/security.js` |
| 2 | **F-02** Docker & Systemd Services Panel | ✅ Implemented | `lib/server/services.js`, `lib/server/terminal.js`, `public/js/services.js` |
| 3 | **F-03** Unified Command Palette | ✅ Implemented | `public/js/palette.js`, `public/index.html`, `public/sw.js` |
| 4 | **F-04** Multi-Server Hub | ✅ Implemented | `lib/server/audit.js`, `public/js/hosts.js`, `electron/main.js`, `electron/preload.js` |
| 5 | **F-05** Passkeys / WebAuthn Unlock | ✅ Implemented | `lib/webauthn.js`, `lib/server/auth.js`, `public/js/security.js` |
| 6 | **F-06** Per-User RBAC & Audit Export | ✅ Implemented | `lib/server/auth.js`, `lib/server/paths.js`, `lib/server/audit.js`, `lib/server/files.js`, `lib/server/git.js`, `lib/server/terminal.js` |
| 7 | **F-07** `fs.watch` Push Sync (SSE) | ✅ Implemented | `lib/server/file-watcher.js`, `lib/server/files.js`, `public/js/editor-panel.js`, `public/js/files.js` |
| 8 | **F-08** Virtualization & Editor Adapter | 🟡 Phase 1–2 Done | `public/js/files.js`, `public/js/viewers.js`, `public/js/editor-adapter.js` (Phase 3 offline CM6 bundle swap deferred) |
| 9 | **F-09** Remaining Tiles Mode UX | ✅ Implemented | `public/js/tabs.js`, `public/css/styles.css`, `public/index.html` |
| 10 | **F-10** Docker Image (GHCR) & Homebrew | ✅ Implemented | `Dockerfile`, `.dockerignore`, `docker-compose.example.yml`, `Formula/webtun.rb`, `.github/workflows/build.yml` |
| 11 | **F-11** Electron Arch Matrix & macOS Signing | ✅ Implemented | `build/entitlements.mac.plist`, `electron-builder.yml`, `scripts/merge-updater-yml.js`, `scripts/ci-gate.js`, `.github/workflows/build.yml` |
