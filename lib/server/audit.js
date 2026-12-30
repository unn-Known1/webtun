'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dns = require('dns');
const http = require('http');
const https = require('https');
const { sendErr } = require('./errors');
const { isBlockedTunnelIp } = require('./network');
const { atomicWriteFileSync } = require('./atomic-write');

const AUDIT_FILE = 'audit-log.json';
const LIBRARY_FILE = 'library.json';
const BOOKMARKS_FILE = 'bookmarks.json';
const HOSTS_FILE = 'hosts.json';
const POLICY_FILE = 'policy.json';
const AUDIT_MAX_ENTRIES = 2000;

function atomicWrite0600(file, text) {
  atomicWriteFileSync(file, text, 0o600);
}

function csvSafeCell(v) {
  let s = String(v == null ? '' : v);
  // Neutralize spreadsheet formula prefixes (=, +, -, @, tab, CR), even after leading whitespace
  if (/^\s*[=+\-@\t\r]/.test(s)) s = "'" + s;
  return `"${s.replace(/"/g, '""')}"`;
}

function createAuditAndSyncService({
  app,
  checkPin,
  requireRole = () => (req, res, next) => next(),
  rateLimiter,
  authRateLimiter,
  dataDir,
  describeChanger,
  getSessionRole,
  clientIp,
  allowFullFs = true,
}) {
  const auditPath = () => path.join(dataDir, AUDIT_FILE);
  const libraryPath = () => path.join(dataDir, LIBRARY_FILE);
  const bookmarksPath = () => path.join(dataDir, BOOKMARKS_FILE);
  const hostsPath = () => path.join(dataDir, HOSTS_FILE);
  const policyPath = () => path.join(dataDir, POLICY_FILE);

  let auditEntries = null;
  let _saveAuditTimer = null;

  function ensureAuditLoaded() {
    if (auditEntries !== null) return auditEntries;
    try {
      const raw = JSON.parse(fs.readFileSync(auditPath(), 'utf8'));
      auditEntries = Array.isArray(raw) ? raw.slice(0, AUDIT_MAX_ENTRIES) : [];
    } catch {
      auditEntries = [];
    }
    return auditEntries;
  }

  function saveAudit() {
    if (!auditEntries) return;
    if (_saveAuditTimer) clearTimeout(_saveAuditTimer);
    _saveAuditTimer = setTimeout(() => {
      _saveAuditTimer = null;
      try { if (auditEntries) atomicWrite0600(auditPath(), JSON.stringify(auditEntries)); } catch {}
    }, 300);
    if (_saveAuditTimer && _saveAuditTimer.unref) _saveAuditTimer.unref();
  }

  function actorFor(req) {
    try {
      if (typeof describeChanger === 'function' && req) {
        const d = describeChanger(req);
        if (d) return String(d).slice(0, 120);
      }
    } catch {}
    const ua = (req && req.headers && req.headers['user-agent']) || '';
    if (ua) return String(ua).slice(0, 80);
    return 'system';
  }

  function ipFor(req) {
    if (!req) return 'local';
    try {
      if (typeof clientIp === 'function') {
        const ip = clientIp(req);
        if (ip) return String(ip).slice(0, 64);
      }
    } catch {}
    return String(req.ip || (req.socket && req.socket.remoteAddress) || 'unknown').slice(0, 64);
  }

  function logAudit(action, req, details = {}) {
    try {
      const list = ensureAuditLoaded();
      const cleanDetails = {};
      if (details && typeof details === 'object') {
        for (const [k, v] of Object.entries(details)) {
          if (v === undefined) continue;
          if (/pin|secret|password|private|token|key/i.test(k) && k !== 'keyId') continue;
          cleanDetails[k] = typeof v === 'string' ? v.slice(0, 300) : v;
        }
      }
      const nowTs = Date.now();
      const detailSummary = Object.entries(cleanDetails)
        .map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`)
        .join(' ')
        .slice(0, 300);
      const actor = actorFor(req);
      const role = (req && req.authSession && req.authSession.role)
        ? String(req.authSession.role)
        : (typeof getSessionRole === 'function' ? getSessionRole(req) : 'unknown');
      const username = (req && req.authSession && req.authSession.username) ? String(req.authSession.username) : null;
      const entry = {
        id: crypto.randomBytes(6).toString('hex'),
        ts: nowTs,
        at: nowTs,
        action: String(action || 'event').slice(0, 80),
        actor,
        username,
        role,
        device: actor,
        ip: ipFor(req),
        detail: detailSummary,
        details: cleanDetails,
      };
      list.unshift(entry);
      if (list.length > AUDIT_MAX_ENTRIES) list.length = AUDIT_MAX_ENTRIES;
      saveAudit();
      return entry;
    } catch {
      return null;
    }
  }

  // Load persisted runtime policy on boot
  function loadPolicy() {
    try {
      const raw = JSON.parse(fs.readFileSync(policyPath(), 'utf8'));
      if (raw && typeof raw === 'object') {
        if (typeof raw.previewPorts === 'string') process.env.PREVIEW_PORTS = raw.previewPorts;
        if (typeof raw.allowedOrigins === 'string') process.env.ALLOWED_ORIGINS = raw.allowedOrigins;
      }
    } catch {}
  }

  // ── Audit Log Routes ──────────────────────────────────────────────────
  app.get('/api/audit', checkPin, requireRole('admin'), (req, res) => {
    try {
      const list = ensureAuditLoaded().map(e => ({
        ...e,
        at: e.at || e.ts,
        actor: e.actor || e.device || 'system',
        device: e.device || e.actor || 'system',
        detail: e.detail !== undefined
          ? e.detail
          : Object.entries(e.details || {}).map(([k, v]) => `${k}=${typeof v === 'object' ? JSON.stringify(v) : v}`).join(' '),
      }));
      const q = String(req.query.q || '').trim().toLowerCase();
      const limit = Math.min(Math.max(1, parseInt(req.query.limit, 10) || 200), AUDIT_MAX_ENTRIES);
      const filtered = q
        ? list.filter(e =>
            String(e.action || '').toLowerCase().includes(q) ||
            String(e.actor || '').toLowerCase().includes(q) ||
            String(e.device || '').toLowerCase().includes(q) ||
            String(e.ip || '').toLowerCase().includes(q) ||
            String(e.detail || '').toLowerCase().includes(q) ||
            JSON.stringify(e.details || {}).toLowerCase().includes(q)
          )
        : list;
      const sliced = filtered.slice(0, limit);
      res.json({ success: true, events: sliced, entries: sliced, total: filtered.length });
    } catch (e) { sendErr(res, e); }
  });

  app.get('/api/audit/export', checkPin, requireRole('admin'), (req, res) => {
    try {
      let list = ensureAuditLoaded();
      const actorQ = String(req.query.actor || '').trim().toLowerCase();
      const roleQ = String(req.query.role || '').trim().toLowerCase();
      const actionQ = String(req.query.action || '').trim().toLowerCase();
      const fromTs = req.query.from ? Date.parse(String(req.query.from)) || Number(req.query.from) || 0 : 0;
      const toTs = req.query.to ? Date.parse(String(req.query.to)) || Number(req.query.to) || 0 : 0;
      if (actorQ || roleQ || actionQ || fromTs || toTs) {
        list = list.filter(e => {
          if (actorQ && !String(e.actor || e.username || '').toLowerCase().includes(actorQ)) return false;
          if (roleQ && String(e.role || 'admin').toLowerCase() !== roleQ) return false;
          if (actionQ && !String(e.action || '').toLowerCase().includes(actionQ)) return false;
          const t = Number(e.ts || e.at || 0);
          if (fromTs && t < fromTs) return false;
          if (toTs && t > toTs) return false;
          return true;
        });
      }
      const fmt = String(req.query.format || 'json').toLowerCase();
      if (fmt === 'csv') {
        const rows = ['id,timestamp,iso_date,action,actor,role,ip,details'];
        for (const e of list) {
          rows.push([
            csvSafeCell(e.id),
            csvSafeCell(e.ts),
            csvSafeCell(e.ts ? new Date(e.ts).toISOString() : ''),
            csvSafeCell(e.action),
            csvSafeCell(e.actor),
            csvSafeCell(e.role || 'admin'),
            csvSafeCell(e.ip),
            csvSafeCell(JSON.stringify(e.details || {})),
          ].join(','));
        }
        res.setHeader('Content-Type', 'text/csv; charset=utf-8');
        res.setHeader('Content-Disposition', 'attachment; filename="webtun-audit-log.csv"');
        return res.send(rows.join('\n') + '\n');
      }
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.setHeader('Content-Disposition', 'attachment; filename="webtun-audit-log.json"');
      res.send(JSON.stringify({ exportedAt: new Date().toISOString(), count: list.length, entries: list }, null, 2));
    } catch (e) { sendErr(res, e); }
  });

  app.delete('/api/audit', authRateLimiter, checkPin, requireRole('admin'), (req, res) => {
    try {
      const prevCount = ensureAuditLoaded().length;
      auditEntries = [];
      logAudit('audit.cleared', req, { previousEntries: prevCount });
      flushAuditSync();
      res.json({ success: true, events: auditEntries, entries: auditEntries });
    } catch (e) { sendErr(res, e); }
  });

  // ── Shared Command Library Sync (Feature 2.1) ─────────────────────────
  function readLibrary() {
    try {
      const raw = JSON.parse(fs.readFileSync(libraryPath(), 'utf8'));
      if (Array.isArray(raw)) return raw;
      if (raw && Array.isArray(raw.commands)) return raw.commands;
      if (raw && Array.isArray(raw.items)) return raw.items;
    } catch {}
    return null; // null means never saved on server yet (client keeps defaults)
  }

  app.get('/api/library', checkPin, (req, res) => {
    try {
      const items = readLibrary();
      res.json({ success: true, commands: items, items });
    } catch (e) { sendErr(res, e); }
  });

  app.post('/api/library', rateLimiter, checkPin, requireRole('operator', 'admin'), (req, res) => {
    try {
      const raw = req.body && (req.body.commands || req.body.items);
      if (!Array.isArray(raw)) return res.status(400).json({ error: 'commands array is required' });
      if (raw.length > 500) return res.status(400).json({ error: 'too many library items (max 500)' });
      const items = [];
      for (const it of raw) {
        if (!it || typeof it.cmd !== 'string' || !it.cmd.trim()) continue;
        const cmd = it.cmd.trim().slice(0, 2000);
        const name = (typeof it.name === 'string' && it.name.trim() ? it.name.trim() : (typeof it.desc === 'string' && it.desc.trim() ? it.desc.trim() : cmd)).slice(0, 120);
        const desc = typeof it.desc === 'string' && it.desc.trim() ? it.desc.trim().slice(0, 300) : name;
        const cat = typeof it.cat === 'string' && it.cat.trim() ? it.cat.trim().slice(0, 60) : 'Custom';
        items.push({ name, desc, cmd, cat });
      }
      atomicWrite0600(libraryPath(), JSON.stringify({ updatedAt: Date.now(), commands: items, items }));
      res.json({ success: true, commands: items, items });
    } catch (e) { sendErr(res, e); }
  });

  // ── Shared Bookmarks Sync (Feature 2.1) ───────────────────────────────
  function readBookmarks() {
    try {
      const raw = JSON.parse(fs.readFileSync(bookmarksPath(), 'utf8'));
      if (Array.isArray(raw)) return raw;
      if (raw && Array.isArray(raw.bookmarks)) return raw.bookmarks;
    } catch {}
    return null;
  }

  app.get('/api/bookmarks', checkPin, (req, res) => {
    try {
      const bookmarks = readBookmarks();
      res.json({ success: true, bookmarks });
    } catch (e) { sendErr(res, e); }
  });

  app.post('/api/bookmarks', rateLimiter, checkPin, requireRole('operator', 'admin'), (req, res) => {
    try {
      const raw = req.body && req.body.bookmarks;
      if (!Array.isArray(raw)) return res.status(400).json({ error: 'bookmarks array is required' });
      if (raw.length > 200) return res.status(400).json({ error: 'too many bookmarks (max 200)' });
      const bookmarks = [];
      for (const bm of raw) {
        if (!bm || typeof bm.path !== 'string' || !bm.path.trim()) continue;
        const p = bm.path.trim().slice(0, 1024);
        const name = (typeof bm.name === 'string' && bm.name.trim() ? bm.name.trim() : path.basename(p) || p).slice(0, 120);
        bookmarks.push({ name, path: p });
      }
      atomicWrite0600(bookmarksPath(), JSON.stringify({ updatedAt: Date.now(), bookmarks }));
      res.json({ success: true, bookmarks });
    } catch (e) { sendErr(res, e); }
  });

  // ── Multi-Server Hub / Saved Hosts Sync ───────────────────────────────
  function readHosts() {
    try {
      const raw = JSON.parse(fs.readFileSync(hostsPath(), 'utf8'));
      if (Array.isArray(raw)) return raw;
      if (raw && Array.isArray(raw.hosts)) return raw.hosts;
    } catch {}
    return [];
  }

  function validateHostUrl(rawUrl) {
    if (typeof rawUrl !== 'string' || !rawUrl.trim()) return null;
    try {
      const u = new URL(rawUrl.trim());
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
      if (u.username || u.password) return null;
      return u.origin + (u.pathname === '/' ? '' : u.pathname.replace(/\/+$/, ''));
    } catch { return null; }
  }

  app.get('/api/hosts', checkPin, (req, res) => {
    try {
      res.json({ success: true, hosts: readHosts() });
    } catch (e) { sendErr(res, e); }
  });

  app.post('/api/hosts', rateLimiter, checkPin, requireRole('operator', 'admin'), (req, res) => {
    try {
      const raw = req.body && req.body.hosts;
      if (!Array.isArray(raw)) return res.status(400).json({ error: 'hosts array is required' });
      if (raw.length > 100) return res.status(400).json({ error: 'too many saved hosts (max 100)' });
      const hosts = [];
      for (const h of raw) {
        if (!h || typeof h !== 'object') continue;
        const cleanUrl = validateHostUrl(h.url);
        if (!cleanUrl) return res.status(400).json({ error: `Invalid host URL: ${String(h.url || '').slice(0, 80)}` });
        const id = (typeof h.id === 'string' && /^[a-zA-Z0-9_-]{4,40}$/.test(h.id)) ? h.id : crypto.randomBytes(6).toString('hex');
        const name = (typeof h.name === 'string' && h.name.trim() ? h.name.trim() : new URL(cleanUrl).hostname).slice(0, 80);
        const tags = Array.isArray(h.tags) ? h.tags.filter(t => typeof t === 'string' && t.trim()).map(t => t.trim().slice(0, 32)).slice(0, 8) : [];
        const color = (typeof h.color === 'string' && /^[a-z0-9#-]{1,20}$/i.test(h.color)) ? h.color : '';
        hosts.push({ id, name, url: cleanUrl, tags, color, lastConnectedAt: Number(h.lastConnectedAt) || 0 });
      }
      atomicWrite0600(hostsPath(), JSON.stringify({ updatedAt: Date.now(), hosts }));
      res.json({ success: true, hosts });
    } catch (e) { sendErr(res, e); }
  });

  app.post('/api/hosts/ping', rateLimiter, checkPin, requireRole('operator', 'admin'), async (req, res) => {
    try {
      if (!allowFullFs) return res.status(403).json({ error: 'Server-side host ping requires ALLOW_FULL_FS=true' });
      const cleanUrl = validateHostUrl(req.body && req.body.url);
      if (!cleanUrl) return res.status(400).json({ error: 'Valid http(s) URL is required' });
      const u = new URL(cleanUrl);
      const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, '');
      if (host === 'localhost' || host === '0.0.0.0' || host === '::' || isBlockedTunnelIp(host, { allowLoopback: false })) {
        return res.status(400).json({ error: 'Host address is blocked' });
      }
      let pinnedAddr = null;
      let pinnedFamily = 4;
      try {
        const addrs = await dns.promises.lookup(host, { all: true });
        if (!Array.isArray(addrs) || addrs.length === 0) {
          return res.json({ success: true, online: false, latencyMs: 0, ms: 0 });
        }
        for (const a of addrs) {
          if (isBlockedTunnelIp(a.address, { allowLoopback: false })) {
            return res.status(400).json({ error: 'Host resolves to a blocked address' });
          }
        }
        pinnedAddr = addrs[0].address;
        pinnedFamily = addrs[0].family || (pinnedAddr.includes(':') ? 6 : 4);
      } catch {
        return res.json({ success: true, online: false, latencyMs: 0, ms: 0 });
      }
      const start = Date.now();
      const mod = u.protocol === 'https:' ? https : http;
      const defaultPort = u.protocol === 'https:' ? 443 : 80;
      const result = await new Promise(resolve => {
        const r = mod.request({
          hostname: host,
          port: u.port ? Number(u.port) : defaultPort,
          path: '/api/auth/required',
          method: 'GET',
          headers: { Host: u.host },
          timeout: 3000,
          lookup: (_hn, _opts, cb) => cb(null, pinnedAddr, pinnedFamily),
          servername: u.protocol === 'https:' ? host : undefined,
        }, resp => {
          resp.resume();
          resolve({ status: resp.statusCode || 0 });
        });
        r.on('timeout', () => { r.destroy(); resolve(null); });
        r.on('error', () => resolve(null));
        r.end();
      });
      const latencyMs = Date.now() - start;
      if (!result) return res.json({ success: true, online: false, latencyMs, ms: latencyMs });
      const online = result.status >= 200 && result.status < 400;
      return res.json({ success: true, online, status: result.status, latencyMs, ms: latencyMs });
    } catch (e) { sendErr(res, e); }
  });

  // ── Runtime Network & Origin Policy (Feature 2.3) ─────────────────────
  app.get('/api/policy', checkPin, (req, res) => {
    try {
      res.json({
        success: true,
        previewPorts: String(process.env.PREVIEW_PORTS || '').trim(),
        allowedOrigins: String(process.env.ALLOWED_ORIGINS || '').trim(),
      });
    } catch (e) { sendErr(res, e); }
  });

  app.post('/api/policy', authRateLimiter, checkPin, requireRole('admin'), (req, res) => {
    try {
      const body = req.body || {};
      let previewPorts = String(body.previewPorts ?? process.env.PREVIEW_PORTS ?? '').trim();
      let allowedOrigins = String(body.allowedOrigins ?? process.env.ALLOWED_ORIGINS ?? '').trim();

      if (previewPorts && previewPorts !== '*' && previewPorts.toLowerCase() !== 'all') {
        const parts = previewPorts.split(',').map(s => s.trim()).filter(Boolean);
        if (parts.length > 200) return res.status(400).json({ error: 'too many preview ports (max 200)' });
        const cleanPorts = [];
        for (const p of parts) {
          const n = Number(p);
          if (!Number.isInteger(n) || n < 1 || n > 65535) {
            return res.status(400).json({ error: `Invalid port "${p}" — ports must be 1–65535 or *` });
          }
          cleanPorts.push(String(n));
        }
        previewPorts = [...new Set(cleanPorts)].join(',');
      } else {
        previewPorts = '';
      }

      if (allowedOrigins) {
        const parts = allowedOrigins.split(',').map(s => s.trim().replace(/\/$/, '')).filter(Boolean);
        if (parts.length > 50) return res.status(400).json({ error: 'too many allowed origins (max 50)' });
        const cleanOrigins = [];
        for (const o of parts) {
          let u;
          try { u = new URL(o); } catch {
            return res.status(400).json({ error: `Invalid origin "${o}" — use full URL (e.g. https://box.example.com)` });
          }
          if (u.protocol !== 'http:' && u.protocol !== 'https:') {
            return res.status(400).json({ error: `Origin "${o}" must use http:// or https://` });
          }
          cleanOrigins.push(u.origin);
        }
        allowedOrigins = [...new Set(cleanOrigins)].join(',');
      }

      process.env.PREVIEW_PORTS = previewPorts;
      process.env.ALLOWED_ORIGINS = allowedOrigins;
      atomicWrite0600(policyPath(), JSON.stringify({ previewPorts, allowedOrigins, updatedAt: Date.now() }));
      logAudit('policy.updated', req, { previewPorts: previewPorts || '*', allowedOrigins: allowedOrigins || '(same-origin)' });

      res.json({ success: true, previewPorts, allowedOrigins });
    } catch (e) { sendErr(res, e); }
  });

  function flushAuditSync() {
    if (_saveAuditTimer) {
      clearTimeout(_saveAuditTimer);
      _saveAuditTimer = null;
    }
    try {
      if (auditEntries) atomicWrite0600(auditPath(), JSON.stringify(auditEntries));
    } catch {}
  }

  function dispose() {
    flushAuditSync();
  }

  return {
    logAudit,
    loadPolicy,
    ensureAuditLoaded,
    dispose,
  };
}

module.exports = { createAuditAndSyncService, csvSafeCell };
