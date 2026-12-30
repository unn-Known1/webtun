'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const WEBAUTHN_FILE = '.webauthn.json';
const CHALLENGE_TTL_MS = 2 * 60 * 1000;
const CHALLENGE_MAX = 256;
const CREDENTIAL_MAX = 64;

function b64urlEncode(buf) {
  return Buffer.from(buf).toString('base64url');
}

function b64urlDecode(str) {
  if (typeof str !== 'string' || !str) throw new Error('Invalid base64url input');
  return Buffer.from(str, 'base64url');
}

// Minimal RFC 8949 CBOR decoder sufficient for WebAuthn attestationObject and COSE keys.
function decodeCbor(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(input);
  let pos = 0;

  function readUint(addl) {
    if (addl < 24) return addl;
    if (addl === 24) {
      if (pos + 1 > buf.length) throw new Error('CBOR truncated');
      return buf[pos++];
    }
    if (addl === 25) {
      if (pos + 2 > buf.length) throw new Error('CBOR truncated');
      const v = buf.readUInt16BE(pos); pos += 2; return v;
    }
    if (addl === 26) {
      if (pos + 4 > buf.length) throw new Error('CBOR truncated');
      const v = buf.readUInt32BE(pos); pos += 4; return v;
    }
    if (addl === 27) {
      if (pos + 8 > buf.length) throw new Error('CBOR truncated');
      const v = Number(buf.readBigUInt64BE(pos)); pos += 8; return v;
    }
    throw new Error('Unsupported CBOR length encoding');
  }

  function decodeItem(depth = 0) {
    if (depth > 16) throw new Error('CBOR nesting limit exceeded');
    if (pos >= buf.length) throw new Error('CBOR unexpected EOF');
    const head = buf[pos++];
    const major = head >> 5;
    const addl = head & 0x1f;

    if (major === 0) return readUint(addl);
    if (major === 1) return -1 - readUint(addl);
    if (major === 2) {
      const len = readUint(addl);
      if (len < 0 || pos + len > buf.length) throw new Error('CBOR byte string truncated');
      const out = buf.subarray(pos, pos + len);
      pos += len;
      return Buffer.from(out);
    }
    if (major === 3) {
      const len = readUint(addl);
      if (len < 0 || pos + len > buf.length) throw new Error('CBOR text string truncated');
      const out = buf.toString('utf8', pos, pos + len);
      pos += len;
      return out;
    }
    if (major === 4) {
      const len = readUint(addl);
      if (len < 0 || len > 1024) throw new Error('CBOR array too large');
      const arr = [];
      for (let i = 0; i < len; i++) arr.push(decodeItem(depth + 1));
      return arr;
    }
    if (major === 5) {
      const len = readUint(addl);
      if (len < 0 || len > 1024) throw new Error('CBOR map too large');
      const map = new Map();
      for (let i = 0; i < len; i++) {
        const k = decodeItem(depth + 1);
        const v = decodeItem(depth + 1);
        map.set(k, v);
      }
      return map;
    }
    if (major === 6) {
      readUint(addl); // skip semantic tag
      return decodeItem(depth + 1);
    }
    if (major === 7) {
      if (addl === 20) return false;
      if (addl === 21) return true;
      if (addl === 22) return null;
      if (addl === 23) return undefined;
      throw new Error('Unsupported CBOR simple value');
    }
    throw new Error('Unsupported CBOR major type');
  }

  const value = decodeItem(0);
  return { value, bytesRead: pos };
}

function coseMapToPublicKey(cose) {
  if (!(cose instanceof Map)) throw new Error('COSE key must be a map');
  const kty = cose.get(1);
  const alg = cose.get(3);

  // ES256 (EC2 / P-256)
  if (kty === 2 && alg === -7) {
    const crv = cose.get(-1);
    const x = cose.get(-2);
    const y = cose.get(-3);
    if (crv !== 1 || !Buffer.isBuffer(x) || !Buffer.isBuffer(y) || x.length !== 32 || y.length !== 32) {
      throw new Error('Invalid EC2 P-256 COSE key');
    }
    const keyObj = crypto.createPublicKey({
      key: { kty: 'EC', crv: 'P-256', x: b64urlEncode(x), y: b64urlEncode(y) },
      format: 'jwk',
    });
    return { alg: -7, publicKeyPem: keyObj.export({ type: 'spki', format: 'pem' }) };
  }

  // RS256 (RSA PKCS#1 v1.5 — Windows Hello / TPM)
  if (kty === 3 && alg === -257) {
    const n = cose.get(-1);
    const e = cose.get(-2);
    if (!Buffer.isBuffer(n) || !Buffer.isBuffer(e) || n.length < 128) {
      throw new Error('Invalid RSA COSE key');
    }
    const keyObj = crypto.createPublicKey({
      key: { kty: 'RSA', n: b64urlEncode(n), e: b64urlEncode(e) },
      format: 'jwk',
    });
    return { alg: -257, publicKeyPem: keyObj.export({ type: 'spki', format: 'pem' }) };
  }

  // EdDSA (OKP / Ed25519)
  if (kty === 1 && alg === -8) {
    const crv = cose.get(-1);
    const x = cose.get(-2);
    if (crv !== 6 || !Buffer.isBuffer(x) || x.length !== 32) {
      throw new Error('Invalid Ed25519 COSE key');
    }
    const keyObj = crypto.createPublicKey({
      key: { kty: 'OKP', crv: 'Ed25519', x: b64urlEncode(x) },
      format: 'jwk',
    });
    return { alg: -8, publicKeyPem: keyObj.export({ type: 'spki', format: 'pem' }) };
  }

  throw new Error(`Unsupported COSE key type/algorithm (kty=${kty}, alg=${alg})`);
}

function parseAuthenticatorData(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 37) {
    throw new Error('Authenticator data too short');
  }
  const rpIdHash = buf.subarray(0, 32);
  const flags = buf[32];
  const signCount = buf.readUInt32BE(33);
  const userPresent = (flags & 0x01) !== 0;
  const userVerified = (flags & 0x04) !== 0;
  const hasAttestedCredentialData = (flags & 0x40) !== 0;

  let credentialId = null;
  let coseKey = null;
  if (hasAttestedCredentialData) {
    if (buf.length < 55) throw new Error('Attested credential data truncated');
    const credIdLen = buf.readUInt16BE(53);
    const credStart = 55;
    const credEnd = credStart + credIdLen;
    if (credIdLen === 0 || credEnd >= buf.length) throw new Error('Invalid credential ID length');
    credentialId = b64urlEncode(buf.subarray(credStart, credEnd));
    const decoded = decodeCbor(buf.subarray(credEnd));
    coseKey = decoded.value;
  }

  return { rpIdHash, flags, signCount, userPresent, userVerified, hasAttestedCredentialData, credentialId, coseKey };
}

function isIpLiteral(hostname) {
  if (!hostname) return true;
  const h = String(hostname).replace(/^\[|\]$/g, '');
  if (/^\d{1,3}(?:\.\d{1,3}){3}$/.test(h)) return true;
  if (h.includes(':')) return true;
  return false;
}

function isValidRpId(hostname) {
  if (typeof hostname !== 'string') return false;
  const h = hostname.trim().toLowerCase();
  if (!h || h.length > 253) return false;
  if (isIpLiteral(h)) return false;
  if (h === 'localhost') return true;
  return /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)+$/.test(h);
}

function resolveRequestOrigin(req) {
  const trustProxy = process.env.TRUST_PROXY === 'true';
  const rawHost = (trustProxy && req.headers['x-forwarded-host'])
    ? String(req.headers['x-forwarded-host']).split(',')[0].trim()
    : String((req.headers && req.headers.host) || '').trim();
  if (!rawHost) return { supported: false, rpId: '', origin: '' };

  let proto = 'http';
  if (req.secure) proto = 'https';
  else if (trustProxy && req.headers['x-forwarded-proto']) {
    const xf = String(req.headers['x-forwarded-proto']).split(',')[0].trim().toLowerCase();
    if (xf === 'https' || xf === 'http') proto = xf;
  } else if (req.headers && typeof req.headers.origin === 'string') {
    try {
      const ou = new URL(req.headers.origin);
      if (ou.host.toLowerCase() === rawHost.toLowerCase() && (ou.protocol === 'https:' || ou.protocol === 'http:')) {
        proto = ou.protocol.slice(0, -1);
      }
    } catch {}
  }

  let hostname = rawHost;
  try {
    hostname = new URL(`${proto}://${rawHost}`).hostname.toLowerCase();
  } catch {
    return { supported: false, rpId: '', origin: '' };
  }

  const validRp = isValidRpId(hostname);
  const secureContext = proto === 'https' || hostname === 'localhost';
  return {
    supported: validRp && secureContext,
    rpId: validRp ? hostname : '',
    origin: `${proto}://${rawHost}`,
  };
}

function atomicWrite0600(file, text) {
  const tmp = file + '.tmp.' + process.pid + '.' + crypto.randomBytes(4).toString('hex');
  fs.writeFileSync(tmp, text, { mode: 0o600 });
  try { fs.chmodSync(tmp, 0o600); } catch {}
  fs.renameSync(tmp, file);
}

function createWebAuthnService({ dataDir, now = Date.now }) {
  const storePath = path.join(dataDir, WEBAUTHN_FILE);
  const challenges = new Map(); // challengeB64 -> { purpose, rpId, origin, userId, username, createdAt }
  let credentials = new Map(); // credIdB64 -> { id, label, rpId, publicKeyPem, alg, signCount, userId, username, createdAt, lastUsedAt }

  function load() {
    credentials = new Map();
    try {
      if (!fs.existsSync(storePath)) return;
      const raw = JSON.parse(fs.readFileSync(storePath, 'utf8'));
      const list = Array.isArray(raw) ? raw : (raw && Array.isArray(raw.credentials) ? raw.credentials : []);
      for (const c of list) {
        if (!c || typeof c.id !== 'string' || typeof c.publicKeyPem !== 'string' || typeof c.rpId !== 'string') continue;
        credentials.set(c.id, {
          id: c.id,
          label: typeof c.label === 'string' ? c.label.slice(0, 80) : 'Passkey',
          rpId: c.rpId,
          publicKeyPem: c.publicKeyPem,
          alg: Number(c.alg) || -7,
          signCount: Number(c.signCount) || 0,
          userId: c.userId || null,
          username: c.username || null,
          createdAt: Number(c.createdAt) || now(),
          lastUsedAt: Number(c.lastUsedAt) || 0,
        });
      }
    } catch {}
  }

  function save() {
    const arr = Array.from(credentials.values());
    atomicWrite0600(storePath, JSON.stringify({ credentials: arr }, null, 2));
  }

  load();

  function pruneChallenges() {
    const t = now();
    for (const [k, v] of challenges) {
      if (t - v.createdAt > CHALLENGE_TTL_MS) challenges.delete(k);
    }
    while (challenges.size >= CHALLENGE_MAX) {
      const oldest = challenges.keys().next().value;
      if (!oldest) break;
      challenges.delete(oldest);
    }
  }

  function createChallenge({ purpose, rpId, origin, userId = null, username = null }) {
    pruneChallenges();
    const challenge = b64urlEncode(crypto.randomBytes(32));
    challenges.set(challenge, { purpose, rpId, origin, userId, username, createdAt: now() });
    return challenge;
  }

  function consumeChallenge(challenge, expectedPurpose) {
    if (typeof challenge !== 'string' || !challenge) return null;
    const entry = challenges.get(challenge);
    if (!entry) return null;
    challenges.delete(challenge); // single-use replay guard
    if (now() - entry.createdAt > CHALLENGE_TTL_MS) return null;
    if (entry.purpose !== expectedPurpose) return null;
    return entry;
  }

  function listCredentials(rpId = null) {
    const out = [];
    for (const c of credentials.values()) {
      if (rpId && c.rpId !== rpId) continue;
      out.push({
        id: c.id,
        label: c.label,
        rpId: c.rpId,
        alg: c.alg,
        userId: c.userId,
        username: c.username,
        createdAt: c.createdAt,
        lastUsedAt: c.lastUsedAt,
      });
    }
    return out;
  }

  function createRegistrationOptions({ rpId, origin, userId = 'owner', username = 'WebTun Owner', displayName }) {
    if (!isValidRpId(rpId)) throw Object.assign(new Error('Passkeys require HTTPS or localhost (raw IP hosts are unsupported)'), { status: 400 });
    const challenge = createChallenge({ purpose: 'register', rpId, origin, userId, username });
    const excludeCredentials = listCredentials(rpId).map(c => ({ id: c.id, type: 'public-key' }));
    return {
      challenge,
      rp: { name: 'WebTun', id: rpId },
      user: {
        id: b64urlEncode(Buffer.from(String(userId || 'owner'), 'utf8')),
        name: String(username || 'WebTun Owner'),
        displayName: String(displayName || username || 'WebTun Owner'),
      },
      pubKeyCredParams: [
        { type: 'public-key', alg: -7 },   // ES256
        { type: 'public-key', alg: -257 }, // RS256 (Windows Hello / TPM)
        { type: 'public-key', alg: -8 },   // EdDSA
      ],
      timeout: CHALLENGE_TTL_MS,
      attestation: 'none',
      excludeCredentials,
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
      },
    };
  }

  function verifyRegistration({ response, label, rpId, origin, expectedUserId }) {
    if (credentials.size >= CREDENTIAL_MAX) {
      throw Object.assign(new Error(`Passkey limit reached (max ${CREDENTIAL_MAX})`), { status: 400 });
    }
    if (!response || typeof response.clientDataJSON !== 'string' || typeof response.attestationObject !== 'string') {
      throw Object.assign(new Error('Invalid passkey registration payload'), { status: 400 });
    }
    const clientDataBuf = b64urlDecode(response.clientDataJSON);
    let clientData;
    try { clientData = JSON.parse(clientDataBuf.toString('utf8')); }
    catch { throw Object.assign(new Error('Invalid clientDataJSON'), { status: 400 }); }

    if (clientData.type !== 'webauthn.create') {
      throw Object.assign(new Error('Unexpected WebAuthn ceremony type'), { status: 400 });
    }
    const ch = consumeChallenge(clientData.challenge, 'register');
    if (!ch) throw Object.assign(new Error('Passkey challenge expired or invalid'), { status: 400 });
    if (expectedUserId && ch.userId && ch.userId !== expectedUserId) {
      throw Object.assign(new Error('Passkey registration user mismatch'), { status: 403 });
    }
    if (clientData.origin !== ch.origin || (origin && clientData.origin !== origin)) {
      throw Object.assign(new Error('Passkey origin mismatch'), { status: 400 });
    }

    const attObj = decodeCbor(b64urlDecode(response.attestationObject)).value;
    if (!(attObj instanceof Map) || !Buffer.isBuffer(attObj.get('authData'))) {
      throw Object.assign(new Error('Invalid attestationObject'), { status: 400 });
    }
    const authData = parseAuthenticatorData(attObj.get('authData'));
    const expectedRpHash = crypto.createHash('sha256').update(ch.rpId).digest();
    if (!crypto.timingSafeEqual(authData.rpIdHash, expectedRpHash)) {
      throw Object.assign(new Error('Passkey rpIdHash mismatch'), { status: 400 });
    }
    if (!authData.userPresent) {
      throw Object.assign(new Error('User presence check failed'), { status: 400 });
    }
    if (!authData.userVerified) {
      throw Object.assign(new Error('User verification required'), { status: 400 });
    }
    if (!authData.hasAttestedCredentialData || !authData.credentialId || !authData.coseKey) {
      throw Object.assign(new Error('Missing attested credential data'), { status: 400 });
    }
    if (rpId && ch.rpId !== rpId) {
      throw Object.assign(new Error('Passkey rpId mismatch'), { status: 400 });
    }
    if (credentials.has(authData.credentialId)) {
      throw Object.assign(new Error('Passkey credential is already registered'), { status: 409 });
    }

    const { alg, publicKeyPem } = coseMapToPublicKey(authData.coseKey);
    const cleanLabel = (typeof label === 'string' && label.trim() ? label.trim() : 'Passkey').slice(0, 80);
    const record = {
      id: authData.credentialId,
      label: cleanLabel,
      rpId: ch.rpId,
      publicKeyPem,
      alg,
      signCount: authData.signCount,
      userId: ch.userId || null,
      username: ch.username || null,
      createdAt: now(),
      lastUsedAt: 0,
    };
    credentials.set(record.id, record);
    save();
    return {
      id: record.id,
      label: record.label,
      rpId: record.rpId,
      alg: record.alg,
      userId: record.userId,
      username: record.username,
      createdAt: record.createdAt,
      lastUsedAt: record.lastUsedAt,
    };
  }

  function createLoginOptions({ rpId, origin }) {
    if (!isValidRpId(rpId)) throw Object.assign(new Error('Passkeys require HTTPS or localhost'), { status: 400 });
    const matching = listCredentials(rpId);
    if (matching.length === 0) throw Object.assign(new Error('No passkeys registered for this host'), { status: 404 });
    const challenge = createChallenge({ purpose: 'login', rpId, origin });
    return {
      challenge,
      rpId,
      timeout: CHALLENGE_TTL_MS,
      userVerification: 'required',
      allowCredentials: matching.map(c => ({ id: c.id, type: 'public-key' })),
    };
  }

  function verifyAssertion({ id, response, rpId, origin }) {
    if (typeof id !== 'string' || !response ||
        typeof response.clientDataJSON !== 'string' ||
        typeof response.authenticatorData !== 'string' ||
        typeof response.signature !== 'string') {
      throw Object.assign(new Error('Invalid passkey assertion payload'), { status: 400 });
    }
    const cred = credentials.get(id);
    if (!cred) throw Object.assign(new Error('Unknown passkey credential'), { status: 401 });

    const clientDataBuf = b64urlDecode(response.clientDataJSON);
    let clientData;
    try { clientData = JSON.parse(clientDataBuf.toString('utf8')); }
    catch { throw Object.assign(new Error('Invalid clientDataJSON'), { status: 400 }); }

    if (clientData.type !== 'webauthn.get') {
      throw Object.assign(new Error('Unexpected WebAuthn ceremony type'), { status: 400 });
    }
    const ch = consumeChallenge(clientData.challenge, 'login');
    if (!ch) throw Object.assign(new Error('Passkey challenge expired or invalid'), { status: 401 });
    if (clientData.origin !== ch.origin || (origin && clientData.origin !== origin)) {
      throw Object.assign(new Error('Passkey origin mismatch'), { status: 401 });
    }
    if (cred.rpId !== ch.rpId || (rpId && cred.rpId !== rpId)) {
      throw Object.assign(new Error('Passkey rpId mismatch'), { status: 401 });
    }

    const authDataBuf = b64urlDecode(response.authenticatorData);
    const authData = parseAuthenticatorData(authDataBuf);
    const expectedRpHash = crypto.createHash('sha256').update(cred.rpId).digest();
    if (!crypto.timingSafeEqual(authData.rpIdHash, expectedRpHash)) {
      throw Object.assign(new Error('Passkey rpIdHash mismatch'), { status: 401 });
    }
    if (!authData.userPresent) {
      throw Object.assign(new Error('User presence check failed'), { status: 401 });
    }
    if (!authData.userVerified) {
      throw Object.assign(new Error('User verification required'), { status: 401 });
    }
    if ((cred.signCount > 0 || authData.signCount > 0) && authData.signCount <= cred.signCount) {
      throw Object.assign(new Error('Passkey signature counter regression detected'), { status: 401 });
    }

    const clientDataHash = crypto.createHash('sha256').update(clientDataBuf).digest();
    const signedData = Buffer.concat([authDataBuf, clientDataHash]);
    const sigBuf = b64urlDecode(response.signature);
    const pubKey = crypto.createPublicKey(cred.publicKeyPem);

    let ok = false;
    if (cred.alg === -8) {
      ok = crypto.verify(null, signedData, pubKey, sigBuf);
    } else if (cred.alg === -7) {
      ok = crypto.verify('sha256', signedData, { key: pubKey, dsaEncoding: 'der' }, sigBuf);
    } else if (cred.alg === -257) {
      ok = crypto.verify('sha256', signedData, pubKey, sigBuf);
    }
    if (!ok) throw Object.assign(new Error('Passkey signature verification failed'), { status: 401 });

    cred.signCount = authData.signCount;
    cred.lastUsedAt = now();
    save();
    return {
      id: cred.id,
      label: cred.label,
      rpId: cred.rpId,
      userId: cred.userId,
      username: cred.username,
    };
  }

  function deleteCredential(id) {
    if (!credentials.has(id)) return false;
    credentials.delete(id);
    save();
    return true;
  }

  function deleteCredentialsForUser(userId) {
    if (!userId || typeof userId !== 'string') return 0;
    let removed = 0;
    for (const [id, c] of Array.from(credentials)) {
      if (c && c.userId === userId) {
        credentials.delete(id);
        removed++;
      }
    }
    if (removed > 0) save();
    return removed;
  }

  function clearAll() {
    const count = credentials.size;
    credentials.clear();
    if (count > 0) { try { save(); } catch {} }
    return count;
  }

  function dispose() {
    challenges.clear();
  }

  return {
    createRegistrationOptions,
    verifyRegistration,
    createLoginOptions,
    verifyAssertion,
    listCredentials,
    deleteCredential,
    deleteCredentialsForUser,
    clearAll,
    resolveRequestOrigin,
    isValidRpId,
    load,
    dispose,
    // Exported for unit testing
    _decodeCbor: decodeCbor,
    _coseMapToPublicKey: coseMapToPublicKey,
  };
}

module.exports = {
  createWebAuthnService,
  decodeCbor,
  coseMapToPublicKey,
  parseAuthenticatorData,
  resolveRequestOrigin,
  isValidRpId,
  b64urlEncode,
  b64urlDecode,
};
