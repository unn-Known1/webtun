// ── Multi-Server Hub (F-04) ──
// Manages saved WebTun server bookmarks (/api/hosts + safeStorage mirror),
// health checks (/api/hosts/ping or Electron IPC), header switcher, and
// Launchpad Servers card.
const HOSTS_STORAGE_KEY = 'wt-hosts';
let savedHosts = [];
let hostHealthMap = new Map(); // id -> { online, ms, version, checking }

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
    } else {
      res = await api('/api/hosts/ping', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ url: host.url }) });
    }
    hostHealthMap.set(host.id, {
      online: !!res.online,
      ms: res.ms || 0,
      version: res.version || '',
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
  // Browser mode: navigate in current tab or via synthetic anchor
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
  toast(`Added server "${name}"`, 'success');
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
  renderHostsList();
  renderLpHosts();
  toast('Server removed', 'info');
}

function renderHostsList() {
  const container = document.getElementById('hosts-list');
  if (!container) return;
  const isViewer = document.body.classList.contains('role-viewer');
  const form = document.getElementById('host-add-form');
  if (form) form.style.display = isViewer ? 'none' : '';
  if (!savedHosts.length) {
    container.innerHTML = '<div class="svc-empty">No remote WebTun servers saved yet. Add a host URL above to switch servers from one place.</div>';
    return;
  }
  container.innerHTML = savedHosts.map(h => {
    const st = hostHealthMap.get(h.id);
    const dotCls = !st ? 'host-dot' : (st.checking ? 'host-dot checking' : (st.online ? 'host-dot online' : 'host-dot offline'));
    const statusText = !st ? '' : (st.checking ? 'Checking…' : (st.online ? `Online${st.ms ? ` · ${st.ms}ms` : ''}${st.version ? ` · v${st.version}` : ''}` : 'Offline'));
    const swatch = /^#[0-9a-fA-F]{3,8}$/.test(h.color || '') ? h.color : '#7aa2f7';
    return `<div class="host-row">
      <span class="host-swatch" style="background:${swatch}"></span>
      <div class="host-main">
        <div class="host-name-line">
          <span class="${dotCls}"></span>
          <span class="host-name">${esc(h.name)}</span>
          ${statusText ? `<span class="host-status">${esc(statusText)}</span>` : ''}
        </div>
        <div class="host-url">${esc(h.url)}</div>
      </div>
      <div class="host-actions">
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
    return;
  }
  listEl.innerHTML = savedHosts.slice(0, 6).map(h => {
    const st = hostHealthMap.get(h.id);
    const dotCls = st && st.online ? 'host-dot online' : (st && !st.checking ? 'host-dot offline' : 'host-dot');
    const swatch = /^#[0-9a-fA-F]{3,8}$/.test(h.color || '') ? h.color : '#7aa2f7';
    return `<button class="lp-host-item" data-action="host-switch" data-url="${esc(h.url)}">
      <span class="host-swatch" style="background:${swatch}"></span>
      <span class="${dotCls}"></span>
      <span class="lp-host-name">${esc(h.name)}</span>
      <span class="lp-host-url">${esc(h.url.replace(/^https?:\/\//, ''))}</span>
    </button>`;
  }).join('');
}

uiActions.register('click', {
  'open-hosts-modal': function () { return openHostsModal(); },
  'host-add': function () { return addHostEntry(); },
  'host-delete': function () { return deleteHostEntry(this); },
  'host-probe-all': function () { return probeAllHosts(); },
  'host-switch': function () { return _openHostTarget(this.dataset.url, false); },
  'host-open-window': function () { return _openHostTarget(this.dataset.url, true); },
  'close-hosts-overlay': function () { return closeOverlay('hosts-overlay'); },
});
