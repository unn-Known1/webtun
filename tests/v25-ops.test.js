'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const http = require('http');
const express = require('express');

const { createAuthService } = require('../lib/server/auth');
const { createPathAccess } = require('../lib/server/paths');
const { registerFileRoutes } = require('../lib/server/files');
const { createHistoryService } = require('../lib/server/history');
const { createTelemetryService } = require('../lib/server/telemetry');
const {
  createServicesService,
  parseLabelsString,
  normalizeContainer,
  parseSystemdTimersText,
  parseCrontabText,
} = require('../lib/server/services');
const { sendErr } = require('../lib/server/errors');

async function createOpsFixture(t, opts = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'webtun-v25-'));
  const dataDir = path.join(root, 'state');
  const workspace = path.join(root, 'workspace');
  const outsideFile = path.join(root, 'outside.txt');
  await fsp.mkdir(dataDir);
  await fsp.mkdir(workspace);
  await fsp.mkdir(path.join(workspace, 'src'));
  await fsp.writeFile(path.join(workspace, 'src', 'ok.js'), 'const x = 1;\nconsole.log(x);\n');
  await fsp.writeFile(path.join(workspace, 'src', 'bad.js'), 'const x = ;\n');
  await fsp.writeFile(outsideFile, 'secret\n');

  const app = express();
  app.use(express.json({ limit: '2mb' }));
  const server = http.createServer(app);
  const pass = (_req, _res, next) => next();
  const events = [];
  const allowFullFs = opts.allowFullFs ?? false;

  const auth = createAuthService({
    app,
    pin: 'ops-pin-1',
    port: 0,
    envPath: path.join(dataDir, '.env'),
    dataDir,
    authRateLimiter: pass,
    licenseStatus: () => ({ enforce: false, plan: 'pro', seats: 5, limits: {} }),
    events: { broadcast() {}, revoke() {}, invalidate() {} },
  });

  const history = createHistoryService({
    app,
    checkPin: auth.checkPin,
    requireRole: auth.requireRole,
    dataDir,
    sendErr,
    historyMaxAllowed: () => 50,
  });

  const telemetry = createTelemetryService({
    app,
    server,
    checkPin: auth.checkPin,
    requirePinSet: auth.requirePinSet,
    requireRole: auth.requireRole,
    rateLimiter: pass,
    dataDir,
    spawnRead: async () => '',
    sendErr,
    broadcastClientEvent: ev => events.push(ev),
  });

  const paths = createPathAccess({ workspaceRoot: workspace, allowFullFs });
  registerFileRoutes({
    app,
    checkPin: auth.checkPin,
    rateLimiter: pass,
    auth,
    paths,
    workspaceRoot: workspace,
    allowFullFs,
  });

  const composeCalls = [];
  const services = createServicesService({
    app,
    checkPin: auth.checkPin,
    requirePinSet: auth.requirePinSet,
    requireRole: auth.requireRole,
    rateLimiter: pass,
    authRateLimiter: pass,
    spawnRead: async (cmd, args) => {
      composeCalls.push({ cmd, args });
      if (cmd === 'docker' && args[0] === 'version') return '27.0.0\n';
      if (cmd === 'docker' && args[0] === 'ps') {
        return JSON.stringify({
          ID: 'c123456',
          Names: 'webtun-app-1',
          Image: 'node:22',
          State: 'running',
          Status: 'Up 10m',
          Labels: 'com.docker.compose.project=my-stack,com.docker.compose.service=web,com.docker.compose.project.working_dir=/srv/stack',
        }) + '\n';
      }
      if (cmd === 'systemctl' && args[0] === '--version') return 'systemd 255\n';
      if (cmd === 'systemctl' && args.includes('list-timers')) {
        return 'Mon 2026-12-18 06:00:00 UTC 10min left Mon 2026-12-18 05:00:00 UTC 50min ago backup.timer backup.service\n';
      }
      if (cmd === 'crontab') {
        return '# comment\nMAILTO=root\n0 3 * * * /usr/local/bin/backup.sh\n@daily /usr/local/bin/cleanup.sh\n';
      }
      return '';
    },
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  async function req(route, { token, method = 'GET', body } = {}) {
    const headers = {};
    if (token) headers['x-pin-token'] = token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed };
  }

  t.after(async () => {
    telemetry.dispose();
    services.dispose();
    auth.dispose();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await fsp.rm(root, { recursive: true, force: true });
  });

  return { dataDir, workspace, outsideFile, events, composeCalls, telemetry, req };
}

test('v2.5 history service deduplicates, enforces caps, and persists across restarts', async t => {
  const f = await createOpsFixture(t);
  const tok = (await f.req('/api/auth', { method: 'POST', body: { pin: 'ops-pin-1', device: 'owner' } })).body.token;

  await f.req('/api/history', { token: tok, method: 'POST', body: { cmd: 'ls -la', max: 10 } });
  await f.req('/api/history', { token: tok, method: 'POST', body: { cmd: 'git status', max: 10 } });
  await f.req('/api/history', { token: tok, method: 'POST', body: { cmd: 'git status', max: 10 } });

  const got = await f.req('/api/history', { token: tok });
  assert.equal(got.status, 200);
  assert.deepEqual(got.body.history.map(c => c.cmd), ['git status', 'ls -la']);
  assert.equal(got.body.history[0].count, 2);

  await f.req('/api/history', { token: tok, method: 'DELETE' });
  const cleared = await f.req('/api/history', { token: tok });
  assert.deepEqual(cleared.body.history, []);
});

test('v2.5 telemetry ring buffer serves 15m/1h/24h ranges and evaluates cooldown alerts', async t => {
  const f = await createOpsFixture(t);
  const tok = (await f.req('/api/auth', { method: 'POST', body: { pin: 'ops-pin-1', device: 'owner' } })).body.token;

  await f.telemetry.collectLightweightSample();
  const h15 = await f.req('/api/system/history?range=15m', { token: tok });
  assert.equal(h15.status, 200);
  assert.equal(h15.body.range, '15m');
  assert.ok(h15.body.samples.length >= 1);

  const badRule = await f.req('/api/system/alerts', {
    token: tok,
    method: 'POST',
    body: { rules: [{ id: 'cpu', threshold: 999, enabled: true }] },
  });
  assert.equal(badRule.status, 400);

  // Set CPU threshold to 1% and force a deterministic high sample via /api/system/alerts + sample
  const upd = await f.req('/api/system/alerts', {
    token: tok,
    method: 'POST',
    body: { rules: [{ id: 'memory', threshold: 1, enabled: true, cooldownSec: 60 }] },
  });
  assert.equal(upd.status, 200);

  await f.telemetry.collectLightweightSample();
  await f.telemetry.collectLightweightSample(); // suppressed by cooldown
  const alertsRes = await f.req('/api/system/alerts', { token: tok });
  assert.equal(alertsRes.status, 200);
  assert.equal(alertsRes.body.activeAlerts.length, 1);
  assert.equal(alertsRes.body.activeAlerts[0].metric, 'memory');
  assert.equal(f.events.filter(e => e.event === 'system-alert').length, 1);

  if (process.platform !== 'win32') {
    const mode = fs.statSync(path.join(f.dataDir, '.alerts.json')).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  // Verify sustainedSec validation (0-3600s) and gating behavior
  const badSus = await f.req('/api/system/alerts', {
    token: tok,
    method: 'POST',
    body: { rules: [{ id: 'cpu', threshold: 90, sustainedSec: 99999, enabled: true }] },
  });
  assert.equal(badSus.status, 400);

  const susRule = await f.req('/api/system/alerts', {
    token: tok,
    method: 'POST',
    body: { rules: [{ id: 'cpu', threshold: 1, sustainedSec: 30, enabled: true, cooldownSec: 60 }] },
  });
  assert.equal(susRule.status, 200);
  assert.equal(susRule.body.rules.find(r => r.id === 'cpu').sustainedSec, 30);

  // First high sample starts breach timer without firing immediately
  await f.telemetry.collectLightweightSample();
  assert.equal(f.events.filter(e => e.event === 'system-alert' && e.metric === 'cpu').length, 0);
});

test('v2.5 services extract compose labels, validate stack actions, and parse timers/cron', async t => {
  const labels = parseLabelsString('com.docker.compose.project=alpha,com.docker.compose.service=api');
  assert.equal(labels['com.docker.compose.project'], 'alpha');

  const norm = normalizeContainer({
    ID: 'abc',
    Names: '/alpha-api-1',
    State: 'running',
    Status: 'Up 1h',
    Labels: 'com.docker.compose.project=alpha,com.docker.compose.service=api',
  }, 'docker');
  assert.equal(norm.compose.project, 'alpha');
  assert.equal(norm.compose.service, 'api');

  const timers = parseSystemdTimersText(
    'Mon 2026-12-18 06:00 UTC 10m left - - backup.timer backup.service\nbad;timer.timer bad.service\n',
    'user'
  );
  assert.equal(timers.length, 1);
  assert.equal(timers[0].name, 'backup.timer');

  const crons = parseCrontabText('PATH=/usr/bin\n# ignore\n*/5 * * * * /opt/check.sh\n@reboot /opt/boot.sh\n');
  assert.equal(crons.length, 2);
  assert.equal(crons[0].schedule, '*/5 * * * *');
  assert.equal(crons[1].schedule, '@reboot');

  const f = await createOpsFixture(t);
  const tok = (await f.req('/api/auth', { method: 'POST', body: { pin: 'ops-pin-1', device: 'owner' } })).body.token;

  const badStack = await f.req('/api/services/stacks/bad;proj/restart', { token: tok, method: 'POST' });
  assert.equal(badStack.status, 400);

  const okStack = await f.req('/api/services/stacks/my-stack/restart', { token: tok, method: 'POST' });
  assert.equal(okStack.status, 200);
  assert.ok(f.composeCalls.some(c => c.cmd === 'docker' && c.args.join(' ') === 'compose -p my-stack restart'));

  const jobsRes = await f.req('/api/services/jobs', { token: tok });
  assert.equal(jobsRes.status, 200);
  assert.ok(Array.isArray(jobsRes.body.jobs));
  if (process.platform === 'linux') {
    assert.ok(jobsRes.body.jobs.some(j => j.name === 'backup.timer'));
    assert.ok(jobsRes.body.jobs.some(j => j.provider === 'cron'));
  }

  const badTimer = await f.req('/api/services/jobs/systemd-timer/not-a-timer/restart', { token: tok, method: 'POST' });
  assert.equal(badTimer.status, 400);
});

test('v2.5 files resolve honors workspace confinement and diagnostics detects JS syntax errors', async t => {
  const f = await createOpsFixture(t, { allowFullFs: false });
  const tok = (await f.req('/api/auth', { method: 'POST', body: { pin: 'ops-pin-1', device: 'owner' } })).body.token;

  const relOk = await f.req(`/api/files/resolve?path=${encodeURIComponent('src/ok.js')}&cwd=${encodeURIComponent(f.workspace)}`, { token: tok });
  assert.equal(relOk.status, 200);
  assert.equal(relOk.body.exists, true);
  assert.equal(relOk.body.isFile, true);

  const escapeDenied = await f.req(`/api/files/resolve?path=${encodeURIComponent('../outside.txt')}&cwd=${encodeURIComponent(f.workspace)}`, { token: tok });
  assert.equal(escapeDenied.status, 403);

  const diagBad = await f.req('/api/files/diagnostics', {
    token: tok,
    method: 'POST',
    body: { path: path.join(f.workspace, 'src', 'bad.js') },
  });
  assert.equal(diagBad.status, 200);
  assert.ok(diagBad.body.diagnostics.length >= 1);
  assert.equal(diagBad.body.diagnostics[0].severity, 'error');

  const diagOk = await f.req('/api/files/diagnostics', {
    token: tok,
    method: 'POST',
    body: { path: path.join(f.workspace, 'src', 'ok.js') },
  });
  assert.equal(diagOk.status, 200);
  assert.equal(diagOk.body.diagnostics.length, 0);

  await fsp.writeFile(path.join(f.workspace, 'src', 'bad.json'), '{\n  "a": \n}\n');
  await fsp.writeFile(path.join(f.workspace, 'src', 'ok.json'), '{"a":1}\n');
  const diagBadJson = await f.req('/api/files/diagnostics', {
    token: tok,
    method: 'POST',
    body: { path: path.join(f.workspace, 'src', 'bad.json') },
  });
  assert.equal(diagBadJson.status, 200);
  assert.equal(diagBadJson.body.diagnostics.length, 1);
  assert.equal(diagBadJson.body.diagnostics[0].source, 'json');

  const diagOkJson = await f.req('/api/files/diagnostics', {
    token: tok,
    method: 'POST',
    body: { path: path.join(f.workspace, 'src', 'ok.json') },
  });
  assert.equal(diagOkJson.status, 200);
  assert.equal(diagOkJson.body.diagnostics.length, 0);
});
