// Expand libuv threadpool before any fs/zlib/dns work initializes libuv so
// concurrent file stat/copy/compression tasks don't queue behind 4 threads.
if (!process.env.UV_THREADPOOL_SIZE) {
  try {
    const _cpus = require('os').cpus().length || 4;
    process.env.UV_THREADPOOL_SIZE = String(Math.min(16, Math.max(8, _cpus)));
  } catch {}
}

// Load .env without dotenv dependency.
// Repo-local __dirname/.env first (back-compat), then the user data dir
// ($WEBTUN_DATA_DIR/.env when set — Docker mounts it at /config — else
// ~/.config/webtun/.env, the writable home for global/npx installs).
function loadEnvFile(envPath) {
  try {
    const envContent = require('fs').readFileSync(envPath, 'utf8');
    let multi = null; // { key, quote, lines }
    envContent.split(/\r?\n/).forEach(line => {
      if (multi) {
        const rightTrimmed = line.trimEnd();
        if (rightTrimmed.endsWith(multi.quote)) {
          multi.lines.push(rightTrimmed.slice(0, -1));
          if (!(multi.key in process.env)) process.env[multi.key] = multi.lines.join('\n');
          multi = null;
        } else {
          multi.lines.push(line);
        }
        return;
      }
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return;
      // Tolerate `export PIN=…`: the persister already rewrites such lines, so
      // without this the key was stored literally as "export PIN" and never
      // read back. The prefix is stripped before splitting on '='.
      const stmt = trimmed.replace(/^export\s+/, '');
      const idx = stmt.indexOf('=');
      if (idx === -1) return;
      const key = stmt.slice(0, idx).trim();
      let val = stmt.slice(idx + 1).trim();
      if ((val.startsWith('"') || val.startsWith("'")) && val.length >= 1) {
        const q = val[0];
        if (val.length >= 2 && val.endsWith(q)) {
          val = val.slice(1, -1);
        } else {
          multi = { key, quote: q, lines: [val.slice(1)] };
          return;
        }
      } else {
        const hashIdx = val.search(/\s+#/);
        if (hashIdx !== -1) val = val.slice(0, hashIdx).trim();
      }
      if (!(key in process.env)) process.env[key] = val;
    });
  } catch {}
}
try {
  const _p = require('path');
  loadEnvFile(_p.join(__dirname, '.env'));
  try {
    // Honor the Docker override here too: without this, $WEBTUN_DATA_DIR/.env
    // (PIN, PORT, … on the /config volume) was never preloaded at boot and the
    // container silently ran on defaults.
    const _wd = (process.env.WEBTUN_DATA_DIR || '').trim();
    if (_wd) {
      loadEnvFile(_p.join(_wd, '.env'));
    } else {
      const _home = require('os').homedir();
      const _base = process.env.XDG_CONFIG_HOME || _p.join(_home, '.config');
      loadEnvFile(_p.join(_base, 'webtun', '.env'));
    }
  } catch {}
} catch {}

const express = require('express');
const WebSocket = require('ws');
let pty;
try {
  pty = require('node-pty');
} catch (e) {
  try {
    pty = require('./lib/pty-fallback');
    console.log('  Using fallback pseudo-terminal (node-pty native module not found)');
  } catch (fallbackErr) {
    console.error('Failed to load pty fallback:', fallbackErr);
    process.exit(1);
  }
}
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const dns = require('dns');
const { execSync, execFileSync, execFile } = require('child_process');
const { resolveShell, spawnRead } = require('./lib/server/process');
const https = require('https');
const http = require('http');
const zlib = require('zlib');

const { mimeLookup } = require('./lib/server/file-types');

// In-memory rate limiter factory
// NOTE: Behind cloudflared tunnel every remote IP appears as 127.0.0.1 (tunnel collapses to loopback).
// We use req.ip (Express respects app.set('trust proxy')) so limiter correctly respects trust proxy config.
// All tunnel users share one bucket when behind loopback — consider per-token bucket if multi-tenant.
// Each limiter owns its OWN window map: the auth (5/10s) and general (20/10s)
// limiters used to share one Map, so a single counter was incremented by both
// and the strict auth budget could be spent (or falsely tripped) by ordinary
// requests from the same IP.
function createRateLimiter(opts) {
  const windows = new Map();
  // Map size cap prevents blowup via spoofed X-Forwarded-For or IP rotation
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, win] of windows) { if (now > win.resetAt) windows.delete(key); }
  }, 60000);
  if (sweep.unref) sweep.unref();
  return (req, res, next) => {
    if (opts.skipWhenNoPin && !auth.pin && !auth.multiUser) return next();
    const now = Date.now();
    // Key authenticated buckets only on verified tokens so random fake tokens
    // cannot bypass rate limiting or evict legitimate users' buckets.
    let key = req.ip || req.socket.remoteAddress || 'default';
    if (opts.perToken) {
      const tok = req.headers['x-pin-token'] || (req.query && req.query.token);
      if (typeof tok === 'string' && tok.length >= 8 && typeof auth !== 'undefined' && auth && typeof auth.isKnownAuthToken === 'function' && auth.isKnownAuthToken(tok.trim())) {
        key = 't:' + crypto.createHash('sha256').update(tok.trim()).digest('hex').slice(0, 16);
      }
    }
    let win = windows.get(key);
    if (!win || now > win.resetAt) {
      if (!win && windows.size >= 10000) {
        const firstKey = windows.keys().next().value;
        if (firstKey !== undefined) windows.delete(firstKey);
      }
      win = { count: 0, resetAt: now + (opts.windowMs || 10000) };
    } else {
      // LRU refresh so active legitimate clients aren't evicted before stale ones
      windows.delete(key);
    }
    windows.set(key, win);
    win.count++;
    if (win.count > (opts.limit || 10)) {
      try { res.setHeader('Retry-After', String(Math.max(1, Math.ceil((win.resetAt - now) / 1000)))); } catch {}
      return res.status(429).json({ error: opts.errorMsg || 'Too many requests' });
    }
    next();
  };
}

const authRateLimiter = createRateLimiter({ limit: 5, windowMs: 10000, errorMsg: 'Too many attempts', skipWhenNoPin: true });
const rateLimiter = createRateLimiter({ limit: 60, windowMs: 10000, perToken: true });
const readRateLimiter = createRateLimiter({ limit: 300, windowMs: 10000, perToken: true });
const writeRateLimiter = createRateLimiter({ limit: 120, windowMs: 10000, perToken: true });
const searchRateLimiter = createRateLimiter({ limit: 30, windowMs: 10000, perToken: true });
// NOTE (documented shared budget): authRateLimiter intentionally guards login,
// PIN change, approve and veto together (5/10s per IP, single-owner box — one
// human, so one shared budget). Traffic on one endpoint consumes the same
// bucket; split into per-route limiters if multi-user operation is ever
// supported. skipWhenNoPin disables throttling only when the instance is open
// (no secret to brute-force).

const app = express();
app.disable('x-powered-by'); // don't advertise the stack
const server = http.createServer(app);
const wss = new WebSocket.Server({ noServer: true });

// Validated once, here: this is the single source of truth for the CLI, the
// Electron host and direct `node server.js` runs. An invalid $PORT ("abc",
// 99999) used to be passed straight to listen() and fail with a cryptic error.
const PORT = (() => {
  const raw = process.env.PORT;
  if (raw === undefined || raw === '') return 3000;
  const n = parseInt(raw, 10);
  if (!Number.isInteger(n) || n < 1 || n > 65535) {
    console.warn(`  Warning: invalid PORT="${raw}" — falling back to 3000`);
    return 3000;
  }
  return n;
})();
// Resolved safely — ignores invalid or directory paths (e.g. SHELL="/" in containers)
const SHELL = resolveShell();
// Trimmed: `HOST=" 0.0.0.0 "` (easy to introduce via .env editors) used to be
// passed verbatim to listen() and fail with a cryptic error.
const HOST = (process.env.HOST || '').trim() || '0.0.0.0';
const ALLOW_FULL_FS = process.env.ALLOW_FULL_FS !== 'false';
const WORKSPACE_ROOT = (() => {
  let ws = process.env.WORKSPACE_ROOT ? path.resolve(process.env.WORKSPACE_ROOT) : os.homedir();
  if (!ws || ws.trim() === '') ws = os.homedir() || process.cwd();
  try {
    if (fs.existsSync(ws)) {
      const st = fs.statSync(ws);
      if (!st.isDirectory()) ws = os.homedir() || process.cwd();
    }
    // if not exists, keep as is — mkdir will be attempted later or fallback
    // ensure parent exists: if ws doesn't exist and ALLOW_FULL_FS false, fallback to homedir
    if (!fs.existsSync(ws) && !ALLOW_FULL_FS) {
      const fallback = os.homedir() || process.cwd();
      if (fallback && fs.existsSync(fallback)) ws = fallback;
    }
  } catch { ws = os.homedir() || process.cwd(); }
  return path.resolve(ws);
})();

// Security headers — registered BEFORE express.static on purpose. When this
// middleware ran after it, every static response (index.html at /, /docs,
// icons, manifest, sw.js) was served with no CSP / X-Frame-Options /
// Referrer-Policy / Permissions-Policy at all.
// script-src keeps 'unsafe-inline' for the standalone docs and billing pages.
// App controls use named actions registered by each feature script.
// It still restricts script origins to self + jsDelivr + blob:, which
// previously was not enforced for the app shell at all.
// connect-src carries jsDelivr because the service worker proxies lazy CDN
// viewer loads (pdf.js, JSZip, mammoth, xlsx) through fetch(), which
// connect-src governs — without it the SW fell back to its 503 "Offline"
// response and every document viewer broke. style-src carries
// fonts.googleapis.com for the same reason one level up: the Google Fonts
// stylesheet index.html:24 links is style-src governed, and font-src alone
// (already listing gstatic) never let the sheet through, so the whole app
// silently rendered in fallback fonts.
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  const reqPath = typeof req.path === 'string' ? req.path.replace(/\/+$/, '') || '/' : '';
  const allowInlineScript = reqPath === '/docs' || reqPath === '/docs.html' || reqPath === '/billing-success.html';
  const scriptSrc = allowInlineScript
    ? "script-src 'self' 'unsafe-inline' https://cdn.jsdelivr.net blob:;"
    : "script-src 'self' https://cdn.jsdelivr.net blob:;";
  const rawFrameAncestors = String(process.env.FRAME_ANCESTORS || '').trim();
  const isManagedPreview = Boolean(process.env.K_SERVICE && process.env.APP_URL && process.env.NG_ALLOWED_HOSTS);
  const appFrameAncestors = rawFrameAncestors
    ? `frame-ancestors 'self' ${rawFrameAncestors.replace(/;/g, ' ').split(/[\s,]+/).filter(Boolean).join(' ')};`
    : isManagedPreview
      ? "frame-ancestors 'self' https://*.google.com https://*.googleusercontent.com;"
      : "frame-ancestors 'self';";
  const frameAncestors = allowInlineScript ? "frame-ancestors 'none';" : appFrameAncestors;
  res.setHeader('Content-Security-Policy', `default-src 'self'; connect-src 'self' https://cdn.jsdelivr.net https://*.trycloudflare.com wss: blob:; ${scriptSrc} style-src 'self' https://cdn.jsdelivr.net https://fonts.googleapis.com 'unsafe-inline'; font-src 'self' data: https://fonts.gstatic.com https://fonts.googleapis.com; img-src 'self' data: blob:; frame-src 'self' blob:; child-src 'self' blob:; worker-src 'self' blob: https://cdn.jsdelivr.net; ${frameAncestors}`);
  // HSTS only when the request really arrived over TLS (directly or via a
  // TLS-terminating reverse proxy). Sending it on plain HTTP is ignored by
  // browsers anyway, and a LAN-only install has no TLS to pin.
  // x-forwarded-proto is client-controlled: honor it only behind a trusted
  // proxy (TRUST_PROXY=true); otherwise only direct TLS (req.secure).
  const trustProxyHsts = process.env.TRUST_PROXY === 'true';
  if (req.secure || (trustProxyHsts && req.headers['x-forwarded-proto'] === 'https')) {
    res.setHeader('Strict-Transport-Security', 'max-age=15552000; includeSubDomains');
  }
  next();
});

// JSON body limits: keep the global default small and only let the one route that
// legitimately carries file content buffer more. A flat 50 MB global limit meant a
// 40 MB POST to any endpoint was buffered in full before that route's own 10 MB
// guard could reject it.
// Overridable via env: JSON_LIMIT (global, default 2mb), JSON_LIMIT_LARGE
// (default 12mb, for LARGE_JSON_ROUTES). Invalid values fall back to defaults.
function parseJsonLimit(raw, fallback) {
  if (typeof raw !== 'string' || !raw) return fallback;
  const m = raw.trim().toLowerCase().match(/^(\d+)(b|kb|mb)$/);
  if (!m) { console.warn(`[webtun] invalid JSON_LIMIT value ${JSON.stringify(raw)}, using ${fallback}`); return fallback; }
  return `${m[1]}${m[2]}`;
}
const JSON_LIMIT_BASE = parseJsonLimit(process.env.JSON_LIMIT, '2mb');
const JSON_LIMIT_LARGE = parseJsonLimit(process.env.JSON_LIMIT_LARGE, '12mb');
// Stripe billing webhook needs the raw body for signature checks, so it is
// registered before the JSON parser below (which would consume it).
app.post('/api/billing/webhook', express.raw({ type: '*/*', limit: '1mb' }), (req, res) => {
  billingWebhookHandler(req, res).catch(e => { try { sendErr(res, e, 500); } catch { try { res.status(500).end(); } catch {} } });
});
const LARGE_JSON_ROUTES = new Set(['/api/files/write']);
const jsonParserBase = express.json({ limit: JSON_LIMIT_BASE });
const jsonParserLarge = express.json({ limit: JSON_LIMIT_LARGE });
app.use((req, res, next) => {
  // Trailing-slash tolerant: /api/files/write/ gets the large budget too.
  const p = typeof req.path === 'string' ? req.path.replace(/\/+$/, '') || '/' : req.path;
  // The proxy must see the original stream, not a globally parsed JSON body.
  if (/^\/api\/preview\/[^/]+(?:\/|$)/.test(p) || (!p.startsWith('/api/') && /\/api\/preview\/\d+\//.test(String(req.headers.referer || '')))) return next();
  return (LARGE_JSON_ROUTES.has(p) ? jsonParserLarge : jsonParserBase)(req, res, next);
});
// Response compression for text responses (built-in zlib; supports brotli and gzip).
// Uses fast dynamic Brotli quality 4 (vs default archival 11) and gzip level 4,
// skips SSE (text/event-stream) so live events are never buffered, and skips
// direct loopback clients where raw transfer is faster than compression CPU.
const BROTLI_FAST_OPTS = {
  params: {
    [zlib.constants.BROTLI_PARAM_QUALITY]: 4,
    [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT,
  },
};
const GZIP_FAST_OPTS = { level: 4 };
app.use((req, res, next) => {
  if (req.method === 'HEAD') return next();
  const remote = req.socket && req.socket.remoteAddress;
  const isDirectLoopback = (remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1')
    && !req.headers['cf-connecting-ip'] && !req.headers['x-forwarded-for'];
  if (isDirectLoopback) return next();
  const ae = req.headers['accept-encoding'] || '';
  const useBr = /\bbr\b/i.test(ae);
  const useGzip = /\bgzip\b/i.test(ae);
  if (!useBr && !useGzip) return next();

  const origWrite = res.write.bind(res);
  const origEnd = res.end.bind(res);
  let decided = false;
  let compress = false;
  let stream = null;
  let ended = false;
  let drained = true;

  function cleanupStream() {
    if (stream && !stream.destroyed) {
      try { stream.destroy(); } catch {}
    }
    stream = null;
  }

  res.on('close', () => {
    if (!ended) cleanupStream();
  });

  function decide(chunk) {
    if (decided) return;
    decided = true;
    if (res.statusCode === 204 || res.statusCode === 304 || res.headersSent) return;
    if (res.getHeader('Content-Encoding')) return;

    const ct = String(res.getHeader('Content-Type') || '');
    if (/text\/event-stream/i.test(ct)) return;

    const clHeader = res.getHeader('Content-Length');
    const cl = Number(clHeader);
    if (clHeader !== undefined && Number.isFinite(cl) && cl < 1024) return;
    if (clHeader === undefined && chunk) {
      const chunkBytes = Buffer.isBuffer(chunk) ? chunk.length : (typeof chunk === 'string' ? Buffer.byteLength(chunk) : 0);
      if (chunkBytes < 512) return;
    }

    compress = /text|json|javascript|css|xml|svg|html|font|csv/.test(ct);
    if (compress) {
      const encoding = useBr ? 'br' : 'gzip';
      res.setHeader('Content-Encoding', encoding);
      try { res.append('Vary', 'Accept-Encoding'); } catch {}
      res.removeHeader('Content-Length');
      stream = useBr ? zlib.createBrotliCompress(BROTLI_FAST_OPTS) : zlib.createGzip(GZIP_FAST_OPTS);
      let waitStreamDrain = false;
      let drainAttached = false;
      const emitResDrainIfReady = () => {
        if (waitStreamDrain && drained && stream && !stream.writableNeedDrain && !ended) {
          waitStreamDrain = false;
          res.emit('drain');
        }
      };
      stream.on('data', (c) => {
        try {
          if (!origWrite(c)) {
            drained = false;
            if (stream && !stream.destroyed) stream.pause();
            if (!drainAttached) {
              drainAttached = true;
              res.once('drain', () => {
                drainAttached = false;
                drained = true;
                if (stream && !stream.destroyed) stream.resume();
                emitResDrainIfReady();
              });
            }
          }
        } catch {
          cleanupStream();
        }
      });
      stream.on('drain', emitResDrainIfReady);
      stream.on('error', () => {
        cleanupStream();
        if (!ended) { ended = true; try { origEnd(); } catch {} }
      });
      stream._markWaitDrain = () => { waitStreamDrain = true; };
    }
  }

  res.write = function (chunk, encoding, cb) {
    if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
    decide(chunk);
    if (!compress || !stream) return origWrite(chunk, encoding, cb);
    if (!chunk || chunk.length === 0) {
      if (cb) process.nextTick(cb);
      return drained && !stream.writableNeedDrain;
    }
    const ok = stream.write(chunk, encoding, cb);
    if (!ok && stream._markWaitDrain) stream._markWaitDrain();
    return ok && drained;
  };

  res.end = function (chunk, encoding, cb) {
    if (ended) return this;
    if (typeof chunk === 'function') { cb = chunk; chunk = undefined; encoding = undefined; }
    else if (typeof encoding === 'function') { cb = encoding; encoding = undefined; }
    decide(chunk);
    if (!compress || !stream) { ended = true; return origEnd(chunk, encoding, cb); }
    const s = stream;
    const finish = () => {
      ended = true;
      cleanupStream();
      try { origEnd(); } catch {}
      if (cb) try { cb(); } catch {}
    };
    s.once('end', finish);
    if (chunk && chunk.length > 0 && !s.destroyed) s.write(chunk, encoding);
    if (!s.destroyed) s.end();
    return this;
  };

  next();
});

app.use(express.static(path.join(__dirname, 'public')));

// In-app user guide — single static page (public/docs.html, also published to GitHub Pages),
// served like index.html, reachable at /docs.
// `dotfiles: 'allow'` is required: sendFile() rejects (404) any absolute path
// with a dot-prefixed segment, so an install living under a dot-directory
// (a dot-prefixed $XDG_DATA_HOME, a checkout inside a dot-folder) served /docs
// as Not Found while /docs.html still worked. Surfaces the real error instead
// of leaving the response hanging.
app.get('/docs', (req, res, next) => {
  res.sendFile(path.join(__dirname, 'public', 'docs.html'), { dotfiles: 'allow' }, err => {
    if (err) next(err);
  });
});

// Handle malformed JSON gracefully. Registered after express.json (the only
// middleware that can raise entity.parse.failed) so parse errors still land
// here, while every other error keeps flowing down the chain normally.
app.use((err, req, res, next) => {
  if (err.type === 'entity.parse.failed') {
    return res.status(400).json({ error: 'Invalid JSON' });
  }
  // Oversized bodies are rejected by the parser, so return JSON (not Express's
  // default HTML error page) — the client turns a JSON {error} into a toast.
  if (err.type === 'entity.too.large' || err.status === 413) {
    return res.status(413).json({ error: 'Request body too large' });
  }
  next(err);
});

// Trust proxy for proper IP detection behind reverse proxy
// 'loopback' only trusts 127.0.0.1/::1 — safe default for direct connections
// Set TRUST_PROXY=true in .env if behind a reverse proxy
app.set('trust proxy', process.env.TRUST_PROXY === 'true' ? 1 : 'loopback');

// Writable runtime data dir — $WEBTUN_DATA_DIR first (Docker/compose mount it at
// /config; without this the container wrote state to ~/.config/webtun and lost
// it with the layer), then $XDG_CONFIG_HOME/webtun, for repo checkouts and
// installs alike. The legacy __dirname location is only a migration SOURCE
// (see migrateLegacyState) and the last-resort fallback below. One writable
// home keeps PIN/history/tunnel persistence identical for `node server.js`,
// global/npx installs, and the packaged Electron app (whose __dirname lives
// inside read-only app.asar).
function resolveDataDir() {
  try {
    // WEBTUN_DATA_DIR is the full data dir (Docker mounts it at /config), not
    // a config-home base — use it verbatim so state lands on the volume.
    const override = (process.env.WEBTUN_DATA_DIR || '').trim();
    if (override) {
      fs.mkdirSync(override, { recursive: true });
      return override;
    }
    const base = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
    const dir = path.join(base, 'webtun');
    fs.mkdirSync(dir, { recursive: true });
    return dir;
  } catch { return __dirname; }
}
const DATA_DIR = resolveDataDir();
// License cache loads here (reads DATA_DIR/license.json when present).
// Caps stay dormant until WEBTUN_LICENSE_PUBLIC_KEY is set.
// One-time migration: carry state forward from the legacy __dirname location.
// Deliberately NOT run at import time — requiring this module should not copy files
// into the user's config directory. startServer() calls it, which covers both real
// entry points (this file run directly, and the CLI/Electron fork).
let _migrated = false;
function migrateLegacyState() {
  if (_migrated) return;
  _migrated = true;
  const _secretFiles = new Set(['.env', '.tunnels.json', '.ssh-state.json', '.trusted-devices.json', '.webauthn.json', '.users.json', '.machine-id', 'license.json', 'pending-licenses.json', 'audit-log.json']);
  for (const _f of ['.env', '.cmdhist.json', '.tunnels.json', '.ssh-state.json', '.trusted-devices.json', '.webauthn.json', '.users.json', '.machine-id', 'hosts.json', 'license.json', 'pending-licenses.json', 'tunnel-url.txt', 'audit-log.json', 'library.json', 'bookmarks.json', 'policy.json', '.alerts.json']) {
    try {
      const _dst = path.join(DATA_DIR, _f), _src = path.join(__dirname, _f);
      if (DATA_DIR !== __dirname && !fs.existsSync(_dst) && fs.existsSync(_src)) {
        fs.copyFileSync(_src, _dst);
        if (_secretFiles.has(_f)) {
          try { fs.chmodSync(_dst, 0o600); } catch {}
        }
      }
    } catch (e) {
      if (e && e.code !== 'ENOENT') {
        console.warn(`  Warning: failed to migrate ${_f}: ${e.message || e}`);
      }
    }
  }
}
// Persist PIN to the writable .env (same file the startup parser reads).
// Atomic tmp+rename with 0600, mirroring .cmdhist.json writes.
function isPackagedAsar() {
  // Packaged Electron runs from inside app.asar (read-only virtual FS) or its
  // .unpacked sidecar — neither is a valid home for a writable .env.
  try { return String(__dirname).includes('app.asar'); } catch { return false; }
}
function envPathForWrite() {
  if (!isPackagedAsar()) {
    try {
      if (fs.existsSync(path.join(__dirname, '.env'))) return path.join(__dirname, '.env');
      fs.accessSync(__dirname, fs.constants.W_OK);
      return path.join(__dirname, '.env');
    } catch {}
  }
  return path.join(DATA_DIR, '.env');
}
const ENV_PATH = envPathForWrite();
const { createPathAccess } = require('./lib/server/paths');
const { sendErr, errText, safeErr } = require('./lib/server/errors');
const paths = createPathAccess({ workspaceRoot: WORKSPACE_ROOT, allowFullFs: ALLOW_FULL_FS });
const { resolvePath, realPath, pathContained } = paths;
const fsPromises = fs.promises;
const { createAuthService } = require('./lib/server/auth');
const auth = createAuthService({
  app, pin: process.env.PIN || '', port: PORT, envPath: ENV_PATH, dataDir: DATA_DIR, authRateLimiter,
  licenseStatus: () => licenseLib.status(),
  events: {
    broadcast: event => terminal.broadcastClientEvent(event),
    revoke: token => terminal.pushSessionRevoked(token),
    invalidate: reason => terminal.closeInvalidSockets(reason),
    audit: (action, req, details) => { try { logAudit(action, req, details); } catch {} },
  },
});
const { checkPin, requirePinSet, requireRole, isViewerReq, getSession, rawPinAllowed, isLoopbackReq, isLoopbackSocket, constantTimeEqual, describeChanger } = auth;

const { createAuditAndSyncService } = require('./lib/server/audit');
const auditSync = createAuditAndSyncService({
  app, checkPin, rateLimiter, authRateLimiter, dataDir: DATA_DIR, describeChanger, requireRole, getSessionRole: auth.getSessionRole, clientIp: auth.clientIp, allowFullFs: ALLOW_FULL_FS,
});
const { logAudit } = auditSync;

// ── Commercial license (Pro / Team) ───────────────────────────────────
// Offline Ed25519 keys (lib/license.js, no new deps). Caps stay dormant
// until WEBTUN_LICENSE_PUBLIC_KEY is set, so current installs keep current
// behavior (6 month grandfathering). Loopback callers can always mint SSH
// keys — they already own the shell — but tunnel/device/history caps apply
// to everyone. The terminal itself is never gated.
const licenseLib = require('./lib/license');
const LICENSE_ENV_PATHS = [path.join(__dirname, '.env'), path.join(DATA_DIR, '.env'), ENV_PATH];

// Paid gate for SSH provisioning. Fail-closed on internal error and Free:
// loopback keeps working for the owner.
function requirePro(req, res, next) {
  try {
    const st = licenseLib.status();
    if (!st.enforce) return next();
    if (st.plan === 'pro' || st.plan === 'team') return next();
    try { if (isLoopbackReq(req)) return next(); } catch {}
    return res.status(402).json({ error: 'SSH access needs a Pro license — paste a key in Settings → Security', upgrade: true });
  } catch {
    return res.status(503).json({ error: 'License check unavailable' });
  }
}

// Per-plan history ceiling. Unconfigured installs keep the legacy 500.
function historyMaxAllowed() {
  try {
    const st = licenseLib.status();
    if (!st.enforce) return 500;
    return st.limits.historyMax;
  } catch { return 500; }
}

function licenseStatusJson() {
  const st = licenseLib.status();
  const lim = st.limits || {};
  return {
    success: true,
    configured: st.configured,
    enforce: st.enforce,
    plan: st.plan,
    seats: st.seats,
    expiry: st.expiry,
    grace: st.grace,
    expired: st.expired,
    machineId: st.machineId || licenseLib.getMachineId(),
    boundToMachine: !!st.boundToMachine,
    limits: {
      tunnels: lim.tunnels === Infinity ? -1 : lim.tunnels,
      devices: lim.devices,
      historyMax: lim.historyMax,
    },
  };
}

app.get('/api/license/status', checkPin, (req, res) => {
  try {
    const data = licenseStatusJson();
    if (isViewerReq(req)) data.machineId = '';
    res.json(data);
  } catch (e) { sendErr(res, e, 500); }
});

app.post('/api/license', authRateLimiter, checkPin, requireRole('admin'), (req, res) => {
  try {
    const key = req.body && req.body.key;
    if (typeof key !== 'string' || !key.trim()) return res.status(400).json({ error: 'key required' });
    licenseLib.saveLicenseKey(key.trim());
    const st = licenseLib.status();
    try { logAudit('license.activate', req, { plan: st.plan, seats: st.seats }); } catch {}
    try { console.log(`  License activated: plan=${st.plan}`); } catch {}
    res.json(licenseStatusJson());
  } catch (e) { sendErr(res, e, e && e.status ? e.status : 500); }
});

app.delete('/api/license', authRateLimiter, checkPin, requireRole('admin'), (req, res) => {
  try {
    licenseLib.deleteLicense();
    try { logAudit('license.remove', req, {}); } catch {}
    res.json(licenseStatusJson());
  } catch (e) { sendErr(res, e, 500); }
});

// ── Billing (Stripe Checkout + webhook key minting, zero extra deps) ───
const billing = require('./lib/server/billing').createBillingService({ license: licenseLib, statusJson: licenseStatusJson });
app.post('/api/billing/checkout', authRateLimiter, checkPin, requireRole('admin'), billing.checkout);
app.post('/api/billing/portal', authRateLimiter, checkPin, requireRole('admin'), billing.portal);
app.get('/api/billing/claim', authRateLimiter, billing.claim);
app.get('/api/billing/renewals', rateLimiter, checkPin, requireRole('admin'), billing.renewals);
app.post('/api/billing/renewals/claim', authRateLimiter, checkPin, requireRole('admin'), billing.renewalClaim);
function billingWebhookHandler(req, res) { return billing.webhook(req, res); }

const { createServicesService } = require('./lib/server/services');
const servicesService = createServicesService({
  app, checkPin, requirePinSet, requireRole, isViewerReq, rateLimiter, authRateLimiter, spawnRead, logAudit, paths, allowFullFs: ALLOW_FULL_FS,
});

const { createFileWatcherService } = require('./lib/server/file-watcher');
const fileWatcher = createFileWatcherService();

const { createTerminalService } = require('./lib/server/terminal');
const terminal = createTerminalService({
  app, wss, pty, auth, paths, port: PORT, dataDir: DATA_DIR, shell: SHELL, workspaceRoot: WORKSPACE_ROOT,
  getPreviewClients: () => previewWSS.clients,
  consumeExecTicket: servicesService.consumeExecTicket,
});
const { getTMUX, tmuxKind, tmuxClaimPath, readTmuxClaim, writeTmuxClaim, releaseTmuxClaim, tmuxClaimLive, broadcastClientEvent } = terminal;

// ── System info ───────────────────────────────────────────────────────
app.get('/api/home', checkPin, (req, res) => {
  res.json({ home: os.homedir(), workspace: WORKSPACE_ROOT, defaultDirectory: WORKSPACE_ROOT, fullFilesystem: ALLOW_FULL_FS, hostname: os.hostname(), platform: os.platform() });
});

const { registerFileRoutes } = require('./lib/server/files');
registerFileRoutes({ app, checkPin, requireRole, isViewerReq, rateLimiter, readRateLimiter, writeRateLimiter, searchRateLimiter, paths, auth, dataDir: DATA_DIR, workspaceRoot: WORKSPACE_ROOT, allowFullFs: ALLOW_FULL_FS, fileWatcher });

const { createHistoryService } = require('./lib/server/history');
const historyService = createHistoryService({
  app, checkPin, requireRole, dataDir: DATA_DIR, historyMaxAllowed, sendErr,
});
let _historyLoaded = false;

const { registerGitRoutes } = require('./lib/server/git');
registerGitRoutes({ app, checkPin, requireRole, isViewerReq, rateLimiter, readRateLimiter, writeRateLimiter, paths, workspaceRoot: WORKSPACE_ROOT, allowFullFs: ALLOW_FULL_FS, logAudit });

const { createTelemetryService } = require('./lib/server/telemetry');
const telemetryService = createTelemetryService({
  app,
  server,
  checkPin,
  requirePinSet,
  requireRole,
  isViewerReq,
  rateLimiter,
  dataDir: DATA_DIR,
  spawnRead,
  sendErr,
  logAudit,
  hasManagedPid: pid => tunnelService.hasPid(pid),
  broadcastClientEvent: event => terminal.broadcastClientEvent(event),
  onCleanup: () => cleanup(),
});

const { createTunnelService } = require('./lib/server/tunnels');
const tunnelService = createTunnelService({
  app, checkPin, requirePinSet, requireRole, logAudit,
  dataDir: DATA_DIR, allowFullFs: ALLOW_FULL_FS, licenseStatus: () => licenseLib.status(),
});
const findCloudflared = (...args) => require('./lib/cloudflared').findCloudflared(...args);

const { createUpdateService } = require('./lib/server/updates');
const updateService = createUpdateService({
  app,
  checkPin,
  rateLimiter,
  enabled: !isPackagedAsar() &&
    process.env.NODE_ENV !== 'test' &&
    process.env.WEBTUN_UPDATE_CHECK !== 'false' &&
    process.env.WEBTUN_UPDATE_CHECK !== '0' &&
    process.env.WEBTUN_NO_UPDATE_CHECK !== 'true' &&
    process.env.WEBTUN_NO_UPDATE_CHECK !== '1',
  broadcastClientEvent: event => terminal.broadcastClientEvent(event),
});

// ── SSH access (on-demand credentials for external SSH clients) ────────
const sshLib = new Proxy({}, { get(_t, prop) { const m = require('./lib/ssh'); return m[prop]; } });

app.get('/api/ssh/status', rateLimiter, checkPin, async (req, res) => {
  try {
    res.json(await sshLib.getSshStatus(DATA_DIR));
  } catch (e) { sendErr(res, e, 500); }
});

app.get('/api/ssh/keys', rateLimiter, checkPin, (req, res) => {
  try {
    res.json({ keys: sshLib.listCredentials(DATA_DIR) });
  } catch (e) { sendErr(res, e, 500); }
});

app.post('/api/ssh/credentials', authRateLimiter, checkPin, requirePinSet, requireRole('admin'), requirePro, (req, res) => {
  try {
    sshLib.requireSshEnabled(DATA_DIR);
    const label = req.body && req.body.label;
    let addedBy = '';
    try { addedBy = describeChanger(req); } catch {}
    const cred = sshLib.createCredential(DATA_DIR, { label, addedBy });
    // The private key is returned ONCE and never stored — don't log it.
    console.log(`  SSH credential created: ${cred.id} (${cred.label})`);
    try {
      terminal.broadcastClientEvent({
        event: 'ssh-key-created',
        id: cred.id,
        label: cred.label,
        fingerprint: cred.fingerprint,
        device: addedBy,
        at: Date.now(),
      });
    } catch {}
    try { logAudit('ssh.key.create', req, { id: cred.id, label: cred.label }); } catch {}
    res.json(cred);
  } catch (e) { sendErr(res, e, e && e.status ? e.status : 500); }
});

app.delete('/api/ssh/keys/:id', authRateLimiter, checkPin, requirePinSet, requireRole('admin'), requirePro, (req, res) => {
  try {
    const out = sshLib.revokeCredential(DATA_DIR, req.params.id);
    try { console.log(`  SSH credential revoked: ${req.params.id} (${out.label || ''})`); } catch {}
    try {
      terminal.broadcastClientEvent({
        event: 'ssh-key-revoked',
        id: req.params.id,
        label: out.label || '',
        at: Date.now(),
      });
    } catch {}
    try { logAudit('ssh.key.revoke', req, { id: req.params.id, label: out.label || '' }); } catch {}
    res.json(out);
  } catch (e) { sendErr(res, e, e && e.status ? e.status : 500); }
});

app.post('/api/ssh/port', authRateLimiter, checkPin, requirePinSet, requireRole('admin'), requirePro, (req, res) => {
  try {
    sshLib.requireSshEnabled(DATA_DIR);
    res.json(sshLib.setExpectedPort(DATA_DIR, req.body && req.body.port));
  } catch (e) { sendErr(res, e, e && e.status ? e.status : 500); }
});

app.post('/api/ssh/cleanup', authRateLimiter, checkPin, requirePinSet, requireRole('admin'), requirePro, (req, res) => {
  try {
    const out = sshLib.cleanupOrphanedLines(DATA_DIR);
    try { console.log(`  SSH orphan cleanup: removed ${out.removedLines} line(s)`); } catch {}
    res.json(out);
  } catch (e) { sendErr(res, e, e && e.status ? e.status : 500); }
});

const sshSetup = new Proxy({}, { get(_t, prop) { const m = require('./lib/ssh-setup'); return m[prop]; } });

app.get('/api/ssh/setup', rateLimiter, checkPin, async (req, res) => {
  try {
    const out = await sshSetup.getSetupChecks(DATA_DIR);
    try {
      const m = await sshSetup.refreshManagedListening(DATA_DIR);
      const row = out.checks.find(c => c.id === 'managed-sshd');
      if (row) {
        row.managed = { ...row.managed, listening: m.listening, pid: m.pid || (row.managed && row.managed.pid) || 0 };
        if (m.listening) row.detail = `Built-in SSH running on ${m.port} (pid ${m.pid})`;
      }
    } catch {}
    res.json(out);
  } catch (e) { sendErr(res, e, 500); }
});

app.post('/api/ssh/setup/:action', authRateLimiter, checkPin, requirePinSet, requireRole('admin'), requirePro, async (req, res) => {
  try {
    const action = String(req.params.action || '');
    const body = req.body || {};
    const port = Number(body.port);
    const authKey = typeof body.authKey === 'string' ? body.authKey.trim().slice(0, 200) : '';
    const out = await sshSetup.runSetupAction(DATA_DIR, action, {
      port: Number.isInteger(port) ? port : undefined,
      authKey,
    });
    if (out && out.started) return res.status(202).json(out);
    res.json(out);
  } catch (e) { sendErr(res, e, e && e.status ? e.status : 500); }
});

app.post('/api/ssh/enabled', authRateLimiter, checkPin, requirePinSet, requireRole('admin'), requirePro, async (req, res) => {
  try {
    const on = !!(req.body && req.body.on);
    const out = await sshSetup.setSshFeatureEnabled(DATA_DIR, on);
    try { logAudit('ssh.enabled', req, { enabled: on }); } catch {}
    res.json(out);
  } catch (e) { sendErr(res, e, e && e.status ? e.status : 500); }
});

const { createPreviewProxyService } = require('./lib/server/preview-proxy');
const { previewWSS } = createPreviewProxyService({
  app, server, wss, auth, checkPin, spawnRead,
});

// Return JSON 404 for unknown API endpoints instead of Express's HTML error page.
app.use('/api', (_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

// ─────────────────────────────────────────────────────────────────────

function cleanup() {
  try { updateService.dispose(); } catch {}
  try { telemetryService.dispose(); } catch {}
  try { historyService.dispose(); } catch {}
  try { servicesService.dispose(); } catch {}
  try { fileWatcher.dispose(); } catch {}
  tunnelService.dispose();
  terminal.dispose();
  auth.dispose();
  // Our supervised built-in sshd dies with us (the persisted `enabled` flag
  // survives, so the next boot restores it). The userspace Tailscale daemon
  // is deliberately LEFT running — it owns the Tailnet connection.
  try { require('./lib/ssh-setup').shutdownManagedSshd(DATA_DIR); } catch {}
}

function startServer(opts = {}) {
  const port = opts.port || PORT;
  const host = (opts.host || HOST || '').trim() || '0.0.0.0';

  migrateLegacyState();
  try { if (typeof auth.reloadState === 'function') auth.reloadState(); } catch {}
  try {
    licenseLib.initLicense(DATA_DIR, { envPaths: LICENSE_ENV_PATHS });
  } catch (e) { console.warn('  License init skipped: ' + (e && e.message)); }
  try { auditSync.loadPolicy(); } catch {}
  if (!_historyLoaded) { _historyLoaded = true; historyService.loadCmdHistory(); }
  telemetryService.startSampler();
  tunnelService.loadTunnels();
  // NOTE: no orphan sweep here — it runs after the port binds (below), so a
  // process that cannot bind never destroys another instance's sessions.

  return new Promise((resolve, reject) => {
    const onErr = err => {
      try { server.removeListener('error', onErr); } catch {}
      reject(err);
    };
    server.once('error', onErr);
    server.listen(port, host, () => {
      try { server.removeListener('error', onErr); } catch {}
      console.log(`\n  WebTun running → http://localhost:${port}`);
      if (auth.pin) console.log(`  PIN protection enabled`);
      console.log('');
      terminal.startNamespace();
      // Auto-start Named Cloudflare Tunnel if CLOUDFLARE_TUNNEL_TOKEN is provided
      const envTunnelToken = (process.env.CLOUDFLARE_TUNNEL_TOKEN || '').trim();
      if (envTunnelToken && typeof tunnelService.startNamedTunnel === 'function') {
        tunnelService.startNamedTunnel({
          token: envTunnelToken,
          label: process.env.CLOUDFLARE_TUNNEL_LABEL || 'Env Named Tunnel',
          hostname: process.env.CLOUDFLARE_TUNNEL_HOSTNAME || '',
        }).catch(err => {
          console.error('  Named tunnel failed to start:', err && err.message ? err.message : err);
        });
      }
      // Restore the built-in SSH daemon if the user left it enabled (async:
      // a slow sshd start must not delay the ready log).
      try {
        require('./lib/ssh-setup').bootManagedSshd(DATA_DIR).catch(() => {});
      } catch {}
      // Background npm package update check on startup
      try {
        updateService.start();
      } catch {}
      resolve(server);
    });
  });
}

process.on('uncaughtException', e => {
  console.error('Uncaught:', (e && e.stack) || e);
  try { cleanup(); } catch {}
  process.exit(1);
});
// Symmetric with uncaughtException above: Node's own default for an unhandled
// rejection is to throw (and crash), so swallowing it here silently left the
// process running in an undefined state — the opposite of the uncaught path.
process.on('unhandledRejection', e => {
  console.error('Unhandled rejection:', (e && e.stack) || e);
  try { cleanup(); } catch {}
  process.exit(1);
});

process.on('SIGTERM', () => { try { cleanup(); } catch {}; process.exit(0); });
process.on('SIGINT', () => { try { cleanup(); } catch {}; process.exit(0); });
// Closing the terminal sends SIGHUP, not SIGINT — without this, shut terminals
// skipped cleanup entirely and orphaned tunnels/tmux sessions (which is how
// duplicate cloudflared processes accumulate for the same backend port).
process.on('SIGHUP', () => { try { cleanup(); } catch {}; process.exit(0); });
process.on('exit', () => { try { cleanup(); } catch {} });

module.exports = { app, server, startServer, PORT, WORKSPACE_ROOT, findCloudflared,
  tmuxKind, tmuxClaimPath, readTmuxClaim, writeTmuxClaim, releaseTmuxClaim, tmuxClaimLive };
// PIN is mutable at runtime (POST /api/pin). Exporting it by value handed
// consumers a snapshot, so embedders kept seeing the secret from boot time.
Object.defineProperty(module.exports, 'PIN', { get: () => auth.pin, enumerable: true });

if (require.main === module) {
  startServer().catch(e => {
    console.error('Failed to start:', (e && e.message) || e);
    process.exit(1);
  });
}
