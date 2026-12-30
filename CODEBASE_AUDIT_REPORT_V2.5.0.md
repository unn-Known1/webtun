# WebTun v2.5.0 — Codebase Audit Report

**Date:** 2026-12-29  
**Version Audited:** `2.5.0`  
**Scope:** Full read-only review of server (`server.js`, `lib/server/*`), shared libraries (`lib/*`), CLI (`bin/webtun.js`), Electron shell (`electron/*`), frontend (`public/js/*`, `public/index.html`, `public/billing-success.html`, `public/sw.js`), build/release scripts (`scripts/*`, `verify-version.js`), `Dockerfile`, and GitHub Actions workflows (`.github/workflows/*`).  
**Note:** Initial audit was read-only; all actionable P0, P1, and P2 findings listed below have since been remediated (see **Remediation Status**). The prior v2.0.5 report referenced in `AGENTS.md` is treated as historical; every finding below was verified directly against the current v2.5.0 source tree.

---

## Executive Summary

| Severity | Actionable | Partially Intended | Intended by Design | Total | Focus Areas |
|---|---:|---:|---:|---:|---|
| **Critical** | 0 | 0 | 0 | 0 | — |
| **High** | 6 | 1 | 0 | 7 | RBAC symlink escape, secret env leak in fallback PTY, boot migration order (**H-3** partially intended), preview WS proxy-header drop, billing `Host` trust, Docker Compose confinement/arg injection, WebAuthn UV mismatch |
| **Medium** | 13 | 2 | 0 | 15 | Auth/WebAuthn hardening, `updater.js` `--allow-scripts` no-op, remember-browser (**M-3** partially intended), billing lifecycle (**M-5** partially intended), ZIP bomb/TOCTOU, compression backpressure, WS rate-limit bucketing, preview socket leaks, viewer RBAC reads, DoS/bounds, SSH setup races, CLI `--ssh` boot order |
| **Low** | 11 | 1 | 0 | 12 | Launchpad latency property mismatch, defense-in-depth `reqPathOpts`, `Content-Disposition`, tail UTF-8, IP blocklist gaps (**L-5** partially intended), audit CSV/IP consistency, watcher disposal, fallback PTY UTF-8, Git blame TOCTOU, CSP header sanitization, partial download cleanup, viewer observer & Electron log I/O |
| **Info / Tech Debt** | 1 | 2 | 3 | 6 | Node version skew (**I-2** actionable); dead CSS/check-script coverage (**I-5** partially intended), redundant linter/file-read work (**I-6** partially intended); Electron runtime deps (**I-1**), managed preview env check (**I-3**), CI `GH_TOKEN` (**I-4**) **intended by design** |
| **Total** | **31** | **6** | **3** | **40** | |

> **Note:** *Intended by design* items reflect deliberate product or packaging decisions verified in repo docs/comments and are excluded from the Recommended Remediation Order. *Partially intended* items preserve their intentional aspect and isolate only the remaining bug or gap as actionable.

### Baseline Verification Results

- **`npm audit --omit=dev`:** `0 vulnerabilities`
- **`npm test` (`version:check`, `check`, `test:unit`, `test:smoke`):** `126` tests — `125` passed, `0` failed, `1` skipped (`exported Ed25519 private keys round-trip through the OpenSSH reader # SKIP OpenSSH reader not installed`)
- **Smoke check output:** `Using fallback pseudo-terminal (node-pty native module not found)` — confirms `lib/pty-fallback.js` is actively exercised whenever native `node-pty` is absent (making **H-2** directly impactful in those deployments).

---

## High Severity Findings

### H-1: Read-only `viewer` role can escape workspace confinement via symlinks under default `ALLOW_FULL_FS=true`
- **Locations:** `lib/server/files.js:156`, `lib/server/files.js:1022`, `lib/server/files.js:1145`, `lib/server/files.js:1688`, `lib/server/files.js:1707`, `lib/server/files.js:1757`, `lib/server/files.js:2228`
- **Evidence:** Several read/search routes call lexical `resolvePath(..., reqPathOpts(req))` and then guard `realpath` symlink checks solely with `if (!ALLOW_FULL_FS)` instead of `if (!ALLOW_FULL_FS || isViewerReq(req))`. By contrast, `/api/files/download` (`files.js:1191`), `/api/files/preview-token` (`files.js:1099`), and `/api/files/resolve` (`files.js:2253`) call `realPathAsync(..., reqPathOpts(req))`, which honors `{ confine: true }`.
- **Impact:** Under the default `ALLOW_FULL_FS=true` configuration, if a symlink exists inside `WORKSPACE_ROOT` pointing outside it (e.g., `/etc/passwd`, `~/.ssh/*`, or `~/.config/webtun/.users.json`), a `viewer` session can read or search the symlink target via `/api/files/read`, `/api/files/image`, `/api/files/search-content`, or `/api/search`.
- **Fix:** Replace `if (!ALLOW_FULL_FS)` symlink checks with `if (!ALLOW_FULL_FS || isViewerReq(req))` (or unify on `realPathAsync(..., reqPathOpts(req))`) across directory listing, read, image, content search (both ripgrep and JS fallback), and fuzzy search.

### H-2: Fallback PTY leaks full `process.env` secrets into shell sessions
- **Location:** `lib/pty-fallback.js:25`
- **Evidence:**
  ```js
  const env = Object.assign({}, process.env, options.env, {
    TERM: options.name || 'xterm-256color',
    COLUMNS: String(this.cols),
    LINES: String(this.rows),
  });
  ```
- **Impact:** `buildSessionEnv()` (`lib/server/process.js:61-93`) intentionally constructs a minimal POSIX environment so secrets such as `PIN`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `LICENSE_PRIVATE_KEY`, and `CLOUDFLARE_TUNNEL_TOKEN` are withheld from interactive shells. Whenever `node-pty` is unavailable and WebTun falls back to `lib/pty-fallback.js` (as observed in this environment's `npm run test:smoke`), merging `process.env` restores every server secret into every spawned terminal.
- **Fix:** Use `Object.assign({}, options.env, { ... })` when `options.env` is supplied (falling back to `process.env` only if `options.env` is omitted).

### H-3: Legacy state migration runs after auth and license services load/generate state `[PARTIALLY INTENDED]`
- **Locations:** `server.js:470-472`, `server.js:518`, `server.js:544`, `server.js:846`
- **Intended by design:** Deferring `migrateLegacyState()` out of module import time into `startServer()` is deliberate so `require('./server.js')` does not copy files into the user's config directory (`server.js:470-472`, `AGENTS.md`).
- **Actionable bug:** `createAuthService(...)` loads `.users.json`, `.trusted-devices.json`, and `.webauthn.json` at module load (`server.js:518`), and `licenseLib.initLicense(DATA_DIR, ...)` runs at `server.js:544` (generating and persisting a new `.machine-id` and reading `license.json`). `migrateLegacyState()` (`server.js:474`) only runs later inside `startServer()` (`server.js:846`).
- **Impact:** On the first boot after upgrading from a legacy `__dirname`-based install, `DATA_DIR/.machine-id` already exists by the time `migrateLegacyState()` checks `!fs.existsSync(dst)`, so the legacy machine ID is silently replaced and bound licenses break. Migrated `.users.json`, `.trusted-devices.json`, `.webauthn.json`, and `license.json` are also ignored in memory until the next restart.
- **Fix:** Keep migration out of `require('./server.js')`, and either defer `createAuthService()`/`licenseLib.initLicense()` state loading into `startServer()` after `migrateLegacyState()`, or re-initialize those caches immediately after migration runs.

### H-4: Preview WebSocket drops proxy headers from `_reqInfo`, breaking `isLoopbackReq` revalidation
- **Locations:** `lib/server/preview-proxy.js:338-341`, `lib/server/auth.js:497-509`
- **Evidence:** `preview-proxy.js` sets:
  ```js
  clientWs._reqInfo = {
    ip: (req.socket && req.socket.remoteAddress) || '',
    isLoopback: typeof auth.isLoopbackReq === 'function' ? auth.isLoopbackReq(req) : false,
  };
  ```
  `isLoopbackReq(req)` (`auth.js:503-509`) ignores `req.isLoopback`, constructs `{ remoteAddress: req.ip }`, and checks `req.headers` (which is `undefined`, treated as `{}` with no proxy headers).
- **Impact:** When a client connects through a reverse proxy or Cloudflare Tunnel, the kernel `remoteAddress` is `127.0.0.1` while `cf-ray`/`x-forwarded-for` headers mark the request as remote. Dropping `headers` from `clientWs._reqInfo` causes subsequent auth sweeps to treat that proxied preview socket as loopback, bypassing remote raw-PIN rejection checks.
- **Fix:** Store `{ socket: req.socket, headers: req.headers, get ip() { return req.socket && req.socket.remoteAddress; } }` in `clientWs._reqInfo` (matching `lib/server/terminal.js:794`).

### H-5: Billing `resolveBase(req)` trusts the `Host` header when `APP_URL` is unset
- **Locations:** `lib/server/billing.js:9-27`, `lib/server/billing.js:98`, `lib/server/billing.js:122`
- **Evidence:** When `APP_URL` is not configured, `checkout()` derives `success_url = base + '/billing-success.html?session={CHECKOUT_SESSION_ID}'` from the request's `Host` header (only checking hostname characters; lines `20`/`26` explicitly suggest configuring `APP_URL`). While convenient for zero-config self-hosted setups, it remains an actionable security risk on exposed servers without `APP_URL`.
- **Impact:** If `Host` can be spoofed during checkout initiation on a deployment without `APP_URL`, the buyer's browser is redirected to an attacker-controlled domain with the `CHECKOUT_SESSION_ID`, which can then claim the one-time license key via the unauthenticated `GET /api/billing/claim?session=...` endpoint.
- **Fix:** Require `APP_URL` (or an explicit allowlist of trusted origins) for `/api/billing/checkout` and `/api/billing/portal`, refusing to fall back to arbitrary `Host` headers.

### H-6: Docker Compose stack route ignores `ALLOW_FULL_FS=false` and allows flag injection
- **Location:** `lib/server/services.js:435-448`
- **Evidence:** `POST /api/services/stacks/:project/:action` passes `body.workingDir` directly to `spawnOpts.cwd` and splits `body.configFiles` (up to 8 comma-separated entries) directly into `-f <f>` arguments without checking `paths.realPath` / workspace confinement or rejecting values starting with `-`.
- **Impact:** Even when `ALLOW_FULL_FS=false`, an operator/admin can direct Docker/Podman Compose at arbitrary directories and files outside `WORKSPACE_ROOT`, or inject Compose flags via leading `-` entries.
- **Fix:** Resolve and validate `workingDir` and each `configFiles` entry through `paths.realPathAsync(..., { confine: !ALLOW_FULL_FS })` (verifying `isDirectory()` / `isFile()`), and reject any value starting with `-` or containing NUL bytes.

### H-7: WebAuthn assertion requires `userVerified` while registration and options request `preferred`
- **Locations:** `lib/webauthn.js:350`, `lib/webauthn.js:435`, `lib/webauthn.js:476`
- **Evidence:** Both `createRegistrationOptions` (`line 350`) and `createLoginOptions` (`line 435`) specify `userVerification: 'preferred'`, and `verifyRegistration` never checks `authData.userVerified`. However, `verifyAssertion` (`line 476`) unconditionally rejects `!authData.userVerified` with `401 User verification required`.
- **Impact:** Security keys or platform authenticators that do not assert the UV flag (e.g., older CTAP1 keys or touch-only tokens without PIN/biometrics) register successfully and then fail every login attempt.
- **Fix:** Either require `userVerification: 'required'` consistently across registration options, registration verification, and login options, or align `verifyAssertion` with the configured policy.

---

## Medium Severity Findings

### M-1: WebAuthn `verifyRegistration` can overwrite another user's credential ID
- **Location:** `lib/webauthn.js:412`
- **Evidence:** `credentials.set(record.id, record)` writes unconditionally without checking if `record.id` is already registered to a different `userId` (or `rpId`).
- **Fix:** Reject registration with `409 Conflict` if `credentials.has(record.id)`.

### M-2: Owner PIN (`POST /api/pin`) has no minimum length check
- **Location:** `lib/server/auth.js:1338-1347`
- **Evidence:** Multi-user accounts enforce a 4–64 character PIN (`auth.js:903`, `956`), whereas the owner PIN route accepts any non-empty string up to 64 chars (e.g., `"1"`).
- **Fix:** Require `next.length >= 4` when `next !== ""` (matching multi-user policy).

### M-3: "Remember this browser" inconsistencies, dropped pending `deviceId`, and IP dedup collisions `[PARTIALLY INTENDED]`
- **Locations:** `lib/server/auth.js:228-237`, `lib/server/auth.js:644-663`, `lib/server/auth.js:672`, `lib/server/auth.js:727-731`, `lib/server/auth.js:1081`
- **Intended by design:**
  - One-time consumption of the remembered browser credential on `POST /api/auth/resume` (`auth.js:727-729`, audited as `oneTime: true`).
  - Deduplicating the same browser (`userId + ip + device + uaHash`) so re-remembering after cleared storage replaces the duplicate entry without removing other distinct browsers (`auth.js:228-230`).
- **Actionable bugs/gaps:**
  1. `POST /api/auth` with `remember: true` and a valid `safeToken` retains `trustedDev` and returns the same token (reusable), diverging from the one-time behavior on `POST /api/auth/resume`.
  2. The pending-session branch (`auth.js:672`) passes `deviceId` as-is (`null` if omitted) rather than minting one, so approval (`auth.js:1081`: `if (t.remember && t.deviceId)`) silently skips saving the browser.
  3. Because dedup keys on `ip` (`auth.js:233`), behind a proxy without `TRUST_PROXY=true`, different users with the same browser/OS share `127.0.0.1` and overwrite each other; on mobile IP changes, the same browser can still save twice.
- **Fix:** Mint a `deviceId` before pending approval when `remember` is true, make `safeToken` consumption/rotation consistent across both login endpoints, and decouple dedup from volatile client IPs (or prefer a persistent browser-held device ID).

### M-4: `lib/updater.js` passes `--allow-scripts=webtun,node-pty`, which npm 10.x silently ignores
- **Locations:** `lib/updater.js:304`, `lib/updater.js:330`
- **Evidence:** Verified directly against npm `10.9.9`: `npm help install` contains no `--allow-scripts` option, and `npm install --dry-run --allow-scripts=webtun,node-pty webtun` exits `0` with no warning. Line `330` prints `"Refusing to retry without --allow-scripts to avoid running untrusted install scripts."`
- **Impact:** Gives users a false guarantee of script-allowlist enforcement on npm 10.x — arbitrary transitive install scripts are **not** blocked by that flag.
- **Fix:** Default to `--ignore-scripts` (matching `AGENTS.md`: WebTun ships zero install scripts) and run `rebuild:pty` only when requested, or document the exact npm/pnpm requirement clearly.

### M-5: Billing portal breaks after 90 days for annual plans; webhook keys omit `machineId` `[PARTIALLY INTENDED]`
- **Locations:** `lib/server/billing.js:84`, `lib/server/billing.js:113-117`, `lib/server/billing.js:130-140`, `lib/license.js:449-450`, `lib/license.js:468`
- **Intended by design:**
  - `GET /api/billing/claim` is deliberately one-time (`410` after claim) to prevent replay of checkout session IDs (`AGENTS.md`, `lib/license.js:449-450`).
  - `WEBTUN_REQUIRE_MACHINE_ID` defaults to `false` (`.env.example:42`, `README.md:200`), so omitting `machineId` on standard webhook-minted keys is intentional for portable licenses.
- **Actionable bugs/gaps:**
  1. `portal()` resolves the Stripe `customer` ID exclusively from `pending-licenses.json`, which prunes entries older than 90 days (`lib/license.js:468`), breaking billing portal access for annual plans after 90 days.
  2. If a server enables `WEBTUN_REQUIRE_MACHINE_ID=true`, webhook-minted keys (`billing.js:84`) still omit `machineId` and fail verification unless bound at checkout or issued manually.
  3. Because the claim endpoint is one-shot, a dropped HTTP response during checkout can leave the buyer without a displayed key (operational recovery gap).
- **Fix:** Persist `customerId` separately from ephemeral pending claims (or retain active subscription records), support optional `machineId` binding when `WEBTUN_REQUIRE_MACHINE_ID=true`, and provide an authenticated recovery/support path for dropped claim responses.

### M-6: ZIP reader validates `uncompressedSize` only at stream `flush`, allowing full deflate-bomb expansion
- **Location:** `lib/zip-read.js:142-152`
- **Evidence:** Inside `validatingStream`, `transform()` checks only `size > MAX_DESCRIPTOR_ENTRY_BYTES` (`1 GB`), while `size !== entry.uncompressedSize` is checked only in `flush()` after decompression finishes.
- **Impact:** A tiny crafted entry claiming `uncompressedSize: 10` can decompress up to 1 GB before being rejected.
- **Fix:** Add `if (checkSize && size > entry.uncompressedSize) return cb(zipError('CORRUPT', ...));` inside `transform()`.

### M-7: ZIP writer opens files without `O_NOFOLLOW` after `lstat`
- **Location:** `lib/zip-store.js:184-195`
- **Evidence:** `addFile()` checks `lstat(fullPath)` for `isFile()` and then calls `fsPromises.open(fullPath, 'r')` without `fs.constants.O_NOFOLLOW`.
- **Impact:** If a regular file is swapped for a symlink pointing to a regular file outside `WORKSPACE_ROOT` between `lstat` and `open`, `fh.stat()` still reports `isFile() === true` and archives the outside target.
- **Fix:** Pass `fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)` to `fsPromises.open()`.

### M-8: Compression middleware backpressure deadlock and duplicate `drain` listener risk
- **Locations:** `server.js:341-376`
- **Evidence:**
  1. Lines `350-352` clear `waitStreamDrain = false` when `res` drains after `stream.writableNeedDrain` clears without emitting `'drain'`, which can stall piped responses if both downstream and zlib backpressure engage simultaneously.
  2. Repeated `origWrite(c) === false` calls while paused attach duplicate `res.once('drain', ...)` listeners.
  3. Small-chunk skip checks `< 512B` only for `Buffer` chunks, not strings.
- **Fix:** Use a single guarded drain flag/listener, emit/resume consistently when unblocking, and handle string chunks with `Buffer.byteLength`.

### M-9: WebSocket auth brute-force limiter collapses all proxied users into one bucket
- **Location:** `lib/server/terminal.js:780-791`
- **Evidence:** `wsAuthFails` keys on raw `req.socket.remoteAddress`, ignoring `TRUST_PROXY=true` / `cf-connecting-ip` / `x-forwarded-for`.
- **Impact:** Behind a reverse proxy or Cloudflare Tunnel, 21 failed WebSocket handshakes from one attacker destroy upgrades for **all** users for 60 seconds.
- **Fix:** Reuse `clientIp(req)` from `auth.js` so trusted-proxy deployments isolate failures per client IP.

### M-10: Preview proxy leaks upstream sockets on client abort and skips write backpressure
- **Locations:** `lib/server/preview-proxy.js:140-225`
- **Evidence:** After headers arrive, `upReq.setTimeout(0)` removes the timeout, and `req.pipe(upReq)` never attaches `req.on('close')` / `res.on('close')` handlers to destroy `upReq`. In `sendHead()`, buffered HTML is written without checking `res.write(out)` backpressure.
- **Fix:** Destroy `upReq` when `res` closes prematurely before `'finish'`, and handle backpressure on HTML injection writes.

### M-11: Read-only `viewer` role can read command history and active terminal session metadata
- **Locations:** `lib/server/history.js:56`, `lib/server/terminal.js:274`
- **Evidence:** `GET /api/history` and `GET /api/sessions` apply `checkPin` without `requireRole('operator', 'admin')`.
- **Impact:** Viewers can read command history (often containing tokens, passwords, or internal flags) and active tmux session names, running commands, CWDs, and labels.
- **Fix:** Gate `GET /api/history` and `GET /api/sessions` with `requireRole('operator', 'admin')` (or return strictly redacted summaries if viewers need status counts).

### M-12: Unbounded `sessionLabels` map and missing `:id` length check
- **Location:** `lib/server/terminal.js:346-356`
- **Evidence:** `POST /api/sessions/:id/label` does not cap `id.length` (unlike session delete/cwd routes) and imposes no maximum entry count on `sessionLabels` / `.session-labels.json`.
- **Fix:** Reject `id.length > 64` (and invalid chars) and cap `sessionLabels` (e.g., max 500 entries, pruning orphaned IDs).

### M-13: Synchronous `/proc` full-scan fallback blocks the event loop
- **Locations:** `lib/server/terminal.js:456`, `lib/server/terminal.js:496`
- **Evidence:** When `/proc/<pid>/task/<pid>/children` is unavailable, `linuxDescendantShellCwd()` runs synchronous `fs.readdirSync('/proc')`, `readFileSync`, and `readlinkSync` across thousands of PIDs.
- **Fix:** Switch to `fs.promises` (with a concurrency cap) or cache/throttle descendant scans aggressively.

### M-14: `ssh-setup.js` firewall substring regex, missing action lock, and pidfile race
- **Locations:** `lib/ssh-setup.js:243`, `lib/ssh-setup.js:500-506`, `lib/ssh-setup.js:620-622`
- **Evidence:**
  1. `new RegExp('ALLOW.*' + port, 'i')` (`line 243`) matches substrings (e.g., port `22220` falsely marks `2222` as open).
  2. `runSetupAction()` has no concurrency guard; overlapping `install-sshd`/`install-tailscale` calls race on `lastAction` and package managers.
  3. `startManagedSshd()` checks `p.pid` immediately when the TCP port opens (`lines 500-506`), risking a false failure and killing a healthy `sshd` that hasn't flushed its pidfile yet.
- **Fix:** Anchor the `ufw` regex on word/port boundaries (`(?:^|\s)${port}(?:/tcp)?(?:\s|$)`), add a per-action in-flight mutex, and poll briefly (e.g., up to 1–2 s) for the pidfile to appear.

### M-15: CLI `--ssh` flag sets `enabled = true` after server boot has already completed
- **Location:** `bin/webtun.js:374-384`
- **Evidence:** The `--ssh` handler updates `.ssh-state.json` inside `startServer(...).then(...)`, *after* `bootManagedSshd()` has already run inside `startServer()`. It also passes `undefined` as `dataDir`, relying on `defaultDataDir()` matching `server.js`.
- **Fix:** Persist/enable the SSH flag *before* calling `startServer()` (or pass `enableSsh: opts.ssh` directly into `startServer()`).

---

## Low Severity Findings

| ID | Location | Issue & Recommended Fix |
|---|---|---|
| **L-1** | `public/js/hosts.js:86, 391` | `hosts.js:86` stores latency under `ms`, while `renderLpHosts()` (`line 391`) reads `st.latencyMs`, so the Launchpad hosts card never shows latency. Read `st.ms`. |
| **L-2** | `lib/server/files.js:789, 804, 882, 932, 1057, 1621` | Write routes omit `reqPathOpts(req)` (safe today only because `requireWrite` excludes viewers); `POST /api/files/write` (`1057-1080`) also replaces symlinks via `rename` and omits `O_EXCL` on temp file open. Pass `reqPathOpts(req)` consistently and use `O_CREAT \| O_EXCL`. |
| **L-3** | `lib/server/files.js:1203-1205` | `Content-Disposition` filename sanitization strips `["\r\n;]` only — misses backslashes and non-ASCII RFC 5987 `filename*=UTF-8''...` encoding. |
| **L-4** | `lib/server/files.js:1940, 1963-1970` | `GET /api/files/tail` uses synchronous `realPath` instead of `realPathAsync`, and seeking mid-file (`initStart > 0`) can split a leading multi-byte UTF-8 character (producing ``). |
| **L-5** | `lib/server/network.js:64-125` | **`[PARTIALLY INTENDED]`** Allowing RFC1918 LAN IPs (`10/8`, `172.16/12`, `192.168/16`) is **intended by design** for self-hosted homelab/LAN access (`network.js:91-92` deliberately blocks only link-local, cloud-metadata, unspecified, CGNAT, and ULA). **Actionable gap:** multicast (`224/4`), reserved (`240/4`), and 2/3-part IPv4 shorthand literals (`127.1`) are not blocked. |
| **L-6** | `lib/server/audit.js:24-29, 84-87` | `csvSafeCell()` does not guard leading whitespace before spreadsheet formula chars (`" =CMD()"`), and `ipFor()` reads `req.ip` without `cf-connecting-ip`, diverging from `auth.js`. |
| **L-7** | `lib/server/file-watcher.js:40-86` | `scheduleNotify()` lacks a `disposed` check after `await statFn(fullPath)` inside the timer callback, and runs an unbounded parallel stat loop. |
| **L-8** | `lib/pty-fallback.js:63, 73, 112` | Uses `data.toString('utf8')` instead of `StringDecoder('utf8')` (can split multi-byte UTF-8 chars across chunks), and `this._control.write(...)` is not wrapped in `try/catch`. |
| **L-9** | `lib/server/git.js:880-885` | `GET /api/git/blame` checks containment against `realFile` (`line 881`) and then opens `absFile` (`line 885`) — minor symlink TOCTOU. Open `realFile` with `O_NOFOLLOW`. |
| **L-10** | `server.js:231-235` | `FRAME_ANCESTORS` env value is interpolated into CSP after splitting whitespace/commas without stripping `;` characters. Reject or strip `;`. |
| **L-11** | `lib/ssh-setup.js:112-117, 752` | `downloadFile()` rejects on `bytes > maxBytes` without unlinking the partial file or handling `ws.on('error')`; `tar -tzf` check does not inspect symlink targets (`-tvzf`) before extraction. |
| **L-12** | `public/js/viewers.js:1005-1012`, `electron/main.js:188-213, 487-494` | `renderOfficeSheet()` creates a new `IntersectionObserver` per sheet switch without disconnecting the previous one; `electron/main.js` performs sync file rotation/append in `pushLog()`, and `hosts:switch` navigates `mainWindow` to remote origins with `preload.js` still attached (mitigated by `isLocalRenderer` checks). |

---

## Info / Technical Debt

1. **I-1 — Electron runtime dependencies (`package.json:74-80`) `[INTENDED BY DESIGN]`:** `electron-squirrel-startup` and `electron-updater` are required at runtime by `electron/main.js:20, 47`; `electron-builder` only bundles `dependencies` (not `devDependencies`) into packaged desktop apps.
2. **I-2 — Node.js version skew (`package.json:23`, `Dockerfile:5`, `.github/workflows/build.yml:37`):** Declared engine is `>=18.0.0`, Docker builds from unpinned `node:22-bookworm-slim`, and CI runs `24.24.0`. Pin Docker base image digests (as noted in `Dockerfile:3-4`) and align/test the minimum supported runtime.
3. **I-3 — Hardcoded managed-preview env vars (`server.js:230`) `[INTENDED BY DESIGN]`:** `isManagedPreview` checks `K_SERVICE`, `APP_URL`, and `NG_ALLOWED_HOSTS` so managed preview iframes work out of the box without relaxing the default `frame-ancestors 'self'` header for self-hosted deployments.
4. **I-4 — CI `GH_TOKEN` on `--publish never` builds (`build.yml:172, 374`) `[INTENDED BY DESIGN]`:** `electron-builder` still uses `GH_TOKEN` for GitHub API metadata lookups and rate-limit avoidance even when publishing is disabled.
5. **I-5 — Minor dead CSS & static-check gaps (`public/sw.js:199-214`, `public/billing-success.html:52-66`, `scripts/check-source.js:27`, `server.js:225-228`) `[PARTIALLY INTENDED]`:**
   - **Intended by design:** Inline scripts on standalone `/docs` (`/docs.html`) and `/billing-success.html` are intentionally allowlisted in CSP (`server.js:225-228`), and `/docs` is deliberately single-file, zero-dependency, and offline-safe (`AGENTS.md`).
   - **Actionable cleanup:** `public/sw.js` styles `button` in `offlineFallback()` while rendering `<a href="">Retry</a>` with inline styles; `public/billing-success.html` shows a Retry button that re-hits `410` after a one-time claim is consumed; `scripts/check-source.js` skips `public/billing-success.html` and `public/docs.html` for inline handler checks.
6. **I-6 — Minor startup/save overhead (`lib/server/updates.js:15-32`, `lib/server/files.js:2365, 2373, 2384, 2412`, `lib/updater.js:201`) `[PARTIALLY INTENDED]`:**
   - **Intended by design:** `detectGlobalInstallFast()` defaulting to `true` is deliberate CLI/npm guidance (`lib/server/updates.js:31`).
   - **Actionable cleanup:** `POST /api/files/diagnostics` reads invalid JSON twice and attempts to spawn missing `ruff`/`shellcheck` binaries on every save without caching availability; `lib/updater.js` calls synchronous `npm list -g --depth=0 webtun` (up to 5 s block) before checking install paths.

---

## Verified Strengths

- **Zero production dependency vulnerabilities** (`npm audit --omit=dev` clean).
- **Strong frontend XSS hygiene:** Dynamic `innerHTML` templates inspected across `services.js`, `hosts.js`, `workspaces.js`, `transfers.js`, `palette.js`, `security.js`, `git.js`, `files.js`, and `viewers.js` consistently escape values via `esc()` / `escHtml()` or `DOMPurify.sanitize()`.
- **Safe popup handling:** `public/js/security.js:777-778, 823` clears `opener` / passes `noopener,noreferrer` for billing windows.
- **No inline UI handlers in core app:** `scripts/check-source.js` enforces named `uiActions` registration and SW precache parity.
- **Hardened archive & SSH primitives:** `lib/zip-read.js` rejects encryption, Zip64, multi-disk, and traversal names; `lib/zip-store.js` validates entry names and streams from a single opened handle; `lib/ssh.js` generates Ed25519 keys in memory and writes `authorized_keys` with `O_EXCL | O_NOFOLLOW` and `0600` atomic rename; `lib/ssh-setup.js` enforces `sudo -n` and strict allow-listed `execFile` args.
- **Robust desktop packaging gate:** `scripts/enforce-asar-integrity.js` and `scripts/ci-gate.js` actively prevent truncated/corrupted `app.asar` bundles and verify `node-pty` unpacked bindings across platforms.
- **Safe save-time linters:** Local ESLint execution is opt-in only (`WEBTUN_ALLOW_LOCAL_LINTERS=true`) so untrusted repos cannot trigger code execution on save.
- **Clean Electron IPC boundary:** `electron/main.js` enforces `contextIsolation`, `sandbox`, `nodeIntegration: false`, and `isLocalRenderer(event)` checks on every IPC handler.

---

## Intentional by Design

### Reclassified Items from This Audit

| Ref | Area | Rationale & Source Evidence |
|---|---|---|
| **I-1** | `electron-squirrel-startup` / `electron-updater` in `dependencies` | Both are loaded at runtime by `electron/main.js:20, 47`; `electron-builder` only bundles `dependencies` (not `devDependencies`). |
| **I-3** | `isManagedPreview` env check (`server.js:230`) | Enables managed preview iframe hosting without loosening default `frame-ancestors 'self'` for self-hosted installs. |
| **I-4** | `GH_TOKEN` on `--publish never` CI builds (`build.yml:172, 374`) | Allows `electron-builder` authenticated GitHub API metadata lookups and avoids rate limits even without publishing. |
| **H-3** *(partial)* | Deferring `migrateLegacyState()` out of import time | `server.js:470-472` and `AGENTS.md` intentionally avoid copying files during `require('./server.js')`. Only the post-init ordering bug remains actionable. |
| **M-3** *(partial)* | One-time `/api/auth/resume` & same-browser dedup | `auth.js:228-230, 727-729` deliberately consume resumed credentials once (`oneTime: true`) and replace duplicate entries for the same browser. |
| **M-5** *(partial)* | One-time billing claim & default portable keys | `AGENTS.md` and `lib/license.js:449-450` make `GET /api/billing/claim` one-shot; `WEBTUN_REQUIRE_MACHINE_ID` defaults to `false` (`.env.example:42`, `README.md:200`). |
| **L-5** *(partial)* | RFC1918 LAN IPs allowed by `isBlockedTunnelIp` | `lib/server/network.js:91-92` deliberately blocks only link-local, metadata, unspecified, CGNAT, and ULA so homelab/LAN targets work. |
| **I-5** *(partial)* | Inline scripts on `/docs.html` & `/billing-success.html` | Allowlisted intentionally in `server.js:225-228`; `/docs` is designed as a single-file, zero-dependency, offline-safe guide (`AGENTS.md`). |
| **I-6** *(partial)* | `detectGlobalInstallFast()` defaulting to `true` | Deliberate fallback for standalone CLI/npm update guidance (`lib/server/updates.js:31`). |

### Standing Deliberate Product Decisions (Out of Scope / Not Reported as Bugs)

Per `AGENTS.md`, `.env.example`, and source comments, the following behaviors are intentional product design choices and should **not** be filed as bugs:

- **Empty `PIN` default** (`PIN=` in `.env.example:6`) — authentication is opt-in; setting `newPin: ""` via `POST /api/pin` disables protection (`lib/server/auth.js:1322`).
- **`ALLOW_FULL_FS=true` default** (`.env.example:8`, `AGENTS.md`) — full filesystem access for owners/operators by default (`ALLOW_FULL_FS=false` confines File API only; `viewer` sessions are always confined).
- **Unconfined terminal shells** (`AGENTS.md`) — interactive shells are never sandboxed by `ALLOW_FULL_FS`.
- **URL `?token=` for WS / `<img>` / `<iframe>`** (`AGENTS.md`) — required where custom auth headers cannot be attached.
- **Raw PIN back-compat & loopback trust** (`AGENTS.md`, `server.js:539-555`) — raw PIN remains accepted; loopback callers bypass the SSH Pro gate and device-cap lockout so the owner always retains local control.
- **Dormant license caps when `WEBTUN_LICENSE_PUBLIC_KEY` is unset** (`server.js:537-541`) — unconfigured installs keep Community behavior; 7-day grace window applies; the terminal itself is never gated.
- **Zero npm install scripts** (`AGENTS.md`, `package.json:44`) — `scripts/rebuild-pty.js` is manual only (`npm run rebuild:pty`).
- **GitHub Pages assets excluded from npm tarball** (`AGENTS.md`) — `robots.txt` and `sitemap.xml` are intentionally omitted from `package.json#files`.
- **Fail-fast crash semantics** (`AGENTS.md`) — `uncaughtException` and `unhandledRejection` log, run `cleanup()`, and exit with code `1`.
- **Full HTML preview mode (`htmlFullPreview`)** (`AGENTS.md`) — intentionally executes HTML scripts inside an opaque-origin `sandbox="allow-scripts"` iframe.

---

## Recommended Remediation Order

*(Actionable items and the actionable portions of partially intended items only — **I-1**, **I-3**, and **I-4** are excluded.)*

1. **P0 (Security & Boot Correctness):** **H-1**, **H-2**, **H-3** *(ordering fix)*, **H-4**, **H-5**, **H-6** — **Fixed**.
2. **P1 (Auth, Integrity & Reliability):** **H-7**, **M-1**, **M-2**, **M-3** *(pending `deviceId`, `/api/auth` token rotation, IP normalization; keeps same-browser dedup contract)*, **M-4**, **M-6**, **M-7**, **M-9**, **M-10**, **M-11** — **Fixed**.
3. **P2 (Polish, Perf & Hygiene):** **M-5** *(persistent `billing-customer.json` + optional `machineId` binding)*, **M-8**, **M-12–M-15**, **L-1–L-4**, **L-5** *(multicast/reserved/shorthand IPv4 blocked; RFC1918 remains allowed)*, **L-6–L-12**, **I-2** *(Dockerfile `node:22-bookworm-slim` multi-arch index digest pinned)*, **I-5** *(cleanup)*, **I-6** *(cleanup)* — **Fixed**.

---

## Remediation Status

- **Post-fix `npm test` (`version:check`, `check`, `test:unit`, `test:smoke`):** `126` tests — `125` passed, `0` failed, `1` skipped (`OpenSSH reader not installed`). Smoke check passed.
- **High (7/7 fixed):** **H-1** (`lib/server/files.js`), **H-2** (`lib/pty-fallback.js`), **H-3** (`server.js`, `lib/server/auth.js`, `lib/webauthn.js`), **H-4** (`lib/server/preview-proxy.js`), **H-5** (`lib/server/billing.js`), **H-6** (`lib/server/services.js`), **H-7** (`lib/webauthn.js`).
- **Medium (15/15 fixed):** **M-1** (`lib/webauthn.js`), **M-2**/**M-3** (`lib/server/auth.js`), **M-4** (`lib/updater.js`, `tests/review-regressions.test.js`), **M-5** (`lib/license.js`, `lib/server/billing.js`, `tests/billing.test.js`), **M-6** (`lib/zip-read.js`), **M-7** (`lib/zip-store.js`), **M-8** (`server.js`), **M-9** (`lib/server/terminal.js`), **M-10** (`lib/server/preview-proxy.js`), **M-11** (`lib/server/history.js`, `lib/server/terminal.js`), **M-12**/**M-13** (`lib/server/terminal.js`), **M-14** (`lib/ssh-setup.js`), **M-15** (`bin/webtun.js`).
- **Low (12/12 fixed):** **L-1** (`public/js/hosts.js`), **L-2**–**L-4** (`lib/server/files.js`), **L-5** (`lib/server/network.js`), **L-6** (`lib/server/audit.js`, `server.js`), **L-7** (`lib/server/file-watcher.js`), **L-8** (`lib/pty-fallback.js`), **L-9** (`lib/server/git.js`), **L-10** (`server.js`), **L-11** (`lib/ssh-setup.js`), **L-12** (`public/js/viewers.js`, `electron/main.js`).
- **Info / Tech Debt:** **I-2** (`Dockerfile` pinned to official `node:22-bookworm-slim` multi-arch index digest), **I-5** (`public/sw.js`, `public/billing-success.html`, `scripts/check-source.js`), and **I-6** (`lib/server/files.js`, `lib/updater.js`) fixed. **I-1**, **I-3**, **I-4** remain *Intended by Design*. Prepared for `v2.5.1`.
