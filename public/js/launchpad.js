// WebTun frontend - launchpad.js (launchpad home screen + pulse + screensaver.)

// ── Launchpad: zero-tab home screen ──
function lpOpenExplorer() {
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
function updateLaunchpad() {
  const lp = document.getElementById('launchpad');
  if (!lp) return;
  const show = tabs.length === 0 || lpPinned || lpAuto;
  lp.classList.toggle('show', show);
  lp.setAttribute('aria-hidden', String(!show));
  if (show) {
    renderLaunchpad();
    startLpPulse();
    // Only steal focus on a fresh zero-tab landing — when pinned alongside
    // tabs (e.g. after closeTab) the active terminal keeps keyboard focus.
    if (tabs.length === 0) lp.querySelector('.lp-new')?.focus({ preventScroll: true });
  } else {
    stopLpPulse();
  }
}
// Idle dashboard screensaver: auto-show the launchpad after N idle minutes.
// Watcher disabled to prevent background window takeovers and global input listener overhead.
let lpAuto = false;
let _lastActivity = Date.now();
let _ssTimer = null;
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
let lpPinned = false;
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
// Works even when the auto-screensaver toggle is off.
function startScreensaverNow() {
  lpAuto = true;
  updateLaunchpad();
}
let lpPulseTimer = null;
let lpCpuSamples = [];
let lpSparkRange = '15m';
let lpSparkLastHistAt = 0;
const LP_CHECKLIST_DISMISSED_KEY = 'wt-lp-checklist-dismissed';

async function seedLpSparkHistory(force) {
  if (!window._appUnlocked || settings.datasaver || document.hidden) return;
  const now = Date.now();
  if (!force && now - lpSparkLastHistAt < 15000 && lpCpuSamples.length >= 2) return;
  lpSparkLastHistAt = now;
  try {
    const r = await api(`/api/system/history?range=${encodeURIComponent(lpSparkRange)}`);
    if (r && Array.isArray(r.samples) && r.samples.length) {
      const vals = r.samples.map(s => Math.max(0, Number(s.cpu) || 0)).slice(-48);
      if (vals.length >= 1) {
        lpCpuSamples = vals;
        drawLpSpark();
      }
    }
  } catch {}
}

function setLpSparkRange(el) {
  const range = (el && el.dataset && el.dataset.range) ? el.dataset.range : '15m';
  if (!['15m', '1h', '24h'].includes(range)) return;
  lpSparkRange = range;
  document.querySelectorAll('#launchpad .lp-spark-range').forEach(btn => {
    const active = btn.dataset.range === lpSparkRange;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  seedLpSparkHistory(true);
}

function drawLpSpark() {
  try {
    const cv = document.getElementById('lp-spark');
    if (!cv || !cv.getContext) return;
    const ctx = cv.getContext('2d');
    const W = cv.width, H = cv.height;
    ctx.clearRect(0, 0, W, H);
    if (lpCpuSamples.length < 2) return;
    const accent = getComputedStyle(document.documentElement).getPropertyValue('--accent').trim() || '#00c853';
    const max = Math.max(10, ...lpCpuSamples);
    ctx.beginPath();
    lpCpuSamples.forEach((v, i) => {
      const x = (i / (lpCpuSamples.length - 1)) * (W - 4) + 2;
      const y = H - 3 - (Math.min(v, max) / max) * (H - 8);
      if (i === 0) ctx.moveTo(x, y); else ctx.lineTo(x, y);
    });
    ctx.strokeStyle = accent;
    ctx.lineWidth = 2.5;
    ctx.lineJoin = 'round';
    ctx.stroke();
    ctx.lineTo(W - 2, H);
    ctx.lineTo(2, H);
    ctx.closePath();
    ctx.globalAlpha = 0.18;
    ctx.fillStyle = accent;
    ctx.fill();
    ctx.globalAlpha = 1;
  } catch {}
}
function fmtUptime(s) {
  s = Math.max(0, Math.floor(s || 0));
  const d = Math.floor(s / 86400), h = Math.floor(s % 86400 / 3600), m = Math.floor(s % 3600 / 60);
  if (d > 0) return d + 'd' + h + 'h';
  if (h > 0) return h + 'h' + m + 'm';
  return m + 'm';
}
async function tickLpPulse() {
  if (!window._appUnlocked || settings.datasaver || document.hidden) return;
  const el = document.getElementById('lp-pulse');
  if (!el || !document.getElementById('launchpad')?.classList.contains('show')) return;
  try {
    const s = await fetchSystemStats();
    if (!s || !window._appUnlocked || settings.datasaver || document.hidden || !document.getElementById('launchpad')?.classList.contains('show')) return;
    const load = s.cpu && s.cpu.loadAvg ? Number(s.cpu.loadAvg[0]).toFixed(2) : '–';
    const cpu = s.cpu && s.cpu.usage !== undefined ? s.cpu.usage + '%' : '–';
    const mem = s.memory && s.memory.percent !== undefined ? s.memory.percent + '%' : '–';
    const uptime = fmtUptime(s.uptime);
    el.innerHTML = `
      <span class="lp-vitals-item"><span class="lp-dot"></span><strong>CPU</strong>&nbsp;${cpu}</span>
      <span class="lp-vitals-sep">·</span>
      <span class="lp-vitals-item"><strong>Load</strong>&nbsp;${load}</span>
      <span class="lp-vitals-sep">·</span>
      <span class="lp-vitals-item"><strong>Memory</strong>&nbsp;${mem}</span>
      <span class="lp-vitals-sep">·</span>
      <span class="lp-vitals-item"><strong>Uptime</strong>&nbsp;${uptime}</span>
    `;
    if (s.cpu && typeof s.cpu.usage === 'number') {
      lpCpuSamples.push(Math.max(0, s.cpu.usage));
      if (lpCpuSamples.length > 28) lpCpuSamples.shift();
      drawLpSpark();
    }
  } catch {}
}
function startLpPulse() {
  stopLpPulse();
  if (settings.datasaver || !window._appUnlocked) return;
  seedLpSparkHistory(false);
  tickLpPulse();
  lpPulseTimer = setInterval(tickLpPulse, 5000);
}
function stopLpPulse() {
  if (lpPulseTimer) { clearInterval(lpPulseTimer); lpPulseTimer = null; }
}
function renderLaunchpad() {
  const host = (document.getElementById('hostname-badge')?.textContent || '').trim();
  document.getElementById('lp-host').textContent = host && host !== '—' ? host : 'local session';
  // Recent commands (freshest first)
  const cmds = document.getElementById('lp-cmds');
  cmds.innerHTML = '';
  const recent = [...(_cmdHistCache || [])].sort((a, b) => (b.time || 0) - (a.time || 0)).slice(0, 6);
  if (!recent.length) {
    const d = document.createElement('div');
    d.className = 'lp-empty';
    d.textContent = 'Run a command to pin it here';
    cmds.appendChild(d);
  }
  let cmdIdx = 1;
  for (const h of recent) {
    if (!h.cmd) continue;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lp-row';
    b.title = 'Run: ' + h.cmd;
    const kbd = document.createElement('kbd');
    kbd.className = 'lp-row-kbd';
    kbd.textContent = String(cmdIdx++);
    b.appendChild(kbd);
    const ico = document.createElement('span');
    ico.style.display = 'inline-flex';
    ico.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="6 3 20 12 6 21 6 3"/></svg>';
    b.appendChild(ico);
    const t = document.createElement('span');
    t.textContent = h.cmd;
    b.appendChild(t);
    b.addEventListener('click', () => launchAndRun(h.cmd));
    cmds.appendChild(b);
  }
  // Places: current dir, recent nav, bookmarks (deduped)
  const places = document.getElementById('lp-places');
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
  }
  for (const p of dirs) {
    const base = p.split(/[\\/]/).filter(Boolean).pop() || p;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'lp-row';
    b.title = p;
    const ico = document.createElement('span');
    ico.style.display = 'inline-flex';
    ico.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
    b.appendChild(ico);
    const t = document.createElement('span');
    t.textContent = base;
    b.appendChild(t);
    b.addEventListener('click', () => newTab(undefined, undefined, p));
    places.appendChild(b);
  }
  renderLpSessions();
  try { if (typeof renderLpHosts === 'function') renderLpHosts(); } catch {}
  try { renderLpChecklist(); } catch {}
  renderLpToday();
  wireLpKeys();
}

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
  el.style.display = '';

  let pinProtected = false;
  let passkeyCount = 0;
  let tunnelCount = 0;
  try {
    const [ar, tr, pk] = await Promise.allSettled([
      api('/api/auth/required', { silent: true }),
      api('/api/tunnel', { silent: true }),
      api('/api/passkeys', { silent: true }),
    ]);
    if (ar.status === 'fulfilled' && ar.value) pinProtected = !!ar.value.required;
    if (tr.status === 'fulfilled' && tr.value && Array.isArray(tr.value.tunnels)) tunnelCount = tr.value.tunnels.length;
    if (pk.status === 'fulfilled' && pk.value && Array.isArray(pk.value.passkeys)) passkeyCount = pk.value.passkeys.length;
  } catch {}

  const isStandalone = !!(window.matchMedia && (window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone));
  const isInstalled = isStandalone || !!window.electronAPI;
  const workspaceReady = !!(typeof currentPath === 'string' && currentPath.trim());

  const checks = [
    { done: pinProtected || passkeyCount > 0, label: 'Protect access with PIN or Passkey', action: 'open-settings-security', cta: 'Security' },
    { done: tunnelCount > 0, label: 'Verify remote access tunnel', action: 'open-settings-tunnel', cta: 'Tunnels' },
    { done: isInstalled, label: 'Install WebTun as PWA or Desktop app', action: 'install-pwa', cta: 'Install' },
    { done: workspaceReady, label: 'Workspace folder connected', action: 'lp-open-explorer', cta: 'Explorer' },
  ];

  const doneCount = checks.filter(c => c.done).length;
  const metaEl = document.getElementById('lp-checklist-meta');
  if (metaEl) metaEl.textContent = `${doneCount}/${checks.length} ready`;

  itemsEl.innerHTML = checks.map(c => `<div class="lp-check-row${c.done ? ' done' : ''}">
    <span class="lp-check-mark" aria-hidden="true">${c.done ? '✓' : '○'}</span>
    <span class="lp-check-label">${esc(c.label)}</span>
    ${!c.done ? `<button type="button" class="btn btn-ghost sm" data-action="${esc(c.action)}">${esc(c.cta)}</button>` : '<span class="lp-check-done">Done</span>'}
  </div>`).join('');
}

async function renderLpSessions() {
  const sessEl = document.getElementById('lp-sessions');
  if (!sessEl) return;
  sessEl.innerHTML = '<div class="lp-empty">Checking active sessions…</div>';
  try {
    const res = await api('/api/sessions');
    const sessions = (res && Array.isArray(res.sessions)) ? res.sessions : [];
    sessEl.innerHTML = '';
    if (!sessions.length) {
      const d = document.createElement('div');
      d.className = 'lp-empty';
      d.textContent = 'No background sessions running';
      sessEl.appendChild(d);
      return;
    }
    for (const sess of sessions.slice(0, 5)) {
      const openTab = tabs.find(t => (t.type === 'term' || !t.type) && t.sessionId === sess.id);
      const folderName = sess.cwd ? sess.cwd.split(/[\\/]/).filter(Boolean).pop() || sess.cwd : '';
      const isExt = !!sess.external;
      const b = document.createElement('button');
      b.type = 'button';
      b.className = 'lp-row';
      b.title = `Connect to ${isExt ? 'external ' : ''}session ${sess.name || sess.id}` + (sess.cwd ? ` (${sess.cwd})` : '');
      
      const ico = document.createElement('span');
      ico.style.display = 'inline-flex';
      ico.style.color = isExt ? '#60a5fa' : 'var(--accent)';
      ico.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>';
      b.appendChild(ico);

      const t = document.createElement('span');
      t.style.flex = '1';
      t.style.minWidth = '0';
      t.style.whiteSpace = 'nowrap';
      t.style.overflow = 'hidden';
      t.style.textOverflow = 'ellipsis';
      const labelText = sess.label ? `${sess.label}` : (sess.name ? sess.name : `${folderName || 'Terminal'} (${sess.id.slice(0, 6)})`);
      t.textContent = labelText;
      b.appendChild(t);

      if (isExt) {
        const extBadge = document.createElement('span');
        extBadge.style.fontSize = '9px';
        extBadge.style.padding = '1px 5px';
        extBadge.style.borderRadius = '3px';
        extBadge.style.marginLeft = '4px';
        extBadge.style.flexShrink = '0';
        extBadge.style.background = 'rgba(59, 130, 246, 0.15)';
        extBadge.style.color = '#60a5fa';
        extBadge.textContent = 'ext';
        b.appendChild(extBadge);
      }

      const badge = document.createElement('span');
      badge.style.fontSize = '9px';
      badge.style.padding = '1px 5px';
      badge.style.borderRadius = '3px';
      badge.style.marginLeft = '4px';
      badge.style.flexShrink = '0';
      if (openTab) {
        badge.style.background = 'var(--accent-bg, rgba(0,200,83,0.15))';
        badge.style.color = 'var(--accent)';
        badge.textContent = `Tab #${openTab.id}`;
      } else {
        badge.style.background = 'var(--bg3)';
        badge.style.color = 'var(--fg3)';
        badge.textContent = 'bg';
      }
      b.appendChild(badge);

      b.addEventListener('click', () => {
        const termTitle = sess.label || (sess.name ? `Term (${sess.name})` : `Term (${folderName || sess.id.slice(0, 6)})`);
        connectToTerminalSession(sess.id, sess.cwd, openTab ? openTab.title : termTitle);
      });
      sessEl.appendChild(b);
    }
    if (sessions.length > 5) {
      const moreBtn = document.createElement('button');
      moreBtn.type = 'button';
      moreBtn.className = 'lp-row';
      moreBtn.style.color = 'var(--accent)';
      moreBtn.style.fontSize = '11px';
      moreBtn.style.justifyContent = 'center';
      moreBtn.textContent = `View all ${sessions.length} sessions →`;
      moreBtn.onclick = () => openTerminalSessionsModal();
      sessEl.appendChild(moreBtn);
    }
  } catch (e) {
    if (sessEl) sessEl.innerHTML = '<div class="lp-empty">No active sessions</div>';
  }
}
function renderLpToday() {
  const el = document.getElementById('lp-today');
  if (!el) return;
  try {
    const now = new Date();
    const dayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    let n = 0, top = null, topCount = 0;
    for (const h of (_cmdHistCache || [])) {
      if (!h.cmd || !(h.time >= dayStart)) continue;
      const c = h.count || 1;
      n += c;
      if (c > topCount) { topCount = c; top = h.cmd; }
    }
    el.innerHTML = '';
    if (!n) { el.textContent = 'A fresh shell awaits its first command'; return; }
    el.appendChild(document.createTextNode('today · ' + n + (n === 1 ? ' command · top: ' : ' commands · top: ')));
    const b = document.createElement('b');
    b.textContent = top;
    el.appendChild(b);
  } catch {}
}
// Number-key runs (1–6): document-level so they work no matter where
// focus sits, gated on launchpad visibility + editable targets.
let _lpKeysWired = false;
function wireLpKeys() {
  if (_lpKeysWired) return;
  _lpKeysWired = true;
  document.addEventListener('keydown', e => {
    const lp = document.getElementById('launchpad');
    if (!lp || !lp.classList.contains('show')) return;
    if (!/^[1-6]$/.test(e.key) || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
    const t = e.target;
    if (t && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable)) return;
    if (document.querySelector('.overlay.open')) return;
    if (document.querySelector('#cmd-lib-panel.open, #settings-panel.open, #notif-panel.open')) return;
    const rows = lp.querySelectorAll('#lp-cmds .lp-row');
    const row = rows[parseInt(e.key, 10) - 1];
    if (row) { e.preventDefault(); row.click(); }
  });
}

// Declarative controls owned by this feature.
uiActions.register("click", {
  "toggle-launchpad": function (event) { return toggleLaunchpad(); },
  "lp-open-explorer": function (event) { return lpOpenExplorer(); },
  "lp-spark-range": function () { return setLpSparkRange(this); },
  "lp-dismiss-checklist": function () { return dismissLpChecklist(); },
  "open-settings-security": function () { return openSettings('security'); },
  "open-settings-tunnel": function () { return openSettings('tunnel'); },
  "start-screensaver-now": function (event) { return startScreensaverNow(); },
});
