'use strict';

const fs = require('fs');
const path = require('path');
const { checkUpdate } = require('../updater');

function detectGlobalInstallFast(packageName = 'webtun') {
  try {
    const candidates = [process.argv[1] || '', __dirname];
    for (const raw of candidates) {
      if (!raw) continue;
      const p = path.resolve(raw);
      const isPkgPath = p.includes(`${path.sep}node_modules${path.sep}${packageName}`) ||
        p.includes(`/node_modules/${packageName}`);
      if (!isPkgPath) continue;
      if (
        /[\/\\](?:lib|usr|opt)[\/\\]node_modules[\/\\]/i.test(p) ||
        /[\/\\]\.nvm[\/\\]versions[\/\\]/i.test(p) ||
        /[\/\\]\.volta[\/\\]/i.test(p) ||
        /[\/\\]AppData[\/\\]Roaming[\/\\]npm[\/\\]/i.test(p) ||
        /[\/\\]npm-global[\/\\]/i.test(p)
      ) {
        return true;
      }
      return false;
    }
  } catch {}
  try {
    if (process.env.npm_config_global === 'true') return true;
  } catch {}
  // Default to global command guidance for standalone CLI/npm installs
  return true;
}

function createUpdateService(options = {}) {
  const pkg = (() => {
    try { return require('../../package.json'); } catch { return {}; }
  })();

  const {
    app,
    checkPin = (_req, _res, next) => next(),
    rateLimiter = (_req, _res, next) => next(),
    checkUpdateFn = checkUpdate,
    broadcastClientEvent = () => {},
    packageName = pkg.name || 'webtun',
    currentVersion = pkg.version || '0.0.0',
    enabled = process.env.WEBTUN_UPDATE_CHECK !== 'false' && process.env.WEBTUN_UPDATE_CHECK !== '0',
    startupDelayMs = 1500,
    checkIntervalMs = 12 * 60 * 60 * 1000,
    cacheTtlMs = 6 * 60 * 60 * 1000,
    manualCooldownMs = 15 * 1000,
    timers = global,
    now = () => Date.now(),
    log = console.log,
  } = options;

  const isGlobal = detectGlobalInstallFast(packageName);
  const npmCommand = isGlobal ? `npm install -g ${packageName}@latest` : `npm install ${packageName}@latest`;
  const updateCommand = 'webtun update';
  const releaseUrl = `https://www.npmjs.com/package/${encodeURIComponent(packageName)}`;
  const releasesUrl = 'https://github.com/unn-Known1/webtun/releases';

  const state = {
    latestVersion: null,
    hasUpdate: false,
    isDowngrade: false,
    checkedAt: null,
    checking: false,
    error: null,
  };

  let disposed = false;
  let startupTimer = null;
  let intervalTimer = null;
  let inflightPromise = null;
  let lastNotifiedVersion = null;

  function snapshot() {
    return {
      enabled,
      packageName,
      currentVersion,
      latestVersion: state.latestVersion,
      hasUpdate: state.hasUpdate,
      isDowngrade: state.isDowngrade,
      checkedAt: state.checkedAt,
      checking: state.checking,
      error: state.error,
      isGlobal,
      updateCommand,
      npmCommand,
      releaseUrl,
      releasesUrl,
    };
  }

  async function runCheck({ force = false, source = 'background' } = {}) {
    if (disposed) return snapshot();
    if (!enabled && !force) return snapshot();
    if (inflightPromise) return inflightPromise;

    const ts = now();
    if (!force && state.checkedAt !== null && (ts - state.checkedAt) < cacheTtlMs && !state.error) {
      return snapshot();
    }
    if (force && state.checkedAt !== null && (ts - state.checkedAt) < manualCooldownMs && !state.error) {
      return snapshot();
    }

    state.checking = true;
    inflightPromise = (async () => {
      try {
        const res = await checkUpdateFn({
          packageName,
          currentVersion,
          tag: 'latest',
          timeoutMs: 6000,
        });
        if (disposed) return snapshot();
        state.checkedAt = now();
        if (res && res.success) {
          state.latestVersion = res.latestVersion || null;
          state.hasUpdate = !!res.hasUpdate;
          state.isDowngrade = !!res.isDowngrade;
          state.error = null;
          if (state.hasUpdate && state.latestVersion && lastNotifiedVersion !== state.latestVersion) {
            lastNotifiedVersion = state.latestVersion;
            if (source !== 'manual' && typeof log === 'function') {
              try {
                log(`  ★ Update available: v${currentVersion} → v${state.latestVersion} — run "${updateCommand}" or "${npmCommand}"`);
              } catch {}
            }
            try {
              broadcastClientEvent({ event: 'update-available', ...snapshot() });
            } catch {}
          }
        } else {
          state.error = (res && res.error) || 'Update check failed';
        }
      } catch (err) {
        if (!disposed) {
          state.checkedAt = now();
          state.error = (err && err.message) || 'Update check failed';
        }
      } finally {
        state.checking = false;
        inflightPromise = null;
      }
      return snapshot();
    })();

    return inflightPromise;
  }

  function start() {
    if (!enabled || disposed) return;
    if (startupTimer || intervalTimer) return;
    startupTimer = timers.setTimeout(() => {
      startupTimer = null;
      if (disposed) return;
      runCheck({ force: false, source: 'background' }).catch(() => {});
    }, Math.max(0, startupDelayMs));
    if (startupTimer && typeof startupTimer.unref === 'function') startupTimer.unref();

    intervalTimer = timers.setInterval(() => {
      if (disposed) return;
      runCheck({ force: false, source: 'background' }).catch(() => {});
    }, Math.max(60000, checkIntervalMs));
    if (intervalTimer && typeof intervalTimer.unref === 'function') intervalTimer.unref();
  }

  function dispose() {
    disposed = true;
    if (startupTimer) {
      try { timers.clearTimeout(startupTimer); } catch {}
      startupTimer = null;
    }
    if (intervalTimer) {
      try { timers.clearInterval(intervalTimer); } catch {}
      intervalTimer = null;
    }
  }

  if (app) {
    app.get('/api/update', rateLimiter, checkPin, async (_req, res) => {
      try {
        if (enabled && (state.checkedAt === null || (now() - state.checkedAt) >= cacheTtlMs || state.error)) {
          await runCheck({ force: false, source: 'api' });
        }
        const snap = snapshot();
        res.json({ success: !snap.error || !!snap.latestVersion, ...snap });
      } catch (e) {
        res.status(500).json({ success: false, error: (e && e.message) || 'Update check failed', ...snapshot() });
      }
    });

    app.post('/api/update/check', rateLimiter, checkPin, async (_req, res) => {
      try {
        const snap = await runCheck({ force: true, source: 'manual' });
        res.json({ success: !snap.error || !!snap.latestVersion, ...snap });
      } catch (e) {
        res.status(500).json({ success: false, error: (e && e.message) || 'Update check failed', ...snapshot() });
      }
    });
  }

  return {
    start,
    dispose,
    runCheck,
    snapshot,
  };
}

module.exports = {
  createUpdateService,
  detectGlobalInstallFast,
};
