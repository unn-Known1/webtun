# WebTun Mobile App — System Architecture Plan (Android & iPhone + GitHub Actions)

**Date:** 2026-12-30  
**Target Baseline:** WebTun `v2.5.1`  
**Status:** Final Architecture Plan (ready for implementation; no mobile code scaffolded yet)  
**Scope:** Native Android & iOS companion apps, minimal WebTun backend/frontend integration points, security & store compliance, versioning, testing, and automated GitHub Actions CI/CD pipelines.  

---

## 1. Executive Summary & Architectural Decision

### Core Strategy: Thin Native Remote Client (Capacitor + Bundled Host Launcher)

Unlike the desktop Electron app (`electron/main.js`), which bundles and forks a local `node server.js`, mobile phones cannot reliably host privileged shell servers inside OS sandboxes. Instead, **WebTun Mobile** should be a **thin, remote-first client** that connects to one or more user-hosted WebTun servers over HTTPS/WSS (via Cloudflare Quick/Named Tunnel, Tailscale, reverse proxy, or LAN).

The recommended stack is **Capacitor** wrapping:
1. A lightweight, offline-first **bundled Host Launcher** (`mobile/www/`) that stores server profiles securely, probes availability natively, scans pairing QR codes, gates access with biometrics, and switches active servers.
2. The live **remote WebTun web UI** loaded directly inside the native WebView (`WKWebView` on iOS, Chromium `WebView` on Android) with a small injected native bridge (`window.webtunMobile`) mirroring the existing `window.electronAPI` contract.

### Why Capacitor Beats the Alternatives for WebTun

| Option | Feature Parity (xterm, CM6, Git, Files, Services) | Instant Server Updates Without Store Review | Native Biometrics, Keychain, Haptics, Share Sheet | Maintenance Effort | Verdict |
|---|---|---|---|---|---|
| **PWA Only** *(already exists)* | 100% | Yes | Limited (no Keychain host hub, weak iOS background/wake, no Play/App Store listing, no direct APK) | Very Low | Good baseline, keep it |
| **Android TWA / iOS Wrapper** | 100% | Yes | Minimal | Low | No store value on iOS (risks App Store Guideline 4.2 rejection) |
| **Capacitor (Recommended)** | **100%** (reuses existing mobile UI, touch bar, CM6, xterm.js) | **Yes** | **Full** (Keychain/Keystore, Face ID/Biometrics, QR, Haptics, Share, Files, Wake Lock, Local/Push Notifications) | **Low–Medium** | **Best fit for WebTun** |
| **React Native / Flutter Rewrite** | ~40% initially (must rebuild terminal, editor, git diffs, file viewers, services) | No (every UI change needs store release) | Full | Very High (2×–3× codebases) | Overkill; diverges from web features |
| **Fully Native (Swift + Kotlin)** | ~30% initially | No | Full | Extreme | Not justified for solo/small maintainer |

**Key Payoff:** WebTun `v2.5.1` already ships mobile-aligned terminal tabs, touch gestures, a mobile extra-keys bar, pinch-to-zoom, selection mode, virtual keyboard awareness, self-hosted CodeMirror 6 (`public/vendor/cm6.bundle.js`), and multi-host hub logic (`public/js/hosts.js`). Capacitor unlocks native OS ergonomics and App Store / Google Play distribution without duplicating that UI.

---

## 2. High-Level System Architecture

```text
┌─────────────────────────────────────────────────────────────────────────┐
│                    Android / iOS Device (WebTun App)                    │
│                                                                         │
│  ┌───────────────────────────────────────────────────────────────────┐  │
│  │ Native Layer (Swift / Kotlin + Capacitor Plugins)                 │  │
│  │  • Secure Storage   (iOS Keychain / Android Keystore)             │  │
│  │  • Biometric Gate   (Face ID, Touch ID, BiometricPrompt)          │  │
│  │  • Native HTTP      (CORS-free /api/auth/required host probes)    │  │
│  │  • QR Scanner       (Camera pairing via webtun://connect?...)     │  │
│  │  • Keyboard & Insets(Accessory height, safe-area, hw shortcuts)   │  │
│  │  • Device Services  (Haptics, Keep-Awake, Share Sheet, Files)     │  │
│  │  • Lifecycle        (Background pause / foreground fast-resume)   │  │
│  │  • Notifications    (Local alerts; optional future push relay)    │  │
│  └───────────────────────────────┬───────────────────────────────────┘  │
│                                  │ Bridge (window.webtunMobile)         │
│  ┌───────────────────────────────▼───────────────────────────────────┐  │
│  │ WebView Surface (Strict Single-Origin Navigation Allowlist)       │  │
│  │                                                                   │  │
│  │  [Offline / Home]  Bundled Host Launcher (mobile/www/)            │  │
│  │     • Add / Edit / Group servers   • Biometric unlock             │  │
│  │     • Health + latency probes      • Offline retry + switch host  │  │
│  │                                                                   │  │
│  │  [Connected]       Remote WebTun Server (https://your-host)       │  │
│  │     • Same-origin REST + Binary WebSocket (0x00–0x03)             │  │
│  │     • Existing xterm.js, CM6, Files, Git, Services, Security UI   │  │
│  │     • Native floating "Switch Host" / edge gesture back to hub    │  │
│  └───────────────────────────────────────────────────────────────────┘  │
└──────────────────────────────────┬──────────────────────────────────────┘
                                   │ HTTPS + WSS
              ┌────────────────────┼────────────────────┐
              ▼                    ▼                    ▼
     Cloudflare Tunnel      Tailscale / VPN       LAN Reverse Proxy
     (*.trycloudflare.com   (100.64.x.x /         (Caddy / Nginx /
      or Named Domain)       *.ts.net)             192.168.x.x)
              │                    │                    │
              └────────────────────┼────────────────────┘
                                   ▼
                 ┌───────────────────────────────────┐
                 │  User-Hosted WebTun Server v2.5+  │
                 │  • Express REST + Binary WS       │
                 │  • Auth / RBAC / Passkeys / Audit │
                 │  • tmux / PTY persistence         │
                 └───────────────────────────────────┘
```

### Navigation & Origin Isolation Model
- On cold launch, the app loads the **bundled Host Launcher** (`capacitor://localhost` on iOS, `https://localhost` on Android).
- When the user taps a saved server (or auto-opens the last used server after passing the biometric lock), the WebView navigates to that server's origin (`https://my-box.example.com`).
- **Big security & compatibility win:** Because the remote server loads as the **top-level WebView origin**, WebTun's WebSocket upgrade origin check (`lib/server/terminal.js` — same-origin `host`/`x-forwarded-host` + `ALLOWED_ORIGINS`) passes automatically as **same-origin**, with zero server config changes required.
- **Runtime Bridge Injection (Important Capacitor & CSP Detail):** Because self-hosted server URLs are added at **runtime** rather than hardcoded in `capacitor.config.ts#server.allowNavigation`, do **not** rely on static `allowNavigation` wildcards (`*`). Instead, implement a thin native bridge (`WKUserScript` / `WKScriptMessageHandler` on iOS; `WebViewCompat.addWebMessageListener` with `allowedOriginRules` + `isMainFrame` check — or `evaluateJavascript` — on Android) that injects a **frozen** (`Object.freeze`) `window.webtunMobile` **only** into the top-level frame whose exact `origin` matches the currently selected active host. **Do not** rewrite HTML responses via `shouldInterceptRequest` to insert inline `<script>` tags: `server.js` enforces `script-src 'self' https://cdn.jsdelivr.net blob:;` (no `'unsafe-inline'`), so inline injected scripts are blocked by CSP. Verify the caller's origin on *every* native call so redirects, external sites, or sandboxed iframes (`preview.js`, markdown/HTML viewers) can never invoke native APIs (`downloadUrl`, `saveFile`, `switchHost`, `openExternal`, etc.) or spoof `storeBuild: false`.
- **`CapacitorHttp` Global Patching Must Stay OFF:** Leave `plugins.CapacitorHttp.enabled: false` (default). Enabling it globally patches `window.fetch`/`XMLHttpRequest` on the WebView, which breaks streaming `ReadableStream` downloads (`r.body.getReader()` in `public/js/files.js` and `public/js/viewers.js`), `Response.blob()`, and upload progress (`public/js/transfers.js`). Call `CapacitorHttp.request()` **explicitly only** from the bundled Host Launcher (`mobile/www/`).
- **Storage Partitioning:** `capacitor://localhost` / `https://localhost` (Host Launcher) and each `https://host` server origin maintain separate `localStorage`, `IndexedDB`, cookies, and Service Worker caches. This cleanly isolates credentials across servers; mirror only non-secret launcher preferences (e.g., light/dark theme) explicitly via the bridge if desired.
- All navigation outside the active server origin is intercepted:
  - `http://` / `https://` external links open in `SFSafariViewController` (iOS) or Chrome Custom Tabs (Android).
  - A native toolbar/overlay button, edge gesture, or Android back-button handler (when no web overlay is open) returns the user to the bundled Host Launcher at any time (even if the remote server is offline or hung).

### Service Worker & BFCache Lifecycle in WebView
- **Service Worker (`public/sw.js`, currently `webtun-v92`):** `registerSW()` is defined in `public/js/misc.js` and called from `public/js/core.js`. While `public/sw.js` is already network-first for HTML/JS/CSS, running a SW inside a remote-origin Capacitor WebView can mask server upgrades or complicate offline/host-switch recovery. Either skip `registerSW()` when `window.webtunMobile` is present (preferring the server's live assets + native offline launcher fallback), or expose a "Clear WebView cache" action in the Host Launcher for recovery.
- **`pagehide` / BFCache Trap (4 Listeners):** The web app registers **four** `pagehide` listeners across `v2.5.1`:
  1. `public/js/core.js` — executes and empties `window._cleanups` (removing `visibilitychange`, resize, theme-MQL, and `visualViewport` listeners).
  2. `public/js/editor-panel.js` — clears `openFileWatchTimer` and calls `stopLiveFileEvents()` (closing the SSE file-watch stream; note `onVisibility` only restarts the polling timer, *not* SSE).
  3. `public/js/files.js` — clears `fileWatchTimer`.
  4. `public/js/sync.js` — closes the `BroadcastChannel` (`bc?.close()`).
  When iOS `WKWebView` or Android WebView restores a page from BFCache (`pageshow` with `event.persisted`), those listeners, timers, SSE stream, and `BroadcastChannel` can stay permanently torn down. Guard mobile lifecycle with `@capacitor/app` `appStateChange` and trigger a clean reload (or re-wire listeners/SSE/`BroadcastChannel`) if `event.persisted` is true.

---

## 3. Repository & Directory Structure

Keep the mobile project isolated under `mobile/` inside the existing WebTun monorepo so it never bloats the npm package (`package.json#files` already whitelists only `bin/`, `server.js`, `verify-version.js`, `.env.example`, `lib/`, and `public/`). When scaffolding `mobile/`, also add `mobile/` to `.dockerignore` and `.npmignore` so Docker build contexts never copy Android/iOS project trees.

```text
webtun/
├── mobile/
│   ├── package.json              # Capacitor + plugin deps (isolated from root npm runtime)
│   ├── package-lock.json
│   ├── capacitor.config.ts       # appId, appName, plugins (CapacitorHttp.enabled: false), schemes
│   ├── tsconfig.json
│   ├── www/                      # Bundled offline Host Launcher & reconnect UI
│   │   ├── index.html            # Server list, Add/QR pair, biometric gate, offline view
│   │   ├── launcher.js           # Uses Capacitor native plugins (no external CDN deps)
│   │   └── styles.css            # Matches WebTun light/dark palettes (#f9f9fb / #1a1b26)
│   ├── resources/                # Source art generated from public/icon.svg
│   │   ├── icon.png              # 1024×1024 opaque (no alpha for iOS)
│   │   ├── icon-foreground.png   # Android Adaptive Icon foreground
│   │   ├── icon-background.png   # Android Adaptive Icon background
│   │   ├── splash.png            # Light splash
│   │   └── splash-dark.png       # Dark splash
│   ├── android/                  # Generated by `npx cap add android` (committed)
│   │   ├── app/
│   │   │   ├── build.gradle      # versionCode, versionName, signingConfigs via env vars
│   │   │   └── src/main/res/xml/network_security_config.xml
│   │   └── fastlane/             # Optional store metadata / Play upload config
│   ├── ios/                      # Generated by `npx cap add ios` (committed)
│   │   ├── ExportOptions.plist   # Archive export template (method: app-store-connect, teamID via CI)
│   │   ├── App/
│   │   │   ├── App/Info.plist    # Camera, Face ID, Local Network, URL scheme, ATS
│   │   │   ├── App/PrivacyInfo.xcprivacy
│   │   │   └── App.xcodeproj/
│   │   └── fastlane/             # Optional TestFlight / App Store metadata config
│   └── scripts/
│       ├── sync-version.js       # Syncs root package.json version → Android & iOS configs
│       └── check-mobile.js       # Static validation for mobile/www & capacitor config
├── .github/workflows/
│   ├── mobile-check.yml          # PR / push checks for mobile/**
│   └── mobile-build.yml          # Tag / dispatch Android (APK + AAB) & iOS (IPA) builds
└── MOBILE_APP_ARCHITECTURE_PLAN.md
```

**Why commit `mobile/android/` and `mobile/ios/`?** Capacitor treats native projects as source code (for `PrivacyInfo.xcprivacy`, `network_security_config.xml`, entitlements, Gradle signing hooks, `ExportOptions.plist`, and Fastlane config). Committing them makes GitHub Actions builds deterministic and fast.

**Bundle / Application ID Decision:** Desktop Electron (`electron-builder.yml`) uses `com.webtun.app`, while this plan proposes `io.github.unnknown1.webtun` (derived from the GitHub namespace). Confirm which ID to standardize on during **Phase 0** *before* creating App Store Connect or Google Play entries — store application IDs are permanent after publishing.

---

## 4. Security, Authentication & Networking Design

### 4.1 Encrypted Credential & Host Storage
- **Never store saved host lists with secrets or reusable tokens in unencrypted WebView `localStorage`.**
- Store host records (`id`, `name`, `url`, `color`, `group`, `lastConnectedAt`, `allowLocalHttp`) in **iOS Keychain** (`kSecAttrAccessibleWhenUnlockedThisDeviceOnly`) and **Android EncryptedSharedPreferences** backed by the **Android Keystore** (`@aparajita/capacitor-secure-storage` or custom thin plugin).
- Session tokens and one-time `safeToken` credentials continue to be owned by each server's own origin storage/memory; optionally mirror only the host ID/label metadata in the native launcher.
- Add an optional **Biometric App Lock** (Face ID / Touch ID / Android BiometricPrompt with device-passcode fallback) before revealing the Host Launcher or resuming a backgrounded session after a configurable grace period (e.g., immediate, 1 min, 5 min, off).

### 4.2 Origin Isolation & Safe WebView Defaults
- Match `electron/main.js` security posture:
  - Disable file URL access from web content and disable mixed content (`allowMixedContent: false`).
  - Disable WebView debugging in release builds (`webContentsDebuggingEnabled: false` on Android; release build config on iOS).
  - Restrict in-WebView navigation to the active host's exact `origin` via native navigation delegates (and verify exact `origin` before injecting `window.webtunMobile` or executing any native bridge message).
  - Send external links (`target="_blank"`, `window.open`, different origin) to `SFSafariViewController` / Chrome Custom Tabs.
  - Validate user-entered and deep-linked server URLs strictly (`http:` or `https:` only; block `javascript:`, `file:`, `data:`, `content:`; reject embedded `user:pass@` credentials and reject query strings containing `token=`/`pin=`).
- **CSP & Server Headers Compatibility (`server.js`):**
  - `frame-ancestors` applies only to iframes, not top-level WebView loads, so existing CSP stays intact without loosening headers.
  - `Permissions-Policy: camera=(), microphone=(), geolocation=()` blocks in-WebView `getUserMedia` camera access. Native QR scanning (`@capacitor-mlkit/barcode-scanning` / AVFoundation / CameraX) bypasses WebView permissions completely, whereas any WebView camera fallback or `<input type="file" capture>` must be tested against that header.
  - App Preview tabs (`public/js/preview.js`) use `sandbox="allow-scripts allow-forms allow-popups allow-downloads allow-modals"`; intercept popups/downloads from sandboxed subframes safely inside the native WebView delegate so they cannot navigate the top-level frame or trigger the bridge.
- **Client Identification (Requires Small App/Server Update):**
  - **Behavior in `v2.5.1`:** Appending `WebTunMobile/2.5.1 (iOS)` to the User-Agent alone does **not** make WebTun label the device accurately. Both `lib/server/auth.js` (`parseDevice`) and `public/js/core.js` (`clientDeviceLabel`) only match `windows|android|iphone|ipad|mac os|linux` and `edg/|chrome/|firefox/|safari`, and the frontend always sends `device: clientDeviceLabel()` as an explicit `hint` that overrides `User-Agent`.
  - **Implementation:** Update `clientDeviceLabel()` in `public/js/core.js` to return `WebTun App · iOS` / `WebTun App · Android` when `window.webtunMobile` is present, and extend `parseDevice()` in `lib/server/auth.js` to recognize `WebTunMobile/[\d.]+` as a fallback when no hint is sent.
  - **UA Hash Side-Effect:** Note that `lib/server/auth.js` stores `uaHash` (SHA-256 of `User-Agent`) on remembered safe-device entries. App version bumps inside the UA string will change `uaHash`; prefer a stable token or omit the patch number from the UA token (passing `appVersion` via `window.webtunMobile.appVersion` instead) so app updates don't unnecessarily churn device signatures.

### 4.3 Local Network, HTTPS & Self-Signed Certificates
- **Default:** Enforce `https://` for remote domains (Cloudflare Tunnel, reverse proxies, public domains).
- **LAN & Tailscale Support:** Users frequently connect to `http://192.168.x.x:3000`, `http://10.x.x.x:3000`, or `http://100.64.x.x:3000` (Tailscale).
  - **iOS (`Info.plist`):** Request `NSLocalNetworkUsageDescription` and configure `NSAllowsLocalNetworking = true` (keeps full ATS enforcement for public internet domains while allowing RFC1918 / `.local` targets). **Caveat:** `100.64.0.0/10` (Tailscale CGNAT) is not universally classified as "local" by ATS on all iOS versions — recommend Tailscale MagicDNS HTTPS certs (`*.ts.net`) or Cloudflare Tunnel, and test plain `http://100.64.x.x` explicitly on real iOS devices.
  - **Android (`network_security_config.xml`):** Android `<domain-config>` matches hostnames/IPs, **not** CIDR blocks (`10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16`, `100.64.0.0/10`). Make an explicit **Phase 0 decision**:
    - *Strict Play-safe default (recommended):* Keep `cleartextTrafficPermitted="false"` globally and require HTTPS for non-`localhost` hosts (Tailscale HTTPS certs, Caddy, or Cloudflare Tunnel).
    - *LAN HTTP opt-in alternative:* If plain HTTP to arbitrary RFC1918/Tailscale IPs is required in the store build, either justify `<base-config cleartextTrafficPermitted="true">` with user-gated `https://` default + per-host HTTP warning (note Google Play policy scrutiny), or ship a separate sideload/direct-APK flavor for unrestricted LAN HTTP.
- **Self-Signed TLS Certs (Important):** Do **not** blindly ignore certificate errors globally. Either instruct users to trust their homelab root CA in OS settings (Settings → Certificate Trust on iOS / User CA cert on Android) or defer per-host SPKI fingerprint pinning (TOFU prompt with visible SHA-256 fingerprint) to Phase 3.
- **Host Probing Advantage Over Web UI:** WebTun's server-side `POST /api/hosts/ping` (`lib/server/audit.js`) requires `ALLOW_FULL_FS=true`, `operator`/`admin` role, and rejects loopback/private RFC1918 IPs (`isBlockedTunnelIp`). The mobile Host Launcher's native `CapacitorHttp.request()` probe to `GET /api/auth/required` bypasses those restrictions cleanly — working for `viewer` roles and LAN/Tailscale hosts alike. Note that `GET /api/auth/required` intentionally returns only `{ required, multiUser }` (no server version); `GET /api/version` requires authentication (`checkPin`), so version-drift checks must run *after* login (matching `public/js/hosts.js`).

### 4.4 WebAuthn / Passkeys & Auth Flows
- **PIN & Multi-User RBAC:** Work out of the box over HTTPS/WSS.
- **"Remember this browser once" (`safeToken`):** Works per server origin, preserving one-time token consumption and distinct-device behavior.
- **Pending Device Approval:** Works identically; the mobile app displays the pending screen and resumes immediately on approval via WebTun's `0x03` WS push event.
- **Passkeys (WebAuthn):** Inside `WKWebView` / Android WebView, passkeys require server-side domain association (`/.well-known/apple-app-site-association` on iOS, `/.well-known/assetlinks.json` on Android). Because WebTun is self-hosted on arbitrary user domains, the app should detect passkey availability gracefully and always offer PIN/password login (or optionally trigger the system browser for passkey auth if needed later).
- **Deep Link Phishing Protection (`webtun://connect?...`):** Custom URL schemes cannot be cryptographically bound to arbitrary user domains. Always validate parsed URLs (scheme `http:`/`https:`, no embedded credentials, no raw PIN/token params) and display a confirmation sheet showing the full origin before saving or opening a scanned QR or clicked `webtun://` link.

### 4.5 Store Billing, Licensing & Compliance Notes
- **Actual `v2.5.1` Billing Surface:** `public/index.html` does **not** render a standalone `"Pay with Stripe"` button (`#billing-checkout-btn` and `#billing-portal-btn` are absent in default `v2.5.1` HTML, though `startCheckout()`, `openBillingPortal()`, and `data-action="open-billing-portal"` remain in `public/js/security.js`). Instead, **line 1280** renders an **ID-less** `<details class="billing-controls">` (*"Purchase or renew a license"*) containing:
  - `#billing-request-btn` (`requestLicenseEmail()` — builds an email template with **indicative prices** `$3/month`, `$115/year`, `$19/seat/month`, `$182/seat/year` and a `mailto:ptelgm.yt@gmail.com` link)
  - `#billing-checkout-link` (fallback anchor for `startCheckout()`)
  - `#billing-renewals` / `claimRenewal()`
  - **CRITICAL:** The CSS class `billing-controls` is reused on **four other security panels** in `public/index.html` (`#runtime-policy-details` line 1331, `#passkeys-details` line 1348, `#users-section` line 1358, and `#audit-log-details` line 1375). **Never** hide `.billing-controls` by class — add a dedicated ID (e.g., `id="billing-purchase-details"`) to line 1280 and hide *only* that element!
- **Apple App Store Guideline 3.1.1 (In-App Purchase) & Google Play Billing:** Under store review, leaving external checkout links, price quotes, *or* `mailto:` purchase instructions visible in the binary risks rejection. When `window.webtunMobile?.storeBuild === true`, hide `#billing-purchase-details` (and ensure `startCheckout`/`openBillingPortal` cannot fire in store builds, also suppressing/rewriting the `402` `{ upgrade: true }` toast in `public/js/core.js` if needed, and reviewing whether `.lic-matrix-wrap` tier comparison should remain informational-only). Enforce `storeBuild` with `Object.freeze` + native checks so remote servers cannot override it. Keep the app framed as a **self-hosted server companion client** (similar to Termius / Tailscale / Portainer companion clients), retaining only read-only license status and offline key activation (`#lic-key` / `saveLicenseKey()`).
- **Apple Guideline 5.1.1(v) (Account Deletion):** Clarify in App Review notes that WebTun has no hosted SaaS signup or in-app account creation — any RBAC users are provisioned locally by the user on their own self-hosted server (and can be removed by the server admin in Settings → Security).
- **Repository Licensing (`LICENSE` / `COMMERCIAL.md`):** WebTun `v1.5.7+` uses **PolyForm Noncommercial 1.0.0**. Store listings (especially any future commercial/Pro framing or third-party forks) must reflect the maintainer's licensing rights and copyright ownership; document this explicitly in Phase 0.
- **Apple Guideline 4.2 (Minimum Functionality):** A bare WebView pointing to one URL gets rejected. The bundled **Host Launcher** (multi-server profiles, QR pairing, health/latency probes, biometric lock, offline screen, native share/files, haptics, wake lock) ensures the app delivers substantial native utility even before connecting to a server.
- **Apple Guideline 2.5.2 (Remote Code):** Ensure the bundled `window.webtunMobile` bridge never executes arbitrary remote native code or modifies core app behavior outside acting as a browser/client to the user's own WebTun server (analogous to SSH/web clients and remote desktop apps). Document this clearly in App Review notes and provide a read-only demo test server URL + test PIN for reviewers.

---

## 5. Native Mobile UX & OS Capabilities

| Capability | Native Implementation | Integration With Existing WebTun Features |
|---|---|---|
| **Multi-Host Hub** | Bundled Host Launcher + explicit `CapacitorHttp.request()` probes (`GET /api/auth/required`) | Complements `public/js/hosts.js` (server-side `/api/hosts` bookmarks); works offline, for `viewer` roles, and for LAN/Tailscale hosts |
| **Quick Pairing (QR)** | `@capacitor-mlkit/barcode-scanning` (native camera, bypasses WebView `Permissions-Policy: camera=()`) | Scans `webtun://connect?url=https%3A%2F%2F...&name=Home` (never includes raw PINs/tokens; always shows confirmation sheet before saving) |
| **Terminal Keyboard & Safe Area** | `@capacitor/keyboard` with **single-source-of-truth resize** (`resize: 'none'` + JS inset OR tested per-OS mode) | **Avoid double-resizing:** `public/index.html` already sets `viewport-fit=cover, interactive-widget=resizes-content` and `public/js/terminal.js` already runs a `visualViewport` + `.keyboard-docked` engine. Verify Android 15+ (API 35) edge-to-edge insets too |
| **Android Hardware Back Button** | `@capacitor/app` `backButton` listener | On remote host: closes open overlays/drawers/menus first, then navigates back to Host Launcher (prevents accidental exit during active sessions). On Host Launcher: calls `App.exitApp()` |
| **Extra-Keys Bar & Haptics** | `@capacitor/haptics` (selection/impact/notification) | Hook once inside `triggerHaptic(type)` (`public/js/terminal.js`) + route `public/js/terminal.js` lines 1192/1208 (`navigator.vibrate?.(20|25)` word-select) and `public/js/ui.js` line 1140 (`navigator.vibrate(30)` long-press) through it |
| **Keep Screen Awake** | `@capacitor-community/keep-awake` | Hook inside `requestWakeLock()` / `releaseWakeLock()` in **`public/js/settings.js`** using a sentinel value (`'native'`) so `visibilitychange` doesn't re-invoke unnecessarily and skips the hidden `<video>` loop fallback |
| **File Download & Share (Streaming-Safe)** | Native streaming download (`URLSession` / `DownloadManager` with `x-pin-token` header) + `@capacitor/filesystem` + `@capacitor/share` | **Avoid base64 OOM & temp-zip races:** `/api/files/download` streams up to **1 GB** zips and supports HTTP `Range` (`lib/server/files.js`). `downloadUrl()` **must resolve only on completion/failure** (not enqueue) because `downloadSelected()` (`files.js:2757`) immediately deletes temp batch zips after `await downloadFile(zipPath)`. Preserve `.zip` suffix for directories (`Content-Disposition`/`application/zip`) and emit progress/cancel events to Transfer Center (`txCreate`/`txTick`/`txFinish`). Reserve `saveFile()` (base64) only for small in-memory exports (prompting before saving unencrypted SSH private keys) |
| **File Upload** | Native `<input type="file">` wired to WebView picker + photo/camera permissions | Works with `public/js/transfers.js:302` (`XMLHttpRequest` multipart POST to `/api/files/upload`); verify Android WebView `onShowFileChooser` handles multi-file + directory picks cleanly |
| **Media Streaming** | Top-level WebView `<video>`/`<audio>` (`public/js/viewers.js:734`) | Uses `/api/files/download?path=...&token=...` with HTTP `Range`; test iOS AVPlayer and Android MediaPlayer playback/seeking explicitly in real-device QA |
| **Clipboard & Paste UX** | `@capacitor/clipboard` fallback / real-device QA | iOS shows paste-permission banners for programmatic `navigator.clipboard.readText()` used by terminal paste & OSC 52 (`public/js/terminal.js`) |
| **Background / Foreground** | `@capacitor/app` `appStateChange` | iOS suspends `WKWebView` JS timers & drops WebSockets quickly (~5–30 s) in background; server-side **tmux** / PTY persistence keeps running processes alive, while foreground resume reattaches via `terminal-connection.js` (`core.js:982`). Pauses stats polling in background and guards `pagehide` listeners |
| **Deep Links & Shortcuts** | `webtun://` custom scheme + App Shortcuts (Android) / Quick Actions (iOS) | Matches `public/manifest.json` shortcut (`/?newTerm=1`, handled in `public/js/core.js:975`) and "Connect to Last Host" |
| **Splash & Status Bar** | `@capacitor/splash-screen` + `@capacitor/status-bar` | Eliminates cold-boot white flash and keeps status-bar icon contrast matched to WebTun's dark/light theme (`#1a1b26` / `#f9f9fb`) |
| **Notifications (Phased)** | Phase 3: `@capacitor/local-notifications` (foreground/active alerts); Phase 5: optional opt-in self-hosted push relay (APNs/FCM or `ntfy` / UnifiedPush) | Pending login approvals, resource alerts, and long command completion without requiring a mandatory WebTun cloud backend |
| **App Icon & Splash Assets** | `@capacitor/assets` generated from `public/icon.svg` / `public/icon-512.png` | Consistent terminal mark across launcher, adaptive icon, and dark/light splash (`#1a1b26` / `#f9f9fb`) |

---

## 6. Minimal Existing WebTun Integration Points

Only small, additive, feature-detected hooks are needed in the core web app (zero impact on browsers or Electron; preserve compatibility with `npm test` and `npm run test:e2e`):

1. **Injected Bridge (`window.webtunMobile`):**
   - Exposed (via `Object.freeze`) by the native shell through origin-verified script/handler injection before page scripts run (gated strictly to the active configured host origin — never injected into external domains or sandboxed iframes, and never via CSP-blocked HTML inline `<script>` rewriting).
   - Minimal surface (mirrors key `electron/preload.js` host-switching APIs):
     ```ts
     interface WebTunMobileBridge {
       readonly platform: 'ios' | 'android';
       readonly appVersion: string;
       readonly storeBuild: boolean;          // true for Play/App Store binaries
       openHostLauncher(): Promise<void>;
       switchHost(url: string): Promise<void>; // validates origin & confirms unsaved hosts
       probeHost?(url: string): Promise<{ online: boolean; ms?: number; error?: string }>;
       haptic(kind: 'light' | 'medium' | 'heavy' | 'warning'): Promise<void>;
       setKeepAwake(enabled: boolean): Promise<boolean>;
       // Streaming native download: MUST resolve only after completion/failure (not enqueue)
       // so downloadSelected() doesn't delete temp batch zips mid-transfer.
       downloadUrl(
         url: string,
         name: string,
         mime: string,
         headers: Record<string, string>,
         opts?: { jobId?: string }
       ): Promise<{ ok: boolean; bytes?: number; cancelled?: boolean; error?: string }>;
       cancelDownload?(jobId: string): Promise<void>;
       // Small in-memory exports only (SSH key, command JSON, history TXT, terminal .log)
       saveFile(name: string, base64: string, mime: string, opts?: { sensitive?: boolean }): Promise<void>;
       shareText(title: string, text: string): Promise<void>;
       notify(title: string, body: string): Promise<void>;
       openExternal(url: string): Promise<void>;
     }
     ```
2. **`public/js/core.js` & `public/js/misc.js` (Lifecycle, Device Label & PWA Suppression):**
   - Update `clientDeviceLabel()` (`core.js:335`) to return `WebTun App · iOS` / `WebTun App · Android` when `window.webtunMobile` is present (and extend `parseDevice()` in `lib/server/auth.js:325` as a fallback).
   - Skip `registerSW()` (defined in `misc.js:2095`, called in `core.js:887`) when running inside the Capacitor shell (or ensure clean cache invalidation on host switch).
   - Suppress the unconditional iOS "Add to Home Screen" PWA install banner (`misc.js:2056-2060`) when `window.webtunMobile` is present, and update `isInstalled` in `public/js/launchpad.js:1307` (`isStandalone || !!window.electronAPI || !!window.webtunMobile`).
   - Guard all four `pagehide` listeners (`core.js:997`, `editor-panel.js:665`, `files.js:1159`, `sync.js:158`) so BFCache restores re-wire listeners, restart SSE (`editor-panel.js`), and reopen `BroadcastChannel` (`sync.js`).
3. **`public/js/hosts.js`:**
   - Distinguish the two host lists clearly: `savedHosts` (`/api/hosts`, server-stored, Team Fleet Runner batch WS, `operator`/`admin` mutations) vs the native **Host Launcher** (device-local encrypted Keychain/Keystore, offline-first).
   - Wire `_openHostTarget(url, newWin)` (`hosts.js:102`) to `window.webtunMobile.switchHost(url)` (instead of letting `window.location.assign(url)` get caught by the native external-link interceptor and sent to `SFSafariViewController`/Custom Tabs), and mirror `probeHost` (`hosts.js:66`) if native probing from inside the workspace is desired. Add a "Switch in App Launcher" action calling `openHostLauncher()`.
4. **`public/js/settings.js` (NOT `ui.js`/`terminal.js`):**
   - Hook `window.webtunMobile?.setKeepAwake(true|false)` inside `requestWakeLock()` (`settings.js:1231`) and `releaseWakeLock()` (`settings.js:1299`). Set a sentinel (`wakeLock = window.wakeLock = 'native'`) when native wake lock succeeds so `visibilitychange` (`settings.js:1349`) doesn't re-invoke unnecessarily and skips the hidden `<video>` loop fallback; handle `!isElectron` denial toast cleanly (`settings.js:1315`).
5. **`public/js/terminal.js` & `public/js/ui.js`:**
   - Hook `window.webtunMobile?.haptic(type)` centrally inside `triggerHaptic(type)` (`terminal.js:1579`).
   - Route **all three** direct `navigator.vibrate` calls through `triggerHaptic(...)`: `terminal.js:1192` (double-tap word select), `terminal.js:1208` (long-press word select), and `ui.js:1140` (long-press).
6. **All Five Download / Export Call Sites (+ Preview Popout):**
   - `public/js/files.js` (`downloadFile`, line 2408): route through `window.webtunMobile.downloadUrl(...)` with `x-pin-token` header (never `?token=` query param) to stream up to 1 GB directory zips natively without base64 OOM crashes; await completion so `downloadSelected()` (`files.js:2757`) never deletes temp batch zips mid-transfer, handle `.zip` suffix for directories, and bridge progress/cancel events to Transfer Center (`txCreate`/`txTick`/`txFinish`).
   - `public/js/security.js` (`exportAuditLog`, line 999): route CSV/JSON export through `downloadUrl(...)` (or `saveFile(...)` for small responses).
   - `public/js/ssh.js` (`downloadSshOnceKey`, line 714): route through `saveFile(..., { sensitive: true })` so the native layer warns / prefers Share Sheet over unencrypted shared storage.
   - `public/js/terminal.js` (`exportTermScrollback`, line 2406) and `public/js/misc.js` (`exportCmdLibrary`, line 772; `exportCmdHist`, line 982): route through `saveFile(...)`.
   - `public/js/preview.js` (line 145): route "open preview in new tab" `window.open(...)` through `openExternal(...)` (or in-app sheet) cleanly instead of failing silently in WebView.
7. **`public/js/security.js` & `public/index.html`:**
   - Add a dedicated ID (e.g., `id="billing-purchase-details"`) to the purchase `<details class="billing-controls">` block at `public/index.html:1280` (do **not** target `.billing-controls` by class — four unrelated security panels share that class). When `window.webtunMobile?.storeBuild === true`, hide `#billing-purchase-details`, keep only read-only license status and offline key entry (`#lic-key`), and suppress/neutralize `402` `{ upgrade: true }` nudges in `public/js/core.js:1043` if required by review. Guard `startCheckout()` / `openBillingPortal()` against `window.open('about:blank')` in non-store WebView builds by routing returned URLs through `window.webtunMobile.openExternal(url)`.
8. **`public/js/misc.js` (Exit & Update UX):**
   - `exitApp()` (`misc.js:2021`) calls `POST /api/system/shutdown` on non-Electron clients — relabel or hide `#exit-app-btn` inside the mobile app so users don't accidentally shut down their remote server thinking it closes the phone app.
   - In `refreshVersion()` (`misc.js:2380`), `checkForElectronUpdates()` (`misc.js:2401`), `copyUpdateNpmCmd()` (`misc.js:2375`), `#about-update-btn`, and `#update-overlay`, distinguish *server* updates (`npm install -g webtun@latest`) from *mobile app* updates (App Store / Play Store / GitHub Releases).
9. **Optional Pairing QR Modal (Settings → Mobile) + Docs:**
   - WebTun currently has **zero** QR generator dependency in `package.json`. Vendor a tiny zero-dependency SVG QR encoder under `public/vendor/` (and add it to `public/sw.js` `PRECACHE` while bumping `CACHE` from `webtun-v92`) to encode `webtun://connect?url=<encoded-origin>&name=<encoded-label>` (no secrets embedded).
   - Per `AGENTS.md`, update `public/docs.html` in the same change whenever user-facing mobile features (e.g., Settings → Mobile QR modal) land.

---

## 7. GitHub Actions CI/CD Pipeline Architecture

This pipeline mirrors WebTun's existing `.github/workflows/build.yml` security standards:
- **SHA-pinned actions** (never floating `@v4` tags)
- **`permissions: { contents: read }`** by default (`contents: write` / `attestations: write` only on the release job)
- **`persist-credentials: false`** on every `actions/checkout`
- **`concurrency`** cancellation on non-tag runs
- **`SHA256SUMS.txt`**, **SPDX SBOM**, and **build provenance attestation** on release tags

### 7.1 Workflow Split

| Workflow File | Trigger | Purpose | Artifacts |
|---|---|---|---|
| `.github/workflows/mobile-check.yml` | PRs & pushes touching `mobile/**` or `package.json` | Validate `mobile/` scripts & config, Android debug APK build, optional iOS simulator build | Debug APK (7-day retention) |
| `.github/workflows/mobile-build.yml` | Tag push `v*` (or `workflow_dispatch`) | Build signed Android (`.apk` + `.aab`) and iOS (`.ipa`); attach mobile assets to release **after** or separately from `build.yml` without racing | `.apk`, `.aab`, `.ipa`, `MOBILE-SHA256SUMS.txt`, SPDX SBOM |

> **Key CI Constraints:**
> 1. **`verify-version.js` rejects `mobile-v*` tags:** `verify-version.js` inspects `GITHUB_REF` / `GITHUB_REF_NAME` for any `refs/tags/*` ref and fails if the tag doesn't start with `v` and match `package.json#version`. Either release mobile on the unified `v*` tag (recommended for simplicity) or skip `verify-version.js` on `mobile-v*` tags and validate `mobile/package.json` separately.
> 2. **GitHub Release race & `webtun-*` artifact glob:** `build.yml` also triggers on `push: tags: ['v*']` and runs `softprops/action-gh-release` (`fail_on_unmatched_files: true`). Running a second `softprops/action-gh-release` in parallel from `mobile-build.yml` risks racing release creation/updates. Prefer either `workflow_call` / `workflow_run` ordering, a dedicated `mobile-v*` release tag (with its own version check), or a single release job once mobile builds stabilize. Note that `build.yml`'s `release` job downloads `pattern: webtun-*` (`merge-multiple: true`), so `webtun-mobile-*` artifacts would automatically match if merged.
> 3. **Unsigned debug APKs must not publish to GitHub Releases:** Before Android signing secrets are configured, `build-android` falls back to `*-debug.apk`. Guard `release-mobile` so debug APKs are excluded from public releases (never match `webtun-v*` indiscriminately).
> 4. **Cost optimization:** GitHub Actions `macos-15` runners bill at a 10× minute multiplier on private repos (free on public repos). Run iOS builds only on release tags, `workflow_dispatch`, or PRs labeled `build-ios` rather than every push.

### 7.2 Android Build Flow (`ubuntu-latest`)
1. Checkout (`persist-credentials: false`).
2. Setup Node `24.24.0` (matching `build.yml`) + Java `21` (`temurin`) + Gradle cache.
3. Run `npm ci` inside `mobile/` + `node mobile/scripts/sync-version.js` with **`VERSION_CODE` already in `env`** (syncs `package.json` version into Gradle `versionName` and computes monotonic `versionCode` — **do not** rely on bare `github.run_number`, which resets if the workflow is renamed; use e.g. `major*1000000 + minor*10000 + patch*100 + (run_offset)` or a Play API lookup).
4. Run `npx cap sync android`.
5. Decode optional `ANDROID_KEYSTORE_BASE64` into `${RUNNER_TEMP}/release.jks` (never inside repo workspace).
6. Run `./gradlew assembleRelease bundleRelease` (falls back cleanly to `assembleDebug` when signing secrets are absent — matching WebTun's unsigned-by-default desktop builds).
7. Always delete `${RUNNER_TEMP}/release.jks` in an `if: always()` cleanup step.
8. Verify APK signature with `apksigner verify` (when signed) and upload artifacts (`webtun-android-<ver>.apk` for GitHub Releases sideloading + `webtun-android-<ver>.aab` for Google Play).
9. *(Optional on release tags with Play secret present)* Upload `.aab` to Google Play **internal** track via SHA-pinned `r0adkll/upload-google-play`.

### 7.3 iOS Build Flow (`macos-15`)
1. Checkout (`persist-credentials: false`).
2. Setup Node `24.24.0` + select Xcode 16.x + cache SPM / CocoaPods / `mobile/node_modules`.
3. Run `npm ci` inside `mobile/` + `node mobile/scripts/sync-version.js` with `BUILD_NUMBER` set (`MARKETING_VERSION`, `CURRENT_PROJECT_VERSION`).
4. Run `npx cap sync ios`.
5. **If Apple signing secrets are present (`CERT_B64`, `CERT_PW`, `PROFILE_B64`, `APPLE_TEAM_ID`):**
   - Set `umask 077` and `set -euo pipefail`, then create an ephemeral keychain in `${RUNNER_TEMP}/build.keychain-db` with a random password.
   - Import `IOS_DIST_CERT_P12_BASE64` (`codesign` partition list configured).
   - Install `IOS_PROVISION_PROFILE_BASE64` into both `~/Library/MobileDevice/Provisioning Profiles/` and (for Xcode 16+) `~/Library/Developer/Xcode/UserData/Provisioning Profiles/`.
   - Record existing user keychains (`EXISTING_KCS`) before prepending the ephemeral keychain, and **restore** the original search list during cleanup.
   - Run `xcodebuild -workspace ... -scheme App -configuration Release -archivePath build/WebTun.xcarchive` with `DEVELOPMENT_TEAM`, `CODE_SIGN_STYLE=Manual`, `CODE_SIGN_IDENTITY="Apple Distribution"`, and **`PROVISIONING_PROFILE_SPECIFIER="$UUID"`**.
   - Copy `mobile/ios/ExportOptions.plist` to `${RUNNER_TEMP}/ExportOptions.plist`, populate `teamID` and `provisioningProfiles.<bundleId> = $UUID` via `PlistBuddy`, and run `xcodebuild -exportArchive`, copying `"${RUNNER_TEMP}/export/"*.ipa` (avoid hardcoding `App.ipa`).
   - *(Optional)* Upload to **TestFlight** using App Store Connect API Key (`xcrun altool --upload-app` or Fastlane `pilot`) — avoids 2FA prompts completely.
   - **Always** restore the keychain search list and delete the ephemeral keychain, `.p12`, `.mobileprovision` (from both profile directories), temp `ExportOptions.plist`, and `.p8` key in an `if: always()` step.
6. **If signing secrets are absent:** Build an unsigned Simulator archive (`-sdk iphonesimulator CODE_SIGNING_ALLOWED=NO`) as a CI compile gate so PRs/forks stay green.

### 7.4 Required GitHub Actions Secrets Matrix

| Secret Name | Platform | Purpose | Required For |
|---|---|---|---|
| `ANDROID_KEYSTORE_BASE64` | Android | Base64-encoded upload/release `.jks` keystore | Signed APK / AAB |
| `ANDROID_KEYSTORE_PASSWORD` | Android | Keystore password | Signed APK / AAB |
| `ANDROID_KEY_ALIAS` | Android | Signing key alias | Signed APK / AAB |
| `ANDROID_KEY_PASSWORD` | Android | Signing key password | Signed APK / AAB |
| `GOOGLE_PLAY_SERVICE_ACCOUNT_JSON` | Android | Play Developer API JSON (internal track only) | Automated Play upload |
| `IOS_DIST_CERT_P12_BASE64` | iOS | Base64-encoded Apple Distribution `.p12` | Signed IPA |
| `IOS_DIST_CERT_PASSWORD` | iOS | Password for `.p12` | Signed IPA |
| `IOS_PROVISION_PROFILE_BASE64` | iOS | Base64-encoded App Store `.mobileprovision` | Signed IPA |
| `APPLE_TEAM_ID` | iOS | 10-character Apple Developer Team ID | Signed IPA (reusable from `build.yml`) |
| `APP_STORE_CONNECT_KEY_ID` | iOS | ASC API Key ID | TestFlight upload |
| `APP_STORE_CONNECT_ISSUER_ID` | iOS | ASC API Issuer UUID | TestFlight upload |
| `APP_STORE_CONNECT_PRIVATE_KEY_P8` | iOS | ASC `.p8` private key contents | TestFlight upload |

### 7.5 Annotated Workflow Blueprint (`.github/workflows/mobile-build.yml`)

```yaml
name: Mobile Build

on:
  push:
    tags:
      - 'v*'
      # Only add 'mobile-v*' if verify-version.js is skipped for mobile-only tags (see 7.1)
  workflow_dispatch:
    inputs:
      platforms:
        description: 'Platforms (android,ios)'
        required: false
        default: 'android,ios'
      publish_stores:
        description: 'Upload signed builds to Play Internal / TestFlight'
        type: boolean
        default: false

concurrency:
  group: mobile-build-${{ github.ref }}
  cancel-in-progress: ${{ !startsWith(github.ref, 'refs/tags/') }}

permissions:
  contents: read

jobs:
  verify-mobile:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24.24.0
          cache: npm
          cache-dependency-path: mobile/package-lock.json

      - name: Version guard (root manifest)
        run: node verify-version.js

      - name: Install & validate mobile workspace
        working-directory: mobile
        run: |
          npm ci --prefer-offline --no-audit --no-fund
          node scripts/check-mobile.js
          # Do NOT run sync-version.js --check here on v* tags — pure npm version bumps
          # only update root package.json; build jobs sync mobile versions from root.

  build-android:
    needs: verify-mobile
    if: contains(inputs.platforms, 'android') || github.event_name != 'workflow_dispatch' || inputs.platforms == ''
    runs-on: ubuntu-latest
    timeout-minutes: 30
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24.24.0
          cache: npm
          cache-dependency-path: mobile/package-lock.json

      # Pin exact SHA when committing workflow to GitHub
      - uses: actions/setup-java@v4
        with:
          distribution: temurin
          java-version: '21'
          cache: gradle

      - name: Sync Capacitor Android
        working-directory: mobile
        run: |
          npm ci --prefer-offline --no-audit --no-fund
          # Compute monotonic versionCode from root version (adjust run offset for Play releases)
          VERSION_CODE=$(node -e "const [M,m,p]=require('../package.json').version.split('.').map(Number); console.log(M*1000000 + m*10000 + p*100 + (${{ github.run_number }} % 100));")
          VERSION_CODE="$VERSION_CODE" node scripts/sync-version.js
          npx cap sync android

      - name: Build Android (signed release or unsigned debug)
        env:
          KEYSTORE_B64: ${{ secrets.ANDROID_KEYSTORE_BASE64 }}
          ANDROID_KEYSTORE_PASSWORD: ${{ secrets.ANDROID_KEYSTORE_PASSWORD }}
          ANDROID_KEY_ALIAS: ${{ secrets.ANDROID_KEY_ALIAS }}
          ANDROID_KEY_PASSWORD: ${{ secrets.ANDROID_KEY_PASSWORD }}
        run: |
          set -euo pipefail
          umask 077
          VERSION=$(node -p "require('./package.json').version")
          if [ -n "$KEYSTORE_B64" ]; then
            printf '%s' "$KEYSTORE_B64" | base64 -d > "${RUNNER_TEMP}/release.jks"
            chmod 600 "${RUNNER_TEMP}/release.jks"
            export ANDROID_KEYSTORE_PATH="${RUNNER_TEMP}/release.jks"
            (cd mobile/android && ./gradlew --no-daemon assembleRelease bundleRelease)
            APK="mobile/android/app/build/outputs/apk/release/app-release.apk"
            AAB="mobile/android/app/build/outputs/bundle/release/app-release.aab"
            APKSIGNER=$(find "${ANDROID_HOME:-$ANDROID_SDK_ROOT}/build-tools" -name apksigner | sort -V | tail -n 1)
            "$APKSIGNER" verify --verbose "$APK"
            cp "$APK" "webtun-v${VERSION}-android.apk"
            cp "$AAB" "webtun-v${VERSION}-android.aab"
          else
            (cd mobile/android && ./gradlew --no-daemon assembleDebug)
            cp mobile/android/app/build/outputs/apk/debug/app-debug.apk "webtun-v${VERSION}-android-debug.apk"
          fi

      - name: Cleanup keystore
        if: always()
        run: rm -f "${RUNNER_TEMP}/release.jks"

      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        with:
          name: webtun-mobile-android
          path: webtun-v*-android*
          retention-days: 14

      # Optional: gate Play Internal upload behind secret + explicit input/tag
      # - if: ${{ (inputs.publish_stores || startsWith(github.ref, 'refs/tags/')) && secrets.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON != '' }}
      #   uses: r0adkll/upload-google-play@<pinned-sha>
      #   with:
      #     serviceAccountJsonPlainText: ${{ secrets.GOOGLE_PLAY_SERVICE_ACCOUNT_JSON }}
      #     packageName: io.github.unnknown1.webtun
      #     releaseFiles: webtun-v*-android.aab
      #     track: internal

  build-ios:
    needs: verify-mobile
    if: contains(inputs.platforms, 'ios') || github.event_name != 'workflow_dispatch' || inputs.platforms == ''
    runs-on: macos-15
    timeout-minutes: 45
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24.24.0
          cache: npm
          cache-dependency-path: mobile/package-lock.json

      - name: Sync Capacitor iOS
        working-directory: mobile
        run: |
          npm ci --prefer-offline --no-audit --no-fund
          node scripts/sync-version.js
          npx cap sync ios

      - name: Build iOS (signed IPA or unsigned simulator build)
        env:
          CERT_B64: ${{ secrets.IOS_DIST_CERT_P12_BASE64 }}
          CERT_PW: ${{ secrets.IOS_DIST_CERT_PASSWORD }}
          PROFILE_B64: ${{ secrets.IOS_PROVISION_PROFILE_BASE64 }}
          APPLE_TEAM_ID: ${{ secrets.APPLE_TEAM_ID }}
          APP_BUNDLE_ID: io.github.unnknown1.webtun
        run: |
          set -euo pipefail
          umask 077
          VERSION=$(node -p "require('./package.json').version")
          if [ -n "$CERT_B64" ] && [ -n "$CERT_PW" ] && [ -n "$PROFILE_B64" ] && [ -n "$APPLE_TEAM_ID" ]; then
            KC="${RUNNER_TEMP}/build.keychain-db"
            KC_PW="$(openssl rand -hex 16)"
            ORIG_KCS=$(security list-keychains -d user | xargs || true)
            echo "ORIG_KCS=${ORIG_KCS}" >> "$GITHUB_ENV"
            security create-keychain -p "$KC_PW" "$KC"
            security set-keychain-settings -lut 21600 "$KC"
            security unlock-keychain -p "$KC_PW" "$KC"
            printf '%s' "$CERT_B64" | base64 -d > "${RUNNER_TEMP}/dist.p12"
            chmod 600 "${RUNNER_TEMP}/dist.p12"
            security import "${RUNNER_TEMP}/dist.p12" -P "$CERT_PW" -A -t cert -f pkcs12 -k "$KC"
            security set-key-partition-list -S apple-tool:,apple: -k "$KC_PW" "$KC"
            security list-keychains -d user -s "$KC" $ORIG_KCS
            mkdir -p "$HOME/Library/MobileDevice/Provisioning Profiles" "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles"
            printf '%s' "$PROFILE_B64" | base64 -d > "${RUNNER_TEMP}/dist.mobileprovision"
            chmod 600 "${RUNNER_TEMP}/dist.mobileprovision"
            UUID=$(/usr/libexec/PlistBuddy -c 'Print :UUID' /dev/stdin <<< "$(security cms -D -i "${RUNNER_TEMP}/dist.mobileprovision")")
            echo "PROFILE_UUID=${UUID}" >> "$GITHUB_ENV"
            cp "${RUNNER_TEMP}/dist.mobileprovision" "$HOME/Library/MobileDevice/Provisioning Profiles/${UUID}.mobileprovision"
            cp "${RUNNER_TEMP}/dist.mobileprovision" "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles/${UUID}.mobileprovision"
            xcodebuild -workspace mobile/ios/App/App.xcworkspace \
              -scheme App -configuration Release \
              -archivePath "${RUNNER_TEMP}/WebTun.xcarchive" \
              DEVELOPMENT_TEAM="$APPLE_TEAM_ID" \
              CODE_SIGN_STYLE=Manual \
              CODE_SIGN_IDENTITY="Apple Distribution" \
              PROVISIONING_PROFILE_SPECIFIER="$UUID" \
              archive
            # Populate runtime teamID + provisioningProfiles on a temp copy of ExportOptions.plist
            EXPORT_PLIST="${RUNNER_TEMP}/ExportOptions.plist"
            cp mobile/ios/ExportOptions.plist "$EXPORT_PLIST"
            /usr/libexec/PlistBuddy -c "Set :teamID ${APPLE_TEAM_ID}" "$EXPORT_PLIST"
            /usr/libexec/PlistBuddy -c "Delete :provisioningProfiles" "$EXPORT_PLIST" 2>/dev/null || true
            /usr/libexec/PlistBuddy -c "Add :provisioningProfiles dict" "$EXPORT_PLIST"
            /usr/libexec/PlistBuddy -c "Add :provisioningProfiles:${APP_BUNDLE_ID} string ${UUID}" "$EXPORT_PLIST"
            xcodebuild -exportArchive \
              -archivePath "${RUNNER_TEMP}/WebTun.xcarchive" \
              -exportOptionsPlist "$EXPORT_PLIST" \
              -exportPath "${RUNNER_TEMP}/export"
            IPA_PATH=$(ls "${RUNNER_TEMP}/export/"*.ipa | head -n 1)
            cp "$IPA_PATH" "webtun-v${VERSION}-ios.ipa"
          else
            xcodebuild -workspace mobile/ios/App/App.xcworkspace \
              -scheme App -configuration Debug -sdk iphonesimulator \
              -destination 'generic/platform=iOS Simulator' \
              CODE_SIGNING_ALLOWED=NO build
          fi

      # Optional: upload signed IPA to TestFlight via App Store Connect API Key
      # - if: ${{ (inputs.publish_stores || startsWith(github.ref, 'refs/tags/')) && secrets.APP_STORE_CONNECT_PRIVATE_KEY_P8 != '' }}
      #   env:
      #     ASC_KEY_ID: ${{ secrets.APP_STORE_CONNECT_KEY_ID }}
      #     ASC_ISSUER_ID: ${{ secrets.APP_STORE_CONNECT_ISSUER_ID }}
      #     ASC_P8: ${{ secrets.APP_STORE_CONNECT_PRIVATE_KEY_P8 }}
      #   run: |
      #     set -euo pipefail
      #     umask 077
      #     mkdir -p "$HOME/.appstoreconnect/private_keys"
      #     printf '%s' "$ASC_P8" > "$HOME/.appstoreconnect/private_keys/AuthKey_${ASC_KEY_ID}.p8"
      #     xcrun altool --upload-app --type ios -f webtun-v*-ios.ipa --apiKey "$ASC_KEY_ID" --apiIssuer "$ASC_ISSUER_ID"

      - name: Cleanup Apple signing material
        if: always()
        run: |
          if [ -n "${ORIG_KCS:-}" ]; then
            security list-keychains -d user -s $ORIG_KCS 2>/dev/null || true
          fi
          security delete-keychain "${RUNNER_TEMP}/build.keychain-db" 2>/dev/null || true
          if [ -n "${PROFILE_UUID:-}" ]; then
            rm -f "$HOME/Library/MobileDevice/Provisioning Profiles/${PROFILE_UUID}.mobileprovision"
            rm -f "$HOME/Library/Developer/Xcode/UserData/Provisioning Profiles/${PROFILE_UUID}.mobileprovision"
          fi
          rm -f "${RUNNER_TEMP}/dist.p12" "${RUNNER_TEMP}/dist.mobileprovision" "${RUNNER_TEMP}/ExportOptions.plist" "$HOME/.appstoreconnect/private_keys/AuthKey_"*.p8

      - uses: actions/upload-artifact@cf430e030ddbb5b0abf93d22962f4752f3646cd9 # v7.0.2
        if: success()
        with:
          name: webtun-mobile-ios
          path: webtun-v*-ios.ipa
          if-no-files-found: ignore
          retention-days: 14

  release-mobile:
    needs: [build-android, build-ios]
    if: startsWith(github.ref, 'refs/tags/')
    runs-on: ubuntu-latest
    permissions:
      contents: write
      attestations: write
      id-token: write
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false

      - uses: actions/setup-node@8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce # v7.2.0
        with:
          node-version: 24.24.0

      - uses: actions/download-artifact@9000827ccba6bdab643e8b6fd33ac0654aef8333 # v8.0.2
        with:
          pattern: webtun-mobile-*
          merge-multiple: true

      - name: Mobile SBOM & Checksums (signed release assets only)
        run: |
          shopt -s nullglob
          ASSETS=()
          for f in webtun-v*; do
            case "$f" in *-debug.apk) continue ;; esac
            ASSETS+=("$f")
          done
          if [ "${#ASSETS[@]}" -eq 0 ]; then echo "No signed mobile release assets — skipping release upload"; echo "HAS_ASSETS=false" >> "$GITHUB_ENV"; exit 0; fi
          echo "HAS_ASSETS=true" >> "$GITHUB_ENV"
          (cd mobile && npm sbom --package-lock-only --omit=dev --sbom-format spdx) > "webtun-mobile-${GITHUB_REF_NAME}.spdx.json"
          sha256sum "${ASSETS[@]}" > MOBILE-SHA256SUMS.txt
          cat MOBILE-SHA256SUMS.txt

      - if: env.HAS_ASSETS == 'true'
        uses: actions/attest-build-provenance@4d101475d8b20a2381f78447822ac1eab6504dd8 # v4.2.2
        with:
          subject-path: MOBILE-SHA256SUMS.txt

      # NOTE: Avoid racing build.yml's softprops/action-gh-release on the same `v*` tag.
      # Either trigger this job via `workflow_run` after Build completes, use a dedicated
      # `mobile-v*` tag (with verify-version.js gated), or merge into a single release job
      # (remember build.yml downloads `pattern: webtun-*`, which matches `webtun-mobile-*`).
      - if: env.HAS_ASSETS == 'true'
        uses: softprops/action-gh-release@76df9a0d4636bcedaa4271df5a97749b18adabf5 # v3.0.6
        with:
          files: |
            webtun-v*
            !webtun-v*-debug.apk
            MOBILE-SHA256SUMS.txt
            webtun-mobile-*.spdx.json
          fail_on_unmatched_files: true
```

> **Note before committing the workflow:** Pin `actions/setup-java` (and any store-upload action) to an exact 40-char commit SHA, matching the discipline used in `.github/workflows/build.yml`.

---

## 8. Versioning, Distribution & Store Compliance Checklist

### Versioning Scheme
- **App Display Version (`versionName` / `CFBundleShortVersionString`):** Mirrors root `package.json` (`2.5.1`).
- **Build Number (`versionCode` / `CFBundleVersion`):** Monotonic integer computed in CI (e.g., `major*1000000 + minor*10000 + patch*100 + (run_number % 100)` or a Play API lookup) so Play Store and TestFlight never reject duplicate build numbers.
- **Compatibility:** Keep `mobile/scripts/sync-version.js --check` independent of `verify-version.js` so pure npm/server releases never block if no mobile change occurred.

### Distribution Channels
- **Android Direct (GitHub Releases):** Signed `.apk` alongside desktop installers, covered by `MOBILE-SHA256SUMS.txt` and build provenance attestation.
- **Google Play Store:** Target **API 35+** and verify **16 KB native library page-size alignment** for Capacitor/MLKit binaries. Upload `.aab` to **Internal testing** → **Closed testing** *(note: new personal Play accounts require 12 testers opted in for 14 days)* → **Production**. Complete Data Safety form (no third-party ads/tracking; camera used only for optional QR pairing; network connects solely to user-configured server).
- **Apple TestFlight & App Store:** Upload `.ipa` via ASC API key. Include `PrivacyInfo.xcprivacy` (declaring `UserDefaults`, Keychain, and any required-reason APIs such as `FileTimestamp`, `DiskSpace`, or `SystemBootTime` pulled in by Capacitor/plugins), provide App Review notes describing the self-hosted companion client model (including why Guideline 5.1.1(v) account deletion does not apply to self-hosted RBAC users) + a temporary demo WebTun URL/PIN, and declare `ITSAppUsesNonExemptEncryption = false` (only standard HTTPS/TLS).

---

## 9. Testing & QA Strategy

| Layer | Automated / Manual | Coverage |
|---|---|---|
| **Static & Config** | `mobile/scripts/check-mobile.js` in CI | No inline handlers in `mobile/www/`, valid `capacitor.config.ts`, version sync |
| **Android Build Gate** | `ubuntu-latest` CI | Clean Gradle compilation, signature verification (`apksigner verify`), APK size check |
| **iOS Build Gate** | `macos-15` CI | Clean `xcodebuild` compile (simulator unsigned / device signed archive) |
| **Existing Web E2E** | `npm run test:e2e` + `--project=webkit-mobile` (`.github/workflows/pr-check.yml`) | Ensures small `window.webtunMobile` hooks never regress desktop, Chromium mobile, or WebKit mobile flows |
| **Real-Device Matrix** | Pre-release checklist | 1. iPhone (Face ID, Dynamic Island safe-area, single-source soft keyboard resize, paste-permission banner, Files save/share, **no PWA install banner**, BFCache resume incl. SSE & `BroadcastChannel`, PDF/EPUB/Office viewer memory, AVPlayer video/audio Range streaming, plain `http://100.64.x.x` Tailscale ATS behavior)<br>2. Android (gesture nav + API 35 edge-to-edge insets, 16 KB page-size alignment, hardware back button over overlays & Host Launcher exit, hardware keyboard, LAN HTTP policy, multi-file upload picker + `downloadSelected()` temp-zip completion, MediaPlayer video/audio Range streaming, QR scan)<br>3. Networks: Cloudflare Tunnel, Tailscale IP/MagicDNS, local LAN (including `viewer` role host probe), offline-to-online resume & `hosts.js` `switchHost`<br>4. Security: biometric lock after background, external link & `preview.js` popout open in SFSafari/Custom Tab, `webtun://` confirmation sheet, sandboxed preview cannot invoke native bridge, frozen `storeBuild` cannot be spoofed, pending-device approval + revocation |

---

## 10. Phased Implementation Roadmap

| Phase | Milestone | Key Deliverables | Rough Scope |
|---|---|---|---|
| **Phase 0** | Accounts & Decisions | Confirm permanent bundle ID (`com.webtun.app` vs `io.github.unnknown1.webtun`), confirm PolyForm Noncommercial / commercial store licensing posture, decide Android cleartext LAN HTTP policy (HTTPS-only Play default vs opt-in/flavor), register Google Play ($25 one-time) & Apple Developer ($99/yr), decide release-tag strategy (`v*` ordered vs `mobile-v*`), decide initial distribution (APK + TestFlight first) | 1 day |
| **Phase 1** | Scaffold & Host Launcher | Create `mobile/` (plus `.dockerignore`/`.npmignore` entries), Capacitor config (`CapacitorHttp.enabled: false`), icon/splash/status-bar plugins, offline Host Launcher (`www/`), secure storage, native host probe, frozen origin-checked `window.webtunMobile` bridge (incl. `switchHost`) | 2–3 days |
| **Phase 2** | GitHub Actions CI | Add `mobile-check.yml` + `mobile-build.yml` (tag guard, monotonic `VERSION_CODE`, signed-only release guard, iOS manual signing with runtime `ExportOptions.plist` & keychain restore, `apksigner verify`, and serialized release upload), verify unsigned PR builds, configure Android keystore & Apple signing secrets, produce first signed `.apk`/`.aab`/`.ipa` | 1–2 days |
| **Phase 3** | Native Polish | Biometric gate, QR pairing (plus Settings → Mobile QR modal using vendored zero-dep SVG QR encoder + `public/sw.js` bump from `webtun-v92` + `public/docs.html` update), single-source keyboard height sync, Android back button, centralized haptics (`triggerHaptic` + `terminal.js:1192/1208` + `ui.js:1140`), Wake Lock (`settings.js` `'native'` sentinel), streaming `downloadUrl` (completion-awaited + Transfer Center progress) + `saveFile` across all 5 export sites, `clientDeviceLabel`/`parseDevice` update, iOS PWA banner suppression + launchpad `isInstalled`, store billing hide via dedicated `#billing-purchase-details` ID, `preview.js` popout routing, 4-listener `pagehide`/BFCache handling, local notifications | 4–6 days |
| **Phase 4** | Beta Distribution | Publish GitHub Release APK, Google Play Internal/Closed track, Apple TestFlight beta; run real-device matrix & fix edge cases | 1–2 weeks (mostly review/testing wait) |
| **Phase 5** | Public Launch & Extras | Store screenshots/privacy manifests/review notes, App Store & Play Production release; optional future self-hosted push relay (`ntfy` / UnifiedPush / APNs-FCM gateway) | 1–2 weeks |

---

## 11. Risk Register & Mitigations

| Risk | Likelihood | Impact | Mitigation |
|---|---|---|---|
| **App Store Guideline 4.2 rejection ("repackaged website")** | Medium | High | Ship genuine native Host Launcher, biometric lock, QR pairing, haptics, native Files/Share, Wake Lock, and clear review demo credentials |
| **App Store Guideline 3.1.1 (external Stripe / email billing)** | Medium | High | Add dedicated `id="billing-purchase-details"` to `public/index.html:1280` (never hide `.billing-controls` by class — 4 security panels share it); freeze `storeBuild: true` natively to hide purchase UI, check `.lic-matrix-wrap` wording & `402` upgrade toast, and keep only read-only status + offline key activation |
| **iOS `WKWebView` keyboard / double-resize bugs** | High | Medium | Reconcile `@capacitor/keyboard` with existing `interactive-widget=resizes-content` + `public/js/terminal.js` `visualViewport` engine so keyboard height is never deducted twice; test early on real iPhones |
| **Base64 OOM crashes or `downloadSelected()` temp-zip race** | High | High | Use native streaming `downloadUrl()` (with `x-pin-token` header) resolving **only on completion/failure** so `downloadSelected()` doesn't delete batch zips mid-transfer; preserve directory `.zip` naming; reserve base64 `saveFile()` strictly for small in-memory exports |
| **Bridge exposed to untrusted origins / CSP-blocked inline injection** | Low | Critical | Inject frozen `window.webtunMobile` via `WKUserScript` / `addWebMessageListener` (never HTML inline `<script>` rewriting, which `server.js` CSP blocks) strictly into the exact active host origin's top frame; validate caller origin on every native call |
| **`CapacitorHttp` global patch breaking streaming/uploads** | High | High | Keep `CapacitorHttp.enabled: false`; invoke `CapacitorHttp.request()` explicitly only from `mobile/www/` |
| **CI tag failure / release race / debug APK leak** | High | High | Do not pass `mobile-v*` tags to `verify-version.js` or run `sync-version.js --check` against root-only bumps; exclude `*-debug.apk` from `release-mobile`; serialize or split `softprops/action-gh-release` so `mobile-build.yml` never races `build.yml` |
| **Malicious `webtun://` QR / deep-link redirection** | Medium | High | Validate scheme (`http:`/`https:`), reject embedded credentials/PIN/token params, and always require confirmation before saving or opening a scanned URL |
| **Android CIDR gap & iOS Tailscale ATS (`100.64.x.x`)** | Medium | Medium | Decide LAN HTTP policy in Phase 0; recommend Cloudflare Tunnel / Tailscale MagicDNS HTTPS certs (`*.ts.net`); guide homelab CA install in OS Trust Settings; never disable TLS verification globally |
| **GitHub Actions `macos-15` minutes cost (private repo)** | Low–Medium | Low | Trigger iOS CI builds only on tags, `workflow_dispatch`, or explicit PR label (`build-ios`); cache SPM/CocoaPods and `mobile/node_modules` |
| **Passkeys failing on self-hosted domains without AASA/AssetLinks** | High | Low | Auto-fallback gracefully to PIN/password login inside WebView and document optional `/.well-known` setup for custom domains |
| **Post-auth vs pre-auth version compatibility check** | Low | Medium | Keep `GET /api/auth/required` version-free (preserving WebTun's intentional anti-recon policy); query authenticated `GET /api/version` **after** sign-in to warn on servers older than `v2.5.1` |
| **BFCache teardown leaving SSE / `BroadcastChannel` dead** | Medium | Medium | Handle all 4 `pagehide` sites (`core.js`, `editor-panel.js`, `files.js`, `sync.js`) on `pageshow` (`event.persisted`) / `appStateChange` |
| **PolyForm Noncommercial license alignment** | Low | Medium | Verify copyright/distribution rights before submitting to public app stores (`LICENSE` / `COMMERCIAL.md`) |

---

## 12. Immediate Next Step When Ready to Build

Start with **Phase 0 decisions** (bundle ID `com.webtun.app` vs `io.github.unnknown1.webtun`, licensing posture, Android cleartext LAN HTTP policy, and release-tag strategy), then build **Phase 1 (Scaffold & Host Launcher)** locally: initialize `mobile/` with Capacitor (`CapacitorHttp.enabled: false`), generate icons/splashes from `public/icon.svg`, implement the minimal offline Host Launcher and frozen origin-checked `window.webtunMobile` bridge, and land `.github/workflows/mobile-check.yml` so every commit builds a testable Android APK before signing keys and store accounts are wired up.
