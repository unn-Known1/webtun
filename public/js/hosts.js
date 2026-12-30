// ── Multi-Server Hub ──
// Manages saved WebTun server bookmarks (/api/hosts + safeStorage mirror),
// health checks (/api/hosts/ping or Electron IPC), version drift indicators,
// browser-memory-only unlocked remote tokens, and confirmed batch snippet execution.
const HOSTS_STORAGE_KEY = 'wt-hosts';
let savedHosts = [];
let hostHealthMap = new Map(); // id -> { online, ms, version, checking }
// Strictly browser-memory only — NEVER persisted to safeStorage or primary server disk.
const _hostSessionTokens = new Map(); // id -> token string
window._clearHostSessionTokens = function () { _hostSessionTokens.clear(); };

function _loadLocalHosts() {
  try {
    const parsed = JSON.parse(safeStorage.getItem(HOSTS_STORAGE_KEY) || '[]');
    if (Array.isArray(parsed)) return parsed;
  } catch {}
  return [];
}

function _saveLocalHosts(list) {
  safeStorage.setItem(HOSTS_STORAGE_KEY, JSON.stringify(list || []));
}

function _localVersionClean() {
  const el = document.getElementById('about-version');
  return el ? el.textContent.trim().replace(/^v/i, '') : '';
}

function _hasVersionDrift(remoteVer) {
  const localVer = _localVersionClean();
  const rem = String(remoteVer || '').trim().replace(/^v/i, '');
  return !!(localVer && rem && localVer !== rem);
}

async function refreshHosts(silent) {
  savedHosts = _loadLocalHosts();
  try {
    const r = await api('/api/hosts');
    if (Array.isArray(r.hosts)) {
      savedHosts = r.hosts;
      _saveLocalHosts(savedHosts);
    }
  } catch (e) {
    if (!silent) toast(e.message || 'Could not load servers', 'error');
  }
  renderHostsList();
  renderLpHosts();
  return savedHosts;
}

function openHostsModal() {
  if (typeof hideAllCtxMenus === 'function') hideAllCtxMenus();
  const more = document.getElementById('more-menu');
  if (more) more.classList.remove('open');
  openOverlay('hosts-overlay');
  refreshHosts(true).then(() => probeAllHosts());
}

async function _probeOneHost(host) {
  if (!host || !host.url) return;
  hostHealthMap.set(host.id, { checking: true });
  renderHostsList();
  renderLpHosts();
  try {
    let res;
    if (window.electronAPI && typeof window.electronAPI.probeHost === 'function') {
      res = await window.electronAPI.probeHost(host.url);
    } else if (window.webtunMobile && typeof window.webtunMobile.probeHost === 'function') {
      res = await window.webtunMobile.probeHost(host.url);
    } else {
      res = await api('/api/hosts/ping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: host.url }) });
    }
    let remoteVer = res.version || '';
    const memTok = _hostSessionTokens.get(host.id);
    if (res.online && memTok && !remoteVer && /^https?:\/\//i.test(host.url)) {
      try {
        const vr = await fetch(`${host.url.replace(/\/+$/, '')}/api/version`, {
          headers: { 'x-pin-token': memTok },
        });
        if (vr.ok) {
          const vd = await vr.json();
          if (vd && vd.version) remoteVer = String(vd.version);
        }
      } catch {}
    }
    hostHealthMap.set(host.id, {
      online: !!res.online,
      ms: Number(res.ms ?? res.latencyMs ?? 0) || 0,
      version: remoteVer,
      error: res.error || '',
      checking: false,
    });
  } catch {
    hostHealthMap.set(host.id, { online: false, checking: false });
  }
  renderHostsList();
  renderLpHosts();
}

async function probeAllHosts() {
  await Promise.allSettled(savedHosts.map(h => _probeOneHost(h)));
}

function _openHostTarget(url, newWin) {
  if (!url || !/^https?:\/\//i.test(url)) {
    toast('Invalid server URL', 'error');
    return;
  }
  if (window.webtunMobile) {
    if (newWin && typeof window.webtunMobile.openExternal === 'function') {
      window.webtunMobile.openExternal(url);
      return;
    }
    if (typeof window.webtunMobile.switchHost === 'function') {
      window.webtunMobile.switchHost(url);
      return;
    }
    if (typeof window.webtunMobile.openHostLauncher === 'function') {
      window.webtunMobile.openHostLauncher();
      return;
    }
  }
  if (window.electronAPI) {
    if (newWin && typeof window.electronAPI.openHostWindow === 'function') {
      window.electronAPI.openHostWindow(url);
      return;
    }
    if (!newWin && typeof window.electronAPI.switchHost === 'function') {
      window.electronAPI.switchHost(url);
      return;
    }
  }
  if (newWin) {
    const a = document.createElement('a');
    a.href = url;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    document.body.appendChild(a);
    a.click();
    a.remove();
  } else {
    window.location.assign(url);
  }
}

function _isCleartextRemoteUrl(url) {
  try {
    const u = new URL(url);
    if (u.protocol !== 'http:') return false;
    const h = (u.hostname || '').toLowerCase();
    return h !== 'localhost' && h !== '127.0.0.1' && h !== '::1' && h !== '[::1]';
  } catch {
    return false;
  }
}

async function unlockRemoteHost(el) {
  const id = el && el.dataset ? el.dataset.id : '';
  const host = savedHosts.find(h => h.id === id);
  if (!host || !/^https?:\/\//i.test(host.url)) return;
  const cleartextWarn = _isCleartextRemoteUrl(host.url)
    ? '\n\nWarning: This host uses unencrypted HTTP. Your PIN or token will be sent in cleartext.'
    : '';
  const pin = await confirmDialog({
    title: `Unlock ${host.name}`,
    message: 'Enter this remote host\'s PIN or session token. It stays in browser memory only and clears when you close or lock this tab.' + cleartextWarn,
    okText: 'Unlock',
    prompt: true,
    inputType: 'password',
    autocomplete: 'off',
    placeholder: 'PIN or 64-char session token',
  });
  if (!pin || !String(pin).trim()) return;
  const secret = String(pin).trim();
  const base = host.url.replace(/\/+$/, '');
  try {
    let token = secret;
    if (!/^[0-9a-f]{64}$/.test(secret)) {
      const r = await fetch(`${base}/api/auth`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ pin: secret, device: 'WebTun Fleet Runner' }),
      });
      const data = await r.json().catch(() => ({}));
      if (!r.ok || !data.token) {
        toast(data.error || `Unlock failed (${r.status})`, 'error');
        return;
      }
      token = data.token;
    } else {
      const chk = await fetch(`${base}/api/auth/me`, { headers: { 'x-pin-token': token } });
      if (!chk.ok) {
        toast('Remote session token rejected', 'error');
        return;
      }
    }
    _hostSessionTokens.set(host.id, token);
    toast(`Unlocked "${host.name}" in memory`, 'success');
    await _probeOneHost(host);
  } catch (e) {
    toast('Could not reach host (check CORS/ALLOWED_ORIGINS): ' + ((e && e.message) || e), 'error');
  }
}

function lockRemoteHost(el) {
  const id = el && el.dataset ? el.dataset.id : '';
  _hostSessionTokens.delete(id);
  renderHostsList();
  toast('Remote token cleared from memory', 'info');
}

function _runSnippetOnHostWs(host, token, cmd) {
  return new Promise(resolve => {
    const base = host.url.replace(/\/+$/, '');
    const wsUrl = base.replace(/^http/i, 'ws') + `/ws?token=${encodeURIComponent(token)}`;
    let out = '';
    let settled = false;
    let ws;
    const finish = (ok, note) => {
      if (settled) return;
      settled = true;
      try { clearTimeout(timer); } catch {}
      try { ws?.close(); } catch {}
      resolve({ id: host.id, name: host.name, ok, note: note || '', output: out.trim().slice(-600) });
    };
    const timer = setTimeout(() => finish(out.length > 0, out.length > 0 ? 'timeout (partial output)' : 'timeout'), 2800);
    try {
      ws = new WebSocket(wsUrl);
      ws.binaryType = 'arraybuffer';
    } catch (e) {
      return finish(false, (e && e.message) || 'WebSocket failed');
    }
    ws.onopen = () => {
      const enc = new TextEncoder().encode(cmd + '\r');
      const frame = new Uint8Array(enc.length + 1);
      frame[0] = 0x00;
      frame.set(enc, 1);
      try { ws.send(frame); } catch {}
    };
    ws.onmessage = (ev) => {
      if (!(ev.data instanceof ArrayBuffer)) return;
      const bytes = new Uint8Array(ev.data);
      if (bytes.length > 1 && bytes[0] === 0x00) {
        out += new TextDecoder().decode(bytes.subarray(1));
      } else if (bytes.length > 1 && bytes[0] === 0x02) {
        finish(false, new TextDecoder().decode(bytes.subarray(1)));
      }
    };
    ws.onerror = () => finish(false, 'Connection error (check ALLOWED_ORIGINS)');
    ws.onclose = () => finish(!!out, out ? 'closed' : 'disconnected');
  });
}

async function runBatchHostSnippet(btn) {
  if (window.licenseEnforce === true && window.licensePlan !== 'team') {
    toast('Fleet batch execution requires a Team license', 'warning');
    return;
  }
  const cmdEl = document.getElementById('host-batch-cmd');
  const resultsEl = document.getElementById('host-batch-results');
  const cmd = (cmdEl?.value || '').trim();
  if (!cmd) {
    toast('Enter a snippet command first', 'warning');
    return;
  }
  const selectedIds = Array.from(document.querySelectorAll('#hosts-list .host-batch-cb:checked')).map(cb => cb.dataset.id);
  const targets = savedHosts.filter(h => selectedIds.includes(h.id) && _hostSessionTokens.has(h.id));
  if (!targets.length) {
    toast('Unlock and select at least one remote host', 'warning');
    return;
  }
  const names = targets.map(h => h.name).join(', ');
  const ok = await confirmDialog({
    title: `Run on ${targets.length} host${targets.length === 1 ? '' : 's'}?`,
    message: `Execute "${cmd}" on: ${names}?`,
    okText: 'Run snippet',
    danger: true,
  });
  if (!ok) return;
  if (btn) setBtnBusy(btn, true);
  if (resultsEl) resultsEl.innerHTML = '<div class="lp-empty">Running snippet on selected hosts…</div>';
  try {
    const outcomes = await Promise.all(targets.map(h => _runSnippetOnHostWs(h, _hostSessionTokens.get(h.id), cmd)));
    if (resultsEl) {
      resultsEl.innerHTML = outcomes.map(o => `<div class="host-batch-row ${o.ok ? 'ok' : 'err'}">
        <div class="host-batch-head">
          <span class="host-name">${esc(o.name)}</span>
          <span class="svc-badge ${o.ok ? 'ok' : 'err'}">${o.ok ? 'sent' : 'failed'}</span>
        </div>
        <pre class="host-batch-out">${esc(o.output || o.note || 'No output captured')}</pre>
      </div>`).join('');
    }
  } finally {
    if (btn) setBtnBusy(btn, false);
  }
}

async function addHostEntry() {
  const nameEl = document.getElementById('host-name-input');
  const urlEl = document.getElementById('host-url-input');
  const colorEl = document.getElementById('host-color-input');
  const name = (nameEl?.value || '').trim();
  const url = (urlEl?.value || '').trim().replace(/\/+$/, '');
  const color = (colorEl?.value || '#7aa2f7').trim();
  clearFieldError('host-form-err');
  if (!name) { showFieldError('host-form-err', 'Server name is required'); return; }
  if (!/^https?:\/\/[^/\s]+/i.test(url)) { showFieldError('host-form-err', 'URL must start with http:// or https://'); return; }
  const id = `h_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
  const next = [...savedHosts, { id, name, url, color }];
  const r = await api('/api/hosts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hosts: next }) });
  if (r.error) { showFieldError('host-form-err', r.error); return; }
  savedHosts = Array.isArray(r.hosts) ? r.hosts : next;
  _saveLocalHosts(savedHosts);
  if (nameEl) nameEl.value = '';
  if (urlEl) urlEl.value = '';
  renderHostsList();
  renderLpHosts();
  if (_isCleartextRemoteUrl(url)) {
    toast(`Added "${name}" — warning: unencrypted HTTP URL`, 'warning');
  } else {
    toast(`Added server "${name}"`, 'success');
  }
  const added = savedHosts[savedHosts.length - 1];
  if (added) _probeOneHost(added);
}

async function deleteHostEntry(el) {
  const id = el && el.dataset ? el.dataset.id : '';
  const target = savedHosts.find(h => h.id === id);
  if (!target) return;
  const ok = await confirmDialog({ title: 'Remove server', message: `Remove "${target.name}" from saved servers?`, danger: true, okText: 'Remove' });
  if (!ok) return;
  const next = savedHosts.filter(h => h.id !== id);
  const r = await api('/api/hosts', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ hosts: next }) });
  if (r.error) { toast(r.error, 'error'); return; }
  savedHosts = Array.isArray(r.hosts) ? r.hosts : next;
  _saveLocalHosts(savedHosts);
  hostHealthMap.delete(id);
  _hostSessionTokens.delete(id);
  renderHostsList();
  renderLpHosts();
  toast('Server removed', 'info');
}

function renderHostsList() {
  const container = document.getElementById('hosts-list');
  if (!container) return;
  const isViewer = document.body.classList.contains('role-viewer');
  const form = document.getElementById('host-add-form');
  const runner = document.getElementById('host-batch-runner');
  const runnerGate = document.getElementById('host-batch-gate');
  if (form) form.style.display = isViewer ? 'none' : '';
  if (runner) runner.style.display = (isViewer || !savedHosts.length) ? 'none' : '';
  if (runnerGate) {
    const teamLocked = window.licenseEnforce === true && window.licensePlan !== 'team';
    runnerGate.style.display = teamLocked ? '' : 'none';
  }
  if (!savedHosts.length) {
    container.innerHTML = '<div class="svc-empty">No remote WebTun servers saved yet. Add a host URL above to switch servers from one place.</div>';
    return;
  }
  container.innerHTML = savedHosts.map(h => {
    const st = hostHealthMap.get(h.id);
    const unlocked = _hostSessionTokens.has(h.id);
    const drift = st && st.version && _hasVersionDrift(st.version);
    const dotCls = !st ? 'host-dot' : (st.checking ? 'host-dot checking' : (st.online ? 'host-dot online' : 'host-dot offline'));
    const statusText = !st ? '' : (st.checking ? 'Checking…' : (st.online ? `Online${st.ms ? ` · ${st.ms}ms` : ''}${st.version ? ` · v${st.version}` : ''}` : 'Offline'));
    const swatch = /^#[0-9a-fA-F]{3,8}$/.test(h.color || '') ? h.color : '#7aa2f7';
    return `<div class="host-row">
      ${!isViewer ? `<input type="checkbox" class="host-batch-cb" data-id="${esc(h.id)}" ${unlocked ? '' : 'disabled'} title="${unlocked ? 'Include in batch snippet run' : 'Unlock host first'}">` : ''}
      <span class="host-swatch" style="background:${swatch}"></span>
      <div class="host-main">
        <div class="host-name-line">
          <span class="${dotCls}"></span>
          <span class="host-name">${esc(h.name)}</span>
          ${statusText ? `<span class="host-status">${esc(statusText)}</span>` : ''}
          ${drift ? `<span class="svc-badge warn" title="Remote version differs from local v${esc(_localVersionClean())}">drift</span>` : ''}
        </div>
        <div class="host-url">${esc(h.url)}</div>
      </div>
      <div class="host-actions">
        ${!isViewer ? (unlocked
          ? `<button class="btn sm" data-action="host-lock" data-id="${esc(h.id)}" title="Clear remote token from browser memory">Lock</button>`
          : `<button class="btn sm" data-action="host-unlock" data-id="${esc(h.id)}" title="Unlock remote host in browser memory">Unlock</button>`) : ''}
        <button class="btn sm primary" data-action="host-switch" data-url="${esc(h.url)}">Switch</button>
        <button class="btn sm" data-action="host-open-window" data-url="${esc(h.url)}" title="Open in new tab/window">New</button>
        ${!isViewer ? `<button class="btn sm danger" data-action="host-delete" data-id="${esc(h.id)}" title="Remove">✕</button>` : ''}
      </div>
    </div>`;
  }).join('');
}

function renderLpHosts() {
  const listEl = document.getElementById('lp-hosts-list');
  const card = document.getElementById('lp-hosts-card');
  if (!listEl || !card) return;
  if (!savedHosts.length) {
    listEl.innerHTML = '<div class="lp-empty">No remote servers yet. Click Manage to add another WebTun host.</div>';
    if (typeof applyLpLayout === 'function') applyLpLayout();
    if (typeof applyLpFilter === 'function') applyLpFilter();
    return;
  }
  listEl.innerHTML = savedHosts.slice(0, 6).map(h => {
    const st = hostHealthMap.get(h.id);
    const dotCls = st && st.online ? 'host-dot online' : (st && !st.checking ? 'host-dot offline' : 'host-dot');
    const statusTxt = st && st.online ? 'online' : (st && !st.checking ? 'offline' : 'unchecked');
    const latTxt = st && Number.isFinite(st.ms) && st.ms > 0 ? `${Math.round(st.ms)}ms` : '';
    const verTxt = st && st.version ? `v${String(st.version).replace(/^v/, '')}` : '';
    const drift = st && st.version && _hasVersionDrift(st.version);
    const swatch = /^#[0-9a-fA-F]{3,8}$/.test(h.color || '') ? h.color : '#7aa2f7';
    const shortUrl = h.url.replace(/^https?:\/\//, '');
    const tip = [h.name, h.url, statusTxt, verTxt, latTxt].filter(Boolean).join(' · ');
    const search = `${h.name} ${h.url} ${shortUrl} ${verTxt} ${statusTxt}`.toLowerCase();
    return `<button type="button" class="lp-host-item" data-action="host-switch" data-url="${esc(h.url)}" data-lp-search="${esc(search)}" title="${esc(tip)}">
      <span class="host-swatch" style="background:${swatch}" aria-hidden="true"></span>
      <span class="${dotCls}" aria-hidden="true"></span>
      <span class="lp-host-name">${esc(h.name)}</span>
      ${drift ? '<span class="lp-row-meta is-warn">drift</span>' : ''}
      <span class="lp-host-url">${esc(latTxt || shortUrl)}</span>
    </button>`;
  }).join('');
  if (typeof applyLpLayout === 'function') applyLpLayout();
  if (typeof applyLpFilter === 'function') applyLpFilter();
}

uiActions.register('click', {
  'open-hosts-modal': function () { return openHostsModal(); },
  'host-add': function () { return addHostEntry(); },
  'host-delete': function () { return deleteHostEntry(this); },
  'host-unlock': function () { return unlockRemoteHost(this); },
  'host-lock': function () { return lockRemoteHost(this); },
  'host-batch-run': function () { return runBatchHostSnippet(this); },
  'host-probe-all': function () { return probeAllHosts(); },
  'host-switch': function () { return _openHostTarget(this.dataset.url, false); },
  'host-open-window': function () { return _openHostTarget(this.dataset.url, true); },
  'open-host-launcher': function () {
    if (window.webtunMobile && typeof window.webtunMobile.openHostLauncher === 'function') {
      return window.webtunMobile.openHostLauncher();
    }
    return openHostsModal();
  },
  'close-hosts-overlay': function () { return closeOverlay('hosts-overlay'); },
});
