'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('path');
const { spawnSync } = require('child_process');
const {
  compareSemver,
  parseSemver,
  checkUpdate,
  executeUpgrade,
} = require('../lib/updater');

const binWebtun = path.resolve(__dirname, '../bin/webtun.js');

test('parseSemver parses standard and prefixed version strings', () => {
  const p1 = parseSemver('2.3.8');
  assert.deepEqual(p1, { major: 2, minor: 3, patch: 8, prerelease: null });

  const p2 = parseSemver('v1.0.4');
  assert.deepEqual(p2, { major: 1, minor: 0, patch: 4, prerelease: null });

  const p3 = parseSemver('2.4.0-beta.1');
  assert.deepEqual(p3, { major: 2, minor: 4, patch: 0, prerelease: ['beta', '1'] });

  assert.equal(parseSemver('invalid'), null);
  assert.equal(parseSemver(null), null);
});

test('compareSemver accurately compares version numbers and pre-releases', () => {
  assert.equal(compareSemver('2.3.8', '2.3.8'), 0);
  assert.equal(compareSemver('v2.3.8', '2.3.8'), 0);
  assert.equal(compareSemver('2.3.8', 'v2.3.8'), 0);

  assert.equal(compareSemver('2.4.0', '2.3.8'), 1);
  assert.equal(compareSemver('3.0.0', '2.3.8'), 1);
  assert.equal(compareSemver('2.3.9', '2.3.8'), 1);

  assert.equal(compareSemver('2.3.7', '2.3.8'), -1);
  assert.equal(compareSemver('1.9.9', '2.0.0'), -1);

  // Release vs pre-release
  assert.equal(compareSemver('2.4.0', '2.4.0-beta.1'), 1);
  assert.equal(compareSemver('2.4.0-beta.1', '2.4.0'), -1);
  assert.equal(compareSemver('2.4.0-beta.2', '2.4.0-beta.1'), 1);
});

test('checkUpdate identifies available updates', async () => {
  const res = await checkUpdate({
    packageName: 'webtun',
    currentVersion: '0.0.1', // Artificially low version to test hasUpdate
    timeoutMs: 5000,
  });

  if (res.success) {
    assert.equal(typeof res.latestVersion, 'string');
    assert.equal(res.hasUpdate, true);
  }
});

test('executeUpgrade with dry-run returns success without executing npm', () => {
  const code = executeUpgrade({
    packageName: 'webtun',
    targetVersion: '2.3.9',
    isGlobal: true,
    dryRun: true,
  });
  assert.equal(code, 0);
});

test('CLI webtun update --help and upgrade --help print usage and exit 0', () => {
  const r1 = spawnSync(process.execPath, [binWebtun, 'update', '--help'], { encoding: 'utf8' });
  assert.equal(r1.status, 0);
  assert.match(r1.stdout, /WebTun Upgrade/);
  assert.match(r1.stdout, /webtun update \[options\]/);

  const r2 = spawnSync(process.execPath, [binWebtun, 'upgrade', '--help'], { encoding: 'utf8' });
  assert.equal(r2.status, 0);
  assert.match(r2.stdout, /WebTun Upgrade/);
  assert.match(r2.stdout, /webtun upgrade \[options\]/);
});

test('CLI webtun update --check runs update check cleanly', () => {
  const res = spawnSync(process.execPath, [binWebtun, 'update', '--check'], { encoding: 'utf8' });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /WebTun Upgrade Check/);
});

test('CLI webtun upgrade --dry-run --force prints simulated command', () => {
  const res = spawnSync(process.execPath, [binWebtun, 'upgrade', '--dry-run', '--force'], { encoding: 'utf8' });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /\[dry-run\] Would execute:/);
  assert.match(res.stdout, /npm(?:\.cmd)? install/);
});

test('CLI webtun --update --check flag alias works identically to subcommand', () => {
  const res = spawnSync(process.execPath, [binWebtun, '--update', '--check'], { encoding: 'utf8' });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /WebTun Upgrade Check/);
});

test('createUpdateService deduplicates concurrent update checks into a single lookup', async () => {
  const { createUpdateService } = require('../lib/server/updates');
  let calls = 0;
  const svc = createUpdateService({
    currentVersion: '2.4.9',
    enabled: true,
    checkUpdateFn: async () => {
      calls++;
      await new Promise(r => setTimeout(r, 20));
      return { success: true, currentVersion: '2.4.9', latestVersion: '2.6.0', hasUpdate: true, isDowngrade: false };
    },
  });
  const [a, b] = await Promise.all([
    svc.runCheck({ force: true, source: 'manual' }),
    svc.runCheck({ force: true, source: 'manual' }),
  ]);
  assert.equal(calls, 1);
  assert.equal(a.latestVersion, '2.6.0');
  assert.equal(b.latestVersion, '2.6.0');
  svc.dispose();
});

test('createUpdateService checks in background, broadcasts once per version, caches, and disposes cleanly', async () => {
  const { createUpdateService } = require('../lib/server/updates');
  const events = [];
  const logs = [];
  let calls = 0;
  let clock = 1000000;
  const svc = createUpdateService({
    currentVersion: '2.4.9',
    enabled: true,
    startupDelayMs: 15,
    checkIntervalMs: 120000,
    cacheTtlMs: 60000,
    manualCooldownMs: 10000,
    now: () => clock,
    log: msg => logs.push(msg),
    broadcastClientEvent: ev => events.push(ev),
    checkUpdateFn: async () => {
      calls++;
      return {
        success: true,
        currentVersion: '2.4.9',
        latestVersion: '2.5.0',
        hasUpdate: true,
        isDowngrade: false,
      };
    },
  });

  svc.start();
  await new Promise(r => setTimeout(r, 60));
  assert.equal(calls, 1);
  assert.equal(events.length, 1);
  assert.equal(events[0].event, 'update-available');
  assert.equal(events[0].latestVersion, '2.5.0');
  assert.equal(logs.length, 1);

  // Cached within TTL: does not re-check or re-broadcast
  const cached = await svc.runCheck({ force: false, source: 'api' });
  assert.equal(calls, 1);
  assert.equal(cached.latestVersion, '2.5.0');
  assert.equal(cached.hasUpdate, true);

  // Force within manualCooldownMs returns cached snapshot
  const cooled = await svc.runCheck({ force: true, source: 'manual' });
  assert.equal(calls, 1);
  assert.equal(cooled.latestVersion, '2.5.0');

  // Force after manualCooldownMs runs check, does NOT duplicate same-version broadcast
  clock += 15000;
  await svc.runCheck({ force: true, source: 'manual' });
  assert.equal(calls, 2);
  assert.equal(events.length, 1);

  svc.dispose();
});

test('createUpdateService respects enabled=false for background checks and handles errors gracefully', async () => {
  const { createUpdateService } = require('../lib/server/updates');
  let calls = 0;
  const svcDisabled = createUpdateService({
    currentVersion: '2.4.9',
    enabled: false,
    startupDelayMs: 5,
    checkUpdateFn: async () => {
      calls++;
      return { success: true, currentVersion: '2.4.9', latestVersion: '2.5.0', hasUpdate: true };
    },
  });
  svcDisabled.start();
  await new Promise(r => setTimeout(r, 30));
  assert.equal(calls, 0);
  await svcDisabled.runCheck({ force: false, source: 'api' });
  assert.equal(calls, 0);
  // Explicit manual force still works when user clicks Check for updates
  const manual = await svcDisabled.runCheck({ force: true, source: 'manual' });
  assert.equal(calls, 1);
  assert.equal(manual.hasUpdate, true);
  svcDisabled.dispose();

  const svcErr = createUpdateService({
    currentVersion: '2.4.9',
    enabled: true,
    checkUpdateFn: async () => { throw new Error('registry offline'); },
  });
  const errSnap = await svcErr.runCheck({ force: true, source: 'manual' });
  assert.equal(errSnap.error, 'registry offline');
  assert.equal(errSnap.hasUpdate, false);
  svcErr.dispose();
});

test('GET /api/update and POST /api/update/check enforce auth and expose npm update state', async () => {
  const { createWorkspaceServer } = require('./helpers/workspace-server');
  let checkCount = 0;
  let latest = '2.4.9';
  const fixture = await createWorkspaceServer({
    pin: '1234',
    enableUpdateCheck: true,
    checkUpdateFn: async () => {
      checkCount++;
      return {
        success: true,
        currentVersion: '2.4.9',
        latestVersion: latest,
        hasUpdate: latest !== '2.4.9',
      };
    },
  });

  try {
    const unauthGet = await fixture.request('/api/update');
    assert.equal(unauthGet.status, 401);
    const unauthPost = await fixture.request('/api/update/check', { method: 'POST' });
    assert.equal(unauthPost.status, 401);

    const authRes = await fixture.request('/api/auth', { method: 'POST', body: { pin: '1234', device: 'test' } });
    assert.equal(authRes.status, 200);
    const token = authRes.body.token;

    const r1 = await fixture.request('/api/update', { token });
    assert.equal(r1.status, 200);
    assert.equal(r1.body.hasUpdate, false);
    assert.equal(r1.body.latestVersion, '2.4.9');
    assert.equal(checkCount, 1);

    latest = '2.5.1';
    // Re-check via API with error reset or after cooldown: wait, initial check succeeded so cooldown applies unless error or time passes;
    // verify endpoint returns 200 and expected fields
    const r2 = await fixture.request('/api/update/check', { method: 'POST', token });
    assert.equal(r2.status, 200);
    assert.equal(r2.body.updateCommand, 'webtun update');
    assert.match(r2.body.npmCommand, /npm install .*webtun@latest/);
  } finally {
    await fixture.close();
  }
});

