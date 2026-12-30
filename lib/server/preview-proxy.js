'use strict';

const http = require('http');
const os = require('os');
const WebSocket = require('ws');
const { createPreviewAuth } = require('./preview-auth');

const PREVIEW_COOKIE = 'wt-preview';
const HOP_HEADERS = new Set([
  'connection', 'keep-alive', 'proxy-authenticate', 'proxy-authorization',
  'te', 'trailer', 'transfer-encoding', 'upgrade', 'content-length',
]);

function createPreviewProxyService(options) {
  const {
    app,
    server,
    wss,
    auth,
    checkPin,
    spawnRead,
  } = options;

  const previewAgent = new http.Agent({ keepAlive: true, maxSockets: 32 });
  const previewAuth = createPreviewAuth(auth);
  const previewWSS = new WebSocket.Server({ noServer: true });
  const requireRole = typeof auth.requireRole === 'function' ? auth.requireRole : () => (_req, _res, next) => next();

  function getPreviewPorts() {
    const raw = String(process.env.PREVIEW_PORTS || '').trim();
    if (!raw || raw === '*' || raw.toLowerCase() === 'all') return null;
    const set = new Set();
    for (const part of raw.split(',')) {
      const n = Number(part.trim());
      if (Number.isInteger(n) && n >= 1 && n <= 65535) set.add(n);
    }
    return set.size ? set : null;
  }

  function validPreviewPort(p) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return false;
    const set = getPreviewPorts();
    if (set && !set.has(n)) return false;
    return true;
  }

  function previewPortRejectReason(p) {
    const n = Number(p);
    if (!Number.isInteger(n) || n < 1 || n > 65535) return 'invalid';
    const set = getPreviewPorts();
    if (set && !set.has(n)) return 'blocked';
    return null;
  }

  function setPreviewCookie(req, res) {
    if (!req.previewCapability) return;
    const secure = req.secure || (process.env.TRUST_PROXY === 'true' && req.headers['x-forwarded-proto'] === 'https');
    res.setHeader('Set-Cookie', `${PREVIEW_COOKIE}=${req.previewCapability}; Path=/api/preview/${Number(req.params.port)}/; Max-Age=3600; HttpOnly${secure ? '; Secure; SameSite=None; Partitioned' : '; SameSite=Lax'}`);
  }

  function checkPreviewAuth(req, res, next) {
    const url = new URL(req.originalUrl, 'http://x');
    const params = url.searchParams;
    const pathCapability = previewAuth.pathCapability(url.pathname);
    if (pathCapability) params.set('ptoken', pathCapability);
    const granted = previewAuth.authenticate(req, params, req.params.port);
    if (!granted) return res.status(401).json({ error: 'Unauthorized' });
    req.authToken = granted.owner;
    req.previewCapability = granted.capability;
    setPreviewCookie(req, res);
    if (req.method === 'GET' && granted.capability && params.getAll('token').includes(granted.owner)) {
      const clean = new URL(previewAuth.stripQuery(req.originalUrl), 'http://x');
      const prefix = '/api/preview/' + Number(req.params.port);
      clean.pathname = prefix + '/_wt/' + granted.capability + (clean.pathname.slice(prefix.length) || '/');
      return res.redirect(302, clean.pathname + clean.search);
    }
    return next();
  }

  function previewError(res, port, msg, opts = {}) {
    const status = opts.status || 502;
    const esc = s => String(s == null ? '' : s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
    const safePort = esc(port);
    const title = opts.title ? esc(opts.title) : `Preview :${safePort} unreachable`;
    const hint = opts.hint ? esc(opts.hint) : esc('Is the app listening on 127.0.0.1:PORT?'.replace('PORT', safePort));
    res.status(status).setHeader('Content-Type', 'text/html; charset=utf-8');
    res.setHeader('X-WebTun-Preview-Error', '1');
    res.end(`<!DOCTYPE html><html><body style="font-family:sans-serif;padding:24px;background:#1a1b26;color:#c0caf5"><h3>${title}</h3><p style="color:#787c99">${esc(msg)}. ${hint}</p><p style="color:#787c99">Check with: <code>curl -v 127.0.0.1:${safePort}/</code> (bind 127.0.0.1, not just localhost).</p><p><button onclick="location.reload()" style="padding:8px 16px;cursor:pointer">Retry</button></p></body></html>`);
  }

  function handlePreviewProxy(req, res) {
    const port = req.params.port;
    if (!validPreviewPort(port)) {
      const reason = previewPortRejectReason(port);
      if (reason === 'blocked') return previewError(res, port, 'Port not in PREVIEW_PORTS allow-list', { status: 400, title: `Preview :${port} unavailable`, hint: 'Ask the server admin to allow this port.' });
      return previewError(res, port, 'Port must be 1-65535', { status: 400, title: 'Preview unavailable', hint: 'Check the port number.' });
    }
    const targetPort = Number(port);
    let suffix = '';
    try {
      const u = new URL(req.originalUrl, 'http://x');
      const prefix = '/api/preview/' + targetPort;
      suffix = (u.pathname.startsWith(prefix) ? u.pathname.slice(prefix.length) : u.pathname) || '/';
      suffix += u.search || '';
    } catch { suffix = '/'; }
    suffix = previewAuth.stripPath(suffix);
    if (suffix.includes('\0')) return res.status(400).json({ error: 'bad path' });
    suffix = previewAuth.stripQuery(suffix);
    setPreviewCookie(req, res);

    const fwd = {};
    for (const [k, v] of Object.entries(req.headers)) {
      const lk = k.toLowerCase();
      if (HOP_HEADERS.has(lk) || lk === 'host' || lk === 'x-pin-token' || lk === 'cookie') continue;
      if (lk === 'authorization' || lk === 'proxy-authorization') continue;
      if (lk.startsWith('x-') && /token|auth|secret|pin|session/i.test(lk)) continue;
      fwd[k] = v;
    }
    fwd['Host'] = `localhost:${targetPort}`;
    try {
      const acc = String((req.headers && req.headers.accept) || '');
      if (req.method === 'GET' && acc.includes('text/html')) fwd['Accept-Encoding'] = 'identity';
    } catch {}
    fwd['Referrer-Policy'] = 'no-referrer';
    try {
      const h = req.headers.cookie;
      if (h && typeof h === 'string') {
        const kept = h.split(';').filter(p => {
          const eq = p.indexOf('=');
          return (eq === -1 ? p : p.slice(0, eq)).trim() !== PREVIEW_COOKIE;
        }).join(';').trim();
        if (kept) fwd['Cookie'] = kept;
      }
    } catch {}

    let upReq;
    let upResponded = false;
    try {
      upReq = http.request({ host: '127.0.0.1', port: targetPort, method: req.method, path: suffix, headers: fwd, timeout: 30000, agent: previewAgent }, upRes => {
        upResponded = true;
        try { upReq.setTimeout(0); } catch {}
        res.statusCode = upRes.statusCode || 502;
        for (const [k, v] of Object.entries(upRes.headers)) {
          const lk = k.toLowerCase();
          if (HOP_HEADERS.has(lk) || lk === 'x-frame-options' || lk === 'content-security-policy' || lk === 'content-security-policy-report-only') continue;
          if (lk === 'location' && typeof v === 'string') {
            let nv = v.replace(/^https?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1\]|\[::\])(?::\d+)?(\/.*)?$/i, (_m, pth) => `/api/preview/${targetPort}${pth || '/'}`);
            if (/^https?:\/\//i.test(nv)) nv = `/api/preview/${targetPort}/`;
            if (nv.startsWith('/') && !nv.startsWith(`/api/preview/${targetPort}`)) nv = `/api/preview/${targetPort}${nv}`;
            try { res.setHeader(k, nv); } catch {}
            continue;
          }
          if (lk === 'set-cookie') {
            const arr = Array.isArray(v) ? v : [v];
            const out = arr.map(c => String(c)
              .replace(/;\s*Domain=[^;]*/gi, '')
              .replace(/;\s*Path=[^;]*/gi, '')
              + `; Path=/api/preview/${targetPort}/`
            );
            try { res.setHeader(k, out); } catch {}
            continue;
          }
          try { res.setHeader(k, v); } catch {}
        }
        try {
          res.setHeader('Content-Security-Policy', "sandbox allow-scripts allow-forms allow-popups allow-downloads allow-modals; frame-ancestors 'self'");
        } catch {}
        const ctype = (upRes.headers['content-type'] || '').toString().toLowerCase();
        const cenc = (upRes.headers['content-encoding'] || '').toString().toLowerCase();
        const canInject = !/gzip|br|deflate|zstd/.test(cenc);
        if (ctype.includes('text/html') && req.method === 'GET' && canInject) {
          const HEAD_MAX = 512 * 1024;
          const previewPrefix = `/api/preview/${targetPort}`;
          const assetPrefix = previewPrefix + (req.previewCapability ? '/_wt/' + req.previewCapability : '');
          const baseTag = Buffer.from(`<base href="${assetPrefix}/">`, 'latin1');
          const navTag = Buffer.from(`<script>(function(){var cap=${JSON.stringify(req.previewCapability || '')},prefix=${JSON.stringify(previewPrefix)},assets=${JSON.stringify(assetPrefix)};var targetOrigin=location.origin;try{if(document.referrer)targetOrigin=new URL(document.referrer).origin}catch(e){}var s=function(){parent.postMessage({wtPreviewNav:location.pathname.replace(assets,prefix)+location.search},targetOrigin)};addEventListener('message',function(e){if(e.source===parent&&e.origin===targetOrigin&&e.data&&e.data.wtPreviewHistory===true&&(e.data.delta===-1||e.data.delta===1))history.go(e.data.delta)});function url(v){var u=new URL(v,location.href);if(u.host!==location.host)return v;if(!u.pathname.startsWith(assets+'/'))u.pathname=assets+(u.pathname.startsWith(prefix+'/')?u.pathname.slice(prefix.length):u.pathname);if(cap)u.searchParams.set('ptoken',cap);return u.href}var f=window.fetch;window.fetch=function(v,o){return f.call(this,typeof v==='string'||v instanceof URL?url(v):new Request(url(v.url),v),o)};var x=XMLHttpRequest.prototype.open;XMLHttpRequest.prototype.open=function(m,u){var a=Array.from(arguments);a[1]=url(u);return x.apply(this,a)};var w=window.WebSocket;window.WebSocket=function(u,p){return new w(url(u),p)};window.WebSocket.prototype=w.prototype;['CONNECTING','OPEN','CLOSING','CLOSED'].forEach(function(k){window.WebSocket[k]=w[k]});addEventListener('popstate',s);['pushState','replaceState'].forEach(function(k){var o=history[k];history[k]=function(){try{return o.apply(this,arguments)}finally{s()}}});s();setTimeout(s,800)})();</script>`, 'utf8');
          let buf = [];
          let bytes = 0;
          let headSent = false;
          const writeWithBackpressure = chunk => {
            try {
              if (res.destroyed || res.writableEnded) return;
              if (res.write(chunk) === false) {
                upRes.pause();
                res.once('drain', () => {
                  try { if (!upRes.destroyed) upRes.resume(); } catch {}
                });
              }
            } catch {}
          };
          const sendHead = raw => {
            headSent = true;
            let out = raw;
            try {
              const s = raw.toString('latin1');
              const m = /<head[^>]*>/i.exec(s);
              if (m) {
                const at = m.index + m[0].length;
                out = Buffer.concat([raw.subarray(0, at), ...(!/<base[\s>]/i.test(s) ? [baseTag] : []), navTag, raw.subarray(at)]);
                const html = out.toString('latin1');
                const rewritten = html.replace(
                  /(<!--[\s\S]*?-->|<script\b[\s\S]*?<\/script\s*>|<style\b[\s\S]*?<\/style\s*>)|\b(src|href|action)=(['"])\/(?!\/|api\/preview\/)([^'"]*)\3/gi,
                  (match, skipBlock, attr, quote, p) => skipBlock ? match : `${attr}=${quote}${assetPrefix}/${p}${quote}`
                );
                out = Buffer.from(rewritten, 'latin1');
              }
            } catch {}
            try { res.removeHeader('Content-Length'); } catch {}
            writeWithBackpressure(out);
          };
          upRes.on('data', c => {
            if (headSent) { writeWithBackpressure(c); return; }
            buf.push(c); bytes += c.length;
            if (bytes > HEAD_MAX) { const all = Buffer.concat(buf); buf = []; sendHead(all); return; }
            const joined = Buffer.concat(buf);
            if (/<\/head\s*>/i.test(joined.toString('latin1'))) { buf = []; sendHead(joined); }
          });
          upRes.on('end', () => {
            try {
              if (!headSent) sendHead(Buffer.concat(buf));
              buf = [];
            } catch {}
            try { res.end(); } catch {}
          });
          upRes.on('error', () => { try { res.end(); } catch {} });
        } else {
          upRes.pipe(res);
        }
        res.once('close', () => {
          if (!res.writableEnded) {
            try { upRes.destroy(); } catch {}
            try { upReq.destroy(); } catch {}
          }
        });
      });
    } catch { return previewError(res, targetPort, 'proxy error'); }

    res.once('close', () => {
      if (!res.writableEnded) {
        try { upReq.destroy(); } catch {}
      }
    });
    upReq.on('timeout', () => { try { upReq.destroy(); } catch {} if (!res.headersSent) previewError(res, targetPort, upResponded ? 'upstream went quiet' : 'no application is answering there (slow cold start?)'); else try { res.end(); } catch {} });
    upReq.on('error', () => { if (!res.headersSent) previewError(res, targetPort, 'no application is answering there'); else try { res.end(); } catch {} });
    req.pipe(upReq);
  }

  app.all('/api/preview/:port', checkPreviewAuth, handlePreviewProxy);
  app.all('/api/preview/:port/{*splat}', checkPreviewAuth, handlePreviewProxy);

  app.get('/api/ports', checkPin, requireRole('operator', 'admin'), async (_req, res) => {
    const found = new Map();
    const add = (addr, port, proc) => {
      const p = Number(port);
      if (!Number.isInteger(p) || p < 1 || p > 65535) return;
      const cleanAddr = addr ? String(addr).replace(/^\[|\]$/g, '') : '';
      if (cleanAddr && cleanAddr !== '127.0.0.1' && cleanAddr !== '::1' && cleanAddr !== '0.0.0.0' && cleanAddr !== '::' && cleanAddr !== '*') return;
      if (!found.has(p)) found.set(p, { port: p, loopback: true });
      if (proc && !found.get(p).proc) found.get(p).proc = String(proc).slice(0, 64);
    };
    try {
      if (os.platform() === 'win32') {
        const out = await spawnRead('netstat', ['-ano', '-p', 'tcp'], { timeout: 3000 });
        for (const line of out.split('\n')) {
          const m = line.match(/TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i) || line.match(/TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING/i);
          if (m) add(m[1], m[2], m[3] ? 'pid ' + m[3] : null);
        }
      } else {
        let out = await spawnRead('ss', ['-tlnp'], { timeout: 2500 });
        if (!out) out = await spawnRead('ss', ['-tln'], { timeout: 2500 });
        if (out) {
          for (const line of out.split('\n')) {
            if (!/LISTEN/i.test(line)) continue;
            const m = line.match(/(?:127\.0\.0\.1|\[?::1\]?|0\.0\.0\.0|\[?::\]?|\*):(\d+)/);
            if (!m) continue;
            const pm = line.match(/users:\(\("([^"]+)",pid=(\d+)/);
            add('127.0.0.1', m[1], pm ? `${pm[1]}:${pm[2]}` : null);
          }
        }
        if (found.size === 0 && os.platform() === 'darwin') {
          const lsofOut = await spawnRead('lsof', ['-iTCP', '-sTCP:LISTEN', '-P', '-n'], { timeout: 2500 });
          for (const line of lsofOut.split('\n')) {
            const m = line.match(/^(\S+)\s+(\d+)\s+.*?(127\.0\.0\.1|\[?::1\]?|0\.0\.0\.0|\[?::\]?|\*):(\d+)\s+\(LISTEN\)/i);
            if (m) add('127.0.0.1', m[4], `${m[1]}:${m[2]}`);
          }
        }
        if (found.size === 0) {
          const netOut = await spawnRead('netstat', ['-an', '-p', 'tcp'], { timeout: 2500 });
          for (const line of netOut.split('\n')) {
            const m = line.match(/(127\.0\.0\.1|0\.0\.0\.0)\.(\d+).*LISTEN/i) || line.match(/tcp\d?\s+\S+\s+(\S+)[.:](\d+).*LISTEN/i);
            if (m) add(m[1] && m[1].includes('.') ? m[1] : '127.0.0.1', m[2]);
          }
        }
      }
    } catch {}
    res.json({
      ports: Array.from(found.values()).sort((a, b) => a.port - b.port).slice(0, 100),
      allowedPorts: getPreviewPorts() ? Array.from(getPreviewPorts()) : null,
    });
  });

  function previewUpgradeAuth(req, params, port) {
    const pathCapability = previewAuth.pathCapability(new URL(req.url, 'http://x').pathname);
    if (pathCapability) params.set('ptoken', pathCapability);
    const granted = previewAuth.authenticate(req, params, port);
    if (!granted) return false;
    req.authToken = granted.owner;
    return true;
  }

  function isAllowedPreviewOrigin(req) {
    const origin = String((req.headers && req.headers.origin) || '').replace(/\/$/, '');
    if (!origin) return true;
    const host = String((req.headers && req.headers.host) || '').trim().toLowerCase();
    const trustProxy = process.env.TRUST_PROXY === 'true';
    const fwdHost = trustProxy ? String((req.headers && req.headers['x-forwarded-host']) || '').split(',')[0].trim().toLowerCase() : '';
    let originHost = '';
    try { originHost = new URL(origin).host.toLowerCase(); } catch {}
    if ((host && originHost === host) || (fwdHost && originHost === fwdHost)) return true;
    if (process.env.APP_URL) {
      try { if (new URL(process.env.APP_URL).origin === origin) return true; } catch {}
    }
    const dynRaw = String(process.env.ALLOWED_ORIGINS || '');
    for (const part of dynRaw.split(',')) {
      const clean = part.trim().replace(/\/$/, '');
      if (clean && clean === origin) return true;
    }
    return false;
  }

  server.on('upgrade', (req, socket, head) => {
    let u;
    try { u = new URL(req.url, 'http://x'); } catch { try { socket.destroy(); } catch {} return; }
    if (u.pathname === '/ws') {
      wss.handleUpgrade(req, socket, head, ws => wss.emit('connection', ws, req));
      return;
    }
    if (!isAllowedPreviewOrigin(req)) {
      try { socket.destroy(); } catch {}
      return;
    }
    let targetPort = null;
    let targetPath = '/';
    const m = u.pathname.match(/^\/api\/preview\/(\d+)(\/.*)?$/);
    if (m) {
      targetPort = Number(m[1]);
      targetPath = (m[2] || '/') + (u.search || '');
    }
    let decodedPath = targetPath;
    try { decodedPath = decodeURIComponent(targetPath); } catch {}
    if (!targetPort || !validPreviewPort(targetPort) || targetPath.includes('\0') || decodedPath.includes('\0') || !previewUpgradeAuth(req, u.searchParams, targetPort)) {
      try { socket.destroy(); } catch {}
      return;
    }
    targetPath = previewAuth.stripQuery(previewAuth.stripPath(targetPath));
    previewWSS.handleUpgrade(req, socket, head, clientWs => {
      try {
        clientWs._authToken = req.authToken;
        clientWs._reqInfo = {
          socket: req.socket,
          headers: req.headers,
          get ip() { return (req.socket && req.socket.remoteAddress) || ''; },
        };
      } catch {}
      let upstream;
      try {
        const proto = req.headers['sec-websocket-protocol'];
        upstream = new WebSocket(`ws://127.0.0.1:${targetPort}${targetPath}`, proto || undefined);
      } catch { try { clientWs.close(1011, 'bad target'); } catch {} return; }
      const closeBoth = (code, reason) => {
        try { clientWs.close(code || 1000, reason || ''); } catch {}
        try { upstream.close(code || 1000, reason || ''); } catch {}
      };
      const EARLY_QUEUE_MAX_BYTES = 1024 * 1024;
      let earlyQueueBytes = 0;
      const earlyQueue = [];
      clientWs.on('message', d => {
        if (upstream && upstream.readyState === WebSocket.OPEN) {
          try { upstream.send(d); } catch {}
        } else {
          const sz = Buffer.isBuffer(d) ? d.length : Buffer.byteLength(String(d || ''));
          if (earlyQueueBytes + sz > EARLY_QUEUE_MAX_BYTES) {
            closeBoth(1009, 'Buffered frames exceeded limit');
            return;
          }
          earlyQueueBytes += sz;
          earlyQueue.push(d);
        }
      });
      upstream.on('open', () => {
        while (earlyQueue.length) {
          const d = earlyQueue.shift();
          try { upstream.send(d); } catch {}
        }
        earlyQueueBytes = 0;
        upstream.on('message', d => {
          try { if (clientWs.readyState === WebSocket.OPEN) clientWs.send(d); } catch {}
        });
      });
      upstream.on('close', (c, r) => closeBoth(c, r));
      upstream.on('error', () => { try { if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1011, 'upstream error'); } catch {} });
      clientWs.on('close', () => closeBoth());
      clientWs.on('error', () => closeBoth());
      setTimeout(() => {
        try {
          if (upstream.readyState === WebSocket.CONNECTING) {
            upstream.terminate();
            if (clientWs.readyState === WebSocket.OPEN) clientWs.close(1011, 'upstream timeout');
          }
        } catch {}
      }, 10000).unref?.();
    });
  });

  return { previewWSS };
}

module.exports = { createPreviewProxyService };
