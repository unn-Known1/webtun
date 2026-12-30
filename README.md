<div align="center">
  <img src="public/icon.svg" width="88" height="88" alt="WebTun — self-hosted web terminal, file manager, and Cloudflare Tunnel workspace">
  <h1>WebTun</h1>
  <p><strong>One command. Your entire server in any browser — no VPN, no SSH client, no open ports.</strong></p>
  <p>
    A fast, self-hosted <strong>web terminal</strong>, <strong>CodeMirror 6 editor</strong>, <strong>file manager</strong>, <strong>Git client</strong>, and <strong>Docker / systemd console</strong> built for homelabs, VPS boxes, Raspberry Pis, and dev machines.
  </p>

  <p>
    <a href="https://github.com/unn-Known1/webtun/releases/latest"><img src="https://img.shields.io/github/v/release/unn-Known1/webtun?style=flat-square&logo=github&label=release" alt="WebTun latest release"></a>
    <a href="https://www.npmjs.com/package/webtun"><img src="https://img.shields.io/npm/v/webtun?style=flat-square&logo=npm" alt="WebTun on npm"></a>
    <img src="https://img.shields.io/badge/Node-%E2%89%A518-339933?style=flat-square&logo=node.js&logoColor=white" alt="Node.js 18 or newer">
    <img src="https://img.shields.io/badge/Arch-amd64%20%7C%20arm64-555?style=flat-square" alt="Linux, macOS, and Windows on amd64 and arm64">
    <img src="https://img.shields.io/badge/Tunnel-Cloudflare%20%7C%20Tailscale-F38020?style=flat-square&logo=cloudflare&logoColor=white" alt="Cloudflare Tunnel and Tailscale">
    <a href="LICENSE"><img src="https://img.shields.io/badge/License-PolyForm_Noncommercial-6BA428?style=flat-square" alt="PolyForm Noncommercial 1.0.0"></a>
  </p>

  <p>
    <a href="#launch-in-5-seconds"><strong>Quick Start</strong></a> ·
    <a href="#how-it-works">How It Works</a> ·
    <a href="#webtun-vs-alternatives">Compare</a> ·
    <a href="#features">Features</a> ·
    <a href="#apps--mobile">Apps</a> ·
    <a href="https://unn-known1.github.io/webtun/public/docs.html"><strong>Docs</strong></a>
  </p>
</div>

```text
  Phone · Browser · Desktop
             │
     HTTPS (no open ports)
   Cloudflare Tunnel / Tailscale
             │
             ▼
  ┌───────────────────────── WebTun ──────────────────────────┐
  │  Terminal (xterm.js + tmux)   │  Files + Trash + Live Push│
  │  CodeMirror 6 + Previews      │  Git + Diffs + Conflicts  │
  │  Docker / Podman / systemd    │  Stats + GPU + Alerts     │
  │  Passkeys + RBAC + Audit Log  │  Multi-Server Hub         │
  └───────────────────────────────────────────────────────────┘
```

---

## Launch in 5 Seconds

```bash
npx webtun
```

Open `http://localhost:3000`. Zero install scripts, zero config files, zero port forwarding.

### Pick Your Setup

| Goal | Command |
|---|---|
| **Try it locally** | `npx webtun` |
| **Access from your phone over HTTPS** | `npx webtun --pin mysecret --tunnel` |
| **Always-on VPS (custom domain)** | `npx webtun --pin mysecret --tunnel-token-file ./cf.token` |
| **Install once & keep updated** | `npm install -g --ignore-scripts webtun && webtun` |
| **Upgrade in place** | `webtun update` |
| **Docker (amd64 + arm64)** | `docker compose -f docker-compose.example.yml up -d` |

<details>
<summary><strong>Homebrew, one-line installer, Windows &amp; native PTY notes</strong></summary>

```bash
# Homebrew (macOS / Linux)
brew install --formula Formula/webtun.rb

# One-line Linux / macOS install
bash -c "$(curl -fsSL https://raw.githubusercontent.com/unn-Known1/webtun/main/install.sh)"

# From source (starts the server automatically)
git clone https://github.com/unn-Known1/webtun.git && cd webtun && ./setup.sh
```

- **Windows:** run `npx webtun`, WSL, or the Electron desktop app (shell provisioning scripts target Linux/macOS).
- **Native `node-pty`:** WebTun ships zero install scripts and runs a fallback PTY if needed. To compile native `node-pty`, install build tools (`python3 make g++` or `xcode-select --install`) and run `npm run rebuild:pty`.

</details>

---

## How It Works

1. **Run WebTun on any Linux, macOS, Windows, or ARM64 machine** — it binds locally or exposes a private HTTPS URL through Cloudflare Tunnel or Tailscale.
2. **Sign in from anywhere** — protect access with a PIN, **WebAuthn Passkeys** (Face ID, Touch ID, Windows Hello), optional multi-user roles, and approve-new-device login prompts.
3. **Run everything in one tab** — open persistent shells beside live code editors, tail Docker logs, resolve Git conflicts, preview local web apps, and jump between servers with `Ctrl+K`.

---

## WebTun vs Alternatives

| Capability | WebTun | Plain SSH + `tmux` | `ttyd` / GoTTY |
|---|:---:|:---:|:---:|
| Works from any browser (no client) | ✅ | ❌ | ✅ |
| Persistent multi-tab & tiled terminals | ✅ | CLI only | Single command |
| Built-in file manager + Trash + Undo | ✅ | ❌ | ❌ |
| Offline CodeMirror 6 editor + previews | ✅ | ❌ | ❌ |
| Git panel (diffs, stash, conflict resolver) | ✅ | ❌ | ❌ |
| Docker / Podman / `systemd` + live logs | ✅ | ❌ | ❌ |
| Built-in Cloudflare Quick & Named Tunnels | ✅ | Manual | Manual |
| Passkeys, device approval & RBAC | ✅ | SSH keys | Basic auth |
| Mobile-first touch bar + companion app | ✅ | 3rd-party app | Minimal |
| Zero post-install scripts | ✅ | N/A | N/A |

---

## Features

<table>
<tr>
<td width="50%" valign="top">

### Terminals & Speed
- **Real shells** (`bash`, `zsh`, `PowerShell`) via `node-pty`
- **Reload-proof sessions** using `tmux` or in-memory PTY
- **Tile View** presets (`Grid`, `Columns`, `Rows`, `Main + Side`)
- **Broadcast Input** to type into multiple terminals at once
- ANSI-clean command history, reusable snippets & live `cwd` tracking

</td>
<td width="50%" valign="top">

### Code, Files & Git
- Self-hosted **CodeMirror 6** (offline-ready) with symbol autocomplete, folding, find/replace & syntax diagnostics
- Up to **10 live file tabs** beside terminals with external-change watching & Markdown/HTML/PDF/EPUB/Office previews
- **Virtualized explorer** for 10k+ files, `fs.watch` live push, 7-day **Trash + Undo**, and Transfer Center
- **Git mini-panel** with branch switch, stash, diffs, 1-click conflict resolve & file history

</td>
</tr>
<tr>
<td width="50%" valign="top">

### Containers, Tunnels & Stats
- **Cloudflare Quick & Named Tunnels** (`TUNNEL_TOKEN` passed via env, never CLI args) + **Tailscale** detection
- **Services panel** for Docker, Podman, Compose stacks, `systemd` units/timers & cron — with SSE log streaming and 1-click container exec
- **Real-time telemetry**: CPU, RAM, disk, multi-GPU VRAM/temp, 15m/1h/24h SVG charts, cooldown alerts & process kill

</td>
<td width="50%" valign="top">

### Security & Teams
- **New-device login approval** while another session is active + revocable per-device tokens & single-use resume
- **WebAuthn Passkeys** (Touch ID, Face ID, Windows Hello, security keys) with zero extra dependencies
- Optional **RBAC accounts** (`admin`, `operator`, `viewer`) with symlink-safe viewer confinement & formula-safe CSV audit export
- On-demand **ed25519 SSH keys** for Termius, VS Code Remote-SSH, `rsync` & `sftp` (shown once, never stored)

</td>
</tr>
</table>

### Keyboard Shortcuts

| Shortcut | Action |
|---|---|
| `Ctrl+K` / `Cmd+K` / `Ctrl+P` | **Command Palette** — fuzzy jump across commands (`>`), tabs (`@`), snippets (`:`), services/servers (`#`), and files (`/`) |
| `Alt+G` | Toggle **Tile View** |
| `Alt+S` | Open **Terminal Sessions** manager |
| `Alt+L` | **Quick Lock** workspace |
| `F11` | Expand editor to fullscreen |
| `Ctrl+T` / `Ctrl+W` / `Ctrl+F` | New tab / close tab / find |

---

## Apps & Mobile

| Platform | Highlights | Link |
|---|---|---|
| **Web / PWA** | Install straight to your home screen; offline shell state | Open your server URL → **Install** |
| **Desktop (Electron)** | Native tray, file dialogs, multi-host windows & auto-updates (`Win`, `macOS`, `Linux` on `x64` + `arm64`) | [Latest Release](https://github.com/unn-Known1/webtun/releases/latest) |
| **iOS & Android** | Native **Host Launcher**, QR pairing (`webtun://connect?...`), Face ID / device lock, native downloads & haptics | [`mobile/SETUP.md`](mobile/SETUP.md) |

> On touchscreens, WebTun gives you a thumb-zone key bar (`ESC`, `Tab`, arrows, sticky `CTRL`/`ALT`/`SHIFT`), pinch-to-zoom font sizing, swipe-to-close tabs, and virtual-keyboard-safe layout.

---

## Security Defaults

- **Approve before entry:** concurrent PIN logins stay locked until an active session approves them.
- **No silent browser access:** strict CSP, WebSocket origin enforcement, sandboxed opaque-origin HTML/Markdown previews, and SSRF-hardened host/tunnel probes.
- **Hardened file & API paths:** per-IP rate limiting, `O_NOFOLLOW` reads, ZIP-bomb size caps, atomic config writes, and formula-safe CSV exports.
- **Remote-safe defaults:** Named Cloudflare Tunnels require `PIN`; non-empty owner PINs enforce ≥ 4 characters.

---

## Configuration

<details>
<summary><strong>CLI flags &amp; environment variables</strong></summary>

| Flag / Env Var | Purpose | Default |
|---|---|---|
| `--port, -p` / `PORT` | Server port | `3000` |
| `--host, -h` / `HOST` | Bind address | `0.0.0.0` |
| `--pin` / `PIN` | Owner PIN (≥ 4 chars when set; empty = open local) | none |
| `--tunnel, -t` | Start Cloudflare quick tunnel | off |
| `--tunnel-token-file` / `CLOUDFLARE_TUNNEL_TOKEN` | Named Cloudflare Tunnel (requires `PIN`) | none |
| `WORKSPACE_ROOT` / `ALLOW_FULL_FS` | Explorer start path / allow full filesystem access | `~` / `true` |
| `TRUST_PROXY` | Trust `X-Forwarded-For` from first reverse proxy | `false` |
| `ALLOWED_ORIGINS` | Extra comma-separated WebSocket origins | same-origin |
| `PREVIEW_PORTS` | Allow-list of ports for App Preview tabs | any non-WebTun port |
| `WEBTUN_SHELL` | Override Windows shell (e.g. `/usr/bin/bash`) | PowerShell |
| `SSH_PORT` | Expected SSH port displayed in Settings → SSH Access | `2222` |
| `WEBTUN_UPDATE_CHECK` | Background npm release check every 12 h | `true` |
| `WEBTUN_LICENSE_PUBLIC_KEY` / `WEBTUN_REQUIRE_MACHINE_ID` | Enable commercial plan caps / Machine ID binding | dormant / `false` |
| `APP_URL`, `STRIPE_SECRET_KEY`, `STRIPE_WEBHOOK_SECRET`, `STRIPE_PRICE_*` | Optional self-serve Stripe billing | unset |

</details>

---

## FAQ

**Do I need to open ports or set up a VPN?**
No. `--tunnel` creates an outbound HTTPS Cloudflare Quick Tunnel instantly, or pair a Named Cloudflare Tunnel or Tailscale with zero inbound ports.

**Does WebTun run on a Raspberry Pi or ARM64 server?**
Yes — Node.js (`npx webtun`), Docker (`linux/arm64`), and Electron desktop builds all support ARM64.

**How do I use WebTun as a browser SSH client on iPhone or Android?**
Install it as a PWA from your browser, or build the native companion app from [`mobile/SETUP.md`](mobile/SETUP.md) for QR pairing, Face ID / device lock, and native file sharing.

**What changed in the latest release?**

### v2.5.1
Hardened symlink confinement for `viewer` accounts, operator/admin gating for history & sessions, safer preview WebSocket revalidation, Compose path validation, stricter PIN/billing-redirect/ZIP/CSV/IP checks, non-blocking proxy & process handling, `webtun update --ignore-scripts`, and Machine ID webhook binding. Older release notes are on [GitHub Releases](https://github.com/unn-Known1/webtun/releases).

**Where are the full docs?**
Open **[unn-known1.github.io/webtun/public/docs.html](https://unn-known1.github.io/webtun/public/docs.html)** — or visit `/docs` on any running WebTun instance.

---

## License

- **v1.5.6 and earlier:** MIT License
- **v1.5.7 and later:** [PolyForm Noncommercial 1.0.0](https://polyformproject.org/licenses/noncommercial/1.0.0) — free for personal, education, research, charity, and government use.
- **Commercial use** uses offline Ed25519 license keys (the terminal itself is never gated): **Pro** ($3/server/mo — unlimited tunnels, SSH keys) and **Team** ($19/admin/mo — up to 10 admins, audit export). Email [ptelgm.yt@gmail.com](mailto:ptelgm.yt@gmail.com) for invoicing. See [LICENSE](LICENSE).

<div align="center">
  <p><sub>If WebTun saves you a VPN config today, consider starring the repo on GitHub.</sub></p>
  <sub>Built by <a href="https://github.com/unn-Known1">Gaurang Patel</a> · <a href="https://github.com/unn-Known1/webtun/issues">Issues</a> · <a href="https://unn-known1.github.io/webtun/public/docs.html">Documentation</a></sub>
</div>
