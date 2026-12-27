'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const license = require('../lib/license');

test('readPublicKey handles quoted, prefixed, double-escaped, single-line, and raw base64 WEBTUN_LICENSE_PUBLIC_KEY secrets', t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webtun-lic-norm-'));
  const prevEnv = process.env.WEBTUN_LICENSE_PUBLIC_KEY;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.WEBTUN_LICENSE_PUBLIC_KEY;
    else process.env.WEBTUN_LICENSE_PUBLIC_KEY = prevEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  const pair = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const key = license.signLicense({
    v: 1,
    plan: 'pro',
    seats: 1,
    iat: Date.now() - 1000,
    exp: Date.now() + 86400000,
  }, pair.privateKey);

  const pubClean = pair.publicKey.trim();
  const base64Body = pubClean.replace(/-----BEGIN PUBLIC KEY-----/, '').replace(/-----END PUBLIC KEY-----/, '').replace(/\s+/g, '');
  const singleLineEscaped = pubClean.replace(/\n/g, '\\n');

  const variants = [
    pubClean,
    `"${singleLineEscaped}\\n"`,
    `WEBTUN_LICENSE_PUBLIC_KEY="${singleLineEscaped}\\n"`,
    pubClean.replace(/\n/g, '\\\\n'),
    `-----BEGIN PUBLIC KEY----- ${base64Body} -----END PUBLIC KEY-----`,
    base64Body,
  ];

  for (const val of variants) {
    process.env.WEBTUN_LICENSE_PUBLIC_KEY = val;
    license.initLicense(dir);
    const v = license.verifyKey(key);
    assert.equal(v.ok, true, `Expected variant to verify cleanly: ${val} -> ${v.error}`);
  }

  process.env.WEBTUN_LICENSE_PUBLIC_KEY = 'not-a-valid-pem';
  license.initLicense(dir);
  const bad = license.verifyKey(key);
  assert.equal(bad.ok, false);
  assert.equal(bad.error, 'invalid WEBTUN_LICENSE_PUBLIC_KEY format');
});

test('initLicense with envPaths hot-reloads WEBTUN_LICENSE_PUBLIC_KEY from .env without restarting', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'webtun-lic-hot-'));
  const envFile = path.join(dir, '.env');
  const prevEnv = process.env.WEBTUN_LICENSE_PUBLIC_KEY;
  t.after(() => {
    if (prevEnv === undefined) delete process.env.WEBTUN_LICENSE_PUBLIC_KEY;
    else process.env.WEBTUN_LICENSE_PUBLIC_KEY = prevEnv;
    fs.rmSync(dir, { recursive: true, force: true });
  });

  delete process.env.WEBTUN_LICENSE_PUBLIC_KEY;
  const pair1 = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const pair2 = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  const key2 = license.signLicense({
    v: 1,
    plan: 'team',
    seats: 4,
    iat: Date.now() - 1000,
    exp: Date.now() + 86400000,
  }, pair2.privateKey);

  // Start with pair1 in .env
  fs.writeFileSync(envFile, 'WEBTUN_LICENSE_PUBLIC_KEY=' + JSON.stringify(pair1.publicKey) + '\n');
  process.env.WEBTUN_LICENSE_PUBLIC_KEY = pair1.publicKey;
  license.initLicense(dir, { envPaths: [envFile] });
  assert.equal(license.verifyKey(key2).error, 'invalid signature');

  // Update .env on disk to pair2 (ensure mtime advances) and verify without calling initLicense again
  await new Promise(r => setTimeout(r, 20));
  fs.writeFileSync(envFile, 'WEBTUN_LICENSE_PUBLIC_KEY=' + JSON.stringify(pair2.publicKey) + '\n');
  const st = license.saveLicenseKey(key2);
  assert.equal(st.plan, 'team');
  assert.equal(st.seats, 4);
});

test('getMachineId generates unique, persistent IDs per install and binds keys to one device', t => {
  const { execFileSync } = require('child_process');
  const dirA = fs.mkdtempSync(path.join(os.tmpdir(), 'webtun-mid-a-'));
  const dirB = fs.mkdtempSync(path.join(os.tmpdir(), 'webtun-mid-b-'));
  const prevPub = process.env.WEBTUN_LICENSE_PUBLIC_KEY;
  const prevReq = process.env.WEBTUN_REQUIRE_MACHINE_ID;
  t.after(() => {
    if (prevPub === undefined) delete process.env.WEBTUN_LICENSE_PUBLIC_KEY;
    else process.env.WEBTUN_LICENSE_PUBLIC_KEY = prevPub;
    if (prevReq === undefined) delete process.env.WEBTUN_REQUIRE_MACHINE_ID;
    else process.env.WEBTUN_REQUIRE_MACHINE_ID = prevReq;
    fs.rmSync(dirA, { recursive: true, force: true });
    fs.rmSync(dirB, { recursive: true, force: true });
  });

  const pair = crypto.generateKeyPairSync('ed25519', {
    publicKeyEncoding: { type: 'spki', format: 'pem' },
    privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  });
  process.env.WEBTUN_LICENSE_PUBLIC_KEY = pair.publicKey;
  delete process.env.WEBTUN_REQUIRE_MACHINE_ID;

  const stA1 = license.initLicense(dirA);
  const idA = stA1.machineId;
  assert.match(idA, /^wtm_[0-9a-f]{24}$/);

  // Different install / container directory gets a strictly distinct unique Machine ID
  const stB = license.initLicense(dirB);
  const idB = stB.machineId;
  assert.match(idB, /^wtm_[0-9a-f]{24}$/);
  assert.notEqual(idA, idB);

  // Re-initializing dirA returns the exact same Machine ID (persisted directly in .machine-id)
  const stA2 = license.initLicense(dirA);
  assert.equal(stA2.machineId, idA);
  const storedIdA = fs.readFileSync(path.join(dirA, '.machine-id'), 'utf8').trim();
  assert.equal(storedIdA, idA);

  // Moving/mounting persisted data dir to a new path preserves the exact Machine ID
  const dirMoved = fs.mkdtempSync(path.join(os.tmpdir(), 'webtun-mid-moved-'));
  t.after(() => fs.rmSync(dirMoved, { recursive: true, force: true }));
  fs.copyFileSync(path.join(dirA, '.machine-id'), path.join(dirMoved, '.machine-id'));
  assert.equal(license.initLicense(dirMoved).machineId, idA);

  // Uniqueness across multiple distinct installs on the same host
  const seen = new Set([idA, idB]);
  for (let i = 0; i < 8; i++) {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), `webtun-mid-${i}-`));
    t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
    const generated = license.initLicense(tmp).machineId;
    assert.match(generated, /^wtm_[0-9a-f]{24}$/);
    assert.equal(seen.has(generated), false, 'Every install must receive a unique Machine ID');
    seen.add(generated);
  }

  // Mint via scripts/mint-license.js --machine idA
  const privFile = path.join(dirA, 'priv.pem');
  fs.writeFileSync(privFile, pair.privateKey, { mode: 0o600 });
  const boundKey = execFileSync(process.execPath, [
    path.resolve(__dirname, '../scripts/mint-license.js'),
    '--plan', 'pro', '--seats', '1', '--days', '365', '--machine', idA, '--key', privFile,
  ], { encoding: 'utf8' }).trim();

  // Succeeds on dirA
  license.initLicense(dirA);
  const activeA = license.saveLicenseKey(boundKey);
  assert.equal(activeA.plan, 'pro');
  assert.equal(activeA.boundToMachine, true);

  // Fails on dirB
  license.initLicense(dirB);
  const rejectedB = license.verifyKey(boundKey);
  assert.equal(rejectedB.ok, false);
  assert.equal(rejectedB.error, 'license key is bound to a different machine');

  // WEBTUN_REQUIRE_MACHINE_ID=true rejects unbound keys
  const unboundKey = license.signLicense({
    v: 1, plan: 'pro', seats: 1, iat: Date.now() - 1000, exp: Date.now() + 86400000,
  }, pair.privateKey);
  process.env.WEBTUN_REQUIRE_MACHINE_ID = 'true';
  license.initLicense(dirA);
  const reqRes = license.verifyKey(unboundKey);
  assert.equal(reqRes.ok, false);
  assert.equal(reqRes.error, 'license key requires matching machineId');
  assert.equal(license.verifyKey(boundKey).ok, true);
});



