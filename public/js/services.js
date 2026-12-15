// ── Services & Containers Panel (F-02) ──
// Lists Docker/Podman containers and systemd user/system units, supports
// start/stop/restart with confirmation, capped SSE live log streaming, and
// 1-click container exec via single-use exec tickets.
let _servicesActiveTab = 'containers';
let _servicesContainers = [];
let _servicesSystemd = [];
let _servicesRuntime = null;
let _servicesSystemdAvail = { user: false, system: false };
let _servicesReqId = 0;
let _svcLogSource = null;
let _svcLogPaused = false;
let _svcLogBuffer = [];
const SVC_LOG_MAX_LINES = 800;

function openServicesPanel(tab) {
  if (tab) _servicesActiveTab = tab;
  if (typeof hideAllCtxMenus === 'function') hideAllCtxMenus();
  const more = document.getElementById('more-menu');
  if (more) more.classList.remove('open');
  openOverlay('services-overlay');
  _updateServicesTabButtons();
  refreshServicesList();
}

function _updateServicesTabButtons() {
  document.querySelectorAll('#services-overlay .svc-tab-btn, #rail-pane-services .rail-subtab').forEach(btn => {
    const active = btn.dataset.svcTab === _servicesActiveTab;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', active ? 'true' : 'false');
  });
}

function switchServicesTab(el) {
  const tab = el && el.dataset ? el.dataset.svcTab : 'containers';
  if (!tab || tab === _servicesActiveTab) return;
  _servicesActiveTab = tab;
  _updateServicesTabButtons();
  refreshServicesList();
}

async function refreshServicesList() {
  const listEl = document.getElementById('services-list');
  const metaEl = document.getElementById('services-meta');
  const railListEl = document.getElementById('rail-services-list');
  const railMetaEl = document.getElementById('rail-services-meta');
  if (!listEl && !railListEl) return;
  const reqId = ++_servicesReqId;
  const tab = _servicesActiveTab;
  const setHtml = (html) => {
    if (listEl) listEl.innerHTML = html;
    if (railListEl) railListEl.innerHTML = html;
  };
  const setMeta = (text) => {
    if (metaEl) metaEl.textContent = text;
    if (railMetaEl) railMetaEl.textContent = text;
  };
  setHtml('<div class="svc-empty">Loading…</div>');
  try {
    if (tab === 'containers') {
      const r = await api('/api/services/containers');
      if (reqId !== _servicesReqId) return;
      if (r.error) { setMeta(''); setHtml(`<div class="svc-empty">${esc(r.error)}</div>`); return; }
      _servicesRuntime = r.runtime || null;
      _servicesContainers = Array.isArray(r.containers) ? r.containers : [];
      setMeta(r.available ? `Runtime: ${r.runtime} · ${_servicesContainers.length}` : 'No Docker or Podman runtime detected');
      renderServicesList();
    } else {
      const scope = tab === 'systemd-system' ? 'system' : 'user';
      const r = await api(`/api/services/units?scope=${encodeURIComponent(scope)}`);
      if (reqId !== _servicesReqId) return;
      if (r.error) { setMeta(''); setHtml(`<div class="svc-empty">${esc(r.error)}</div>`); return; }
      _servicesSystemdAvail[scope] = !!r.available;
      _servicesSystemd = Array.isArray(r.units) ? r.units : [];
      setMeta(r.available ? `systemd (${scope}) · ${_servicesSystemd.length} units` : `systemctl (${scope}) unavailable`);
      renderServicesList();
    }
  } catch (e) {
    if (reqId !== _servicesReqId) return;
    setMeta('');
    setHtml(`<div class="svc-empty">${esc(e.message || 'Failed to load services')}</div>`);
  }
}

function _renderServicesInto(listEl, q, compact) {
  if (!listEl) return;
  const isViewer = document.body.classList.contains('role-viewer');

  if (_servicesActiveTab === 'containers') {
    const rows = _servicesContainers.filter(c => !q || `${c.name} ${c.image} ${c.status} ${c.id}`.toLowerCase().includes(q));
    if (!rows.length) {
      listEl.innerHTML = `<div class="svc-empty">${_servicesRuntime ? 'No matching containers' : 'Docker / Podman not found on this host.'}</div>`;
      return;
    }
    listEl.innerHTML = rows.map(c => {
      const running = String(c.state || c.status || '').toLowerCase().includes('up') || String(c.state || '').toLowerCase() === 'running';
      const badgeCls = running ? 'svc-badge ok' : 'svc-badge stopped';
      return `<div class="svc-row${compact ? ' svc-row-compact' : ''}">
        <div class="svc-main">
          <div class="svc-name-line">
            <span class="${badgeCls}">${running ? 'running' : esc(c.state || 'stopped')}</span>
            <span class="svc-name">${esc(c.name || c.id)}</span>
            ${!compact && c.image ? `<span class="svc-sub">${esc(c.image)}</span>` : ''}
          </div>
          <div class="svc-detail">${compact && c.image ? `${esc(c.image)} · ` : ''}${esc(c.status || '')}${c.ports ? ` · ${esc(c.ports)}` : ''}</div>
        </div>
        <div class="svc-actions">
          ${running && !isViewer ? `<button class="btn sm" data-action="svc-container-exec" data-id="${esc(c.id)}" data-name="${esc(c.name || c.id)}" title="Open interactive shell">Exec</button>` : ''}
          <button class="btn sm" data-action="svc-container-logs" data-id="${esc(c.id)}" data-name="${esc(c.name || c.id)}" title="Stream live logs">Logs</button>
          ${!isViewer ? (running
            ? `<button class="btn sm" data-action="svc-container-act" data-id="${esc(c.id)}" data-name="${esc(c.name || c.id)}" data-act="restart">Restart</button>
               <button class="btn sm danger" data-action="svc-container-act" data-id="${esc(c.id)}" data-name="${esc(c.name || c.id)}" data-act="stop">Stop</button>`
            : `<button class="btn sm primary" data-action="svc-container-act" data-id="${esc(c.id)}" data-name="${esc(c.name || c.id)}" data-act="start">Start</button>`) : ''}
        </div>
      </div>`;
    }).join('');
  } else {
    const scope = _servicesActiveTab === 'systemd-system' ? 'system' : 'user';
    const rows = _servicesSystemd.filter(u => {
      const uname = u.name || u.unit || '';
      return !q || `${uname} ${u.description} ${u.sub} ${u.active}`.toLowerCase().includes(q);
    });
    if (!rows.length) {
      listEl.innerHTML = `<div class="svc-empty">No matching systemd (${esc(scope)}) units</div>`;
      return;
    }
    listEl.innerHTML = rows.map(u => {
      const uname = u.name || u.unit || '';
      const active = u.active === 'active';
      const failed = u.active === 'failed';
      const badgeCls = active ? 'svc-badge ok' : (failed ? 'svc-badge err' : 'svc-badge stopped');
      return `<div class="svc-row${compact ? ' svc-row-compact' : ''}">
        <div class="svc-main">
          <div class="svc-name-line">
            <span class="${badgeCls}">${esc(u.active || u.sub || 'unknown')}</span>
            <span class="svc-name">${esc(uname)}</span>
          </div>
          <div class="svc-detail">${esc(u.description || '')}</div>
        </div>
        <div class="svc-actions">
          <button class="btn sm" data-action="svc-systemd-logs" data-unit="${esc(uname)}" data-scope="${esc(scope)}">Logs</button>
          ${!isViewer ? (active
            ? `<button class="btn sm" data-action="svc-systemd-act" data-unit="${esc(uname)}" data-scope="${esc(scope)}" data-act="restart">Restart</button>
               <button class="btn sm danger" data-action="svc-systemd-act" data-unit="${esc(uname)}" data-scope="${esc(scope)}" data-act="stop">Stop</button>`
            : `<button class="btn sm primary" data-action="svc-systemd-act" data-unit="${esc(uname)}" data-scope="${esc(scope)}" data-act="start">Start</button>`) : ''}
        </div>
      </div>`;
    }).join('');
  }
}

function renderServicesList() {
  const modalQ = (document.getElementById('services-filter')?.value || '').trim().toLowerCase();
  const railQ = (document.getElementById('rail-services-filter')?.value || '').trim().toLowerCase();
  _renderServicesInto(document.getElementById('services-list'), modalQ, false);
  _renderServicesInto(document.getElementById('rail-services-list'), railQ, true);
}

async function runContainerAction(el) {
  const id = el.dataset.id;
  const name = el.dataset.name || id;
  const act = el.dataset.act;
  if (!id || !act) return;
  if (act === 'stop' || act === 'restart') {
    const ok = await confirmDialog({
      title: `${act === 'stop' ? 'Stop' : 'Restart'} container`,
      message: `${act === 'stop' ? 'Stop' : 'Restart'} container "${name}"?`,
      danger: act === 'stop',
      okText: act === 'stop' ? 'Stop' : 'Restart',
    });
    if (!ok) return;
  }
  setBtnBusy(el, true);
  try {
    const r = await api(`/api/services/containers/${encodeURIComponent(id)}/${encodeURIComponent(act)}`, { method: 'POST' });
    if (r.error) toast(r.error, 'error');
    else { toast(`Container ${name}: ${act} completed`, 'success'); refreshServicesList(); }
  } finally {
    setBtnBusy(el, false);
  }
}

async function runSystemdAction(el) {
  const unit = el.dataset.unit;
  const scope = el.dataset.scope || 'user';
  const act = el.dataset.act;
  if (!unit || !act) return;
  if (act === 'stop' || act === 'restart') {
    const ok = await confirmDialog({
      title: `${act === 'stop' ? 'Stop' : 'Restart'} service`,
      message: `${act === 'stop' ? 'Stop' : 'Restart'} systemd unit "${unit}" (${scope})?`,
      danger: act === 'stop',
      okText: act === 'stop' ? 'Stop' : 'Restart',
    });
    if (!ok) return;
  }
  setBtnBusy(el, true);
  try {
    const r = await api(`/api/services/units/${encodeURIComponent(unit)}/${encodeURIComponent(act)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope }),
    });
    if (r.error) toast(r.error, 'error');
    else { toast(`Service ${unit}: ${act} completed`, 'success'); refreshServicesList(); }
  } finally {
    setBtnBusy(el, false);
  }
}

async function openContainerExec(el) {
  const id = el.dataset.id;
  const name = el.dataset.name || id;
  if (!id) return;
  setBtnBusy(el, true);
  try {
    const r = await api(`/api/services/containers/${encodeURIComponent(id)}/exec-ticket`, { method: 'POST' });
    if (r.error || !r.ticket) { toast(r.error || 'Could not start exec session', 'error'); return; }
    closeOverlay('services-overlay');
    newTab(`ctr:${name}`, undefined, undefined, { execTicket: r.ticket });
  } finally {
    setBtnBusy(el, false);
  }
}

function stopServiceLogStream() {
  if (_svcLogSource) {
    try { _svcLogSource.close(); } catch {}
    _svcLogSource = null;
  }
  _svcLogPaused = false;
  _svcLogBuffer = [];
}

function _appendServiceLogLine(line) {
  const pre = document.getElementById('service-logs-output');
  if (!pre) return;
  if (_svcLogPaused) {
    _svcLogBuffer.push(line);
    if (_svcLogBuffer.length > SVC_LOG_MAX_LINES) _svcLogBuffer.shift();
    return;
  }
  const div = document.createElement('div');
  div.className = 'svc-log-line';
  div.textContent = line;
  pre.appendChild(div);
  while (pre.childNodes.length > SVC_LOG_MAX_LINES) pre.removeChild(pre.firstChild);
  const auto = document.getElementById('service-logs-autoscroll');
  if (!auto || auto.checked) pre.scrollTop = pre.scrollHeight;
}

function _openServiceLogStream(url, title) {
  stopServiceLogStream();
  openOverlay('service-logs-overlay');
  const titleEl = document.getElementById('service-logs-title');
  const pre = document.getElementById('service-logs-output');
  const pauseBtn = document.getElementById('service-logs-pause-btn');
  if (titleEl) titleEl.textContent = title;
  if (pre) pre.innerHTML = '';
  if (pauseBtn) pauseBtn.textContent = 'Pause';
  const sep = url.includes('?') ? '&' : '?';
  const authedUrl = (typeof authToken !== 'undefined' && authToken) ? `${url}${sep}token=${encodeURIComponent(authToken)}` : url;
  const es = new EventSource(authedUrl);
  _svcLogSource = es;
  const handleChunk = (ev) => {
    let text = '';
    try {
      const data = JSON.parse(ev.data);
      if (data && data.text != null) text = String(data.text);
      else if (data && data.line != null) text = String(data.line);
      else text = String(ev.data || '');
    } catch {
      text = String(ev.data || '');
    }
    const lines = text.replace(/\r\n/g, '\n').split('\n');
    if (lines.length > 1 && lines[lines.length - 1] === '') lines.pop();
    for (const l of lines) _appendServiceLogLine(l);
  };
  const handleDone = () => {
    _appendServiceLogLine('--- log stream ended ---');
    stopServiceLogStream();
  };
  es.onmessage = handleChunk;
  es.addEventListener('log', handleChunk);
  es.addEventListener('done', handleDone);
  es.addEventListener('end', handleDone);
  es.addEventListener('error', (ev) => {
    if (ev && typeof ev.data === 'string' && ev.data) {
      try {
        const d = JSON.parse(ev.data);
        if (d && d.error) _appendServiceLogLine(`--- error: ${d.error} ---`);
      } catch {
        _appendServiceLogLine(`--- error: ${ev.data} ---`);
      }
      stopServiceLogStream();
    }
  });
  es.onerror = () => {
    if (_svcLogSource === es && es.readyState === EventSource.CLOSED) {
      _appendServiceLogLine('--- stream disconnected ---');
      _svcLogSource = null;
    }
  };
}

function openContainerLogs(el) {
  const id = el.dataset.id;
  const name = el.dataset.name || id;
  if (!id) return;
  _openServiceLogStream(`/api/services/containers/${encodeURIComponent(id)}/logs?tail=150`, `Logs · ${name}`);
}

function openSystemdLogs(el) {
  const unit = el.dataset.unit;
  const scope = el.dataset.scope || 'user';
  if (!unit) return;
  _openServiceLogStream(`/api/services/units/${encodeURIComponent(unit)}/logs?scope=${encodeURIComponent(scope)}&tail=150`, `Logs · ${unit} (${scope})`);
}

function toggleServiceLogsPause(el) {
  _svcLogPaused = !_svcLogPaused;
  if (el) el.textContent = _svcLogPaused ? 'Resume' : 'Pause';
  if (!_svcLogPaused && _svcLogBuffer.length) {
    const queued = _svcLogBuffer.splice(0);
    for (const l of queued) _appendServiceLogLine(l);
  }
}

function clearServiceLogs() {
  const pre = document.getElementById('service-logs-output');
  if (pre) pre.innerHTML = '';
  _svcLogBuffer = [];
}

function closeServiceLogs() {
  stopServiceLogStream();
  closeOverlay('service-logs-overlay');
}

uiActions.register('click', {
  'open-services-panel': function () { return openServicesPanel(); },
  'svc-switch-tab': function () { return switchServicesTab(this); },
  'svc-refresh': function () { return refreshServicesList(); },
  'svc-container-act': function () { return runContainerAction(this); },
  'svc-container-exec': function () { return openContainerExec(this); },
  'svc-container-logs': function () { return openContainerLogs(this); },
  'svc-systemd-act': function () { return runSystemdAction(this); },
  'svc-systemd-logs': function () { return openSystemdLogs(this); },
  'svc-logs-pause': function () { return toggleServiceLogsPause(this); },
  'svc-logs-clear': function () { return clearServiceLogs(); },
  'svc-logs-close': function () { return closeServiceLogs(); },
  'close-services-overlay': function () { return closeOverlay('services-overlay'); },
});
uiActions.register('input', {
  'svc-filter': function () { return renderServicesList(); },
  'rail-svc-filter': function () { return renderServicesList(); },
});
