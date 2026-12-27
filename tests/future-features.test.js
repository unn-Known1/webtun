'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const express = require('express');
const WebSocket = require('ws');

const { createAuthService } = require('../lib/server/auth');
const { createAuditAndSyncService, csvSafeCell } = require('../lib/server/audit');
const { createPathAccess } = require('../lib/server/paths');
const { registerFileRoutes } = require('../lib/server/files');
const { registerGitRoutes } = require('../lib/server/git');
const { createTerminalService } = require('../lib/server/terminal');
const { createTunnelService } = require('../lib/server/tunnels');
const {
  createServicesService,
  parseNdjson,
  normalizeContainer,
  parseSystemdUnitsText,
} = require('../lib/server/services');
const { createFileWatcherService } = require('../lib/server/file-watcher');
const { createWebAuthnService, b64urlEncode, isValidRpId } = require('../lib/webauthn');
const { parseUpdaterYaml, mergeUpdaterYamlTexts } = require('../scripts/merge-updater-yml');

// ── Minimal RFC 8949 CBOR encoder for synthetic WebAuthn tests ────────
function encodeCborUint(major, val) {
  if (val < 24) return Buffer.from([(major << 5) | val]);
  if (val <= 0xff) return Buffer.from([(major << 5) | 24, val]);
  if (val <= 0xffff) {
    const b = Buffer.alloc(3);
    b[0] = (major << 5) | 25;
    b.writeUInt16BE(val, 1);
    return b;
  }
  const b = Buffer.alloc(5);
  b[0] = (major << 5) | 26;
  b.writeUInt32BE(val, 1);
  return b;
}

function encodeCbor(val) {
  if (typeof val === 'number') {
    if (val >= 0) return encodeCborUint(0, val);
    return encodeCborUint(1, -1 - val);
  }
  if (Buffer.isBuffer(val)) {
    return Buffer.concat([encodeCborUint(2, val.length), val]);
  }
  if (typeof val === 'string') {
    const b = Buffer.from(val, 'utf8');
    return Buffer.concat([encodeCborUint(3, b.length), b]);
  }
  if (val instanceof Map) {
    const parts = [encodeCborUint(5, val.size)];
    for (const [k, v] of val.entries()) {
      parts.push(encodeCbor(k), encodeCbor(v));
    }
    return Buffer.concat(parts);
  }
  throw new Error('Unsupported test CBOR value');
}

function buildAuthData({ rpId, flags, signCount, credId, coseKeyBuf }) {
  const rpHash = crypto.createHash('sha256').update(rpId).digest();
  const flagBuf = Buffer.from([flags]);
  const scBuf = Buffer.alloc(4);
  scBuf.writeUInt32BE(signCount, 0);
  if (!credId) return Buffer.concat([rpHash, flagBuf, scBuf]);
  const aaguid = Buffer.alloc(16, 0);
  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16BE(credId.length, 0);
  return Buffer.concat([rpHash, flagBuf, scBuf, aaguid, lenBuf, credId, coseKeyBuf]);
}

function generateCoseKey(alg) {
  if (alg === -7) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const jwk = publicKey.export({ format: 'jwk' });
    const m = new Map([
      [1, 2],
      [3, -7],
      [-1, 1],
      [-2, Buffer.from(jwk.x, 'base64url')],
      [-3, Buffer.from(jwk.y, 'base64url')],
    ]);
    return { privateKey, coseBuf: encodeCbor(m) };
  }
  if (alg === -257) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 });
    const jwk = publicKey.export({ format: 'jwk' });
    const m = new Map([
      [1, 3],
      [3, -257],
      [-1, Buffer.from(jwk.n, 'base64url')],
      [-2, Buffer.from(jwk.e, 'base64url')],
    ]);
    return { privateKey, coseBuf: encodeCbor(m) };
  }
  if (alg === -8) {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const jwk = publicKey.export({ format: 'jwk' });
    const m = new Map([
      [1, 1],
      [3, -8],
      [-1, 6],
      [-2, Buffer.from(jwk.x, 'base64url')],
    ]);
    return { privateKey, coseBuf: encodeCbor(m) };
  }
  throw new Error('Unknown alg');
}

function signWebAuthn(alg, privateKey, signedData) {
  if (alg === -8) return crypto.sign(null, signedData, privateKey);
  if (alg === -7) return crypto.sign('sha256', signedData, { key: privateKey, dsaEncoding: 'der' });
  if (alg === -257) return crypto.sign('sha256', signedData, privateKey);
  throw new Error('Unknown alg');
}

// ── Full-stack test fixture with RBAC, services, hosts, tunnels, watcher ──
async function createFullServer(t, options = {}) {
  const root = await fsp.mkdtemp(path.join(os.tmpdir(), 'webtun-ff-'));
  const dataDir = path.join(root, 'state');
  const workspace = path.join(root, 'workspace');
  const outsideFile = path.join(root, 'outside-secret.txt');
  await fsp.mkdir(dataDir);
  await fsp.mkdir(workspace);
  await fsp.writeFile(path.join(workspace, 'hello.txt'), 'workspace hello\n');
  await fsp.writeFile(outsideFile, 'outside secret\n');

  const app = express();
  app.use(express.json({ limit: '12mb' }));
  const server = http.createServer(app);
  const wss = new WebSocket.Server({ server, path: '/ws' });
  const pass = (req, res, next) => next();
  const allowFullFs = options.allowFullFs !== undefined ? options.allowFullFs : true;
  const licenseStatus = () => options.license || { enforce: false, plan: 'team', seats: 10, limits: {} };
  let terminal;
  let auditSvc;

  const auth = createAuthService({
    app,
    pin: options.pin !== undefined ? options.pin : 'master-pin',
    port: 0,
    envPath: path.join(dataDir, '.env'),
    dataDir,
    authRateLimiter: pass,
    licenseStatus,
    logAudit: (action, req, detail) => auditSvc && auditSvc.logAudit(action, req, detail),
    events: {
      broadcast: event => terminal && terminal.broadcastClientEvent(event),
      revoke: token => terminal && terminal.pushSessionRevoked(token),
      invalidate: reason => terminal && terminal.closeInvalidSockets(reason),
    },
  });

  auditSvc = createAuditAndSyncService({
    app,
    checkPin: auth.checkPin,
    requireRole: auth.requireRole,
    rateLimiter: pass,
    authRateLimiter: pass,
    dataDir,
    describeChanger: auth.describeChanger,
    allowFullFs,
  });

  const paths = createPathAccess({ workspaceRoot: workspace, allowFullFs });
  const fileWatcher = createFileWatcherService();

  const spawnReadCalls = [];
  const spawnRead = options.spawnRead || (async (cmd, args) => {
    spawnReadCalls.push({ cmd, args });
    if (cmd === 'docker' && args[0] === 'version') return '27.0.0\n';
    if (cmd === 'docker' && args[0] === 'ps') {
      return JSON.stringify({ ID: 'abc12345', Names: 'web-api', Image: 'node:22', State: 'running', Status: 'Up 2 hours', Ports: '0.0.0.0:3000->3000/tcp' }) + '\n';
    }
    if (cmd === 'systemctl' && args[0] === '--version') return 'systemd 255\n';
    return '';
  });

  const services = createServicesService({
    app,
    checkPin: auth.checkPin,
    requirePinSet: auth.requirePinSet,
    requireRole: auth.requireRole,
    rateLimiter: pass,
    authRateLimiter: pass,
    spawnRead,
    logAudit: auditSvc.logAudit,
    now: options.now,
  });

  const shells = [];
  class FakePty extends EventEmitter {
    constructor(executable, args, opts) {
      super();
      this.pid = 700000 + shells.length;
      this.executable = executable;
      this.args = args;
      this.options = opts;
      this.killed = false;
    }
    onData(fn) { this.on('data', fn); return { dispose: () => this.off('data', fn) }; }
    onExit(fn) { this.on('exit', fn); return { dispose: () => this.off('exit', fn) }; }
    write(d) { this.emit('data', d); }
    resize() {}
    pause() {}
    resume() {}
    kill() { if (!this.killed) { this.killed = true; this.emit('exit', { exitCode: 0 }); } }
  }

  terminal = createTerminalService({
    app,
    wss,
    auth,
    paths,
    port: 65531,
    dataDir,
    shell: '/bin/sh',
    workspaceRoot: workspace,
    getPreviewClients: () => [],
    tmux: null,
    consumeExecTicket: services.consumeExecTicket,
    pty: {
      spawn: (exe, args, opts) => {
        const s = new FakePty(exe, args, opts);
        shells.push(s);
        return s;
      },
    },
  });

  registerFileRoutes({
    app,
    checkPin: auth.checkPin,
    rateLimiter: pass,
    auth,
    paths,
    workspaceRoot: workspace,
    allowFullFs,
    fileWatcher,
  });
  registerGitRoutes({
    app,
    checkPin: auth.checkPin,
    rateLimiter: pass,
    auth,
    paths,
    workspaceRoot: workspace,
    allowFullFs,
  });

  const tunnels = createTunnelService({
    app,
    checkPin: auth.checkPin,
    requirePinSet: auth.requirePinSet,
    requireRole: auth.requireRole,
    logAudit: auditSvc.logAudit,
    dataDir,
    allowFullFs,
    licenseStatus,
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const base = `http://127.0.0.1:${port}`;

  async function req(route, { token, method = 'GET', body, rawText = false, headers: extra = {} } = {}) {
    const headers = { ...extra };
    if (token) headers['x-pin-token'] = token;
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await fetch(base + route, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (rawText) return { status: res.status, text, headers: res.headers };
    let parsed;
    try { parsed = JSON.parse(text); } catch { parsed = text; }
    return { status: res.status, body: parsed, headers: res.headers };
  }

  t.after(async () => {
    fileWatcher.dispose();
    services.dispose();
    tunnels.dispose();
    terminal.dispose();
    auditSvc.dispose();
    auth.dispose();
    server.closeAllConnections();
    await new Promise(r => server.close(r));
    await new Promise(r => wss.close(r));
    await fsp.rm(root, { recursive: true, force: true });
  });

  return { app, server, port, base, root, dataDir, workspace, outsideFile, auth, auditSvc, services, tunnels, fileWatcher, shells, spawnReadCalls, req };
}

// ── F-01: Named Tunnels ───────────────────────────────────────────────
test('F-01: named tunnels validate PIN, token, hostname and never expose raw tokens', async t => {
  const noPin = await createFullServer(t, { pin: '' });
  const rNoPin = await noPin.req('/api/tunnel', {
    method: 'POST',
    body: { mode: 'named', token: 'eyJhIjoiMTIzNDU2Nzg5MDEyMzQ1Njc4OTAifQ' },
  });
  assert.equal(rNoPin.status, 403);
  assert.match(rNoPin.body.error, /PIN/i);

  const f = await createFullServer(t, { pin: 'secret-pin' });
  const authRes = await f.req('/api/auth', { method: 'POST', body: { pin: 'secret-pin', device: 'owner' } });
  const token = authRes.body.token;

  // Providers endpoint
  const prov = await f.req('/api/tunnel/providers', { token });
  assert.equal(prov.status, 200);
  assert.equal(typeof prov.body.cloudflared.installed, 'boolean');
  assert.equal(typeof prov.body.tailscale.installed, 'boolean');

  // Invalid token rejected
  const badTok = await f.req('/api/tunnel', {
    token,
    method: 'POST',
    body: { mode: 'named', token: 'short bad token!' },
  });
  assert.equal(badTok.status, 400);

  // Invalid hostname rejected
  const badHost = await f.req('/api/tunnel', {
    token,
    method: 'POST',
    body: { mode: 'named', token: 'a'.repeat(40), hostname: 'http://insecure.example.com' },
  });
  assert.equal(badHost.status, 400);

  // Verify token redaction & tunnel-url.txt hygiene when persisted named entry exists
  const secretToken = 'SUPER_SECRET_NAMED_TUNNEL_TOKEN_1234567890';
  fs.writeFileSync(path.join(f.dataDir, '.tunnels.json'), JSON.stringify([
    {
      id: 'named-deadbeef',
      mode: 'named',
      label: 'Homelab',
      hostname: 'https://term.example.com',
      tunnelUrl: 'https://term.example.com',
      token: secretToken,
      pid: process.pid,
      createdAt: Date.now(),
    },
  ]), { mode: 0o600 });

  const list = await f.req('/api/tunnel', { token });
  assert.equal(list.status, 200);
  const serialized = JSON.stringify(list.body);
  assert.ok(!serialized.includes(secretToken), 'GET /api/tunnel must never leak raw tunnel token');
  const urlFile = path.join(f.dataDir, 'tunnel-url.txt');
  if (fs.existsSync(urlFile)) {
    const urlText = fs.readFileSync(urlFile, 'utf8');
    assert.ok(!urlText.includes(secretToken), 'tunnel-url.txt must never contain raw tunnel token');
  }
});

// ── F-02: Services & Containers ───────────────────────────────────────
test('F-02: NDJSON/systemd parsers, strict ID regex, and single-use exec tickets', async t => {
  // Parser unit tests
  const ndjson = parseNdjson('{"ID":"123","Names":"/app","Image":"nginx","State":"running","Status":"Up 3m"}\nnot-json\n[{"Id":"456","Name":"db","State":"exited"}]');
  assert.equal(ndjson.length, 2);
  const c1 = normalizeContainer(ndjson[0], 'docker');
  assert.equal(c1.id, '123');
  assert.equal(c1.name, 'app');
  assert.equal(c1.state, 'running');
  assert.equal(c1.runtime, 'docker');

  const units = parseSystemdUnitsText(
    'nginx.service loaded active running A high performance web server\n' +
    'bad;unit.service loaded active running injected\n' +
    'webtun@1.service loaded inactive dead WebTun instance\n',
    'system'
  );
  assert.equal(units.length, 2);
  assert.equal(units[0].name, 'nginx.service');
  assert.equal(units[1].name, 'webtun@1.service');

  let clock = 1_000_000;
  const f = await createFullServer(t, { pin: 'svc-pin', now: () => clock });
  const a1 = (await f.req('/api/auth', { method: 'POST', body: { pin: 'svc-pin', device: 'admin1' } })).body.token;
  const a2 = (await f.req('/api/auth', { method: 'POST', body: { pin: 'svc-pin', device: 'admin2' } })).body.token;
  await f.req(`/api/auth/sessions/${a2}/approve`, { token: a1, method: 'POST' });

  // Strict ID/unit injection rejection
  for (const bad of ['foo;id', '$(whoami)', '../etc/passwd', '-dashstart']) {
    const rc = await f.req(`/api/services/containers/${encodeURIComponent(bad)}/restart`, { token: a1, method: 'POST' });
    assert.equal(rc.status, 400, `container id ${bad} must be rejected`);
    const re = await f.req(`/api/services/containers/${encodeURIComponent(bad)}/exec-ticket`, { token: a1, method: 'POST' });
    assert.equal(re.status, 400, `exec-ticket id ${bad} must be rejected`);
    const ru = await f.req(`/api/services/units/${encodeURIComponent(bad)}/restart`, { token: a1, method: 'POST' });
    assert.equal(ru.status, 400, `unit name ${bad} must be rejected`);
  }

  // Container list uses NDJSON
  const list = await f.req('/api/services/containers', { token: a1 });
  assert.equal(list.status, 200);
  assert.equal(list.body.containers.length, 1);
  assert.equal(list.body.containers[0].name, 'web-api');

  // Exec ticket mint, wrong-token rejection (burns ticket), and single-use replay rejection
  const tktWrong = await f.req('/api/services/containers/abc12345/exec-ticket', { token: a1, method: 'POST' });
  assert.equal(tktWrong.status, 200);
  assert.equal(f.services.consumeExecTicket(tktWrong.body.ticket, a2), null, 'wrong authToken must not redeem ticket');

  const tkt = await f.req('/api/services/containers/abc12345/exec-ticket', { token: a1, method: 'POST' });
  assert.equal(tkt.status, 200);
  assert.ok(tkt.body.ticket);
  const redeemed = f.services.consumeExecTicket(tkt.body.ticket, a1);
  assert.ok(redeemed);
  assert.equal(redeemed.containerId, 'abc12345');
  assert.equal(f.services.consumeExecTicket(tkt.body.ticket, a1), null, 'replayed ticket must fail');

  // Expired ticket rejected
  const tkt2 = await f.req('/api/services/containers/abc12345/exec-ticket', { token: a1, method: 'POST' });
  clock += 31_000;
  assert.equal(f.services.consumeExecTicket(tkt2.body.ticket, a1), null, 'expired ticket must fail');
});

// ── F-04: Multi-Server Hub & SSRF Guard ───────────────────────────────
test('F-04: Multi-Server Hub CRUD persists 0600 and /api/hosts/ping blocks SSRF targets', async t => {
  const f = await createFullServer(t, { pin: 'hub-pin', allowFullFs: true });
  const token = (await f.req('/api/auth', { method: 'POST', body: { pin: 'hub-pin', device: 'owner' } })).body.token;

  // Reject unsafe protocol
  const bad = await f.req('/api/hosts', {
    token,
    method: 'POST',
    body: { hosts: [{ id: 'h1', name: 'Bad', url: 'javascript:alert(1)' }] },
  });
  assert.equal(bad.status, 400);

  // Save valid hosts
  const saved = await f.req('/api/hosts', {
    token,
    method: 'POST',
    body: {
      hosts: [
        { id: 'h1', name: 'Prod Box', url: 'https://prod.example.com', group: 'Production', color: '#7aa2f7' },
      ],
    },
  });
  assert.equal(saved.status, 200);
  assert.equal(saved.body.hosts.length, 1);
  const got = await f.req('/api/hosts', { token });
  assert.equal(got.status, 200);
  assert.equal(got.body.hosts[0].name, 'Prod Box');
  if (process.platform !== 'win32') {
    const mode = fs.statSync(path.join(f.dataDir, 'hosts.json')).mode & 0o777;
    assert.equal(mode, 0o600);
  }

  // SSRF targets blocked on /api/hosts/ping
  for (const url of [
    'http://127.0.0.1:8080',
    'http://169.254.169.254/latest/meta-data',
    'http://[::1]:3000',
    'file:///etc/passwd',
  ]) {
    const ping = await f.req('/api/hosts/ping', { token, method: 'POST', body: { url } });
    assert.ok(ping.status === 400 || ping.status === 403, `ping to ${url} must be blocked, got ${ping.status}`);
  }
});

// ── F-05: WebAuthn / Passkeys (ES256, RS256, EdDSA) ───────────────────
test('F-05: WebAuthn verifies ES256, RS256, EdDSA and rejects replay, origin/rpId mismatch, signCount regression, raw IP', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'webtun-webauthn-'));
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  assert.equal(isValidRpId('localhost'), true);
  assert.equal(isValidRpId('term.example.com'), true);
  assert.equal(isValidRpId('127.0.0.1'), false);
  assert.equal(isValidRpId('192.168.1.50'), false);
  assert.equal(isValidRpId('::1'), false);

  const svc = createWebAuthnService({ dataDir: dir });
  const rpId = 'term.example.com';
  const origin = 'https://term.example.com';

  for (const [alg, label] of [[-7, 'ES256 Key'], [-257, 'RS256 Key'], [-8, 'EdDSA Key']]) {
    const regOpts = svc.createRegistrationOptions({ rpId, origin, userId: 'u1', username: 'alice' });
    const { privateKey, coseBuf } = generateCoseKey(alg);
    const credId = crypto.randomBytes(16);
    const authData = buildAuthData({ rpId, flags: 0x45, signCount: 1, credId, coseKeyBuf: coseBuf });
    const attObj = encodeCbor(new Map([['fmt', 'none'], ['authData', authData]]));
    const clientDataJSON = Buffer.from(JSON.stringify({
      type: 'webauthn.create',
      challenge: regOpts.challenge,
      origin,
    }));

    const reg = svc.verifyRegistration({
      rpId,
      origin,
      label,
      response: {
        clientDataJSON: b64urlEncode(clientDataJSON),
        attestationObject: b64urlEncode(attObj),
      },
    });
    assert.equal(reg.alg, alg);
    assert.equal(reg.label, label);

    // Replay registration challenge must fail
    assert.throws(() => svc.verifyRegistration({
      rpId,
      origin,
      label,
      response: {
        clientDataJSON: b64urlEncode(clientDataJSON),
        attestationObject: b64urlEncode(attObj),
      },
    }), /challenge/i);

    // Valid assertion with incremented signCount
    const loginOpts = svc.createLoginOptions({ rpId, origin });
    const assertClientData = Buffer.from(JSON.stringify({
      type: 'webauthn.get',
      challenge: loginOpts.challenge,
      origin,
    }));
    const assertAuthData = buildAuthData({ rpId, flags: 0x05, signCount: 2 });
    const signedData = Buffer.concat([assertAuthData, crypto.createHash('sha256').update(assertClientData).digest()]);
    const sig = signWebAuthn(alg, privateKey, signedData);

    const verified = svc.verifyAssertion({
      id: reg.id,
      rpId,
      origin,
      response: {
        clientDataJSON: b64urlEncode(assertClientData),
        authenticatorData: b64urlEncode(assertAuthData),
        signature: b64urlEncode(sig),
      },
    });
    assert.equal(verified.username, 'alice');

    // signCount regression must fail
    const loginOpts2 = svc.createLoginOptions({ rpId, origin });
    const cd2 = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: loginOpts2.challenge, origin }));
    const ad2 = buildAuthData({ rpId, flags: 0x05, signCount: 2 }); // <= previous 2
    const sig2 = signWebAuthn(alg, privateKey, Buffer.concat([ad2, crypto.createHash('sha256').update(cd2).digest()]));
    assert.throws(() => svc.verifyAssertion({
      id: reg.id,
      rpId,
      origin,
      response: {
        clientDataJSON: b64urlEncode(cd2),
        authenticatorData: b64urlEncode(ad2),
        signature: b64urlEncode(sig2),
      },
    }), /counter regression/i);

    // Wrong origin must fail
    const loginOpts3 = svc.createLoginOptions({ rpId, origin });
    const cd3 = Buffer.from(JSON.stringify({ type: 'webauthn.get', challenge: loginOpts3.challenge, origin: 'https://evil.example.com' }));
    const ad3 = buildAuthData({ rpId, flags: 0x05, signCount: 3 });
    const sig3 = signWebAuthn(alg, privateKey, Buffer.concat([ad3, crypto.createHash('sha256').update(cd3).digest()]));
    assert.throws(() => svc.verifyAssertion({
      id: reg.id,
      rpId,
      origin,
      response: {
        clientDataJSON: b64urlEncode(cd3),
        authenticatorData: b64urlEncode(ad3),
        signature: b64urlEncode(sig3),
      },
    }), /origin/i);
  }

  // Reload from disk preserves all 3 credentials with 0600 permissions
  if (process.platform !== 'win32') {
    const mode = fs.statSync(path.join(dir, '.webauthn.json')).mode & 0o777;
    assert.equal(mode, 0o600);
  }
  const reloaded = createWebAuthnService({ dataDir: dir });
  assert.equal(reloaded.listCredentials(rpId).length, 3);
  svc.dispose();
  reloaded.dispose();
});

// ── F-06: Multi-User RBAC, Viewer Confinement, Last-Admin Guard, CSV ──
test('F-06: RBAC enforces admin/operator/viewer matrix, confines viewer to WORKSPACE_ROOT, guards last admin, neutralizes CSV', async t => {
  const f = await createFullServer(t, { pin: 'owner-pin', allowFullFs: true });
  const ownerTok = (await f.req('/api/auth', { method: 'POST', body: { pin: 'owner-pin', device: 'owner' } })).body.token;

  // Create admin, operator, viewer
  const cAdmin = await f.req('/api/auth/users', { token: ownerTok, method: 'POST', body: { username: 'alice', pin: 'password-alice-1', role: 'admin' } });
  assert.equal(cAdmin.status, 201);
  const cOp = await f.req('/api/auth/users', { token: ownerTok, method: 'POST', body: { username: 'bob', pin: 'password-bob-1', role: 'operator' } });
  assert.equal(cOp.status, 201);
  const cView = await f.req('/api/auth/users', { token: ownerTok, method: 'POST', body: { username: 'carol', pin: 'password-carol-1', role: 'viewer' } });
  assert.equal(cView.status, 201);

  // /api/auth/required reports multiUser: true
  const reqInfo = await f.req('/api/auth/required');
  assert.equal(reqInfo.body.multiUser, true);

  // Last-admin guard: cannot delete or demote alice while she is the sole admin
  const delLast = await f.req(`/api/auth/users/${cAdmin.body.user.id}`, { token: ownerTok, method: 'DELETE' });
  assert.equal(delLast.status, 400);
  const demoteLast = await f.req(`/api/auth/users/${cAdmin.body.user.id}`, { token: ownerTok, method: 'PATCH', body: { role: 'operator' } });
  assert.equal(demoteLast.status, 400);

  // Sign in as operator & viewer (approve via owner)
  const opLogin = await f.req('/api/auth', { method: 'POST', body: { username: 'bob', pin: 'password-bob-1', device: 'bob-laptop' } });
  assert.equal(opLogin.status, 200);
  if (opLogin.body.pending) await f.req(`/api/auth/sessions/${opLogin.body.token}/approve`, { token: ownerTok, method: 'POST' });
  const opTok = opLogin.body.token;

  const vwLogin = await f.req('/api/auth', { method: 'POST', body: { username: 'carol', pin: 'password-carol-1', device: 'carol-laptop' } });
  assert.equal(vwLogin.status, 200);
  if (vwLogin.body.pending) await f.req(`/api/auth/sessions/${vwLogin.body.token}/approve`, { token: ownerTok, method: 'POST' });
  const vwTok = vwLogin.body.token;

  // Verify /api/auth/me exposes roles
  assert.equal((await f.req('/api/auth/me', { token: opTok })).body.role, 'operator');
  assert.equal((await f.req('/api/auth/me', { token: vwTok })).body.role, 'viewer');

  // Viewer can read inside workspace, but is confined from reading outside even though allowFullFs=true
  const vwIn = await f.req(`/api/files/read?path=${encodeURIComponent(path.join(f.workspace, 'hello.txt'))}`, { token: vwTok });
  assert.equal(vwIn.status, 200);
  const vwOut = await f.req(`/api/files/read?path=${encodeURIComponent(f.outsideFile)}`, { token: vwTok });
  assert.equal(vwOut.status, 403, 'viewer must be confined to WORKSPACE_ROOT');

  // Operator CAN read outside when allowFullFs=true and CAN write inside workspace
  const opOut = await f.req(`/api/files/read?path=${encodeURIComponent(f.outsideFile)}`, { token: opTok });
  assert.equal(opOut.status, 200);
  const opWrite = await f.req('/api/files/write', { token: opTok, method: 'POST', body: { path: path.join(f.workspace, 'op.txt'), content: 'ok' } });
  assert.equal(opWrite.status, 200);

  // Viewer CANNOT write files, exec containers, or open PTY WebSockets
  const vwWrite = await f.req('/api/files/write', { token: vwTok, method: 'POST', body: { path: path.join(f.workspace, 'no.txt'), content: 'x' } });
  assert.equal(vwWrite.status, 403);
  const vwExec = await f.req('/api/services/containers/abc12345/exec-ticket', { token: vwTok, method: 'POST' });
  assert.equal(vwExec.status, 403);

  const wsCode = await new Promise(resolve => {
    const ws = new WebSocket(`ws://127.0.0.1:${f.port}/ws?token=${encodeURIComponent(vwTok)}`);
    ws.on('close', code => resolve(code));
    ws.on('error', () => resolve(-1));
  });
  assert.equal(wsCode, 1008, 'viewer WebSocket PTY upgrade must close with policy violation 1008');

  // Operator CANNOT manage users, clear audit, or create tunnels
  assert.equal((await f.req('/api/auth/users', { token: opTok })).status, 403);
  assert.equal((await f.req('/api/audit', { token: opTok, method: 'DELETE' })).status, 403);
  assert.equal((await f.req('/api/tunnel', { token: opTok, method: 'POST', body: { url: 'http://127.0.0.1:8000' } })).status, 403);

  // CSV formula neutralization
  assert.equal(csvSafeCell('=CMD("calc")'), '"\'=CMD(""calc"")"');
  assert.equal(csvSafeCell('+1+1'), '"\'+1+1"');
  assert.equal(csvSafeCell('-2+3'), '"\'-2+3"');
  assert.equal(csvSafeCell('@SUM(A1)'), '"\'@SUM(A1)"');

  f.auditSvc.logAudit('test.csv', { authSession: { username: '=evil', role: 'viewer', device: '=evil' }, headers: {}, socket: {} }, { note: '+payload' });
  const csvRes = await f.req('/api/audit/export?format=csv&role=viewer', { token: ownerTok, rawText: true });
  assert.equal(csvRes.status, 200);
  assert.ok(csvRes.text.includes('"\'=evil'), 'CSV export must neutralize formula prefixes');
});

// ── F-07: Live File Push Watcher ──────────────────────────────────────
test('F-07: FileWatcherService detects atomic rename, debounces, enforces caps, and disposes cleanly', async t => {
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'webtun-watch-'));
  const sub1 = path.join(dir, 'd1');
  const sub2 = path.join(dir, 'd2');
  const sub3 = path.join(dir, 'd3');
  await fsp.mkdir(sub1); await fsp.mkdir(sub2); await fsp.mkdir(sub3);
  const target = path.join(sub1, 'notes.txt');
  await fsp.writeFile(target, 'v1');
  t.after(() => fsp.rm(dir, { recursive: true, force: true }));

  const svc = createFileWatcherService({ maxGlobalWatchers: 2, maxClientWatchers: 2 });
  t.after(() => svc.dispose());

  const received = [];
  svc.registerClient('c1', (event, payload) => received.push({ event, payload }));
  const sub = svc.updateSubscription('c1', { dir: sub1, files: [target] });
  assert.equal(sub.ok, true);
  assert.equal(sub.fallback, false);
  assert.equal(svc.stats().activeWatchers, 1);

  // Atomic write + rename (survives inode replacement because parent dir is watched)
  const tmp = path.join(sub1, '.notes.txt.tmp');
  await fsp.writeFile(tmp, 'v2-updated');
  await fsp.rename(tmp, target);

  await new Promise(r => setTimeout(r, 450));
  assert.ok(received.some(e => e.event === 'dir-changed' && e.payload.dir === sub1), 'should emit dir-changed');
  assert.ok(received.some(e => e.event === 'file-changed' && e.payload.path === target && e.payload.exists === true), 'should emit file-changed after atomic rename');

  // Exceeding cap triggers fallback signal
  const over = svc.updateSubscription('c1', {
    dir: sub1,
    files: [path.join(sub2, 'a.txt'), path.join(sub3, 'b.txt')],
  });
  assert.equal(over.fallback, true);
  assert.ok(received.some(e => e.event === 'fallback'));

  svc.unregisterClient('c1');
  assert.equal(svc.stats().activeWatchers, 0);
});

// ── F-11: Multi-Arch Updater Manifest Merge ───────────────────────────
test('F-11: merge-updater-yml merges multi-arch manifests without duplicate entries', () => {
  const x64 = [
    'version: 2.4.3',
    'files:',
    '  - url: WebTun.2.4.3.x64.zip',
    '    sha512: AAA111',
    '    size: 100000',
    '  - url: WebTun.2.4.3.x64.dmg',
    '    sha512: BBB222',
    '    size: 110000',
    'path: WebTun.2.4.3.x64.zip',
    'sha512: AAA111',
    "releaseDate: '2026-12-02T00:00:00.000Z'",
    '',
  ].join('\n');
  const arm64 = [
    'version: 2.4.3',
    'files:',
    '  - url: WebTun.2.4.3.arm64.zip',
    '    sha512: CCC333',
    '    size: 95000',
    '  - url: WebTun.2.4.3.x64.zip',
    '    sha512: AAA111',
    '    size: 100000',
    'path: WebTun.2.4.3.arm64.zip',
    'sha512: CCC333',
    "releaseDate: '2026-12-02T00:00:00.000Z'",
    '',
  ].join('\n');

  const mergedText = mergeUpdaterYamlTexts([x64, arm64]);
  const parsed = parseUpdaterYaml(mergedText);
  assert.equal(parsed.top.version, '2.4.3');
  assert.equal(parsed.files.length, 3);
  const urls = parsed.files.map(f => f.url);
  assert.deepEqual(urls, [
    'WebTun.2.4.3.arm64.zip',
    'WebTun.2.4.3.x64.dmg',
    'WebTun.2.4.3.x64.zip',
  ]);
});

// ── Security & Contract Regressions ───────────────────────────────────
test('RBAC isolates session tokens, safe devices, and audit logs from non-admin roles', async t => {
  const f = await createFullServer(t, { pin: 'owner-secret-99', allowFullFs: true });

  // Owner signs in with remember=true to create an admin safe device
  const ownerAuth = await f.req('/api/auth', {
    method: 'POST',
    body: { pin: 'owner-secret-99', device: 'Owner Mac', deviceId: 'owner-dev-1234', remember: true },
  });
  assert.equal(ownerAuth.status, 200);
  const ownerTok = ownerAuth.body.token;
  assert.ok(ownerAuth.body.safeToken);

  // /api/auth/me must return sanitized session metadata (no timer or safeToken)
  const meRes = await f.req('/api/auth/me', { token: ownerTok });
  assert.equal(meRes.status, 200);
  assert.equal(meRes.body.session.timer, undefined);
  assert.equal(meRes.body.session.safeToken, undefined);

  // Create viewer using `password` alias (UI compatibility)
  const vwCreate = await f.req('/api/auth/users', {
    token: ownerTok,
    method: 'POST',
    body: { username: 'carol', password: 'password-carol-1', role: 'viewer' },
  });
  assert.equal(vwCreate.status, 201);

  const vwLogin = await f.req('/api/auth', {
    method: 'POST',
    body: { username: 'carol', pin: 'password-carol-1', device: 'Carol Tablet', deviceId: 'carol-dev-5678', remember: true },
  });
  const vwTok = vwLogin.body.token;
  assert.equal((await f.req(`/api/auth/sessions/${vwTok}/approve`, { token: ownerTok, method: 'POST' })).status, 200);

  // Viewer calling GET /api/auth/sessions must NOT see owner's bearer token
  const vwSessions = await f.req('/api/auth/sessions', { token: vwTok });
  assert.equal(vwSessions.status, 200);
  assert.equal(vwSessions.body.sessions.length, 1);
  assert.equal(vwSessions.body.sessions[0].current, true);
  assert.match(vwSessions.body.sessions[0].id, /^[0-9a-f]{32}$/);
  assert.notEqual(vwSessions.body.sessions[0].id, vwTok, 'session list must expose opaque id rather than bearer token');
  assert.ok(!vwSessions.body.sessions.some(s => s.id === ownerTok), 'non-admin must never receive admin session token');

  // Viewer calling GET /api/auth/safe-devices must NOT see owner's safe device
  const vwDevs = await f.req('/api/auth/safe-devices', { token: vwTok });
  assert.equal(vwDevs.status, 200);
  assert.ok(!vwDevs.body.devices.some(d => d.id === 'owner-dev-1234'), 'non-admin must not see owner safe device');

  // Viewer CANNOT revoke owner's safe device (single or bulk)
  const delOwnerDev = await f.req('/api/auth/safe-devices/owner-dev-1234', { token: vwTok, method: 'DELETE' });
  assert.equal(delOwnerDev.status, 403);
  const delAllDevs = await f.req('/api/auth/safe-devices', { token: vwTok, method: 'DELETE' });
  assert.equal(delAllDevs.status, 200);
  const ownerDevsAfter = await f.req('/api/auth/safe-devices', { token: ownerTok });
  assert.ok(ownerDevsAfter.body.devices.some(d => d.id === 'owner-dev-1234'), 'bulk revoke by viewer must not remove admin safe device');

  // Non-admins CANNOT read or export audit logs
  assert.equal((await f.req('/api/audit', { token: vwTok })).status, 403);
  assert.equal((await f.req('/api/audit/export?format=json', { token: vwTok })).status, 403);
});

test('createPreviewAuth enforces authentication in multi-user mode even when PIN is empty', () => {
  const { createPreviewAuth } = require('../lib/server/preview-auth');
  const activeToken = 'b'.repeat(64);
  const fakeAuth = {
    pin: '',
    multiUser: true,
    constantTimeEqual: () => false,
    rawPinAllowed: () => false,
    getSession: (t) => (t === activeToken ? { status: 'active' } : null),
  };
  const pa = createPreviewAuth(fakeAuth);
  const unauth = pa.authenticate({ headers: {} }, new URLSearchParams(), 8080);
  assert.equal(unauth, null, 'unauthenticated preview request must be rejected when multiUser=true and pin=""');
  const authed = pa.authenticate({ headers: { 'x-pin-token': activeToken } }, new URLSearchParams(), 8080);
  assert.ok(authed && authed.owner === activeToken && authed.capability, 'active multi-user session must authenticate preview');
  assert.equal(pa.stripQuery(`/app?token=${activeToken}&keep=1`), '/app?keep=1');
});

test('spawnRead honors both numeric and object timeout arguments', async () => {
  const { spawnRead } = require('../lib/server/process');
  const a = await spawnRead(process.execPath, ['-e', 'process.stdout.write("ok1")'], 2000);
  const b = await spawnRead(process.execPath, ['-e', 'process.stdout.write("ok2")'], { timeout: 2000 });
  assert.equal(a, 'ok1');
  assert.equal(b, 'ok2');
});

test('compression middleware completes proxied static responses larger than 64KB under br and gzip', async t => {
  const zlib = require('zlib');
  const { app } = require('../server');
  const srv = http.createServer(app);
  await new Promise(resolve => srv.listen(0, '127.0.0.1', resolve));
  t.after(() => srv.close());
  const port = srv.address().port;

  for (const enc of ['br', 'gzip']) {
    for (const rel of ['/js/actions.js', '/js/tabs.js', '/css/styles.css']) {
      const { status, encoding, decoded } = await new Promise((resolve, reject) => {
        const req = http.get({
          hostname: '127.0.0.1',
          port,
          path: rel + '?v=2.5.0',
          headers: { 'Accept-Encoding': enc, 'X-Forwarded-For': '203.0.113.5' },
          timeout: 3000,
        }, res => {
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('end', () => {
            try {
              const raw = Buffer.concat(chunks);
              const dec = res.headers['content-encoding'] === 'br'
                ? zlib.brotliDecompressSync(raw)
                : res.headers['content-encoding'] === 'gzip'
                  ? zlib.gunzipSync(raw)
                  : raw;
              resolve({ status: res.statusCode, encoding: res.headers['content-encoding'], decoded: dec });
            } catch (err) {
              reject(err);
            }
          });
        });
        req.on('timeout', () => { req.destroy(); reject(new Error(`Timeout on ${enc} ${rel}`)); });
        req.on('error', reject);
      });
      assert.equal(status, 200);
      assert.equal(encoding, enc);
      const expected = fs.readFileSync(path.join(__dirname, '..', 'public', rel.slice(1)));
      assert.equal(decoded.equals(expected), true, `Decompressed body mismatch for ${enc} ${rel}`);
    }
  }
});


