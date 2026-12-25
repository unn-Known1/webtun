'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
function createPathAccess(options) {
  const { allowFullFs: ALLOW_FULL_FS } = options;
  const WORKSPACE_ROOT = (() => {
    const raw = path.resolve(options.workspaceRoot || os.homedir());
    try { return fs.realpathSync(raw); } catch { return raw; }
  })();
  function resolvePath(targetPath, opts) {
    const confine = !ALLOW_FULL_FS || !!(opts && opts.confine);
    if (Array.isArray(targetPath)) { const e = new Error('Invalid path: array not allowed'); e.status = 400; throw e; }
    if (targetPath == null) return WORKSPACE_ROOT;
    if (typeof targetPath !== 'string') { const e = new Error('Invalid path type'); e.status = 400; throw e; }
    if (targetPath.includes('\0')) { const e = new Error('Invalid path: null byte'); e.status = 400; throw e; }
    if (!targetPath || targetPath.trim() === '') return WORKSPACE_ROOT;
    const resolved = path.resolve(targetPath);
    if (confine && !pathContained(WORKSPACE_ROOT, resolved)) {
      const e = new Error('Access denied: path outside workspace'); e.status = 403; throw e;
    }
    return resolved;
  }

  // Resolve path and follow symlinks to their real location.
  // Used for write operations so files end up at the intended real path.
  function realPath(targetPath, opts) {
    const confine = !ALLOW_FULL_FS || !!(opts && opts.confine);
    if (Array.isArray(targetPath)) { const e = new Error('Invalid path: array not allowed'); e.status = 400; throw e; }
    if (targetPath == null) return WORKSPACE_ROOT;
    if (typeof targetPath !== 'string') { const e = new Error('Invalid path type'); e.status = 400; throw e; }
    if (targetPath.includes('\0')) { const e = new Error('Invalid path: null byte'); e.status = 400; throw e; }
    if (!targetPath || targetPath.trim() === '') return WORKSPACE_ROOT;
    const resolved = path.resolve(targetPath);
    let real = resolved;
    try { real = fs.realpathSync(resolved); } catch (e) {
      // A new destination can still have a symlinked ancestor. Resolve the
      // nearest existing parent instead of trusting a missing leaf lexically.
      if (e.code !== 'ENOENT') throw e;
      let parent = path.dirname(resolved);
      while (true) {
        try { real = path.join(fs.realpathSync(parent), path.relative(parent, resolved)); break; }
        catch (err) { if (err.code !== 'ENOENT' || parent === path.dirname(parent)) throw err; }
        parent = path.dirname(parent);
      }
    }
    if (confine && !pathContained(WORKSPACE_ROOT, real)) {
      const e = new Error('Access denied: path outside workspace (symlink)'); e.status = 403; throw e;
    }
    return real;
  }

  const REALPATH_TTL_MS = 2000;
  const _rpCache = new Map();
  function invalidateRealPathCache() { _rpCache.clear(); }

  async function _cachedRealpath(p) {
    const now = Date.now();
    const hit = _rpCache.get(p);
    if (hit && now - hit.at < REALPATH_TTL_MS) return hit.real;
    const real = await fs.promises.realpath(p);
    if (_rpCache.size > 512) {
      const first = _rpCache.keys().next().value;
      if (first !== undefined) _rpCache.delete(first);
    }
    _rpCache.set(p, { real, at: now });
    return real;
  }

  // Async non-blocking variant of realPath for high-throughput file/git routes.
  async function realPathAsync(targetPath, opts) {
    const confine = !ALLOW_FULL_FS || !!(opts && opts.confine);
    if (Array.isArray(targetPath)) { const e = new Error('Invalid path: array not allowed'); e.status = 400; throw e; }
    if (targetPath == null) return WORKSPACE_ROOT;
    if (typeof targetPath !== 'string') { const e = new Error('Invalid path type'); e.status = 400; throw e; }
    if (targetPath.includes('\0')) { const e = new Error('Invalid path: null byte'); e.status = 400; throw e; }
    if (!targetPath || targetPath.trim() === '') return WORKSPACE_ROOT;
    const resolved = path.resolve(targetPath);
    let real = resolved;
    try {
      real = await _cachedRealpath(resolved);
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      let parent = path.dirname(resolved);
      while (true) {
        try { real = path.join(await _cachedRealpath(parent), path.relative(parent, resolved)); break; }
        catch (err) { if (err.code !== 'ENOENT' || parent === path.dirname(parent)) throw err; }
        parent = path.dirname(parent);
      }
    }
    if (confine && !pathContained(WORKSPACE_ROOT, real)) {
      const e = new Error('Access denied: path outside workspace (symlink)'); e.status = 403; throw e;
    }
    return real;
  }

  // Case-aware path containment (Windows paths are case-insensitive).
  function pathContained(parent, child) {
    let p = path.resolve(parent);
    let c = path.resolve(child);
    if (os.platform() === 'win32') {
      p = p.replace(/\\/g, '/').toLowerCase();
      c = c.replace(/\\/g, '/').toLowerCase();
      if (!p.endsWith('/')) p += '/';
      return c === p.slice(0, -1) || c.startsWith(p);
    }
    return c === p || c.startsWith(p + path.sep);
  }


  return { resolvePath, realPath, realPathAsync, invalidateRealPathCache, pathContained };
}

module.exports = { createPathAccess };
