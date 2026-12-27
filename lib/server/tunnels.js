'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const dns = require('dns');
const crypto = require('crypto');
const { execFileSync, spawn } = require('child_process');
const { isBlockedTunnelIp } = require('./network');
const { isValidPID, killPid } = require('./process');
const { sendErr } = require('./errors');
const { findCloudflared, ensureCloudflared } = require('../cloudflared');
const { atomicWriteFileSync, atomicWriteJsonSync } = require('./atomic-write');
function createTunnelService(options) {
  const {
    app,
    checkPin,
    requirePinSet = (req, res, next) => next(),
    requireRole = () => (req, res, next) => next(),
    logAudit = () => {},
    dataDir: DATA_DIR,
    allowFullFs: ALLOW_FULL_FS,
    licenseStatus,
  } = options;
  const licenseLib = { status: licenseStatus };
  const NAMED_TOKEN_RE = /^[A-Za-z0-9._-]{20,4096}$/;

  // ── Cloudflared tunnel management ──────────────────────────────────
  const tunnels = new Map();
  const TUNNEL_FILE = path.join(DATA_DIR, '.tunnels.json');
  const TUNNEL_URL_FILE = path.join(DATA_DIR, 'tunnel-url.txt');
  // NOTE (documented tradeoff, single-owner box): DATA_DIR is shared by every
  // instance on this box (repo checkout, global/npx, Electron), so .tunnels.json
  // / .cmdhist.json / tunnel-url.txt / .env are last-writer-wins across
  // different PORTs — two servers writing concurrently can clobber each other's
  // tunnels/history. All writes are atomic tmp+rename 0600, so files never
  // corrupt, but no cross-instance merge is attempted (single-owner model: one
  // live server per box is the supported shape).

  // A recycled PID can make a dead tunnel look alive. When the process start
  // time was recorded at spawn, require it to still match (Linux: starttime
  // ticks since boot; macOS: lstart). Windows has no cheap equivalent, so it
  // keeps the command-name check.
  function processStartKey(pid) {
    if (!isValidPID(pid)) return null;
    try {
      if (os.platform() === 'linux') {
        const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
        const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
        return rest[19] || null;
      }
      if (os.platform() === 'darwin') {
        return execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim() || null;
      }
      if (os.platform() === 'win32') {
        // No /proc on Windows: process creation time distinguishes a recycled
        // PID (best-effort; null on failure keeps the command-name check).
        try {
          const out = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToFileTimeUtc()`], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
          return out || null;
        } catch { return null; }
      }
    } catch {}
    return null;
  }

  function isCloudflaredProcess(pid) {
    if (!isValidPID(pid)) return false;
    try {
      if (os.platform() === 'win32') {
        const stdout = execFileSync('tasklist', ['/FI', `PID eq ${pid}`, '/FO', 'CSV', '/NH'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        return stdout.toLowerCase().includes('cloudflared');
      } else if (os.platform() === 'linux') {
        const cmdline = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8');
        return cmdline.toLowerCase().includes('cloudflared');
      } else {
        const stdout = execFileSync('ps', ['-p', String(pid), '-o', 'command='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
        return stdout.toLowerCase().includes('cloudflared');
      }
    } catch {
      return false;
    }
  }

  // The recorded PID still belongs to the cloudflared process we spawned (not a
  // recycled PID of something unrelated).
  function sameCloudflaredProcess(entry) {
    if (!isValidPID(entry.pid) || !isCloudflaredProcess(entry.pid)) return false;
    if (entry.startKey) {
      const now = processStartKey(entry.pid);
      if (now && now !== entry.startKey) return false; // PID was recycled
    }
    return true;
  }

  // An entry is alive if its child process is still running, or (after a restart
  // reloaded from disk, where `proc` is gone) if its PID still checks out.
  function tunnelProcessAlive(entry) {
    if (entry.exited) return false;
    if (entry.proc) return entry.proc.exitCode == null && entry.proc.signalCode == null;
    return sameCloudflaredProcess(entry);
  }

  function sanitizeTunnelForClient(id, t, extras = {}) {
    return {
      id,
      mode: t.mode || 'quick',
      label: t.label || '',
      hostname: t.hostname || '',
      localUrl: t.localUrl || '',
      tunnelUrl: t.tunnelUrl || t.hostname || '',
      tokenConfigured: !!(t.mode === 'named' && t.token),
      createdAt: t.createdAt,
      dead: !!t.dead,
      ...extras,
    };
  }

  function saveTunnels() {
    const arr = Array.from(tunnels.entries()).map(([id, t]) => ({
      id,
      mode: t.mode || 'quick',
      label: t.label || '',
      hostname: t.hostname || '',
      localUrl: t.localUrl || '',
      tunnelUrl: t.tunnelUrl || '',
      token: t.mode === 'named' ? (t.token || '') : undefined,
      createdAt: t.createdAt,
      pid: t.pid,
      startKey: t.startKey || null,
      dead: !!t.dead,
      restartAttempts: ((tunnelRestarts.get(id) || {}).attempts) || 0,
    }));
    try {
      atomicWriteJsonSync(TUNNEL_FILE, arr, 2, 0o600);
    } catch {}
    updateTunnelUrlFile();
  }

  function updateTunnelUrlFile() {
    const active = Array.from(tunnels.values())
      .map(t => t.tunnelUrl || t.hostname)
      .filter(u => typeof u === 'string' && /^https?:\/\//i.test(u));
    try {
      const content = active.length > 0 ? active.join('\n') + '\n' : '';
      // 0600 like its siblings (.tunnels.json/.env/.cmdhist.json) — never writes tokens.
      atomicWriteFileSync(TUNNEL_URL_FILE, content, 0o600);
    } catch {}
  }

  function loadTunnels() {
    try {
      const arr = JSON.parse(fs.readFileSync(TUNNEL_FILE, 'utf8'));
      let dropped = 0;
      for (const t of arr) {
        const entry = {
          proc: null,
          mode: t.mode === 'named' ? 'named' : 'quick',
          label: typeof t.label === 'string' ? t.label : '',
          hostname: typeof t.hostname === 'string' ? t.hostname : '',
          token: t.mode === 'named' && typeof t.token === 'string' ? t.token : '',
          localUrl: t.localUrl || '',
          tunnelUrl: t.tunnelUrl || '',
          createdAt: t.createdAt,
          pid: t.pid,
          startKey: t.startKey || null,
          dead: !!t.dead,
        };
        if (tunnelProcessAlive(entry)) {
          tunnels.set(t.id, entry);
          if (Number.isInteger(t.restartAttempts) && t.restartAttempts > 0) {
            tunnelRestarts.set(t.id, { attempts: t.restartAttempts, nextAt: Date.now() + tunnelBackoffMs(t.restartAttempts) });
          }
        } else if (t.dead || (entry.mode === 'named' && entry.token)) {
          // Preserve gave-up entries and named tunnels so watchdog can recover named tunnels after reboot.
          tunnels.set(t.id, entry);
        } else {
          dropped++;
        }
      }
      // Rewrite after filtering so .tunnels.json stops accumulating corpses.
      if (dropped) { try { saveTunnels(); } catch {} }
    } catch {}
  }

  async function verifyTunnelUrl(url, retries = 3) {
    for (let i = 0; i < retries; i++) {
      try {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 5000);
        const res = await fetch(url, { method: 'HEAD', signal: ac.signal, redirect: 'manual' });
        clearTimeout(timer);
        if (res.ok) return true;
      } catch {}
      if (i < retries - 1) await new Promise(r => setTimeout(r, 2000));
    }
    return false;
  }

  function spawnCloudflared(args, opts = {}) {
    const bin = findCloudflared();
    if (!bin) {
      const err = new Error('cloudflared not installed');
      err.code = 'ENOENT';
      throw err;
    }
    return spawn(bin, args, opts);
  }

  // In-flight sweep restarts (single-flight per tunnel id): the sweep path used
  // to spawn a replacement with no timeout and no dedup — a hanging cloudflared
  // leaked a process per backoff tick and concurrent ticks stacked multiples.
  const restartInFlight = new Map(); // key -> proc
  function restartTunnel(id, entry, onSuccess) {
    const isNamed = entry.mode === 'named';
    if (!isNamed && !entry.localUrl) return;
    if (isNamed && !entry.token) return;
    // Keyed by tunnel id: two quick tunnels sharing one localUrl (or a quick
    // tunnel whose localUrl collides with another entry) must not share a
    // restart slot, or one starves the other.
    const key = `tunnel:${id}`;
    if (restartInFlight.has(key)) return;
    try { if (entry.proc) entry.proc.kill('SIGTERM'); } catch {}
    try { if (sameCloudflaredProcess(entry)) killPid(entry.pid); } catch {}

    if (!findCloudflared()) {
      if (typeof ensureCloudflared === 'function') {
        ensureCloudflared(msg => console.log('  ' + msg)).catch(e => {
          console.log('  cloudflared on-demand install failed: ' + e.message);
        });
      }
      return;
    }

    let proc;
    try {
      if (isNamed) {
        proc = spawnCloudflared(['tunnel', '--no-autoupdate', 'run'], {
          detached: true,
          stdio: ['ignore', 'pipe', 'pipe'],
          env: { ...process.env, TUNNEL_TOKEN: entry.token },
        });
      } else {
        proc = spawnCloudflared(['tunnel', '--url', entry.localUrl], {
          detached: true, stdio: ['ignore', 'pipe', 'pipe']
        });
      }
    } catch {
      return;
    }
    proc.unref();
    restartInFlight.set(key, proc);
    let settled = false;
    const settle = () => {
      if (settled) return;
      settled = true;
      clearTimeout(killTimer);
      if (restartInFlight.get(key) === proc) restartInFlight.delete(key);
    };
    const killTimer = setTimeout(() => {
      if (settled) return;
      try { proc.stdout.removeAllListeners('data'); } catch {}
      try { proc.stderr.removeAllListeners('data'); } catch {}
      try { proc.kill('SIGTERM'); } catch {}
      try { if (proc.pid) killPid(proc.pid); } catch {}
      settle();
    }, 20000);
    if (killTimer.unref) killTimer.unref();

    const handler = data => {
      const text = data.toString();
      if (isNamed) {
        if (/Registered tunnel connection/i.test(text)) {
          settle();
          proc.stdout.removeAllListeners('data');
          proc.stderr.removeAllListeners('data');
          proc.stdout.resume();
          proc.stderr.resume();
          if (tunnels.get(id) !== entry) {
            try { proc.kill('SIGTERM'); } catch {}
            try { if (proc.pid) killPid(proc.pid); } catch {}
            return;
          }
          const fresh = {
            proc, pid: proc.pid, mode: 'named', label: entry.label || '', hostname: entry.hostname || '',
            token: entry.token, localUrl: entry.localUrl || '', tunnelUrl: entry.hostname || entry.tunnelUrl || '',
            createdAt: entry.createdAt || Date.now(), startKey: processStartKey(proc.pid), dead: false,
          };
          proc.on('exit', () => { fresh.exited = true; });
          tunnels.set(id, fresh);
          saveTunnels();
          console.log(`  Named tunnel restarted: ${fresh.label || id}`);
          if (typeof onSuccess === 'function') { try { onSuccess(); } catch {} }
        }
        return;
      }
      const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
      if (m) {
        const newUrl = m[0];
        const newId = newUrl.replace(/^https:\/\//, '').replace(/\.trycloudflare\.com$/, '');
        settle();
        proc.stdout.removeAllListeners('data');
        proc.stderr.removeAllListeners('data');
        proc.stdout.resume();
        proc.stderr.resume();
        if (tunnels.get(id) !== entry) {
          try { proc.kill('SIGTERM'); } catch {}
          try { if (proc.pid) killPid(proc.pid); } catch {}
          return;
        }
        const fresh = { proc, pid: proc.pid, mode: 'quick', localUrl: entry.localUrl, tunnelUrl: newUrl, createdAt: Date.now(), startKey: processStartKey(proc.pid) };
        proc.on('exit', () => { fresh.exited = true; });
        tunnels.delete(id);
        tunnels.set(newId, fresh);
        saveTunnels();
        updateTunnelUrlFile();
        console.log(`  Tunnel restarted: ${newUrl} → ${entry.localUrl}`);
        if (typeof onSuccess === 'function') { try { onSuccess(); } catch {} }
      }
    };
    proc.stdout.on('data', handler);
    proc.stderr.on('data', handler);
    proc.on('error', () => { settle(); });
    proc.on('exit', () => { proc.stdout.removeAllListeners('data'); proc.stderr.removeAllListeners('data'); settle(); });
  }

  const TUNNEL_CHECK_INTERVAL = 30000;
  const TUNNEL_MAX_RESTARTS = 5;
  const TUNNEL_MAX_BACKOFF = 5 * 60 * 1000;
  // id → { attempts, nextAt }. Without this a dead tunnel retried every 30s
  // forever (hot loop against a failing cloudflared / DNS outage).
  const tunnelRestarts = new Map();

  function tunnelBackoffMs(attempts) {
    return Math.min(TUNNEL_CHECK_INTERVAL * Math.pow(2, Math.max(0, attempts - 1)), TUNNEL_MAX_BACKOFF);
  }

  const tunnelSweep = setInterval(() => {
    const now = Date.now();
    for (const [id, entry] of tunnels) {
      if (tunnelProcessAlive(entry)) {
        if (tunnelRestarts.has(id)) tunnelRestarts.delete(id);
        if (entry.dead) entry.dead = false;
        continue;
      }
      if (entry.dead) continue; // gave up already — no log spam
      const st = tunnelRestarts.get(id) || { attempts: 0, nextAt: 0 };
      if (now < st.nextAt) continue;
      if (st.attempts >= TUNNEL_MAX_RESTARTS) {
        entry.dead = true;
        console.log(`  Tunnel ${id} dead — giving up after ${st.attempts} restart attempts`);
        try { saveTunnels(); } catch {}
        continue;
      }
      st.attempts += 1;
      st.nextAt = now + tunnelBackoffMs(st.attempts);
      tunnelRestarts.set(id, st);
      console.log(`  Tunnel ${id} dead — restart attempt ${st.attempts}/${TUNNEL_MAX_RESTARTS} (next retry in ${Math.round(tunnelBackoffMs(st.attempts) / 1000)}s)…`);
      restartTunnel(id, entry, () => { tunnelRestarts.delete(id); });
    }
  }, TUNNEL_CHECK_INTERVAL).unref();

  app.get('/api/tunnel/providers', checkPin, async (req, res) => {
    const hasCloudflared = !!findCloudflared();
    let tailscale = { installed: false, loggedIn: false, dnsName: '' };
    try {
      const out = execFileSync('tailscale', ['status', '--json'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 2500 });
      const parsed = JSON.parse(out);
      tailscale.installed = true;
      tailscale.loggedIn = parsed && parsed.BackendState === 'Running';
      tailscale.dnsName = (parsed && parsed.Self && parsed.Self.DNSName) ? String(parsed.Self.DNSName).replace(/\.$/, '') : '';
    } catch {}
    res.json({
      success: true,
      cloudflared: { installed: hasCloudflared, modes: ['quick', 'named'] },
      tailscale,
    });
  });

  app.get('/api/tunnel', checkPin, async (req, res) => {
    const entries = Array.from(tunnels.entries());
    const results = await Promise.allSettled(entries.map(async ([id, t]) => {
      const alive = tunnelProcessAlive(t);
      let targetAlive = t.mode === 'named' && !t.localUrl ? alive : false;
      if (alive && t.localUrl) {
        const ac = new AbortController();
        const timer = setTimeout(() => ac.abort(), 2000);
        try {
          const proto = t.localUrl.startsWith('https') ? 'https' : 'http';
          if (proto === 'http' || proto === 'https') {
            await fetch(t.localUrl, { method: 'HEAD', signal: ac.signal, redirect: 'manual' });
            targetAlive = true;
          }
        } catch {} finally { clearTimeout(timer); }
      }
      let tunnelAlive = t.mode === 'named' && !t.tunnelUrl && !t.hostname ? alive : false;
      const probeUrl = t.tunnelUrl || t.hostname;
      if (probeUrl && /^https?:\/\//i.test(probeUrl)) {
        let probeSafe = false;
        try {
          const pu = new URL(probeUrl);
          const ph = pu.hostname.toLowerCase().replace(/^\[|\]$/g, '');
          if (ph && !isBlockedTunnelIp(ph, { allowLoopback: false })) {
            const addrs = await dns.promises.lookup(ph, { all: true });
            probeSafe = Array.isArray(addrs) && addrs.length > 0 && addrs.every(a => !isBlockedTunnelIp(a.address, { allowLoopback: false }));
          }
        } catch {}
        if (probeSafe) {
          const ac = new AbortController();
          const timer = setTimeout(() => ac.abort(), 3000);
          try {
            await fetch(probeUrl, { method: 'HEAD', signal: ac.signal, redirect: 'manual' });
            tunnelAlive = true;
          } catch {} finally { clearTimeout(timer); }
        }
      }
      const rst = tunnelRestarts.get(id);
      return sanitizeTunnelForClient(id, t, {
        alive,
        targetAlive,
        tunnelAlive,
        restartAttempts: (rst && rst.attempts) || 0,
      });
    }));
    const tunnels_list = results.map(r => r.status === 'fulfilled' ? r.value : null).filter(Boolean);
    res.json({ tunnels: tunnels_list });
  });

  function validateNamedTunnelInput({ token, label = '', hostname = '' }) {
    const cleanToken = typeof token === 'string' ? token.trim() : '';
    if (!NAMED_TOKEN_RE.test(cleanToken)) {
      throw Object.assign(new Error('Valid Cloudflare tunnel token is required'), { status: 400 });
    }
    let cleanHostname = '';
    if (typeof hostname === 'string' && hostname.trim()) {
      const raw = hostname.trim();
      const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`;
      let u;
      try { u = new URL(withProto); } catch { throw Object.assign(new Error('Invalid custom hostname URL'), { status: 400 }); }
      if (u.protocol !== 'https:') throw Object.assign(new Error('Custom hostname must use https://'), { status: 400 });
      if (u.username || u.password) throw Object.assign(new Error('Hostname must not contain credentials'), { status: 400 });
      cleanHostname = u.origin;
    }
    const cleanLabel = (typeof label === 'string' && label.trim() ? label.trim() : (cleanHostname ? new URL(cleanHostname).hostname : 'Named Tunnel')).slice(0, 80);
    return { cleanToken, cleanHostname, cleanLabel };
  }

  async function startNamedTunnel({ token, label = '', hostname = '' }) {
    const { cleanToken, cleanHostname, cleanLabel } = validateNamedTunnelInput({ token, label, hostname });

    if (!findCloudflared() && typeof ensureCloudflared === 'function') {
      await ensureCloudflared(msg => console.log('  ' + msg));
      if (disposed) throw new Error('Tunnel service disposed');
    }

    let proc;
    proc = spawnCloudflared(['tunnel', '--no-autoupdate', 'run'], {
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, TUNNEL_TOKEN: cleanToken },
    });
    proc.unref();
    const fresh = {
      proc,
      pid: proc.pid,
      mode: 'named',
      label: cleanLabel,
      hostname: cleanHostname,
      token: cleanToken,
      localUrl: '',
      tunnelUrl: cleanHostname,
      createdAt: Date.now(),
      exited: proc.exitCode != null || proc.signalCode != null,
    };
    proc.on('exit', () => { fresh.exited = true; });

    let timer;
    const readyPromise = new Promise((resolve, reject) => {
      const handler = data => {
        const text = data.toString();
        if (/Registered tunnel connection/i.test(text)) {
          proc.stdout.removeAllListeners('data');
          proc.stderr.removeAllListeners('data');
          proc.stdout.resume();
          proc.stderr.resume();
          resolve(true);
        }
      };
      proc.stdout.on('data', handler);
      proc.stderr.on('data', handler);
      proc.on('error', err => { fresh.exited = true; reject(err); });
      proc.once('exit', () => reject(new Error('Named tunnel exited before connecting — verify your Cloudflare token')));
    });

    try {
      await Promise.race([
        readyPromise,
        new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Timed out waiting for named tunnel connection')), 20000); }),
      ]);
      clearTimeout(timer);
      if (fresh.exited) throw new Error('Named tunnel exited before connecting');
      const id = 'named-' + crypto.randomBytes(4).toString('hex');
      fresh.startKey = processStartKey(proc.pid);
      tunnels.set(id, fresh);
      tunnelRestarts.delete(id);
      saveTunnels();
      return { id, entry: fresh };
    } catch (e) {
      clearTimeout(timer);
      try { if (!fresh.exited) { if (proc.pid) killPid(proc.pid); else proc.kill(); } } catch {}
      throw e;
    }
  }

  function checkTunnelLicenseCap(res) {
    try {
      const _lic = licenseLib.status();
      if (_lic.enforce && _lic.limits.tunnels !== Infinity) {
        let _live = 0;
        for (const _t of tunnels.values()) if (!_t.dead) _live++;
        if (_live >= _lic.limits.tunnels) {
          res.status(402).json({ error: `Free plan allows ${_lic.limits.tunnels} concurrent tunnels — upgrade to Pro for unlimited`, upgrade: true });
          return false;
        }
      }
    } catch {
      res.status(503).json({ error: 'License check unavailable' });
      return false;
    }
    return true;
  }

  app.post('/api/tunnel', checkPin, requireRole('admin'), async (req, res) => {
    const body = req.body || {};
    const mode = body.mode === 'named' ? 'named' : 'quick';

    if (mode === 'named') {
      // Named tunnels expose a persistent public endpoint — require PIN set first.
      requirePinSet(req, res, () => {});
      if (res.headersSent) return;

      // Validate input before license cap and cloudflared check so malformed requests fail fast.
      try {
        validateNamedTunnelInput({ token: body.token, label: body.label, hostname: body.hostname });
      } catch (e) {
        return sendErr(res, e, e && e.status ? e.status : 400);
      }

      if (!checkTunnelLicenseCap(res)) return;

      if (!findCloudflared()) {
        ensureCloudflared(msg => console.log('  ' + msg)).catch(e => {
          console.log('  cloudflared on-demand install failed: ' + e.message);
        });
        return res.status(503).json({ error: 'Downloading cloudflared (one-time setup)… please retry in a few seconds.', downloading: true });
      }
      try {
        const { id, entry } = await startNamedTunnel({ token: body.token, label: body.label, hostname: body.hostname });
        try { logAudit('tunnel.named.created', req, { id, label: entry.label, hostname: entry.hostname || '(cloudflare-managed)' }); } catch {}
        return res.json({ success: true, id, mode: 'named', label: entry.label, url: entry.hostname || '', hostname: entry.hostname || '', verified: true });
      } catch (e) {
        return sendErr(res, e, e && e.status ? e.status : 500);
      }
    }

    const { url } = body;
    if (!url) return res.status(400).json({ error: 'url required' });
    // SSRF guard: only allow http(s)://localhost|127.0.0.1|::1 with valid port, block metadata/link-local
    try {
      const u = new URL(url);
      if (!['http:', 'https:'].includes(u.protocol)) return res.status(400).json({ error: 'url must be http or https' });
      if (u.username || u.password) return res.status(400).json({ error: 'url must not contain credentials' });
      const rawHost = u.hostname.toLowerCase();
      const host = rawHost.replace(/^\[|\]$/g, '');
      const isLocalTarget = ['localhost', '127.0.0.1', '::1'].includes(host);
      const blockedHosts = ['169.254.169.254', 'metadata.google.internal', 'instance-data',
        'metadata.google.internal.', '100.100.100.200', '192.0.0.192', 'fd00:ec2::254'];
      if (blockedHosts.includes(host) || isBlockedTunnelIp(host, { allowLoopback: isLocalTarget })) return res.status(400).json({ error: 'url host blocked (SSRF)' });
      if (!isLocalTarget) {
        let addrs;
        try {
          addrs = await dns.promises.lookup(host, { all: true });
        } catch {
          return res.status(400).json({ error: 'url host could not be verified (SSRF)' });
        }
        if (!Array.isArray(addrs) || addrs.length === 0) {
          return res.status(400).json({ error: 'url host could not be resolved (SSRF)' });
        }
        for (const a of addrs) {
          if (isBlockedTunnelIp(a.address, { allowLoopback: false })) {
            return res.status(400).json({ error: 'url host resolves to a blocked address (SSRF)' });
          }
        }
      }
      if (host === '0.0.0.0' || host === '::') return res.status(400).json({ error: 'url host is not connectable' });
      if (!ALLOW_FULL_FS && !isLocalTarget) {
        return res.status(400).json({ error: 'url must be localhost (use ALLOW_FULL_FS=true to allow LAN)' });
      }
      if (u.port && (Number(u.port) < 1 || Number(u.port) > 65535)) return res.status(400).json({ error: 'invalid port' });
    } catch {
      return res.status(400).json({ error: 'invalid url' });
    }

    if (!checkTunnelLicenseCap(res)) return;

    if (!findCloudflared()) {
      ensureCloudflared(msg => console.log('  ' + msg)).catch(e => {
        console.log('  cloudflared on-demand install failed: ' + e.message);
      });
      return res.status(503).json({ error: 'Downloading cloudflared (one-time setup)… please retry in a few seconds.', downloading: true });
    }

    let proc;
    try {
      proc = spawnCloudflared(['tunnel', '--url', url], {
        detached: true, stdio: ['ignore', 'pipe', 'pipe']
      });
    } catch (e) {
      return sendErr(res, e, 500);
    }
    proc.unref();
    const fresh = { proc, pid: proc.pid, mode: 'quick', localUrl: url, createdAt: Date.now(), exited: proc.exitCode != null || proc.signalCode != null };
    proc.on('exit', () => { fresh.exited = true; });
    let tunnelUrl = null;
    let urlTimer;
    const timeout = 15000;

    const urlPromise = new Promise((resolve, reject) => {
      const handler = data => {
        const text = data.toString();
        const m = text.match(/https:\/\/[a-z0-9-]+\.trycloudflare\.com/);
        if (m) {
          tunnelUrl = m[0];
          proc.stdout.removeAllListeners('data');
          proc.stderr.removeAllListeners('data');
          proc.stdout.resume();
          proc.stderr.resume();
          resolve(tunnelUrl);
        }
      };
      proc.stdout.on('data', handler);
      proc.stderr.on('data', handler);
      proc.on('error', err => { fresh.exited = true; reject(err); });
      proc.once('exit', () => reject(new Error('Tunnel exited before it was ready')));
    });

    try {
      await Promise.race([
        urlPromise,
        new Promise((_, reject) => { urlTimer = setTimeout(() => reject(new Error('timeout')), timeout); })
      ]);
      clearTimeout(urlTimer);
      const urlOk = await verifyTunnelUrl(tunnelUrl);
      if (fresh.exited) throw new Error('Tunnel exited before it was ready');
      const id = tunnelUrl.replace(/^https:\/\//, '').replace(/\.trycloudflare\.com$/, '');
      fresh.tunnelUrl = tunnelUrl;
      fresh.startKey = processStartKey(proc.pid);
      tunnels.set(id, fresh);
      tunnelRestarts.delete(id);
      saveTunnels();
      try { logAudit('tunnel.quick.created', req, { id, localUrl: url }); } catch {}
      res.json({ success: true, id, mode: 'quick', url: tunnelUrl, verified: urlOk });
    } catch (e) {
      try { if (!fresh.exited) { if (proc.pid) killPid(proc.pid); else proc.kill(); } } catch {}
      sendErr(res, e && e.message === 'timeout'
        ? Object.assign(new Error('Timed out waiting for tunnel URL'), { status: 500 })
        : e, 500);
    } finally { clearTimeout(urlTimer); }
  });

  app.delete('/api/tunnel', checkPin, requireRole('admin'), (req, res) => {
    const raw = (req.body && req.body.id) || req.query.id;
    const id = typeof raw === 'string' ? raw.trim() : '';
    if (!id) return res.status(400).json({ error: 'id required' });
    if (!tunnels.has(id)) return res.json({ success: true, alreadyGone: true });
    const entry = tunnels.get(id);
    try {
      if (entry.proc) {
        try { entry.proc.kill('SIGTERM'); } catch {}
        if (entry.proc.pid) killPid(entry.proc.pid);
      } else if (sameCloudflaredProcess(entry)) {
        killPid(entry.pid);
      }
    } catch {}
    tunnels.delete(id);
    tunnelRestarts.delete(id);
    saveTunnels();
    try { logAudit('tunnel.deleted', req, { id, mode: entry.mode || 'quick' }); } catch {}
    res.json({ success: true });
  });
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    clearInterval(tunnelSweep);
    for (const entry of tunnels.values()) {
      try {
        if (entry.proc) {
          try { entry.proc.kill('SIGTERM'); } catch {}
          if (entry.proc.pid) killPid(entry.proc.pid);
        } else if (sameCloudflaredProcess(entry)) {
          killPid(entry.pid);
        }
      } catch {}
    }
    tunnels.clear();
    tunnelRestarts.clear();
  }
  function hasPid(pid) {
    return [...tunnels.values()].some(entry => entry.pid === pid);
  }
  return { loadTunnels, startNamedTunnel, hasPid, dispose };
}

module.exports = { createTunnelService };
