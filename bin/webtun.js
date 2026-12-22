#!/usr/bin/env node

'use strict';

const args = process.argv.slice(2);

const firstArg = args[0];
if (firstArg === 'update' || firstArg === 'upgrade') {
  const { runUpgradeCommand } = require('../lib/updater');
  runUpgradeCommand(args.slice(1))
    .then(code => process.exit(code ?? 0))
    .catch(err => {
      console.error('Error during upgrade:', err.message || err);
      process.exit(1);
    });
  return;
}

function printHelp() {
  console.log(`
  WebTun — Web Terminal with Cloudflare Tunnel

  Usage:
    webtun [options]
    webtun update [options]
    webtun upgrade [options]

  Commands:
    update, upgrade       Check for updates and upgrade to the latest version

  Options:
    --port, -p <port>     Port to listen on (default: 3000 or $PORT; --port=8080 also works)
    --host, -h <host>     Host to bind to (default: 0.0.0.0 or $HOST; --host=... also works)
    --pin <pin>           PIN for authentication (default: $PIN; visible in ps, prefer --pin-file or PIN env)
    --pin-file <path>     Read authentication PIN from file into env
    --tunnel, -t          Start a Cloudflare Tunnel for remote access
    --tunnel-token-file <path>  Read Cloudflare Named Tunnel token from file into env
    --ssh                 Enable SSH Access on startup
    --ssh-port <port>     Expected SSH port (default: 2222 or $SSH_PORT)
    --update, --upgrade   Check for updates and upgrade to the latest version
    --help, -H            Show this help message
    --version, -v         Show version number
    (note: -h means --host, not help)

  Environment Variables:
    PORT                  Server port (default: 3000)
    HOST                  Bind address (default: 0.0.0.0)
    PIN                   Authentication PIN (empty = no auth)
    SHELL                 Shell to use (default: PowerShell on Windows, bash/sh elsewhere)
    WORKSPACE_ROOT        Root directory for file operations (default: ~)
    ALLOW_FULL_FS         set to "false" to confine the File API to WORKSPACE_ROOT
    TRUST_PROXY           set to "true" when behind a reverse proxy (X-Forwarded-For)
    WEBTUN_SHELL          override the shell on Windows (e.g. /usr/bin/bash for Git Bash)
    ALLOWED_ORIGINS       extra WebSocket origins, comma-separated (custom hostnames)
    PREVIEW_PORTS         restrict app-preview targets, comma-separated (default: any)
    SSH_PORT              expected SSH port shown in Settings → SSH Access (default: 2222)
    CLOUDFLARE_TUNNEL_TOKEN  Cloudflare Zero Trust Named Tunnel token (auto-starts on boot)
    XDG_CONFIG_HOME       where runtime state lives (default: ~/.config/webtun)
                          WEBTUN_DATA_DIR overrides it (Docker sets /config)

  Examples:
    webtun                          Start on default port
    webtun --port 8080              Start on port 8080
    webtun --pin secret123          Start with PIN protection
    webtun --tunnel                 Start with Cloudflare Tunnel
    webtun -p 4000 -t               Port 4000 + tunnel
    webtun update                   Upgrade to latest version
    webtun update --check           Check if an update is available without installing
    PORT=4000 webtun               Start on port 4000 via env var
`);
}

function parseArgs(argv) {
  const opts = { tunnel: false };
  // Accept both `--flag value` and `--flag=value` forms (only `--pin=` had
  // the `=` form before, so `--port=8080` died with "Unknown option").
  const splitEq = (a) => {
    const i = a.indexOf('=');
    if (i > 0 && a.startsWith('-')) return [a.slice(0, i), a.slice(i + 1)];
    return [a, null];
  };
  for (let i = 0; i < argv.length; i++) {
    const [arg, eqVal] = splitEq(argv[i]);
    if (arg === 'update' || arg === 'upgrade' || arg === '--update' || arg === '--upgrade') {
      const { runUpgradeCommand } = require('../lib/updater');
      runUpgradeCommand(argv.slice(i + 1))
        .then(code => process.exit(code ?? 0))
        .catch(err => {
          console.error('Error during upgrade:', err.message || err);
          process.exit(1);
        });
      return null;
    }
    if (arg === '--help' || arg === '-H') {
      printHelp();
      process.exit(0);
    }
    if (arg === '--version' || arg === '-v') {
      console.log(require('../package.json').version);
      process.exit(0);
    }
    if (arg === '--port' || arg === '-p') {
      const raw = eqVal !== null ? eqVal : ((!argv[i+1] || argv[i+1].startsWith('-')) ? null : argv[++i]);
      if (raw === null || raw === '') {
        console.error('Error: --port requires a value');
        process.exit(1);
      }
      opts.port = parseInt(raw, 10);
      if (isNaN(opts.port) || opts.port < 1 || opts.port > 65535) {
        console.error('Error: --port requires a numeric value 1-65535');
        process.exit(1);
      }
    } else if (arg === '--host' || arg === '-h') {
      const raw = eqVal !== null ? eqVal : ((!argv[i+1] || argv[i+1].startsWith('-')) ? null : argv[++i]);
      if (raw === null || raw === '' || raw.trim() === '') {
        console.error('Error: --host requires a value');
        process.exit(1);
      }
      opts.host = raw.trim();
    } else if (arg === '--pin' && eqVal !== null) {
      // Explicit form — the only way to pass a PIN that starts with "-".
      // (splitEq above already stripped "=value", so no startsWith branch needed.)
      console.warn('Warning: passing --pin on the command line exposes it in process listings; prefer --pin-file or PIN env var.');
      process.env.PIN = eqVal;
    } else if (arg === '--pin') {
      // Reject -led values outright: `--pin -tunnel` (a typo for --tunnel) used
      // to silently set PIN="-tunnel" and leave the instance open.
      const next = argv[i+1];
      if (next === undefined || next.startsWith('-')) {
        console.error('Error: --pin requires a value');
        console.error('       For a PIN starting with "-", use --pin=<value> or set PIN=<value>.');
        process.exit(1);
      }
      console.warn('Warning: passing --pin on the command line exposes it in process listings; prefer --pin-file or PIN env var.');
      process.env.PIN = next;
      i++;
    } else if (arg === '--pin-file') {
      const raw = eqVal !== null ? eqVal : ((!argv[i+1] || argv[i+1].startsWith('-')) ? null : argv[++i]);
      if (!raw) {
        console.error('Error: --pin-file requires a file path');
        process.exit(1);
      }
      try {
        const fs = require('fs');
        if (process.platform !== 'win32') {
          const st = fs.statSync(raw);
          if (st.mode & 0o044) {
            console.warn('Warning: --pin-file is readable by group/others (recommend chmod 600).');
          }
        }
        const pin = fs.readFileSync(raw, 'utf8').trim();
        if (!pin) throw new Error('PIN file is empty');
        process.env.PIN = pin;
      } catch (e) {
        console.error('Error: failed to read --pin-file:', e.message);
        process.exit(1);
      }
    } else if (arg === '--tunnel' || arg === '-t') {
      opts.tunnel = true;
    } else if (arg === '--tunnel-token-file') {
      const raw = eqVal !== null ? eqVal : ((!argv[i+1] || argv[i+1].startsWith('-')) ? null : argv[++i]);
      if (!raw) {
        console.error('Error: --tunnel-token-file requires a file path');
        process.exit(1);
      }
      try {
        const fs = require('fs');
        const tok = fs.readFileSync(raw, 'utf8').trim();
        if (!tok) throw new Error('token file is empty');
        process.env.CLOUDFLARE_TUNNEL_TOKEN = tok;
      } catch (e) {
        console.error('Error: failed to read --tunnel-token-file:', e.message);
        process.exit(1);
      }
    } else if (arg === '--ssh') {
      opts.ssh = true;
    } else if (arg === '--ssh-port') {
      const raw = eqVal !== null ? eqVal : ((!argv[i+1] || argv[i+1].startsWith('-')) ? null : argv[++i]);
      if (raw === null || raw === '') {
        console.error('Error: --ssh-port requires a value');
        process.exit(1);
      }
      const p = parseInt(raw, 10);
      if (isNaN(p) || p < 1 || p > 65535) {
        console.error('Error: --ssh-port requires a numeric value 1-65535');
        process.exit(1);
      }
      process.env.SSH_PORT = String(p);
      opts.sshPort = p;
    } else {
      console.error(`Unknown option: ${arg}`);
      printHelp();
      process.exit(1);
    }
  }
  return opts;
}

// The address cloudflared and the healthcheck should dial: the effective bind
// host, except wildcard binds (0.0.0.0/::) which are dialed via loopback
// (connecting to 0.0.0.0 fails on some platforms, and a LAN-only bind is not
// reachable via 127.0.0.1 — the old hardcoded loopback reported "did not
// answer" on healthy LAN-bound servers, and the tunnel pointed at localhost
// the server wasn't listening on).
function dialHost(host) {
  const h = host || process.env.HOST;
  if (!h || h === '0.0.0.0' || h === '::') return '127.0.0.1';
  return h;
}

async function startTunnel(port, host) {
  const { spawn } = require('child_process');
  const { findCloudflared, ensureCloudflared } = require('../lib/cloudflared');

  let bin = findCloudflared();
  if (!bin) {
    // Explicit --tunnel request = user-initiated: fetch on demand (one-time).
    console.log('  cloudflared not found — downloading (one-time setup)…');
    try {
      bin = await ensureCloudflared(msg => console.log('  ' + msg));
    } catch (e) {
      console.error('\n  Error: cloudflared is not installed (' + e.message + ').');
      console.error('  Install it from: https://developers.cloudflare.com/cloudflare-one/connections/connect-apps/install-and-setup/');
      process.exitCode = 1; // the tunnel the user asked for did not start
      return;
    }
  }

  console.log('  Starting Cloudflare Tunnel...');

  const target = `http://${dialHost(host)}:${port}`;
  const proc = spawn(bin, ['tunnel', '--url', target], {
    stdio: ['ignore', 'pipe', 'pipe']
  });

  let tunnelUrl = null;

  // Don't wait forever for a URL that will never appear (cloudflared can fail
  // after printing its banner); surface the log tail and a non-zero status.
  const urlTimer = setTimeout(() => {
    if (tunnelUrl) return;
    console.error('  Error: no public URL after 15s — cloudflared did not start a tunnel.');
    process.exitCode = 1;
    try { proc.kill('SIGTERM'); } catch {}
    killTunnelWin32(proc);
  }, 15000);
  if (urlTimer.unref) urlTimer.unref();

  const handler = data => {
    const text = data.toString();
    // Also match named-tunnel hostnames (cfargotunnel.com); the old pattern
    // only knew trycloudflare.com, so the URL line was missed entirely.
    const m = text.match(/https:\/\/[a-z0-9-]+\.(?:trycloudflare\.com|cfargotunnel\.com)/i);
    if (m && !tunnelUrl) {
      tunnelUrl = m[0];
      try { clearTimeout(urlTimer); } catch {}
      console.log('');
      console.log('  ┌─────────────────────────────────────────────────────┐');
      console.log('  │  Public URL (share this!):                          │');
      console.log(`  │  ${tunnelUrl}`);
      console.log('  └─────────────────────────────────────────────────────┘');
      console.log('');
    }
  };

  proc.stdout.on('data', handler);
  proc.stderr.on('data', handler);

  proc.on('error', (err) => {
    console.error('  Tunnel error:', err.message);
  });

  proc.on('exit', (code) => {
    if (code !== 0 && !tunnelUrl) {
      console.error('  Tunnel exited with code', code);
      process.exitCode = 1;
    }
    try { clearTimeout(urlTimer); } catch {}
  });

  let stopping = false;
  const stop = () => {
    if (stopping) return;
    stopping = true;
    try { clearTimeout(urlTimer); } catch {}
    try { proc.kill('SIGTERM'); } catch {}
    killTunnelWin32(proc);
    const done = () => process.exit(process.exitCode || 0);
    if (proc.exitCode !== null || proc.killed) {
      return done();
    }
    proc.once('exit', done);
    setTimeout(done, 1500).unref();
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  // Don't orphan cloudflared on normal exit either (untracked by server manager).
  // Windows SIGTERM is best-effort — escalate via taskkill so a stuck child
  // cannot linger on the port (same gap Electron's stopServerProcess closes).
  process.on('exit', () => { try { proc.kill('SIGTERM'); } catch {}; killTunnelWin32(proc); });
}

// Best-effort win32 escalation for the tunnel child above.
function killTunnelWin32(proc) {
  if (process.platform !== 'win32' || !proc || !proc.pid) return;
  try {
    require('child_process').execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], { stdio: 'ignore' });
  } catch {}
}

function isAddrInUse(err) {
  return /EADDRINUSE|address already in use/i.test(String(err && err.message || ''));
}

// Probe the effective bind host for a free port starting at `startPort`.
// The default mirrors the server's bind default (HOST or 0.0.0.0): probing
// only 127.0.0.1 while the server binds all interfaces misdiagnosed a
// LAN-held port as free and then failed at listen() with EADDRINUSE.
function findFreePort(startPort, maxTries = 20, host) {
  const net = require('net');
  const probeHost = host || process.env.HOST || '0.0.0.0';
  return new Promise((resolve, reject) => {
    const tryPort = (port, attempt) => {
      if (attempt >= maxTries || port > 65535) {
        return reject(new Error(`No free port found between ${startPort} and ${port}`));
      }
      const tester = net.createServer();
      tester.once('error', () => { tester.close(); tryPort(port + 1, attempt + 1); });
      tester.once('listening', () => tester.close(() => resolve(port)));
      tester.listen(port, probeHost);
    };
    tryPort(startPort, 0);
  });
}

// Wait for the HTTP API to answer before starting a tunnel that points at it —
// a listening socket is not proof the app is ready to serve requests.
function waitForServer(port, host, timeoutMs = 5000) {
  const http = require('http');
  const deadline = Date.now() + timeoutMs;
  return new Promise(resolve => {
    const check = () => {
      const req = http.get(`http://${dialHost(host)}:${port}/api/auth/required`, res => {
        res.resume();
        // A 5xx means the port answers but the app is broken — that is not
        // "ready". Keep polling until the deadline rather than tunneling at
        // an error page.
        if (res.statusCode >= 500 && res.statusCode <= 599) {
          if (Date.now() > deadline) resolve(false);
          else setTimeout(check, 200);
          return;
        }
        resolve(true);
      });
      req.setTimeout(2000, () => { try { req.destroy(); } catch {} });
      req.on('error', () => {
        if (Date.now() > deadline) resolve(false);
        else setTimeout(check, 200);
      });
    };
    check();
  });
}

const opts = parseArgs(args);
if (!opts) return;
const { startServer, PORT } = require('../server');

// PORT is already validated (1-65535) in server.js — an invalid $PORT used to
// reach listen() verbatim from the CLI path and fail with a cryptic error.
let listenPort = opts.port || PORT;

function boot(port, allowPortFallback) {
  return startServer({ ...opts, port }).then((srv) => {
    if (!opts.tunnel) return;
    return waitForServer(port, opts.host).then(up => {
      if (!up) {
        console.error('  Error: server did not answer on port ' + port + ' — not starting the tunnel.');
        // Stop the server we just started instead of leaving it serving
        // without the requested tunnel while reporting failure.
        const bye = () => process.exit(1);
        try {
          srv.close(bye);
          setTimeout(bye, 3000).unref();
        } catch { bye(); }
        return;
      }
      startTunnel(port, opts.host);
    });
  }).catch(err => {
    if (allowPortFallback && isAddrInUse(err)) {
      // An implicit port (default or $PORT) may simply be busy: move up the range
      // the same way the Electron app does. An explicit --port is never overridden.
      return findFreePort(port + 1, 20, opts.host)
        .then(next => {
          console.warn(`  Port ${port} is in use — using ${next} instead.`);
          listenPort = next;
          return boot(next, false);
        })
        .catch(() => {
          console.error(`Failed to start server: port ${port} is in use and no free port was found.`);
          console.error(`  Free it, or pick another: webtun --port 4000`);
          process.exit(1);
        });
    }
    if (isAddrInUse(err)) {
      console.error(`Failed to start server: port ${port} is already in use.`);
      console.error('  Free it, or pick another with --port <n>.');
      process.exit(1);
    }
    console.error('Failed to start server:', err.message);
    process.exit(1);
  });
}

// If --ssh flag was passed, ensure the master feature switch is enabled in state
if (opts.ssh) {
  try {
    const { _loadState, _saveState } = require('../lib/ssh');
    const st = _loadState();
    if (!st.enabled) {
      st.enabled = true;
      _saveState(undefined, st);
    }
  } catch {}
}

// Only auto-move ports when the port was implicit (default or $PORT) — an
// explicit --port is a request, not a suggestion.
boot(listenPort, !opts.port);
