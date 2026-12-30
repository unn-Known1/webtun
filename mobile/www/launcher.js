/* WebTun Mobile Host Launcher — zero external dependencies, strict origin validation. */
(function (root) {
  'use strict';

  const STORAGE_HOSTS_KEY = 'webtun.mobile.hosts.v1';
  const STORAGE_PREFS_KEY = 'webtun.mobile.prefs.v1';
  const COLOR_OPTIONS = ['#7aa2f7', '#9ece6a', '#bb9af7', '#e0af68', '#7dcfff', '#f7768e'];

  function validateServerUrl(raw, opts) {
    const allowHttp = Boolean(opts && opts.allowHttp);
    if (typeof raw !== 'string') {
      return { ok: false, error: 'Enter a valid server URL.' };
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: false, error: 'Enter a server URL.' };
    }
    let parsed;
    try {
      parsed = new URL(trimmed);
    } catch {
      return { ok: false, error: 'URL is not valid. Include https:// and a hostname.' };
    }
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'https:' && proto !== 'http:') {
      return { ok: false, error: 'Only https:// (or local http://) server URLs are allowed.' };
    }
    if (parsed.username || parsed.password) {
      return { ok: false, error: 'Embedded credentials (user:pass@) are not allowed in server URLs.' };
    }
    const blockedKeys = ['pin', 'token', 'access_token', 'auth', 'safetoken'];
    for (const key of parsed.searchParams.keys()) {
      if (blockedKeys.includes(key.toLowerCase())) {
        return { ok: false, error: 'PINs and tokens must never be included in server URLs.' };
      }
    }
    const isLocalHost = parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1';
    if (proto === 'http:' && !isLocalHost && !allowHttp) {
      return {
        ok: false,
        needsHttpConfirm: true,
        error: 'HTTPS is strongly recommended. Enable "Allow plain HTTP" only for trusted LAN/VPN hosts.',
      };
    }
    const cleanOrigin = parsed.origin;
    return {
      ok: true,
      url: cleanOrigin,
      origin: cleanOrigin,
      hostname: parsed.hostname,
      isHttp: proto === 'http:',
      isLocalHost,
    };
  }

  function sanitizeLabel(raw, fallback) {
    const clean = String(raw || '')
      .replace(/[\u0000-\u001F\u007F]/g, '')
      .trim()
      .slice(0, 64);
    return clean || fallback || 'WebTun Server';
  }

  function parsePairingLink(raw) {
    if (typeof raw !== 'string') {
      return { ok: false, error: 'Invalid pairing link.' };
    }
    const trimmed = raw.trim();
    if (!trimmed) {
      return { ok: false, error: 'Empty pairing link.' };
    }
    if (trimmed.toLowerCase().startsWith('webtun://')) {
      let parsed;
      try {
        parsed = new URL(trimmed);
      } catch {
        return { ok: false, error: 'Malformed webtun:// pairing link.' };
      }
      if (parsed.hostname.toLowerCase() !== 'connect') {
        return { ok: false, error: 'Unsupported pairing link action.' };
      }
      if (parsed.searchParams.get('shortcut') === 'newTerm') {
        return { ok: true, shortcut: 'newTerm' };
      }
      const forbidden = ['pin', 'token', 'access_token', 'auth', 'safetoken'];
      for (const key of parsed.searchParams.keys()) {
        if (forbidden.includes(key.toLowerCase())) {
          return { ok: false, error: 'Pairing links must never include PINs or tokens.' };
        }
      }
      const targetUrl = parsed.searchParams.get('url') || '';
      const check = validateServerUrl(targetUrl, { allowHttp: true });
      if (!check.ok) return check;
      const name = sanitizeLabel(parsed.searchParams.get('name'), check.hostname);
      return {
        ok: true,
        url: check.origin,
        origin: check.origin,
        name,
        isHttp: check.isHttp,
        isLocalHost: check.isLocalHost,
      };
    }
    // Plain URL fallback when scanning a URL QR directly
    const check = validateServerUrl(trimmed, { allowHttp: true });
    if (!check.ok) return check;
    return {
      ok: true,
      url: check.origin,
      origin: check.origin,
      name: sanitizeLabel('', check.hostname),
      isHttp: check.isHttp,
      isLocalHost: check.isLocalHost,
    };
  }

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = {
      validateServerUrl,
      parsePairingLink,
      sanitizeLabel,
      COLOR_OPTIONS,
    };
  }

  if (typeof document === 'undefined' || !root.window) {
    return;
  }

  const cap = root.Capacitor || null;
  const plugins = (cap && cap.Plugins) || {};
  const nativeBridge = root.webtunMobile || null;

  const state = {
    hosts: [],
    prefs: {
      theme: 'dark',
      biometricGrace: 'off',
      autoConnectLast: false,
      lastHostId: '',
      lastBackgroundAt: 0,
    },
    probeResults: Object.create(null),
    selectedColor: COLOR_OPTIONS[0],
    pendingPair: null,
    filter: '',
    locked: false,
    autoConnectAttempted: false,
  };

  function el(id) {
    return document.getElementById(id);
  }

  let toastTimer = null;
  function showToast(msg) {
    const t = el('toast');
    if (!t) return;
    t.textContent = msg;
    t.classList.remove('hidden');
    if (toastTimer) clearTimeout(toastTimer);
    toastTimer = setTimeout(() => t.classList.add('hidden'), 3200);
  }

  async function secureGet(key) {
    if (plugins.SecureStorage && typeof plugins.SecureStorage.get === 'function') {
      try {
        const res = await plugins.SecureStorage.get(key);
        if (res && typeof res.value === 'string') return res.value;
        return typeof res === 'string' ? res : null;
      } catch {
        return null;
      }
    }
    try {
      return root.localStorage.getItem(key);
    } catch {
      return null;
    }
  }

  async function secureSet(key, value) {
    if (plugins.SecureStorage && typeof plugins.SecureStorage.set === 'function') {
      try {
        await plugins.SecureStorage.set(key, value);
        return;
      } catch {
        // Fallback only in environments where Keystore/Keychain is unavailable (e.g. web preview)
      }
    }
    try {
      root.localStorage.setItem(key, value);
    } catch {}
  }

  async function loadData() {
    try {
      const rawHosts = await secureGet(STORAGE_HOSTS_KEY);
      if (rawHosts) {
        const parsed = JSON.parse(rawHosts);
        if (Array.isArray(parsed)) {
          state.hosts = parsed.filter((h) => h && typeof h.id === 'string' && typeof h.url === 'string');
        }
      }
    } catch {
      state.hosts = [];
    }
    try {
      const rawPrefs = await secureGet(STORAGE_PREFS_KEY);
      if (rawPrefs) {
        const parsed = JSON.parse(rawPrefs);
        if (parsed && typeof parsed === 'object') {
          state.prefs = Object.assign({}, state.prefs, parsed);
        }
      }
    } catch {}
  }

  async function saveHosts() {
    await secureSet(STORAGE_HOSTS_KEY, JSON.stringify(state.hosts));
  }

  async function savePrefs() {
    await secureSet(STORAGE_PREFS_KEY, JSON.stringify(state.prefs));
  }

  function applyTheme(theme) {
    const t = theme === 'light' ? 'light' : 'dark';
    state.prefs.theme = t;
    document.documentElement.setAttribute('data-theme', t);
    if (plugins.StatusBar) {
      try {
        Promise.resolve(plugins.StatusBar.setStyle({ style: t === 'dark' ? 'DARK' : 'LIGHT' })).catch(() => {});
        Promise.resolve(plugins.StatusBar.setBackgroundColor({ color: t === 'dark' ? '#1a1b26' : '#f9f9fb' })).catch(() => {});
      } catch {}
    }
  }

  function formatRelativeTime(ts) {
    if (!ts) return 'Never connected';
    const diff = Math.max(0, Date.now() - ts);
    const mins = Math.floor(diff / 60000);
    if (mins < 1) return 'Just now';
    if (mins < 60) return mins + 'm ago';
    const hrs = Math.floor(mins / 60);
    if (hrs < 24) return hrs + 'h ago';
    return Math.floor(hrs / 24) + 'd ago';
  }

  async function probeHost(host) {
    state.probeResults[host.id] = { state: 'checking' };
    renderHosts();
    const target = host.url.replace(/\/+$/, '') + '/api/auth/required';
    const start = Date.now();
    try {
      if (nativeBridge && typeof nativeBridge.probeHost === 'function') {
        const r = await nativeBridge.probeHost(host.url);
        state.probeResults[host.id] = r && r.online
          ? { state: 'online', ms: r.ms ?? (Date.now() - start) }
          : { state: 'offline', error: (r && r.error) || 'Unreachable' };
      } else if (plugins.CapacitorHttp && typeof plugins.CapacitorHttp.request === 'function') {
        const res = await plugins.CapacitorHttp.request({
          method: 'GET',
          url: target,
          connectTimeout: 5000,
          readTimeout: 5000,
        });
        const ok = res && res.status >= 200 && res.status < 400;
        state.probeResults[host.id] = ok
          ? { state: 'online', ms: Date.now() - start }
          : { state: 'offline', error: 'HTTP ' + (res ? res.status : '?') };
      } else {
        const ctrl = new AbortController();
        const timer = setTimeout(() => ctrl.abort(), 5000);
        const res = await fetch(target, { signal: ctrl.signal, cache: 'no-store' });
        clearTimeout(timer);
        state.probeResults[host.id] = res.ok
          ? { state: 'online', ms: Date.now() - start }
          : { state: 'offline', error: 'HTTP ' + res.status };
      }
    } catch (err) {
      state.probeResults[host.id] = {
        state: 'offline',
        error: err && err.name === 'AbortError' ? 'Timed out' : 'Unreachable',
      };
    }
    renderHosts();
  }

  function probeAllHosts() {
    state.hosts.forEach((h) => {
      probeHost(h);
    });
  }

  async function connectHost(host, opts) {
    const isAndroidStore = Boolean(nativeBridge && nativeBridge.platform === 'android' && nativeBridge.storeBuild === true);
    const check = validateServerUrl(host.url, { allowHttp: !isAndroidStore && Boolean(host.allowLocalHttp) });
    if (!check.ok) {
      const msg = isAndroidStore && check.needsHttpConfirm
        ? 'The Play Store build requires HTTPS for remote servers (use Cloudflare Tunnel, Tailscale MagicDNS, or Caddy).'
        : check.error;
      el('offline-banner-text').textContent = msg;
      el('offline-banner').classList.remove('hidden');
      return;
    }
    host.lastConnectedAt = Date.now();
    state.prefs.lastHostId = host.id;
    await saveHosts();
    await savePrefs();
    el('offline-banner').classList.add('hidden');
    const targetUrl = (opts && opts.newTerm) ? (check.origin + '/?newTerm=1') : check.origin;
    if (nativeBridge && typeof nativeBridge.switchHost === 'function') {
      try {
        await nativeBridge.switchHost(targetUrl);
        return;
      } catch (err) {
        el('offline-banner-text').textContent = 'Could not open server: ' + ((err && err.message) || 'Unknown error');
        el('offline-banner').classList.remove('hidden');
        return;
      }
    }
    root.location.assign(targetUrl);
  }

  function renderColorPicker() {
    const wrap = el('color-picker');
    if (!wrap) return;
    wrap.textContent = '';
    COLOR_OPTIONS.forEach((color) => {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'color-dot' + (state.selectedColor === color ? ' selected' : '');
      btn.style.background = color;
      btn.setAttribute('role', 'radio');
      btn.setAttribute('aria-checked', String(state.selectedColor === color));
      btn.setAttribute('aria-label', 'Color ' + color);
      btn.addEventListener('click', () => {
        state.selectedColor = color;
        renderColorPicker();
      });
      wrap.appendChild(btn);
    });
  }

  function renderHosts() {
    const list = el('host-list');
    const empty = el('empty-state');
    const searchWrap = el('search-wrap');
    if (!list || !empty) return;

    list.textContent = '';
    const hasHosts = state.hosts.length > 0;
    empty.classList.toggle('hidden', hasHosts);
    searchWrap.classList.toggle('hidden', state.hosts.length < 2);

    const q = state.filter.trim().toLowerCase();
    const filtered = state.hosts.filter((h) => {
      if (!q) return true;
      return (
        h.name.toLowerCase().includes(q) ||
        h.url.toLowerCase().includes(q) ||
        String(h.group || '').toLowerCase().includes(q)
      );
    });

    if (hasHosts && filtered.length === 0) {
      const none = document.createElement('p');
      none.className = 'muted small';
      none.textContent = 'No servers match "' + state.filter + '".';
      list.appendChild(none);
      return;
    }

    const groups = new Map();
    filtered.forEach((h) => {
      const key = String(h.group || '').trim() || '';
      if (!groups.has(key)) groups.set(key, []);
      groups.get(key).push(h);
    });

    for (const [groupName, items] of groups.entries()) {
      if (groupName) {
        const label = document.createElement('div');
        label.className = 'group-label';
        label.textContent = groupName;
        list.appendChild(label);
      }
      items
        .slice()
        .sort((a, b) => (b.lastConnectedAt || 0) - (a.lastConnectedAt || 0))
        .forEach((host) => {
          const card = document.createElement('div');
          card.className = 'host-card';
          card.setAttribute('role', 'button');
          card.setAttribute('tabindex', '0');

          const swatch = document.createElement('div');
          swatch.className = 'host-swatch';
          swatch.style.background = COLOR_OPTIONS.includes(host.color) ? host.color : COLOR_OPTIONS[0];
          card.appendChild(swatch);

          const main = document.createElement('div');
          main.className = 'host-main';

          const nameRow = document.createElement('div');
          nameRow.className = 'host-name-row';

          const dot = document.createElement('span');
          const probe = state.probeResults[host.id] || {};
          dot.className = 'status-dot' + (probe.state ? ' ' + probe.state : '');
          nameRow.appendChild(dot);

          const name = document.createElement('span');
          name.className = 'host-name';
          name.textContent = host.name;
          nameRow.appendChild(name);
          main.appendChild(nameRow);

          const urlEl = document.createElement('div');
          urlEl.className = 'host-url';
          urlEl.textContent = host.url;
          main.appendChild(urlEl);

          const meta = document.createElement('div');
          meta.className = 'host-meta';
          const statusText = probe.state === 'online'
            ? (probe.ms + ' ms')
            : probe.state === 'checking'
              ? 'Checking...'
              : probe.state === 'offline'
                ? (probe.error || 'Offline')
                : 'Tap to connect';
          const sSpan = document.createElement('span');
          sSpan.textContent = statusText;
          meta.appendChild(sSpan);

          const lastSpan = document.createElement('span');
          lastSpan.textContent = formatRelativeTime(host.lastConnectedAt);
          meta.appendChild(lastSpan);
          main.appendChild(meta);
          card.appendChild(main);

          const actions = document.createElement('div');
          actions.className = 'host-actions';
          const editBtn = document.createElement('button');
          editBtn.type = 'button';
          editBtn.className = 'icon-btn';
          editBtn.setAttribute('aria-label', 'Edit ' + host.name);
          editBtn.textContent = '\u22EE';
          editBtn.addEventListener('click', (e) => {
            e.stopPropagation();
            openHostModal(host);
          });
          actions.appendChild(editBtn);
          card.appendChild(actions);

          card.addEventListener('click', () => connectHost(host));
          card.addEventListener('keydown', (e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              connectHost(host);
            }
          });
          list.appendChild(card);
        });
    }
  }

  function openHostModal(host) {
    const editing = Boolean(host);
    el('host-modal-title').textContent = editing ? 'Edit Server' : 'Add Server';
    el('host-id').value = editing ? host.id : '';
    el('host-name').value = editing ? host.name : '';
    el('host-url').value = editing ? host.url : '';
    el('host-group').value = editing ? (host.group || '') : '';
    const isAndroidStore = Boolean(nativeBridge && nativeBridge.platform === 'android' && nativeBridge.storeBuild === true);
    const httpCb = el('host-allow-http');
    httpCb.checked = editing && !isAndroidStore ? Boolean(host.allowLocalHttp) : false;
    httpCb.disabled = isAndroidStore;
    const httpRow = httpCb.closest('.checkbox-row');
    if (httpRow) {
      const lbl = httpRow.querySelector('span');
      if (lbl) {
        lbl.textContent = isAndroidStore
          ? 'Plain HTTP is disabled in the Play Store build (use HTTPS or localhost)'
          : 'Allow plain HTTP for this local host (not recommended outside VPN/LAN)';
      }
    }
    state.selectedColor = editing && COLOR_OPTIONS.includes(host.color) ? host.color : COLOR_OPTIONS[0];
    el('host-delete-btn').classList.toggle('hidden', !editing);
    el('host-form-error').classList.add('hidden');
    renderColorPicker();
    el('host-modal').classList.remove('hidden');
    el('host-name').focus();
  }

  function closeHostModal() {
    el('host-modal').classList.add('hidden');
  }

  function openConfirmOriginModal(parsed) {
    state.pendingPair = parsed;
    el('confirm-origin-name').textContent = parsed.name;
    el('confirm-origin-url').textContent = parsed.origin;
    const warn = el('confirm-origin-warning');
    const isAndroidStore = Boolean(nativeBridge && nativeBridge.platform === 'android' && nativeBridge.storeBuild === true);
    const blockedHttp = isAndroidStore && parsed.isHttp && !parsed.isLocalHost;
    const openBtn = el('confirm-origin-open');
    const saveBtn = el('confirm-origin-save');
    if (openBtn) openBtn.disabled = blockedHttp;
    if (saveBtn) saveBtn.disabled = blockedHttp;
    if (blockedHttp) {
      warn.textContent = 'Blocked on Play Store build: remote servers must use HTTPS (use Cloudflare Tunnel, Tailscale MagicDNS, or Caddy).';
      warn.classList.remove('hidden');
    } else if (parsed.isHttp && !parsed.isLocalHost) {
      warn.textContent = 'Warning: this server uses unencrypted HTTP. Use HTTPS (Tailscale MagicDNS or Cloudflare Tunnel) whenever possible.';
      warn.classList.remove('hidden');
    } else {
      warn.classList.add('hidden');
    }
    el('confirm-origin-modal').classList.remove('hidden');
  }

  function closeConfirmOriginModal() {
    state.pendingPair = null;
    el('confirm-origin-modal').classList.add('hidden');
  }

  async function savePairedHost(shouldConnect) {
    if (!state.pendingPair) return;
    const p = state.pendingPair;
    closeConfirmOriginModal();
    const isAndroidStore = Boolean(nativeBridge && nativeBridge.platform === 'android' && nativeBridge.storeBuild === true);
    if (isAndroidStore && p.isHttp && !p.isLocalHost) {
      showToast('The Play Store build requires HTTPS for remote servers.');
      return;
    }
    let existing = state.hosts.find((h) => h.url === p.origin);
    if (!existing) {
      existing = {
        id: 'h_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7),
        name: p.name,
        url: p.origin,
        group: '',
        color: COLOR_OPTIONS[state.hosts.length % COLOR_OPTIONS.length],
        allowLocalHttp: Boolean(!isAndroidStore && p.isHttp),
        lastConnectedAt: 0,
      };
      state.hosts.push(existing);
    } else if (p.name) {
      existing.name = p.name;
    }
    await saveHosts();
    renderHosts();
    probeHost(existing);
    if (shouldConnect) {
      await connectHost(existing);
    } else {
      showToast('Server saved: ' + existing.name);
    }
  }

  async function startQrScan() {
    if (!plugins.BarcodeScanner || typeof plugins.BarcodeScanner.scan !== 'function') {
      showToast('Camera QR scanner is available in the installed Android/iOS app.');
      openHostModal(null);
      return;
    }
    try {
      const perm = await plugins.BarcodeScanner.requestPermissions();
      if (perm && perm.camera !== 'granted' && perm.camera !== 'limited') {
        showToast('Camera permission is required to scan a pairing QR code.');
        return;
      }
      if (typeof plugins.BarcodeScanner.isGoogleBarcodeScannerModuleAvailable === 'function') {
        try {
          const avail = await plugins.BarcodeScanner.isGoogleBarcodeScannerModuleAvailable();
          if (avail && avail.available === false && typeof plugins.BarcodeScanner.installGoogleBarcodeScannerModule === 'function') {
            showToast('Installing barcode scanner component...');
            await plugins.BarcodeScanner.installGoogleBarcodeScannerModule();
          }
        } catch {}
      }
      const res = await plugins.BarcodeScanner.scan();
      const first = res && Array.isArray(res.barcodes) ? res.barcodes[0] : null;
      const raw = first && (first.rawValue || first.displayValue || '');
      if (!raw) return;
      const parsed = parsePairingLink(raw);
      if (!parsed.ok) {
        showToast(parsed.error || 'Invalid QR code.');
        return;
      }
      if (parsed.shortcut === 'newTerm') {
        handleShortcutNewTerm();
        return;
      }
      openConfirmOriginModal(parsed);
    } catch (err) {
      showToast('QR scan cancelled or unavailable.');
    }
  }

  function openSettingsModal() {
    el('biometric-grace').value = state.prefs.biometricGrace || 'off';
    el('auto-connect-last').checked = Boolean(state.prefs.autoConnectLast);
    el('settings-status').classList.add('hidden');
    el('settings-modal').classList.remove('hidden');
  }

  function closeSettingsModal() {
    el('settings-modal').classList.add('hidden');
  }

  async function promptBiometricUnlock() {
    const bio = plugins.BiometricAuth;
    if (!bio || typeof bio.authenticate !== 'function') {
      state.locked = false;
      el('lock-screen').classList.add('hidden');
      return true;
    }
    el('lock-error').classList.add('hidden');
    try {
      await bio.authenticate({
        reason: 'Unlock WebTun saved servers',
        allowDeviceCredential: true,
      });
      state.locked = false;
      el('lock-screen').classList.add('hidden');
      return true;
    } catch {
      el('lock-error').textContent = 'Authentication was cancelled or failed. Try again.';
      el('lock-error').classList.remove('hidden');
      return false;
    }
  }

  function handleShortcutNewTerm() {
    const last = state.hosts.find((h) => h.id === state.prefs.lastHostId) || state.hosts[0];
    if (!last) {
      showToast('Add a server first to launch a terminal.');
      openHostModal(null);
      return;
    }
    connectHost(last, { newTerm: true });
  }

  function syncNativeBiometricPolicy() {
    if (nativeBridge && typeof nativeBridge.setBiometricGrace === 'function') {
      try {
        Promise.resolve(nativeBridge.setBiometricGrace(state.prefs.biometricGrace || 'off')).catch(() => {});
      } catch {}
    }
  }

  function handleIncomingUrl(rawUrl) {
    if (!rawUrl) return;
    const parsed = parsePairingLink(rawUrl);
    if (!parsed.ok) {
      showToast(parsed.error || 'Invalid pairing link.');
      return;
    }
    if (parsed.shortcut === 'newTerm') {
      handleShortcutNewTerm();
      return;
    }
    openConfirmOriginModal(parsed);
  }

  function bindEvents() {
    el('add-host-btn').addEventListener('click', () => openHostModal(null));
    el('empty-add-btn').addEventListener('click', () => openHostModal(null));
    el('scan-qr-btn').addEventListener('click', startQrScan);
    el('empty-qr-btn').addEventListener('click', startQrScan);
    el('probe-all-btn').addEventListener('click', probeAllHosts);
    el('theme-toggle-btn').addEventListener('click', async () => {
      applyTheme(state.prefs.theme === 'dark' ? 'light' : 'dark');
      await savePrefs();
    });
    el('settings-btn').addEventListener('click', openSettingsModal);
    el('settings-modal-close').addEventListener('click', closeSettingsModal);
    el('settings-done-btn').addEventListener('click', closeSettingsModal);
    el('host-modal-close').addEventListener('click', closeHostModal);
    el('host-cancel-btn').addEventListener('click', closeHostModal);
    el('confirm-origin-close').addEventListener('click', closeConfirmOriginModal);
    el('confirm-origin-cancel').addEventListener('click', closeConfirmOriginModal);
    el('confirm-origin-save').addEventListener('click', () => savePairedHost(false));
    el('confirm-origin-open').addEventListener('click', () => savePairedHost(true));
    el('unlock-btn').addEventListener('click', promptBiometricUnlock);
    el('offline-retry-btn').addEventListener('click', probeAllHosts);

    el('search-input').addEventListener('input', (e) => {
      state.filter = e.target.value || '';
      renderHosts();
    });

    el('host-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const id = el('host-id').value;
      const urlRaw = el('host-url').value;
      const isAndroidStore = Boolean(nativeBridge && nativeBridge.platform === 'android' && nativeBridge.storeBuild === true);
      const allowHttp = !isAndroidStore && el('host-allow-http').checked;
      const check = validateServerUrl(urlRaw, { allowHttp });
      const errEl = el('host-form-error');
      if (!check.ok) {
        errEl.textContent = isAndroidStore && check.needsHttpConfirm
          ? 'The Play Store build requires HTTPS for remote servers (use Cloudflare Tunnel, Tailscale MagicDNS, or Caddy).'
          : check.error;
        errEl.classList.remove('hidden');
        return;
      }
      errEl.classList.add('hidden');
      const record = {
        id: id || ('h_' + Date.now().toString(36) + '_' + Math.random().toString(36).slice(2, 7)),
        name: sanitizeLabel(el('host-name').value, check.hostname),
        url: check.origin,
        group: sanitizeLabel(el('host-group').value, '').slice(0, 32),
        color: state.selectedColor,
        allowLocalHttp: Boolean(!isAndroidStore && (allowHttp || check.isHttp)),
        lastConnectedAt: 0,
      };
      const idx = state.hosts.findIndex((h) => h.id === record.id);
      if (idx >= 0) {
        record.lastConnectedAt = state.hosts[idx].lastConnectedAt || 0;
        state.hosts[idx] = record;
      } else {
        state.hosts.push(record);
      }
      await saveHosts();
      closeHostModal();
      renderHosts();
      probeHost(record);
      showToast('Saved ' + record.name);
    });

    el('host-delete-btn').addEventListener('click', async () => {
      const id = el('host-id').value;
      if (!id) return;
      state.hosts = state.hosts.filter((h) => h.id !== id);
      if (state.prefs.lastHostId === id) state.prefs.lastHostId = '';
      await saveHosts();
      await savePrefs();
      closeHostModal();
      renderHosts();
      showToast('Server removed');
    });

    el('biometric-grace').addEventListener('change', async (e) => {
      state.prefs.biometricGrace = e.target.value;
      await savePrefs();
      syncNativeBiometricPolicy();
    });

    el('auto-connect-last').addEventListener('change', async (e) => {
      state.prefs.autoConnectLast = e.target.checked;
      await savePrefs();
    });

    el('clear-cache-btn').addEventListener('click', async () => {
      const status = el('settings-status');
      try {
        if (nativeBridge && typeof nativeBridge.clearCache === 'function') {
          await nativeBridge.clearCache();
        }
        if (root.caches && typeof root.caches.keys === 'function') {
          const keys = await root.caches.keys();
          await Promise.all(keys.map((k) => root.caches.delete(k)));
        }
        status.textContent = 'WebView cache cleared.';
      } catch {
        status.textContent = 'Cache could not be cleared right now.';
      }
      status.classList.remove('hidden');
    });

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return;
      if (!el('confirm-origin-modal').classList.contains('hidden')) closeConfirmOriginModal();
      else if (!el('host-modal').classList.contains('hidden')) closeHostModal();
      else if (!el('settings-modal').classList.contains('hidden')) closeSettingsModal();
    });

    if (plugins.App && typeof plugins.App.addListener === 'function') {
      plugins.App.addListener('appUrlOpen', (data) => {
        if (data && data.url) handleIncomingUrl(data.url);
      });
      plugins.App.addListener('appStateChange', async (appState) => {
        if (!appState.isActive) {
          state.prefs.lastBackgroundAt = Date.now();
          await savePrefs();
          return;
        }
        const grace = state.prefs.biometricGrace;
        if (grace !== 'off' && state.prefs.lastBackgroundAt > 0) {
          const elapsed = (Date.now() - state.prefs.lastBackgroundAt) / 1000;
          if (elapsed >= Number(grace)) {
            state.locked = true;
            el('lock-screen').classList.remove('hidden');
            await promptBiometricUnlock();
          }
        }
      });
      plugins.App.addListener('backButton', () => {
        if (!el('confirm-origin-modal').classList.contains('hidden')) closeConfirmOriginModal();
        else if (!el('host-modal').classList.contains('hidden')) closeHostModal();
        else if (!el('settings-modal').classList.contains('hidden')) closeSettingsModal();
        else if (typeof plugins.App.exitApp === 'function') plugins.App.exitApp();
      });
    }
  }

  async function init() {
    await loadData();
    applyTheme(state.prefs.theme);
    if (nativeBridge && nativeBridge.appVersion) {
      el('app-version').textContent = 'v' + nativeBridge.appVersion + ' · Host Launcher';
    }
    bindEvents();
    syncNativeBiometricPolicy();
    renderHosts();

    // Check for offline redirect reason passed by native shell
    const params = new URLSearchParams(root.location.search);
    const offlineMsg = params.get('offline');
    if (offlineMsg) {
      el('offline-banner-text').textContent = offlineMsg.slice(0, 140);
      el('offline-banner').classList.remove('hidden');
    }
    const pairParam = params.get('pair');
    if (pairParam) {
      handleIncomingUrl(pairParam);
    }

    if (state.prefs.biometricGrace && state.prefs.biometricGrace !== 'off' && state.hosts.length > 0) {
      state.locked = true;
      el('lock-screen').classList.remove('hidden');
      const ok = await promptBiometricUnlock();
      if (!ok) return;
    }

    probeAllHosts();

    if (
      !state.autoConnectAttempted &&
      !offlineMsg &&
      !pairParam &&
      state.prefs.autoConnectLast &&
      state.prefs.lastHostId
    ) {
      state.autoConnectAttempted = true;
      const last = state.hosts.find((h) => h.id === state.prefs.lastHostId);
      if (last) {
        await connectHost(last);
      }
    }
  }

  document.addEventListener('DOMContentLoaded', init);
})(typeof globalThis !== 'undefined' ? globalThis : window);
