// WebTun frontend - security.js (sessions, PIN flow, alerts, tunnels.)

// ── Security: set / change / disable PIN ──
async function updateSecurityUI() {
  let prot = null;
  try {
    const r = await api('/api/auth/required');
    if (r && r.required !== undefined) prot = !!r.required;
  } catch (e) { console.warn('Auth status check failed:', e); }
  const label = document.getElementById('pin-state-label');
  const pill = document.getElementById('sec-pin-status');
  const cur = document.getElementById('pin-current');
  if (prot === null) {
    if (label) label.textContent = 'Unknown';
    if (pill) { pill.textContent = '?'; pill.classList.remove('on'); }
    return prot;
  }
  if (label) {
    label.textContent = prot ? 'ON — PIN required' : 'OFF — open access';
    label.style.color = prot ? 'var(--green)' : 'var(--fg2)';
  }
  if (pill) {
    pill.textContent = prot ? 'Protected' : 'Open';
    pill.classList.toggle('on', prot);
  }
  if (cur) cur.disabled = !prot;
  return prot;
}
async function changePin() {
  clearFieldError('pin-field-error');
  const curEl = document.getElementById('pin-current');
  const newEl = document.getElementById('pin-new');
  const cur = (curEl.value || '').trim();
  const next = (newEl.value || '').trim();
  if (/[\r\n\0]/.test(next)) { showFieldError('pin-field-error', 'PIN contains invalid characters'); return; }
  if (next.length > 64) { showFieldError('pin-field-error', 'PIN must be 64 characters or less'); return; }
  // Short PINs fall to trivial guessing: floor new PINs at 4 characters.
  // (Server accepts any length for back-compat with existing setups.)
  if (next && next.length < 4) { showFieldError('pin-field-error', 'PIN must be at least 4 characters'); newEl.focus(); return; }
  const prot = await updateSecurityUI();
  if (prot && !cur) { showFieldError('pin-field-error', 'Enter the current PIN'); curEl.focus(); return; }
  if (!next) {
    const ok = await confirmDialog({ title: 'Remove protection?', message: 'Anyone with access to WebTun will be able to open it. Continue?', okText: 'Remove PIN', danger: true });
    if (!ok) return;
  }
  const btn = document.getElementById('pin-save-btn');
  setBtnBusy(btn, true);
  const r = await api('/api/pin', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ currentPin: cur, newPin: next }) });
  setBtnBusy(btn, false);
  if (!r || !r.success) { showFieldError('pin-field-error', (r && r.error) || 'Failed to update PIN'); return; }
  // Fresh sessions need a second session's approval while others exist —
  // the change pends instead of applying. Nothing rotated yet.
  if (r.pending) {
    toast('Approval needed — a different signed-in session (not just another tab) must approve within 60s', 'warning');
    try { refreshSessions(); } catch {}
    return;
  }
  // PIN rotation revokes all session tokens server-side — log back in to
  // mint a fresh one so subsequent calls keep working.
  if (!next) {
    authToken = 'open';
    storeSessionToken('');
  } else {
    try {
      // Raw fetch on purpose: api() would attach the pre-rotation (now dead)
      // session token and checkPin would 401 before the PIN is even read.
      const lr = await fetch('/api/auth', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          pin: next,
          device: clientDeviceLabel(),
          deviceId: typeof getOrCreateDeviceId === 'function' ? getOrCreateDeviceId() : undefined,
          remember: !!(typeof getSafeToken === 'function' && getSafeToken()),
        })
      }).then(r => r.json());
      if (lr && lr.success && lr.token) {
        authToken = lr.token;
        storeSessionToken(lr.token);
      } else {
        showPinScreen();
        toast('PIN updated — sign in again', 'info');
        return;
      }
    } catch {
      showPinScreen();
      toast('PIN updated — sign in again', 'info');
      return;
    }
  }
  curEl.value = ''; newEl.value = '';
  updateSecurityUI();
  toast(!next ? 'PIN removed — open access' : 'PIN updated', 'success');
  if (!r.persisted) toast('Active now, but .env is not writable — restart will revert (' + (r.persistError || 'write failed') + ')', 'warning');
  try { refreshSessions(); } catch {}
}

// ── Security: active login sessions ──
// Live session count drawn on the coffee cup itself (hidden when 0/unknown/open mode)
async function updateSessionCupCount() {
  const num = document.getElementById('sess-cup-num');
  if (!num) return;
  if (!window._appUnlocked || !authToken || authToken === 'open') { num.style.display = 'none'; return; }
  try {
    const r = await api('/api/auth/sessions');
    const n = r && Array.isArray(r.sessions) ? r.sessions.length : 0;
    if (n > 0) {
      num.textContent = n > 9 ? '9+' : String(n);
      num.style.display = '';
      num.setAttribute('aria-label', n === 1 ? '1 active login session — open Security to review' : `${n} active login sessions — open Security to review`);
      // Merged with the wake-lock title in syncKeepAwakeUI (dataset, not a
      // direct title write — last writer used to win and erase the other).
      try {
        const label = num.closest('label');
        if (label) {
          label.dataset.sessSuffix = n === 1 ? ' — 1 active login session' : ` — ${n} active login sessions`;
          label.title = (settings.keepAwake ? 'Keep Screen Awake — ON (screen stays on)' : 'Keep Screen Awake') + label.dataset.sessSuffix;
        }
        // The badge itself is the Security-review affordance (click opens it):
        // give it its own tooltip instead of bloating the toggle's.
        num.title = n === 1 ? '1 active login session — open Security to review' : `${n} active login sessions — open Security to review`;
      } catch {}
    } else {
      num.style.display = 'none';
    }
  } catch { /* leave last state on failure */ }
}
// The session count badge lives inside the keep-awake <label>: a plain click
// on it would bubble to the label and toggle the wake-lock checkbox instead
// of reviewing sessions. Intercept it and open Security Review instead.
(function wireSessionBadge() {
  const wire = () => {
    const num = document.getElementById('sess-cup-num');
    if (!num || num.dataset._secWired) return;
    num.dataset._secWired = '1';
    try { num.style.cursor = 'pointer'; } catch {}
    num.addEventListener('click', (e) => {
      try { e.preventDefault(); } catch {}
      try { e.stopPropagation(); } catch {}
      try { if (typeof openSecurityReview === 'function') openSecurityReview(); } catch {}
    }, true);
    num.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' && e.key !== ' ') return;
      try { e.preventDefault(); } catch {}
      try { e.stopPropagation(); } catch {}
      try { if (typeof openSecurityReview === 'function') openSecurityReview(); } catch {}
    });
  };
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', wire, { once: true });
  else wire();
})();
// Static fallback lines via textContent (never innerHTML), so a future edit
// can't accidentally turn these into an injection sink.
function setListMessage(list, msg) {
  if (!list) return;
  list.textContent = '';
  const d = document.createElement('div');
  d.className = 'settings-list-message';
  d.textContent = msg;
  list.appendChild(d);
}
async function refreshSessions() {
  try { updateSessionCupCount(); } catch {}
  try { refreshTrustedBrowsers(); } catch {}
  const list = document.getElementById('sessions-list');
  const count = document.getElementById('sess-count');
  if (!list) return;
  const r = await api('/api/auth/sessions');
  if (!r || !Array.isArray(r.sessions)) {
    setListMessage(list, 'Sign in to view sessions.');
    if (count) count.textContent = '';
    return;
  }
  if (count) count.textContent = r.sessions.length ? `(${r.sessions.length})` : '';
  list.innerHTML = '';
  // Pending PIN rotation banner (approve here if the modal was dismissed)
  if (r.pending) {
    const banner = document.createElement('div');
    banner.className = 'settings-session-notice';
    const t = document.createElement('div');
    t.style.cssText = 'margin-bottom:6px';
    t.textContent = r.pending.mine
      ? 'Your PIN change is awaiting approval from another signed-in session/device.'
      : `PIN change requested by ${r.pending.device || 'unknown device'} (${r.pending.ip || 'unknown IP'}).`;
    banner.appendChild(t);
    if (!r.pending.mine) {
      const row = document.createElement('div');
      row.className = 'settings-actions';
      const ap = document.createElement('button');
      ap.className = 'btn btn-primary';
      ap.textContent = 'Approve';
      ap.onclick = () => approvePinChange();
      const ve = document.createElement('button');
      ve.className = 'btn btn-ghost';
      ve.textContent = 'Revert & kick';
      ve.onclick = () => vetoPinChange();
      row.appendChild(ap); row.appendChild(ve);
      banner.appendChild(row);
    }
    list.appendChild(banner);
  }
  if (!r.sessions.length) {
    setListMessage(list, 'No other sessions. This device only.');
    return;
  }
  for (const s of r.sessions) {
    const row = document.createElement('div');
    row.className = 'settings-session';
    const info = document.createElement('div');
    info.className = 'settings-session-info';
    const title = document.createElement('div');
    title.className = 'settings-session-title';
    title.textContent = (s.device || 'Unknown device') + (s.current ? ' · this device' : '') + (s.status === 'pending' ? ' · awaiting approval' : '');
    const sub = document.createElement('div');
    sub.className = 'settings-session-meta';
    sub.textContent = `${s.ip || 'unknown IP'} · ${s.status === 'pending' ? 'requested ' + timeAgo(s.createdAt) : 'active ' + timeAgo(s.lastSeen || s.createdAt)}`;
    info.appendChild(title); info.appendChild(sub);
    row.appendChild(info);
    if (s.status === 'pending' && !s.current) {
      const ap = document.createElement('button');
      ap.className = 'btn btn-primary';
      ap.textContent = 'Approve';
      ap.setAttribute('aria-label', 'Approve session ' + (s.device || s.ip || ''));
      ap.onclick = () => approveSession(s.id);
      row.appendChild(ap);
      const dn = document.createElement('button');
      dn.className = 'btn btn-ghost';
      dn.textContent = 'Deny';
      dn.setAttribute('aria-label', 'Deny session ' + (s.device || s.ip || ''));
      dn.onclick = () => revokeSession(s.id);
      row.appendChild(dn);
    } else if (!s.current) {
      const btn = document.createElement('button');
      btn.className = 'btn btn-ghost';
      btn.textContent = 'Revoke';
      btn.setAttribute('aria-label', 'Revoke session ' + (s.device || s.ip || ''));
      btn.onclick = () => revokeSession(s.id);
      row.appendChild(btn);
    }
    list.appendChild(row);
  }
}
async function approveSession(id) {
  if (!id) return;
  const r = await api(`/api/auth/sessions/${encodeURIComponent(id)}/approve`, { method: 'POST' });
  if (r && r.success) { toast('Device approved', 'success'); refreshSessions(); }
  else toast((r && r.error) || 'Approve failed', 'error');
}
async function revokeSession(id) {
  if (!id) return;
  const ok = await confirmDialog({ title: 'Revoke session?', message: 'That device will be signed out immediately.', okText: 'Revoke', danger: true });
  if (!ok) return;
  const r = await api(`/api/auth/sessions/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (r && r.success) { toast('Session revoked', 'success'); refreshSessions(); }
  else toast((r && r.error) || 'Revoke failed', 'error');
}
async function revokeOtherSessions() {
  const r = await api('/api/auth/sessions');
  if (!r || !Array.isArray(r.sessions)) { toast('Could not list sessions', 'error'); return; }
  const others = r.sessions.filter(s => !s.current);
  if (!others.length) { toast('No other sessions', 'info'); return; }
  const ok = await confirmDialog({ title: 'Sign out others?', message: `End ${others.length} other session(s)? This device stays signed in.`, okText: 'Sign out others', danger: true });
  if (!ok) return;
  const results = await Promise.allSettled(others.map(s =>
    api(`/api/auth/sessions/${encodeURIComponent(s.id)}`, { method: 'DELETE' })
  ));
  const done = results.filter(x => x.status === 'fulfilled' && x.value && x.value.success).length;
  const failed = others.length - done;
  if (failed) console.warn(`Failed to revoke ${failed} session(s)`);
  toast(failed ? `Signed out ${done} session(s), ${failed} failed` : `Signed out ${done} session(s)`, failed ? 'warning' : 'success');
  refreshSessions();
}
async function refreshTrustedBrowsers() {
  const list = document.getElementById('trusted-browsers-list');
  const count = document.getElementById('trusted-browsers-count');
  if (!list) return;
  const r = await api('/api/auth/safe-devices');
  if (!r || !Array.isArray(r.devices)) {
    setListMessage(list, 'Sign in to view trusted browsers.');
    if (count) count.textContent = '';
    return;
  }
  if (count) count.textContent = r.devices.length ? `(${r.devices.length})` : '';
  list.innerHTML = '';
  if (!r.devices.length) {
    setListMessage(list, 'No trusted browsers remembered.');
    return;
  }
  for (const dev of r.devices) {
    const row = document.createElement('div');
    row.className = 'settings-session';
    const info = document.createElement('div');
    info.className = 'settings-session-info';
    const title = document.createElement('div');
    title.className = 'settings-session-title';
    title.textContent = (dev.device || 'Unknown browser') + (dev.current ? ' · this browser' : '');
    const sub = document.createElement('div');
    sub.className = 'settings-session-meta';
    sub.textContent = `${dev.ip || 'unknown IP'} · active ${timeAgo(dev.lastSeen || dev.createdAt)}`;
    info.appendChild(title);
    info.appendChild(sub);
    row.appendChild(info);

    const btn = document.createElement('button');
    btn.className = 'btn btn-ghost';
    btn.textContent = 'Revoke';
    btn.setAttribute('data-action', 'revoke-safe-device');
    btn.dataset.deviceId = dev.id;
    btn.setAttribute('aria-label', 'Revoke safe browser ' + (dev.device || dev.ip || ''));
    row.appendChild(btn);

    list.appendChild(row);
  }
}
async function revokeTrustedBrowser(id) {
  if (!id) return;
  const ok = await confirmDialog({
    title: 'Revoke trusted browser?',
    message: 'This browser will be required to enter the PIN next time.',
    okText: 'Revoke',
    danger: true
  });
  if (!ok) return;
  const r = await api(`/api/auth/safe-devices/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (r && r.success) {
    toast('Trusted browser revoked', 'success');
    refreshTrustedBrowsers();
    refreshSessions();
  } else {
    toast((r && r.error) || 'Revoke failed', 'error');
  }
}
async function revokeOtherTrustedBrowsers() {
  const r = await api('/api/auth/safe-devices');
  if (!r || !Array.isArray(r.devices)) { toast('Could not list trusted browsers', 'error'); return; }
  const others = r.devices.filter(d => !d.current);
  if (!others.length) { toast('No other trusted browsers', 'info'); return; }
  const ok = await confirmDialog({
    title: 'Revoke other trusted browsers?',
    message: `Remove trust from ${others.length} other browser(s)? They will need to re-enter the PIN.`,
    okText: 'Revoke others',
    danger: true
  });
  if (!ok) return;
  const myDevId = typeof getOrCreateDeviceId === 'function' ? getOrCreateDeviceId() : '';
  const url = myDevId ? ('/api/auth/safe-devices?exceptDeviceId=' + encodeURIComponent(myDevId)) : '/api/auth/safe-devices';
  const res = await api(url, { method: 'DELETE' });
  if (res && res.success) {
    toast(`Revoked ${res.revokedCount || others.length} trusted browser(s)`, 'success');
    refreshTrustedBrowsers();
    refreshSessions();
  } else {
    toast((res && res.error) || 'Revoke failed', 'error');
  }
}
async function approvePinChange() {
  setBtnBusy(document.getElementById('pin-save-btn'), true);
  try {
    const r = await api('/api/pin/approve', { method: 'POST' });
    if (r && r.success && r.token) {
      authToken = r.token;
      storeSessionToken(r.token);
      toast('PIN change approved and applied', 'success');
    } else if (r && r.success) {
      // Rotation applied server-side (all sessions wiped) but no fresh token
      // came back: the pre-rotation token is dead — never keep using it.
      authToken = '';
      storeSessionToken('');
      showPinScreen();
      toast('PIN change applied — sign in again', 'info');
    } else {
      toast((r && r.error) || 'Approve failed', 'error');
    }
  } catch {
    toast('Approve failed', 'error');
  }
  setBtnBusy(document.getElementById('pin-save-btn'), false);
  try { refreshSessions(); } catch {}
}
async function vetoPinChange() {
  const ok = await confirmDialog({ title: 'Revert PIN change?', message: 'The requester will be signed out immediately.', okText: 'Revert & kick', danger: true });
  if (!ok) return;
  const r = await api('/api/pin/veto', { method: 'POST' });
  if (r && r.success) toast('PIN change reverted, requester kicked', 'success');
  else toast((r && r.error) || 'Revert failed', 'error');
  try { refreshSessions(); } catch {}
}

// ── Persistent security alerts (unreviewed logins) ──
// A toast vanishes; the header triangle stays until the logins are reviewed.
function getPendingAlerts() {
  try {
    const v = JSON.parse(safeStorage.getItem('wt-security-alerts'));
    return Array.isArray(v) ? v : [];
  } catch { return []; }
}
function setPendingAlerts(a) {
  try { safeStorage.setItem('wt-security-alerts', JSON.stringify(a.slice(-20))); } catch {}
}
function renderSecurityAlert() {
  const btn = document.getElementById('security-alert-btn');
  const count = document.getElementById('security-alert-count');
  if (!btn) return;
  const n = getPendingAlerts().length;
  btn.style.display = n ? '' : 'none';
  // The badge component hides itself when empty, so only the text is set.
  if (count) count.textContent = n > 1 ? String(n) : '';
  if (n) btn.setAttribute('aria-label', n === 1 ? 'Security alert: 1 unreviewed login' : `Security alert: ${n} unreviewed logins`);
  else btn.removeAttribute('aria-label');
}
function addSecurityAlert(ev) {
  const list = getPendingAlerts();
  list.push({ ip: ev.ip || '', device: ev.device || '', at: ev.at || Date.now() });
  setPendingAlerts(list);
  renderSecurityAlert();
}
// The review step: open Security, refresh the list, clear the triangle.
// Cleared AFTER the panel opens: clearing first lost the history when the
// open/refresh threw.
function openSecurityReview() {
  const panel = document.getElementById('settings-panel');
  try {
    if (!panel || !panel.classList.contains('open')) {
      if (typeof openSettings === 'function') openSettings();
      else return;
    }
    try { refreshSessions(); } catch {}
  // Expand the Security section even when collapsed, then scroll to it
    const sec = panel.querySelector('[data-sec="security"]');
    if (sec) {
      // Go through the section's own setter: adding .open alone left the body
      // inert/aria-hidden, so the "expanded" section was still unusable.
      if (typeof sec._secSetOpen === 'function') sec._secSetOpen(true);
      else {
        sec.classList.add('open');
        const h3 = sec.querySelector('h3');
        if (h3) h3.setAttribute('aria-expanded', 'true');
      }
      try { safeStorage.setItem('wt-settings-sec-security', 'true'); } catch {}
      if (sec.scrollIntoView) sec.scrollIntoView({ block: 'start' });
    }
  } catch (e) { console.warn('openSecurityReview failed:', e); return; }
  setPendingAlerts([]);
  renderSecurityAlert();
}

let tunnelList = [];

async function restoreTunnels() {
  // Default the tunnel *target* input to a localhost URL. location.origin is
  // right on loopback (it also keeps auto-picked ports), but when the app
  // itself is reached through a tunnel/proxy URL that origin is NOT a valid
  // target — cloudflared must forward to the local server, not back at the
  // tunnel. Never overwrite a value the user already typed.
  try {
    const tu = document.getElementById('tunnel-url');
    if (tu && (!tu.value || /localhost:3000\b/.test(tu.value))) {
      const host = location.hostname || '';
      const loopback = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host === '[::1]';
      if (loopback) {
        tu.value = location.origin;
      } else {
        try { await refreshVersion(); } catch {}
        const port = (typeof webtunSelfPort === 'function' && webtunSelfPort()) || 3000;
        tu.value = `http://localhost:${port}`;
      }
    }
  } catch {}
  const r = await api('/api/tunnel').catch(() => null);
  if (!r) return;
  tunnelList = r.tunnels || [];
  renderTunnels();
}

function mkSvg(w, h, view, inner) {
  const s = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  s.setAttribute('width', w); s.setAttribute('height', h); s.setAttribute('viewBox', view);
  s.setAttribute('fill', 'none'); s.setAttribute('stroke', 'currentColor'); s.setAttribute('stroke-width', '2.5');
  s.innerHTML = inner;
  return s;
}
function renderTunnels() {
  const list = document.getElementById('tunnel-list');
  if (!list) return;
  list.innerHTML = '';
  list.style.display = 'block';
  if (tunnelList.length === 0) {
    setListMessage(list, 'No tunnels yet. Enter a local URL above to create one.');
    return;
  }
  tunnelList.forEach(t => {
    const row = document.createElement('div');
    row.className = 'tunnel-row';
    const label = document.createElement('div');
    label.className = 'tunnel-label';
    label.textContent = t.mode === 'named' ? (t.label || t.hostname || 'Named Tunnel') : t.localUrl;
    if (t.mode === 'named') {
      const nb = document.createElement('span');
      nb.className = 'tunnel-mode-badge';
      nb.textContent = 'Named';
      label.appendChild(nb);
    }
    row.appendChild(label);
    const inner = document.createElement('div');
    inner.className = 'tunnel-inner';
    const publicUrl = normalizeTunnelUrl(t);
    const urlSpan = document.createElement('span');
    urlSpan.className = 'tunnel-url';
    urlSpan.textContent = publicUrl || (t.hostname ? cleanCopyUrl(t.hostname) : 'Named tunnel');
    urlSpan.title = urlSpan.textContent;
    inner.appendChild(urlSpan);
    const status = document.createElement('span');
    status.className = 'tunnel-status';
    const isDead = t.dead === true;
    status.style.background = isDead ? 'var(--red)' : (t.alive ? 'var(--green)' : 'var(--yellow)');
    status.style.color = 'var(--bg)';
    status.textContent = isDead ? 'Dead' : (t.alive ? 'Live' : 'Orphan');
    status.title = isDead
      ? `cloudflared stopped and did not come back after ${t.restartAttempts || 0} restart attempts — recreate the tunnel`
      : (t.alive ? 'cloudflared is running' : 'cloudflared process not found');
    inner.appendChild(status);
    if (t.alive && t.targetAlive !== undefined) {
      const targetStatus = document.createElement('span');
      const ok = t.targetAlive;
      targetStatus.className = 'tunnel-target';
      targetStatus.style.background = ok ? 'var(--green)' : 'var(--red)';
      targetStatus.style.color = 'var(--bg)';
      targetStatus.style.opacity = '0.8';
      targetStatus.appendChild(mkSvg('9','9','0 0 24 24', ok
        ? '<polyline points="20 6 9 17 4 12"/>'
        : '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>'));
      targetStatus.title = ok ? `Target ${t.localUrl} is responding` : `Target ${t.localUrl} is not responding`;
      inner.appendChild(targetStatus);
    }
    const copyBtn = document.createElement('button');
    copyBtn.className = 'icon-btn tunnel-btn';
    copyBtn.title = publicUrl ? 'Copy URL' : 'No public URL configured';
    copyBtn.setAttribute('aria-label', 'Copy tunnel URL');
    copyBtn.appendChild(mkSvg('12','12','0 0 24 24','<rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/>'));
    if (publicUrl) {
      copyBtn.addEventListener('click', () => copyText(publicUrl, { url: true, message: 'Tunnel URL copied' }));
    } else {
      copyBtn.disabled = true;
    }
    inner.appendChild(copyBtn);
    if (publicUrl) {
      const openBtn = document.createElement('button');
      openBtn.className = 'icon-btn tunnel-btn';
      openBtn.title = 'Open in new tab';
      openBtn.setAttribute('aria-label', 'Open tunnel in new tab');
      openBtn.appendChild(mkSvg('12','12','0 0 24 24','<path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><polyline points="15 3 21 3 21 9"/><line x1="10" y1="14" x2="21" y2="3"/>'));
      openBtn.addEventListener('click', () => {
        const a = document.createElement('a');
        a.href = publicUrl;
        a.target = '_blank';
        a.rel = 'noopener noreferrer';
        document.body.appendChild(a);
        a.click();
        a.remove();
      });
      inner.appendChild(openBtn);
    }
    const stopBtn = document.createElement('button');
    stopBtn.className = 'icon-btn tunnel-btn stop';
    stopBtn.title = 'Stop';
    stopBtn.setAttribute('aria-label', 'Stop tunnel');
    stopBtn.appendChild(mkSvg('12','12','0 0 24 24','<rect x="6" y="6" width="12" height="12" rx="1"/>'));
    stopBtn.addEventListener('click', () => stopTunnelById(t.id));
    inner.appendChild(stopBtn);
    row.appendChild(inner);
    list.appendChild(row);
  });
}

function toggleTunnelMode() {
  const modeSel = document.getElementById('tunnel-mode-select');
  const mode = modeSel ? modeSel.value : 'quick';
  const quickRow = document.getElementById('tunnel-quick-fields');
  const namedRow = document.getElementById('tunnel-named-fields');
  if (quickRow) quickRow.hidden = mode === 'named';
  if (namedRow) namedRow.hidden = mode !== 'named';
  clearFieldError('tunnel-field-error');
}

async function createTunnel() {
  const btn = document.getElementById('tunnel-create-btn');
  if (btn && btn.dataset.busy === 'true') return;
  const mode = document.getElementById('tunnel-mode-select')?.value || 'quick';
  const payload = { mode };
  if (mode === 'named') {
    const tokenEl = document.getElementById('tunnel-named-token');
    const hostEl = document.getElementById('tunnel-named-hostname');
    const labelEl = document.getElementById('tunnel-named-label');
    const token = (tokenEl?.value || '').trim();
    const hostname = (hostEl?.value || '').trim();
    const label = (labelEl?.value || '').trim();
    if (!token) { showFieldError('tunnel-field-error', 'Paste your Cloudflare Tunnel token'); return; }
    payload.token = token;
    if (hostname) payload.hostname = hostname;
    if (label) payload.label = label;
  } else {
    const url = (document.getElementById('tunnel-url')?.value || '').trim();
    if (!url) { showFieldError('tunnel-field-error', 'Enter a local URL'); return; }
    payload.url = url;
  }
  clearFieldError('tunnel-field-error');
  setBtnBusy(btn, true);
  document.getElementById('tunnel-status').textContent = mode === 'named' ? 'Connecting named tunnel…' : 'Creating tunnel…';
  let r;
  for (let attempt = 0; ; attempt++) {
    r = await api('/api/tunnel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload)
    });
    if (!r.downloading || attempt >= 23) break;
    document.getElementById('tunnel-status').textContent =
      'Downloading cloudflared (one-time setup)… retrying (' + (attempt + 1) + '/24)';
    await new Promise(res => setTimeout(res, 5000));
  }
  setBtnBusy(btn, false);
  if (r.success) {
    if (mode === 'named') {
      const tokenEl = document.getElementById('tunnel-named-token');
      if (tokenEl) tokenEl.value = '';
    }
    await restoreTunnels();
    if (r.warning) {
      document.getElementById('tunnel-status').textContent = r.warning;
      toast(r.warning, 'warning');
    } else {
      document.getElementById('tunnel-status').textContent = mode === 'named'
        ? 'Connected. Remember to add your custom hostname to ALLOWED_ORIGINS in Runtime Policy if accessed cross-origin.'
        : '';
      toast('Tunnel ready: ' + (r.url || r.hostname || 'Named tunnel'), 'success');
    }
  } else {
    document.getElementById('tunnel-status').textContent = '';
    showFieldError('tunnel-field-error', r.error || 'Failed to create tunnel');
  }
}

async function stopTunnelById(id) {
  document.getElementById('tunnel-status').textContent = 'Stopping tunnel…';
  const r = await api('/api/tunnel', {
    method: 'DELETE',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ id })
  });
  if (r.success) {
    tunnelList = tunnelList.filter(t => t.id !== id);
    renderTunnels();
    // Re-sync from the server: an auto-restart renames the id (new public
    // URL), so the list may hold rows the server no longer knows and vice
    // versa. The failed-stop 404 path is gone (DELETE is idempotent now),
    // this just clears anything else stale.
    try { await restoreTunnels(); } catch {}
    document.getElementById('tunnel-status').textContent = '';
    toast(r.alreadyGone ? 'Tunnel entry removed' : 'Tunnel stopped', 'info');
  } else {
    document.getElementById('tunnel-status').textContent = '';
    toast(r.error || 'Failed to stop tunnel', 'error');
  }
}

// ── Mobile store-build compliance & pairing QR ──
function applyMobileStorePolicy() {
  const isStore = !!(window.webtunMobile && window.webtunMobile.storeBuild === true);
  const purchaseDetails = document.getElementById('billing-purchase-details');
  if (purchaseDetails) purchaseDetails.hidden = isStore;
  const matrixWrap = document.querySelector('.lic-matrix-wrap');
  if (matrixWrap) matrixWrap.hidden = isStore;
  const appLauncherBtn = document.getElementById('host-app-launcher-btn');
  if (appLauncherBtn) appLauncherBtn.style.display = window.webtunMobile ? '' : 'none';
  const exitBtn = document.getElementById('exit-app-btn');
  if (exitBtn && window.webtunMobile) {
    exitBtn.textContent = 'Back to Host Launcher';
    exitBtn.title = 'Return to the mobile Host Launcher (does not stop the server)';
    exitBtn.classList.remove('btn-danger');
    exitBtn.classList.add('btn-ghost');
  }
}

function toggleMobilePairQR() {
  const panel = document.getElementById('mobile-pair-panel');
  const qrBox = document.getElementById('mobile-pair-qr');
  const urlBox = document.getElementById('mobile-pair-url');
  if (!panel || !qrBox) return;
  if (!panel.hidden) { panel.hidden = true; return; }
  const origin = location.origin;
  const label = (typeof serverHostname === 'string' && serverHostname) ? serverHostname : location.hostname;
  const deepLink = `webtun://connect?url=${encodeURIComponent(origin)}&name=${encodeURIComponent(label || 'WebTun')}`;
  if (urlBox) urlBox.textContent = deepLink;
  try {
    if (window.WebTunQR && typeof window.WebTunQR.toSvg === 'function') {
      qrBox.innerHTML = window.WebTunQR.toSvg(deepLink, { size: 196, margin: 3, fg: '#1a1b26', bg: '#ffffff' });
    } else {
      qrBox.textContent = 'QR encoder unavailable — copy the link below.';
    }
  } catch {
    qrBox.textContent = 'Could not encode URL as QR — copy the link below.';
  }
  panel.hidden = false;
}

// ── License (Pro / Team commercial keys) ──
async function refreshLicense() {
  try { applyMobileStorePolicy(); } catch {}
  const planEl = document.getElementById('lic-plan');
  const statusEl = document.getElementById('lic-status');
  if (!planEl || !statusEl) return;
  let r;
  try { r = await api('/api/license/status'); } catch { return; }
  if (!r || r.error) { statusEl.textContent = 'License status unavailable.'; return; }
  const plan = r.plan || 'free';
  window.licensePlan = plan;
  window.licenseEnforce = !!r.enforce;
  window.licenseMachineId = r.machineId || '';
  const midEl = document.getElementById('lic-machine-id');
  if (midEl) midEl.value = r.machineId || '';
  try { if (typeof updateThemeOptions === 'function') updateThemeOptions(); } catch {}
  const exp = r.expiry ? new Date(r.expiry).toLocaleDateString() : '';
  statusEl.style.color = '';
  planEl.textContent = plan === 'free' ? '— Free' : '— ' + plan.charAt(0).toUpperCase() + plan.slice(1);
  const boundNote = r.boundToMachine ? ' · bound to this machine' : '';
  if (!r.enforce) {
    statusEl.textContent = plan === 'free'
      ? 'Free plan — community use.'
      : 'Active (' + plan + (exp ? ', renews ' + exp : '') + boundNote + ').';
  } else if (plan === 'free') {
    statusEl.textContent = r.expired
      ? 'Expired — Free limits apply (2 tunnels, 3 devices, 3 terminals). Renew to lift them.'
      : 'Free plan — 2 tunnels, 3 devices, 200 history, 3 terminals. Pro allows unlimited tunnels, 5 devices, 1,000 history and unlimited terminals.';
  } else if (r.grace) {
    statusEl.textContent = 'Active (' + plan + boundNote + ') — grace until ' + new Date(r.expiry + 7 * 86400000).toLocaleDateString() + '. Renew soon.';
    try { statusEl.style.color = 'var(--amber, #e5a50a)'; } catch {}
  } else {
    try { statusEl.style.color = ''; } catch {}
    statusEl.textContent = 'Active (' + plan + (exp ? ', renews ' + exp : '') + boundNote + ').';
  }
  updateLicenseGraceBanner(r);
  if (!(window.webtunMobile && window.webtunMobile.storeBuild === true)) {
    refreshRenewals();
  }
  try { loadRuntimePolicy(); } catch {}
  try { refreshAuditLog(); } catch {}
  try { refreshPasskeys(); } catch {}
  try { refreshUsers(); } catch {}
}

let _licBannerDismissed = false;
function updateLicenseGraceBanner(r) {
  const banner = document.getElementById('lic-grace-banner');
  const textEl = document.getElementById('lic-grace-text');
  if (!banner || !textEl) return;
  if (!r || !r.enforce || _licBannerDismissed) {
    banner.style.display = 'none';
    return;
  }
  const plan = r.plan || 'free';
  if (r.grace) {
    const until = r.expiry ? new Date(r.expiry + 7 * 86400000).toLocaleDateString() : 'soon';
    textEl.textContent = `Your ${plan.charAt(0).toUpperCase() + plan.slice(1)} license is in its 7-day grace period until ${until}. Renew to keep paid limits — your terminal stays unlocked.`;
    banner.style.display = 'flex';
  } else if (r.expired && plan === 'free') {
    textEl.textContent = 'Your WebTun license has expired — Free limits currently apply. Renew anytime in Settings → Security.';
    banner.style.display = 'flex';
  } else {
    banner.style.display = 'none';
  }
}

function dismissLicenseGraceBanner() {
  _licBannerDismissed = true;
  const banner = document.getElementById('lic-grace-banner');
  if (banner) banner.style.display = 'none';
}
async function saveLicenseKey() {
  const input = document.getElementById('lic-key');
  const btn = document.getElementById('lic-save-btn');
  const key = input ? input.value.trim() : '';
  if (!key) { showFieldError('lic-field-error', 'Paste a license key first'); return; }
  try { if (typeof setBtnBusy === 'function') setBtnBusy(btn, true); } catch {}
  const r = await api('/api/license', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ key }) });
  try { if (typeof setBtnBusy === 'function') setBtnBusy(btn, false); } catch {}
  if (r && !r.error) {
    clearFieldError('lic-field-error');
    if (input) input.value = '';
    toast('License activated (' + (r.plan || 'paid') + ')', 'success');
    refreshLicense();
  } else {
    showFieldError('lic-field-error', (r && r.error) || 'Invalid key');
  }
}
async function removeLicenseKey() {
  let ok = false;
  try {
    if (typeof confirmDialog === 'function') {
      ok = await confirmDialog({ title: 'Remove license?', message: 'This server returns to Free limits (2 tunnels, 3 devices). Continue?', okText: 'Remove license', danger: true });
    }
  } catch { ok = false; }
  if (!ok) return;
  const r = await api('/api/license', { method: 'DELETE' });
  if (r && !r.error) { toast('License removed — Free plan', 'info'); refreshLicense(); }
  else toast((r && r.error) || 'Failed to remove license', 'error');
}
async function copyLicenseMachineId() {
  const mid = (document.getElementById('lic-machine-id')?.value || window.licenseMachineId || '').trim();
  if (!mid) { toast('Machine ID not loaded yet', 'warning'); return; }
  await copyText(mid, { message: 'Machine ID copied: ' + mid });
}
async function startCheckout(plan) {
  if (window.webtunMobile && window.webtunMobile.storeBuild === true) {
    toast('Manage server licenses outside the store app', 'info');
    return;
  }
  plan = plan || document.getElementById('billing-plan').value;
  const annual = document.getElementById('billing-term').value === 'yearly';
  const seats = plan === 'team' ? Number(document.getElementById('billing-seats').value) : 1;
  if (!Number.isInteger(seats) || seats < (plan === 'team' ? 3 : 1) || seats > 10) { showFieldError('billing-error', 'Choose 3–10 Team seats'); return; }
  const button = document.getElementById('billing-checkout-btn');
  if (button && button.disabled) return;
  clearFieldError('billing-error'); if (button) setBtnBusy(button, true);
  const useExternal = !!(window.webtunMobile && typeof window.webtunMobile.openExternal === 'function');
  const checkoutWindow = useExternal ? null : window.open('about:blank', '_blank');
  if (checkoutWindow) checkoutWindow.opener = null;
  try {
    const r = await api('/api/billing/checkout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ plan, annual, seats }) });
    if (!r?.url) { checkoutWindow?.close(); showFieldError('billing-error', r?.error || 'Checkout unavailable — try again'); return; }
    if (useExternal) { await window.webtunMobile.openExternal(r.url); return; }
    if (checkoutWindow && !checkoutWindow.closed) checkoutWindow.location.href = r.url;
    else { const link = document.getElementById('billing-checkout-link'); if (link) { link.href = r.url; link.hidden = false; } }
  } finally { if (button) setBtnBusy(button, false); }
}
function syncBillingSeats() { document.getElementById('billing-seats-row').hidden = document.getElementById('billing-plan').value !== 'team'; }
let renewalRequest = 0;
async function refreshRenewals() {
  const request = ++renewalRequest, box = document.getElementById('billing-renewals');
  if (!box || !window._appUnlocked) return;
  const r = await api('/api/billing/renewals');
  if (request !== renewalRequest || !window._appUnlocked) return;
  box.textContent = r?.error || (!r?.renewals?.length ? 'No unclaimed paid renewals.' : '');
  for (const renewal of (r?.renewals || []).slice(0, 50)) {
    const row = document.createElement('div'); row.className = 'billing-renewal';
    const label = document.createElement('span');
    label.textContent = `${renewal.plan} · ${renewal.seats} seat${renewal.seats === 1 ? '' : 's'} · expires ${new Date(renewal.expiry).toLocaleDateString()}`;
    const button = document.createElement('button'); button.className = 'btn btn-ghost'; button.textContent = 'Activate';
    button.dataset.action = 'claim-renewal'; button.dataset.renewalId = renewal.id;
    row.append(label, button); box.appendChild(row);
  }
}
async function claimRenewal(button) {
  setBtnBusy(button, true); clearFieldError('billing-error');
  try {
    const r = await api('/api/billing/renewals/claim', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ id: button.dataset.renewalId }) });
    if (r?.error) { showFieldError('billing-error', r.error); return; }
    toast('Renewal activated', 'success'); await refreshLicense();
  } finally { setBtnBusy(button, false); }
}

async function openBillingPortal() {
  if (window.webtunMobile && window.webtunMobile.storeBuild === true) {
    toast('Manage server licenses outside the store app', 'info');
    return;
  }
  const btn = document.getElementById('billing-portal-btn');
  if (btn && btn.disabled) return;
  clearFieldError('billing-error');
  if (btn) setBtnBusy(btn, true);
  try {
    const r = await api('/api/billing/portal', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({}) });
    if (!r || !r.url) {
      showFieldError('billing-error', (r && r.error) || 'Billing portal unavailable');
      return;
    }
    if (window.webtunMobile && typeof window.webtunMobile.openExternal === 'function') {
      await window.webtunMobile.openExternal(r.url);
      return;
    }
    const win = window.open(r.url, '_blank', 'noopener,noreferrer');
    if (!win) {
      const link = document.getElementById('billing-checkout-link');
      if (link) { link.href = r.url; link.textContent = 'Open billing portal'; link.hidden = false; }
    }
  } finally {
    if (btn) setBtnBusy(btn, false);
  }
}

async function requestLicenseEmail() {
  if (window.webtunMobile && window.webtunMobile.storeBuild === true) {
    toast('Manage server licenses outside the store app', 'info');
    return;
  }
  const planSel = document.getElementById('billing-plan');
  const termSel = document.getElementById('billing-term');
  const seatsInput = document.getElementById('billing-seats');
  const plan = planSel ? planSel.value : 'pro';
  const annual = termSel ? termSel.value === 'yearly' : false;
  const termLabel = annual ? 'Yearly' : 'Monthly';
  const seats = plan === 'team' ? Number(seatsInput ? seatsInput.value : 3) : 1;
  if (plan === 'team' && (!Number.isInteger(seats) || seats < 3 || seats > 10)) { showFieldError('billing-error', 'Choose 3–10 Team seats'); return; }
  const planLabel = plan === 'team' ? 'Team' : 'Pro';
  const priceHint = plan === 'team'
    ? (annual ? '$182/seat/year' : '$19/seat/month')
    : (annual ? '$115/year' : '$3/month');
  const serverUrl = (typeof location !== 'undefined' && location.origin) ? location.origin : '';
  const machineId = (document.getElementById('lic-machine-id')?.value || window.licenseMachineId || '').trim();
  const dateStr = new Date().toISOString().slice(0, 10);
  const subject = 'WebTun license request — ' + planLabel + ' (' + termLabel + ')';
  const body =
    'Hi,\n\n' +
    'I would like to purchase a WebTun license. Here are my details:\n\n' +
    '• Plan: ' + planLabel + '\n' +
    '• Term: ' + termLabel + '\n' +
    '• Seats: ' + seats + '\n' +
    '• Indicative price: ' + priceHint + '\n' +
    (machineId ? '• Machine ID: ' + machineId + '\n' : '') +
    '• Server URL: ' + serverUrl + '\n' +
    '• Requested on: ' + dateStr + '\n\n' +
    'Please reply with the license key and payment instructions (accepted payment methods, invoice).\n\n' +
    'My contact email: [your email]\n' +
    'Name / company: [your name]\n\n' +
    'Thank you';
  const template = 'To: ptelgm.yt@gmail.com\nSubject: ' + subject + '\n\n' + body;
  const ta = document.getElementById('billing-email-body');
  if (ta) ta.value = template;
  const panel = document.getElementById('billing-email-template');
  if (panel) panel.hidden = false;
  const mailto = document.getElementById('billing-email-mailto');
  if (mailto) {
    mailto.href = 'mailto:ptelgm.yt@gmail.com?subject=' + encodeURIComponent(subject) + '&body=' + encodeURIComponent(body);
  }
  clearFieldError('billing-error');
  try { toast('Email template ready — send it to ptelgm.yt@gmail.com', 'info'); } catch {}
}
async function copyLicenseEmail() {
  const ta = document.getElementById('billing-email-body');
  const text = ta ? ta.value : '';
  await copyText(text, { message: 'Email template copied' });
}

// ── Runtime Access Policy ──
async function loadRuntimePolicy() {
  if (!window._appUnlocked) return;
  const originsEl = document.getElementById('policy-allowed-origins');
  const portsEl = document.getElementById('policy-preview-ports');
  if (!originsEl && !portsEl) return;
  try {
    const r = await api('/api/policy');
    if (!r || r.error) return;
    if (originsEl && r.allowedOrigins !== undefined) {
      originsEl.value = Array.isArray(r.allowedOrigins) ? r.allowedOrigins.join(', ') : String(r.allowedOrigins || '');
    }
    if (portsEl && r.previewPorts !== undefined) {
      portsEl.value = Array.isArray(r.previewPorts) ? r.previewPorts.join(', ') : String(r.previewPorts || '');
    }
  } catch {}
}

async function saveRuntimePolicy() {
  const originsEl = document.getElementById('policy-allowed-origins');
  const portsEl = document.getElementById('policy-preview-ports');
  const btn = document.getElementById('policy-save-btn');
  const allowedOrigins = originsEl ? originsEl.value : '';
  const previewPorts = portsEl ? portsEl.value : '';
  if (btn) setBtnBusy(btn, true);
  try {
    const r = await api('/api/policy', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ allowedOrigins, previewPorts })
    });
    if (r && r.success) {
      if (originsEl && r.allowedOrigins !== undefined) {
        originsEl.value = Array.isArray(r.allowedOrigins) ? r.allowedOrigins.join(', ') : String(r.allowedOrigins || '');
      }
      if (portsEl && r.previewPorts !== undefined) {
        portsEl.value = Array.isArray(r.previewPorts) ? r.previewPorts.join(', ') : String(r.previewPorts || '');
      }
      toast('Runtime access policy saved', 'success');
    } else {
      toast((r && r.error) || 'Failed to save policy', 'error');
    }
  } finally {
    if (btn) setBtnBusy(btn, false);
  }
}

// ── Security Audit Log ──
let _auditEntriesCache = [];

async function refreshAuditLog() {
  const list = document.getElementById('audit-log-list');
  if (!list || !window._appUnlocked) return;
  if (window._sessionRole && window._sessionRole !== 'admin') {
    setListMessage(list, 'Admin role required to view the audit log.');
    return;
  }
  try {
    const r = await api('/api/audit?limit=200');
    if (!r || !Array.isArray(r.entries)) {
      setListMessage(list, (r && r.error) || 'Audit log unavailable.');
      return;
    }
    _auditEntriesCache = r.entries;
    renderAuditLog();
  } catch {
    setListMessage(list, 'Could not load audit log.');
  }
}

function filterAuditLog() {
  renderAuditLog();
}

function renderAuditLog() {
  const list = document.getElementById('audit-log-list');
  if (!list) return;
  const qEl = document.getElementById('audit-search-input') || document.getElementById('audit-filter-input');
  const q = (qEl?.value || '').trim().toLowerCase();
  const roleFilter = (document.getElementById('audit-role-filter')?.value || '').trim().toLowerCase();
  const entries = _auditEntriesCache.filter(e => {
    if (roleFilter && String(e.role || '').toLowerCase() !== roleFilter) return false;
    if (!q) return true;
    return String(e.action || '').toLowerCase().includes(q) ||
      String(e.ip || '').toLowerCase().includes(q) ||
      String(e.username || e.device || e.actor || '').toLowerCase().includes(q) ||
      String(e.detail || '').toLowerCase().includes(q);
  });

  list.innerHTML = '';
  if (!entries.length) {
    setListMessage(list, (q || roleFilter) ? 'No matching audit events.' : 'No audit events recorded yet.');
    return;
  }
  for (const ev of entries.slice(0, 100)) {
    const row = document.createElement('div');
    row.className = 'settings-session';
    row.style.cssText = 'padding:5px 8px;font-size:11px';
    const info = document.createElement('div');
    info.className = 'settings-session-info';
    const title = document.createElement('div');
    title.className = 'settings-session-title';
    title.style.fontFamily = 'var(--font)';
    const detailStr = typeof ev.detail === 'object' && ev.detail !== null ? JSON.stringify(ev.detail) : (ev.detail || '');
    title.textContent = `${ev.action || 'event'}${detailStr ? ' — ' + detailStr : ''}`;
    const sub = document.createElement('div');
    sub.className = 'settings-session-meta';
    const ts = ev.at ? new Date(ev.at).toLocaleString() : '';
    const who = ev.username ? `${ev.username}${ev.role ? ' (' + ev.role + ')' : ''}` : (ev.device || ev.actor || '');
    sub.textContent = `${ev.ip || 'local'}${who ? ' · ' + who : ''}${ts ? ' · ' + ts : ''}`;
    info.appendChild(title);
    info.appendChild(sub);
    row.appendChild(info);
    list.appendChild(row);
  }
}

function exportAuditLog(format) {
  const fmt = format === 'csv' ? 'csv' : 'json';
  const params = new URLSearchParams({ format: fmt });
  const roleFilter = (document.getElementById('audit-role-filter')?.value || '').trim();
  const qEl = document.getElementById('audit-search-input') || document.getElementById('audit-filter-input');
  const q = (qEl?.value || '').trim();
  if (roleFilter) params.set('role', roleFilter);
  if (q) params.set('action', q);
  if (window.webtunMobile && typeof window.webtunMobile.downloadUrl === 'function') {
    const absUrl = `${location.origin}/api/audit/export?${params.toString()}`;
    const mime = fmt === 'csv' ? 'text/csv;charset=utf-8' : 'application/json;charset=utf-8';
    const headers = authToken ? { 'x-pin-token': authToken } : {};
    window.webtunMobile.downloadUrl(absUrl, `webtun-audit.${fmt}`, mime, headers)
      .then((res) => {
        if (res && res.cancelled) toast('Export cancelled', 'warning');
        else if (res && res.ok !== false) toast(`Audit log exported (${fmt.toUpperCase()})`, 'success');
        else toast((res && res.error) || 'Export failed', 'error');
      })
      .catch(() => toast('Export failed', 'error'));
    return;
  }
  // Fetch via header auth + blob download: embedding the live session token in
  // a navigational ?token= URL leaks it into browser history, server logs and
  // Referer headers. The export endpoint accepts x-pin-token like every API.
  fetch(`/api/audit/export?${params.toString()}`, { headers: { 'x-pin-token': authToken || '' } }).then(async (r) => {
    if (!r.ok) {
      let msg = 'Export failed (' + r.status + ')';
      try { const b = await r.json(); if (b && b.error) msg = b.error; } catch {}
      toast(msg, 'error');
      return;
    }
    const blob = await r.blob();
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = `webtun-audit.${fmt}`;
    document.body.appendChild(a);
    a.click();
    setTimeout(() => { try { URL.revokeObjectURL(url); } catch {} try { document.body.removeChild(a); } catch {} }, 1000);
  }).catch(() => toast('Export failed', 'error'));
}

async function clearAuditLog() {
  const ok = await confirmDialog({
    title: 'Clear Audit Log?',
    message: 'Remove all recorded security audit events from disk?',
    okText: 'Clear Log',
    danger: true
  });
  if (!ok) return;
  const r = await api('/api/audit', { method: 'DELETE' });
  if (r && r.success) {
    _auditEntriesCache = [];
    renderAuditLog();
    toast('Audit log cleared', 'info');
  } else {
    toast((r && r.error) || 'Failed to clear audit log', 'error');
  }
}

// ── WebAuthn / Passkeys ──
function _b64uToBuf(b64u) {
  const pad = '='.repeat((4 - (b64u.length % 4)) % 4);
  const b64 = String(b64u).replace(/-/g, '+').replace(/_/g, '/') + pad;
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out.buffer;
}

function _bufToB64u(buf) {
  const bytes = buf instanceof Uint8Array ? buf : new Uint8Array(buf);
  let bin = '';
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

async function checkWebAuthnStatus() {
  const btn = document.getElementById('pin-passkey-btn');
  if (!btn) return;
  if (!window.PublicKeyCredential || !navigator.credentials) {
    btn.hidden = true;
    return;
  }
  try {
    const r = await fetch('/api/auth/webauthn/status').then(x => x.json());
    btn.hidden = !(r && r.available && r.count > 0);
  } catch {
    btn.hidden = true;
  }
}

async function loginWithPasskey() {
  const btn = document.getElementById('pin-passkey-btn');
  const pinError = document.getElementById('pin-error');
  if (!window.PublicKeyCredential || !navigator.credentials) {
    if (pinError) pinError.textContent = 'Passkeys are not supported in this browser.';
    return;
  }
  if (btn) setBtnBusy(btn, true);
  if (pinError) pinError.textContent = '';
  try {
    const optRes = await fetch('/api/auth/webauthn/login/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({})
    }).then(x => x.json());
    const rawPk = optRes && (optRes.options || optRes.publicKey);
    if (!optRes || optRes.error || !rawPk) {
      if (pinError) pinError.textContent = (optRes && optRes.error) || 'Passkey sign-in unavailable';
      return;
    }
    const pk = Object.assign({}, rawPk, {
      challenge: _b64uToBuf(rawPk.challenge),
      allowCredentials: (rawPk.allowCredentials || []).map(c => Object.assign({}, c, { id: _b64uToBuf(c.id) })),
    });
    const cred = await navigator.credentials.get({ publicKey: pk });
    if (!cred) throw new Error('Passkey sign-in canceled');
    const rememberCheckbox = document.getElementById('pin-remember');
    const remember = rememberCheckbox ? !!rememberCheckbox.checked : true;
    const verifyRes = await fetch('/api/auth/webauthn/login/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        id: cred.id,
        rawId: _bufToB64u(cred.rawId),
        type: cred.type,
        response: {
          clientDataJSON: _bufToB64u(cred.response.clientDataJSON),
          authenticatorData: _bufToB64u(cred.response.authenticatorData),
          signature: _bufToB64u(cred.response.signature),
        },
        device: clientDeviceLabel(),
        deviceId: getOrCreateDeviceId(),
        safeToken: typeof getSafeToken === 'function' ? (getSafeToken() || undefined) : undefined,
        remember,
      })
    }).then(x => x.json());
    if (verifyRes && verifyRes.success && verifyRes.token) {
      authToken = verifyRes.token;
      if (verifyRes.safeToken && verifyRes.deviceId) storeSafeDevice(verifyRes.deviceId, verifyRes.safeToken);
      if (verifyRes.pending) { enterWaitingRoom(verifyRes.token, verifyRes.expiresAt || 0); return; }
      storeSessionToken(verifyRes.token);
      unlockApp({ ok: true, role: verifyRes.role || 'admin', username: verifyRes.username || 'owner', multiUser: !!window._multiUserAuth });
    } else {
      if (pinError) pinError.textContent = (verifyRes && verifyRes.error) || 'Passkey verification failed';
    }
  } catch (e) {
    if (pinError) pinError.textContent = (e && e.name === 'NotAllowedError') ? 'Passkey prompt canceled.' : (e && e.message) || 'Passkey sign-in failed';
  } finally {
    if (btn) setBtnBusy(btn, false);
  }
}

async function refreshPasskeys() {
  const list = document.getElementById('passkeys-list');
  const note = document.getElementById('passkeys-note');
  if (!list || !window._appUnlocked) return;
  try {
    const r = await api('/api/auth/webauthn/credentials');
    if (note) {
      note.textContent = r && r.available === false
        ? (r.reason || 'Passkeys require HTTPS or localhost (IP literals are rejected by WebAuthn).')
        : 'Sign in with Face ID, Touch ID, Windows Hello, or a hardware security key.';
    }
    const creds = Array.isArray(r && r.credentials) ? r.credentials : [];
    list.innerHTML = '';
    if (!creds.length) {
      setListMessage(list, 'No passkeys registered on this server.');
      return;
    }
    for (const c of creds) {
      const row = document.createElement('div');
      row.className = 'settings-session';
      const info = document.createElement('div');
      info.className = 'settings-session-info';
      const title = document.createElement('div');
      title.className = 'settings-session-title';
      title.textContent = c.label || 'Passkey';
      const meta = document.createElement('div');
      meta.className = 'settings-session-meta';
      meta.textContent = `Added ${c.createdAt ? new Date(c.createdAt).toLocaleDateString() : '—'}${c.lastUsedAt ? ' · Last used ' + new Date(c.lastUsedAt).toLocaleDateString() : ''}`;
      info.append(title, meta);
      const del = document.createElement('button');
      del.className = 'btn btn-ghost sm';
      del.textContent = 'Remove';
      del.dataset.action = 'delete-passkey';
      del.dataset.credId = c.id;
      row.append(info, del);
      list.appendChild(row);
    }
  } catch {
    setListMessage(list, 'Could not load passkeys.');
  }
}

async function registerPasskey() {
  const btn = document.getElementById('passkey-register-btn');
  const labelInp = document.getElementById('passkey-label');
  if (!window.PublicKeyCredential || !navigator.credentials) {
    toast('Passkeys are not supported in this browser', 'error');
    return;
  }
  const label = (labelInp?.value || '').trim() || clientDeviceLabel() || 'Passkey';
  if (btn) setBtnBusy(btn, true);
  try {
    const optRes = await api('/api/auth/webauthn/register/options', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ label })
    });
    const rawPk = optRes && (optRes.options || optRes.publicKey);
    if (!optRes || optRes.error || !rawPk) {
      toast((optRes && optRes.error) || 'Could not start passkey registration', 'error');
      return;
    }
    const pk = Object.assign({}, rawPk, {
      challenge: _b64uToBuf(rawPk.challenge),
      user: Object.assign({}, rawPk.user, { id: _b64uToBuf(rawPk.user.id) }),
      excludeCredentials: (rawPk.excludeCredentials || []).map(c => Object.assign({}, c, { id: _b64uToBuf(c.id) })),
    });
    const cred = await navigator.credentials.create({ publicKey: pk });
    if (!cred) throw new Error('Registration canceled');
    const ver = await api('/api/auth/webauthn/register/verify', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        label,
        id: cred.id,
        rawId: _bufToB64u(cred.rawId),
        type: cred.type,
        response: {
          clientDataJSON: _bufToB64u(cred.response.clientDataJSON),
          attestationObject: _bufToB64u(cred.response.attestationObject),
        }
      })
    });
    if (ver && ver.success) {
      if (labelInp) labelInp.value = '';
      toast('Passkey registered', 'success');
      refreshPasskeys();
    } else {
      toast((ver && ver.error) || 'Passkey registration failed', 'error');
    }
  } catch (e) {
    toast((e && e.name === 'NotAllowedError') ? 'Passkey registration canceled' : (e && e.message) || 'Passkey registration failed', 'error');
  } finally {
    if (btn) setBtnBusy(btn, false);
  }
}

async function deletePasskey(id) {
  if (!id) return;
  const ok = await confirmDialog({ title: 'Remove passkey?', message: 'This passkey will no longer be able to unlock WebTun.', okText: 'Remove', danger: true });
  if (!ok) return;
  const r = await api(`/api/auth/webauthn/credentials/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (r && r.success) {
    toast('Passkey removed', 'info');
    refreshPasskeys();
  } else {
    toast((r && r.error) || 'Failed to remove passkey', 'error');
  }
}

// ── Multi-User RBAC ──
async function refreshUsers() {
  const list = document.getElementById('users-list');
  const sec = document.getElementById('users-section');
  if (!list || !window._appUnlocked) return;
  if (window._sessionRole && window._sessionRole !== 'admin') {
    if (sec) sec.hidden = true;
    return;
  }
  if (sec) sec.hidden = false;
  try {
    const r = await api('/api/auth/users');
    if (!r || r.error) {
      setListMessage(list, (r && r.error) || 'Users unavailable');
      return;
    }
    const users = Array.isArray(r.users) ? r.users : [];
    list.innerHTML = '';
    if (!users.length) {
      setListMessage(list, 'Single-PIN mode active. Create an admin user to enable multi-user RBAC.');
      return;
    }
    for (const u of users) {
      const row = document.createElement('div');
      row.className = 'settings-session';
      const info = document.createElement('div');
      info.className = 'settings-session-info';
      const title = document.createElement('div');
      title.className = 'settings-session-title';
      title.textContent = `${u.username}`;
      const meta = document.createElement('div');
      meta.className = 'settings-session-meta';
      meta.textContent = `Role: ${u.role}${u.createdAt ? ' · Added ' + new Date(u.createdAt).toLocaleDateString() : ''}`;
      info.append(title, meta);

      const controls = document.createElement('div');
      controls.style.cssText = 'display:flex;gap:6px;align-items:center';
      const sel = document.createElement('select');
      sel.className = 'input';
      sel.style.cssText = 'width:auto;height:26px;font-size:11px;padding:0 6px';
      sel.dataset.changeAction = 'update-user-role';
      sel.dataset.userId = u.id;
      for (const role of ['admin', 'operator', 'viewer']) {
        const opt = document.createElement('option');
        opt.value = role;
        opt.textContent = role;
        if (u.role === role) opt.selected = true;
        sel.appendChild(opt);
      }
      const del = document.createElement('button');
      del.className = 'btn btn-ghost sm';
      del.textContent = 'Remove';
      del.dataset.action = 'delete-user';
      del.dataset.userId = u.id;
      del.dataset.username = u.username;
      controls.append(sel, del);
      row.append(info, controls);
      list.appendChild(row);
    }
  } catch {
    setListMessage(list, 'Could not load users.');
  }
}

async function createUser() {
  const userEl = document.getElementById('new-user-name');
  const passEl = document.getElementById('new-user-pass');
  const roleEl = document.getElementById('new-user-role');
  const btn = document.getElementById('new-user-btn');
  const username = (userEl?.value || '').trim();
  const password = passEl?.value || '';
  const role = roleEl?.value || 'operator';
  clearFieldError('users-field-error');
  if (!username || !password) { showFieldError('users-field-error', 'Username and password are required'); return; }
  if (btn) setBtnBusy(btn, true);
  try {
    const r = await api('/api/auth/users', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username, pin: password, role })
    });
    if (r && r.success) {
      if (userEl) userEl.value = '';
      if (passEl) passEl.value = '';
      toast(`User "${username}" created (${role})`, 'success');
      refreshUsers();
    } else {
      showFieldError('users-field-error', (r && r.error) || 'Could not create user');
    }
  } finally {
    if (btn) setBtnBusy(btn, false);
  }
}

async function updateUserRole(id, role) {
  if (!id || !role) return;
  const r = await api(`/api/auth/users/${encodeURIComponent(id)}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ role })
  });
  if (r && r.success) {
    toast('User role updated', 'success');
    refreshUsers();
  } else {
    toast((r && r.error) || 'Failed to update role', 'error');
    refreshUsers();
  }
}

async function deleteUser(id, username) {
  if (!id) return;
  const ok = await confirmDialog({ title: 'Delete user?', message: `Remove user "${username || id}" and revoke their active sessions?`, okText: 'Delete', danger: true });
  if (!ok) return;
  const r = await api(`/api/auth/users/${encodeURIComponent(id)}`, { method: 'DELETE' });
  if (r && r.success) {
    toast('User removed', 'info');
    refreshUsers();
  } else {
    toast((r && r.error) || 'Failed to remove user', 'error');
  }
}

function securityAnchorGo(el) {
  const targetId = (el && el.dataset.anchor) || '';
  const t = document.getElementById(targetId);
  if (!t) return;
  if (t.tagName === 'DETAILS') t.open = true;
  try {
    const nav = el && el.closest('.sec-subnav');
    if (nav) nav.querySelectorAll('[data-action="security-anchor"]').forEach(btn => {
      if (btn === el) btn.setAttribute('aria-current', 'true'); else btn.removeAttribute('aria-current');
    });
  } catch {}
  t.scrollIntoView({ block: 'start' });
  try {
    const heading = t.querySelector('summary, h2, h3, h4, button, [tabindex]') || t;
    if (!heading.hasAttribute('tabindex')) heading.setAttribute('tabindex', '-1');
    heading.focus({ preventScroll: true });
  } catch {}
}

// Declarative controls owned by this feature.
uiActions.register("click", {
  "open-security-review": function (event) { return openSecurityReview(); },
  "change-pin": function (event) { return changePin(); },
  "security-anchor": function (event) { return securityAnchorGo(this); },
  "refresh-license": function (event) { return refreshLicense(); },
  "copy-license-machine-id": function () { return copyLicenseMachineId(); },
  "save-license-key": function (event) { return saveLicenseKey(); },
  "remove-license-key": function (event) { return removeLicenseKey(); },
  "dismiss-lic-grace-banner": function () { return dismissLicenseGraceBanner(); },
  "start-checkout-pro": function (event) { return startCheckout('pro'); },
  "start-checkout": function () { return startCheckout(); },
  "request-license-email": function () { return requestLicenseEmail(); },
  "copy-license-email": function () { return copyLicenseEmail(); },
  "open-billing-portal": function () { return openBillingPortal(); },
  "refresh-renewals": function () { return refreshRenewals(); },
  "claim-renewal": function () { return claimRenewal(this); },
  "save-runtime-policy": function () { return saveRuntimePolicy(); },
  "load-runtime-policy": function () { return loadRuntimePolicy(); },
  "refresh-audit-log": function () { return refreshAuditLog(); },
  "export-audit-json": function () { return exportAuditLog('json'); },
  "export-audit-csv": function () { return exportAuditLog('csv'); },
  "clear-audit-log": function () { return clearAuditLog(); },
  "refresh-sessions": function (event) { return refreshSessions(); },
  "revoke-other-sessions": function (event) { return revokeOtherSessions(); },
  "refresh-trusted-browsers": function () { return refreshTrustedBrowsers(); },
  "revoke-other-safe-devices": function () { return revokeOtherTrustedBrowsers(); },
  "revoke-safe-device": function () { return revokeTrustedBrowser(this.dataset.deviceId); },
  "create-tunnel": function (event) { return createTunnel(); },
  "copy-text-ssh-once-cmd": function () { return copyText((document.getElementById('ssh-once-cmd')?.textContent || '').trim()); },
  "login-with-passkey": function () { return loginWithPasskey(); },
  "register-passkey": function () { return registerPasskey(); },
  "refresh-passkeys": function () { return refreshPasskeys(); },
  "delete-passkey": function () { return deletePasskey(this.dataset.credId); },
  "create-user": function () { return createUser(); },
  "refresh-users": function () { return refreshUsers(); },
  "delete-user": function () { return deleteUser(this.dataset.userId, this.dataset.username); },
  "toggle-mobile-pair-qr": function () { return toggleMobilePairQR(); },
});
try { applyMobileStorePolicy(); } catch {}
uiActions.register("keydown", {
  "create-tunnel": function (event) { if(event.key==='Enter'){event.preventDefault();return createTunnel();} },
  "copy-text-ssh-once-cmd": function (event) { if(event.key==='Enter'||event.key===' '){event.preventDefault();copyText((document.getElementById('ssh-once-cmd')?.textContent || '').trim());} },
});
uiActions.register("input", {
  "filter-audit-log": function () { return filterAuditLog(); },
});
uiActions.register('change', {
  'sync-billing-seats': function () { return syncBillingSeats(); },
  'toggle-tunnel-mode': function () { return toggleTunnelMode(); },
  'filter-audit-role': function () { return filterAuditLog(); },
  'update-user-role': function () { return updateUserRole(this.dataset.userId, this.value); },
});

