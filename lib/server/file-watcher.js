'use strict';

const fs = require('fs');
const path = require('path');

const DEFAULT_MAX_GLOBAL_WATCHERS = 64;
const DEFAULT_MAX_CLIENT_WATCHERS = 16;
const DEBOUNCE_MS = 50;

function createFileWatcherService(options = {}) {
  const maxGlobal = Number(options.maxGlobalWatchers) || DEFAULT_MAX_GLOBAL_WATCHERS;
  const maxPerClient = Number(options.maxClientWatchers) || DEFAULT_MAX_CLIENT_WATCHERS;
  const watchFn = typeof options.watchFn === 'function' ? options.watchFn : fs.watch;
  const statFn = typeof options.statFn === 'function' ? options.statFn : fs.promises.stat;
  const dirChangeHooks = new Set();
  if (typeof options.onDirChange === 'function') dirChangeHooks.add(options.onDirChange);

  // dirPath -> { watcher, clients: Set<clientId>, timers: Map<string, Timeout> }
  const dirWatchers = new Map();
  // clientId -> { send: fn, dirs: Set<dirPath>, files: Map<dirPath, Set<basename>>, fallback: boolean }
  const clients = new Map();

  let disposed = false;

  function emitToClient(clientId, event, payload) {
    const c = clients.get(clientId);
    if (!c || typeof c.send !== 'function') return;
    try { c.send(event, payload); } catch {}
  }

  function closeDirWatcher(dirPath) {
    const entry = dirWatchers.get(dirPath);
    if (!entry) return;
    for (const t of entry.timers.values()) { try { clearTimeout(t); } catch {} }
    entry.timers.clear();
    try { entry.watcher.close(); } catch {}
    dirWatchers.delete(dirPath);
  }

  function scheduleNotify(dirPath, rawFilename) {
    const entry = dirWatchers.get(dirPath);
    if (!entry || disposed) return;
    const base = rawFilename ? path.basename(String(rawFilename)) : '';
    const key = base || '*';
    const prev = entry.timers.get(key);
    if (prev) clearTimeout(prev);

    const timer = setTimeout(async () => {
      entry.timers.delete(key);
      if (disposed || !dirWatchers.has(dirPath)) return;

      for (const hook of dirChangeHooks) {
        try { hook(dirPath, base || null); } catch {}
      }
      // Notify directory listeners
      for (const clientId of Array.from(entry.clients)) {
        const c = clients.get(clientId);
        if (!c) continue;
        if (c.dirs.has(dirPath)) {
          emitToClient(clientId, 'dir-changed', { dir: dirPath, path: dirPath, filename: base || null, at: Date.now() });
        }
        const watchedFiles = c.files.get(dirPath);
        if (watchedFiles && watchedFiles.size > 0) {
          const targets = base && watchedFiles.has(base) ? [base] : (!base ? Array.from(watchedFiles) : []);
          for (const fname of targets) {
            if (disposed || !dirWatchers.has(dirPath) || !clients.has(clientId)) break;
            const fullPath = path.join(dirPath, fname);
            try {
              const st = await statFn(fullPath);
              if (disposed || !dirWatchers.has(dirPath) || !clients.has(clientId)) break;
              emitToClient(clientId, 'file-changed', {
                path: fullPath,
                mtime: st.mtimeMs,
                size: st.size,
                exists: true,
              });
            } catch {
              if (disposed || !dirWatchers.has(dirPath) || !clients.has(clientId)) break;
              emitToClient(clientId, 'file-changed', {
                path: fullPath,
                mtime: 0,
                size: 0,
                exists: false,
              });
            }
          }
        }
      }
    }, DEBOUNCE_MS);
    if (timer.unref) timer.unref();
    entry.timers.set(key, timer);
  }

  function ensureDirWatcher(dirPath, clientId) {
    const existing = dirWatchers.get(dirPath);
    if (existing) {
      existing.clients.add(clientId);
      return true;
    }
    if (dirWatchers.size >= maxGlobal) return false;
    try {
      const watcher = watchFn(dirPath, { persistent: false }, (eventType, filename) => {
        scheduleNotify(dirPath, filename);
      });
      const entry = { watcher, clients: new Set([clientId]), timers: new Map() };
      watcher.on('error', () => {
        const affected = Array.from(entry.clients);
        closeDirWatcher(dirPath);
        for (const cid of affected) {
          const c = clients.get(cid);
          if (c && !c.fallback) {
            c.fallback = true;
            emitToClient(cid, 'fallback', { reason: 'watcher-error', dir: dirPath });
          }
        }
      });
      dirWatchers.set(dirPath, entry);
      return true;
    } catch {
      return false;
    }
  }

  function registerClient(clientId, send) {
    if (disposed) return false;
    clients.set(clientId, { send, dirs: new Set(), files: new Map(), fallback: false });
    return true;
  }

  function updateSubscription(clientId, { dir = null, files = [] } = {}) {
    const c = clients.get(clientId);
    if (!c || disposed) return { ok: false, fallback: true };

    const nextDirs = new Set();
    const nextFiles = new Map();
    const neededParentDirs = new Set();

    if (typeof dir === 'string' && dir) {
      const normDir = path.resolve(dir);
      nextDirs.add(normDir);
      neededParentDirs.add(normDir);
    }

    const fileList = Array.isArray(files) ? files.slice(0, maxPerClient) : [];
    for (const f of fileList) {
      if (typeof f !== 'string' || !f) continue;
      const normFile = path.resolve(f);
      const parent = path.dirname(normFile);
      const base = path.basename(normFile);
      if (!nextFiles.has(parent)) nextFiles.set(parent, new Set());
      nextFiles.get(parent).add(base);
      neededParentDirs.add(parent);
    }

    // Detach dirs no longer needed by this client
    const oldParents = new Set([...c.dirs, ...c.files.keys()]);
    for (const p of oldParents) {
      if (!neededParentDirs.has(p)) {
        const entry = dirWatchers.get(p);
        if (entry) {
          entry.clients.delete(clientId);
          if (entry.clients.size === 0) closeDirWatcher(p);
        }
      }
    }

    c.dirs = nextDirs;
    c.files = nextFiles;

    let hitLimitOrError = false;
    let attached = 0;
    for (const parent of neededParentDirs) {
      if (attached >= maxPerClient) { hitLimitOrError = true; break; }
      if (ensureDirWatcher(parent, clientId)) attached++;
      else hitLimitOrError = true;
    }

    c.fallback = hitLimitOrError;
    if (hitLimitOrError) {
      emitToClient(clientId, 'fallback', { reason: 'watcher-cap-or-error' });
    }
    return { ok: true, watchedDirs: attached, fallback: hitLimitOrError };
  }

  function unregisterClient(clientId) {
    const c = clients.get(clientId);
    if (!c) return;
    const watched = new Set([...c.dirs, ...c.files.keys()]);
    clients.delete(clientId);
    for (const dirPath of watched) {
      const entry = dirWatchers.get(dirPath);
      if (entry) {
        entry.clients.delete(clientId);
        if (entry.clients.size === 0) closeDirWatcher(dirPath);
      }
    }
  }

  function stats() {
    return { activeWatchers: dirWatchers.size, activeClients: clients.size, maxGlobal, maxPerClient };
  }

  function dispose() {
    if (disposed) return;
    disposed = true;
    for (const dirPath of Array.from(dirWatchers.keys())) closeDirWatcher(dirPath);
    clients.clear();
  }

  function onDirChange(fn) {
    if (typeof fn === 'function') dirChangeHooks.add(fn);
    return () => dirChangeHooks.delete(fn);
  }

  return {
    registerClient,
    updateSubscription,
    unregisterClient,
    onDirChange,
    stats,
    dispose,
  };
}

module.exports = { createFileWatcherService };
