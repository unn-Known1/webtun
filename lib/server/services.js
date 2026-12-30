'use strict';

const fsPromises = require('fs').promises;
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { sendErr } = require('./errors');
const { spawnRead: defaultSpawnRead } = require('./process');

const CONTAINER_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/;
const UNIT_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.@:-]{0,127}$/;
const ALLOWED_ACTIONS = new Set(['start', 'stop', 'restart']);
const ALLOWED_STACK_ACTIONS = new Set(['up', 'restart', 'stop', 'down']);
const ALLOWED_TIMER_ACTIONS = new Set(['start', 'stop', 'restart', 'enable', 'disable']);
const EXEC_TICKET_TTL_MS = 30 * 1000;
const MAX_EXEC_TICKETS = 32;
const MAX_LOG_STREAMS_GLOBAL = 16;
const MAX_LOG_STREAMS_PER_TOKEN = 4;
const RUNTIME_CACHE_TTL_MS = 60 * 1000;

function parseLabelsString(raw) {
  const map = {};
  if (!raw) return map;
  if (typeof raw === 'object' && !Array.isArray(raw)) return raw;
  for (const part of String(raw).split(',')) {
    const eq = part.indexOf('=');
    if (eq === -1) continue;
    const k = part.slice(0, eq).trim();
    const v = part.slice(eq + 1).trim();
    if (k) map[k] = v;
  }
  return map;
}

function parseSystemdTimersText(text, scope) {
  const jobs = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    const m = line.match(/(\S+\.timer)\s+(\S+\.service)\s*$/);
    if (!m) continue;
    const unit = m[1];
    if (!UNIT_NAME_RE.test(unit)) continue;
    const prefix = line.slice(0, m.index).trim();
    jobs.push({
      id: `systemd:${scope}:${unit}`,
      provider: 'systemd-timer',
      scope,
      name: unit,
      activates: m[2],
      schedule: prefix || 'scheduled',
      lastStatus: 'active',
      enabled: true,
      readOnly: false,
    });
  }
  return jobs;
}

function parseCrontabText(text) {
  const jobs = [];
  let idx = 0;
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#') || /^[A-Za-z_][A-Za-z0-9_]*=/.test(line)) continue;
    let schedule = '';
    let command = '';
    if (line.startsWith('@')) {
      const sp = line.indexOf(' ');
      if (sp === -1) continue;
      schedule = line.slice(0, sp);
      command = line.slice(sp + 1).trim();
    } else {
      const m = line.match(/^(\S+\s+\S+\s+\S+\s+\S+\s+\S+)\s+(.*)$/);
      if (!m) continue;
      schedule = m[1];
      command = m[2].trim();
    }
    if (!command) continue;
    idx++;
    jobs.push({
      id: `cron:user:${idx}`,
      provider: 'cron',
      scope: 'user',
      name: command.slice(0, 64),
      schedule,
      command: command.slice(0, 300),
      lastStatus: 'scheduled',
      enabled: true,
      readOnly: true,
    });
  }
  return jobs;
}

function parseNdjson(text) {
  const out = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    try {
      const parsed = JSON.parse(line);
      if (Array.isArray(parsed)) out.push(...parsed);
      else if (parsed && typeof parsed === 'object') out.push(parsed);
    } catch {}
  }
  return out;
}

function normalizeContainer(raw, runtime) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.ID || raw.Id || raw.id || '').slice(0, 64);
  if (!id) return null;
  let name = raw.Names || raw.Name || raw.name || id;
  if (Array.isArray(name)) name = name[0] || id;
  name = String(name).replace(/^\//, '').slice(0, 128);
  const image = String(raw.Image || raw.image || '').slice(0, 160);
  const state = String(raw.State || raw.state || '').toLowerCase().slice(0, 32);
  const status = String(raw.Status || raw.status || state || '').slice(0, 128);
  const ports = Array.isArray(raw.Ports)
    ? raw.Ports.map(p => (p && typeof p === 'object' ? `${p.host_port || p.PublicPort || ''}->${p.container_port || p.PrivatePort || ''}` : String(p))).filter(Boolean).join(', ')
    : String(raw.Ports || raw.ports || '');
  const labels = parseLabelsString(raw.Labels || raw.labels);
  const composeProject = String(labels['com.docker.compose.project'] || '').slice(0, 128);
  const compose = composeProject ? {
    project: composeProject,
    service: String(labels['com.docker.compose.service'] || name).slice(0, 128),
    workingDir: String(labels['com.docker.compose.project.working_dir'] || '').slice(0, 400),
    configFiles: String(labels['com.docker.compose.project.config_files'] || '').slice(0, 400),
  } : null;
  return {
    id,
    name,
    image,
    state: state || (/^up\b/i.test(status) ? 'running' : 'exited'),
    status,
    ports: ports.slice(0, 200),
    runtime,
    ...(compose ? { compose } : {}),
  };
}

function parseSystemdUnitsText(text, scope) {
  const units = [];
  for (const rawLine of String(text || '').split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line) continue;
    // UNIT LOAD ACTIVE SUB DESCRIPTION...
    const m = line.match(/^(\S+)\s+(\S+)\s+(\S+)\s+(\S+)(?:\s+(.*))?$/);
    if (!m) continue;
    const [, name, load, active, sub, description = ''] = m;
    if (!UNIT_NAME_RE.test(name)) continue;
    units.push({
      name,
      unit: name,
      load,
      active,
      sub,
      description: description.trim().slice(0, 200),
      scope,
    });
  }
  return units;
}

function createServicesService(options) {
  const {
    app,
    checkPin,
    requirePinSet,
    requireRole = () => (req, res, next) => next(),
    isViewerReq = () => false,
    rateLimiter,
    authRateLimiter,
    spawnRead = defaultSpawnRead,
    logAudit = () => {},
    paths = null,
    allowFullFs = process.env.ALLOW_FULL_FS !== 'false' && process.env.ALLOW_FULL_FS !== '0',
    spawnFn = spawn,
    now = Date.now,
  } = options;

  let runtimeCache = { at: 0, data: null };
  const activeLogProcs = new Set(); // { proc, tokenKey }
  const execTickets = new Map(); // ticketId -> { runtime, containerId, authToken, expiresAt }

  function countStreamsForToken(tokenKey) {
    let n = 0;
    for (const s of activeLogProcs) if (s.tokenKey === tokenKey) n++;
    return n;
  }

  function pruneExecTickets() {
    const t = now();
    for (const [k, v] of execTickets) {
      if (v.expiresAt <= t) execTickets.delete(k);
    }
    while (execTickets.size >= MAX_EXEC_TICKETS) {
      const oldest = execTickets.keys().next().value;
      if (!oldest) break;
      execTickets.delete(oldest);
    }
  }

  async function detectRuntimes(force = false) {
    if (!force && runtimeCache.data && now() - runtimeCache.at < RUNTIME_CACHE_TTL_MS) {
      return runtimeCache.data;
    }
    const probe = async (cmd, args) => {
      try {
        const out = await spawnRead(cmd, args, { timeout: 2500 });
        return !!(out && out.trim());
      } catch {
        return false;
      }
    };
    const [hasDocker, hasPodman, hasSystemctl] = await Promise.all([
      probe('docker', ['version', '--format', '{{.Client.Version}}']),
      probe('podman', ['--version']),
      os.platform() === 'linux' ? probe('systemctl', ['--version']) : Promise.resolve(false),
    ]);
    const containerRuntime = hasDocker ? 'docker' : (hasPodman ? 'podman' : null);
    const data = {
      docker: hasDocker,
      podman: hasPodman,
      containerRuntime,
      systemd: hasSystemctl,
      platform: os.platform(),
    };
    runtimeCache = { at: now(), data };
    return data;
  }

  function consumeExecTicket(ticketId, authToken) {
    pruneExecTickets();
    if (typeof ticketId !== 'string' || !ticketId) return null;
    const rec = execTickets.get(ticketId);
    if (!rec) return null;
    execTickets.delete(ticketId); // single-use
    if (rec.expiresAt <= now()) return null;
    if (rec.authToken && rec.authToken !== authToken) return null;
    return { runtime: rec.runtime, containerId: rec.containerId };
  }

  function streamLogsSse(req, res, bin, args) {
    const rawKey = String(req.authToken || req.ip || 'anon');
    const tokenKey = crypto.createHash('sha256').update(rawKey).digest('hex').slice(0, 16);
    if (activeLogProcs.size >= MAX_LOG_STREAMS_GLOBAL || countStreamsForToken(tokenKey) >= MAX_LOG_STREAMS_PER_TOKEN) {
      return res.status(429).json({ error: 'Too many active log streams — close an existing stream first' });
    }

    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    if (typeof res.flushHeaders === 'function') res.flushHeaders();

    let proc;
    try {
      proc = spawnFn(bin, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      res.write(`event: error\ndata: ${JSON.stringify({ error: e.message || 'spawn failed' })}\n\n`);
      return res.end();
    }

    const tracked = { proc, tokenKey };
    activeLogProcs.add(tracked);

    const sendLine = (text) => {
      if (res.writableEnded) return;
      res.write(`data: ${JSON.stringify({ text: String(text) })}\n\n`);
    };

    proc.stdout.on('data', chunk => sendLine(chunk.toString('utf8')));
    proc.stderr.on('data', chunk => sendLine(chunk.toString('utf8')));

    const heartbeat = setInterval(() => {
      if (!res.writableEnded) { try { res.write(': ping\n\n'); } catch {} }
    }, 20000);
    if (heartbeat.unref) heartbeat.unref();

    let cleaned = false;
    const cleanupStream = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(heartbeat);
      activeLogProcs.delete(tracked);
      try { if (proc.exitCode == null && !proc.killed) proc.kill('SIGTERM'); } catch {}
      setTimeout(() => { try { if (proc.exitCode == null && !proc.killed) proc.kill('SIGKILL'); } catch {} }, 1500).unref?.();
    };

    proc.on('error', err => {
      if (!res.writableEnded) {
        res.write(`event: error\ndata: ${JSON.stringify({ error: err.message || 'stream error' })}\n\n`);
        res.end();
      }
      cleanupStream();
    });
    proc.on('exit', code => {
      if (!res.writableEnded) {
        res.write(`event: done\ndata: ${JSON.stringify({ code: code ?? 0 })}\n\n`);
        res.end();
      }
      cleanupStream();
    });
    req.on('close', cleanupStream);
  }

  // ── Routes ───────────────────────────────────────────────────────────
  app.get('/api/services/status', rateLimiter, checkPin, async (req, res) => {
    try {
      const info = await detectRuntimes(req.query.refresh === '1');
      res.json({ success: true, ...info });
    } catch (e) { sendErr(res, e); }
  });

  app.get('/api/services/containers', rateLimiter, checkPin, async (req, res) => {
    try {
      const info = await detectRuntimes();
      if (!info.containerRuntime) {
        return res.json({ success: true, available: false, runtime: null, containers: [] });
      }
      const out = await spawnRead(info.containerRuntime, ['ps', '-a', '--format', '{{json .}}'], { timeout: 6000 });
      const containers = parseNdjson(out).map(r => normalizeContainer(r, info.containerRuntime)).filter(Boolean);
      res.json({ success: true, available: true, runtime: info.containerRuntime, containers });
    } catch (e) { sendErr(res, e); }
  });

  app.post('/api/services/containers/:id/exec-ticket', authRateLimiter, checkPin, requirePinSet, requireRole('admin'), async (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      if (!CONTAINER_ID_RE.test(id)) return res.status(400).json({ error: 'Invalid container ID' });
      const info = await detectRuntimes();
      if (!info.containerRuntime) return res.status(501).json({ error: 'No container runtime available' });
      pruneExecTickets();
      const ticket = crypto.randomBytes(24).toString('hex');
      execTickets.set(ticket, {
        runtime: info.containerRuntime,
        containerId: id,
        authToken: req.authToken || null,
        expiresAt: now() + EXEC_TICKET_TTL_MS,
      });
      try { logAudit('services.container.exec', req, { runtime: info.containerRuntime, container: id }); } catch {}
      res.json({ success: true, ticket, runtime: info.containerRuntime, id, expiresInMs: EXEC_TICKET_TTL_MS });
    } catch (e) { sendErr(res, e); }
  });

  app.post('/api/services/containers/:id/:action', authRateLimiter, checkPin, requirePinSet, requireRole('operator', 'admin'), async (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      const action = String(req.params.action || '').trim().toLowerCase();
      if (!CONTAINER_ID_RE.test(id)) return res.status(400).json({ error: 'Invalid container ID' });
      if (!ALLOWED_ACTIONS.has(action)) return res.status(400).json({ error: 'Invalid action (use start, stop, or restart)' });
      const info = await detectRuntimes();
      if (!info.containerRuntime) return res.status(501).json({ error: 'No container runtime (docker/podman) available' });
      await spawnRead(info.containerRuntime, [action, id], { timeout: 15000 });
      try { logAudit(`services.container.${action}`, req, { runtime: info.containerRuntime, container: id }); } catch {}
      res.json({ success: true, runtime: info.containerRuntime, id, action });
    } catch (e) { sendErr(res, e); }
  });

  app.get('/api/services/containers/:id/logs', checkPin, requireRole('operator', 'admin'), async (req, res) => {
    try {
      const id = String(req.params.id || '').trim();
      if (!CONTAINER_ID_RE.test(id)) return res.status(400).json({ error: 'Invalid container ID' });
      const info = await detectRuntimes();
      if (!info.containerRuntime) return res.status(501).json({ error: 'No container runtime available' });
      const tail = Math.min(Math.max(10, parseInt(req.query.tail, 10) || 200), 2000);
      streamLogsSse(req, res, info.containerRuntime, ['logs', '-f', '--tail', String(tail), id]);
    } catch (e) { sendErr(res, e); }
  });

  app.get('/api/services/units', rateLimiter, checkPin, async (req, res) => {
    try {
      const info = await detectRuntimes();
      if (!info.systemd) return res.json({ success: true, available: false, units: [] });
      const scope = req.query.scope === 'system' ? 'system' : 'user';
      const args = scope === 'user'
        ? ['--user', 'list-units', '--type=service', '--all', '--no-pager', '--no-legend', '--plain']
        : ['list-units', '--type=service', '--all', '--no-pager', '--no-legend', '--plain'];
      const out = await spawnRead('systemctl', args, { timeout: 6000 });
      const units = parseSystemdUnitsText(out, scope);
      res.json({ success: true, available: true, scope, units });
    } catch (e) { sendErr(res, e); }
  });

  app.post('/api/services/units/:name/:action', authRateLimiter, checkPin, requirePinSet, requireRole('operator', 'admin'), async (req, res) => {
    try {
      const name = String(req.params.name || '').trim();
      const action = String(req.params.action || '').trim().toLowerCase();
      const scope = ((req.body && req.body.scope) || req.query.scope) === 'system' ? 'system' : 'user';
      if (!UNIT_NAME_RE.test(name)) return res.status(400).json({ error: 'Invalid unit name' });
      if (!ALLOWED_ACTIONS.has(action)) return res.status(400).json({ error: 'Invalid action (use start, stop, or restart)' });
      const info = await detectRuntimes();
      if (!info.systemd) return res.status(501).json({ error: 'systemd is not available on this host' });
      const args = scope === 'user' ? ['--user', action, name] : [action, name];
      try {
        await spawnRead('systemctl', args, { timeout: 15000 });
      } catch (err) {
        const msg = String((err && err.message) || '');
        if (/interactive authentication|access denied|permission denied/i.test(msg)) {
          return res.status(403).json({ error: 'Permission denied by systemd — system units require elevated privileges; try User scope instead' });
        }
        throw err;
      }
      try { logAudit(`services.unit.${action}`, req, { unit: name, scope }); } catch {}
      res.json({ success: true, unit: name, scope, action });
    } catch (e) { sendErr(res, e); }
  });

  app.get('/api/services/units/:name/logs', checkPin, requireRole('operator', 'admin'), async (req, res) => {
    try {
      const name = String(req.params.name || '').trim();
      const scope = req.query.scope === 'system' ? 'system' : 'user';
      if (!UNIT_NAME_RE.test(name)) return res.status(400).json({ error: 'Invalid unit name' });
      const info = await detectRuntimes();
      if (!info.systemd) return res.status(501).json({ error: 'systemd is not available on this host' });
      const tail = Math.min(Math.max(10, parseInt(req.query.tail, 10) || 200), 2000);
      const args = scope === 'user'
        ? ['--user', '-u', name, '-f', '-n', String(tail), '--no-pager']
        : ['-u', name, '-f', '-n', String(tail), '--no-pager'];
      streamLogsSse(req, res, 'journalctl', args);
    } catch (e) { sendErr(res, e); }
  });

  app.post('/api/services/stacks/:project/:action', authRateLimiter, checkPin, requirePinSet, requireRole('admin'), async (req, res) => {
    try {
      const project = String(req.params.project || '').trim();
      const action = String(req.params.action || '').trim().toLowerCase();
      if (!CONTAINER_ID_RE.test(project)) return res.status(400).json({ error: 'Invalid Compose project name' });
      if (!ALLOWED_STACK_ACTIONS.has(action)) return res.status(400).json({ error: 'Invalid stack action (use up, restart, stop, or down)' });
      const info = await detectRuntimes();
      if (!info.containerRuntime) return res.status(501).json({ error: 'No container runtime available' });
      const body = req.body || {};
      const subArgs = action === 'up' ? ['up', '-d'] : [action];
      const composeArgs = ['compose', '-p', project];
      const spawnOpts = { timeout: 30000 };
      const confine = !allowFullFs;
      const checkSafePath = async (raw, expectDir) => {
        if (typeof raw !== 'string') throw Object.assign(new Error('Invalid Compose path'), { status: 400 });
        const trimmed = raw.trim();
        if (!trimmed || trimmed.includes('\0') || trimmed.startsWith('-')) {
          throw Object.assign(new Error('Invalid Compose path or flag'), { status: 400 });
        }
        const resolved = paths && typeof paths.realPathAsync === 'function'
          ? await paths.realPathAsync(trimmed, { confine })
          : (confine ? (() => { throw Object.assign(new Error('Workspace confinement unavailable for Compose paths'), { status: 403 }); })() : trimmed);
        const st = await fsPromises.stat(resolved).catch(() => null);
        if (!st) throw Object.assign(new Error('Compose path not found'), { status: 400 });
        if (expectDir && !st.isDirectory()) throw Object.assign(new Error('Compose workingDir must be a directory'), { status: 400 });
        if (!expectDir && !st.isFile()) throw Object.assign(new Error('Compose config file must be a regular file'), { status: 400 });
        return resolved;
      };
      if (typeof body.workingDir === 'string' && body.workingDir.trim()) {
        spawnOpts.cwd = await checkSafePath(body.workingDir, true);
      }
      if (typeof body.configFiles === 'string' && body.configFiles.trim()) {
        for (const f of body.configFiles.split(',').map(s => s.trim()).filter(Boolean).slice(0, 8)) {
          const safeFile = await checkSafePath(f, false);
          composeArgs.push('-f', safeFile);
        }
      }
      composeArgs.push(...subArgs);
      await spawnRead(info.containerRuntime, composeArgs, spawnOpts);
      try { logAudit(`services.stack.${action}`, req, { runtime: info.containerRuntime, project }); } catch {}
      res.json({ success: true, runtime: info.containerRuntime, project, action });
    } catch (e) { sendErr(res, e); }
  });

  app.get('/api/services/stacks/:project/logs', checkPin, requireRole('operator', 'admin'), async (req, res) => {
    try {
      const project = String(req.params.project || '').trim();
      if (!CONTAINER_ID_RE.test(project)) return res.status(400).json({ error: 'Invalid Compose project name' });
      const info = await detectRuntimes();
      if (!info.containerRuntime) return res.status(501).json({ error: 'No container runtime available' });
      const tail = Math.min(Math.max(10, parseInt(req.query.tail, 10) || 200), 2000);
      streamLogsSse(req, res, info.containerRuntime, ['compose', '-p', project, 'logs', '-f', '--tail', String(tail)]);
    } catch (e) { sendErr(res, e); }
  });

  app.get('/api/services/jobs', rateLimiter, checkPin, async (req, res) => {
    try {
      const plat = os.platform();
      const jobs = [];
      const redactCron = isViewerReq(req);
      if (plat === 'linux') {
        const info = await detectRuntimes();
        if (info.systemd) {
          for (const scope of ['user', 'system']) {
            try {
              const args = scope === 'user'
                ? ['--user', 'list-timers', '--all', '--no-pager', '--no-legend']
                : ['list-timers', '--all', '--no-pager', '--no-legend'];
              const out = await spawnRead('systemctl', args, { timeout: 4000 });
              jobs.push(...parseSystemdTimersText(out, scope));
            } catch {}
          }
        }
        try {
          const cronOut = await spawnRead('crontab', ['-l'], { timeout: 3000 });
          jobs.push(...parseCrontabText(cronOut).map(j => redactCron ? { ...j, name: 'cron job', command: '<redacted>' } : j));
        } catch {}
      } else if (plat === 'darwin') {
        try {
          const lcOut = await spawnRead('launchctl', ['list'], { timeout: 4000 });
          for (const rawLine of String(lcOut || '').split(/\r?\n/).slice(1)) {
            const m = rawLine.trim().match(/^(\S+)\s+(\S+)\s+(\S+)$/);
            if (!m) continue;
            jobs.push({
              id: `launchd:user:${m[3]}`,
              provider: 'launchd',
              scope: 'user',
              name: m[3],
              schedule: m[1] !== '-' ? `pid ${m[1]}` : 'on-demand',
              lastStatus: m[2] === '0' ? 'ok' : `exit ${m[2]}`,
              enabled: true,
              readOnly: true,
            });
          }
        } catch {}
        try {
          const cronOut = await spawnRead('crontab', ['-l'], { timeout: 3000 });
          jobs.push(...parseCrontabText(cronOut).map(j => redactCron ? { ...j, name: 'cron job', command: '<redacted>' } : j));
        } catch {}
      } else if (plat === 'win32') {
        try {
          const psOut = await spawnRead('powershell.exe', ['-Command', "Get-ScheduledTask | Select-Object -First 40 TaskName,State | ConvertTo-Json"], { timeout: 5000 });
          const parsed = JSON.parse(psOut);
          const list = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
          for (const t of list) {
            if (!t || !t.TaskName) continue;
            jobs.push({
              id: `win:${t.TaskName}`,
              provider: 'task-scheduler',
              scope: 'system',
              name: String(t.TaskName).slice(0, 120),
              schedule: 'Task Scheduler',
              lastStatus: String(t.State || 'ready'),
              enabled: String(t.State || '').toLowerCase() !== 'disabled',
              readOnly: true,
            });
          }
        } catch {}
      }
      res.json({ success: true, platform: plat, jobs });
    } catch (e) { sendErr(res, e); }
  });

  app.post('/api/services/jobs/systemd-timer/:name/:action', authRateLimiter, checkPin, requirePinSet, requireRole('operator', 'admin'), async (req, res) => {
    try {
      const name = String(req.params.name || '').trim();
      const action = String(req.params.action || '').trim().toLowerCase();
      const scope = ((req.body && req.body.scope) || req.query.scope) === 'system' ? 'system' : 'user';
      if (!UNIT_NAME_RE.test(name) || !name.endsWith('.timer')) return res.status(400).json({ error: 'Invalid timer unit name' });
      if (!ALLOWED_TIMER_ACTIONS.has(action)) return res.status(400).json({ error: 'Invalid timer action' });
      const info = await detectRuntimes();
      if (!info.systemd) return res.status(501).json({ error: 'systemd is not available on this host' });
      const args = scope === 'user' ? ['--user', action, name] : [action, name];
      try {
        await spawnRead('systemctl', args, { timeout: 15000 });
      } catch (err) {
        const msg = String((err && err.message) || '');
        if (/interactive authentication|access denied|permission denied/i.test(msg)) {
          return res.status(403).json({ error: 'Permission denied by systemd — system timers require elevated privileges; try User scope instead' });
        }
        throw err;
      }
      try { logAudit(`services.timer.${action}`, req, { unit: name, scope }); } catch {}
      res.json({ success: true, unit: name, scope, action });
    } catch (e) { sendErr(res, e); }
  });

  function dispose() {
    execTickets.clear();
    for (const tracked of Array.from(activeLogProcs)) {
      try { if (tracked.proc && tracked.proc.exitCode == null) tracked.proc.kill('SIGTERM'); } catch {}
    }
    activeLogProcs.clear();
  }

  return {
    detectRuntimes,
    consumeExecTicket,
    dispose,
    _parseNdjson: parseNdjson,
    _normalizeContainer: normalizeContainer,
    _parseSystemdUnitsText: parseSystemdUnitsText,
    _parseSystemdTimersText: parseSystemdTimersText,
    _parseCrontabText: parseCrontabText,
    _CONTAINER_ID_RE: CONTAINER_ID_RE,
    _UNIT_NAME_RE: UNIT_NAME_RE,
  };
}

module.exports = {
  createServicesService,
  parseNdjson,
  parseLabelsString,
  normalizeContainer,
  parseSystemdUnitsText,
  parseSystemdTimersText,
  parseCrontabText,
};
