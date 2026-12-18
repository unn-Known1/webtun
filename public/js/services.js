// ── Services & Containers Panel ──
// Lists Docker/Podman containers (with Compose stack grouping & actions),
// systemd user/system units, and scheduled jobs (systemd timers, cron, launchd,
// Task Scheduler), with confirmation dialogs and capped SSE live log streaming.
let _servicesActiveTab = 'containers';
let _servicesContainers = [];
let _servicesSystemd = [];
let _servicesJobs = [];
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
      const stacks = new Set(_servicesContainers.map(c => c.compose?.project).filter(Boolean));
      const stackTxt = stacks.size ? ` · ${stacks.size} stack${stacks.size === 1 ? '' : 's'}` : '';
      setMeta(r.available ? `Runtime: ${r.runtime} · ${_servicesContainers.length}${stackTxt}` : 'No Docker or Podman runtime detected');
      renderServicesList();
    } else if (tab === 'jobs') {
      const r = await api('/api/services/jobs');
      if (reqId !== _servicesReqId) return;
      if (r.error) { setMeta(''); setHtml(`<div class="svc-empty">${esc(r.error)}</div>`); return; }
      _servicesJobs = Array.isArray(r.jobs) ? r.jobs : [];
      setMeta(`Scheduled jobs (${r.platform || 'host'}) · ${_servicesJobs.length}`);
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

function _renderContainerRow(c, compact, isViewer) {
  const running = String(c.state || c.status || '').toLowerCase().includes('up') || String(c.state || '').toLowerCase() === 'running';
  const badgeCls = running ? 'svc-badge ok' : 'svc-badge stopped';
  const label = c.compose?.service || c.name || c.id;
  return `<div class="svc-row${compact ? ' svc-row-compact' : ''}">
    <div class="svc-main">
      <div class="svc-name-line">
        <span class="${badgeCls}">${running ? 'running' : esc(c.state || 'stopped')}</span>
        <span class="svc-name">${esc(label)}</span>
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
}

function _renderServicesInto(listEl, q, compact) {
  if (!listEl) return;
  const isViewer = document.body.classList.contains('role-viewer');

  if (_servicesActiveTab === 'containers') {
    const rows = _servicesContainers.filter(c => {
      if (!q) return true;
      const hay = `${c.name} ${c.image} ${c.status} ${c.id} ${c.compose?.project || ''} ${c.compose?.service || ''}`.toLowerCase();
      return hay.includes(q);
    });
    if (!rows.length) {
      listEl.innerHTML = `<div class="svc-empty">${_servicesRuntime ? 'No matching containers' : 'Docker / Podman not found on this host.'}</div>`;
      return;
    }

    const stacksMap = new Map();
    const standalone = [];
    for (const c of rows) {
      const proj = c.compose && c.compose.project ? String(c.compose.project) : '';
      if (proj) {
        if (!stacksMap.has(proj)) stacksMap.set(proj, []);
        stacksMap.get(proj).push(c);
      } else {
        standalone.push(c);
      }
    }

    let html = '';
    for (const [project, members] of stacksMap.entries()) {
      const runningCount = members.filter(m => String(m.state || m.status || '').toLowerCase().includes('up') || String(m.state || '').toLowerCase() === 'running').length;
      const workingDir = members.find(m => m.compose && m.compose.workingDir)?.compose.workingDir || '';
      html += `<div class="svc-stack-card${compact ? ' compact' : ''}">
        <div class="svc-stack-head">
          <div class="svc-stack-title">
            <span class="svc-badge stack">compose</span>
            <span class="svc-name">${esc(project)}</span>
            <span class="svc-sub">${runningCount}/${members.length} up</span>
          </div>
          <div class="svc-actions">
            ${workingDir && !isViewer ? `<button class="btn sm" data-action="svc-stack-edit" data-project="${esc(project)}" data-dir="${esc(workingDir)}" title="Open compose file in editor">Edit Compose</button>` : ''}
            <button class="btn sm" data-action="svc-stack-logs" data-project="${esc(project)}" title="Stream compose project logs">Logs</button>
            ${!isViewer ? `
              <button class="btn sm primary" data-action="svc-stack-act" data-project="${esc(project)}" data-act="up" title="compose up -d">Up</button>
              <button class="btn sm" data-action="svc-stack-act" data-project="${esc(project)}" data-act="restart">Restart</button>
              ${!compact ? `<button class="btn sm danger" data-action="svc-stack-act" data-project="${esc(project)}" data-act="stop">Stop</button>` : ''}
              <button class="btn sm danger" data-action="svc-stack-act" data-project="${esc(project)}" data-act="down">Down</button>
            ` : ''}
          </div>
        </div>
        <div class="svc-stack-members">${members.map(c => _renderContainerRow(c, compact, isViewer)).join('')}</div>
      </div>`;
    }

    if (standalone.length) {
      if (stacksMap.size > 0) {
        html += `<div class="svc-group-label">Standalone Containers</div>`;
      }
      html += standalone.map(c => _renderContainerRow(c, compact, isViewer)).join('');
    }
    listEl.innerHTML = html;
  } else if (_servicesActiveTab === 'jobs') {
    const rows = _servicesJobs.filter(j => {
      if (!q) return true;
      const hay = `${j.name || ''} ${j.provider || ''} ${j.scope || ''} ${j.schedule || ''} ${j.command || ''} ${j.activates || ''} ${j.lastStatus || ''}`.toLowerCase();
      return hay.includes(q);
    });
    if (!rows.length) {
      listEl.innerHTML = '<div class="svc-empty">No scheduled jobs found on this host.</div>';
      return;
    }
    listEl.innerHTML = rows.map(j => {
      const canControl = !isViewer && !j.readOnly && j.provider === 'systemd-timer';
      const statusStr = String(j.lastStatus || (j.enabled ? 'enabled' : 'disabled'));
      const isOk = /active|ok|ready|scheduled/i.test(statusStr);
      const badgeCls = isOk ? 'svc-badge ok' : 'svc-badge stopped';
      const detailParts = [j.schedule || 'scheduled'];
      if (j.activates) detailParts.push(`→ ${j.activates}`);
      if (j.command) detailParts.push(j.command);
      if (j.scope) detailParts.push(`scope: ${j.scope}`);
      return `<div class="svc-row${compact ? ' svc-row-compact' : ''}">
        <div class="svc-main">
          <div class="svc-name-line">
            <span class="svc-badge stack">${esc(j.provider || 'job')}</span>
            <span class="${badgeCls}">${esc(statusStr)}</span>
            <span class="svc-name">${esc(j.name || j.id)}</span>
          </div>
          <div class="svc-detail">${esc(detailParts.join(' · '))}</div>
        </div>
        <div class="svc-actions">
          ${canControl ? `
            <button class="btn sm primary" data-action="svc-timer-act" data-unit="${esc(j.name)}" data-scope="${esc(j.scope || 'user')}" data-act="start">Start</button>
            <button class="btn sm" data-action="svc-timer-act" data-unit="${esc(j.name)}" data-scope="${esc(j.scope || 'user')}" data-act="restart">Restart</button>
            <button class="btn sm danger" data-action="svc-timer-act" data-unit="${esc(j.name)}" data-scope="${esc(j.scope || 'user')}" data-act="stop">Stop</button>
            ${!compact ? `<button class="btn sm" data-action="svc-timer-act" data-unit="${esc(j.name)}" data-scope="${esc(j.scope || 'user')}" data-act="${j.enabled ? 'disable' : 'enable'}">${j.enabled ? 'Disable' : 'Enable'}</button>` : ''}
          ` : `<span class="svc-sub">${j.readOnly ? 'read-only' : ''}</span>`}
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

async function runComposeStackAction(el) {
  const project = el.dataset.project;
  const act = el.dataset.act;
  if (!project || !act) return;
  if (act === 'stop' || act === 'down' || act === 'restart') {
    const ok = await confirmDialog({
      title: `Compose ${act}`,
      message: `Run "compose ${act}" on stack "${project}"?`,
      danger: act === 'stop' || act === 'down',
      okText: act.charAt(0).toUpperCase() + act.slice(1),
    });
    if (!ok) return;
  }
  setBtnBusy(el, true);
  try {
    const r = await api(`/api/services/stacks/${encodeURIComponent(project)}/${encodeURIComponent(act)}`, { method: 'POST' });
    if (r.error) toast(r.error, 'error');
    else { toast(`Stack ${project}: ${act} completed`, 'success'); refreshServicesList(); }
  } finally {
    setBtnBusy(el, false);
  }
}

async function runTimerAction(el) {
  const unit = el.dataset.unit;
  const scope = el.dataset.scope || 'user';
  const act = el.dataset.act;
  if (!unit || !act) return;
  if (act === 'stop' || act === 'restart' || act === 'disable') {
    const ok = await confirmDialog({
      title: `${act.charAt(0).toUpperCase() + act.slice(1)} timer`,
      message: `${act.charAt(0).toUpperCase() + act.slice(1)} timer "${unit}" (${scope})?`,
      danger: act === 'stop' || act === 'disable',
      okText: act.charAt(0).toUpperCase() + act.slice(1),
    });
    if (!ok) return;
  }
  setBtnBusy(el, true);
  try {
    const r = await api(`/api/services/jobs/systemd-timer/${encodeURIComponent(unit)}/${encodeURIComponent(act)}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope }),
    });
    if (r.error) toast(r.error, 'error');
    else { toast(`Timer ${unit}: ${act} completed`, 'success'); refreshServicesList(); }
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

let _svcLogEntries = [];
let _svcLogLevel = 'all';

function _classifyLogLine(line) {
  const s = String(line || '');
  if (/\b(error|err|fatal|panic|exception|traceback|failed|crit|critical)\b/i.test(s)) return 'error';
  if (/\b(warn|warning|deprecated)\b/i.test(s)) return 'warn';
  return 'info';
}

function _lineMatchesLogFilter(line, level) {
  if (_svcLogLevel !== 'all' && level !== _svcLogLevel) return false;
  const q = (document.getElementById('service-logs-filter')?.value || '').trim().toLowerCase();
  if (q && !String(line || '').toLowerCase().includes(q)) return false;
  return true;
}

function _updateServiceLogCount(shown) {
  const countEl = document.getElementById('service-logs-count');
  if (!countEl) return;
  const total = _svcLogEntries.length;
  countEl.textContent = shown === total ? `${total} lines` : `${shown} / ${total} lines`;
}

function _renderServiceLogsFiltered() {
  const pre = document.getElementById('service-logs-output');
  if (!pre) return;
  pre.innerHTML = '';
  let shown = 0;
  for (const entry of _svcLogEntries) {
    if (!_lineMatchesLogFilter(entry.text, entry.level)) continue;
    const div = document.createElement('div');
    div.className = 'svc-log-line' + (entry.level === 'error' ? ' is-err' : (entry.level === 'warn' ? ' is-warn' : ''));
    div.textContent = entry.text;
    pre.appendChild(div);
    shown++;
  }
  _updateServiceLogCount(shown);
  const auto = document.getElementById('service-logs-autoscroll');
  if (!auto || auto.checked) pre.scrollTop = pre.scrollHeight;
}

function setServiceLogsLevel(el) {
  const level = (el && el.dataset && el.dataset.level) ? el.dataset.level : 'all';
  _svcLogLevel = ['all', 'error', 'warn'].includes(level) ? level : 'all';
  document.querySelectorAll('#service-logs-overlay .svc-log-chip').forEach(btn => {
    const active = btn.dataset.level === _svcLogLevel;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  _renderServiceLogsFiltered();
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
  const level = _classifyLogLine(line);
  _svcLogEntries.push({ text: line, level });
  if (_svcLogEntries.length > SVC_LOG_MAX_LINES) _svcLogEntries.shift();

  if (_lineMatchesLogFilter(line, level)) {
    const div = document.createElement('div');
    div.className = 'svc-log-line' + (level === 'error' ? ' is-err' : (level === 'warn' ? ' is-warn' : ''));
    div.textContent = line;
    pre.appendChild(div);
    while (pre.childNodes.length > SVC_LOG_MAX_LINES) pre.removeChild(pre.firstChild);
    const auto = document.getElementById('service-logs-autoscroll');
    if (!auto || auto.checked) pre.scrollTop = pre.scrollHeight;
  }
  _updateServiceLogCount(pre.childNodes.length);
}

function _openServiceLogStream(url, title) {
  stopServiceLogStream();
  _svcLogEntries = [];
  _svcLogLevel = 'all';
  const filterEl = document.getElementById('service-logs-filter');
  if (filterEl) filterEl.value = '';
  document.querySelectorAll('#service-logs-overlay .svc-log-chip').forEach(btn => {
    const active = btn.dataset.level === 'all';
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  openOverlay('service-logs-overlay');
  const titleEl = document.getElementById('service-logs-title');
  const pre = document.getElementById('service-logs-output');
  const pauseBtn = document.getElementById('service-logs-pause-btn');
  if (titleEl) titleEl.textContent = title;
  if (pre) pre.innerHTML = '';
  if (pauseBtn) pauseBtn.textContent = 'Pause';
  _updateServiceLogCount(0);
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

function openComposeStackLogs(el) {
  const project = el.dataset.project;
  if (!project) return;
  _openServiceLogStream(`/api/services/stacks/${encodeURIComponent(project)}/logs?tail=150`, `Stack Logs · ${project}`);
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

async function editComposeFile(el) {
  const dir = (el && el.dataset && el.dataset.dir) ? el.dataset.dir.trim() : '';
  const project = (el && el.dataset && el.dataset.project) ? el.dataset.project.trim() : '';
  if (!dir) { toast('Compose directory is unavailable for this stack', 'warning'); return; }
  const candidates = ['compose.yaml', 'compose.yml', 'docker-compose.yml', 'docker-compose.yaml'];
  setBtnBusy(el, true);
  try {
    for (const file of candidates) {
      const r = await api(`/api/files/resolve?path=${encodeURIComponent(file)}&cwd=${encodeURIComponent(dir)}`, { silent: true });
      if (r && r.error) {
        toast(r.error, 'error');
        return;
      }
      if (r && r.exists && r.isFile && r.path) {
        closeOverlay('services-overlay');
        if (typeof openFileEditor === 'function') {
          await openFileEditor(r.path);
          return;
        }
      }
    }
    toast(`No compose file found for "${project || 'stack'}" in ${dir}`, 'warning');
  } finally {
    setBtnBusy(el, false);
  }
}

function clearServiceLogs() {
  const pre = document.getElementById('service-logs-output');
  if (pre) pre.innerHTML = '';
  _svcLogBuffer = [];
  _svcLogEntries = [];
  _updateServiceLogCount(0);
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
  'svc-stack-act': function () { return runComposeStackAction(this); },
  'svc-stack-edit': function () { return editComposeFile(this); },
  'svc-stack-logs': function () { return openComposeStackLogs(this); },
  'svc-timer-act': function () { return runTimerAction(this); },
  'svc-systemd-act': function () { return runSystemdAction(this); },
  'svc-systemd-logs': function () { return openSystemdLogs(this); },
  'svc-logs-pause': function () { return toggleServiceLogsPause(this); },
  'svc-logs-level': function () { return setServiceLogsLevel(this); },
  'svc-logs-clear': function () { return clearServiceLogs(); },
  'svc-logs-close': function () { return closeServiceLogs(); },
  'close-services-overlay': function () { return closeOverlay('services-overlay'); },
});
uiActions.register('input', {
  'svc-filter': function () { return renderServicesList(); },
  'rail-svc-filter': function () { return renderServicesList(); },
  'svc-logs-filter': function () { return _renderServiceLogsFiltered(); },
});
