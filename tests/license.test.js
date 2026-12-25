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

