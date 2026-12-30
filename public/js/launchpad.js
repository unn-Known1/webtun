// WebTun frontend - launchpad.js (launchpad home screen, pulse, search, cards, pinned items.)

const LP_CHECKLIST_DISMISSED_KEY = 'wt-lp-checklist-dismissed';
const LP_RECENT_FILES_KEY = 'wt-recent-files';
const LP_PINNED_KEY = 'wt-lp-pinned';
const LP_LAYOUT_KEY = 'wt-lp-layout';
const LP_DAILY_KEY = 'wt-lp-daily';

const LP_DEFAULT_LAYOUT = [
  { id: 'cmds', label: 'Recent commands', visible: true },
  { id: 'sessions', label: 'Active sessions', visible: true },
  { id: 'places', label: 'Places', visible: true },
  { id: 'files', label: 'Recent files', visible: true },
  { id: 'ports', label: 'Ports & tunnels', visible: true },
  { id: 'workspaces', label: 'Workspaces', visible: true },
  { id: 'hosts', label: 'Servers', visible: true },
];

// ── Launchpad state ──
let lpAuto = false;
let _lastActivity = Date.now();
let _ssTimer = null;
let lpPinned = false;
let lpPulseTimer = null;
let lpCpuPoints = []; // [{ t, cpu }]
let lpSparkRange = '15m';
let lpSparkLastHistAt = 0;
let lpSparkHoverIdx = -1;
let lpSparkWired = false;
let lpFilterQuery = '';
let lpCustomizeOpen = false;
let _lpKeysWired = false;

// Request generation guards & short TTL caches
let _lpSessionsReq = 0;
let _lpPortsReq = 0;
let _lpAlertsReq = 0;
let _lpChecklistReq = 0;
let _lpChecklistCache = { at: 0, data: null };
let _lpAlertsCache = { at: 0, items: null };
let _lpPortsCache = { at: 0, data: null };
let _lpGitCache = new Map(); // path -> { at, summary }
let _lpLastChecklistCount = -1;

// ── Storage helpers ──
function _lpReadJson(key, fallback) {
  try {
    const raw = safeStorage.getItem(key);
    if (!raw) return fallback;
    const parsed = JSON.parse(raw);
    return parsed == null ? fallback : parsed;
  } catch {
    return fallback;
  }
}

function _lpWriteJson(key, value) {
  try { safeStorage.setItem(key, JSON.stringify(value)); } catch {}
}

// ── Recent files tracking (called from editor-panel.js & file-tabs.js) ──
function getRecentFiles() {
  const arr = _lpReadJson(LP_RECENT_FILES_KEY, []);
  return Array.isArray(arr) ? arr.filter(x => x && typeof x.path === 'string' && x.path) : [];
}

function recordRecentFile(filePath) {
  if (!filePath || typeof filePath !== 'string') return;
  const clean = filePath.trim();
  if (!clean) return;
  const list = getRecentFiles().filter(x => x.path !== clean);
  list.unshift({ path: clean, time: Date.now() });
  _lpWriteJson(LP_RECENT_FILES_KEY, list.slice(0, 12));
}

// ── Pinned favorites (cmds, dirs, files, workspaces, hosts) ──
function getLpPinned() {
  const arr = _lpReadJson(LP_PINNED_KEY, []);
  return Array.isArray(arr) ? arr.filter(x => x && x.type && x.value) : [];
}

function isLpItemPinned(type, value) {
  return getLpPinned().some(x => x.type === type && x.value === value);
}

function toggleLpPin(type, value, label) {
  if (!type || !value) return;
  const list = getLpPinned();
  const idx = list.findIndex(x => x.type === type && x.value === value);
  if (idx >= 0) {
    list.splice(idx, 1);
  } else {
    list.unshift({ type, value, label: label || value });
    if (list.length > 10) list.pop();
  }
  _lpWriteJson(LP_PINNED_KEY, list);
  renderLpPinned();
  renderLpCmds();
  renderLpPlaces();
  renderLpFiles();
  renderLpWorkspaces();
  applyLpFilter();
}

// ── Card layout customization ──
function getLpLayout() {
  const saved = _lpReadJson(LP_LAYOUT_KEY, null);
  const byId = new Map(LP_DEFAULT_LAYOUT.map(d => [d.id, d]));
  const out = [];
  const seen = new Set();
  if (Array.isArray(saved)) {
    for (const item of saved) {
      if (!item || !byId.has(item.id) || seen.has(item.id)) continue;
      seen.add(item.id);
      const def = byId.get(item.id);
      out.push({ id: def.id, label: def.label, visible: item.visible !== false });
    }
  }
  for (const def of LP_DEFAULT_LAYOUT) {
    if (!seen.has(def.id)) out.push({ ...def });
  }
  return out;
}

function saveLpLayout(layout) {
  _lpWriteJson(LP_LAYOUT_KEY, layout.map(x => ({ id: x.id, visible: x.visible !== false })));
}

function applyLpLayout() {
  const grid = document.getElementById('lp-cols');
  if (!grid) return;
  const layout = getLpLayout();
  const hostCount = Array.isArray(savedHosts) ? savedHosts.length : 0;
  const userExplicitlySetHosts = Array.isArray(_lpReadJson(LP_LAYOUT_KEY, null));

  for (const item of layout) {
    const card = grid.querySelector(`[data-lp-card="${item.id}"]`);
    if (!card) continue;
    grid.appendChild(card);
    // Auto-collapse empty Servers card for single-host users unless customized explicitly
    const autoHideHosts = item.id === 'hosts' && hostCount === 0 && !userExplicitlySetHosts;
    card.hidden = !item.visible || autoHideHosts;
  }

  const addHostRow = document.getElementById('lp-add-host-row');
  if (addHostRow) {
    const hostsLayout = layout.find(x => x.id === 'hosts');
    const showQuickAdd = hostCount === 0 && hostsLayout && hostsLayout.visible && !userExplicitlySetHosts && !lpFilterQuery;
    addHostRow.hidden = !showQuickAdd;
  }
}

function renderLpCustomizePanel() {
  const panel = document.getElementById('lp-customize-panel');
  const btn = document.getElementById('lp-customize-btn');
  const list = document.getElementById('lp-customize-list');
  if (!panel || !list) return;
  panel.hidden = !lpCustomizeOpen;
  if (btn) {
    btn.classList.toggle('active', lpCustomizeOpen);
    btn.setAttribute('aria-expanded', String(lpCustomizeOpen));
  }
  if (!lpCustomizeOpen) return;

  const layout = getLpLayout();
  list.innerHTML = '';
  layout.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'lp-cust-row';

    const label = document.createElement('label');
    label.className = 'lp-cust-toggle';
    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.checked = item.visible !== false;
    cb.addEventListener('change', () => {
      const next = getLpLayout();
      const target = next.find(x => x.id === item.id);
      if (target) target.visible = cb.checked;
      saveLpLayout(next);
      applyLpLayout();
      applyLpFilter();
    });
    const text = document.createElement('span');
    text.textContent = item.label;
    label.appendChild(cb);
    label.appendChild(text);

    const actions = document.createElement('div');
    actions.className = 'lp-cust-move';

    const upBtn = document.createElement('button');
    upBtn.type = 'button';
    upBtn.className = 'lp-mini-btn';
    upBtn.textContent = '↑';
    upBtn.disabled = idx === 0;
    upBtn.setAttribute('aria-label', `Move ${item.label} up`);
    upBtn.addEventListener('click', () => {
      const next = getLpLayout();
      if (idx <= 0) return;
      const tmp = next[idx - 1];
      next[idx - 1] = next[idx];
      next[idx] = tmp;
      saveLpLayout(next);
      applyLpLayout();
      renderLpCustomizePanel();
    });

    const dnBtn = document.createElement('button');
    dnBtn.type = 'button';
    dnBtn.className = 'lp-mini-btn';
    dnBtn.textContent = '↓';
    dnBtn.disabled = idx === layout.length - 1;
    dnBtn.setAttribute('aria-label', `Move ${item.label} down`);
    dnBtn.addEventListener('click', () => {
      const next = getLpLayout();
      if (idx >= next.length - 1) return;
      const tmp = next[idx + 1];
      next[idx + 1] = next[idx];
      next[idx] = tmp;
      saveLpLayout(next);
      applyLpLayout();
      renderLpCustomizePanel();
    });

    actions.appendChild(upBtn);
    actions.appendChild(dnBtn);
    row.appendChild(label);
    row.appendChild(actions);
    list.appendChild(row);
  });
}

function toggleLpCustomize() {
  lpCustomizeOpen = !lpCustomizeOpen;
  renderLpCustomizePanel();
}

function resetLpLayout() {
  try { safeStorage.removeItem(LP_LAYOUT_KEY); } catch {}
  applyLpLayout();
  renderLpCustomizePanel();
  applyLpFilter();
  toast('Home layout reset to default', 'info');
}

// ── Launch & navigation helpers ──
function lpOpenExplorer(dir) {
  if (dir && typeof dir === 'string') {
    if (typeof loadFiles === 'function') loadFiles(dir);
    else if (typeof navigateTo === 'function') navigateTo(dir);
  }
  if (typeof selectRailPane === 'function') selectRailPane('files', { forceOpen: true });
  else if (!sidebarOpen) toggleSidebar();
}

async function launchAndRun(cmd) {
  if (!cmd || !String(cmd).trim()) return;
  const tab = newTab();
  const t0 = Date.now();
  while (Date.now() - t0 < 10000) {
    if (tab.closed) return;
    if (tab.ws && tab.ws.readyState === WebSocket.OPEN) break;
    await new Promise(r => setTimeout(r, 200));
  }
  if (tab.ws && tab.ws.readyState === WebSocket.OPEN) {
    activateTab(tab.id);
    runCmdLib(String(cmd).trim());
  } else {
    toast('Terminal is still connecting…', 'warning');
  }
}

function _lpBaseName(p) {
  return String(p || '').split(/[\\/]/).filter(Boolean).pop() || String(p || '');
}

function _lpParentDir(p) {
  const clean = String(p || '').replace(/[\\/]+$/, '');
  const idx = Math.max(clean.lastIndexOf('/'), clean.lastIndexOf('\\'));
  if (idx <= 0) return idx === 0 ? '/' : '';
  return clean.slice(0, idx);
}

// ── Launchpad visibility & pinning ──
function updateLaunchpad() {
  const lp = document.getElementById('launchpad');
  if (!lp) return;
  const show = tabs.length === 0 || lpPinned || lpAuto;
  const compactPinned = tabs.length > 0 && (lpPinned || lpAuto);
  lp.classList.toggle('show', show);
  lp.classList.toggle('is-pinned', compactPinned);
  lp.setAttribute('aria-hidden', String(!show));
  const hint = document.getElementById('lp-hint');
  if (hint) {
    hint.textContent = compactPinned
      ? 'Enter new terminal · / search · 1–6 run recent · Esc back to tab'
      : 'Enter new terminal · / search · 1–6 run recent';
  }
  if (show) {
    renderLaunchpad();
    startLpPulse();
    // Only steal focus on a fresh zero-tab landing — when pinned alongside
    // tabs (e.g. after closeTab) the active terminal keeps keyboard focus.
    if (tabs.length === 0) lp.querySelector('.lp-new')?.focus({ preventScroll: true });
  } else {
    stopLpPulse();
    lpCustomizeOpen = false;
  }
}

// Idle dashboard screensaver: auto-show the launchpad after N idle minutes.
// Watcher disabled to prevent background window takeovers and global input listener overhead.
function pokeScreensaver() {
  _lastActivity = Date.now();
  if (lpAuto) unpinLaunchpad();
}

function startScreensaverWatch() {
  // Disabled: no background document event listeners or idle interval timers.
  if (_ssTimer) {
    clearInterval(_ssTimer);
    _ssTimer = null;
  }
}

// Pinned dashboard: Home button shows the launchpad over live terminals.
// Picking/creating a tab unpins; closing tabs never unpins.
function toggleLaunchpad() {
  lpPinned = !lpPinned;
  const hb = document.getElementById('home-btn');
  if (hb) { hb.classList.toggle('active', lpPinned); hb.setAttribute('aria-pressed', String(lpPinned)); }
  updateLaunchpad();
}

function unpinLaunchpad() {
  if (!lpPinned && !lpAuto) return;
  lpPinned = false;
  lpAuto = false;
  const hb = document.getElementById('home-btn');
  if (hb) { hb.classList.remove('active'); hb.setAttribute('aria-pressed', 'false'); }
  updateLaunchpad();
}

// Manual preview from Settings → Interface → Preview screensaver.
function startScreensaverNow() {
  lpAuto = true;
  updateLaunchpad();
}

// ── HiDPI Pulse Sparkline with Range Fidelity & Hover Tooltip ──
function _lpMaxSparkPoints() {
  return 48;
}

async function seedLpSparkHistory(force) {
  if (!window._appUnlocked || settings.datasaver || document.hidden) return;
  const now = Date.now();
  const minGap = lpSparkRange === '15m' ? 15000 : 30000;
  if (!force && now - lpSparkLastHistAt < minGap && lpCpuPoints.length >= 2) return;
  lpSparkLastHistAt = now;
  const requestedRange = lpSparkRange;
  try {
    const r = await api(`/api/system/history?range=${encodeURIComponent(requestedRange)}`, { silent: true });
    if (requestedRange !== lpSparkRange) return;
    if (r && Array.isArray(r.samples) && r.samples.length) {
      const pts = r.samples
        .map(s => ({
          t: Number(s.t || s.ts || s.time || 0) || now,
          cpu: Math.max(0, Number(s.cpu) || 0),
        }))
        .slice(-_lpMaxSparkPoints());
      if (pts.length >= 1) {
        lpCpuPoints = pts;
        lpSparkHoverIdx = -1;
        drawLpSpark();
      }
    } else if (force) {
      lpCpuPoints = [];
      drawLpSpark();
    }
  } catch {}
}

function setLpSparkRange(el) {
  const range = (el && el.dataset && el.dataset.range) ? el.dataset.range : '15m';
  if (!['15m', '1h', '24h'].includes(range)) return;
  lpSparkRange = range;
  lpSparkHoverIdx = -1;
  document.querySelectorAll('#launchpad .lp-spark-range').forEach(btn => {
    const active = btn.dataset.range === lpSparkRange;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  seedLpSparkHistory(true);
}

function _lpFmtSparkTime(ts) {
  try {
    const d = new Date(ts);
    if (lpSparkRange === '24h') {
      return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    }
    return d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
  } catch {
    return '';
  }
}

function drawLpSpark() {
  try {
    const cv = document.getElementById('lp-spark');
    const metaEl = document.getElementById('lp-spark-meta');
    if (!cv || !cv.getContext) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const rect = cv.getBoundingClientRect();
    const cssW = Math.max(160, Math.round(rect.width || 240));
    const cssH = Math.max(32, Math.round(rect.height || 36));
    if (cv.width !== Math.round(cssW * dpr) || cv.height !== Math.round(cssH * dpr)) {
      cv.width = Math.round(cssW * dpr);
      cv.height = Math.round(cssH * dpr);
    }

    const ctx = cv.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);

    if (lpCpuPoints.length < 2) {
      if (metaEl) metaEl.textContent = lpCpuPoints.length === 1 ? `now ${Math.round(lpCpuPoints[0].cpu)}%` : 'collecting…';
      return;
    }

    const vals = lpCpuPoints.map(p => p.cpu);
    const minVal = Math.min(...vals);
    const peakVal = Math.max(...vals);
    const curVal = vals[vals.length - 1];
    const maxScale = Math.max(10, Math.ceil(peakVal / 10) * 10);

    if (metaEl) {
      metaEl.textContent = `now ${Math.round(curVal)}% · peak ${Math.round(peakVal)}% · min ${Math.round(minVal)}%`;
    }

    const cs = getComputedStyle(document.documentElement);
    const accent = cs.getPropertyValue('--accent').trim() || '#7aa2f7';
    const border = cs.getPropertyValue('--border').trim() || 'rgba(128,128,128,0.25)';

    const padX = 2;
    const padTop = 4;
    const padBot = 3;
    const plotW = cssW - padX * 2;
    const plotH = cssH - padTop - padBot;

    // Subtle baseline hairline
    ctx.beginPath();
    ctx.strokeStyle = border;
    ctx.globalAlpha = 0.45;
    ctx.lineWidth = 1;
    ctx.moveTo(padX, cssH - padBot);
    ctx.lineTo(cssW - padX, cssH - padBot);
    ctx.stroke();
    ctx.globalAlpha = 1;

    const coords = lpCpuPoints.map((p, i) => ({
      x: padX + (i / (lpCpuPoints.length - 1)) * plotW,
      y: cssH - padBot - (Math.min(p.cpu, maxScale) / maxScale) * plotH,
    }));

    ctx.beginPath();
    coords.forEach((pt, i) => {
      if (i === 0) ctx.moveTo(pt.x, pt.y);
      else ctx.lineTo(pt.x, pt.y);
    });
    ctx.strokeStyle = accent;
    ctx.lineWidth = 1.6;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.stroke();

    ctx.lineTo(coords[coords.length - 1].x, cssH - padBot);
    ctx.lineTo(coords[0].x, cssH - padBot);
    ctx.closePath();
    ctx.globalAlpha = 0.14;
    ctx.fillStyle = accent;
    ctx.fill();
    ctx.globalAlpha = 1;

    if (lpSparkHoverIdx >= 0 && lpSparkHoverIdx < coords.length) {
      const hp = coords[lpSparkHoverIdx];
      ctx.beginPath();
      ctx.strokeStyle = accent;
      ctx.globalAlpha = 0.45;
      ctx.lineWidth = 1;
      ctx.moveTo(hp.x, padTop);
      ctx.lineTo(hp.x, cssH - padBot);
      ctx.stroke();
      ctx.globalAlpha = 1;
      ctx.beginPath();
      ctx.fillStyle = accent;
      ctx.arc(hp.x, hp.y, 3, 0, Math.PI * 2);
      ctx.fill();
    }
  } catch {}
}

function wireLpSparkHover() {
  if (lpSparkWired) return;
  const cv = document.getElementById('lp-spark');
  const tip = document.getElementById('lp-spark-tip');
  if (!cv || !tip) return;
  lpSparkWired = true;

  cv.addEventListener('pointermove', e => {
    if (lpCpuPoints.length < 2) return;
    const rect = cv.getBoundingClientRect();
    const rel = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const idx = Math.round(rel * (lpCpuPoints.length - 1));
    lpSparkHoverIdx = idx;
    const pt = lpCpuPoints[idx];
    const tStr = pt.t ? _lpFmtSparkTime(pt.t) : '';
    tip.textContent = `${Math.round(pt.cpu)}%${tStr ? ' · ' + tStr : ''}`;
    tip.classList.add('show');
    const leftPct = Math.max(12, Math.min(88, rel * 100));
    tip.style.left = leftPct + '%';
    drawLpSpark();
  });

  cv.addEventListener('pointerleave', () => {
    lpSparkHoverIdx = -1;
    tip.classList.remove('show');
    drawLpSpark();
  });
}

function fmtUptime(s) {
  s = Math.max(0, Math.floor(s || 0));
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
  if (d > 0) return d + 'd ' + h + 'h';
  if (h > 0) return h + 'h ' + m + 'm';
  return m + 'm';
}

function _lpFmtRate(bytesPerSec) {
  const n = Number(bytesPerSec);
  if (!Number.isFinite(n) || n < 0) return '';
  if (n >= 1024 * 1024) return (n / (1024 * 1024)).toFixed(1) + ' MB/s';
  if (n >= 1024) return Math.round(n / 1024) + ' KB/s';
  return Math.round(n) + ' B/s';
}

async function tickLpPulse() {
  if (!window._appUnlocked || settings.datasaver || document.hidden) return;
  const el = document.getElementById('lp-pulse');
  if (!el || !document.getElementById('launchpad')?.classList.contains('show')) return;
  try {
    const s = await fetchSystemStats();
    if (!s || !window._appUnlocked || settings.datasaver || document.hidden || !document.getElementById('launchpad')?.classList.contains('show')) return;
    const load = s.cpu && s.cpu.loadAvg ? Number(s.cpu.loadAvg[0]).toFixed(2) : '–';
    const cpu = s.cpu && s.cpu.usage !== undefined ? Math.round(s.cpu.usage) + '%' : '–';
    const mem = s.memory && s.memory.percent !== undefined ? Math.round(s.memory.percent) + '%' : '–';
    const disk = s.disk && s.disk.percent !== undefined ? Math.round(s.disk.percent) + '%' : '';
    const uptime = fmtUptime(s.uptime);
    const rxRate = s.network && s.network.rxRate !== undefined ? _lpFmtRate(s.network.rxRate) : '';
    const txRate = s.network && s.network.txRate !== undefined ? _lpFmtRate(s.network.txRate) : '';

    const parts = [
      `<span class="lp-vitals-item"><span class="lp-dot" aria-hidden="true"></span><strong>CPU</strong> ${esc(cpu)}</span>`,
      `<span class="lp-vitals-item"><strong>Load</strong> ${esc(load)}</span>`,
      `<span class="lp-vitals-item"><strong>Memory</strong> ${esc(mem)}</span>`,
    ];
    if (disk) parts.push(`<span class="lp-vitals-item"><strong>Disk</strong> ${esc(disk)}</span>`);
    parts.push(`<span class="lp-vitals-item"><strong>Uptime</strong> ${esc(uptime)}</span>`);
    if (rxRate || txRate) {
      parts.push(`<span class="lp-vitals-item"><strong>Net</strong> ${esc(rxRate || '0 B/s')}/${esc(txRate || '0 B/s')}</span>`);
    }
    el.innerHTML = parts.join('<span class="lp-vitals-sep" aria-hidden="true">·</span>');

    // Only append live 5s samples when viewing the 15m window; re-seed 1h/24h
    // on their proper cadence so their time axes never distort.
    if (lpSparkRange === '15m') {
      if (s.cpu && typeof s.cpu.usage === 'number') {
        lpCpuPoints.push({ t: Date.now(), cpu: Math.max(0, s.cpu.usage) });
        if (lpCpuPoints.length > _lpMaxSparkPoints()) lpCpuPoints.shift();
        drawLpSpark();
      }
    } else {
      seedLpSparkHistory(false);
    }
  } catch {}
}

function startLpPulse() {
  stopLpPulse();
  if (settings.datasaver || !window._appUnlocked) return;
  wireLpSparkHover();
  seedLpSparkHistory(false);
  tickLpPulse();
  lpPulseTimer = setInterval(tickLpPulse, 5000);
}

function stopLpPulse() {
  if (lpPulseTimer) { clearInterval(lpPulseTimer); lpPulseTimer = null; }
}

// ── Shared pin icon button helper ──
function _lpMakePinBtn(type, value, label) {
  const pinned = isLpItemPinned(type, value);
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = 'lp-row-act' + (pinned ? ' is-pinned' : '');
  btn.title = pinned ? 'Unpin from Home' : 'Pin to Home';
  btn.setAttribute('aria-label', (pinned ? 'Unpin ' : 'Pin ') + label);
  btn.setAttribute('aria-pressed', String(pinned));
  btn.innerHTML = pinned
    ? '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2"><polygon points="12 2 15 9 22 9.5 16.5 14 18 21 12 17.5 6 21 7.5 14 2 9.5 9 9 12 2"/></svg>'
    : '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 15 9 22 9.5 16.5 14 18 21 12 17.5 6 21 7.5 14 2 9.5 9 9 12 2"/></svg>';
  btn.addEventListener('click', e => {
    e.stopPropagation();
    toggleLpPin(type, value, label);
  });
  return btn;
}

// ── Pinned Strip ──
function renderLpPinned() {
  const strip = document.getElementById('lp-pinned-strip');
  const box = document.getElementById('lp-pinned-items');
  if (!strip || !box) return;
  const items = getLpPinned();
  if (!items.length) {
    strip.hidden = true;
    box.innerHTML = '';
    return;
  }
  strip.hidden = false;
  box.innerHTML = '';
  for (const item of items) {
    const wrap = document.createElement('div');
    wrap.className = 'lp-pin-item';
    wrap.dataset.lpSearch = `${item.label} ${item.value} ${item.type}`.toLowerCase();

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'lp-pin-btn';
    btn.title = item.value;

    const kind = document.createElement('span');
    kind.className = 'lp-pin-kind';
    kind.textContent = item.type === 'cmd' ? 'cmd' : item.type === 'dir' ? 'dir' : item.type === 'file' ? 'file' : item.type === 'workspace' ? 'ws' : item.type;

    const lbl = document.createElement('span');
    lbl.className = 'lp-pin-name';
    lbl.textContent = item.label || _lpBaseName(item.value);

    btn.appendChild(kind);
    btn.appendChild(lbl);
    btn.addEventListener('click', () => {
      if (item.type === 'cmd') launchAndRun(item.value);
      else if (item.type === 'dir') newTab(undefined, undefined, item.value);
      else if (item.type === 'file' && typeof openFileEditor === 'function') openFileEditor(item.value);
      else if (item.type === 'workspace' && typeof applyWorkspacePreset === 'function') applyWorkspacePreset(item.value);
    });

    const unpin = document.createElement('button');
    unpin.type = 'button';
    unpin.className = 'lp-pin-x';
    unpin.title = 'Unpin';
    unpin.setAttribute('aria-label', `Unpin ${item.label || item.value}`);
    unpin.textContent = '×';
    unpin.addEventListener('click', () => toggleLpPin(item.type, item.value, item.label));

    wrap.appendChild(btn);
    wrap.appendChild(unpin);
    box.appendChild(wrap);
  }
}

// ── Cards ──
function renderLpCmds() {
  const cmds = document.getElementById('lp-cmds');
  if (!cmds) return;
  cmds.innerHTML = '';
  const recent = [...(_cmdHistCache || [])].sort((a, b) => (b.time || 0) - (a.time || 0)).slice(0, 6);
  if (!recent.length) {
    const d = document.createElement('div');
    d.className = 'lp-empty';
    d.textContent = 'Run a command to pin it here';
    cmds.appendChild(d);
    return;
  }
  let cmdIdx = 1;
  for (const h of recent) {
    if (!h.cmd) continue;
    const row = document.createElement('div');
    row.className = 'lp-row-wrap';
    row.dataset.lpSearch = h.cmd.toLowerCase();

    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lp-row';
    b.title = 'Run: ' + h.cmd;
    const kbd = document.createElement('kbd');
    kbd.className = 'lp-row-kbd';
    kbd.textContent = String(cmdIdx++);
    b.appendChild(kbd);
    const t = document.createElement('span');
    t.className = 'lp-row-main';
    t.textContent = h.cmd;
    b.appendChild(t);
    b.addEventListener('click', () => launchAndRun(h.cmd));

    const acts = document.createElement('div');
    acts.className = 'lp-row-acts';
    acts.appendChild(_lpMakePinBtn('cmd', h.cmd, h.cmd));

    row.appendChild(b);
    row.appendChild(acts);
    cmds.appendChild(row);
  }
}

async function _lpFetchGitSummary(dirPath) {
  const cached = _lpGitCache.get(dirPath);
  const now = Date.now();
  if (cached && now - cached.at < 30000) return cached.summary;
  try {
    const r = await api(`/api/git/status?path=${encodeURIComponent(dirPath)}`, { silent: true });
    const summary = r && r.isRepo ? r : null;
    _lpGitCache.set(dirPath, { at: now, summary });
    return summary;
  } catch {
    _lpGitCache.set(dirPath, { at: now, summary: null });
    return null;
  }
}

function renderLpPlaces() {
  const places = document.getElementById('lp-places');
  if (!places) return;
  places.innerHTML = '';
  const seen = new Set();
  const dirs = [];
  for (const p of [currentPath, ...[...navHistory].reverse(), ...getBookmarks().map(b => b.path)]) {
    if (!p || seen.has(p)) continue;
    seen.add(p);
    dirs.push(p);
    if (dirs.length >= 6) break;
  }
  if (!dirs.length) {
    const d = document.createElement('div');
    d.className = 'lp-empty';
    d.textContent = 'No places yet';
    places.appendChild(d);
    return;
  }
  // Detect duplicate basenames so we always disambiguate them clearly
  const baseCounts = new Map();
  for (const p of dirs) {
    const b = _lpBaseName(p);
    baseCounts.set(b, (baseCounts.get(b) || 0) + 1);
  }

  for (const p of dirs) {
    const base = _lpBaseName(p);
    const parent = _lpParentDir(p);
    const shortParent = parent.length > 26 ? '…' + parent.slice(-25) : parent;
    const isDup = (baseCounts.get(base) || 0) > 1;

    const row = document.createElement('div');
    row.className = 'lp-row-wrap';
    row.dataset.lpSearch = `${base} ${p}`.toLowerCase();

    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lp-row';
    b.title = `Open terminal in ${p}`;

    const textCol = document.createElement('span');
    textCol.className = 'lp-row-text';

    const titleLine = document.createElement('span');
    titleLine.className = 'lp-row-main';
    titleLine.textContent = base;
    textCol.appendChild(titleLine);

    if (parent) {
      const subLine = document.createElement('span');
      subLine.className = 'lp-row-sub' + (isDup ? ' is-dup' : '');
      subLine.textContent = shortParent;
      textCol.appendChild(subLine);
    }

    const gitTag = document.createElement('span');
    gitTag.className = 'lp-row-meta';
    gitTag.hidden = true;

    b.appendChild(textCol);
    b.appendChild(gitTag);
    b.addEventListener('click', () => newTab(undefined, undefined, p));

    const acts = document.createElement('div');
    acts.className = 'lp-row-acts';

    const browseBtn = document.createElement('button');
    browseBtn.type = 'button';
    browseBtn.className = 'lp-row-act';
    browseBtn.title = 'Open in Explorer';
    browseBtn.setAttribute('aria-label', `Browse ${base} in Explorer`);
    browseBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
    browseBtn.addEventListener('click', e => {
      e.stopPropagation();
      lpOpenExplorer(p);
    });

    acts.appendChild(browseBtn);
    acts.appendChild(_lpMakePinBtn('dir', p, base));

    row.appendChild(b);
    row.appendChild(acts);
    places.appendChild(row);

    // Lazily enrich with Git branch & dirty state
    if (window._appUnlocked && !settings.datasaver) {
      _lpFetchGitSummary(p).then(sum => {
        if (!sum || !gitTag.isConnected) return;
        const br = sum.branch || 'HEAD';
        const dirtyCount =
          (Array.isArray(sum.staged) ? sum.staged.length : 0) +
          (Array.isArray(sum.unstaged) ? sum.unstaged.length : 0) +
          (Array.isArray(sum.untracked) ? sum.untracked.length : 0) +
          (Array.isArray(sum.conflicted) ? sum.conflicted.length : 0);
        const dirty = dirtyCount > 0 || !!sum.dirty;
        gitTag.textContent = br + (dirty ? '*' : '');
        gitTag.classList.toggle('is-warn', dirty);
        gitTag.hidden = false;
        row.dataset.lpSearch = `${base} ${p} ${br}`.toLowerCase();
      });
    }
  }
}

function renderLpFiles() {
  const el = document.getElementById('lp-files');
  if (!el) return;
  el.innerHTML = '';
  const files = getRecentFiles().slice(0, 6);
  if (!files.length) {
    const d = document.createElement('div');
    d.className = 'lp-empty';
    d.textContent = 'Files you edit appear here';
    el.appendChild(d);
    return;
  }
  for (const f of files) {
    const name = _lpBaseName(f.path);
    const parent = _lpParentDir(f.path);
    const hasDraft = (() => {
      try { return safeStorage.getItem('wt-draft:' + f.path) !== null; } catch { return false; }
    })();

    const row = document.createElement('div');
    row.className = 'lp-row-wrap';
    row.dataset.lpSearch = `${name} ${f.path}`.toLowerCase();

    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lp-row';
    b.title = f.path;

    const textCol = document.createElement('span');
    textCol.className = 'lp-row-text';
    const title = document.createElement('span');
    title.className = 'lp-row-main';
    title.textContent = name;
    textCol.appendChild(title);
    if (parent) {
      const sub = document.createElement('span');
      sub.className = 'lp-row-sub';
      sub.textContent = parent.length > 26 ? '…' + parent.slice(-25) : parent;
      textCol.appendChild(sub);
    }
    b.appendChild(textCol);

    if (hasDraft) {
      const draftTag = document.createElement('span');
      draftTag.className = 'lp-row-meta is-warn';
      draftTag.textContent = 'draft';
      b.appendChild(draftTag);
    }

    b.addEventListener('click', () => {
      if (typeof openFileEditor === 'function') openFileEditor(f.path);
    });

    const acts = document.createElement('div');
    acts.className = 'lp-row-acts';
    acts.appendChild(_lpMakePinBtn('file', f.path, name));

    row.appendChild(b);
    row.appendChild(acts);
    el.appendChild(row);
  }
}

function renderLpWorkspaces() {
  const el = document.getElementById('lp-workspaces');
  if (!el) return;
  el.innerHTML = '';
  const presets = typeof loadWorkspacePresets === 'function' ? loadWorkspacePresets() : [];
  if (!Array.isArray(presets) || !presets.length) {
    const d = document.createElement('div');
    d.className = 'lp-empty';
    d.textContent = 'Save tab layouts from Manage';
    el.appendChild(d);
    return;
  }
  for (const p of presets.slice(0, 6)) {
    const tabCnt = Array.isArray(p.tabs) ? p.tabs.length : 0;
    const row = document.createElement('div');
    row.className = 'lp-row-wrap';
    row.dataset.lpSearch = `${p.name} workspace`.toLowerCase();

    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lp-row';
    b.title = `Restore workspace "${p.name}"`;

    const name = document.createElement('span');
    name.className = 'lp-row-main';
    name.textContent = p.name;

    const meta = document.createElement('span');
    meta.className = 'lp-row-meta';
    meta.textContent = `${tabCnt} tab${tabCnt === 1 ? '' : 's'}${p.tilesMode ? ' · tiled' : ''}`;

    b.appendChild(name);
    b.appendChild(meta);
    b.addEventListener('click', () => {
      if (typeof applyWorkspacePreset === 'function') applyWorkspacePreset(p.id);
    });

    const acts = document.createElement('div');
    acts.className = 'lp-row-acts';
    acts.appendChild(_lpMakePinBtn('workspace', p.id, p.name));

    row.appendChild(b);
    row.appendChild(acts);
    el.appendChild(row);
  }
}

async function renderLpSessions() {
  const sessEl = document.getElementById('lp-sessions');
  if (!sessEl) return;
  const reqId = ++_lpSessionsReq;
  sessEl.innerHTML = '<div class="lp-empty">Checking active sessions…</div>';
  try {
    const res = await api('/api/sessions', { silent: true });
    if (reqId !== _lpSessionsReq || !sessEl.isConnected) return;
    const sessions = (res && Array.isArray(res.sessions)) ? res.sessions : [];
    sessEl.innerHTML = '';
    if (!sessions.length) {
      const d = document.createElement('div');
      d.className = 'lp-empty';
      d.textContent = 'No background sessions running';
      sessEl.appendChild(d);
      applyLpFilter();
      return;
    }
    for (const sess of sessions.slice(0, 6)) {
      const openTab = tabs.find(t => (t.type === 'term' || !t.type) && t.sessionId === sess.id);
      const folderName = sess.cwd ? _lpBaseName(sess.cwd) : '';
      const isExt = !!sess.external;
      const labelText = sess.label ? `${sess.label}` : (sess.name ? sess.name : `${folderName || 'Terminal'} (${sess.id.slice(0, 6)})`);

      const row = document.createElement('div');
      row.className = 'lp-row-wrap';
      row.dataset.lpSearch = `${labelText} ${sess.name || ''} ${sess.cwd || ''} ${isExt ? 'external' : ''}`.toLowerCase();

      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lp-row';
      b.title = `Connect to ${isExt ? 'external ' : ''}session ${sess.name || sess.id}` + (sess.cwd ? ` (${sess.cwd})` : '');

      const t = document.createElement('span');
      t.className = 'lp-row-main';
      t.textContent = labelText;

      const meta = document.createElement('span');
      meta.className = 'lp-row-meta' + (openTab ? ' is-accent' : (isExt ? ' is-info' : ''));
      const metaParts = [];
      if (isExt) metaParts.push('ext');
      metaParts.push(openTab ? `tab ${openTab.id}` : 'detached');
      meta.textContent = metaParts.join(' · ');

      b.appendChild(t);
      b.appendChild(meta);
      b.addEventListener('click', () => {
        const termTitle = sess.label || (sess.name ? `Term (${sess.name})` : `Term (${folderName || sess.id.slice(0, 6)})`);
        connectToTerminalSession(sess.id, sess.cwd, openTab ? openTab.title : termTitle);
      });

      const acts = document.createElement('div');
      acts.className = 'lp-row-acts';

      if (!isExt) {
        const renameBtn = document.createElement('button');
        renameBtn.type = 'button';
        renameBtn.className = 'lp-row-act';
        renameBtn.title = 'Rename session';
        renameBtn.setAttribute('aria-label', `Rename ${labelText}`);
        renameBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';
        renameBtn.addEventListener('click', async e => {
          e.stopPropagation();
          const next = await promptDialog({
            title: 'Rename session',
            message: `Label for ${sess.name || sess.id.slice(0, 8)}`,
            defaultValue: sess.label || '',
            placeholder: 'e.g. API logs',
            okText: 'Save',
          });
          if (next == null) return;
          try {
            await api(`/api/sessions/${encodeURIComponent(sess.id)}/label`, {
              method: 'POST',
              body: JSON.stringify({ label: String(next).trim() }),
            });
            renderLpSessions();
          } catch (err) {
            toast(err.message || 'Could not rename session', 'error');
          }
        });
        acts.appendChild(renameBtn);

        const killBtn = document.createElement('button');
        killBtn.type = 'button';
        killBtn.className = 'lp-row-act is-danger';
        killBtn.title = 'Terminate session';
        killBtn.setAttribute('aria-label', `Terminate ${labelText}`);
        killBtn.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
        killBtn.addEventListener('click', async e => {
          e.stopPropagation();
          const ok = await confirmDialog({
            title: 'Terminate session?',
            message: `Stop "${labelText}" and end any running process inside it?`,
            okText: 'Terminate',
            danger: true,
          });
          if (!ok) return;
          try {
            await api(`/api/sessions/${encodeURIComponent(sess.id)}`, { method: 'DELETE' });
            toast('Session terminated', 'info');
            renderLpSessions();
          } catch (err) {
            toast(err.message || 'Could not terminate session', 'error');
          }
        });
        acts.appendChild(killBtn);
      }

      row.appendChild(b);
      if (acts.childNodes.length) row.appendChild(acts);
      sessEl.appendChild(row);
    }
    if (sessions.length > 6) {
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'lp-row lp-row-more';
      moreBtn.textContent = `View all ${sessions.length} sessions →`;
      moreBtn.addEventListener('click', () => openTerminalSessionsModal());
      sessEl.appendChild(moreBtn);
    }
    applyLpFilter();
  } catch {
    if (reqId !== _lpSessionsReq || !sessEl.isConnected) return;
    sessEl.innerHTML = '<div class="lp-empty">Unable to load sessions</div>';
  }
}

async function renderLpPorts() {
  const el = document.getElementById('lp-ports');
  if (!el) return;
  const reqId = ++_lpPortsReq;
  const now = Date.now();
  let data = _lpPortsCache.data;

  if (!data || now - _lpPortsCache.at > 15000) {
    el.innerHTML = '<div class="lp-empty">Scanning ports &amp; tunnels…</div>';
    try {
      const [pr, tr] = await Promise.allSettled([
        api('/api/ports', { silent: true }),
        api('/api/tunnel', { silent: true }),
      ]);
      if (reqId !== _lpPortsReq || !el.isConnected) return;
      const ports = (pr.status === 'fulfilled' && pr.value && Array.isArray(pr.value.ports)) ? pr.value.ports : [];
      const tunnels = (tr.status === 'fulfilled' && tr.value && Array.isArray(tr.value.tunnels)) ? tr.value.tunnels : [];
      data = { ports, tunnels };
      _lpPortsCache = { at: now, data };
    } catch {
      if (reqId !== _lpPortsReq || !el.isConnected) return;
      data = { ports: [], tunnels: [] };
    }
  }

  el.innerHTML = '';
  const tunnels = (data.tunnels || []).slice(0, 3);
  const ports = (data.ports || []).slice(0, 5);

  if (!tunnels.length && !ports.length) {
    const d = document.createElement('div');
    d.className = 'lp-empty';
    d.textContent = 'No listening dev ports or active tunnels';
    el.appendChild(d);
    applyLpFilter();
    return;
  }

  for (const tun of tunnels) {
    const url = normalizeTunnelUrl(tun);
    if (!url) continue;
    const row = document.createElement('div');
    row.className = 'lp-row-wrap';
    row.dataset.lpSearch = `tunnel ${url} ${tun.port || ''}`.toLowerCase();

    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lp-row';
    b.title = `Copy tunnel URL: ${url}`;

    const t = document.createElement('span');
    t.className = 'lp-row-main';
    t.textContent = url.replace(/^https?:\/\//, '');

    const meta = document.createElement('span');
    meta.className = 'lp-row-meta is-accent';
    meta.textContent = tun.port ? `tunnel · :${tun.port}` : 'tunnel';

    b.appendChild(t);
    b.appendChild(meta);
    b.addEventListener('click', () => {
      copyText(url, { url: true, message: 'Tunnel URL copied' });
    });

    row.appendChild(b);
    el.appendChild(row);
  }

  for (const p of ports) {
    const portNum = Number(p.port || p);
    if (!Number.isInteger(portNum) || portNum <= 0) continue;
    const proc = p.proc || p.process || p.name || '';
    const row = document.createElement('div');
    row.className = 'lp-row-wrap';
    row.dataset.lpSearch = `port :${portNum} ${proc}`.toLowerCase();

    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lp-row';
    b.title = `Open preview for port ${portNum}`;

    const t = document.createElement('span');
    t.className = 'lp-row-main';
    t.textContent = `:${portNum}${proc ? ' — ' + proc : ''}`;

    const meta = document.createElement('span');
    meta.className = 'lp-row-meta';
    meta.textContent = 'preview';

    b.appendChild(t);
    b.appendChild(meta);
    b.addEventListener('click', () => {
      if (typeof newPreviewTab === 'function') newPreviewTab(portNum, '/');
    });

    row.appendChild(b);
    el.appendChild(row);
  }
  applyLpFilter();
}

async function renderLpAlerts() {
  const card = document.getElementById('lp-alerts-card');
  const listEl = document.getElementById('lp-alerts-list');
  if (!card || !listEl || !window._appUnlocked || settings.datasaver) {
    if (card) card.hidden = true;
    return;
  }

  const reqId = ++_lpAlertsReq;
  const now = Date.now();
  let items = _lpAlertsCache.items;

  if (!items || now - _lpAlertsCache.at > 20000) {
    try {
      const [ar, ur, cr] = await Promise.allSettled([
        api('/api/system/alerts', { silent: true }),
        api('/api/services/units?scope=system', { silent: true }),
        api('/api/services/containers', { silent: true }),
      ]);
      if (reqId !== _lpAlertsReq || !card.isConnected) return;
      items = [];
      if (ar.status === 'fulfilled' && ar.value && Array.isArray(ar.value.activeAlerts)) {
        const recentCutoff = now - 60 * 60 * 1000;
        for (const a of ar.value.activeAlerts) {
          if (a && (!a.at || a.at >= recentCutoff)) {
            items.push({ kind: 'alert', label: a.message || `${a.label || a.metric || 'Resource'} alert (${a.threshold}%)`, action: 'open-system-stats' });
          }
        }
      }
      if (ur.status === 'fulfilled' && ur.value && Array.isArray(ur.value.units)) {
        const failed = ur.value.units.filter(u => u && (u.active === 'failed' || u.sub === 'failed' || u.state === 'failed'));
        if (failed.length) {
          items.push({
            kind: 'warn',
            label: `${failed.length} failed systemd unit${failed.length === 1 ? '' : 's'}: ${failed.slice(0, 2).map(u => u.unit || u.name).join(', ')}`,
            action: 'open-services-panel',
          });
        }
      }
      if (cr.status === 'fulfilled' && cr.value && Array.isArray(cr.value.containers)) {
        const stopped = cr.value.containers.filter(c => c && c.state && c.state !== 'running');
        if (stopped.length) {
          items.push({
            kind: 'info',
            label: `${stopped.length} stopped container${stopped.length === 1 ? '' : 's'}: ${stopped.slice(0, 2).map(c => c.name || c.id).join(', ')}`,
            action: 'open-services-panel',
          });
        }
      }
      _lpAlertsCache = { at: now, items };
    } catch {
      if (reqId !== _lpAlertsReq || !card.isConnected) return;
      items = [];
    }
  }

  if (!items.length) {
    card.hidden = true;
    listEl.innerHTML = '';
    return;
  }

  card.hidden = false;
  listEl.innerHTML = '';
  for (const it of items.slice(0, 4)) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lp-alert-row';
    const tag = document.createElement('span');
    tag.className = 'lp-row-meta ' + (it.kind === 'alert' || it.kind === 'warn' ? 'is-danger' : 'is-warn');
    tag.textContent = it.kind === 'alert' ? 'alert' : it.kind === 'warn' ? 'failed' : 'stopped';
    const txt = document.createElement('span');
    txt.className = 'lp-row-main';
    txt.textContent = it.label;
    b.appendChild(tag);
    b.appendChild(txt);
    b.addEventListener('click', () => {
      if (it.action === 'open-system-stats' && typeof openSystemStats === 'function') openSystemStats();
      else if (typeof openServicesPanel === 'function') openServicesPanel();
    });
    listEl.appendChild(b);
  }
}

// ── Getting Started checklist (30s cache, auto-hides when 4/4 ready) ──
function dismissLpChecklist() {
  try { safeStorage.setItem(LP_CHECKLIST_DISMISSED_KEY, '1'); } catch {}
  const el = document.getElementById('lp-checklist');
  if (el) el.style.display = 'none';
}

async function renderLpChecklist() {
  const el = document.getElementById('lp-checklist');
  const itemsEl = document.getElementById('lp-checklist-items');
  if (!el || !itemsEl) return;
  if (!window._appUnlocked) { el.style.display = 'none'; return; }
  try {
    if (safeStorage.getItem(LP_CHECKLIST_DISMISSED_KEY) === '1') {
      el.style.display = 'none';
      return;
    }
  } catch {}

  const reqId = ++_lpChecklistReq;
  const now = Date.now();
  let data = _lpChecklistCache.data;
  if (!data || now - _lpChecklistCache.at > 30000) {
    let pinProtected = false;
    let passkeyCount = 0;
    let tunnelCount = 0;
    try {
      const [ar, tr, pk] = await Promise.allSettled([
        api('/api/auth/required', { silent: true }),
        api('/api/tunnel', { silent: true }),
        api('/api/auth/webauthn/credentials', { silent: true }),
      ]);
      if (reqId !== _lpChecklistReq || !el.isConnected) return;
      if (ar.status === 'fulfilled' && ar.value) pinProtected = !!ar.value.required;
      if (tr.status === 'fulfilled' && tr.value && Array.isArray(tr.value.tunnels)) tunnelCount = tr.value.tunnels.length;
      if (pk.status === 'fulfilled' && pk.value && Array.isArray(pk.value.credentials)) passkeyCount = pk.value.credentials.length;
    } catch {}
    data = { pinProtected, passkeyCount, tunnelCount };
    _lpChecklistCache = { at: now, data };
  }

  const isStandalone = !!(window.matchMedia && (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone));
  const isInstalled = isStandalone || !!window.electronAPI || !!window.webtunMobile;
  const canInstall = typeof deferredPrompt !== 'undefined' && !!deferredPrompt;
  const workspaceReady = !!(typeof currentPath === 'string' && currentPath.trim());

  const checks = [
    { done: data.pinProtected || data.passkeyCount > 0, label: 'Protect access with PIN or Passkey', action: 'open-settings-security', cta: 'Security' },
    { done: data.tunnelCount > 0, label: 'Verify remote access tunnel', action: 'open-settings-tunnel', cta: 'Tunnels' },
  ];
  if (isInstalled || canInstall) {
    checks.push({ done: isInstalled, label: 'Install WebTun as PWA or Desktop app', action: 'install-pwa', cta: 'Install' });
  }
  checks.push({ done: workspaceReady, label: 'Workspace folder connected', action: 'lp-open-explorer', cta: 'Explorer' });

  const doneCount = checks.filter(c => c.done).length;
  // Auto-hide once all checks pass (unless just completed during this session).
  if (doneCount === checks.length && _lpLastChecklistCount === checks.length) {
    el.style.display = 'none';
    return;
  }
  _lpLastChecklistCount = doneCount;

  el.style.display = '';
  const metaEl = document.getElementById('lp-checklist-meta');
  if (metaEl) {
    metaEl.textContent = doneCount === checks.length ? 'All set' : `${doneCount}/${checks.length} ready`;
  }

  itemsEl.innerHTML = checks.map(c => `<div class="lp-check-row${c.done ? ' done' : ''}">
    <span class="lp-check-mark" aria-hidden="true">${c.done ? '✓' : '○'}</span>
    <span class="lp-check-label">${esc(c.label)}</span>
    ${!c.done ? `<button type="button" class="btn btn-ghost lp-card-action" data-action="${esc(c.action)}">${esc(c.cta)}</button>` : '<span class="lp-check-done">Done</span>'}
  </div>`).join('');
}

// ── Today Activity Strip (7-day local counter + clickable top command) ──
function _lpDayKey(d) {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

function renderLpToday() {
  const el = document.getElementById('lp-today');
  if (!el) return;
  try {
    const now = new Date();
    const todayKey = _lpDayKey(now);
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    let n = 0, top = null, topCount = 0;
    for (const h of (_cmdHistCache || [])) {
      if (!h.cmd || !(h.time >= dayStart)) continue;
      const c = h.count || 1;
      n += c;
      if (c > topCount) { topCount = c; top = h.cmd; }
    }

    const daily = _lpReadJson(LP_DAILY_KEY, {});
    if (daily && typeof daily === 'object') {
      daily[todayKey] = Math.max(Number(daily[todayKey]) || 0, n);
      // Keep only last 7 days
      const keep = new Set();
      for (let i = 0; i < 7; i++) {
        const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
        keep.add(_lpDayKey(dt));
      }
      for (const k of Object.keys(daily)) {
        if (!keep.has(k)) delete daily[k];
      }
      _lpWriteJson(LP_DAILY_KEY, daily);
    }

    const todayTotal = Math.max(n, Number(daily[todayKey]) || 0);
    el.innerHTML = '';

    const barsWrap = document.createElement('span');
    barsWrap.className = 'lp-week-bars';
    barsWrap.setAttribute('aria-hidden', 'true');
    const dayVals = [];
    for (let i = 6; i >= 0; i--) {
      const dt = new Date(now.getFullYear(), now.getMonth(), now.getDate() - i);
      dayVals.push(Number(daily[_lpDayKey(dt)]) || 0);
    }
    const maxDay = Math.max(1, ...dayVals);
    for (let i = 0; i < dayVals.length; i++) {
      const bar = document.createElement('span');
      bar.className = 'lp-week-bar' + (i === 6 ? ' is-today' : '');
      const pct = dayVals[i] ? Math.max(18, Math.round((dayVals[i] / maxDay) * 100)) : 8;
      bar.style.height = pct + '%';
      barsWrap.appendChild(bar);
    }

    if (!todayTotal) {
      el.appendChild(barsWrap);
      el.appendChild(document.createTextNode('A fresh shell awaits its first command'));
      return;
    }

    el.appendChild(barsWrap);
    el.appendChild(document.createTextNode(`today · ${todayTotal} command${todayTotal === 1 ? '' : 's'}`));
    if (top) {
      el.appendChild(document.createTextNode(' · top: '));
      const topBtn = document.createElement('button');
      topBtn.type = 'button';
      topBtn.className = 'lp-today-top';
      topBtn.title = `Run "${top}" in a new terminal`;
      topBtn.textContent = top;
      topBtn.addEventListener('click', () => launchAndRun(top));
      el.appendChild(topBtn);
    }
  } catch {}
}

// ── Inline Quick-Jump Search ──
function onLpSearchInput() {
  const input = document.getElementById('lp-search');
  lpFilterQuery = (input ? input.value : '').trim().toLowerCase();
  const clearBtn = document.getElementById('lp-search-clear');
  if (clearBtn) clearBtn.hidden = !lpFilterQuery;
  applyLpFilter();
}

function clearLpSearch() {
  const input = document.getElementById('lp-search');
  if (input) input.value = '';
  lpFilterQuery = '';
  const clearBtn = document.getElementById('lp-search-clear');
  if (clearBtn) clearBtn.hidden = true;
  applyLpFilter();
  input?.focus();
}

function onLpSearchKeydown(event) {
  if (!event) return;
  if (event.key === 'Escape') {
    event.preventDefault();
    if (lpFilterQuery) clearLpSearch();
    else if (tabs.length > 0 && (lpPinned || lpAuto)) unpinLaunchpad();
    return;
  }
  if (event.key === 'Enter') {
    event.preventDefault();
    const lp = document.getElementById('launchpad');
    const first = lp ? lp.querySelector('.lp-row-wrap:not([hidden]) .lp-row, .lp-host-item:not([hidden]), .lp-pin-item:not([hidden]) .lp-pin-btn') : null;
    if (first) {
      first.click();
    } else if (lpFilterQuery && typeof openFinder === 'function') {
      openFinder(lpFilterQuery);
    } else {
      newTab();
    }
  }
}

function applyLpFilter() {
  const grid = document.getElementById('lp-cols');
  const emptyCard = document.getElementById('lp-search-empty');
  const emptyQ = document.getElementById('lp-search-empty-q');
  const addHostRow = document.getElementById('lp-add-host-row');
  if (!grid) return;

  const q = lpFilterQuery;
  let totalVisible = 0;

  // Filter pinned items
  const pinnedStrip = document.getElementById('lp-pinned-strip');
  if (pinnedStrip) {
    const pinNodes = pinnedStrip.querySelectorAll('.lp-pin-item');
    let visPins = 0;
    pinNodes.forEach(node => {
      const hay = (node.dataset.lpSearch || node.textContent || '').toLowerCase();
      const match = !q || hay.includes(q);
      node.hidden = !match;
      if (match) visPins++;
    });
    pinnedStrip.hidden = pinNodes.length === 0 || (q && visPins === 0);
    totalVisible += visPins;
  }

  // Filter cards
  const layout = getLpLayout();
  const hostCount = Array.isArray(savedHosts) ? savedHosts.length : 0;
  const userCustomized = Array.isArray(_lpReadJson(LP_LAYOUT_KEY, null));

  for (const item of layout) {
    const card = grid.querySelector(`[data-lp-card="${item.id}"]`);
    if (!card) continue;
    const autoHideHosts = item.id === 'hosts' && hostCount === 0 && !userCustomized;
    if (!item.visible || autoHideHosts) {
      card.hidden = true;
      continue;
    }
    const rows = card.querySelectorAll('.lp-row-wrap, .lp-host-item');
    if (!q) {
      rows.forEach(r => { r.hidden = false; });
      card.hidden = false;
      continue;
    }
    let vis = 0;
    rows.forEach(r => {
      const hay = (r.dataset.lpSearch || r.textContent || '').toLowerCase();
      const match = hay.includes(q);
      r.hidden = !match;
      if (match) vis++;
    });
    card.hidden = vis === 0;
    totalVisible += vis;
  }

  if (addHostRow) {
    const hostsLayout = layout.find(x => x.id === 'hosts');
    addHostRow.hidden = !!q || !(hostCount === 0 && hostsLayout && hostsLayout.visible && !userCustomized);
  }

  if (emptyCard) {
    emptyCard.hidden = !q || totalVisible > 0;
    if (emptyQ) emptyQ.textContent = lpFilterQuery;
  }
}

// ── Main Render ──
function renderLaunchpad() {
  const host = (document.getElementById('hostname-badge')?.textContent || '').trim();
  const hostEl = document.getElementById('lp-host');
  if (hostEl) hostEl.textContent = host && host !== '—' ? host : 'local session';

  applyLpLayout();
  renderLpPinned();
  renderLpCmds();
  renderLpPlaces();
  renderLpFiles();
  renderLpWorkspaces();
  renderLpSessions();
  renderLpPorts();
  try { if (typeof renderLpHosts === 'function') renderLpHosts(); } catch {}
  try { renderLpAlerts(); } catch {}
  try { renderLpChecklist(); } catch {}
  renderLpToday();
  applyLpFilter();
  wireLpKeys();
}

// ── Document-level keyboard shortcuts when Launchpad is visible ──
function wireLpKeys() {
  if (_lpKeysWired) return;
  _lpKeysWired = true;
  document.addEventListener('keydown', e => {
    const lp = document.getElementById('launchpad');
    if (!lp || !lp.classList.contains('show')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    if (document.querySelector('.overlay.open')) return;
    if (document.querySelector('#cmd-lib-panel.open, #settings-panel.open, #notif-panel.open')) return;

    const t = e.target;
    const isEditable = !!(t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable));

    if (e.key === 'Escape') {
      if (isEditable) return;
      if (lpCustomizeOpen) {
        e.preventDefault();
        lpCustomizeOpen = false;
        renderLpCustomizePanel();
        return;
      }
      if (lpFilterQuery) {
        e.preventDefault();
        clearLpSearch();
        return;
      }
      if (tabs.length > 0 && (lpPinned || lpAuto)) {
        e.preventDefault();
        unpinLaunchpad();
      }
      return;
    }

    if (isEditable) return;

    if (e.key === '/' && !e.shiftKey) {
      const searchEl = document.getElementById('lp-search');
      if (searchEl) {
        e.preventDefault();
        searchEl.focus();
      }
      return;
    }

    if (e.key === 'Enter' && !e.shiftKey) {
      // Let buttons/links handle their own Enter activation naturally
      if (t && (t.tagName === 'BUTTON' || t.tagName === 'A' || t.tagName === 'SUMMARY')) return;
      e.preventDefault();
      newTab();
      return;
    }

    if (/^[1-6]$/.test(e.key) && !e.shiftKey) {
      const rows = lp.querySelectorAll('#lp-cmds .lp-row-wrap:not([hidden]) .lp-row');
      const row = rows[parseInt(e.key, 10) - 1];
      if (row) { e.preventDefault(); row.click(); }
    }
  });
}

// Declarative controls owned by this feature.
uiActions.register('click', {
  'toggle-launchpad': function () { return toggleLaunchpad(); },
  'lp-close-pinned': function () { return unpinLaunchpad(); },
  'lp-open-explorer': function () { return lpOpenExplorer(); },
  'lp-spark-range': function () { return setLpSparkRange(this); },
  'lp-dismiss-checklist': function () { return dismissLpChecklist(); },
  'lp-toggle-customize': function () { return toggleLpCustomize(); },
  'lp-reset-layout': function () { return resetLpLayout(); },
  'lp-search-clear': function () { return clearLpSearch(); },
  'open-settings-security': function () { return openSettings('security'); },
  'open-settings-tunnel': function () { return openSettings('tunnel'); },
  'start-screensaver-now': function () { return startScreensaverNow(); },
});

uiActions.register('input', {
  'lp-search-input': function () { return onLpSearchInput(); },
});

uiActions.register('keydown', {
  'lp-search-keydown': function (event) { return onLpSearchKeydown(event); },
});
