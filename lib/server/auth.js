'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { sendErr } = require('./errors');
const { atomicWriteFileSync, atomicWriteJsonSync } = require('./atomic-write');
const { createWebAuthnService } = require('../webauthn');
function createAuthService(options) {
  const { now: clockNow = Date.now, timers = globalThis } = options;
  const { setTimeout, clearTimeout, setInterval, clearInterval } = timers;
  const { app, pin, port: PORT, envPath: ENV_PATH, dataDir, authRateLimiter, licenseStatus, events } = options;
  let PIN = pin;
  const broadcastClientEvent = events.broadcast;
  const pushSessionRevoked = events.revoke;
  const closeInvalidSockets = events.invalidate;
  const auditEvent = typeof events.audit === 'function' ? events.audit : () => {};
  const licenseLib = { status: licenseStatus };
  const authDataDir = dataDir || (ENV_PATH ? path.dirname(ENV_PATH) : process.cwd());
  const webauthn = createWebAuthnService({ dataDir: authDataDir, now: clockNow });

  // ── Multi-User RBAC Store ────────────────────────────────────────────
  // Optional per-user accounts stored in DATA_DIR/.users.json (mode 0600).
  // When empty, WebTun stays 100% single-PIN compatible with role='admin'.
  const VALID_ROLES = new Set(['admin', 'operator', 'viewer']);
  const USERNAME_RE = /^[a-zA-Z0-9._-]{2,32}$/;
  const USER_MAX = 100;
  const usersFile = path.join(authDataDir, '.users.json');
  const users = new Map(); // id -> { id, username, role, pinHash, salt, createdAt, updatedAt }

  function hashUserPin(secret, saltHex) {
    return crypto.scryptSync(String(secret), String(saltHex), 32).toString('hex');
  }
  function verifyUserPin(user, secret) {
    if (!user || typeof secret !== 'string' || !secret || secret.length > MAX_AUTH_SECRET_LEN) return false;
    try {
      const derived = Buffer.from(hashUserPin(secret, user.salt), 'hex');
      const expected = Buffer.from(user.pinHash, 'hex');
      if (derived.length !== expected.length) return false;
      return crypto.timingSafeEqual(derived, expected);
    } catch { return false; }
  }
  function loadUsers() {
    users.clear();
    try {
      if (!fs.existsSync(usersFile)) return;
      const parsed = JSON.parse(fs.readFileSync(usersFile, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.users) ? parsed.users : []);
      for (const u of list) {
        if (!u || typeof u.id !== 'string' || typeof u.username !== 'string' || !VALID_ROLES.has(u.role)) continue;
        if (typeof u.pinHash !== 'string' || typeof u.salt !== 'string') continue;
        users.set(u.id, {
          id: u.id,
          username: u.username,
          role: u.role,
          pinHash: u.pinHash,
          salt: u.salt,
          createdAt: typeof u.createdAt === 'number' ? u.createdAt : clockNow(),
          updatedAt: typeof u.updatedAt === 'number' ? u.updatedAt : clockNow(),
        });
      }
    } catch {}
  }
  function saveUsers() {
    const arr = Array.from(users.values()).map(u => ({
      id: u.id, username: u.username, role: u.role,
      pinHash: u.pinHash, salt: u.salt, createdAt: u.createdAt, updatedAt: u.updatedAt,
    }));
    atomicWriteJsonSync(usersFile, { version: 1, users: arr }, 2, 0o600);
  }
  function findUserByUsername(name) {
    if (typeof name !== 'string') return null;
    const needle = name.trim().toLowerCase();
    if (!needle) return null;
    for (const u of users.values()) {
      if (u.username.toLowerCase() === needle) return u;
    }
    return null;
  }
  function countAdmins() {
    let n = 0;
    for (const u of users.values()) { if (u.role === 'admin') n++; }
    return n;
  }
  function publicUser(u) {
    return { id: u.id, username: u.username, role: u.role, createdAt: u.createdAt, updatedAt: u.updatedAt };
  }
  loadUsers();

  const MAX_AUTH_SECRET_LEN = 256;
  function constantTimeEqual(a, b) {
    if (typeof a !== 'string' || typeof b !== 'string') return false;
    if (a.length > MAX_AUTH_SECRET_LEN || b.length > MAX_AUTH_SECRET_LEN) return false;
    const bufA = Buffer.from(a);
    const bufB = Buffer.from(b);
    if (bufA.length === bufB.length) {
      return crypto.timingSafeEqual(bufA, bufB);
    }
    // Length mismatch: still do constant-time compare on padded buffers to avoid length leak
    const len = Math.max(bufA.length, bufB.length);
    const paddedA = Buffer.alloc(len, 0);
    const paddedB = Buffer.alloc(len, 0);
    bufA.copy(paddedA);
    bufB.copy(paddedB);
    // Always do timingSafeEqual then return false (constant-time failure)
    crypto.timingSafeEqual(paddedA, paddedB);
    return false;
  }

  // ── Auth ──────────────────────────────────────────────────────────────
  // Login sessions: revocable per-device tokens. A new session starts ACTIVE
  // only when no other active session exists (bootstrap); otherwise it starts
  // PENDING and can do nothing until a different active session approves it —
  // even with the correct PIN. The raw PIN is still accepted for back-compat
  // (local CLI/curl), but remote raw-PIN callers are gated the same way.
  // token (64-hex) -> { ip, device, createdAt, lastSeen, status, expiresAt, timer }
  const authSessions = new Map();
  const SESSION_IDLE_MS = 30 * 24 * 3600 * 1000; // expire after 30d idle
  const SESSION_MAX = 100;
  const SESSION_PENDING_MS = 5 * 60 * 1000; // pending approvals lapse after 5min (deny by default)
  const SESSION_PENDING_MAX = 5;

  // ── Remembered Safe Devices (Persistent Trusted Browsers) ────────────
  // deviceId -> { tokenHash, uaHash, device, ip, createdAt, lastSeen }
  // Stored in DATA_DIR/.trusted-devices.json with mode 0600.
  // When a user checks "Remember this browser once" on login, a 64-hex safe token
  // is minted; only its sha256 hash is stored on disk. Distinct browsers are each
  // remembered without duplicating the same browser, and each safe token is
  // consumed after 1 automatic PIN-less resume.
  const trustedDevicesFile = path.join(dataDir || (ENV_PATH ? path.dirname(ENV_PATH) : process.cwd()), '.trusted-devices.json');
  const SAFE_DEVICE_TTL_MS = 90 * 24 * 3600 * 1000; // 90 days
  const SAFE_DEVICE_MAX = 50;
  const trustedDevices = new Map();

  function hashSafeToken(token) {
    return crypto.createHash('sha256').update(String(token)).digest('hex');
  }

  function loadTrustedDevices() {
    try {
      if (fs.existsSync(trustedDevicesFile)) {
        const raw = fs.readFileSync(trustedDevicesFile, 'utf8');
        const parsed = JSON.parse(raw);
        if (parsed && typeof parsed === 'object') {
          const now = clockNow();
          for (const [id, dev] of Object.entries(parsed)) {
            if (dev && typeof dev === 'object' && typeof dev.tokenHash === 'string' && (now - (dev.lastSeen || 0) <= SAFE_DEVICE_TTL_MS)) {
              trustedDevices.set(id, {
                tokenHash: dev.tokenHash,
                uaHash: typeof dev.uaHash === 'string' ? dev.uaHash : '',
                device: typeof dev.device === 'string' ? dev.device.slice(0, 80) : 'Browser',
                ip: typeof dev.ip === 'string' ? dev.ip.slice(0, 64) : '',
                userId: typeof dev.userId === 'string' ? dev.userId : 'owner',
                username: typeof dev.username === 'string' ? dev.username : 'owner',
                role: VALID_ROLES.has(dev.role) ? dev.role : 'admin',
                createdAt: typeof dev.createdAt === 'number' ? dev.createdAt : now,
                lastSeen: typeof dev.lastSeen === 'number' ? dev.lastSeen : now,
              });
            }
          }
          pruneTrustedDevices(now);
        }
      }
    } catch {}
  }
  loadTrustedDevices();

  function saveTrustedDevices() {
    try {
      const obj = {};
      for (const [id, dev] of trustedDevices) {
        obj[id] = {
          tokenHash: dev.tokenHash,
          uaHash: dev.uaHash || '',
          device: dev.device,
          ip: dev.ip,
          userId: dev.userId || 'owner',
          username: dev.username || 'owner',
          role: dev.role || 'admin',
          createdAt: dev.createdAt,
          lastSeen: dev.lastSeen,
        };
      }
      atomicWriteJsonSync(trustedDevicesFile, obj, 2, 0o600);
    } catch {}
  }

  function pruneTrustedDevices(now) {
    let changed = false;
    for (const [id, dev] of trustedDevices) {
      if (!dev || (now - (dev.lastSeen || 0) > SAFE_DEVICE_TTL_MS)) {
        trustedDevices.delete(id);
        changed = true;
      }
    }
    while (trustedDevices.size > SAFE_DEVICE_MAX) {
      let oldestId = null, oldestTime = Infinity;
      for (const [id, dev] of trustedDevices) {
        if (dev.lastSeen < oldestTime) {
          oldestTime = dev.lastSeen;
          oldestId = id;
        }
      }
      if (oldestId) {
        trustedDevices.delete(oldestId);
        changed = true;
      } else break;
    }
    if (changed) saveTrustedDevices();
  }

  function registerSafeDevice(req, deviceId, deviceHint, userInfo, overrideIp, overrideUaHash) {
    const id = (typeof deviceId === 'string' && /^[0-9a-zA-Z_-]{8,64}$/.test(deviceId))
      ? deviceId
      : crypto.randomBytes(16).toString('hex');
    const safeToken = crypto.randomBytes(32).toString('hex');
    const now = clockNow();
    pruneTrustedDevices(now);
    const rawUa = (req && req.headers && typeof req.headers['user-agent'] === 'string')
      ? req.headers['user-agent'].trim().slice(0, 512)
      : '';
    const uaHash = typeof overrideUaHash === 'string'
      ? overrideUaHash
      : (rawUa ? hashSafeToken(rawUa) : '');
    const devLabel = parseDevice(rawUa, deviceHint);
    const ip = typeof overrideIp === 'string' ? overrideIp.slice(0, 64) : clientIp(req);
    const userId = (userInfo && userInfo.userId) || 'owner';
    // Never save the same browser twice: if this user+IP+browser signature is already
    // stored under another deviceId (e.g. storage cleared), replace the duplicate entry
    // while keeping other distinct browsers intact.
    const normIp = v => String(v || '').replace(/^::ffff:/i, '');
    const ipNorm = normIp(ip);
    for (const [existingId, existing] of Array.from(trustedDevices)) {
      if (existingId === id) continue;
      if (!existing || existing.userId !== userId || normIp(existing.ip) !== ipNorm) continue;
      if (existing.device !== devLabel) continue;
      const sameUa = (!uaHash || !existing.uaHash) ? true : (existing.uaHash === uaHash);
      if (sameUa) trustedDevices.delete(existingId);
    }
    trustedDevices.set(id, {
      tokenHash: hashSafeToken(safeToken),
      uaHash,
      device: devLabel,
      ip,
      userId,
      username: (userInfo && userInfo.username) || 'owner',
      role: (userInfo && VALID_ROLES.has(userInfo.role)) ? userInfo.role : 'admin',
      createdAt: now,
      lastSeen: now,
    });
    saveTrustedDevices();
    return { deviceId: id, safeToken };
  }

  const authSessionSweep = setInterval(() => {
    const _now = clockNow();
    for (const [_t, _s] of authSessions) {
      if (_s.status === 'pending' && _now > (_s.expiresAt || 0)) { clearSessionTimer(_s); authSessions.delete(_t); continue; }
      if (_now - (_s.lastSeen || 0) > SESSION_IDLE_MS) { clearSessionTimer(_s); authSessions.delete(_t); }
    }
    try { pruneTrustedDevices(_now); } catch {}
  }, 60000);
  // Maintenance timers must not keep the process alive on their own — the HTTP
  // listener is what should own the lifecycle.
  if (authSessionSweep.unref) authSessionSweep.unref();
  // Short-lived single-purpose tokens for file-preview subresources, so the live
  // session secret never lands in frame-readable preview DOM.
  // token (64-hex) -> { dir (absolute base dir), exp }. Accepted ONLY by
  // GET /api/files/image, and ONLY for paths contained in dir. A stolen preview
  // token discloses at most that directory's files via the image endpoint —
  // never the session, shell, or any other API.
  const previewFileTokens = new Map();
  const PREVIEW_FILE_TOKEN_TTL_MS = 10 * 60 * 1000;
  const PREVIEW_FILE_TOKEN_MAX = 200;
  function prunePreviewFileTokens(now) {
    for (const [t, r] of previewFileTokens) {
      if (!r || r.exp <= now) { try { previewFileTokens.delete(t); } catch {} }
    }
  }
  function mintPreviewFileToken(dir) {
    const now = clockNow();
    prunePreviewFileTokens(now);
    while (previewFileTokens.size >= PREVIEW_FILE_TOKEN_MAX) {
      const oldest = previewFileTokens.keys().next().value;
      if (oldest === undefined) break;
      try { previewFileTokens.delete(oldest); } catch { break; }
    }
    const t = crypto.randomBytes(32).toString('hex');
    previewFileTokens.set(t, { dir, exp: now + PREVIEW_FILE_TOKEN_TTL_MS });
    return t;
  }
  // Expired tokens lingered until the next mint; sweep periodically instead.
  const previewFileTokenSweep = setInterval(() => {
    try { prunePreviewFileTokens(clockNow()); } catch {}
  }, 60000);
  if (previewFileTokenSweep.unref) previewFileTokenSweep.unref();
  function clearSessionTimer(s) { try { if (s && s.timer) clearTimeout(s.timer); } catch {} if (s) s.timer = null; }
  // Arm the deny-by-default expiry for a pending session. Shared by first-issue
  // and by the bootstrap demotion path (see /api/auth) so both behave identically.
  function armPendingTimer(token, s) {
    s.status = 'pending';
    s.expiresAt = clockNow() + SESSION_PENDING_MS;
    clearSessionTimer(s);
    s.timer = setTimeout(() => {
      // Deny by default: lapse the request and tell remaining clients
      if (authSessions.get(token) === s) {
        authSessions.delete(token);
        broadcastClientEvent({ event: 'sessions-changed' });
      }
    }, SESSION_PENDING_MS);
  }
  function countActiveSessions(exceptToken) {
    let n = 0;
    for (const [t, s] of authSessions) {
      if (s && s.status === 'active' && t !== exceptToken) n++;
    }
    return n;
  }
  function countPendingSessions() {
    let n = 0;
    for (const [, s] of authSessions) { if (s && s.status === 'pending') n++; }
    return n;
  }

  function parseDevice(ua, hint) {
    if (hint && typeof hint === 'string' && hint.trim()) return hint.trim().slice(0, 80);
    ua = ua || '';
    const mobileMatch = /WebTunMobile(?:\/[\d.]+)?\s*\((iOS|Android)\)/i.exec(ua);
    if (mobileMatch) {
      return `WebTun App · ${/ios/i.test(mobileMatch[1]) ? 'iOS' : 'Android'}`;
    }
    let os = 'Unknown OS';
    if (/windows/i.test(ua)) os = 'Windows';
    else if (/android/i.test(ua)) os = 'Android';
    else if (/iphone|ipad/i.test(ua)) os = 'iOS';
    else if (/mac os/i.test(ua)) os = 'macOS';
    else if (/linux/i.test(ua)) os = 'Linux';
    let br = '';
    if (/edg\//i.test(ua)) br = 'Edge';
    else if (/chrome\//i.test(ua)) br = 'Chrome';
    else if (/firefox\//i.test(ua)) br = 'Firefox';
    else if (/safari/i.test(ua) && !/chrome/i.test(ua)) br = 'Safari';
    return br ? `${br} · ${os}` : os;
  }
  // Real client IP for DISPLAY and audit logging. Only honors forwarding
  // headers when TRUST_PROXY=true AND the direct socket peer is loopback.
  function clientIp(req) {
    try {
      const sockAddr = String((req && req.socket && req.socket.remoteAddress) || '').toLowerCase();
      const peerIsLoopback = sockAddr === '127.0.0.1' || sockAddr === '::1' || sockAddr === '::ffff:127.0.0.1';
      if (process.env.TRUST_PROXY === 'true' && peerIsLoopback) {
        const h = (req && req.headers) || {};
        const cf = h['cf-connecting-ip'];
        if (typeof cf === 'string' && cf.trim()) return cf.trim().slice(0, 64);
        const xff = h['x-forwarded-for'];
        if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim().slice(0, 64);
      }
      return (req && (req.ip || (req.socket && req.socket.remoteAddress))) || '';
    } catch { return ''; }
  }
  // Demote an over-granted bootstrap session to pending: it stays alive but
  // powerless until an existing active session approves it. Tolerates an unknown
  // token (nothing to demote) rather than throwing.
  function demoteToPending(token, s) {
    const target = s || authSessions.get(token);
    if (!target) return null;
    armPendingTimer(token, target);
    return authSessions.get(token);
  }

  function issueSession(req, deviceHint, status, deviceId, remember, userInfo) {
    const token = crypto.randomBytes(32).toString('hex');
    const sessionId = crypto.randomBytes(16).toString('hex');
    const now = clockNow();
    const u = userInfo || {};
    const rawUa = (req && req.headers && typeof req.headers['user-agent'] === 'string')
      ? req.headers['user-agent'].trim().slice(0, 512)
      : '';
    const s = {
      sessionId,
      ip: clientIp(req),
      device: parseDevice(rawUa, deviceHint),
      uaHash: rawUa ? hashSafeToken(rawUa) : '',
      createdAt: now, lastSeen: now,
      status: status || 'active',
      expiresAt: 0, timer: null,
      deviceId: (typeof deviceId === 'string' && /^[0-9a-zA-Z_-]{8,64}$/.test(deviceId)) ? deviceId : null,
      remember: !!remember,
      safeToken: null,
      userId: typeof u.userId === 'string' ? u.userId : 'owner',
      username: typeof u.username === 'string' ? u.username : 'owner',
      role: VALID_ROLES.has(u.role) ? u.role : 'admin',
    };
    authSessions.set(token, s);
    if (s.status === 'pending') armPendingTimer(token, s);
    while (authSessions.size > SESSION_MAX) {
      const oldest = authSessions.keys().next().value;
      if (oldest === undefined) break;
      const _o = authSessions.get(oldest);
      clearSessionTimer(_o);
      authSessions.delete(oldest);
    }
    return token;
  }
  function findSessionEntryByIdOrToken(id) {
    if (typeof id !== 'string') return null;
    if (/^[0-9a-f]{64}$/.test(id)) {
      const s = authSessions.get(id);
      return s ? { token: id, session: s } : null;
    }
    if (/^[0-9a-f]{32}$/.test(id)) {
      for (const [token, s] of authSessions) {
        if (s && s.sessionId === id) return { token, session: s };
      }
    }
    return null;
  }
  function getSession(token) {
    if (typeof token !== 'string' || !token) return null;
    const s = authSessions.get(token);
    if (!s) return null;
    if (clockNow() - (s.lastSeen || 0) > SESSION_IDLE_MS) { authSessions.delete(token); return null; }
    s.lastSeen = clockNow();
    return s;
  }

  // Remote callers presenting the raw PIN (no session) are trusted only on
  // loopback or when nobody else is signed in — otherwise they must sign in
  // through /api/auth and wait for approval like everyone else.
  function rawPinAllowed(req) {
    try {
      if (isLoopbackReq(req)) return true;
      return countActiveSessions() === 0;
    } catch { return false; }
  }
  function getSessionRole(req) {
    if (!PIN && users.size === 0) return 'admin';
    if (req && req.authSession && VALID_ROLES.has(req.authSession.role)) return req.authSession.role;
    // In multi-user mode, legacy raw-PIN callers default to least privilege
    // unless ALLOW_RAW_PIN_ADMIN=true is explicitly set.
    if (users.size > 0 && process.env.ALLOW_RAW_PIN_ADMIN !== 'true') return 'viewer';
    return 'admin';
  }
  function requireRole(...roles) {
    const allowed = new Set(roles);
    return (req, res, next) => {
      if (!PIN && users.size === 0) return next();
      const role = getSessionRole(req);
      if (allowed.has(role)) return next();
      return res.status(403).json({
        error: 'Insufficient permissions for this action',
        role,
        requiredRoles: roles,
      });
    };
  }
  function isViewerReq(req) {
    return getSessionRole(req) === 'viewer';
  }

  function checkPin(req, res, next) {
    if (!PIN && users.size === 0) return next();
    // Single-purpose preview-file tokens (set by checkPreviewFileToken on the
    // image route only) already proved dir-scoped read authority — no session needed.
    if (req.previewFileToken) return next();
    // Validate token is string to prevent array injection (?token=a&token=b)
    const raw = req.headers['x-pin-token'] || req.query.token;
    const token = typeof raw === 'string' ? raw.trim() : '';
    // Note: query token kept for backward compat (WS needs ?token=) but header preferred; query may leak to logs.
    if (!token) return res.status(401).json({ error: 'Unauthorized' });
    if (PIN && constantTimeEqual(token, PIN)) {
      if (!rawPinAllowed(req)) {
        return res.status(403).json({ error: 'Approval required — sign in from the app so an existing session can approve this device', approvalRequired: true });
      }
      req.authToken = token; req.authSession = null; return next();
    } // legacy raw-PIN
    const s = getSession(token);
    if (!s) return res.status(401).json({ error: 'Unauthorized' });
    req.authToken = token; req.authSession = s;
    if (s.status === 'pending') {
      // Pending sessions can do nothing except check their own status (and
      // cancel themselves) until a different active session approves them.
      const normPath = String(req.path || '').replace(/\/+$/, '') || '/';
      if (normPath === '/api/auth/me') return next();
      if (req.method === 'DELETE' && (
        normPath === '/api/auth/sessions/' + token ||
        normPath === '/api/auth/sessions/' + s.sessionId ||
        normPath === '/api/auth/sessions/self'
      )) return next();
      return res.status(403).json({ error: 'Session awaiting approval from another device', pending: true });
    }
    return next();
  }

  // Loopback detection for privileged first-run actions (no XFF involved).
  // Critical subtlety: behind cloudflared/a reverse proxy every connection's
  // socket is loopback, so proxy headers disqualify "local". An attacker can
  // add X-Forwarded-For but can never strip the CF-Ray Cloudflare adds —
  // and erring toward "remote" only ever denies, never grants.
  // Shared by the HTTP and WebSocket paths so the two can never disagree: the WS
  // handshake has a socket and headers but no Express request, and used to fake
  // one (which is exactly how the two gates drift apart).
  function isLoopbackSocket(socket, headers) {
    const h = headers || {};
    if (h['cf-ray'] || h['cf-connecting-ip'] || h['cf-ipcountry'] || h['cf-visitor'] || h['x-forwarded-for'] || h['forwarded']) return false;
    const ip = String((socket && socket.remoteAddress) || '').toLowerCase();
    return ip === '127.0.0.1' || ip === '::1' || ip === '::ffff:127.0.0.1';
  }
  function isLoopbackReq(req) {
    if (!req) return false;
    // Prefer the socket address (what the kernel says) over a proxy-derived
    // req.ip; forwarded headers are already rejected above.
    const sock = req.socket || { remoteAddress: req.ip };
    return isLoopbackSocket(sock, req.headers);
  }
  // Destructive endpoints stay disabled until the owner enables PIN protection.
  // (With PIN empty, checkPin is a pass-through — this closes that hole.)
  function requirePinSet(req, res, next) {
    if (!PIN && users.size === 0) return res.status(403).json({ error: 'Enable PIN protection first (Settings → Security)' });
    next();
  }

  function peekSession(token) {
    const s = authSessions.get(token);
    if (!s) return null;
    if (clockNow() - (s.lastSeen || 0) > SESSION_IDLE_MS) { authSessions.delete(token); return null; }
    return s;
  }
  // Is this socket's credential still good? Raw-PIN sockets (legacy) are valid
  // only while the PIN is unchanged and rawPinAllowed permits the caller;
  // session sockets must still be active.
  function wsTokenValid(token, req) {
    if (!PIN && users.size === 0) return true;
    if (typeof token !== 'string' || !token) return false;
    if (PIN && constantTimeEqual(token, PIN)) {
      return req ? rawPinAllowed(req) : (countActiveSessions() === 0);
    }
    const s = peekSession(token);
    return !!(s && s.status === 'active');
  }
  function wsRoleAllowed(token, req) {
    if (!PIN && users.size === 0) return true;
    if (typeof token !== 'string' || !token) return false;
    if (PIN && constantTimeEqual(token, PIN)) {
      if (req ? !rawPinAllowed(req) : countActiveSessions() > 0) return false;
      return !(users.size > 0 && process.env.ALLOW_RAW_PIN_ADMIN !== 'true');
    }
    const s = peekSession(token);
    return !!(s && s.status === 'active' && s.role !== 'viewer');
  }
  function isKnownAuthToken(token) {
    if (typeof token !== 'string' || !token) return false;
    if (PIN && constantTimeEqual(token, PIN)) return true;
    const s = peekSession(token);
    return !!(s && s.status === 'active');
  }
  app.get('/api/auth/required', (req, res) => {
    res.json({ required: !!PIN || users.size > 0, multiUser: users.size > 0 });
  });

  // Version is authed (no free recon for targeted exploits); /api/auth/required
  // stays public for the unlock flow. The About fetch sends the token header.
  app.get('/api/version', checkPin, (req, res) => {
    res.json({ version: require('../../package.json').version, port: PORT });
  });

  function verifySafeDeviceForUser(deviceId, safeToken, userInfo) {
    if (typeof safeToken !== 'string' || !/^[0-9a-f]{64}$/.test(safeToken) ||
        typeof deviceId !== 'string' || !/^[0-9a-zA-Z_-]{8,64}$/.test(deviceId)) {
      return null;
    }
    const dev = trustedDevices.get(deviceId);
    if (!dev) return null;
    const tokenHash = hashSafeToken(safeToken);
    if (!constantTimeEqual(tokenHash, dev.tokenHash)) return null;
    const now = clockNow();
    if (now - (dev.lastSeen || 0) > SAFE_DEVICE_TTL_MS) {
      trustedDevices.delete(deviceId);
      saveTrustedDevices();
      return null;
    }
    const reqUserId = (userInfo && userInfo.userId) || 'owner';
    const devUserId = dev.userId || 'owner';
    if (devUserId !== reqUserId) return null;
    return dev;
  }

  app.post('/api/auth', authRateLimiter, (req, res) => {
    const { pin, username, device, deviceId, remember, safeToken } = req.body || {};
    if (!PIN && users.size === 0) return res.json({ success: true, token: 'open', role: 'admin', username: 'owner' });

    let matchedUser = null;
    const cleanUsername = typeof username === 'string' ? username.trim() : '';
    if (cleanUsername) {
      const u = findUserByUsername(cleanUsername);
      if (u && verifyUserPin(u, pin)) {
        matchedUser = { userId: u.id, username: u.username, role: u.role };
      } else if (cleanUsername.toLowerCase() === 'owner' && PIN && pin && constantTimeEqual(pin, PIN)) {
        matchedUser = { userId: 'owner', username: 'owner', role: 'admin' };
      }
    } else if (PIN && pin && constantTimeEqual(pin, PIN)) {
      matchedUser = { userId: 'owner', username: 'owner', role: 'admin' };
    }

    if (matchedUser) {
      // Bootstrap: nobody signed in → active immediately. Otherwise the new
      // session pends until a different active session approves it.
      if (countActiveSessions() === 0) {
        let safeCreds = null;
        if (remember) {
          safeCreds = registerSafeDevice(req, deviceId, device, matchedUser);
        } else if (deviceId && trustedDevices.has(deviceId)) {
          trustedDevices.delete(deviceId);
          saveTrustedDevices();
        }
        const effectiveDeviceId = safeCreds ? safeCreds.deviceId : (typeof deviceId === 'string' ? deviceId : null);
        const token = issueSession(req, device, 'active', effectiveDeviceId, remember, matchedUser);
        let s = authSessions.get(token);
        if (s && countActiveSessions(token) !== 0) {
          s = demoteToPending(token, s);
          if (safeCreds) {
            trustedDevices.delete(safeCreds.deviceId);
            saveTrustedDevices();
          }
          broadcastClientEvent({ event: 'session-pending', id: s.sessionId, ip: s.ip, device: s.device, username: s.username, role: s.role, at: s.createdAt, expiresAt: s.expiresAt });
          try { auditEvent('auth.login.pending', req, { device: s.device, username: s.username, role: s.role }); } catch {}
          return res.json({ success: true, pending: true, token, expiresAt: s.expiresAt, role: s.role, username: s.username });
        }
        if (s) {
          broadcastClientEvent({ event: 'new-login', ip: s.ip, device: s.device, username: s.username, role: s.role, at: s.createdAt });
          try { auditEvent('auth.login', req, { device: s.device, username: s.username, role: s.role }); } catch {}
        }
        const out = { success: true, token, role: matchedUser.role, username: matchedUser.username };
        if (safeCreds) {
          out.safeToken = safeCreds.safeToken;
          out.deviceId = safeCreds.deviceId;
        }
        return res.json(out);
      }
      // Same trusted browser/device presenting a valid cryptographic safeToken
      // unlocks immediately without waiting for approval from another device.
      const trustedDev = verifySafeDeviceForUser(deviceId, safeToken, matchedUser);
      if (trustedDev) {
        try {
          const _lic = licenseLib.status();
          if (_lic.enforce && !isLoopbackReq(req) && countActiveSessions() >= _lic.limits.devices) {
            return res.status(402).json({ error: `Plan allows ${_lic.limits.devices} active devices — upgrade for more`, upgrade: true });
          }
        } catch { return res.status(503).json({ error: 'License check unavailable' }); }
        let rotatedCreds = null;
        if (!remember) {
          trustedDevices.delete(deviceId);
          saveTrustedDevices();
        } else {
          rotatedCreds = registerSafeDevice(req, deviceId, device || trustedDev.device, matchedUser);
        }
        const token = issueSession(req, device || trustedDev.device, 'active', deviceId, remember, matchedUser);
        const s = authSessions.get(token);
        if (s) {
          broadcastClientEvent({ event: 'new-login', ip: s.ip, device: s.device, username: s.username, role: s.role, at: s.createdAt, sameDevice: true });
          try { auditEvent('auth.login', req, { device: s.device, username: s.username, role: s.role, sameDevice: true }); } catch {}
        }
        const out = { success: true, token, role: matchedUser.role, username: matchedUser.username, deviceId: rotatedCreds ? rotatedCreds.deviceId : deviceId };
        if (rotatedCreds) out.safeToken = rotatedCreds.safeToken;
        return res.json(out);
      }
      if (countPendingSessions() >= SESSION_PENDING_MAX) {
        return res.status(429).json({ error: 'Too many pending approvals — ask an existing session to review them' });
      }
      if (!remember && deviceId && trustedDevices.has(deviceId)) {
        trustedDevices.delete(deviceId);
        saveTrustedDevices();
      }
      const pendingDeviceId = (typeof deviceId === 'string' && /^[0-9a-zA-Z_-]{8,64}$/.test(deviceId))
        ? deviceId
        : (remember ? crypto.randomBytes(16).toString('hex') : deviceId);
      const token = issueSession(req, device, 'pending', pendingDeviceId, remember, matchedUser);
      const s = authSessions.get(token);
      if (s) {
        broadcastClientEvent({ event: 'session-pending', id: s.sessionId, ip: s.ip, device: s.device, username: s.username, role: s.role, at: s.createdAt, expiresAt: s.expiresAt });
        try { auditEvent('auth.login.pending', req, { device: s.device, username: s.username, role: s.role }); } catch {}
      }
      return res.json({ success: true, pending: true, token, expiresAt: s ? s.expiresAt : 0, role: matchedUser.role, username: matchedUser.username });
    }
    try { auditEvent('auth.login.failed', req, { device: parseDevice(req.headers && req.headers['user-agent'], device), username: cleanUsername || undefined }); } catch {}
    res.status(401).json({ error: 'Unauthorized' });
  });

  // Resume a remembered safe device without re-entering PIN.
  app.post('/api/auth/resume', authRateLimiter, (req, res) => {
    if (!PIN && users.size === 0) return res.json({ success: true, token: 'open', role: 'admin', username: 'owner' });
    const { safeToken, deviceId, device } = req.body || {};
    if (typeof safeToken !== 'string' || !/^[0-9a-f]{64}$/.test(safeToken) ||
        typeof deviceId !== 'string' || !/^[0-9a-zA-Z_-]{8,64}$/.test(deviceId)) {
      return res.status(401).json({ error: 'Invalid device credentials', safeInvalid: true });
    }
    const dev = trustedDevices.get(deviceId);
    if (!dev) {
      return res.status(401).json({ error: 'Device not recognized', safeInvalid: true });
    }
    const tokenHash = hashSafeToken(safeToken);
    if (!constantTimeEqual(tokenHash, dev.tokenHash)) {
      try { auditEvent('auth.safe.failed', req, { deviceId }); } catch {}
      return res.status(401).json({ error: 'Invalid device credentials', safeInvalid: true });
    }
    const now = clockNow();
    if (now - (dev.lastSeen || 0) > SAFE_DEVICE_TTL_MS) {
      trustedDevices.delete(deviceId);
      saveTrustedDevices();
      return res.status(401).json({ error: 'Device trust expired', safeInvalid: true });
    }
    // Resolve live user role (and reject if a bound named user was deleted)
    let userInfo = { userId: 'owner', username: 'owner', role: 'admin' };
    if (dev.userId && dev.userId !== 'owner') {
      const liveUser = users.get(dev.userId);
      if (!liveUser) {
        trustedDevices.delete(deviceId);
        saveTrustedDevices();
        return res.status(401).json({ error: 'Account removed', safeInvalid: true });
      }
      userInfo = { userId: liveUser.id, username: liveUser.username, role: liveUser.role };
    }
    try {
      const _lic = licenseLib.status();
      if (_lic.enforce && !isLoopbackReq(req) && countActiveSessions() >= _lic.limits.devices) {
        return res.status(402).json({ error: `Plan allows ${_lic.limits.devices} active devices — upgrade for more`, upgrade: true });
      }
    } catch { return res.status(503).json({ error: 'License check unavailable' }); }
    const resumedDeviceLabel = (device && typeof device === 'string')
      ? parseDevice(req.headers && req.headers['user-agent'], device)
      : dev.device;
    // Consume the one-time safe browser credential immediately on resume.
    trustedDevices.delete(deviceId);
    saveTrustedDevices();

    const token = issueSession(req, resumedDeviceLabel, 'active', deviceId, false, userInfo);
    const s = authSessions.get(token);
    if (s) {
      broadcastClientEvent({ event: 'new-login', ip: s.ip, device: s.device, username: s.username, role: s.role, at: s.createdAt, safeResume: true });
      try { auditEvent('auth.safe.resume', req, { device: s.device, deviceId, username: s.username, role: s.role, oneTime: true }); } catch {}
    }
    return res.json({ success: true, token, deviceId, safe: true, oneTime: true, role: userInfo.role, username: userInfo.username });
  });

  // Lock the current session: ends the active bearer token server-side so
  // unlocking on the same device doesn't get trapped behind its own orphaned
  // session, while preserving safe-device trust for immediate re-entry.
  app.post('/api/auth/lock', checkPin, (req, res) => {
    if (!PIN && users.size === 0) return res.json({ success: true });
    const tok = req.authToken;
    if (tok && authSessions.has(tok)) {
      const s = authSessions.get(tok);
      clearSessionTimer(s);
      authSessions.delete(tok);
      pushSessionRevoked(tok);
      broadcastClientEvent({ event: 'sessions-changed' });
      try { auditEvent('auth.lock', req, { device: s && s.device, username: s && s.username }); } catch {}
    }
    return res.json({ success: true });
  });

  // ── WebAuthn / Passkey Routes ────────────────────────────────────────
  app.get('/api/auth/webauthn/status', (req, res) => {
    const { rpId } = webauthn.resolveRequestOrigin(req);
    const valid = !!rpId && webauthn.isValidRpId(rpId);
    const count = valid ? webauthn.listCredentials(rpId).length : 0;
    res.json({
      available: valid,
      rpId: valid ? rpId : '',
      count,
      required: !!PIN || users.size > 0,
    });
  });

  app.post('/api/auth/webauthn/register/options', authRateLimiter, checkPin, requirePinSet, requireRole('admin', 'operator'), (req, res) => {
    try {
      const { origin, rpId } = webauthn.resolveRequestOrigin(req);
      const userId = (req.authSession && req.authSession.userId) || 'owner';
      const username = (req.authSession && req.authSession.username) || 'WebTun Owner';
      const options = webauthn.createRegistrationOptions({ rpId, origin, userId, username, displayName: username });
      res.json({ success: true, options });
    } catch (e) { sendErr(res, e, e && e.status ? e.status : 400); }
  });

  app.post('/api/auth/webauthn/register/verify', authRateLimiter, checkPin, requirePinSet, requireRole('admin', 'operator'), (req, res) => {
    try {
      const { origin, rpId } = webauthn.resolveRequestOrigin(req);
      const body = req.body || {};
      const resp = body.response || (body.credential && body.credential.response);
      const expectedUserId = (req.authSession && req.authSession.userId) || 'owner';
      const credential = webauthn.verifyRegistration({
        response: resp,
        label: body.label,
        rpId,
        origin,
        expectedUserId,
      });
      try { auditEvent('auth.webauthn.register', req, { id: credential.id, label: credential.label, rpId: credential.rpId }); } catch {}
      res.json({ success: true, credential });
    } catch (e) { sendErr(res, e, e && e.status ? e.status : 400); }
  });

  app.post('/api/auth/webauthn/login/options', authRateLimiter, (req, res) => {
    try {
      const { origin, rpId } = webauthn.resolveRequestOrigin(req);
      const options = webauthn.createLoginOptions({ rpId, origin });
      res.json({ success: true, options });
    } catch (e) { sendErr(res, e, e && e.status ? e.status : 400); }
  });

  app.post('/api/auth/webauthn/login/verify', authRateLimiter, (req, res) => {
    try {
      const { origin, rpId } = webauthn.resolveRequestOrigin(req);
      const body = req.body || {};
      const credId = body.id || (body.credential && body.credential.id);
      const resp = body.response || (body.credential && body.credential.response);
      const verified = webauthn.verifyAssertion({
        id: credId,
        response: resp,
        rpId,
        origin,
      });
      let userInfo = { userId: 'owner', username: 'owner', role: 'admin' };
      if (verified.userId && verified.userId !== 'owner') {
        const liveUser = users.get(verified.userId);
        if (!liveUser) {
          return res.status(401).json({ error: 'Account associated with this passkey no longer exists' });
        }
        userInfo = { userId: liveUser.id, username: liveUser.username, role: liveUser.role };
      }
      try {
        const _lic = licenseLib.status();
        if (_lic.enforce && !isLoopbackReq(req) && countActiveSessions() >= _lic.limits.devices) {
          return res.status(402).json({ error: `Plan allows ${_lic.limits.devices} active devices — upgrade for more`, upgrade: true });
        }
      } catch { return res.status(503).json({ error: 'License check unavailable' }); }
      const sameSafeDev = !!verifySafeDeviceForUser(body.deviceId, body.safeToken, userInfo);
      const needsApproval = countActiveSessions() > 0 && !isLoopbackReq(req) && !sameSafeDev;
      if (needsApproval && countPendingSessions() >= SESSION_PENDING_MAX) {
        return res.status(429).json({ error: 'Too many pending approvals — ask an existing session to review them' });
      }
      const token = issueSession(req, body.device || verified.label, needsApproval ? 'pending' : 'active', body.deviceId, false, userInfo);
      const s = authSessions.get(token);
      if (s && needsApproval) {
        broadcastClientEvent({ event: 'session-pending', id: s.sessionId, ip: s.ip, device: s.device, username: s.username, role: s.role, passkey: true, at: s.createdAt, expiresAt: s.expiresAt });
        try { auditEvent('auth.webauthn.login.pending', req, { credentialId: verified.id, label: verified.label, username: s.username, role: s.role }); } catch {}
        return res.json({ success: true, pending: true, token, expiresAt: s.expiresAt, role: userInfo.role, username: userInfo.username, passkey: true });
      }
      if (s) {
        broadcastClientEvent({ event: 'new-login', ip: s.ip, device: s.device, username: s.username, role: s.role, passkey: true, at: s.createdAt });
        try { auditEvent('auth.webauthn.login', req, { credentialId: verified.id, label: verified.label, username: s.username, role: s.role }); } catch {}
      }
      res.json({ success: true, token, role: userInfo.role, username: userInfo.username, passkey: true });
    } catch (e) {
      try { auditEvent('auth.webauthn.failed', req, { reason: e && e.message }); } catch {}
      sendErr(res, e, e && e.status ? e.status : 401);
    }
  });

  app.get('/api/auth/webauthn/credentials', checkPin, (req, res) => {
    const { rpId } = webauthn.resolveRequestOrigin(req);
    const available = !!rpId && webauthn.isValidRpId(rpId);
    const role = getSessionRole(req);
    const myUserId = (req.authSession && req.authSession.userId) || 'owner';
    let list = webauthn.listCredentials();
    if (role !== 'admin') list = list.filter(c => c.userId === myUserId);
    res.json({ success: true, available, rpId: available ? rpId : '', credentials: list });
  });

  app.delete('/api/auth/webauthn/credentials/:id', authRateLimiter, checkPin, requirePinSet, (req, res) => {
    const id = String(req.params.id || '');
    const role = getSessionRole(req);
    const myUserId = (req.authSession && req.authSession.userId) || 'owner';
    const existing = webauthn.listCredentials().find(c => c.id === id);
    if (!existing) return res.status(404).json({ error: 'Passkey not found' });
    if (role !== 'admin' && existing.userId !== myUserId) {
      return res.status(403).json({ error: 'Cannot revoke another user\'s passkey' });
    }
    const deleted = webauthn.deleteCredential(id);
    if (deleted) {
      try { auditEvent('auth.webauthn.revoke', req, { id, label: existing.label }); } catch {}
    }
    res.json({ success: true, deleted });
  });

  // ── Multi-User RBAC CRUD Routes (Admin-only) ─────────────────────────
  app.get('/api/auth/users', checkPin, requireRole('admin'), (req, res) => {
    const list = Array.from(users.values()).map(publicUser).sort((a, b) => a.username.localeCompare(b.username));
    res.json({ success: true, users: list, multiUser: users.size > 0 });
  });

  app.post('/api/auth/users', authRateLimiter, checkPin, requirePinSet, requireRole('admin'), (req, res) => {
    try {
      const body = req.body || {};
      const username = body.username;
      const userPin = body.pin !== undefined ? body.pin : body.password;
      const role = body.role;
      const cleanName = typeof username === 'string' ? username.trim() : '';
      if (!USERNAME_RE.test(cleanName) || cleanName.toLowerCase() === 'owner') {
        return res.status(400).json({ error: 'Username must be 2–32 chars (letters, digits, ., _, -) and not "owner"' });
      }
      if (findUserByUsername(cleanName)) {
        return res.status(409).json({ error: 'Username already exists' });
      }
      if (!VALID_ROLES.has(role)) {
        return res.status(400).json({ error: 'Role must be admin, operator, or viewer' });
      }
      if (typeof userPin !== 'string' || userPin.length < 4 || userPin.length > 64 || userPin !== userPin.trim() || /[\r\n\0]/.test(userPin)) {
        return res.status(400).json({ error: 'User PIN must be 4–64 printable characters' });
      }
      if (users.size >= USER_MAX) {
        return res.status(400).json({ error: `Maximum ${USER_MAX} users reached` });
      }
      try {
        const _lic = licenseLib.status();
        if (_lic.enforce && !isLoopbackReq(req)) {
          const maxSeats = _lic.plan === 'team' ? Math.max(1, _lic.seats || 5) : 1;
          if (users.size >= maxSeats) {
            return res.status(402).json({ error: `Team seat limit reached (${maxSeats}) — upgrade for more users`, upgrade: true });
          }
        }
      } catch {}
      const id = crypto.randomBytes(12).toString('hex');
      const salt = crypto.randomBytes(16).toString('hex');
      const now = clockNow();
      const user = {
        id, username: cleanName, role,
        salt, pinHash: hashUserPin(userPin, salt),
        createdAt: now, updatedAt: now,
      };
      users.set(id, user);
      saveUsers();
      try { auditEvent('auth.user.create', req, { targetUser: cleanName, targetRole: role }); } catch {}
      res.status(201).json({ success: true, user: publicUser(user) });
    } catch (e) { sendErr(res, e, 500); }
  });

  app.patch('/api/auth/users/:id', authRateLimiter, checkPin, requirePinSet, requireRole('admin'), (req, res) => {
    try {
      const id = String(req.params.id || '');
      const user = users.get(id);
      if (!user) return res.status(404).json({ error: 'User not found' });
      const body = req.body || {};
      const role = body.role;
      const newPin = body.pin !== undefined ? body.pin : body.password;
      if (role !== undefined) {
        if (!VALID_ROLES.has(role)) return res.status(400).json({ error: 'Role must be admin, operator, or viewer' });
        if (user.role === 'admin' && role !== 'admin' && countAdmins() <= 1 && (users.size > 1 || !PIN || (req.authSession && req.authSession.userId === user.id))) {
          return res.status(400).json({ error: 'Cannot demote the last admin user' });
        }
        user.role = role;
        // Update live sessions for this user immediately
        for (const [token, s] of authSessions) {
          if (s && s.userId === user.id) {
            s.role = role;
            if (role === 'viewer') pushSessionRevoked(token);
          }
        }
      }
      if (newPin !== undefined) {
        if (typeof newPin !== 'string' || newPin.length < 4 || newPin.length > 64 || newPin !== newPin.trim() || /[\r\n\0]/.test(newPin)) {
          return res.status(400).json({ error: 'User PIN must be 4–64 printable characters' });
        }
        user.salt = crypto.randomBytes(16).toString('hex');
        user.pinHash = hashUserPin(newPin, user.salt);
        // Revoke active sessions for rotated user PIN
        for (const [token, s] of authSessions) {
          if (s && s.userId === user.id) {
            clearSessionTimer(s);
            authSessions.delete(token);
            pushSessionRevoked(token);
          }
        }
      }
      user.updatedAt = clockNow();
      saveUsers();
      try { auditEvent('auth.user.update', req, { targetUser: user.username, targetRole: user.role, pinChanged: newPin !== undefined }); } catch {}
      res.json({ success: true, user: publicUser(user) });
    } catch (e) { sendErr(res, e, 500); }
  });

  app.delete('/api/auth/users/:id', authRateLimiter, checkPin, requirePinSet, requireRole('admin'), (req, res) => {
    try {
      const id = String(req.params.id || '');
      const user = users.get(id);
      if (!user) return res.status(404).json({ error: 'User not found' });
      if (user.role === 'admin' && countAdmins() <= 1 && (users.size > 1 || !PIN || (req.authSession && req.authSession.userId === user.id))) {
        return res.status(400).json({ error: 'Cannot remove the last admin user' });
      }
      users.delete(id);
      saveUsers();
      for (const [token, s] of authSessions) {
        if (s && s.userId === id) {
          clearSessionTimer(s);
          authSessions.delete(token);
          pushSessionRevoked(token);
        }
      }
      for (const [devId, dev] of Array.from(trustedDevices)) {
        if (dev && dev.userId === id) trustedDevices.delete(devId);
      }
      saveTrustedDevices();
      try { if (typeof webauthn.deleteCredentialsForUser === 'function') webauthn.deleteCredentialsForUser(id); } catch {}
      broadcastClientEvent({ event: 'sessions-changed' });
      try { auditEvent('auth.user.delete', req, { targetUser: user.username, targetRole: user.role }); } catch {}
      res.json({ success: true, deleted: true });
    } catch (e) { sendErr(res, e, 500); }
  });

  // Validate the current token (resume trusted devices without re-login).
  // Pending sessions may poll here to learn the moment they are approved.
  app.get('/api/auth/me', checkPin, (req, res) => {
    if (req.authSession && req.authSession.status === 'pending') {
      return res.json({ ok: true, pending: true, expiresAt: req.authSession.expiresAt || 0, role: req.authSession.role || 'admin', username: req.authSession.username || 'owner' });
    }
    const role = getSessionRole(req);
    const username = (req.authSession && req.authSession.username) || 'owner';
    const safeSession = req.authSession ? {
      ip: req.authSession.ip,
      device: req.authSession.device,
      deviceId: req.authSession.deviceId,
      createdAt: req.authSession.createdAt,
      lastSeen: req.authSession.lastSeen,
      status: req.authSession.status,
      userId: req.authSession.userId,
      username: req.authSession.username,
      role: req.authSession.role,
    } : undefined;
    const out = { ok: true, legacy: !req.authSession, role, username, multiUser: users.size > 0, session: safeSession };
    if (req.authSession && req.authSession.safeToken) {
      out.safeToken = req.authSession.safeToken;
      out.deviceId = req.authSession.deviceId;
      delete req.authSession.safeToken;
    }
    res.json(out);
  });

  // Active login sessions for the Security panel (current flagged via req.authToken).
  // Non-admin roles only see their own session so admin bearer tokens are never exposed.
  app.get('/api/auth/sessions', checkPin, (req, res) => {
    const isAdmin = getSessionRole(req) === 'admin';
    const list = [];
    for (const [token, s] of authSessions) {
      if (!isAdmin && token !== req.authToken) continue;
      const item = { id: s.sessionId, device: s.device, ip: s.ip, username: s.username || 'owner', role: s.role || 'admin', createdAt: s.createdAt, lastSeen: s.lastSeen, current: token === req.authToken, status: s.status || 'active' };
      if (item.status === 'pending') item.expiresAt = s.expiresAt || 0;
      list.push(item);
    }
    list.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
    // Pending rotation (if any) so the Security panel can show Approve/Revert.
    // Never exposes the proposed PIN — only who asked and when it lapses.
    const pending = (isAdmin && pendingPinChange) ? {
      device: pendingPinChange.device,
      ip: pendingPinChange.ip,
      expiresAt: pendingPinChange.expiresAt,
      mine: pendingPinChange.requesterToken === req.authToken,
    } : null;
    res.json({ sessions: list, pending });
  });

  // Approve a pending session. Only a DIFFERENT active session may approve —
  // pending sessions approve nothing, and raw-PIN callers approve nothing
  // (otherwise the PIN alone would defeat the gate).
  app.post('/api/auth/sessions/:id/approve', checkPin, requireRole('admin'), (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string' || !/^(?:[0-9a-f]{32}|[0-9a-f]{64})$/.test(id)) return res.status(400).json({ error: 'invalid session id' });
    const entry = findSessionEntryByIdOrToken(id);
    if (!entry) return res.status(404).json({ error: 'session not found' });
    const { token: targetToken, session: t } = entry;
    if (t.status === 'active') return res.json({ success: true });
    if (!req.authSession || req.authSession.status !== 'active' || req.authToken === targetToken) {
      return res.status(403).json({ error: 'Approval needs a different active session' });
    }
    try {
      const _lic = licenseLib.status();
      if (_lic.enforce) {
        let _loop = false;
        try { _loop = isLoopbackReq(req); } catch {}
        if (!_loop && countActiveSessions() >= _lic.limits.devices) {
          return res.status(402).json({ error: `Plan allows ${_lic.limits.devices} active devices — upgrade for more`, upgrade: true });
        }
      }
    } catch {}
    clearSessionTimer(t);
    t.status = 'active'; t.lastSeen = clockNow(); t.expiresAt = 0;
    if (t.remember && t.deviceId) {
      const safeCreds = registerSafeDevice(req, t.deviceId, t.device, { userId: t.userId, username: t.username, role: t.role }, t.ip, t.uaHash || '');
      if (safeCreds) {
        t.safeToken = safeCreds.safeToken;
        t.deviceId = safeCreds.deviceId;
      }
    }
    broadcastClientEvent({ event: 'sessions-changed' });
    try { auditEvent('auth.session.approve', req, { approvedDevice: t.device, approvedIp: t.ip }); } catch {}
    res.json({ success: true });
  });

  // Revoke one login session. Kicked sockets get a session-revoked push.
  // A pending session may cancel itself; anyone else needs an active session.
  app.delete('/api/auth/sessions/:id', checkPin, (req, res) => {
    const rawId = req.params.id;
    let targetToken = null;
    let t = null;
    if (rawId === 'self') {
      if (!req.authSession || !req.authToken) return res.status(400).json({ error: 'no active session to revoke' });
      targetToken = req.authToken;
      t = authSessions.get(targetToken);
    } else {
      if (typeof rawId !== 'string' || !/^(?:[0-9a-f]{32}|[0-9a-f]{64})$/.test(rawId)) return res.status(400).json({ error: 'invalid session id' });
      const entry = findSessionEntryByIdOrToken(rawId);
      if (entry) { targetToken = entry.token; t = entry.session; }
    }
    if (req.authSession && req.authSession.status === 'pending' && req.authToken !== targetToken) {
      return res.status(403).json({ error: 'Session awaiting approval from another device', pending: true });
    }
    if (getSessionRole(req) !== 'admin' && req.authToken !== targetToken) {
      return res.status(403).json({ error: 'Insufficient permissions to revoke another session' });
    }
    clearSessionTimer(t);
    const existed = targetToken ? authSessions.delete(targetToken) : false;
    if (existed) {
      // Only drop the remembered device when no remaining session still uses
      // it — otherwise revoking one tab/browser session logs out every other
      // session on the same device (availability) and destroys the resume
      // credential the owner still needs.
      if (t && t.deviceId && trustedDevices.has(t.deviceId)) {
        let stillUsed = false;
        for (const [, s] of authSessions) {
          if (s && s.deviceId === t.deviceId) { stillUsed = true; break; }
        }
        if (!stillUsed) {
          trustedDevices.delete(t.deviceId);
          saveTrustedDevices();
        }
      }
      pushSessionRevoked(targetToken);
      // Tell remaining clients so header counts refresh
      broadcastClientEvent({ event: 'sessions-changed' });
      try { auditEvent('auth.session.revoke', req, { revokedDevice: t && t.device, self: req.authToken === targetToken }); } catch {}
    }
    res.json({ success: true, revoked: existed });
  });

  // List remembered safe devices for the Security panel.
  // Non-admin roles only see devices bound to their own account.
  app.get('/api/auth/safe-devices', checkPin, (req, res) => {
    const isAdmin = getSessionRole(req) === 'admin';
    const myUserId = req.authSession ? req.authSession.userId : null;
    const list = [];
    const currentDeviceId = req.authSession ? req.authSession.deviceId : null;
    for (const [id, dev] of trustedDevices) {
      if (!isAdmin && (!myUserId || dev.userId !== myUserId)) continue;
      list.push({
        id,
        device: dev.device,
        ip: dev.ip,
        createdAt: dev.createdAt,
        lastSeen: dev.lastSeen,
        current: currentDeviceId === id,
      });
    }
    list.sort((a, b) => (b.lastSeen || 0) - (a.lastSeen || 0));
    res.json({ success: true, devices: list });
  });

  // Revoke one remembered safe device. Also kicks any live sessions tied to it.
  app.delete('/api/auth/safe-devices/:id', checkPin, (req, res) => {
    const id = req.params.id;
    if (typeof id !== 'string' || !/^[0-9a-zA-Z_-]{8,64}$/.test(id)) {
      return res.status(400).json({ error: 'invalid device id' });
    }
    const isAdmin = getSessionRole(req) === 'admin';
    const myUserId = req.authSession ? req.authSession.userId : null;
    const existing = trustedDevices.get(id);
    if (existing && !isAdmin && (!myUserId || existing.userId !== myUserId)) {
      return res.status(403).json({ error: 'Insufficient permissions to revoke another user\'s device' });
    }
    const existed = trustedDevices.delete(id);
    if (existed) {
      saveTrustedDevices();
      for (const [token, s] of authSessions) {
        if (s && s.deviceId === id && (isAdmin || (myUserId && s.userId === myUserId))) {
          clearSessionTimer(s);
          authSessions.delete(token);
          pushSessionRevoked(token);
        }
      }
      broadcastClientEvent({ event: 'sessions-changed' });
      try { auditEvent('auth.safe_device.revoke', req, { deviceId: id }); } catch {}
    }
    res.json({ success: true, revoked: existed });
  });

  // Revoke all other remembered safe devices (except current device).
  app.delete('/api/auth/safe-devices', checkPin, (req, res) => {
    const isAdmin = getSessionRole(req) === 'admin';
    const myUserId = req.authSession ? req.authSession.userId : null;
    if (!isAdmin && !myUserId) {
      return res.status(403).json({ error: 'Insufficient permissions for this action' });
    }
    const except = (req.query && typeof req.query.exceptDeviceId === 'string' && req.query.exceptDeviceId) ||
                   (req.body && typeof req.body.exceptDeviceId === 'string' && req.body.exceptDeviceId) ||
                   (req.authSession ? req.authSession.deviceId : null);
    let count = 0;
    const removedIds = new Set();
    for (const [id, dev] of Array.from(trustedDevices)) {
      if (!isAdmin && dev.userId !== myUserId) continue;
      if (!except || id !== except) {
        trustedDevices.delete(id);
        removedIds.add(id);
        count++;
      }
    }
    if (count > 0) {
      saveTrustedDevices();
      for (const [token, s] of authSessions) {
        if (s && s.deviceId && removedIds.has(s.deviceId) && (isAdmin || s.userId === myUserId)) {
          clearSessionTimer(s);
          authSessions.delete(token);
          pushSessionRevoked(token);
        }
      }
      broadcastClientEvent({ event: 'sessions-changed' });
      try { auditEvent('auth.safe_device.revoke_others', req, { exceptDeviceId: except, revokedCount: count }); } catch {}
    }
    res.json({ success: true, revokedCount: count });
  });

  // systemd's EnvironmentFile re-parses this file with its own rules, where an
  // unquoted value containing whitespace or '#' is truncated. Quote only when
  // needed, and never introduce escapes: the startup loader strips surrounding
  // quotes but does not unescape, so escaping would corrupt the round-trip.
  function envValue(v) {
    const s = String(v == null ? '' : v);
    if (s === '') return '';
    if (/[\s#]/.test(s) && !/["'\\]/.test(s)) return '"' + s + '"';
    return s;
  }
  // Values needing both whitespace/# quoting AND containing quotes/backslashes
  // cannot round-trip (loader strips quotes but never unescapes; systemd would
  // truncate the unquoted form). Callers must reject these PINs upfront.
  function envValueUnsafe(v) {
    const s = String(v == null ? '' : v);
    return /[\s#]/.test(s) && /["'\\]/.test(s);
  }
  function persistPinToEnv(pin) {
    let lines = [];
    try { lines = fs.readFileSync(ENV_PATH, 'utf8').split('\n'); }
    catch (e) { if (e.code !== 'ENOENT') throw e; }
    let found = false;
    const enc = envValue(pin);
    const out = lines.map(l => {
      if (!found && /^\s*(export\s+)?PIN\s*=/.test(l)) { found = true; return `PIN=${enc}`; }
      return l;
    });
    if (!found) {
      if (out.length && out[out.length - 1].trim() !== '') out.push('');
      out.push(`PIN=${enc}`);
    }
    atomicWriteFileSync(ENV_PATH, out.join('\n'), 0o600);
  }

  // Two-person rule for PIN rotation: a request from a fresh session (<10min
  // old) while other sessions exist does NOT apply instantly — it pends 60s
  // for approval from a different session. An attacker's first act with a
  // stolen PIN is always a fresh session, so hostile rotations get vetoed in
  // the very moment instead of locking the owner out. Trusted callers
  // (session ≥10min, sole session, or first setup) rotate instantly.
  const PIN_TRUST_MS = 10 * 60 * 1000;
  const PIN_PENDING_MS = 60 * 1000;
  let pendingPinChange = null; // { newPIN, requesterToken, device, ip, expiresAt, timer }
  function clearPendingPinChange() {
    if (pendingPinChange && pendingPinChange.timer) { try { clearTimeout(pendingPinChange.timer); } catch {} }
    pendingPinChange = null;
  }
  function describeChanger(req) {
    try {
      const dev = (req.authSession && req.authSession.device) || parseDevice(req.headers && req.headers['user-agent'], null);
      if (req.authSession && req.authSession.username && req.authSession.username !== 'owner') {
        return `${req.authSession.username} (${dev})`;
      }
      return dev;
    } catch { return 'unknown device'; }
  }
  // Performs the rotation: persist first, then wipe sessions. Persist-first so a
  // failed .env write never leaves memory on the new PIN while disk still holds
  // the old one (which locked the owner out after the next restart with all
  // sessions already destroyed). On persist failure the rotation is refused and
  // existing sessions are left untouched.
  function applyPinRotation(req, next, byDevice, opts = {}) {
    let persisted = false, persistError = '';
    try { persistPinToEnv(next); persisted = true; }
    catch (e) { persistError = e.message || 'write failed'; }
    if (!persisted) {
      const err = new Error('PIN persist failed: ' + persistError);
      err.status = 500;
      throw err;
    }
    PIN = next;
    process.env.PIN = next;
    // Any successful rotation invalidates queued two-person requests.
    clearPendingPinChange();
    // A PIN change invalidates every issued session token (they were minted
    // under the old secret). Clients re-login with the new PIN.
    // Broadcast first (with the changer's identity) so other tabs learn WHO
    // rotated it before their sessions die — hostile rotations stay visible.
    try {
      broadcastClientEvent({ event: 'pin-changed', ip: clientIp(req), device: byDevice, at: clockNow(), disabled: !next });
    } catch {}
    const sessionsRevoked = authSessions.size;
    for (const session of authSessions.values()) clearSessionTimer(session);
    authSessions.clear();
    // Invalidate all remembered safe devices on PIN rotation
    trustedDevices.clear();
    try { saveTrustedDevices(); } catch {}
    if (opts && opts.revokePasskeys) {
      try { webauthn.clearAll(); } catch {}
    }
    // Every token minted under the old PIN is now dead. Closing the sockets is
    // not cosmetic: the handshake is the only other auth check, so a client that
    // ignored the advisory event would otherwise keep a live shell forever.
    try { closeInvalidSockets('PIN changed'); } catch {}
    return { persisted: true, persistError: '', sessionsRevoked };
  }

  // Set/change/disable the PIN at runtime. Authed callers only (checkPin),
  // brute-force guarded (authRateLimiter). Empty newPin disables protection.
  // When protection is off (!PIN), only loopback may set the first PIN —
  // otherwise any visitor could lock out the owner (and persist it to .env).
  app.post('/api/pin', authRateLimiter, checkPin, requireRole('admin'), (req, res) => {
    try {
      if (!PIN && !isLoopbackReq(req)) {
        return res.status(403).json({ error: 'PIN setup is only allowed from this machine' });
      }
      const { currentPin, newPin, revokePasskeys } = req.body || {};
      if (PIN) {
        if (typeof currentPin !== 'string' || !constantTimeEqual(currentPin, PIN)) {
          return res.status(400).json({ error: 'Current PIN is incorrect' });
        }
      }
      // Missing/non-string newPin must not silently disable protection: only an
      // explicit "" disables. Absent newPin is a 400.
      if (newPin === undefined || typeof newPin !== 'string') {
        return res.status(400).json({ error: 'newPin is required (pass "" to disable protection)' });
      }
      let next = newPin;
      // Set path used to trim while login compares exactly, so space-padded PINs
      // were unsettable-but-silent. Reject padded PINs instead of mangling them.
      if (next !== next.trim()) return res.status(400).json({ error: 'PIN must not have leading or trailing spaces' });
      if (/[\r\n\0]/.test(next)) return res.status(400).json({ error: 'PIN contains invalid characters' });
      if (next.length > 64) return res.status(400).json({ error: 'PIN must be 64 characters or less' });
      if (next && next.length < 4) return res.status(400).json({ error: 'PIN must be at least 4 characters (or empty to disable)' });
      if (next && envValueUnsafe(next)) return res.status(400).json({ error: 'PIN cannot combine spaces/#/quotes — it would not survive .env reload' });
      // Two-person rule (only when protection is already on — first setup is instant)
      if (PIN) {
        const requesterToken = req.authToken || null;
        const otherCount = countActiveSessions(requesterToken);
        const age = req.authSession ? clockNow() - (req.authSession.createdAt || 0) : 0;
        const trusted = req.authSession ? age >= PIN_TRUST_MS : otherCount === 0;
        if (!trusted && otherCount > 0) {
          if (pendingPinChange) return res.status(409).json({ error: 'A PIN change is already awaiting approval' });
          const device = describeChanger(req);
          const ip = clientIp(req);
          pendingPinChange = { newPIN: next, revokePasskeys: !!revokePasskeys, requesterToken, device, ip, expiresAt: clockNow() + PIN_PENDING_MS, timer: null };
          pendingPinChange.timer = setTimeout(() => {
            // Deny by default: expiry cancels and kicks the requester
            if (!pendingPinChange) return;
            const p = pendingPinChange;
            clearPendingPinChange();
            if (p.requesterToken) {
              authSessions.delete(p.requesterToken);
              pushSessionRevoked(p.requesterToken);
            }
            broadcastClientEvent({ event: 'pin-change-resolved', approved: false, expired: true, device: p.device, ip: p.ip });
            broadcastClientEvent({ event: 'sessions-changed' });
          }, PIN_PENDING_MS);
          broadcastClientEvent({ event: 'pin-change-pending', device, ip, requester: requesterToken, expiresAt: pendingPinChange.expiresAt });
          try { auditEvent('auth.pin.pending', req, { disabled: !next }); } catch {}
          return res.json({ success: true, pending: true, expiresAt: pendingPinChange.expiresAt });
        }
      }
      const out = applyPinRotation(req, next, describeChanger(req), { revokePasskeys: !!revokePasskeys });
      try { auditEvent(next ? 'auth.pin.changed' : 'auth.pin.disabled', req, { sessionsRevoked: out.sessionsRevoked, revokePasskeys: !!revokePasskeys }); } catch {}
      res.json({ success: true, protected: !!PIN, ...out });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // Approve a pending rotation (a DIFFERENT session must approve — the
  // requester can never approve its own). Approver gets a fresh token since
  // rotation wipes all sessions.
  app.post('/api/pin/approve', authRateLimiter, checkPin, requireRole('admin'), (req, res) => {
    try {
      if (!pendingPinChange) return res.status(404).json({ error: 'No pending PIN change' });
      if (!req.authSession || !req.authToken || req.authToken === pendingPinChange.requesterToken) {
        return res.status(403).json({ error: 'Approval needs a different signed-in session' });
      }
      const p = pendingPinChange;
      clearPendingPinChange();
      const out = applyPinRotation(req, p.newPIN, describeChanger(req), { revokePasskeys: !!p.revokePasskeys });
      // Fresh session for the approver (rotation wiped theirs and all trusted devices)
      const token = issueSession(req, null, 'active', null, false, {
        userId: req.authSession.userId, username: req.authSession.username, role: req.authSession.role,
      });
      broadcastClientEvent({ event: 'pin-change-resolved', approved: true, device: p.device, ip: p.ip });
      try { auditEvent('auth.pin.approved', req, { requesterDevice: p.device }); } catch {}
      res.json({ success: true, protected: !!PIN, token, ...out });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // Veto a pending rotation: cancel it and kick the requester immediately.
  app.post('/api/pin/veto', authRateLimiter, checkPin, requireRole('admin'), (req, res) => {
    try {
      if (!pendingPinChange) return res.status(404).json({ error: 'No pending PIN change' });
      if (!req.authSession || !req.authToken || req.authToken === pendingPinChange.requesterToken) {
        return res.status(403).json({ error: 'Only a different signed-in session can veto' });
      }
      const p = pendingPinChange;
      clearPendingPinChange();
      if (p.requesterToken) {
        authSessions.delete(p.requesterToken);
        pushSessionRevoked(p.requesterToken);
      }
      broadcastClientEvent({ event: 'pin-change-resolved', approved: false, vetoed: true, device: p.device, ip: p.ip });
      broadcastClientEvent({ event: 'sessions-changed' });
      try { auditEvent('auth.pin.vetoed', req, { requesterDevice: p.device }); } catch {}
      res.json({ success: true });
    } catch (e) {
      sendErr(res, e);
    }
  });


  function getPreviewFileToken(token) {
    const record = previewFileTokens.get(token);
    if (!record || !record.dir || record.exp <= clockNow()) { previewFileTokens.delete(token); return null; }
    return record;
  }
  function dispose() {
    clearInterval(authSessionSweep);
    clearInterval(previewFileTokenSweep);
    clearPendingPinChange();
    for (const session of authSessions.values()) clearSessionTimer(session);
    authSessions.clear();
    previewFileTokens.clear();
    trustedDevices.clear();
    users.clear();
    try { webauthn.dispose(); } catch {}
  }
  function reloadState() {
    loadUsers();
    loadTrustedDevices();
    try { if (webauthn && typeof webauthn.load === 'function') webauthn.load(); } catch {}
  }
  return { get pin() { return PIN; }, get multiUser() { return users.size > 0; },
    checkPin, requirePinSet, requireRole, getSessionRole, isViewerReq, getSession, peekSession,
    wsTokenValid, wsRoleAllowed, isKnownAuthToken, rawPinAllowed, isLoopbackReq, isLoopbackSocket, constantTimeEqual,
    mintPreviewFileToken, getPreviewFileToken, describeChanger, clientIp, reloadState, dispose, webauthn,
    trustedDevices, hashSafeToken, registerSafeDevice, loadTrustedDevices, saveTrustedDevices };
}

module.exports = { createAuthService };
