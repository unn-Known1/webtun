'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs/promises');
const path = require('path');
const { createWorkspaceServer } = require('./helpers/workspace-server');

async function fixture(t, options) {
  const f = await createWorkspaceServer(options);
  t.after(() => f.close());
  return f;
}

test('remembering a browser issues safeToken and persists sha256 hash to .trusted-devices.json', async t => {
  const f = await fixture(t, { pin: 'test-pin' });
  const loginRes = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'test-pin', device: 'Firefox on Linux', deviceId: 'dev-1111222233334444', remember: true },
    remote: false,
  });

  assert.equal(loginRes.status, 200);
  assert.equal(loginRes.body.success, true);
  assert.match(loginRes.body.token, /^[a-f0-9]{64}$/);
  assert.match(loginRes.body.safeToken, /^[a-f0-9]{64}$/);
  assert.equal(loginRes.body.deviceId, 'dev-1111222233334444');

  // Verify file on disk
  const trustedFilePath = path.join(f.dataDir, '.trusted-devices.json');
  const content = JSON.parse(await fs.readFile(trustedFilePath, 'utf8'));
  assert.ok(content['dev-1111222233334444']);
  const devRecord = content['dev-1111222233334444'];
  assert.equal(devRecord.device, 'Firefox on Linux');
  assert.notEqual(devRecord.tokenHash, loginRes.body.safeToken, 'Must store hash, not raw token');
  assert.match(devRecord.tokenHash, /^[a-f0-9]{64}$/);
});

test('safe browser can resume session once without providing PIN, then token is consumed', async t => {
  const f = await fixture(t, { pin: 'test-pin' });
  const loginRes = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'test-pin', device: 'Chrome on macOS', deviceId: 'macbook-pro-12345678', remember: true },
    remote: false,
  });
  const { safeToken, deviceId } = loginRes.body;

  // First resume using safe device credentials succeeds once
  const resumeRes = await f.request('/api/auth/resume', {
    method: 'POST',
    body: { safeToken, deviceId, device: 'Chrome on macOS' },
    remote: true,
  });

  assert.equal(resumeRes.status, 200);
  assert.equal(resumeRes.body.success, true);
  assert.equal(resumeRes.body.safe, true);
  assert.equal(resumeRes.body.oneTime, true);
  assert.match(resumeRes.body.token, /^[a-f0-9]{64}$/);

  // Resume token works on authed routes
  const meRes = await f.request('/api/auth/me', { token: resumeRes.body.token });
  assert.equal(meRes.status, 200);
  assert.equal(meRes.body.ok, true);

  const filesRes = await f.request('/api/files', { token: resumeRes.body.token });
  assert.equal(filesRes.status, 200);

  // Second resume attempt with the same safeToken must be rejected (one-time only)
  const secondResume = await f.request('/api/auth/resume', {
    method: 'POST',
    body: { safeToken, deviceId, device: 'Chrome on macOS' },
    remote: true,
  });
  assert.equal(secondResume.status, 401);
  assert.equal(secondResume.body.safeInvalid, true);

  // Safe device entry must be removed from disk after use
  const trustedFilePath = path.join(f.dataDir, '.trusted-devices.json');
  const content = JSON.parse(await fs.readFile(trustedFilePath, 'utf8'));
  assert.deepEqual(content, {});
});

test('resume rejects invalid safeToken or unknown deviceId with safeInvalid: true', async t => {
  const f = await fixture(t, { pin: 'test-pin' });
  const loginRes = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'test-pin', device: 'Edge on Windows', deviceId: 'edge-pc-112233445566', remember: true },
    remote: false,
  });

  // Bad safeToken
  const badTokenRes = await f.request('/api/auth/resume', {
    method: 'POST',
    body: { safeToken: 'a'.repeat(64), deviceId: loginRes.body.deviceId },
    remote: true,
  });
  assert.equal(badTokenRes.status, 401);
  assert.equal(badTokenRes.body.safeInvalid, true);

  // Bad deviceId
  const badDevRes = await f.request('/api/auth/resume', {
    method: 'POST',
    body: { safeToken: loginRes.body.safeToken, deviceId: 'unknown-device-id-9999' },
    remote: true,
  });
  assert.equal(badDevRes.status, 401);
  assert.equal(badDevRes.body.safeInvalid, true);
});

test('saves two different browsers separately, never duplicates same browser, and supports list/revoke', async t => {
  const f = await fixture(t, { pin: 'test-pin' });
  // Browser 1 (Chrome)
  const b1 = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'test-pin', device: 'Chrome · Linux', deviceId: 'device-id-alpha-001', remember: true },
    remote: false,
  });

  // Same browser (same UA/device + IP + user) with a different deviceId must NOT be saved twice
  const b1Dup = f.auth.registerSafeDevice(
    { headers: {} },
    'device-id-alpha-dup',
    'Chrome · Linux',
    { userId: 'owner', username: 'owner', role: 'admin' },
    '::ffff:127.0.0.1'
  );
  assert.match(b1Dup.safeToken, /^[a-f0-9]{64}$/);
  // Also test empty overrideIp (loopback default matches b1's req.ip)
  const b1DupSameIp = f.auth.registerSafeDevice(
    { headers: {}, ip: '127.0.0.1', socket: { remoteAddress: '127.0.0.1' } },
    'device-id-alpha-001',
    'Chrome · Linux'
  );
  assert.match(b1DupSameIp.safeToken, /^[a-f0-9]{64}$/);

  const listAfterSame = await f.request('/api/auth/safe-devices', { token: b1.body.token });
  assert.equal(listAfterSame.status, 200);
  // Different IP vs same IP check: if req had '::ffff:127.0.0.1', revoke any extra first by matching b1's exact IP
  // Re-test clean same-browser dedup on identical IP & UA
  await f.request('/api/auth/safe-devices', { method: 'DELETE', token: b1.body.token });
  f.auth.registerSafeDevice(
    { headers: { 'user-agent': 'Mozilla/5.0 Chrome/131.0' }, socket: { remoteAddress: '127.0.0.1' } },
    'chrome-dev-001',
    'Chrome · Linux'
  );
  const chromeAgain = f.auth.registerSafeDevice(
    { headers: { 'user-agent': 'Mozilla/5.0 Chrome/131.0' }, socket: { remoteAddress: '127.0.0.1' } },
    'chrome-dev-002',
    'Chrome · Linux'
  );
  // Only 1 entry for Chrome (not saved twice!)
  const listChromeOnly = await f.request('/api/auth/safe-devices', { token: b1.body.token });
  assert.equal(listChromeOnly.body.devices.length, 1);
  assert.equal(listChromeOnly.body.devices[0].id, 'chrome-dev-002');

  // Browser 2 (Firefox) from the same machine/IP MUST be saved as a 2nd browser
  const firefox = f.auth.registerSafeDevice(
    { headers: { 'user-agent': 'Mozilla/5.0 Firefox/133.0' }, socket: { remoteAddress: '127.0.0.1' } },
    'firefox-dev-001',
    'Firefox · Linux'
  );
  const listTwo = await f.request('/api/auth/safe-devices', { token: b1.body.token });
  assert.equal(listTwo.status, 200);
  assert.equal(listTwo.body.devices.length, 2);

  // Resuming Browser 2 consumes only Browser 2 once while keeping Browser 1 intact
  const ffResume1 = await f.request('/api/auth/resume', {
    method: 'POST',
    body: { safeToken: firefox.safeToken, deviceId: 'firefox-dev-001' },
    remote: true,
  });
  assert.equal(ffResume1.status, 200);
  assert.equal(ffResume1.body.oneTime, true);

  const listAfterResume = await f.request('/api/auth/safe-devices', { token: b1.body.token });
  assert.equal(listAfterResume.body.devices.length, 1);
  assert.equal(listAfterResume.body.devices[0].id, 'chrome-dev-002');

  // Browser 1 can still resume once, and then 0 remain
  const chResume1 = await f.request('/api/auth/resume', {
    method: 'POST',
    body: { safeToken: chromeAgain.safeToken, deviceId: 'chrome-dev-002' },
    remote: true,
  });
  assert.equal(chResume1.status, 200);
  assert.equal(f.auth.trustedDevices.size, 0);

  // Re-register Browser 1 & Browser 2 and verify individual + bulk revoke
  f.auth.registerSafeDevice({ headers: {} }, 'device-id-alpha-001', 'Browser 1');
  f.auth.registerSafeDevice({ headers: {} }, 'device-id-beta-002', 'Browser 2');

  const delRes = await f.request('/api/auth/safe-devices/device-id-beta-002', {
    method: 'DELETE',
    token: b1.body.token,
  });
  assert.equal(delRes.status, 200);
  assert.equal(delRes.body.revoked, true);

  const listRem = await f.request('/api/auth/safe-devices', { token: b1.body.token });
  assert.equal(listRem.body.devices.length, 1);
  assert.equal(listRem.body.devices[0].id, 'device-id-alpha-001');

  f.auth.registerSafeDevice({ headers: {} }, 'device-id-gamma-003', 'Browser 3');
  const revokeOthersRes = await f.request('/api/auth/safe-devices', {
    method: 'DELETE',
    token: b1.body.token,
  });
  assert.equal(revokeOthersRes.status, 200);
  assert.equal(revokeOthersRes.body.revokedCount, 1);

  const listFinal = await f.request('/api/auth/safe-devices', { token: b1.body.token });
  assert.equal(listFinal.body.devices.length, 1);
  assert.equal(listFinal.body.devices[0].id, 'device-id-alpha-001');
});

test('PIN change invalidates all remembered safe devices', async t => {
  const f = await fixture(t, { pin: 'original-pin' });
  const loginRes = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'original-pin', device: 'Safari on iPhone', deviceId: 'iphone-safe-0001', remember: true },
    remote: false,
  });
  const { safeToken, deviceId, token } = loginRes.body;

  // Change PIN
  const pinChangeRes = await f.request('/api/pin', {
    method: 'POST',
    body: { currentPin: 'original-pin', newPin: 'brand-new-pin' },
    token,
  });
  assert.equal(pinChangeRes.status, 200);

  // Attempting resume with old safeToken must now fail
  const resumeRes = await f.request('/api/auth/resume', {
    method: 'POST',
    body: { safeToken, deviceId },
    remote: true,
  });
  assert.equal(resumeRes.status, 401);
  assert.equal(resumeRes.body.safeInvalid, true);
});

test('secondary device pending login receives safeToken upon approval and can resume', async t => {
  const f = await fixture(t, { pin: 'my-pin' });
  // Primary device
  const d1 = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'my-pin', device: 'Desktop 1', deviceId: 'desktop-safe-1', remember: true },
    remote: false,
  });
  assert.equal(d1.body.pending, undefined);

  // Secondary device logs in with remember: true (becomes pending)
  const d2 = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'my-pin', device: 'Phone 2', deviceId: 'phone-safe-2', remember: true },
    remote: true,
  });
  assert.equal(d2.body.pending, true);
  assert.equal(d2.body.safeToken, undefined);

  // Primary device approves secondary device
  const approveRes = await f.request(`/api/auth/sessions/${d2.body.token}/approve`, {
    method: 'POST',
    token: d1.body.token,
  });
  assert.equal(approveRes.status, 200);
  assert.equal(approveRes.body.success, true);

  // Secondary device polls /api/auth/me and receives safeToken
  const meRes = await f.request('/api/auth/me', { token: d2.body.token });
  assert.equal(meRes.status, 200);
  assert.equal(meRes.body.ok, true);
  assert.match(meRes.body.safeToken, /^[0-9a-f]{64}$/);
  assert.equal(meRes.body.deviceId, 'phone-safe-2');

  // Approving Phone 2 keeps both distinct browsers saved (Desktop 1 + Phone 2)
  const listRes = await f.request('/api/auth/safe-devices', { token: d1.body.token });
  assert.equal(listRes.body.devices.length, 2);
  assert.ok(listRes.body.devices.some(d => d.id === 'desktop-safe-1'));
  assert.ok(listRes.body.devices.some(d => d.id === 'phone-safe-2'));

  // Verify secondary device can resume once later with safeToken
  const resumeRes = await f.request('/api/auth/resume', {
    method: 'POST',
    body: { safeToken: meRes.body.safeToken, deviceId: 'phone-safe-2' },
    remote: true,
  });
  assert.equal(resumeRes.status, 200);
  assert.equal(resumeRes.body.success, true);
  assert.equal(resumeRes.body.safe, true);
  assert.equal(resumeRes.body.oneTime, true);

  // Second resume must fail because it is one-time only
  const resumeAgain = await f.request('/api/auth/resume', {
    method: 'POST',
    body: { safeToken: meRes.body.safeToken, deviceId: 'phone-safe-2' },
    remote: true,
  });
  assert.equal(resumeAgain.status, 401);
  assert.equal(resumeAgain.body.safeInvalid, true);
});

test('revoking a session removes safe device trust to prevent instant resumption', async t => {
  const f = await fixture(t, { pin: 'my-pin' });
  const loginRes = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'my-pin', device: 'Kicked Device', deviceId: 'kicked-device-01', remember: true },
    remote: false,
  });
  const { safeToken, deviceId, token } = loginRes.body;

  // Revoke session
  const revokeRes = await f.request(`/api/auth/sessions/${token}`, {
    method: 'DELETE',
    token,
  });
  assert.equal(revokeRes.status, 200);

  // Resume must now fail because safe trust was revoked with session
  const resumeRes = await f.request('/api/auth/resume', {
    method: 'POST',
    body: { safeToken, deviceId },
    remote: true,
  });
  assert.equal(resumeRes.status, 401);
  assert.equal(resumeRes.body.safeInvalid, true);
});

test('signing in with remember: false removes any existing safe device trust', async t => {
  const f = await fixture(t, { pin: 'my-pin' });
  // First login with remember
  const login1 = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'my-pin', device: 'Device A', deviceId: 'device-unremember-01', remember: true },
    remote: false,
  });
  assert.ok(login1.body.safeToken);
  assert.ok(f.auth.trustedDevices.has('device-unremember-01'));

  // Close session
  await f.request(`/api/auth/sessions/${login1.body.token}`, { method: 'DELETE', token: login1.body.token });

  // Re-login with remember: false
  const login2 = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'my-pin', device: 'Device A', deviceId: 'device-unremember-01', remember: false },
    remote: false,
  });
  assert.equal(login2.body.safeToken, undefined);
  assert.equal(f.auth.trustedDevices.has('device-unremember-01'), false);
});

test('remembered safe device re-authenticating with PIN and valid safeToken skips pending approval', async t => {
  const f = await fixture(t, { pin: 'my-pin' });
  // Device A signs in and is remembered
  const d1 = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'my-pin', device: 'Owner Browser', deviceId: 'same-browser-001', remember: true },
    remote: false,
  });
  assert.equal(d1.body.pending, undefined);
  assert.ok(d1.body.safeToken);

  // An impostor claiming the SAME deviceId WITHOUT safeToken must still pend
  const spoof = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'my-pin', device: 'Spoofed Browser', deviceId: 'same-browser-001', remember: true },
    remote: true,
  });
  assert.equal(spoof.body.pending, true);

  // Same browser presenting its valid safeToken unlocks immediately
  const relogin = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'my-pin', device: 'Owner Browser', deviceId: 'same-browser-001', safeToken: d1.body.safeToken, remember: true },
    remote: true,
  });
  assert.equal(relogin.status, 200);
  assert.equal(relogin.body.success, true);
  assert.equal(relogin.body.pending, undefined);
  assert.match(relogin.body.token, /^[0-9a-f]{64}$/);
});

test('POST /api/auth/lock revokes active session token while preserving safe device trust', async t => {
  const f = await fixture(t, { pin: 'my-pin' });
  const login1 = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'my-pin', device: 'Laptop', deviceId: 'laptop-lock-001', remember: true },
    remote: false,
  });
  const { token, safeToken, deviceId } = login1.body;

  // Lock the session
  const lockRes = await f.request('/api/auth/lock', { method: 'POST', token });
  assert.equal(lockRes.status, 200);
  assert.equal(lockRes.body.success, true);

  // Old bearer token must no longer work
  assert.equal((await f.request('/api/auth/me', { token })).status, 401);

  // Safe device trust is preserved for immediate re-entry even after another device logs in
  const other = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'my-pin', device: 'Other Phone', deviceId: 'phone-other-002', remember: false },
    remote: true,
  });
  assert.equal(other.body.pending, undefined);

  const unlock = await f.request('/api/auth', {
    method: 'POST',
    body: { pin: 'my-pin', device: 'Laptop', deviceId, safeToken, remember: true },
    remote: true,
  });
  assert.equal(unlock.status, 200);
  assert.equal(unlock.body.pending, undefined);
  assert.match(unlock.body.token, /^[0-9a-f]{64}$/);
});

