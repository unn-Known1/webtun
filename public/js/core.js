// WebTun frontend - core.js (shared state, utils, boot/auth, API).

// ═══════════════════════════════════════════════════════
let authToken = '';
let tabs = [];
let activeTabId = null;
let tilesMode = false;
let tabCounter = 0;
let currentPath = '';
let currentParent = '';
let homeDir = '';
let navHistory = [];
let navForwardHistory = [];
let skipHistoryPush = false;
let ctxTarget = null;
let termCtxTabId = null;
let renamePath = '';
const editorBuffers = WebTunEditorBuffers.createStore({ storage: safeStorage });
const panelState = editorBuffers.createSurface('panel');
let hasTmux = false;
  let settings = {
  theme: 'light', fontSize: 12, font: "'JetBrains Mono', 'SF Mono', 'Fira Code', Consolas, monospace",
  cursor: 'block', blink: true, scrollback: 5000, bell: false,
  mobilekeys: false, confirmclose: true, datasaver: false, autostart: false, keepAwake: false, termRightClick: true,
  gitEnabled: true, gitSimple: true, editorWrap: false, tabSize: 2, clipboardRead: false, clipboardWrite: false
};
let serverPlatform = '';

// ── Terminal context-menu target (TR-02) ─────────────────────────────
// The tab that owns the terminal element the menu was invoked on. Set on
// `contextmenu` (terminal.js) and cleared on dismiss (files.js). Handlers
// must use getTermCtxTarget() so Tile View actions hit the right-clicked
// tile instead of whatever tab happens to be active.
function getTermCtxTarget() {
  if (termCtxTabId != null) {
    const t = tabs.find(x => x.id === termCtxTabId);
    if (t && !t.closed) return t;
  }
  return tabs.find(t => t.id === activeTabId);
}

// ── Menu viewport clamp (TR-01 + TR-10) ──────────────────────────────
// Re-clamps a positioned menu into the usable viewport: viewport size minus
// the mobile key bar (when visible) and an 8px margin. Called on open and
// again when the "More Options" submenu expands (which adds ~280px).
function adjustTermMenuPosition(menu) {
  if (!menu) return;
  const rect = menu.getBoundingClientRect();
  const vw = window.innerWidth;
  const mobileKeys = document.getElementById('mobile-keys');
  const mobileOffset = (mobileKeys && mobileKeys.offsetHeight && window.innerWidth <= 768 &&
    getComputedStyle(mobileKeys).display !== 'none') ? mobileKeys.offsetHeight : 0;
  const maxBottom = window.innerHeight - mobileOffset - 8;
  const maxRight = vw - 8;
  let newLeft = rect.left;
  let newTop = rect.top;
  if (rect.bottom > maxBottom) newTop = Math.max(8, maxBottom - rect.height);
  if (rect.right > maxRight) newLeft = Math.max(8, maxRight - rect.width);
  // Keep explicit px positioning in sync so a later submenu toggle measures
  // the clamped origin, not the pre-clamp one.
  if (newLeft !== rect.left) menu.style.left = newLeft + 'px';
  if (newTop !== rect.top) menu.style.top = newTop + 'px';

  // Dynamic flyout submenu alignment: if parent menu is near the right viewport boundary, fly out left
  const sub = menu.querySelector('#term-ctx-more-items, .ctx-submenu-items');
  if (sub) {
    if (rect.right + 210 > vw) {
      sub.style.left = 'auto';
      sub.style.right = '100%';
    } else {
      sub.style.left = '100%';
      sub.style.right = 'auto';
    }
  }
}

const isElectron = !!(window.electronAPI && window.electronAPI.isElectron);

const _scriptPending = {};
function loadScript(src, opts = {}) {
  if (_scriptPending[src]) return _scriptPending[src];
  const timeoutMs = (opts && typeof opts.timeout === 'number' && opts.timeout > 0) ? opts.timeout : 15000;
  const existing = document.querySelector(`script[src="${src}"]`);
  if (existing) {
    if (typeof CodeMirror !== 'undefined' || !src.includes('codemirror')) return Promise.resolve();
    _scriptPending[src] = new Promise((resolve, reject) => {
      const done = () => { cleanup(); resolve(); };
      const fail = (e) => { cleanup(); delete _scriptPending[src]; reject(e instanceof Error ? e : new Error('Failed to load ' + src)); };
      const timer = setTimeout(() => fail(new Error('Timed out loading ' + src)), Math.min(timeoutMs, 5000));
      function cleanup() { clearTimeout(timer); existing.removeEventListener('load', done); existing.removeEventListener('error', fail); }
      existing.addEventListener('load', done);
      existing.addEventListener('error', fail);
    });
    return _scriptPending[src];
  }
  _scriptPending[src] = new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = src;
    s.async = true;
    if (opts && opts.crossOrigin) s.crossOrigin = opts.crossOrigin;
    if (opts && opts.integrity) s.integrity = opts.integrity;
    const done = () => { cleanup(); resolve(); };
    const fail = (e) => { cleanup(); delete _scriptPending[src]; reject(e instanceof Error ? e : new Error('Failed to load ' + src)); };
    const timer = setTimeout(() => { s.remove(); fail(new Error('Timed out loading ' + src)); }, timeoutMs);
    function cleanup() { clearTimeout(timer); s.removeEventListener('load', done); s.removeEventListener('error', fail); }
    s.addEventListener('load', done);
    s.addEventListener('error', fail);
    document.head.appendChild(s);
  });
  return _scriptPending[src];
}

let _codeMirrorPromise;
async function ensureCodeMirrorLoaded() {
  if (typeof WebTunCM6 !== 'undefined' || typeof CodeMirror !== 'undefined') return true;
  if (_codeMirrorPromise) return _codeMirrorPromise;
  _codeMirrorPromise = (async () => {
    try {
      await loadScript('/vendor/cm6.bundle.js');
    } catch (e) {
      console.warn('CodeMirror 6 bundle failed to load:', e);
    }
    return typeof WebTunCM6 !== 'undefined' || typeof CodeMirror !== 'undefined';
  })();
  return _codeMirrorPromise;
}

// Preview libs (marked, DOMPurify) ship in /vendor and are in the precache, so a
// blocked CDN shouldn't kill previews. These retries only cover a first-load miss
// (service worker not installed yet, stale cache): local vendor first, CDN second.
const PREVIEW_LIB_SOURCES = {
  marked: ['/vendor/marked.min.js', 'https://cdn.jsdelivr.net/npm/marked@15.0.7/marked.min.js'],
  DOMPurify: ['/vendor/purify.min.js', 'https://cdn.jsdelivr.net/npm/dompurify@3.2.4/dist/purify.min.js'],
};
const _previewLibPromises = {};
async function ensurePreviewLib(name) {
  if (typeof window[name] !== 'undefined') return true;
  if (_previewLibPromises[name]) return _previewLibPromises[name];
  const sources = PREVIEW_LIB_SOURCES[name];
  if (!sources) return false;
  _previewLibPromises[name] = (async () => {
    for (const src of sources) {
      if (typeof window[name] !== 'undefined') return true;
      try {
        await loadScript(src);
      } catch (e) {
        console.warn(`${name} failed to load from ${src}:`, e);
        continue;
      }
      if (typeof window[name] !== 'undefined') return true;
    }
    return typeof window[name] !== 'undefined';
  })();
  return _previewLibPromises[name];
}
// need: array of lib names. Returns true when every requested lib is present.
async function ensurePreviewLibs(need) {
  const names = Array.isArray(need) ? need : [need];
  const results = await Promise.all(names.map(ensurePreviewLib));
  return results.every(Boolean);
}

function uuid() {
  try {
    if (crypto.randomUUID) return crypto.randomUUID();
    return ([1e7]+-1e3+-4e3+-8e3+-1e11).replace(/[018]/g, c =>
      (c ^ crypto.getRandomValues(new Uint8Array(1))[0] & 15 >> c / 4).toString(16));
  } catch(e) {
    console.warn('uuid fallback:', e);
    return Date.now().toString(36) + Math.random().toString(36).slice(2, 10) + Math.random().toString(36).slice(2, 6);
  }
}

function preventDoubleTap(el, fn, delay = 1000) {
  if (el.dataset.busy === 'true') return;
  el.dataset.busy = 'true';
  el.style.opacity = '0.6';
  el.style.pointerEvents = 'none';
  const unlock = () => {
    setTimeout(() => {
      el.dataset.busy = 'false';
      el.style.opacity = '';
      el.style.pointerEvents = '';
    }, delay);
  };
  try { Promise.resolve(fn()).then(unlock, unlock); } catch(e) { console.warn('preventDoubleTap error:', e); unlock(); }
}

function saveTabState() {
  const state = {
    activeTabId,
    tabs: tabs.map(t => ({ id: t.id, sessionId: t.sessionId, title: t.title, type: t.type || 'term', port: t.port || null, path: t.type === 'file' ? t.path : (t.previewPath || '/'), auto: t.type === 'preview' && t.previewAutoReload ? 1 : 0, width: t.type === 'preview' ? (t.previewWidth || 'full') : undefined, color: t.color || undefined, pinned: t.pinned ? 1 : undefined, noBroadcast: t.broadcastExclude ? 1 : undefined, viewState: t.type === 'file' && t.viewState ? t.viewState : undefined })),
  };
  try { safeStorage.setItem('wt-tabs', JSON.stringify(state)); } catch(e) { console.warn('Failed to save tabs:', e); }
}

function loadTabState() {
  try {
    const val = JSON.parse(safeStorage.getItem('wt-tabs'));
    if (Array.isArray(val)) return val; // legacy shape (no active tab)
    if (val && Array.isArray(val.tabs)) {
      const out = val.tabs.slice();
      if (val.activeTabId != null) out.activeTabId = val.activeTabId;
      return out;
    }
    return [];
  } catch(e) { console.warn('loadTabState error:', e); return []; }
}

function saveCurrentPath() {
  try { safeStorage.setItem('wt-current-path', currentPath); } catch(e) { console.warn('Failed to save path:', e); }
}

function loadCurrentPath() {
  try {
    const val = safeStorage.getItem('wt-current-path');
    return typeof val === 'string' && val ? val : null;
  } catch(e) { console.warn('loadCurrentPath error:', e); return null; }
}

// ════════════════════════════════════════════════════════
// INIT
// ═══════════════════════════════════════════════════════
// ── Last-known server place ─────────────────────────────
// Remembers where this app last reached a server (origin + path, never the
// ?token= credential) so a saved PWA launched while offline can show what it
// last knew and jump straight back there.
let _lastPlaceSaved = '';
function rememberServerPlace() {
  try {
    const u = new URL(location.href);
    u.searchParams.delete('token');
    const key = u.origin + u.pathname + u.search;
    if (key === _lastPlaceSaved) return;
    _lastPlaceSaved = key;
    safeStorage.setItem('wt-last-server', JSON.stringify({
      origin: u.origin, path: u.pathname + u.search, ts: Date.now()
    }));
  } catch {}
}
function loadLastServer() {
  try {
    const o = JSON.parse(safeStorage.getItem('wt-last-server') || 'null');
    if (!o || typeof o.origin !== 'string' || !/^https?:\/\//.test(o.origin)) return null;
    return o;
  } catch { return null; }
}
function lastSeenAgo(ts) {
  if (!ts) return '';
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return 'just now';
  const m = Math.floor(s / 60);
  if (m < 60) return m + 'm ago';
  const h = Math.floor(m / 60);
  if (h < 24) return h + 'h ago';
  return Math.floor(h / 24) + 'd ago';
}

// ── Offline screen (saved-PWA launch while server is down) ──
let _offlineTimer = null;
let _initAttempts = 0;
function showOfflineScreen() {
  const last = loadLastServer();
  const detail = document.getElementById('offline-detail');
  const lastEl = document.getElementById('offline-last');
  const openBtn = document.getElementById('offline-open-last');
  if (last && last.origin !== location.origin) {
    detail.textContent = "Can't reach this address. The server may have moved (tunnel URLs change on restart).";
    lastEl.textContent = 'Last seen ' + lastSeenAgo(last.ts) + ' at ' + last.origin;
    openBtn.style.display = '';
  } else if (last) {
    detail.textContent = "Can't reach the WebTun server. It may be starting up or stopped.";
    lastEl.textContent = 'Last connected ' + lastSeenAgo(last.ts);
    openBtn.style.display = 'none';
  } else {
    detail.textContent = "Can't reach the WebTun server. It may be starting up or stopped.";
    lastEl.textContent = '';
    openBtn.style.display = 'none';
  }
  document.getElementById('offline-screen').classList.remove('hidden');
  if (!_offlineTimer) {
    _offlineTimer = setInterval(() => {
      if (!window._appUnlocked && !document.hidden) init();
    }, 15000);
  }
}
function hideOfflineScreen() {
  document.getElementById('offline-screen').classList.add('hidden');
  if (_offlineTimer) { clearInterval(_offlineTimer); _offlineTimer = null; }
}
function retryServerNow() {
  document.getElementById('pin-error').textContent = '';
  init();
}
function openLastServer() {
  const last = loadLastServer();
  if (last) location.href = last.origin + (last.path || '/');
}

async function init() {
  loadSettings();
  try { updatePaletteKbd(); } catch {}
  applyTheme(settings.theme, false);

  const r = await api('/api/auth/required');
  if (r && r.required !== undefined) {
    _initAttempts = 0;
    hideOfflineScreen();
    window._multiUserAuth = !!r.multiUser;
    const userRow = document.getElementById('pin-username-row');
    if (userRow) userRow.hidden = !r.multiUser;
    if (r.required) {
      // Trusted device? A stored session token skips the PIN screen.
      if (await tryResumeSession()) return;
      try { if (typeof checkWebAuthnStatus === 'function') checkWebAuthnStatus(); } catch {}
      const focusTarget = (r.multiUser && document.getElementById('pin-username')) || document.getElementById('pin-input');
      if (focusTarget) focusTarget.focus();
    } else {
      authToken = 'open';
      unlockApp({ ok: true, role: 'admin', username: 'owner', multiUser: !!r.multiUser });
    }
  } else {
    _initAttempts++;
    if (_initAttempts >= 2) {
      // Saved app launched while the server is down: show the offline
      // screen (keeps retrying in the background) instead of dying quietly.
      showOfflineScreen();
      return;
    }
    document.getElementById('pin-error').textContent = 'Server connection failed. Retrying...';
    setTimeout(() => { if (!window._appUnlocked) init(); }, 3000);
  }
}

function clientDeviceLabel() {
  try {
    if (window.webtunMobile && (window.webtunMobile.platform === 'ios' || window.webtunMobile.platform === 'android')) {
      return `WebTun App · ${window.webtunMobile.platform === 'ios' ? 'iOS' : 'Android'}`;
    }
    const ua = navigator.userAgent || '';
    let os = 'Unknown OS';
    if (/Windows/i.test(ua)) os = 'Windows';
    else if (/Android/i.test(ua)) os = 'Android';
    else if (/iPhone|iPad/i.test(ua)) os = 'iOS';
    else if (/Mac OS/i.test(ua)) os = 'macOS';
    else if (/Linux/i.test(ua)) os = 'Linux';
    let br = '';
    if (/Edg\//i.test(ua)) br = 'Edge';
    else if (/Chrome\//i.test(ua)) br = 'Chrome';
    else if (/Firefox/i.test(ua)) br = 'Firefox';
    else if (/Safari/i.test(ua) && !/Chrome/i.test(ua)) br = 'Safari';
    return (br ? br + ' · ' : '') + os;
  } catch { return ''; }
}
// The header palette hint shows ⌘K on Apple keyboards, Ctrl K elsewhere.
function updatePaletteKbd() {
  try {
    const kbd = document.getElementById('palette-kbd');
    if (!kbd) return;
    const ua = navigator.userAgent || '';
    const apple = /Mac|iPhone|iPad|iPod/i.test(ua) || (navigator.platform || '').toUpperCase().indexOf('MAC') >= 0;
    const pass = typeof settings !== 'undefined' && settings.passCtrlK === true;
    kbd.textContent = apple ? (pass ? '⌘⇧K' : '⌘K') : (pass ? 'Ctrl Shift K' : 'Ctrl K');
    const label = pass
      ? 'Quick Search (Ctrl+Shift+K — Ctrl+K passes to the terminal)'
      : 'Command Palette & Quick Search (Ctrl+K or Ctrl+P)';
    kbd.title = pass ? 'Quick Search (Ctrl+Shift+K — Ctrl+K passes to the terminal)' : 'Quick Search';
    const btn = kbd.closest('.header-palette-btn') || document.querySelector('[data-action="open-finder"]');
    if (btn) { btn.setAttribute('aria-label', label); btn.title = label; }
  } catch {}
}
function isSessionToken(t) {
  return typeof t === 'string' && /^[0-9a-f]{64}$/.test(t);
}
function storeSessionToken(t) {
  try {
    // Persist only well-formed session tokens (or clear): a malformed value
    // in storage must never become a credential attempt.
    if (isSessionToken(t)) safeStorage.setItem('wt-session-token', t);
    else safeStorage.removeItem('wt-session-token');
  } catch {}
}
function isSafeToken(t) {
  return typeof t === 'string' && /^[0-9a-f]{64}$/.test(t);
}
function getOrCreateDeviceId() {
  try {
    let id = safeStorage.getItem('wt-device-id');
    if (typeof id === 'string' && /^[0-9a-zA-Z_-]{8,64}$/.test(id)) return id;
    id = Array.from(crypto.getRandomValues(new Uint8Array(16)))
      .map(b => b.toString(16).padStart(2, '0')).join('');
    safeStorage.setItem('wt-device-id', id);
    return id;
  } catch {
    return 'browser-' + Math.random().toString(36).slice(2, 10);
  }
}
function storeSafeDevice(deviceId, safeToken) {
  try {
    if (deviceId) safeStorage.setItem('wt-device-id', deviceId);
    if (isSafeToken(safeToken)) safeStorage.setItem('wt-safe-token', safeToken);
    else safeStorage.removeItem('wt-safe-token');
  } catch {}
}
function getSafeToken() {
  try {
    const t = safeStorage.getItem('wt-safe-token');
    return isSafeToken(t) ? t : null;
  } catch { return null; }
}
function clearSafeDevice() {
  try { safeStorage.removeItem('wt-safe-token'); } catch {}
}
// Resume a trusted device: validate stored session token or remembered safe device without a PIN.
async function tryResumeSession() {
  let t = null;
  try { t = safeStorage.getItem('wt-session-token'); } catch {}
  if (isSessionToken(t)) {
    authToken = t;
    try {
      const resp = await fetch('/api/auth/me', { headers: { 'x-pin-token': t } });
      if (resp.status === 401 || resp.status === 403) {
        authToken = '';
        storeSessionToken('');
      } else {
        const r = await resp.json().catch(() => null);
        if (r && r.ok && !r.pending) { unlockApp(r); return true; }
        // Stored session is pending approval (page reloaded mid-wait) — resume the wait
        if (r && r.ok && r.pending) { enterWaitingRoom(t, r.expiresAt || 0); return true; }
        if (!resp.ok) { authToken = ''; return false; }
      }
    } catch {
      // Transient network error — keep stored session token so retry can resume
      authToken = '';
      return false;
    }
  }

  // Not resumed via session token. Check if this browser was remembered as safe!
  const safeToken = getSafeToken();
  const deviceId = getOrCreateDeviceId();
  if (safeToken && deviceId) {
    try {
      const r = await fetch('/api/auth/resume', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ safeToken, deviceId, device: clientDeviceLabel() })
      }).then(res => res.json());

      if (r && r.success && r.token) {
        clearSafeDevice();
        authToken = r.token;
        storeSessionToken(r.token);
        if (r.deviceId) {
          try { safeStorage.setItem('wt-device-id', r.deviceId); } catch {}
        }
        unlockApp({ ok: true, role: r.role || 'admin', username: r.username || 'owner', multiUser: !!window._multiUserAuth });
        return true;
      }
      if (r && (r.safeInvalid || r.error)) {
        clearSafeDevice();
      }
    } catch {}
  }

  authToken = '';
  return false;
}
// Waiting room: this device is locked until a different active session
// approves it. Polls /api/auth/me; approval unlocks, denial/expiry bounces.
let _pendingPollTimer = null;
function stopPendingPoll() {
  try { if (_pendingPollTimer) clearInterval(_pendingPollTimer); } catch {}
  _pendingPollTimer = null;
  const cancelBtn = document.getElementById('pin-cancel-pending-btn');
  if (cancelBtn) cancelBtn.hidden = true;
}
async function cancelPendingLogin() {
  const pendingTok = authToken;
  stopPendingPoll();
  authToken = '';
  storeSessionToken('');
  const pinError = document.getElementById('pin-error');
  const pinBtn = document.getElementById('pin-unlock-btn');
  if (pinBtn) setBtnBusy(pinBtn, false);
  if (pinError) pinError.textContent = '';
  if (pendingTok && pendingTok !== 'open' && /^[0-9a-f]{64}$/.test(pendingTok)) {
    try { await fetch('/api/auth/sessions/self', { method: 'DELETE', headers: { 'x-pin-token': pendingTok } }); } catch {}
  }
  try { document.getElementById('pin-input')?.focus(); } catch {}
}
function enterWaitingRoom(token, expiresAt) {
  stopPendingPoll();
  authToken = token;
  storeSessionToken(token);
  const pinError = document.getElementById('pin-error');
  const pinBtn = document.getElementById('pin-unlock-btn');
  const cancelBtn = document.getElementById('pin-cancel-pending-btn');
  if (cancelBtn) cancelBtn.hidden = false;
  setBtnBusy(pinBtn, false);
  const waitMsg = 'Waiting for approval from another signed-in device or tab… Open it to approve, or cancel to retry.';
  const tick = async () => {
    if (expiresAt && Date.now() > expiresAt + 5000) {
      stopPendingPoll();
      if (pinError) pinError.textContent = 'Approval expired — no active session approved in time. Try again.';
      authToken = '';
      storeSessionToken('');
      return;
    }
    try {
      const r = await fetch('/api/auth/me', { headers: { 'x-pin-token': token } }).then(r => r.json());
      if (r && r.ok && !r.pending) {
        stopPendingPoll();
        if (pinError) pinError.textContent = '';
        if (r.safeToken && r.deviceId) {
          storeSafeDevice(r.deviceId, r.safeToken);
        }
        unlockApp(r);
      } else if (!r || !r.ok) {
        // 401 (denied/revoked) — me returns {error}, not ok
        stopPendingPoll();
        if (pinError) pinError.textContent = 'Access denied by another device.';
        authToken = '';
        storeSessionToken('');
      } else {
        if (pinError) pinError.textContent = waitMsg;
      }
    } catch {
      if (pinError) pinError.textContent = waitMsg;
    }
  };
  if (pinError) pinError.textContent = waitMsg;
  tick();
  _pendingPollTimer = setInterval(tick, 3000);
}
async function signOut() {
  const t = authToken;
  stopPendingPoll();
  storeSessionToken('');
  clearSafeDevice();
  authToken = '';
  // Close active terminal WebSockets immediately so signed-out tabs don't keep streaming
  try {
    if (Array.isArray(tabs)) {
      tabs.forEach(tab => {
        if (!tab) return;
        try { if (tab.reconnectTimer) { clearTimeout(tab.reconnectTimer); tab.reconnectTimer = null; } } catch {}
        try { if (tab.ws) { tab.ws.onclose = null; tab.ws.close(1000, 'Signed out'); tab.ws = null; } } catch {}
      });
    }
  } catch {}
  // Best-effort: revoke our own session server-side without putting the bearer token in the URL
  if (t && t !== 'open' && /^[0-9a-f]{64}$/.test(t)) {
    try { await fetch('/api/auth/sessions/self', { method: 'DELETE', headers: { 'x-pin-token': t } }); } catch {}
  }
  // Clear user-scoped local caches so the next user on this browser cannot inherit them
  try {
    const exactKeys = ['wt-notifs', 'wt-current-path', 'wt-tabs', 'wt-security-alerts', 'wt-palette-recents', 'wt-bookmarks', 'wt-cmdlib', 'wt-hosts', 'wt-recent-files', 'wt-lp-daily', 'wt-lp-pinned'];
    exactKeys.forEach(k => safeStorage.removeItem(k));
    const allKeys = typeof safeStorage.keys === 'function' ? safeStorage.keys() : [];
    allKeys.forEach(k => {
      if (k.startsWith('wt-draft:') || k.startsWith('wt-workspace-presets:')) safeStorage.removeItem(k);
    });
  } catch {}
  try {
    if (typeof notifLog !== 'undefined' && Array.isArray(notifLog)) notifLog.length = 0;
    if (typeof notifUnread !== 'undefined') notifUnread = 0;
    if (typeof _cmdHistCache !== 'undefined') _cmdHistCache = [];
    if (typeof savedHosts !== 'undefined' && Array.isArray(savedHosts)) savedHosts.length = 0;
    if (typeof closedTabsHistory !== 'undefined' && Array.isArray(closedTabsHistory)) closedTabsHistory.length = 0;
    if (typeof _paletteRecentCmds !== 'undefined' && Array.isArray(_paletteRecentCmds)) _paletteRecentCmds.length = 0;
  } catch {}
  try { if (typeof window._clearHostSessionTokens === 'function') window._clearHostSessionTokens(); } catch {}
  try { if (window.wtSync && typeof window.wtSync.broadcastSessionRevoked === 'function') window.wtSync.broadcastSessionRevoked(); } catch {}
  try { document.getElementById('pin-input').value = ''; } catch {}
  window._appUnlocked = false;
  showPinScreen({ force: true });
  toast('Signed out on this device', 'info');
}

function lockApp() {
  const t = authToken;
  stopPendingPoll();
  storeSessionToken('');
  authToken = '';
  window._appUnlocked = false;
  if (t && t !== 'open' && /^[0-9a-f]{64}$/.test(t)) {
    // End the active bearer token server-side while keeping safe-device trust
    // so unlocking on this same device never gets trapped behind its own session.
    fetch('/api/auth/lock', { method: 'POST', headers: { 'x-pin-token': t } }).catch(() => {});
  }
  const pinBtn = document.getElementById('pin-unlock-btn');
  if (pinBtn) setBtnBusy(pinBtn, false);
  showPinScreen({ force: true });
  toast('Locked — enter PIN to unlock', 'info');
}

async function submitPin() {
  const pinInput = document.getElementById('pin-input');
  const pinError = document.getElementById('pin-error');
  const pinBox = document.getElementById('pin-box');
  const pinBtn = document.getElementById('pin-unlock-btn');
  if (pinBtn && pinBtn.disabled) return;
  // Client-side brute-force brake (server also rate-limits auth at 5 req/10s).
  if (Date.now() < _pinLockedUntil) {
    const wait = Math.ceil((_pinLockedUntil - Date.now()) / 1000);
    if (pinError) pinError.textContent = `Too many attempts — try again in ${wait}s`;
    return;
  }
  const pin = pinInput.value;
  pinBox.classList.remove('shake');
  stopPendingPoll();
  setBtnBusy(pinBtn, true);
  const rememberCheckbox = document.getElementById('pin-remember');
  const remember = rememberCheckbox ? !!rememberCheckbox.checked : true;
  const deviceId = getOrCreateDeviceId();
  const usernameEl = document.getElementById('pin-username');
  const username = (usernameEl && !document.getElementById('pin-username-row')?.hidden) ? usernameEl.value.trim() : '';
  const payload = { pin, device: clientDeviceLabel(), deviceId, remember };
  const safeToken = getSafeToken();
  if (safeToken) payload.safeToken = safeToken;
  if (username) payload.username = username;
  try {
    const r = await fetch('/api/auth', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    }).then(r => r.json());
    if (r.success) {
      _pinFails = 0; _pinLockedUntil = 0;
      authToken = r.token;
      if (r.safeToken && r.deviceId) {
        storeSafeDevice(r.deviceId, r.safeToken);
      } else if (!remember) {
        clearSafeDevice();
      }
      // Fresh logins while others are active come back pending — wait it out.
      if (r.pending) {
        setBtnBusy(pinBtn, false);
        enterWaitingRoom(r.token, r.expiresAt || 0);
        return;
      }
      storeSessionToken(r.token);
      unlockApp({ ok: true, role: r.role || 'admin', username: r.username || 'owner', multiUser: !!window._multiUserAuth });
    } else {
      pinError.textContent = r.error || 'Wrong PIN, try again';
      pinInput.value = '';
      pinInput.focus();
      updatePinApertureUI(0);
      triggerPinErrorState();
      void pinBox.offsetWidth;
      pinBox.classList.add('shake');
      // Progressive lockout: 3+ failures → 5s brake, doubling to a 30s cap.
      _pinFails++;
      if (_pinFails >= 3) {
        _pinLockedUntil = Date.now() + Math.min(5000 * 2 ** (_pinFails - 3), 30000);
      }
    }
  } catch(e) {
    pinError.textContent = 'Connection failed. Is the server running?';
    pinInput.focus();
    triggerPinErrorState();
    void pinBox.offsetWidth;
    pinBox.classList.add('shake');
  }
  if (pinBtn) { setBtnBusy(pinBtn, false); }
}
// Wrong-PIN counter + lockout deadline for the client-side brake above.
let _pinFails = 0, _pinLockedUntil = 0;

// Vault Aperture interactive micro-states (dial notch rotation, error recoil, unlock reveal)
let _vaDialAngle = 0;
let _vaLastPinLen = 0;
let _vaUnlockTimer = null;
let _vaErrorTimer = null;
function updatePinApertureUI(len) {
  const screen = document.getElementById('pin-screen');
  const dial = document.getElementById('va-ring-dial');
  const count = Math.max(0, Number(len) || 0);
  if (count > _vaLastPinLen) _vaDialAngle += 30;
  else if (count < _vaLastPinLen) _vaDialAngle -= 30;
  if (count === 0) _vaDialAngle = 0;
  _vaLastPinLen = count;
  if (dial) dial.style.setProperty('--va-dial-rot', `${_vaDialAngle}deg`);
  if (screen) screen.classList.toggle('has-input', count > 0);
}
function triggerPinErrorState() {
  const screen = document.getElementById('pin-screen');
  if (!screen) return;
  clearTimeout(_vaErrorTimer);
  screen.classList.remove('pin-error');
  void screen.offsetWidth;
  screen.classList.add('pin-error');
  _vaErrorTimer = setTimeout(() => screen.classList.remove('pin-error'), 900);
}
function resetPinApertureUI() {
  const screen = document.getElementById('pin-screen');
  clearTimeout(_vaUnlockTimer);
  clearTimeout(_vaErrorTimer);
  _vaDialAngle = 0;
  _vaLastPinLen = 0;
  if (screen) screen.classList.remove('pin-unlocking', 'pin-error', 'has-input');
  const dial = document.getElementById('va-ring-dial');
  if (dial) dial.style.setProperty('--va-dial-rot', '0deg');
  resetPinVisibility();
  updatePinCapsHint(null);
  syncPinThemeBtn();
}

const LIGHT_THEMES = ['light', 'catppuccin-latte', 'nord-light'];
let _pinLastDarkTheme = 'tokyonight';
function _isResolvedLightTheme() {
  const cur = document.documentElement.dataset.theme || document.body?.dataset.theme || 'light';
  return LIGHT_THEMES.includes(cur);
}
function syncPinThemeBtn() {
  const btn = document.getElementById('pin-theme-btn');
  if (!btn) return;
  const isLight = _isResolvedLightTheme();
  btn.dataset.resolvedMode = isLight ? 'light' : 'dark';
  const label = isLight ? 'Switch to dark theme' : 'Switch to light theme';
  btn.setAttribute('aria-label', label);
  btn.setAttribute('title', label);
}
function togglePinTheme() {
  const cur = document.documentElement.dataset.theme || 'light';
  const isLight = LIGHT_THEMES.includes(cur);
  if (!isLight) _pinLastDarkTheme = cur;
  const enforce = window.licenseEnforce === true;
  const plan = window.licensePlan || 'free';
  const gated = enforce && plan === 'free';
  const next = isLight
    ? (gated ? 'system' : (_pinLastDarkTheme || 'tokyonight'))
    : 'light';
  if (typeof applyTheme === 'function') applyTheme(next);
  syncPinThemeBtn();
}
function resetPinVisibility() {
  const inp = document.getElementById('pin-input');
  const btn = document.getElementById('pin-toggle-vis');
  if (inp) inp.type = 'password';
  if (btn) {
    btn.setAttribute('aria-pressed', 'false');
    btn.setAttribute('aria-label', 'Show PIN');
    btn.setAttribute('title', 'Show PIN');
  }
}
function togglePinVisibility() {
  const inp = document.getElementById('pin-input');
  const btn = document.getElementById('pin-toggle-vis');
  if (!inp || !btn) return;
  const show = inp.type === 'password';
  inp.type = show ? 'text' : 'password';
  btn.setAttribute('aria-pressed', show ? 'true' : 'false');
  const label = show ? 'Hide PIN' : 'Show PIN';
  btn.setAttribute('aria-label', label);
  btn.setAttribute('title', label);
  try { inp.focus({ preventScroll: true }); } catch {}
}
function updatePinCapsHint(event) {
  const hint = document.getElementById('pin-caps-hint');
  if (!hint) return;
  const capsOn = !!(event && typeof event.getModifierState === 'function' && event.getModifierState('CapsLock'));
  hint.hidden = !capsOn;
}

async function unlockApp(sessionMeta) {
  if (window._appUnlocked) return;
  window._appUnlocked = true;
  const pinScreen = document.getElementById('pin-screen');
  document.getElementById('app').style.display = 'flex';
  const reducedMotion = typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (pinScreen && !pinScreen.classList.contains('hidden') && !reducedMotion) {
    pinScreen.classList.remove('pin-error');
    pinScreen.classList.add('pin-unlocking');
    clearTimeout(_vaUnlockTimer);
    _vaUnlockTimer = setTimeout(() => {
      pinScreen.classList.add('hidden');
      pinScreen.classList.remove('pin-unlocking');
    }, 420);
  } else if (pinScreen) {
    pinScreen.classList.add('hidden');
    pinScreen.classList.remove('pin-unlocking');
  }
  // Restore a persistent security triangle from unreviewed logins
  try { renderSecurityAlert(); } catch {}
  // Live session count on the coffee cup + slow refresh for stragglers
  try { updateSessionCupCount(); } catch {}
  // Live CPU/MEM gauge on the system-stats icon (10s pulse, skips when hidden/datasaver)
  try { startSysIconPulse(); } catch {}
  try {
    if (!window._sessCupTimer) {
      window._sessCupTimer = setInterval(() => {
        if (!document.hidden && window._appUnlocked) { try { updateSessionCupCount(); } catch {} }
      }, 60000);
    }
  } catch {}

  // Apply session role / user metadata; reuse already-fetched
  // /api/auth/me response when present to avoid duplicate startup auth requests.
  try {
    const me = (sessionMeta && typeof sessionMeta === 'object')
      ? sessionMeta
      : (authToken && authToken !== 'open' ? await api('/api/auth/me') : { ok: true, role: 'admin', username: 'owner', multiUser: !!window._multiUserAuth });
    if (me && me.ok) {
      window._sessionRole = me.role || 'admin';
      window._sessionUsername = me.username || '';
      if (typeof me.multiUser === 'boolean') window._multiUserAuth = me.multiUser;
      document.body.classList.remove('role-admin', 'role-operator', 'role-viewer');
      document.body.classList.add('role-' + window._sessionRole);
    }
  } catch {}
  const info = await api('/api/home');
  if (!window._appUnlocked) return;
  if (!info || info.error) {
    window._appUnlocked = false;
    return;
  }
  // Protected state must load after resume/login and before restoring tabs.
  const license = await api('/api/license/status');
  if (!window._appUnlocked) return;
  if (license && !license.error) {
    window.licensePlan = license.plan || 'free';
    window.licenseEnforce = !!license.enforce;
    try { if (typeof updateLicenseGraceBanner === 'function') updateLicenseGraceBanner(license); } catch {}
  } else {
    delete window.licensePlan;
    delete window.licenseEnforce;
  }
  applyTheme(settings.theme, false);
  try { updateThemeOptions(); } catch {}
  homeDir = info.defaultDirectory || info.workspace || info.home;
  serverPlatform = info.platform || '';
  const hostname = info.hostname || '—';
  document.getElementById('hostname-label').textContent = hostname;
  document.getElementById('hostname-badge').title = hostname + ' — manage SSH & connections';

  // Restore last visited path
  const savedPath = loadCurrentPath();
  const withinWorkspace = info.fullFilesystem !== false || !savedPath || savedPath === homeDir || savedPath.startsWith(homeDir.replace(/[\\/]+$/, '') + (homeDir.includes('\\') ? '\\' : '/'));
  if (savedPath && withinWorkspace) {
    try {
      // Validate saved path is within workspace or full fs is allowed
      currentPath = savedPath;
    } catch(e) {
      currentPath = homeDir;
    }
  } else {
    currentPath = homeDir;
  }

  // Check tmux availability
  const sessInfo = await api('/api/sessions');
  hasTmux = sessInfo.tmux === true;

  // About version (authed endpoint — must run after unlock when authToken is set)
  try { refreshVersion(); } catch {}

  loadFiles(currentPath);
  // Restore a server-mirrored clipboard (copy/cut survives refresh + tabs).
  try { if (typeof hydrateClipboard === 'function') hydrateClipboard(); } catch {}
  renderBookmarks();  restoreTunnels();
  try { if (typeof refreshHosts === 'function') refreshHosts(true); } catch {}
  setupMobileKeys();
  // Keyboard/viewport handling is armed here rather than from a WebSocket
  // onopen: it must work before the first socket opens and must survive a
  // bfcache round-trip, neither of which a reconnect re-arms.
  try { setupVisualViewport(); } catch(e) { console.warn('setupVisualViewport failed:', e); }

  // ── One-time wiring ────────────────────────────────────────────────────
  // Everything below binds global document/window listeners. unlockApp() runs
  // again after sign-out → re-login, and re-running this block stacked
  // duplicate handlers, so a single Ctrl+T opened N tabs and one Escape
  // toggled overlays repeatedly. `_cleanups` is only flushed on pagehide, so
  // it must not be reset here either — the old callbacks are still live.
  if (!window._wiringDone) {
    window._wiringDone = true;
    window._cleanups = window._cleanups || [];
    startScreensaverWatch();
    setupDragDrop();
    setupTabBarDnD();
    setupTabEnhancements();
    setupKeyboardShortcuts();
    startFileWatcher();
    startOpenFileWatcher();
    try { if (typeof startLiveFileEvents === 'function') startLiveFileEvents(); } catch {}
    const onResizeMobileKeys = () => { clearTimeout(window._resizeMkTimer); window._resizeMkTimer = setTimeout(setupMobileKeys, 150); };
    window.addEventListener('resize', onResizeMobileKeys);
    window._cleanups.push(() => window.removeEventListener('resize', onResizeMobileKeys));
    if (!window.webtunMobile) registerSW();
    setupSwipeGestures();
    setupFileListTouch();
    setupFileListClicks();
    setupFileListKeyboard();
    setupFileListContextMenu();
    setupCtxMenuKeyboard();
    setupMoreMenuKeyboard();
    restoreSidebarWidth();
    setupSidebarNarrowObserver();
    setupSidebarResize();
    setupEditorResize();
    setupEditorToolbarDensity();
    window.addEventListener('resize', updateSidebarNarrowClass);
    window.addEventListener('resize', applySidebarWidthToViewport);
    window._cleanups.push(() => window.removeEventListener('resize', updateSidebarNarrowClass));
    window._cleanups.push(() => window.removeEventListener('resize', applySidebarWidthToViewport));
    // Hand an inline/dragged width back to CSS when the tablet range is left.
    try { applySidebarWidthToViewport(); } catch(e) { console.warn(e); }
    document.getElementById('tab-scroll').setAttribute('role', 'tablist');
    document.getElementById('file-list-wrap').setAttribute('role', 'listbox');

    // Arrow-key navigation between tabs when focus is in the tab strip
    document.getElementById('tab-scroll').addEventListener('keydown', e => {
      if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
        e.preventDefault();
        cycleTab(e.key === 'ArrowRight' ? 1 : -1);
        const t = getActiveTab();
        if (t?.el) t.el.focus();
      } else if (e.key === 'Home') {
        e.preventDefault();
        if (tabs.length) { activateTab(tabs[0].id); tabs[0].el.focus(); }
      } else if (e.key === 'End') {
        e.preventDefault();
        if (tabs.length) { activateTab(tabs[tabs.length - 1].id); tabs[tabs.length - 1].el.focus(); }
      }
    });

    // Listen for system theme changes
    const systemThemeMql = window.matchMedia('(prefers-color-scheme: dark)');
    const onSystemThemeChange = () => { if (settings.theme === 'system') applyTheme('system'); };
    systemThemeMql.addEventListener('change', onSystemThemeChange);
    window._cleanups.push(() => systemThemeMql.removeEventListener('change', onSystemThemeChange));
  }

  // Restore tabs from last session, or open a fresh one
  const saved = loadTabState();
  // G10: Tile View persists across reload (mode + columns + zoom target).
  try { if (typeof restoreTilesState === 'function') restoreTilesState(); } catch {}
  if (saved.length > 0) {
    const savedActiveId = saved.activeTabId;
    (async () => {
      // Old restores and new restores share tabCounter space: map saved ids to
      // the fresh runtime ids so the saved active tab can be re-selected.
      const idMap = new Map();
      for (const s of saved) {
        try {
          let t = null;
          if (s.type === 'preview' && s.port) t = newPreviewTab(s.port, s.path || '/', { useRecent: false, auto: !!s.auto, width: s.width || 'full', color: s.color || '', pinned: !!s.pinned });
          // File tabs come back parked: only the saved-active tab is activated
          // below, so a reload does not force the editor panel into a tab.
          else if (s.type === 'file' && s.path) {
            t = newFileTab(s.path, { mount: false, color: s.color || '', pinned: !!s.pinned });
            if (t && s.viewState && typeof s.viewState === 'object') t.viewState = s.viewState;
          }
          else t = newTab(s.title, s.sessionId, undefined, { color: s.color || '', pinned: !!s.pinned });
          if (t) {
            idMap.set(s.id, t.id);
            // Broadcast exclusions survive reloads like pins and colors.
            if (s.noBroadcast) t.broadcastExclude = true;
          }
        } catch (e) { console.warn('Tab restore failed:', e); }
      }
      // Land where the session ended (mapped id), else the last tab — parked
      // file tabs included, so ending on a file tab restores to it.
      const mapped = savedActiveId != null ? idMap.get(savedActiveId) : null;
      const target = (mapped != null && tabs.some(t => t.id === mapped))
        ? tabs.find(t => t.id === mapped)
        : tabs[tabs.length - 1];
      if (target) activateTab(target.id);
    })();
  } else {
    newTab();
  }

  // App/PWA shortcut (?newTerm=1 from the manifest): it had no handler, so the
  // shortcut was just a duplicate of a normal launch.
  try {
    if (new URLSearchParams(location.search).get('newTerm') === '1') newTab();
  } catch {}

  // Same one-time rule as the wiring block above: this reads the live `tabs`
  // array, so it must only ever be registered once.
  if (!window._visibilityWired) {
    window._visibilityWired = true;
    const onVisibilityChange = () => {
      if (document.visibilityState === 'visible') {
        tabs.forEach(tab => {
          if (tab.closed) return;
          if (!tab.ws || tab.ws.readyState !== WebSocket.OPEN) {
            if (!tab.reconnectTimer) {
              if (tab.type === 'term' && !terminalRetryPolicy(tab).stopped) connectWebSocket(tab, true);
            }
          }
        });
      }
    };
    document.addEventListener('visibilitychange', onVisibilityChange);
    window._cleanups.push(() => document.removeEventListener('visibilitychange', onVisibilityChange));

    window.addEventListener('pagehide', () => {
      window._cleanups?.forEach(fn => { try { fn(); } catch(e) { console.warn(e); } });
      window._cleanups = [];
    });

    // BFCache restore (common in iOS WKWebView / Android WebView): pagehide
    // tore down listeners, timers, SSE, and BroadcastChannel; reload cleanly
    // when persisted so the shell never stays half-wired.
    window.addEventListener('pageshow', (e) => {
      if (e && e.persisted) {
        window.location.reload();
      }
    });
  }
}

// ═══════════════════════════════════════════════════════
// API HELPER
// ═══════════════════════════════════════════════════════
async function api(url, opts = {}) {
  const requestToken = authToken;
  opts.headers = opts.headers || {};
  opts.headers['x-pin-token'] = authToken;
  if (typeof opts.body === 'string' && !opts.headers['Content-Type'] && !opts.headers['content-type']) {
    opts.headers['Content-Type'] = 'application/json';
  }
  const timeoutMs = opts.timeout || (typeof url === 'string' && url.includes('/api/git/') ? 65000 : 30000);
  const timeoutCtrl = new AbortController();
  const timeoutId = setTimeout(() => timeoutCtrl.abort(), timeoutMs);
  const userSignal = opts.signal || null;
  const onUserAbort = userSignal ? () => timeoutCtrl.abort() : null;
  if (userSignal && onUserAbort) {
    if (userSignal.aborted) timeoutCtrl.abort();
    else userSignal.addEventListener('abort', onUserAbort, { once: true });
  }
  opts.signal = timeoutCtrl.signal;
  try {
    const r = await fetch(url, opts);
    clearTimeout(timeoutId);
    try { rememberServerPlace(); } catch {}
    // 401 must surface as an error object (never {}) so callers like
    // changePin() can't mistake rejection for success. The token is dead
    // (rotated/revoked): clear it and stop the sockets so tabs don't
    // reconnect-loop behind the lock screen.
    if (!r.ok && r.status === 401) {
      if (requestToken !== authToken) return { error: 'Unauthorized' };
      storeSessionToken('');
      authToken = '';
      showPinScreen();
      return { error: 'Unauthorized' };
    }
    if (!r.ok) { try {
      const body = await r.json();
      // Paid gates answer 402 with { upgrade: true } — nudge once, the
      // caller still gets the error object for its own handling.
      if (r.status === 402 && body && body.upgrade) {
        const msg = window.webtunMobile?.storeBuild
          ? (body.error || 'This feature requires an active server license')
          : (body.error || 'Needs a Pro license') + ' (Settings → Security)';
        try { toast(msg, 'warning'); } catch {}
      }
      return body;
    } catch { return { error: 'Request failed (' + r.status + ')' }; } }
    try { return await r.json(); } catch(e) { console.warn('api() JSON parse error:', e); return {}; }
  } catch(e) {
    clearTimeout(timeoutId);
    if (userSignal?.aborted) throw new DOMException('Aborted', 'AbortError');
    console.warn('api() fetch error:', e);
    if (e && e.name === 'AbortError') return { error: `Request timed out (${Math.round(timeoutMs / 1000)}s)` };
    return { error: 'Network error' };
  } finally {
    clearTimeout(timeoutId);
    if (userSignal && onUserAbort) {
      try { userSignal.removeEventListener('abort', onUserAbort); } catch {}
    }
  }
}

// Hoisted encoder + scratch buffer avoid per-keystroke allocations on hot input paths.
const _wsInputEncoder = new TextEncoder();
const _wsInputScratch = new Uint8Array(65536);

// Send terminal input in ≤60KB frames (server caps input per message).
// Splits on char boundaries, never inside a surrogate pair.
function sendWsInput(ws, text) {
  if (!ws || ws.readyState !== WebSocket.OPEN || !text) return;
  const CHUNK_CHARS = 15000; // ~45KB worst case, safely under the cap
  // Fast path for normal single-chunk keystrokes / short pastes
  if (text.length <= CHUNK_CHARS && typeof _wsInputEncoder.encodeInto === 'function') {
    _wsInputScratch[0] = 0x00;
    const { written } = _wsInputEncoder.encodeInto(text, _wsInputScratch.subarray(1));
    ws.send(_wsInputScratch.subarray(0, 1 + written));
    return;
  }
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + CHUNK_CHARS, text.length);
    if (end < text.length) {
      const c = text.charCodeAt(end - 1);
      if (c >= 0xD800 && c <= 0xDBFF) end--;
      if (end <= i) end = i + 1;
    }
    const slice = text.slice(i, end);
    if (typeof _wsInputEncoder.encodeInto === 'function') {
      _wsInputScratch[0] = 0x00;
      const { written } = _wsInputEncoder.encodeInto(slice, _wsInputScratch.subarray(1));
      ws.send(_wsInputScratch.subarray(0, 1 + written));
    } else {
      const enc = _wsInputEncoder.encode(slice);
      const buf = new Uint8Array(1 + enc.length);
      buf[0] = 0x00; buf.set(enc, 1);
      ws.send(buf.buffer);
    }
    i = end;
  }
}

function escHtml(str) {
  if (typeof str !== 'string') return '';
  return str.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function esc(str) {
  return escHtml(str == null ? '' : String(str));
}

// Strip ANSI escapes, invisible/zero-width/bidi/BOM chars, and ASCII control chars from copied URLs.
function cleanCopyUrl(raw) {
  if (raw == null) return '';
  return String(raw)
    .replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u206F\uFEFF]/g, '')
    .replace(/[\u0000-\u001F\u007F]/g, '')
    .trim();
}

function normalizeTunnelUrl(input) {
  const candidates = (input && typeof input === 'object')
    ? [input.tunnelUrl, input.url, input.publicUrl, input.hostname]
    : [input];
  for (const raw of candidates) {
    let val = cleanCopyUrl(raw);
    if (!val) continue;
    // Only prepend https:// for bare hostnames — never produce https://https://
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(val)) {
      if (/\s/.test(val) || !/[.:]/.test(val)) continue;
      val = 'https://' + val.replace(/^\/+/, '');
    }
    try {
      const parsed = new URL(val);
      if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') continue;
      return val;
    } catch {}
  }
  return '';
}

function copyFallback(text) {
  const val = text == null ? '' : String(text);
  if (!val) return false;
  const prevFocus = document.activeElement;
  const ta = document.createElement('textarea');
  ta.value = val;
  ta.readOnly = true;
  ta.setAttribute('aria-hidden', 'true');
  ta.style.cssText = 'position:fixed;top:0;left:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;';
  document.body.appendChild(ta);
  let ok = false;
  try {
    ta.focus({ preventScroll: true });
    ta.select();
    ta.setSelectionRange(0, val.length);
    ok = !!document.execCommand('copy');
  } catch {
    ok = false;
  } finally {
    ta.remove();
    try { if (prevFocus && typeof prevFocus.focus === 'function') prevFocus.focus({ preventScroll: true }); } catch {}
  }
  return ok;
}

async function writeClipboardText(text) {
  const val = text == null ? '' : String(text);
  if (!val) return false;
  try {
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      await navigator.clipboard.writeText(val);
      return true;
    }
  } catch {}
  return copyFallback(val);
}

function copyText(text, opts = {}) {
  const val = opts.url ? cleanCopyUrl(text) : (text == null ? '' : String(text));
  if (!val) {
    if (!opts.silent) { try { toast('Nothing to copy', 'warning'); } catch {} }
    return Promise.resolve(false);
  }
  return writeClipboardText(val).then(ok => {
    if (!opts.silent) {
      if (ok) {
        try { toast(opts.message || 'Copied', opts.type || 'success', opts.toastOpts); } catch {}
      } else {
        try { toast('Copy failed', 'error', opts.toastOpts); } catch {}
      }
    }
    return ok;
  });
}


// Declarative controls owned by this feature.
uiActions.register("keydown", {
  "submit-pin": function (event) { if(event.key==='Enter'){event.preventDefault();return submitPin();} },
});
uiActions.register("input", {
  "clear-pin-error": function () {
    const e = document.getElementById('pin-error');
    if (e) e.textContent = '';
    const pinEl = document.getElementById('pin-input');
    document.getElementById('pin-screen')?.classList.remove('pin-error');
    updatePinApertureUI(pinEl ? pinEl.value.length : 0);
  },
});
// A real form submit (password-manager autofill, mobile Go key) unlocks too.
// The click/Enter paths run first and setBtnBusy disables Unlock synchronously,
// so the submit that follows a button click returns early in submitPin().
document.getElementById('pin-box')?.addEventListener('submit', e => { e.preventDefault(); submitPin(); });
const _pinInputCapsEl = document.getElementById('pin-input');
if (_pinInputCapsEl) {
  _pinInputCapsEl.addEventListener('keydown', updatePinCapsHint);
  _pinInputCapsEl.addEventListener('keyup', updatePinCapsHint);
  _pinInputCapsEl.addEventListener('focus', updatePinCapsHint);
  _pinInputCapsEl.addEventListener('blur', () => updatePinCapsHint(null));
}
syncPinThemeBtn();
uiActions.register("click", {
  "submit-pin": function (event) { return submitPin(); },
  "cancel-pending-login": function () { return cancelPendingLogin(); },
  "toggle-pin-visibility": function (event) { return togglePinVisibility(); },
  "toggle-pin-theme": function (event) { return togglePinTheme(); },
  "retry-server-now": function (event) { return retryServerNow(); },
  "open-last-server": function (event) { return openLastServer(); },
  "sign-out": function (event) { return signOut(); },
  "lock-app": function (event) { return lockApp(); },
});
