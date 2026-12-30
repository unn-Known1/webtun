'use strict';

// Commercial license for paid WebTun (Pro / Team).
//
// Offline-first: the server checks an Ed25519 signature with node:crypto and
// stores DATA_DIR/license.json 0600 atomic (same pattern as .tunnels.json /
// .cmdhist.json). No call home per request, because servers sit behind
// tunnels and NAT. No new npm deps.
//
// Caps stay dormant until the owner sets WEBTUN_LICENSE_PUBLIC_KEY (i.e. the
// billing setup exists) — current installs keep current behavior, matching
// the 6 month grandfathering promise. Once configured, Free is limited and
// Pro/Team keys lift the limits. Loopback callers can always mint SSH keys
// (they already own the shell), but tunnel/device/history caps apply to
// everyone so the paywall is real.
//
// Key format: wt1.<base64url(payloadJSON)>.<base64url(signature)>
// Payload: { v:1, plan:'pro'|'team', seats:int, exp:ms, iat:ms }

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { atomicWriteFileSync } = require('./server/atomic-write');

const LICENSE_FILE = 'license.json';
const PENDING_FILE = 'pending-licenses.json';
const MACHINE_ID_FILE = '.machine-id';
const GRACE_MS = 7 * 24 * 3600 * 1000;

const FREE_TUNNELS = 2;
const FREE_DEVICES = 3;
const FREE_HISTORY = 200;
const PRO_DEVICES = 5;
const PRO_HISTORY = 1000;
const TEAM_HISTORY = 5000;
const TEAM_ADMINS_MAX = 10;

let _dir = null;
let _publicKey = '';
let _cache = null; // { key, payload } | null
let _machineId = '';
let _envPaths = [];
let _envSnapshot = new Map();
let _lastProcessEnvRaw = '';
let _syncing = false;

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64').replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
function b64urlDecode(s) {
  const b = String(s || '').replace(/-/g, '+').replace(/_/g, '/');
  return Buffer.from(b + '='.repeat((4 - (b.length % 4)) % 4), 'base64');
}

function normalizePublicKey(raw) {
  let s = String(raw || '').trim();
  if (!s) return '';
  if (/^WEBTUN_LICENSE_PUBLIC_KEY\s*=/.test(s)) {
    s = s.replace(/^WEBTUN_LICENSE_PUBLIC_KEY\s*=/, '').trim();
  }
  for (let i = 0; i < 2; i++) {
    if ((s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
        (s.startsWith("'") && s.endsWith("'") && s.length >= 2)) {
      if (s.startsWith('"')) {
        try { s = JSON.parse(s).trim(); } catch { s = s.slice(1, -1).trim(); }
      } else {
        s = s.slice(1, -1).trim();
      }
    }
  }
  s = s.replace(/\r\n?/g, '\n').replace(/\\+n/g, '\n').trim();
  const singleLinePem = s.match(/^-----BEGIN PUBLIC KEY-----\s*([A-Za-z0-9+/=\s]+)\s*-----END PUBLIC KEY-----$/);
  if (singleLinePem && !s.includes('\n')) {
    const b64 = singleLinePem[1].replace(/\s+/g, '');
    s = `-----BEGIN PUBLIC KEY-----\n${b64}\n-----END PUBLIC KEY-----`;
  } else if (/^[A-Za-z0-9+/]{32,}={0,2}$/.test(s)) {
    s = `-----BEGIN PUBLIC KEY-----\n${s}\n-----END PUBLIC KEY-----`;
  }
  return s;
}

function readPublicKey() {
  return normalizePublicKey(process.env.WEBTUN_LICENSE_PUBLIC_KEY || '');
}

function statEnvFile(filePath) {
  try {
    const st = fs.statSync(filePath);
    return { exists: true, mtimeMs: st.mtimeMs, size: st.size };
  } catch {
    return { exists: false, mtimeMs: 0, size: 0 };
  }
}

function parseEnvPublicKey(filePath) {
  try {
    const content = fs.readFileSync(filePath, 'utf8');
    let multi = null;
    let found = undefined;
    content.split(/\r?\n/).forEach(line => {
      if (multi) {
        const rightTrimmed = line.trimEnd();
        if (rightTrimmed.endsWith(multi.quote)) {
          multi.lines.push(rightTrimmed.slice(0, -1));
          if (multi.key === 'WEBTUN_LICENSE_PUBLIC_KEY') found = multi.lines.join('\n');
          multi = null;
        } else {
          multi.lines.push(line);
        }
        return;
      }
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith('#')) return;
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
      if (key === 'WEBTUN_LICENSE_PUBLIC_KEY') found = val;
    });
    return found;
  } catch {
    return undefined;
  }
}

function syncPublicKey() {
  if (_syncing) return;
  _syncing = true;
  try {
    let changedFiles = [];
    for (const p of _envPaths) {
      const cur = statEnvFile(p);
      const prev = _envSnapshot.get(p);
      if (!prev || cur.exists !== prev.exists || cur.mtimeMs !== prev.mtimeMs || cur.size !== prev.size) {
        _envSnapshot.set(p, cur);
        changedFiles.push(p);
      }
    }

    if (changedFiles.length) {
      let nextRaw;
      // Prefer the newly modified file(s) if they define WEBTUN_LICENSE_PUBLIC_KEY
      for (const p of changedFiles) {
        const v = parseEnvPublicKey(p);
        if (v !== undefined) { nextRaw = v; break; }
      }
      if (nextRaw === undefined) {
        for (const p of _envPaths) {
          const v = parseEnvPublicKey(p);
          if (v !== undefined && v !== '') { nextRaw = v; break; }
        }
      }
      if (nextRaw !== undefined) {
        process.env.WEBTUN_LICENSE_PUBLIC_KEY = nextRaw;
      }
    }

    const curEnvRaw = process.env.WEBTUN_LICENSE_PUBLIC_KEY || '';
    if (curEnvRaw !== _lastProcessEnvRaw || changedFiles.length) {
      _lastProcessEnvRaw = curEnvRaw;
      const nextPub = normalizePublicKey(curEnvRaw);
      if (nextPub !== _publicKey) {
        _publicKey = nextPub;
        loadLicense();
      }
    }
  } finally {
    _syncing = false;
  }
}

function readOsMachineUuid() {
  try {
    if (process.platform === 'linux') {
      for (const p of ['/etc/machine-id', '/var/lib/dbus/machine-id', '/sys/class/dmi/id/product_uuid']) {
        try {
          const val = fs.readFileSync(p, 'utf8').trim();
          if (val) return val;
        } catch {}
      }
    } else if (process.platform === 'darwin') {
      try {
        const out = execFileSync('ioreg', ['-rd1', '-c', 'IOPlatformExpertDevice'], { encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'] });
        const m = out.match(/"IOPlatformUUID"\s*=\s*"([^"]+)"/);
        if (m && m[1]) return m[1].trim();
      } catch {}
    } else if (process.platform === 'win32') {
      try {
        const out = execFileSync('reg', ['query', 'HKLM\\SOFTWARE\\Microsoft\\Cryptography', '/v', 'MachineGuid'], { encoding: 'utf8', timeout: 800, stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true });
        const m = out.match(/MachineGuid\s+REG_SZ\s+([^\r\n]+)/i);
        if (m && m[1]) return m[1].trim();
      } catch {}
    }
  } catch {}
  try {
    const macs = [];
    const ifaces = os.networkInterfaces();
    for (const name of Object.keys(ifaces).sort()) {
      for (const info of ifaces[name] || []) {
        if (info && !info.internal && info.mac && info.mac !== '00:00:00:00:00:00') macs.push(info.mac);
      }
    }
    return [os.hostname(), os.platform(), os.arch(), os.homedir(), ...new Set(macs).values()].join('|');
  } catch {
    return `${os.platform()}|${os.arch()}|fallback`;
  }
}

function isValidMachineId(id) {
  return typeof id === 'string' && /^wtm_[0-9a-f]{24,64}$/.test(id);
}

function readPersistedMachineId(idPath) {
  try {
    const raw = fs.readFileSync(idPath, 'utf8').trim();
    if (!raw) return { machineId: '', legacySalt: '' };
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw);
      if (parsed && isValidMachineId(parsed.machineId)) {
        return { machineId: parsed.machineId, legacySalt: '' };
      }
    }
    if (isValidMachineId(raw)) {
      return { machineId: raw, legacySalt: '' };
    }
    if (/^[0-9a-f]{32,64}$/i.test(raw)) {
      return { machineId: '', legacySalt: raw };
    }
  } catch {}
  return { machineId: '', legacySalt: '' };
}

function computeMachineId(dataDir) {
  if (dataDir) {
    const dirStr = String(dataDir);
    try { fs.mkdirSync(dirStr, { recursive: true, mode: 0o700 }); } catch {}
    const idPath = path.join(dirStr, MACHINE_ID_FILE);
    const saved = readPersistedMachineId(idPath);
    if (saved.machineId) return saved.machineId;

    const osId = readOsMachineUuid();
    const dirKey = path.resolve(dirStr);
    let machineId;
    if (saved.legacySalt) {
      // One-time seamless migration from legacy salt-only .machine-id files
      const legacyDigest = crypto.createHash('sha256')
        .update('webtun-machine-id-v1:')
        .update(osId)
        .update(':')
        .update(dirKey)
        .update(':')
        .update(saved.legacySalt)
        .digest('hex');
      machineId = 'wtm_' + legacyDigest.slice(0, 24);
    } else {
      const entropy = crypto.randomBytes(32).toString('hex');
      const digest = crypto.createHash('sha256')
        .update('webtun-machine-id-v2:')
        .update(osId)
        .update(':')
        .update(dirKey)
        .update(':')
        .update(entropy)
        .update(':')
        .update(String(process.pid))
        .digest('hex');
      machineId = 'wtm_' + digest.slice(0, 24);
    }
    try {
      atomicWriteFileSync(idPath, machineId + '\n', 0o600);
    } catch {}
    return machineId;
  }

  const osId = readOsMachineUuid();
  const entropy = crypto.randomBytes(16).toString('hex');
  const digest = crypto.createHash('sha256')
    .update('webtun-machine-id-v2:')
    .update(osId)
    .update(':')
    .update(entropy)
    .digest('hex');
  return 'wtm_' + digest.slice(0, 24);
}

function getMachineId() {
  if (_machineId) return _machineId;
  const computed = computeMachineId(_dir);
  if (_dir) _machineId = computed;
  return computed;
}

function initLicense(dataDir, options = {}) {
  _dir = dataDir;
  _machineId = typeof options.machineId === 'string' && options.machineId.trim()
    ? options.machineId.trim()
    : computeMachineId(dataDir);
  _envPaths = Array.isArray(options.envPaths) ? [...new Set(options.envPaths.filter(Boolean))] : [];
  _envSnapshot = new Map();
  for (const p of _envPaths) _envSnapshot.set(p, statEnvFile(p));
  _lastProcessEnvRaw = process.env.WEBTUN_LICENSE_PUBLIC_KEY || '';
  _publicKey = readPublicKey();
  _cache = null;
  loadLicense();
  return status();
}

function licensePath() { return path.join(_dir, LICENSE_FILE); }
function pendingPath() { return path.join(_dir, PENDING_FILE); }

function atomicWrite0600(file, text) {
  atomicWriteFileSync(file, text, 0o600);
}

// Verify a key string. Returns { ok, payload } or { ok:false, error }.
function verifyKey(key, opts) {
  if (!(opts && opts.skipSync)) syncPublicKey();
  if (typeof key !== 'string' || !key) return { ok: false, error: 'key required' };
  if (!_publicKey) return { ok: false, error: 'licensing not configured' };
  const parts = key.trim().split('.');
  if (parts.length !== 3 || parts[0] !== 'wt1') return { ok: false, error: 'bad key format' };
  let payload;
  try {
    payload = JSON.parse(b64urlDecode(parts[1]).toString('utf8'));
  } catch { return { ok: false, error: 'bad key payload' }; }
  if (!payload || payload.v !== 1) return { ok: false, error: 'unsupported key version' };
  if (payload.plan !== 'pro' && payload.plan !== 'team') return { ok: false, error: 'unknown plan' };
  if (!Number.isInteger(payload.exp) || !Number.isInteger(payload.iat)) return { ok: false, error: 'bad key dates' };
  const maxFutureIat = Date.now() + 24 * 3600 * 1000;
  if (payload.iat <= 0 || payload.iat > maxFutureIat || payload.exp <= payload.iat) {
    return { ok: false, error: 'invalid key date range' };
  }
  if (payload.seats !== undefined && (!Number.isInteger(payload.seats) || payload.seats < 1 || payload.seats > 1000)) {
    return { ok: false, error: 'invalid seat count' };
  }
  const requireMachine = process.env.WEBTUN_REQUIRE_MACHINE_ID === 'true' || process.env.WEBTUN_REQUIRE_MACHINE_ID === '1';
  if (payload.machineId !== undefined) {
    if (typeof payload.machineId !== 'string' || !payload.machineId.trim()) {
      return { ok: false, error: 'invalid key machineId' };
    }
    const localId = getMachineId();
    if (!localId || payload.machineId.trim() !== localId) {
      return { ok: false, error: 'license key is bound to a different machine' };
    }
  } else if (requireMachine) {
    return { ok: false, error: 'license key requires matching machineId' };
  }
  let sig;
  try { sig = b64urlDecode(parts[2]); } catch { return { ok: false, error: 'bad key signature' }; }
  let pubObj;
  try {
    pubObj = crypto.createPublicKey(_publicKey);
  } catch {
    return { ok: false, error: 'invalid WEBTUN_LICENSE_PUBLIC_KEY format' };
  }
  let ok = false;
  try {
    ok = crypto.verify(null, Buffer.from(parts[1], 'utf8'), pubObj, sig);
  } catch { ok = false; }
  if (!ok) return { ok: false, error: 'invalid signature' };
  return { ok: true, payload };
}

// Sign a payload with a PEM private key (billing webhook / mint script).
function signLicense(payload, privateKeyPem) {
  const body = b64urlEncode(Buffer.from(JSON.stringify(payload), 'utf8'));
  const sig = crypto.sign(null, Buffer.from(body, 'utf8'), privateKeyPem);
  return 'wt1.' + body + '.' + b64urlEncode(sig);
}

function loadLicense() {
  _cache = null;
  if (!_dir) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(licensePath(), 'utf8'));
    if (parsed && typeof parsed.key === 'string' && parsed.key) {
      const v = verifyKey(parsed.key, { skipSync: true });
      if (v.ok) { _cache = { key: parsed.key, payload: v.payload }; return _cache; }
      // Keep the bad/expired key on disk for messaging, but treat as free.
      _cache = { key: parsed.key, payload: null, error: v.error };
      return _cache;
    }
  } catch {}
  return null;
}

function saveLicenseKey(key) {
  const v = verifyKey(key);
  if (!v.ok) { const e = new Error(v.error); e.status = 400; throw e; }
  atomicWrite0600(licensePath(), JSON.stringify({ key: key.trim(), savedAt: Date.now() }));
  _cache = { key: key.trim(), payload: v.payload };
  return status();
}

function deleteLicense() {
  try { fs.unlinkSync(licensePath()); } catch {}
  _cache = null;
  return status();
}

function livePayload() {
  if (!_cache || !_cache.payload) return null;
  return _cache.payload;
}

// Current standing. Expired keys keep their plan through the grace window,
// then fall back to free (caps stay enforced once configured).
function status() {
  syncPublicKey();
  const configured = !!_publicKey;
  const machineId = getMachineId();
  const p = livePayload();
  const now = Date.now();
  if (!p) {
    return { configured, enforce: configured, plan: 'free', seats: 0, expiry: 0, grace: false, expired: !!(_cache && _cache.key), machineId, boundToMachine: false, limits: limitsFor('free', 0) };
  }
  const expired = now > p.exp;
  const inGrace = expired && (now - p.exp) <= GRACE_MS;
  const plan = (expired && !inGrace) ? 'free' : p.plan;
  return { configured, enforce: configured, plan, seats: p.seats || 0, expiry: p.exp, grace: inGrace, expired, machineId, boundToMachine: !!p.machineId, limits: limitsFor(plan, p.seats || 0) };
}

function planNow() { return status().plan; }

function limitsFor(plan, seats) {
  if (plan === 'team') {
    const admins = Math.max(1, Math.min(TEAM_ADMINS_MAX, Number.isInteger(seats) && seats > 0 ? seats : 3));
    return { tunnels: Infinity, devices: admins, historyMax: TEAM_HISTORY };
  }
  if (plan === 'pro') return { tunnels: Infinity, devices: PRO_DEVICES, historyMax: PRO_HISTORY };
  return { tunnels: FREE_TUNNELS, devices: FREE_DEVICES, historyMax: FREE_HISTORY };
}

// One-time claim tokens for Stripe checkout: webhook mints { claim, key },
// the success page claims it once. Stored 0600 like everything else.
function loadPending() {
  try {
    const parsed = JSON.parse(fs.readFileSync(pendingPath(), 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) return parsed;
  } catch {}
  return {};
}
function validClaim(claim) {
  return typeof claim === 'string' && /^(?:[0-9a-f]{32}|cs_(?:test|live)_[a-zA-Z0-9]{1,240}|renew_[0-9a-f]{16,64})$/.test(claim);
}
function storePending(claim, entry) {
  if (!validClaim(claim)) throw new Error('Invalid billing claim id');
  const all = loadPending();
  // The record (including a claimed tombstone) is also the idempotency journal.
  // Pending key + resource identity are persisted in ONE atomic write.
  if (Object.prototype.hasOwnProperty.call(all, claim)) return false;
  all[claim] = entry;
  const cutoff = Date.now() - 90 * 24 * 3600 * 1000;
  for (const k of Object.keys(all)) {
    if (!all[k] || all[k].createdAt < cutoff) delete all[k];
  }
  if (Object.keys(all).length > 5000) throw new Error('Billing journal is full; retry after maintenance');
  atomicWrite0600(pendingPath(), JSON.stringify(all));
  return true;
}
function claimPending(claim, apply) {
  if (!validClaim(claim)) return null;
  const all = loadPending();
  const entry = all[claim];
  if (!entry || !entry.key || entry.claimedAt) return null;
  // Activation must succeed before consuming a renewal. Retrying after a crash
  // reapplies the same entitlement, never mints a replacement.
  if (apply) apply(entry);
  all[claim] = { ...entry, key: undefined, claimedAt: Date.now() };
  atomicWrite0600(pendingPath(), JSON.stringify(all));
  return entry;
}

const BILLING_CUSTOMER_FILE = 'billing-customer.json';
function billingCustomerPath() { return path.join(_dir, BILLING_CUSTOMER_FILE); }
function getBillingCustomer() {
  if (!_dir) return '';
  try {
    const parsed = JSON.parse(fs.readFileSync(billingCustomerPath(), 'utf8'));
    if (parsed && typeof parsed.customer === 'string' && /^cus_[a-zA-Z0-9_]{1,240}$/.test(parsed.customer)) {
      return parsed.customer;
    }
  } catch {}
  return '';
}
function setBillingCustomer(customerId, email = '') {
  if (!_dir || typeof customerId !== 'string' || !/^cus_[a-zA-Z0-9_]{1,240}$/.test(customerId)) return false;
  atomicWrite0600(billingCustomerPath(), JSON.stringify({ customer: customerId, email: String(email || '').slice(0, 254), updatedAt: Date.now() }));
  return true;
}

module.exports = {
  initLicense,
  getMachineId,
  computeMachineId,
  loadLicense,
  saveLicenseKey,
  deleteLicense,
  verifyKey,
  signLicense,
  status,
  planNow,
  limitsFor,
  loadPending,
  storePending,
  claimPending,
  validClaim,
  getBillingCustomer,
  setBillingCustomer,
  FREE_TUNNELS,
  FREE_DEVICES,
  FREE_HISTORY,
  PRO_HISTORY,
  TEAM_HISTORY,
  TEAM_ADMINS_MAX,
  GRACE_MS,
};
