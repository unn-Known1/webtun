'use strict';

const fs = require('fs');
const fsPromises = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const multer = require('multer');
const { execFile, execFileSync } = require('child_process');
const { ZipStoreWriter } = require('../zip-store');
const { ZipArchiveReader, safeZipEntryName } = require('../zip-read');
const { mimeLookup, BINARY_EXTS } = require('./file-types');
const { sendErr, errText, safeErr } = require('./errors');
const { mergeDirs, copyPathFast, downloadRange, COPY_FICLONE } = require('./file-operations');
function registerFileRoutes(options) {
  const { app, checkPin, rateLimiter, paths, auth, dataDir, workspaceRoot: WORKSPACE_ROOT, allowFullFs: ALLOW_FULL_FS, fileWatcher } = options;
  const readLimiter = options.readRateLimiter || rateLimiter;
  const writeLimiter = options.writeRateLimiter || rateLimiter;
  const searchLimiter = options.searchRateLimiter || rateLimiter;
  const { resolvePath, realPath, pathContained } = paths;
  const realPathAsync = typeof paths.realPathAsync === 'function' ? paths.realPathAsync : (p, o) => Promise.resolve(realPath(p, o));
  const invalidateRealPathCache = typeof paths.invalidateRealPathCache === 'function' ? paths.invalidateRealPathCache : () => {};
  const { mintPreviewFileToken, getPreviewFileToken } = auth;
  const requireRole = typeof options.requireRole === 'function'
    ? options.requireRole
    : (typeof auth.requireRole === 'function' ? auth.requireRole : () => (_req, _res, next) => next());
  const isViewerReq = typeof options.isViewerReq === 'function'
    ? options.isViewerReq
    : (typeof auth.isViewerReq === 'function' ? auth.isViewerReq : () => false);
  const requireWrite = requireRole('operator', 'admin');
  const TRASH_DIR = dataDir ? path.join(dataDir, 'trash') : (process.env.WEBTUN_TRASH_DIR || path.join(os.tmpdir(), 'webtun-trash'));
  const reqPathOpts = req => (isViewerReq(req) ? { confine: true } : undefined);

  // ── Directory LRU Cache (validated by dir mtimeMs/ctimeMs + mutations + watcher) ──
  const DIR_CACHE_MAX = 128;
  const _dirCache = new Map();
  function etagMatches(headerVal, etag) {
    if (!headerVal || !etag) return false;
    const target = String(etag).trim().replace(/^W\//i, '');
    return String(headerVal).split(',').some(part => {
      const p = part.trim();
      return p === '*' || p.replace(/^W\//i, '') === target;
    });
  }
  function invalidateDirCache(targetPath) {
    if (!targetPath) { _dirCache.clear(); invalidateRealPathCache(); return; }
    const norm = path.resolve(targetPath);
    _dirCache.delete(norm);
    _dirCache.delete(path.dirname(norm));
    invalidateRealPathCache();
  }
  if (fileWatcher && typeof fileWatcher.onDirChange === 'function') {
    fileWatcher.onDirChange(dirPath => { _dirCache.delete(path.resolve(dirPath)); });
  }

  // Reusable fast name comparator (avoids expensive per-comparison localeCompare lookup).
  const _nameCollator = typeof Intl !== 'undefined' && Intl.Collator
    ? new Intl.Collator(undefined, { sensitivity: 'base', numeric: false })
    : null;
  function compareFileEntries(a, b) {
    if (a.isDir !== b.isDir) return a.isDir ? -1 : 1;
    if (_nameCollator) return _nameCollator.compare(a.name, b.name);
    return a.name < b.name ? -1 : (a.name > b.name ? 1 : 0);
  }

  // Bounded-concurrency async map helper (sliding pool, no chunk micro-barriers).
  async function mapConcurrent(items, limit, worker) {
    const results = new Array(items.length);
    if (!items.length) return results;
    let nextIdx = 0;
    const n = Math.min(limit, items.length);
    const runners = [];
    for (let i = 0; i < n; i++) {
      runners.push((async () => {
        while (nextIdx < items.length) {
          const idx = nextIdx++;
          results[idx] = await worker(items[idx], idx);
        }
      })());
    }
    await Promise.all(runners);
    return results;
  }

  // ── File API ──────────────────────────────────────────────────────────

  async function renameWithFallback(src, dst) {
    // Case-only rename (sample.txt → Sample.txt) on case-insensitive filesystems
    // can no-op or error when resolved through the same directory entry: bounce
    // through a temporary name so the new casing always lands.
    if (src !== dst && src.toLowerCase() === dst.toLowerCase()) {
      const tmp = dst + '.webtun-case-' + crypto.randomBytes(4).toString('hex');
      await fsPromises.rename(src, tmp);
      try {
        await fsPromises.rename(tmp, dst);
      } catch (e) {
        try { await fsPromises.rename(tmp, src); } catch {}
        throw e;
      }
      return;
    }
    try {
      await fsPromises.rename(src, dst);
    } catch (e) {
      if (e.code === 'EXDEV') {
        await copyPathFast(src, dst);
        await fsPromises.rm(src, { recursive: true, force: true });
      } else {
        throw e;
      }
    }
  }

  async function dirSize(dir, maxDepth = 10, confine = false) {
    const strictConfine = !ALLOW_FULL_FS || !!confine;
    // Called on a plain file too: report it directly instead of walking into a
    // readdir() that can only fail (used to answer 0).
    const rootStat = await fsPromises.lstat(dir).catch(() => null);
    if (rootStat && !rootStat.isDirectory()) return rootStat.isFile() ? rootStat.size : 0;
    let total = 0;
    let entryCount = 0;
    const sizeErrors = []; // hard failures are re-thrown once the walk drains
    const MAX_ENTRIES = 50000;
    const visited = new Set();
    const CONCURRENCY = 8; // ONE global budget — was 32 per directory level (×N^depth)
    const stack = [[dir, 0]];
    const pending = new Set();
    while (stack.length || pending.size) {
      while (stack.length && pending.size < CONCURRENCY) {
        const [d, depth] = stack.pop();
        if (depth > maxDepth) continue;
        const task = (async () => {
          let real;
          // realpathSync() blocked the event loop once per directory; this is
          // called by size/zip/download on possibly huge trees.
          try { real = await fsPromises.realpath(d); } catch { real = path.resolve(d); }
          if (visited.has(real)) return;
          visited.add(real);
          let entries;
          try { entries = await fsPromises.readdir(d, { withFileTypes: true }); } catch { return; }
          entryCount += entries.length;
          if (entryCount > MAX_ENTRIES) {
            const e = new Error('Directory has too many entries (max ' + MAX_ENTRIES + ')');
            e.status = 413;
            throw e;
          }
          for (const e of entries) {
            const full = path.join(d, e.name);
            if (e.isSymbolicLink() || e.isDirectory()) {
              // Symlinked directories stay navigable when the whole filesystem is
              // exposed (the documented default). Cycles terminate because every
              // directory is resolved to its realpath and recorded in `visited`
              // above. Under the sandbox (ALLOW_FULL_FS=false) links are skipped,
              // and symlinked *files* are never counted in either mode — a link
              // would report someone else's bytes as the user's own.
              if (e.isSymbolicLink()) {
                if (strictConfine) continue;
                let tgt; try { tgt = await fsPromises.stat(full); } catch { continue; }
                if (!tgt.isDirectory()) continue;
              }
              stack.push([full, depth + 1]);
              continue;
            }
            if (!e.isFile()) continue;
            try {
              const lst = await fsPromises.lstat(full);
              if (lst.isFile()) total += lst.size;
            } catch {}
          }
        })().catch(err => { sizeErrors.push(err); });
        pending.add(task);
        task.then(() => pending.delete(task));
      }
      if (pending.size) await Promise.race([...pending]);
    }
    if (sizeErrors.length) throw sizeErrors[0];
    return total;
  }

  const ZIP_MAX_TOTAL = 1 * 1024 * 1024 * 1024;
  const ZIP_MAX_ENTRIES = 50000;

  // Walk the requested roots ourselves instead of handing directories to a zip
  // library's recursive helper: the previous version stat'ed twice (lstatSync
  // then statSync) around an async dirSize() — a TOCTOU window where the checked
  // size was not the size sent. Here every entry is lstat'ed once, links are
  // skipped outright, and the running total is the authoritative cap.
  async function collectZipEntries(roots) {
    const items = [];
    let totalBytes = 0;
    const addFile = (full, name, size) => {
      totalBytes += size;
      if (totalBytes > ZIP_MAX_TOTAL) {
        const e = new Error('Total size exceeds 1GB'); e.status = 413; throw e;
      }
      if (items.length >= ZIP_MAX_ENTRIES) {
        const e = new Error('Too many entries (max ' + ZIP_MAX_ENTRIES + ')'); e.status = 413; throw e;
      }
      items.push({ type: 'file', path: full, name });
    };
    for (const root of roots) {
      let lst;
      try { lst = await fsPromises.lstat(root.fullPath); }
      catch (e) { const err = new Error('Cannot read ' + path.basename(root.fullPath)); err.status = e.code === 'ENOENT' ? 404 : 500; err.code = e.code; throw err; }
      if (lst.isSymbolicLink()) continue; // never archive through a link
      if (!ALLOW_FULL_FS && !pathContained(WORKSPACE_ROOT, root.fullPath)) {
        const e = new Error('Access denied: entry outside workspace'); e.status = 403; throw e;
      }
      if (lst.isFile()) { addFile(root.fullPath, root.nameInZip, lst.size); continue; }
      if (!lst.isDirectory()) continue;
      items.push({ type: 'dir', name: root.nameInZip });
      const stack = [[root.fullPath, root.nameInZip]];
      while (stack.length) {
        const [d, rel] = stack.pop();
        let entries;
        try { entries = await fsPromises.readdir(d, { withFileTypes: true }); } catch { continue; }
        const fileEnts = [];
        for (const ent of entries) {
          if (ent.isSymbolicLink()) continue;
          const full = path.join(d, ent.name);
          const name = rel ? rel + '/' + ent.name : ent.name;
          if (ent.isDirectory()) {
            if (items.length >= ZIP_MAX_ENTRIES) {
              const e = new Error('Too many entries (max ' + ZIP_MAX_ENTRIES + ')'); e.status = 413; throw e;
            }
            items.push({ type: 'dir', name });
            stack.push([full, name]);
          } else if (ent.isFile()) {
            fileEnts.push({ full, name });
          }
        }
        if (fileEnts.length) {
          const stats = await mapConcurrent(fileEnts, 16, async f => {
            try { return { f, st: await fsPromises.lstat(f.full) }; } catch { return null; }
          });
          for (const rec of stats) {
            if (rec && rec.st && rec.st.isFile()) addFile(rec.f.full, rec.f.name, rec.st.size);
          }
        }
      }
    }
    return items;
  }

  // Stream collected entries through the STORE writer (no compression —
  // downloads stay universally readable and dependency-free).
  async function writeItemsToZip(writer, items) {
    await writer.writeAll(items);
  }

  async function createZipArchive(entries, zipPath) {
    // Ensure destination inside workspace
    if (!ALLOW_FULL_FS && !pathContained(WORKSPACE_ROOT, zipPath)) {
      const e = new Error('Access denied: zip destination outside workspace'); e.status = 403; throw e;
    }
    // Collected before the stream opens, so a rejected archive never leaves a
    // truncated .zip behind.
    const items = await collectZipEntries(entries);
    const output = fs.createWriteStream(zipPath);
    const writer = new ZipStoreWriter(output, { maxTotal: ZIP_MAX_TOTAL });
    await new Promise((resolve, reject) => {
      let settled = false;
      const fail = err => {
        if (settled) return;
        settled = true;
        try { output.destroy(); } catch {}
        try { fs.unlinkSync(zipPath); } catch {}
        reject(err);
      };
      output.on('close', () => { if (!settled) { settled = true; resolve(); } });
      output.on('error', fail);
      writeItemsToZip(writer, items).then(() => { try { output.end(); } catch (e) { fail(e); } }, fail);
    });
    return zipPath;
  }

  function streamZipDirectory(dirPath, res, preCollectedItems) {
    const writer = new ZipStoreWriter(res, { maxTotal: ZIP_MAX_TOTAL });
    // Returned immediately (not a promise) so the caller can still abort it on
    // client disconnect; the walk itself is async and link-free.
    (async () => {
      try {
        const items = preCollectedItems || await collectZipEntries([{ fullPath: dirPath, nameInZip: path.basename(dirPath) }]);
        if (res.writableEnded || writer.aborted) return;
        await writeItemsToZip(writer, items);
        if (!res.writableEnded) { try { res.end(); } catch {} }
      } catch (e) {
        if (e && e.aborted) { try { res.end(); } catch {} return; }
        const r = safeErr(e);
        if (res.headersSent) { try { res.end(); } catch {} }
        else { try { res.status(r.status).json(r.body); } catch {} }
      }
    })();
    return writer;
  }

  function extractZip(zipPath, destDir) {
    return (async () => {
      // Validate zip magic (PK header) asynchronously before extraction
      const fh = await fsPromises.open(zipPath, 'r');
      try {
        const buf = Buffer.alloc(4);
        const { bytesRead } = await fh.read(buf, 0, 4, 0);
        if (bytesRead < 4 || !(buf[0] === 0x50 && buf[1] === 0x4B && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07) && (buf[3] === 0x04 || buf[3] === 0x06 || buf[3] === 0x08))) {
          throw Object.assign(new Error('Not a zip file (bad magic)'), { status: 400 });
        }
      } finally {
        try { await fh.close(); } catch {}
      }
      const MAX_ENTRIES = ZIP_MAX_ENTRIES;
      const MAX_TOTAL = 1 * 1024 * 1024 * 1024;
      let reader;
      try {
        reader = await ZipArchiveReader.open(zipPath, { maxEntries: MAX_ENTRIES });
      } catch (e) {
        throw mapZipOpenError(e);
      }
      let totalUncompressed = 0; // from archive metadata (attacker-controlled hint)
      const dirTargets = new Set();
      const fileTasks = [];
      for (const entry of reader.entries) {
        totalUncompressed += entry.uncompressedSize;
        if (totalUncompressed > MAX_TOTAL) {
          const e = new Error('Uncompressed size exceeds 1GB'); e.status = 413; throw e;
        }
        let entryPath;
        try {
          entryPath = safeZipEntryName(entry.fileName);
        } catch (e) {
          throw mapZipOpenError(e);
        }
        const target = path.join(destDir, entryPath);
        if (!pathContained(destDir, target)) {
          throw new Error('Zip entry escapes destination directory');
        }
        const isDirEntry = String(entry.fileName || '').endsWith('/') || String(entry.fileName || '').endsWith('\\');
        if (isDirEntry) {
          dirTargets.add(target);
        } else {
          dirTargets.add(path.dirname(target));
          fileTasks.push({ entry, target });
        }
      }
      // Create all unique destination directories upfront with bounded parallelism.
      await mapConcurrent(Array.from(dirTargets), 16, async d => {
        try { await fsPromises.mkdir(d, { recursive: true }); }
        catch (e) { if (e.code !== 'EEXIST') throw e; }
      });

      let liveTotal = 0; // bytes actually decompressed — the authoritative cap
      let failedErr = null;
      await mapConcurrent(fileTasks, 8, async ({ entry, target }) => {
        if (failedErr) return;
        let readStream;
        try {
          readStream = await reader.openEntryStream(entry);
        } catch (e) {
          const mapped = mapZipOpenError(e);
          if (!failedErr) failedErr = mapped;
          throw mapped;
        }
        await new Promise((resolve, reject) => {
          const writeStream = fs.createWriteStream(target);
          let aborted = false;
          readStream.on('data', chunk => {
            // Count REAL decompressed bytes: entry.uncompressedSize comes from
            // the archive header, so a lying header (the classic zip-bomb)
            // sailed past the cap above while the disk filled anyway.
            liveTotal += chunk.length;
            if (liveTotal > MAX_TOTAL || failedErr) {
              aborted = true;
              try { readStream.destroy(); } catch {}
              const e = failedErr || Object.assign(new Error('Uncompressed size exceeds 1GB'), { status: 413 });
              if (!failedErr) failedErr = e;
              const cleanup = () => { fsPromises.unlink(target).catch(() => {}); reject(e); };
              if (writeStream.closed) cleanup();
              else { writeStream.once('close', cleanup); try { writeStream.destroy(); } catch { cleanup(); } }
            }
          });
          readStream.on('error', (e) => { if (!aborted) { aborted = true; if (!failedErr) failedErr = e; try { writeStream.destroy(); } catch {} fsPromises.unlink(target).catch(() => {}); reject(e); } });
          writeStream.on('error', (e) => { if (!aborted) { aborted = true; if (!failedErr) failedErr = e; reject(e); } });
          writeStream.on('close', () => { if (!aborted) resolve(); });
          readStream.pipe(writeStream);
        });
      });
      if (failedErr) throw failedErr;
    })();
  }

  // Reader errors carry short codes; map the user-facing ones to the same
  // messages (and HTTP statuses) the yauzl path produced. Anything else keeps
  // its message and surfaces as a 500 via safeErr, as before.
  function mapZipOpenError(e) {
    if (e && e.code === 'ENTRY_LIMIT') return Object.assign(new Error('Too many entries in zip (max ' + ZIP_MAX_ENTRIES + ')'), { status: 413 });
    if (e && e.code === 'ENCRYPTED') return Object.assign(new Error('Encrypted zips are not supported'), { status: 400 });
    if (e && e.code === 'BAD_METHOD') return Object.assign(new Error('Unsupported compression method in zip'), { status: 400 });
    if (e && e.code === 'UNSAFE_NAME') return Object.assign(new Error('Invalid zip entry name'), { status: 400 });
    return e;
  }

  async function safeStat(p) {
    try { return await fsPromises.stat(p); } catch { return null; }
  }

  const SEARCH_IGNORE_DIRS = new Set([
    'node_modules', '.git', '.venv', 'venv', '.next', '.nuxt',
    'dist', 'build', '.cargo', '__pycache__', '.turbo', '.cache'
  ]);

  async function asyncSafeWalk(rootDir, _depth, maxDepth, q, results, maxResults, _seen, confine = false) {
    const strictConfine = !ALLOW_FULL_FS || !!confine;
    const seen = _seen || new Set();
    const queue = [[rootDir, _depth]];
    const CONCURRENCY = 12;
    let active = 0;

    await new Promise(resolve => {
      const pump = () => {
        while (active < CONCURRENCY && queue.length > 0 && results.length < maxResults) {
          const [currentDir, depth] = queue.shift();
          if (depth > maxDepth) continue;
          active++;
          (async () => {
            try {
              const rp = await fsPromises.realpath(currentDir).catch(() => path.resolve(currentDir));
              if (strictConfine && !pathContained(WORKSPACE_ROOT, rp)) return;
              if (seen.has(rp)) return;
              seen.add(rp);
              const low = String(rp).toLowerCase();
              if (low === '/proc' || low === '/sys' || low === '/dev' ||
                  low.startsWith('/proc/') || low.startsWith('/sys/') || low.startsWith('/dev/')) return;
            } catch {}
            let entries;
            try { entries = await fsPromises.readdir(currentDir, { withFileTypes: true }); } catch { return; }

            for (const e of entries) {
              if (results.length >= maxResults) break;
              const full = path.join(currentDir, e.name);
              const isSym = e.isSymbolicLink();
              if (strictConfine && !pathContained(WORKSPACE_ROOT, full)) continue;
              if (strictConfine && isSym) {
                try {
                  const targetReal = await fsPromises.realpath(full);
                  if (!pathContained(WORKSPACE_ROOT, targetReal)) continue;
                } catch { continue; }
              }
              if (e.name.toLowerCase().includes(q)) {
                let isDir = e.isDirectory();
                if (isSym) {
                  try { const st = await fsPromises.lstat(full); isDir = st.isDirectory(); } catch { continue; }
                }
                if (results.length < maxResults) {
                  results.push({ path: full, name: e.name, isDir, dir: currentDir });
                }
              }
              if (!isSym && e.isDirectory() && depth < maxDepth && !SEARCH_IGNORE_DIRS.has(e.name.toLowerCase())) {
                queue.push([full, depth + 1]);
              }
            }
          })().finally(() => {
            active--;
            if (results.length >= maxResults || (active === 0 && queue.length === 0)) resolve();
            else pump();
          });
        }
        if (active === 0 && (queue.length === 0 || results.length >= maxResults)) resolve();
      };
      pump();
    });
  }

  app.get('/api/files', readLimiter, checkPin, async (req, res) => {
    try {
      const confined = isViewerReq(req);
      const dir = resolvePath(req.query.path || WORKSPACE_ROOT, confined ? { confine: true } : undefined);

      // Windows: at a drive root (e.g. C:\), list all available drives.
      // Skipped under a workspace sandbox: enumerating host drives leaks
      // host topology to a confined client, so just list the workspace.
      if (os.platform() === 'win32' && ALLOW_FULL_FS && !confined) {
        const parsed = path.parse(dir);
        if (dir === parsed.root || dir === '\\') {
          const driveLetters = [];
          for (let i = 65; i <= 90; i++) driveLetters.push(String.fromCharCode(i));
          const driveResults = await Promise.all(driveLetters.map(async (letter) => {
            const drive = letter + ':\\';
            try { await fsPromises.access(drive); } catch { return null; }
            return { name: letter + ':', path: drive, isDir: true, isSymlink: false, size: 0, modified: null, ext: '' };
          }));
          const files = driveResults.filter(Boolean);
          if (dir !== '\\') {
            try {
              const entries = await fsPromises.readdir(dir, { withFileTypes: true });
              const mapped = await mapConcurrent(entries, 32, async e => {
                const full = path.join(dir, e.name);
                const isSymlink = e.isSymbolicLink();
                if (!isSymlink && e.isDirectory()) {
                  return { name: e.name, path: full, isDir: true, isSymlink: false, size: 0, modified: null, ext: path.extname(e.name).toLowerCase() };
                }
                const st = isSymlink ? await safeStat(full) : await fsPromises.lstat(full).catch(() => null);
                return {
                  name: e.name, path: full, isDir: st ? st.isDirectory() : e.isDirectory(),
                  isSymlink, size: st ? st.size : 0,
                  modified: st ? st.mtime : null, ext: path.extname(e.name).toLowerCase()
                };
              });
              files.push(...mapped);
            } catch {}
          }
          files.sort(compareFileEntries);
          return res.json({ path: dir, parent: null, files });
        }
      }

      // Fast LRU cache check validated by directory mtimeMs + ctimeMs (~0.05ms)
      const dirStat = await fsPromises.stat(dir);
      const cacheKey = confined ? ('c:' + dir) : dir;
      const dirSig = `${Math.floor(dirStat.mtimeMs)}-${Math.floor(dirStat.ctimeMs)}-${dirStat.size}`;
      const cached = _dirCache.get(cacheKey);
      if (cached && cached.sig === dirSig) {
        // Refresh LRU position
        _dirCache.delete(cacheKey);
        _dirCache.set(cacheKey, cached);
        res.setHeader('ETag', cached.etag);
        if (etagMatches(req.headers['if-none-match'], cached.etag)) return res.status(304).end();
        return res.json(cached.payload);
      }

      const entries = await fsPromises.readdir(dir, { withFileTypes: true });
      // Sliding concurrency pool (no fixed-batch barriers); use lstat for non-symlinks
      const files = await mapConcurrent(entries, 48, async e => {
        const full = path.join(dir, e.name);
        const isSymlink = e.isSymbolicLink();
        if (!isSymlink && e.isDirectory()) {
          return {
            name: e.name, path: full, isDir: true, isSymlink: false, size: 0,
            modified: null, ext: path.extname(e.name).toLowerCase()
          };
        }
        const st = isSymlink ? await safeStat(full) : await fsPromises.lstat(full).catch(() => null);
        const isDir = st ? st.isDirectory() : e.isDirectory();
        return {
          name: e.name,
          path: full,
          isDir,
          isSymlink,
          size: st ? st.size : 0,
          modified: st ? st.mtime : null,
          ext: path.extname(e.name).toLowerCase()
        };
      });
      files.sort(compareFileEntries);
      let parent = path.dirname(dir);
      if (parent === dir) parent = null;
      else if ((!ALLOW_FULL_FS || confined) && !pathContained(WORKSPACE_ROOT, parent)) parent = null;
      const payload = { path: dir, parent, files };
      const etag = `"d-${dirSig}-${files.length}"`;
      if (_dirCache.size >= DIR_CACHE_MAX) {
        const oldest = _dirCache.keys().next().value;
        if (oldest !== undefined) _dirCache.delete(oldest);
      }
      _dirCache.set(cacheKey, { sig: dirSig, etag, payload });
      res.setHeader('ETag', etag);
      if (etagMatches(req.headers['if-none-match'], etag)) return res.status(304).end();
      res.json(payload);
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/files/rename', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!req.body.oldPath || !req.body.newName) {
        console.warn('POST /api/files/rename 400 — body requires { oldPath, newName }. Example: { "oldPath": "/home/user/file.txt", "newName": "renamed.txt" }');
        return res.status(400).json({ error: 'oldPath and newName are required', usage: 'POST JSON { "oldPath": "<path>", "newName": "<name>" }' });
      }
      const newName = req.body.newName;
      if (typeof newName !== 'string' || !newName.trim() || newName === '.' || newName.length > 255 || newName.includes('/') || newName.includes('\\') || newName.includes('..')) {
        return res.status(400).json({ error: 'Invalid newName: must not contain / \\ .. , be empty, "." or >255 chars' });
      }
      // also reject if newName contains null byte
      if (newName.includes('\0')) return res.status(400).json({ error: 'Invalid newName: null byte' });
      const oldPath = await realPathAsync(req.body.oldPath);
      const newPath = await realPathAsync(path.join(path.dirname(oldPath), newName));
      if (oldPath !== newPath && !(os.platform() === 'win32' && oldPath.toLowerCase() === newPath.toLowerCase())) {
        if (await fsPromises.lstat(newPath).then(() => true, e => { if (e.code === 'ENOENT') return false; throw e; })) {
          return res.status(409).json({ error: 'A file or folder with this name already exists; choose another name' });
        }
      }
      await renameWithFallback(oldPath, newPath);
      invalidateDirCache(oldPath);
      invalidateDirCache(newPath);
      res.json({ success: true, newPath });
    } catch (e) {
      sendErr(res, e);
    }
  });

  async function resolveCopyMove(src, dst, conflict, isMove, preResolved = false) {
    // Every caller (single, batch, clipboard) shares these destructive-operation
    // invariants. Resolve ancestors even when the destination doesn't exist.
    if (!preResolved) {
      [src, dst] = await Promise.all([realPathAsync(src), realPathAsync(dst)]);
    }
    if (pathContained(src, dst)) {
      const e = new Error(src === dst ? 'source and destination are same' : 'destination inside source');
      e.status = 400; throw e;
    }
    if (pathContained(dst, src)) {
      const e = new Error('destination contains source');
      e.status = 400; throw e;
    }
    const VALID_CONFLICTS = ['replace', 'skip', 'keep_both', 'merge', 'cancel'];
    // Stat destination and source concurrently instead of sequentially.
    const [dstStat, srcStat] = await Promise.all([
      fsPromises.stat(dst).catch(() => null),
      fsPromises.stat(src).catch(err => { return { _err: err }; }),
    ]);
    const dstExists = !!dstStat;
    const dstIsDir = dstExists && dstStat.isDirectory();

    if (dstExists && !VALID_CONFLICTS.includes(conflict)) {
      return { success: false, conflict: true, isDir: dstIsDir, name: path.basename(dst) };
    }

    if (conflict === 'cancel') return { success: false, error: 'Cancelled' };
    if (conflict === 'skip' && dstExists) return { success: true, skipped: true };

    if (srcStat && srcStat._err) throw srcStat._err;

    if (conflict === 'keep_both' && dstExists) {
      const ext = path.extname(dst);
      const base = path.basename(dst, ext);
      const dir = path.dirname(dst);
      let counter = 1;
      let placed = false;
      let dirEntries = null;
      try { dirEntries = new Set(await fsPromises.readdir(dir)); } catch {}
      while (counter <= 1000) {
        const suffix = counter === 1 ? ' (copy)' : ` (copy ${counter})`;
        const candName = base + suffix + ext;
        if (dirEntries) {
          if (!dirEntries.has(candName)) {
            try { await fsPromises.access(path.join(dir, candName)); counter++; }
            catch {
              dst = path.join(dir, candName);
              placed = true;
              break;
            }
          } else counter++;
        } else {
          dst = path.join(dir, candName);
          try { await fsPromises.access(dst); counter++; } catch { placed = true; break; }
        }
      }
      if (!placed) return { success: false, conflict: true, isDir: dstIsDir, name: path.basename(dst), error: 'too many copies (max 1000) — choose another name' };
    }

    const isDir = srcStat.isDirectory();

    if (dstExists && conflict === 'replace') {
      if (dstIsDir) await fsPromises.rm(dst, { recursive: true, force: true });
      else await fsPromises.unlink(dst);
    }

    if (isMove) {
      if (dstExists && conflict === 'merge' && isDir && dstIsDir) {
        await mergeDirs(src, dst);
        await fsPromises.rm(src, { recursive: true, force: true });
      } else {
        await renameWithFallback(src, dst);
      }
    } else {
      if (isDir) {
        if (dstExists && conflict === 'merge' && dstIsDir) {
          await mergeDirs(src, dst);
        } else {
          await copyPathFast(src, dst);
        }
      } else {
        await fsPromises.copyFile(src, dst, COPY_FICLONE);
      }
    }
    invalidateDirCache(dst);
    if (isMove) invalidateDirCache(src);
    return { success: true, destination: dst };
  }

  async function handleCopyMove(req, res, isMove) {
    try {
      if (!req.body.source || !req.body.destination) {
        return res.status(400).json({ error: 'source and destination are required', usage: 'POST JSON { "source": "<src>", "destination": "<dst>", "conflict": "replace|skip|keep_both|merge|cancel" }' });
      }
      const [src, dst] = await Promise.all([
        realPathAsync(req.body.source),
        realPathAsync(req.body.destination),
      ]);
      if (src === dst) return res.status(400).json({ error: 'source and destination are same' });
      if (pathContained(src, dst)) return res.status(400).json({ error: 'destination inside source' });
      const result = await resolveCopyMove(src, dst, req.body.conflict || '', isMove, true);
      res.json(result);
    } catch (e) {
      sendErr(res, e);
    }
  }

  app.post('/api/files/copy', writeLimiter, checkPin, requireWrite, (req, res) => handleCopyMove(req, res, false));
  app.post('/api/files/move', writeLimiter, checkPin, requireWrite, (req, res) => handleCopyMove(req, res, true));

  // Never delete filesystem roots or the workspace root itself (one bad call
  // must not wipe the host). Shared by single + batch delete.
  function isDeletablePath(p) {
    try {
      const abs = path.resolve(p);
      if (path.parse(abs).root === abs) return false;
      if (abs === path.resolve(WORKSPACE_ROOT)) return false;
      return true;
    } catch { return false; }
  }

  // Delete without following the final path component: lstat (never stat, never
  // realpath) so a symlink is unlinked itself.
  // ── Trash: deletes stage into DATA_DIR/trash for 7 days instead of erasing ──
  const TRASH_TTL_MS = 7 * 24 * 60 * 60 * 1000;
  let _trashLastSweep = 0;
  async function sweepTrash() {
    let names;
    try { names = await fsPromises.readdir(TRASH_DIR); } catch { return; }
    const cutoff = Date.now() - TRASH_TTL_MS;
    for (const name of names) {
      if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name)) continue;
      const entryDir = path.join(TRASH_DIR, name);
      try {
        const m = JSON.parse(await fsPromises.readFile(path.join(entryDir, 'manifest.json'), 'utf8'));
        if (m && m.deletedAt && m.deletedAt < cutoff) await fsPromises.rm(entryDir, { recursive: true, force: true });
      } catch {}
    }
  }
  async function moveToTrash(p) {
    await fsPromises.mkdir(TRASH_DIR, { recursive: true });
    const lst = await fsPromises.lstat(p);
    const id = crypto.randomUUID();
    const entryDir = path.join(TRASH_DIR, id);
    const payload = path.join(entryDir, 'payload');
    await fsPromises.mkdir(entryDir);
    const manifest = { id, originalPath: p, name: path.basename(p), isDirectory: lst.isDirectory(), isSymlink: lst.isSymbolicLink(), deletedAt: Date.now() };
    await fsPromises.writeFile(path.join(entryDir, 'manifest.json'), JSON.stringify(manifest, null, 2));
    try {
      await fsPromises.rename(p, payload);
    } catch (e) {
      if (e.code !== 'EXDEV') { try { await fsPromises.rm(entryDir, { recursive: true, force: true }); } catch {} throw e; }
      await fsPromises.cp(p, payload, { recursive: true, verbatimSymlinks: true });
      await removePathSafe(p);
    }
    invalidateDirCache(p);
    if (Date.now() - _trashLastSweep > 60000) { _trashLastSweep = Date.now(); sweepTrash().catch(() => {}); }
    return manifest;
  }
  async function readTrashEntry(id) {
    if (!id || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(String(id))) return null;
    const entryDir = path.join(TRASH_DIR, id);
    if (!pathContained(TRASH_DIR, entryDir)) return null;
    try {
      const m = JSON.parse(await fsPromises.readFile(path.join(entryDir, 'manifest.json'), 'utf8'));
      await fsPromises.lstat(path.join(entryDir, 'payload'));
      return m;
    } catch { return null; }
  }
  async function removePathSafe(p) {
    const lst = await fsPromises.lstat(p);
    if (lst.isSymbolicLink() || !lst.isDirectory()) await fsPromises.unlink(p);
    else await fsPromises.rm(p, { recursive: true, force: true });
    invalidateDirCache(p);
  }
  app.delete('/api/files', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!req.query.path) {
        console.warn('DELETE /api/files 400 — query param ?path= is required. Example: DELETE /api/files?path=/home/user/file.txt');
        return res.status(400).json({ error: 'path is required', usage: 'DELETE /api/files?path=<path>' });
      }
      const p = resolvePath(req.query.path);
      if (!isDeletablePath(p)) {
        return res.status(400).json({ error: 'Refusing to delete this path' });
      }
      const trashed = await moveToTrash(p);
      res.json({ success: true, trashed: true, trashId: trashed.id });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/files/mkdir', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!req.body.path) {
        console.warn('POST /api/files/mkdir 400 — body requires { path }. Example: { "path": "/home/user/newfolder" }');
        return res.status(400).json({ error: 'path is required', usage: 'POST JSON { "path": "<dir>" }' });
      }
      const p = await realPathAsync(req.body.path, reqPathOpts(req));
      await fsPromises.mkdir(p, { recursive: true });
      invalidateDirCache(p);
      res.json({ success: true, entry: { name: path.basename(p), path: p, isDir: true, isSymlink: false, size: 0, modified: null, ext: '' } });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/files/touch', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!req.body.path) {
        console.warn('POST /api/files/touch 400 — body requires { path }. Example: { "path": "/home/user/newfile.txt" }');
        return res.status(400).json({ error: 'path is required', usage: 'POST JSON { "path": "<file>" }' });
      }
      const p = await realPathAsync(req.body.path, reqPathOpts(req));
      await fsPromises.writeFile(p, '', { flag: 'a' });
      const st = await fsPromises.lstat(p).catch(() => null);
      invalidateDirCache(p);
      res.json({ success: true, entry: { name: path.basename(p), path: p, isDir: false, isSymlink: false, size: st ? st.size : 0, modified: st ? st.mtime : new Date(), ext: path.extname(p).toLowerCase() } });
    } catch (e) {
      sendErr(res, e);
    }
  });

  function createTarGzArchive(sourcePath, destArchivePath) {
    return new Promise((resolve, reject) => {
      const parentDir = path.dirname(sourcePath);
      const baseName = path.basename(sourcePath);
      execFile('tar', ['-czf', destArchivePath, '-C', parentDir, baseName], { timeout: 60000, maxBuffer: 10 * 1024 * 1024 }, err => {
        if (err) reject(new Error('Failed to create tar.gz archive: ' + (err.message || err)));
        else resolve();
      });
    });
  }

  function extractTarArchive(archivePath, destDir, isGzip) {
    return new Promise((resolve, reject) => {
      const listFlags = isGzip ? ['-ztvf', archivePath] : ['-tvf', archivePath];
      execFile('tar', listFlags, { encoding: 'utf8', timeout: 30000, maxBuffer: 16 * 1024 * 1024 }, (listErr, stdout) => {
        if (listErr) return reject(Object.assign(new Error('Invalid or corrupted tar archive'), { status: 400 }));
        const lines = String(stdout || '').split('\n').filter(Boolean);
        if (lines.length > 10000) return reject(Object.assign(new Error('Archive has too many entries (max 10000)'), { status: 400 }));
        let totalBytes = 0;
        const TAR_MAX_TOTAL = 1 * 1024 * 1024 * 1024;
        for (const line of lines) {
          const trimmed = line.trim();
          if (/^[lcbpsh]/.test(trimmed)) {
            return reject(Object.assign(new Error('Archive contains unsupported symlink, hardlink, or special device entry'), { status: 400 }));
          }
          // Extract size and entry path (after date/time column in tar -tvf output)
          const m = trimmed.match(/^\S+\s+\S+\s+(\d+)\s+\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}(?::\d{2})?\s+(.+)$/) ||
                    trimmed.match(/^\S+\s+\S+\s+\S+\s+(\d+)\s+\w+\s+\d+\s+[\d:]+\s+(.+)$/);
          if (m) {
            totalBytes += Number(m[1]) || 0;
            if (totalBytes > TAR_MAX_TOTAL) {
              return reject(Object.assign(new Error('Uncompressed archive size exceeds 1GB'), { status: 413 }));
            }
          }
          const entryName = m ? m[2] : trimmed.split(/\s+/).slice(5).join(' ');
          if (!entryName) continue;
          if (/[\0-\x1f\x7f]/.test(entryName)) {
            return reject(Object.assign(new Error('Unsafe control character in archive entry'), { status: 400 }));
          }
          const safe = safeZipEntryName(entryName);
          if (!safe) {
            return reject(Object.assign(new Error('Unsafe path in archive: ' + entryName), { status: 400 }));
          }
        }
        const gnuFlags = isGzip
          ? ['-xzf', archivePath, '-C', destDir, '--no-same-owner', '--no-same-permissions']
          : ['-xf', archivePath, '-C', destDir, '--no-same-owner', '--no-same-permissions'];
        const fallbackFlags = isGzip ? ['-xzf', archivePath, '-C', destDir] : ['-xf', archivePath, '-C', destDir];
        execFile('tar', gnuFlags, { timeout: 60000, maxBuffer: 10 * 1024 * 1024 }, (extErr, _out, extStderr) => {
          if (!extErr) return resolve();
          if (/unrecognized option|unknown option|illegal option/i.test(String(extStderr || extErr.message || ''))) {
            return execFile('tar', fallbackFlags, { timeout: 60000, maxBuffer: 10 * 1024 * 1024 }, fbErr => {
              if (fbErr) reject(Object.assign(new Error('Failed to extract tar archive: ' + (fbErr.message || fbErr)), { status: 400 }));
              else resolve();
            });
          }
          reject(Object.assign(new Error('Failed to extract tar archive: ' + (extErr.message || extErr)), { status: 400 }));
        });
      });
    });
  }

  app.post('/api/files/zip', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!req.body.path) {
        console.warn('POST /api/files/zip 400 — body requires { path }. Example: { "path": "/home/user/mydir" }');
        return res.status(400).json({ error: 'path is required', usage: 'POST JSON { "path": "<file_or_dir>", "format": "zip|tar.gz" }' });
      }
      const p = await realPathAsync(req.body.path, reqPathOpts(req));
      const st = await fsPromises.stat(p);
      const fmt = String(req.body.format || 'zip').toLowerCase();
      const isTarGz = fmt === 'tar.gz' || fmt === 'tgz';
      // For tar.gz we check dirSize up front; for zip, collectZipEntries enforces the
      // authoritative 1GB cap in a single pass so we skip the redundant full-tree walk.
      if (isTarGz && st.isDirectory()) {
        const sz = await dirSize(p);
        if (sz > 1 * 1024 * 1024 * 1024) return res.status(413).json({ error: 'Directory too large to archive (max 1GB)' });
      } else if (!st.isDirectory() && st.size > 1 * 1024 * 1024 * 1024) {
        return res.status(413).json({ error: 'File too large to archive (max 1GB)' });
      }
      const suffix = isTarGz ? '.tar.gz' : '.zip';
      const baseName = path.basename(p);
      let zipName = baseName + suffix;
      let zipPath = path.join(path.dirname(p), zipName);
      // Ensure zipPath inside workspace
      if (!ALLOW_FULL_FS && !pathContained(WORKSPACE_ROOT, zipPath)) return res.status(403).json({ error: 'Access denied: archive destination outside workspace' });
      let counter = 1;
      let pDirEntries = null;
      try { pDirEntries = new Set(await fsPromises.readdir(path.dirname(p))); } catch {}
      while (true) {
        if (pDirEntries ? !pDirEntries.has(zipName) : false) break;
        if (!pDirEntries) {
          try { await fsPromises.access(zipPath); } catch { break; }
        }
        zipName = baseName + ' (' + counter + ')' + suffix;
        zipPath = path.join(path.dirname(p), zipName);
        if (!ALLOW_FULL_FS && !pathContained(WORKSPACE_ROOT, zipPath)) return res.status(403).json({ error: 'Access denied' });
        counter++;
        if (counter > 1000) break;
      }
      if (isTarGz) {
        await createTarGzArchive(p, zipPath);
      } else {
        await createZipArchive([{ fullPath: p, nameInZip: baseName }], zipPath);
      }
      invalidateDirCache(zipPath);
      res.json({ success: true, name: zipName, path: zipPath, format: isTarGz ? 'tar.gz' : 'zip' });
    } catch (e) {
      sendErr(res, e);
    }
  });

  async function handleExtractArchive(req, res) {
    try {
      if (!req.body.path) {
        console.warn('POST /api/files/unzip 400 — body requires { path }. Example: { "path": "/home/user/archive.zip" }');
        return res.status(400).json({ error: 'path is required', usage: 'POST JSON { "path": "<archive_file>" }' });
      }
      const p = await realPathAsync(req.body.path, reqPathOpts(req));
      const lower = p.toLowerCase();
      const isTarGz = lower.endsWith('.tar.gz') || lower.endsWith('.tgz');
      const isTar = !isTarGz && lower.endsWith('.tar');
      const isZip = lower.endsWith('.zip');
      if (!isZip && !isTarGz && !isTar) {
        return res.status(400).json({ error: 'Unsupported archive format (supported: .zip, .tar.gz, .tgz, .tar)' });
      }
      if (isZip) {
        // Validate zip magic asynchronously — early check for 400 vs 500
        try {
          const fh = await fsPromises.open(p, 'r');
          try {
            const buf = Buffer.alloc(4);
            const { bytesRead } = await fh.read(buf, 0, 4, 0);
            if (bytesRead < 4 || !(buf[0] === 0x50 && buf[1] === 0x4B)) {
              return res.status(400).json({ error: 'Not a zip file (bad magic)' });
            }
          } finally {
            try { await fh.close(); } catch {}
          }
        } catch {}
      }
      let strippedBase = path.basename(p);
      if (lower.endsWith('.tar.gz')) strippedBase = strippedBase.slice(0, -7);
      else if (lower.endsWith('.tgz') || lower.endsWith('.tar') || lower.endsWith('.zip')) strippedBase = strippedBase.slice(0, -4);
      const parentDir = path.dirname(p);
      const baseFolder = strippedBase || 'extracted';
      let destDir = path.join(parentDir, baseFolder);
      // Optional single-segment override or server-side autoRename so the client
      // doesn't loop 1..99 HTTP round-trips when extracting into an existing folder.
      if (req.body.destName != null && String(req.body.destName) !== '') {
        const segs = String(req.body.destName).split(/[\\/]+/).filter(Boolean);
        if (segs.length !== 1) return res.status(400).json({ error: 'destName must be a single folder name' });
        destDir = path.join(parentDir, sanitizeUploadSegment(segs[0]));
      } else if (req.body.autoRename) {
        let existing = null;
        try { existing = new Set(await fsPromises.readdir(parentDir)); } catch {}
        let candidate = baseFolder;
        let idx = 1;
        while (existing ? existing.has(candidate) : false) {
          candidate = `${baseFolder} (${idx++})`;
          if (idx > 1000) break;
        }
        destDir = path.join(parentDir, candidate);
      }
      if (!ALLOW_FULL_FS && !pathContained(WORKSPACE_ROOT, destDir)) return res.status(403).json({ error: 'Access denied: destination outside workspace' });
      // Refuse to merge into a non-empty directory; extract to a temp dir and
      // rename into place so a failed extraction can't wipe pre-existing data.
      try {
        const st = await fsPromises.stat(destDir);
        if (!st.isDirectory()) return res.status(400).json({ error: 'Destination exists and is not a directory' });
        const entries = await fsPromises.readdir(destDir);
        if (entries.length > 0) return res.status(409).json({ error: 'Destination already exists', dir: destDir });
      } catch (e) { if (e.code !== 'ENOENT') throw e; }
      const tmpDir = destDir + '.unzip-' + crypto.randomBytes(6).toString('hex');
      await fsPromises.mkdir(tmpDir, { recursive: true });
      try {
        if (isZip) {
          await extractZip(p, tmpDir);
        } else {
          await extractTarArchive(p, tmpDir, isTarGz);
        }
      } catch (e) {
        // Rollback partial on failure — only the temp dir, never user data
        try { await fsPromises.rm(tmpDir, { recursive: true, force: true }); } catch {}
        return sendErr(res, e);
      }
      try {
        try { await fsPromises.rmdir(destDir); } catch {}
        await fsPromises.rename(tmpDir, destDir);
      } catch (e) {
        try { await fsPromises.rm(tmpDir, { recursive: true, force: true }); } catch {}
        return sendErr(res, e && e.message ? e : new Error('Failed to move extracted files into place'), 500);
      }
      invalidateDirCache(destDir);
      res.json({ success: true, dir: destDir });
    } catch (e) {
      sendErr(res, e);
    }
  }

  app.post('/api/files/unzip', writeLimiter, checkPin, requireWrite, handleExtractArchive);
  app.post('/api/files/extract', writeLimiter, checkPin, requireWrite, handleExtractArchive);

  app.get('/api/files/read', readLimiter, checkPin, async (req, res) => {
    try {
      const p = resolvePath(req.query.path, reqPathOpts(req));
      // resolvePath is lexical: a symlink inside the workspace can point
      // outside it. Under a sandbox, resolve the real target and refuse.
      const strictConfine = !ALLOW_FULL_FS || isViewerReq(req);
      if (strictConfine) {
        try {
          const real = await fsPromises.realpath(p);
          if (!pathContained(WORKSPACE_ROOT, real)) return res.status(403).json({ error: 'Access denied: symlink outside workspace' });
        } catch { return res.status(404).json({ error: 'Path not found' }); }
      }
      const st = await fsPromises.stat(p);
      if (st.isDirectory()) return res.status(400).json({ error: 'Cannot read a directory' });
      if (st.size > 10 * 1024 * 1024) return res.status(413).json({ error: 'File too large (max 10MB) - use download', tooLarge: true, size: st.size });
      const ext = path.extname(p).toLowerCase().slice(1);
      if (ext && BINARY_EXTS.has(ext)) {
        return res.status(415).json({ error: 'Preview not supported for binary files - use download', isBinary: true });
      }
      const buf = await fsPromises.readFile(p);
      if (buf.includes(0)) {
        return res.status(415).json({ error: 'Preview not supported for binary files - use download', isBinary: true });
      }
      const content = buf.toString('utf8');
      res.json({ content, length: st.size, mtime: st.mtime });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/files/write', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!req.body.path) {
        return res.status(400).json({ error: 'path is required', usage: 'POST JSON { "path": "<file>", "content": "<string>" }' });
      }
      if (typeof req.body.content !== 'string') {
        return res.status(400).json({ error: 'content must be a string' });
      }
      if (Buffer.byteLength(req.body.content, 'utf8') > 10 * 1024 * 1024) {
        return res.status(413).json({ error: 'Content too large (max 10MB)' });
      }
      const p = await realPathAsync(req.body.path, reqPathOpts(req));
      const prevStat = await fsPromises.stat(p).catch(() => null);
      if (prevStat && prevStat.isDirectory()) {
        return res.status(400).json({ error: 'Cannot write to a directory' });
      }
      if (req.body.expectedMtime != null && prevStat) {
        const expected = new Date(req.body.expectedMtime).getTime();
        if (Number.isFinite(expected) && Math.abs(prevStat.mtimeMs - expected) > 10) {
          return res.status(409).json({ error: 'File was modified on disk since you opened it', mtime: prevStat.mtime });
        }
      }
      const tmp = path.join(path.dirname(p), `.${path.basename(p)}.webtun-${process.pid}-${crypto.randomBytes(6).toString('hex')}.tmp`);
      const mode = prevStat ? (prevStat.mode & 0o777) : 0o644;
      const tmpFlags = (fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL) | (fs.constants.O_NOFOLLOW || 0);
      let fh;
      try {
        fh = await fsPromises.open(tmp, tmpFlags, mode);
        await fh.writeFile(req.body.content, 'utf8');
        await fh.sync();
        await fh.close();
        fh = null;
        if (prevStat && process.platform !== 'win32') {
          try { await fsPromises.chmod(tmp, mode); } catch {}
        }
        await fsPromises.rename(tmp, p);
      } catch (writeErr) {
        if (fh) { try { await fh.close(); } catch {} }
        await fsPromises.unlink(tmp).catch(() => {});
        throw writeErr;
      }
      const afterStat = await fsPromises.stat(p).catch(() => null);
      invalidateDirCache(p);
      res.json({ success: true, mtime: afterStat ? afterStat.mtime : undefined });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // Mint a dir-scoped preview token for the file-preview frame's subresources.
  // The client resolves the previewed file, takes its directory, and embeds
  // `ptoken` (never the session) in <base href> and rewritten asset URLs.
  app.post('/api/files/preview-token', readLimiter, checkPin, async (req, res) => {
    try {
      const p = await realPathAsync(req.body && req.body.path, reqPathOpts(req));
      const lst = await fsPromises.lstat(p).catch(() => null);
      if (!lst) return res.status(404).json({ error: 'Not found' });
      const st = await fsPromises.stat(p).catch(() => null);
      if (!st || !st.isFile()) return res.status(400).json({ error: 'Not a file' });
      res.json({ token: mintPreviewFileToken(path.dirname(p)) });
    } catch (e) {
      sendErr(res, e);
    }
  });
  // Safe asset allowlist for preview-token subresource serving (never expose
  // dotfiles, .env, keys, or arbitrary config files through a preview token).
  const PREVIEW_TOKEN_EXTS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.bmp', '.ico', '.svg', '.webp', '.avif', '.tif', '.tiff',
    '.css', '.js', '.mjs', '.map',
    '.woff', '.woff2', '.ttf', '.otf', '.eot',
    '.mp3', '.mp4', '.webm', '.ogg', '.wav', '.flac', '.aac', '.m4a',
  ]);
  const SANDBOX_INLINE_EXTS = new Set(['.svg', '.html', '.htm', '.xml', '.xhtml']);
  // Accept a valid preview-file token on the image route only. The requested
  // path must resolve inside the token's directory and match a safe asset ext;
  // anything else falls through to checkPin unchanged.
  function checkPreviewFileToken(req, res, next) {
    try {
      const t = req.query && req.query.ptoken;
      if (typeof t !== 'string' || !t) return next();
      const rec = getPreviewFileToken(t);
      if (!rec) return next();
      let p;
      try { p = realPath(req.query.path); } catch { return next(); }
      if (!pathContained(rec.dir, p)) return next();
      const base = path.basename(p);
      const ext = path.extname(p).toLowerCase();
      if (base.startsWith('.') || !PREVIEW_TOKEN_EXTS.has(ext)) return next();
      req.previewFileToken = true;
      req._previewResolvedPath = p;
    } catch {}
    next();
  }

  // Serve image files for inline viewing (not as download)
  app.get('/api/files/image', readLimiter, checkPreviewFileToken, checkPin, async (req, res) => {
    try {
      const p = req._previewResolvedPath || resolvePath(req.query.path, reqPathOpts(req));
      // Lexical resolve does not follow the final symlink: under a sandbox a
      // link inside the workspace could otherwise serve an outside file.
      if ((!ALLOW_FULL_FS || isViewerReq(req)) && !req.previewFileToken) {
        try {
          const real = await fsPromises.realpath(p);
          if (!pathContained(WORKSPACE_ROOT, real)) return res.status(403).json({ error: 'Access denied: symlink outside workspace' });
        } catch { return res.status(404).json({ error: 'Not found' }); }
      }
      // Stat before streaming: refuse directories, cap at 100MB
      const lst = await fsPromises.lstat(p).catch(() => null);
      if (!lst) return res.status(404).json({ error: 'Not found' });
      if (!lst.isFile() && !lst.isSymbolicLink()) return res.status(400).json({ error: 'Not a file' });
      const st = lst.isSymbolicLink() ? await fsPromises.stat(p).catch(() => null) : lst;
      if (!st || !st.isFile()) return res.status(400).json({ error: 'Not a file' });
      if (st.size > 100 * 1024 * 1024) return res.status(413).json({ error: 'File too large to preview inline' });
      const ext = path.extname(p).toLowerCase();
      const mimeType = mimeLookup(p);
      const etag = '"' + st.size.toString(16) + '-' + Math.floor(st.mtimeMs).toString(16) + '"';
      res.setHeader('Content-Type', mimeType);
      res.setHeader('X-Content-Type-Options', 'nosniff');
      if (SANDBOX_INLINE_EXTS.has(ext)) {
        res.setHeader('Content-Security-Policy', "sandbox; default-src 'none'");
      }
      res.setHeader('ETag', etag);
      if (req.headers['if-none-match'] === etag) return res.status(304).end();
      if (mimeType === 'application/octet-stream' || req.previewFileToken) {
        res.setHeader('Cache-Control', 'no-store');
      } else {
        res.setHeader('Cache-Control', 'private, max-age=3600');
      }
      const stream = fs.createReadStream(p);
      req.on('close', () => { try { stream.destroy(); } catch {} });
      stream.on('error', err => {
        if (!res.headersSent) sendErr(res, err);
        else res.end();
      });
      stream.pipe(res);
    } catch (e) {
      if (!res.headersSent) sendErr(res, e);
    }
  });

  app.get('/api/files/download', readLimiter, checkPin, async (req, res) => {
    try {
      if (!req.query.path) {
        console.warn('GET /api/files/download 400 — query param ?path= is required. Example: GET /api/files/download?path=/home/user/file.txt');
        return res.status(400).json({ error: 'path is required', usage: 'GET /api/files/download?path=<path>' });
      }
      const p = await realPathAsync(req.query.path, reqPathOpts(req));
      const st = await fsPromises.stat(p);
      if (st.isDirectory()) {
        // Single-pass collect enforces the 1GB / 50k entry cap BEFORE streaming
        // headers so >1GB directories still return 413 JSON without walking twice.
        let items;
        try {
          items = await collectZipEntries([{ fullPath: p, nameInZip: path.basename(p) }]);
        } catch (e) {
          if (e && e.status === 413) return res.status(413).json({ error: 'Directory too large to download as zip (1GB limit)' });
          throw e;
        }
        const rawZipName = path.basename(p) + '.zip';
        const asciiZip = rawZipName.replace(/["\\\r\n;]/g, '_').replace(/[^\x20-\x7e]/g, '_');
        const utf8Zip = encodeURIComponent(rawZipName).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
        res.setHeader('Content-Type', 'application/zip');
        res.setHeader('Content-Disposition', `attachment; filename="${asciiZip}"; filename*=UTF-8''${utf8Zip}`);
        const arch = streamZipDirectory(p, res, items);
        // Stop the zip writer when the client goes away
        res.on('close', () => { try { if (arch) arch.abort(); } catch {} });
        return;
      } else {
        const mimeType = mimeLookup(p);
        const rawName = path.basename(p);
        const asciiName = rawName.replace(/["\\\r\n;]/g, '_').replace(/[^\x20-\x7e]/g, '_');
        const utf8Name = encodeURIComponent(rawName).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16).toUpperCase());
        res.setHeader('Content-Type', mimeType);
        res.setHeader('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${utf8Name}`);
        // Transfer Center needs a known total for % / ETA: single files report
        // their size up front (directory zips stay length-less → indeterminate).
        res.setHeader('Accept-Ranges', 'bytes');
        const range = downloadRange(req.headers.range, st.size);
        if (range === false) {
          res.setHeader('Content-Range', `bytes */${st.size}`);
          return res.status(416).end();
        }
        if (range) {
          res.status(206);
          res.setHeader('Content-Range', `bytes ${range.start}-${range.end}/${st.size}`);
        }
        res.setHeader('Content-Length', String(range ? range.end - range.start + 1 : st.size));
        const stream = fs.createReadStream(p, range || {});
        res.on('close', () => { try { stream.destroy(); } catch {} });
        stream.on('error', err => {
          if (!res.headersSent) sendErr(res, err);
          else res.end();
        });
        stream.pipe(res);
      }
    } catch (e) {
      if (!res.headersSent) sendErr(res, e);
    }
  });

  // Upload filename hygiene: split the client-sent relative path into segments
  // and sanitize each one. Unicode letters, digits, spaces and dots are kept;
  // control chars, Windows-reserved <>:"|?* and traversal segments are removed.
  function sanitizeUploadSegment(seg) {
    let s = String(seg || '').replace(/[\x00-\x1f<>:"|?*]/g, '');
    s = s.replace(/^\s+/, '').replace(/[\s.]+$/, '');
    if (!s || s === '.' || s === '..') return '_';
    return s.slice(0, 255);
  }
  // Upload path depth cap: the multipart filename carries a drag-and-drop
  // relative path — bound its nesting so one request can't fan out thousands of
  // directories. Multer's `files: 100` caps the file count.
  const UPLOAD_MAX_DEPTH = 10;
  function uploadRelPath(originalname) {
    // Browser multipart filename parameters contain UTF-8 bytes. Busboy's
    // default parameter charset is Latin-1 (Multer doesn't expose that option),
    // so repair only a valid UTF-8 byte spelling, never arbitrary Unicode.
    if (typeof originalname === 'string' && [...originalname].every(c => c.codePointAt(0) <= 255)) {
      try { originalname = new TextDecoder('utf-8', { fatal: true }).decode(Buffer.from(originalname, 'latin1')); } catch {}
    }
    const segs = String(originalname || '').split(/[\\/]+/).filter(Boolean).map(sanitizeUploadSegment);
    const out = segs.length ? segs : ['_'];
    if (out.length > UPLOAD_MAX_DEPTH + 1) {
      const e = new Error('upload path too deep (max ' + UPLOAD_MAX_DEPTH + ' levels)');
      e.status = 400;
      throw e;
    }
    return out;
  }
  // Same-name uploads used to silently overwrite; uniquify asynchronously instead.
  async function uniqueUploadPathAsync(dir, name, reserved) {
    const keyFor = c => c.toLowerCase();
    const taken = async c => {
      if (reserved && reserved.has(keyFor(c))) return true;
      try { await fsPromises.access(c); return true; } catch { return false; }
    };
    let candidate = path.join(dir, name);
    if (!(await taken(candidate))) {
      if (reserved) reserved.add(keyFor(candidate));
      return candidate;
    }
    const ext = path.extname(name);
    const base = path.basename(name, ext);
    for (let i = 1; i <= 1000; i++) {
      candidate = path.join(dir, base + (i === 1 ? ' (copy)' : ` (copy ${i})`) + ext);
      if (!(await taken(candidate))) {
        if (reserved) reserved.add(keyFor(candidate));
        return candidate;
      }
    }
    const err = new Error('Too many conflicting uploads with the same filename');
    err.status = 409;
    throw err;
  }

  // Upload with multer disk storage – destination resolved asynchronously per-request
  app.post('/api/files/upload', writeLimiter, checkPin, requireWrite, async (req, res) => {
    let destDir;
    try {
      destDir = await realPathAsync(req.query.path || WORKSPACE_ROOT);
    } catch (e) {
      return sendErr(res, e, 403);
    }
    let realDest = destDir;
    try { realDest = await fsPromises.realpath(destDir); } catch {}
    const verifiedDirs = new Set([destDir]);
    const reservedPaths = new Set();

    const storage = multer.diskStorage({
      destination: (req, file, cb) => {
        (async () => {
          const segs = uploadRelPath(file.originalname);
          const subPath = segs.length > 1 ? path.join(destDir, ...segs.slice(0, -1)) : destDir;
          if (!verifiedDirs.has(subPath)) {
            // Verify nearest existing parent BEFORE mkdir so a symlinked subdir cannot escape destDir.
            const preReal = await realPathAsync(subPath);
            if (!pathContained(realDest, preReal)) {
              throw Object.assign(new Error('Invalid upload destination'), { status: 403 });
            }
            await fsPromises.mkdir(preReal, { recursive: true });
            let realSub;
            try { realSub = await fsPromises.realpath(preReal); }
            catch { throw Object.assign(new Error('Invalid upload destination'), { status: 403 }); }
            if (!pathContained(realDest, realSub)) {
              throw Object.assign(new Error('Invalid upload destination'), { status: 403 });
            }
            verifiedDirs.add(subPath);
          }
          return subPath;
        })().then(dir => cb(null, dir), err => cb(err));
      },
      filename: (req, file, cb) => {
        (async () => {
          const segs = uploadRelPath(file.originalname);
          const subPath = segs.length > 1 ? path.join(destDir, ...segs.slice(0, -1)) : destDir;
          const unique = await uniqueUploadPathAsync(subPath, segs.slice(-1)[0], reservedPaths);
          return path.basename(unique);
        })().then(name => cb(null, name), err => cb(err));
      }
    });
    const upload = multer({ storage, preservePath: true, limits: { fileSize: 500 * 1024 * 1024, files: 100 } }).array('files');
    const MAX_BATCH = 2 * 1024 * 1024 * 1024;
    const declared = Number(req.headers['content-length'] || 0);
    if (Number.isFinite(declared) && declared > MAX_BATCH + (8 * 1024 * 1024)) {
      return res.status(413).json({ error: 'Total upload size exceeds 2GB' });
    }
    upload(req, res, err => {
      if (err) {
        try { (Array.isArray(req.files) ? req.files : []).forEach(f => { fsPromises.unlink(f.path).catch(() => {}); }); } catch {}
        const status = err.status || ((err.code && err.code.startsWith('LIMIT_')) ? 413 : 500);
        return sendErr(res, err, status);
      }
      try {
        const files = Array.isArray(req.files) ? req.files : [];
        const total = files.reduce((n, f) => n + (f.size || 0), 0);
        if (total > 2 * 1024 * 1024 * 1024) {
          for (const f of files) { fsPromises.unlink(f.path).catch(() => {}); }
          return res.status(413).json({ error: 'Total upload size exceeds 2GB' });
        }
      } catch {}
      invalidateDirCache(destDir);
      for (const d of verifiedDirs) invalidateDirCache(d);
      res.json({ success: true, count: Array.isArray(req.files) ? req.files.length : 0 });
    });
  });

  // Cache for owner/group to avoid re-spawning on every request
  const _ownerCache = new Map();
  const _groupCache = new Map();

  // Async variant: execFileSync on this hot metadata path blocked the event loop
  // for every cache miss (and the cache is per-uid/gid, so cold starts hit it).
  function execFileText(cmd, args) {
    return new Promise((resolve, reject) => {
      execFile(cmd, args, { encoding: 'utf8', timeout: 2000, maxBuffer: 64 * 1024 }, (err, stdout) => {
        if (err) reject(err); else resolve(String(stdout || '').trim());
      });
    });
  }

  // ── File stat / metadata ──────────────────────────────────────────────
  app.get('/api/files/stat', readLimiter, checkPin, async (req, res) => {
    try {
      if (!req.query.path) {
        console.warn('GET /api/files/stat 400 — query param ?path= is required');
        return res.status(400).json({ error: 'path is required', usage: 'GET /api/files/stat?path=<path>' });
      }
      const opts = reqPathOpts(req);
      const p = req.query.follow === '1' ? await realPathAsync(req.query.path, opts) : resolvePath(req.query.path, opts);
      await realPathAsync(path.dirname(p), opts); // validate parents without following the link itself
      const lst = await fsPromises.lstat(p);
      const st = lst;
      const stat = {
        path: p, name: path.basename(p),
        size: st.size, blocks: st.blocks,
        mode: st.mode.toString(8).slice(-3),
        permissions: (lst || st).mode.toString(8).slice(-3),
        uid: st.uid, gid: st.gid,
        atime: st.atime, mtime: st.mtime, ctime: st.ctime, birthtime: st.birthtime,
        isFile: st.isFile(), isDirectory: st.isDirectory(),
        isSymlink: lst ? lst.isSymbolicLink() : false,
        isSocket: st.isSocket(), isFIFO: st.isFIFO(),
      };
      // Use cache for owner/group in parallel on cold misses
      const [ownerRes, groupRes, linkTarget] = await Promise.all([
        (async () => {
          try {
            if (os.platform() === 'win32') return String(st.uid);
            if (_ownerCache.has(st.uid)) return _ownerCache.get(st.uid);
            const owner = await execFileText('id', ['-nu', String(st.uid)]);
            _ownerCache.set(st.uid, owner);
            if (_ownerCache.size > 500) { const k = _ownerCache.keys().next().value; _ownerCache.delete(k); }
            return owner;
          } catch { return String(st.uid); }
        })(),
        (async () => {
          try {
            if (os.platform() === 'win32') return String(st.gid);
            if (_groupCache.has(st.gid)) return _groupCache.get(st.gid);
            let g;
            if (os.platform() === 'darwin') {
              const dscl = await execFileText('dscl', ['.', '-read', `/Groups/${st.gid}`, 'RecordName']);
              const m = dscl.match(/RecordName:\s*(.+)/);
              g = m ? m[1].trim() : String(st.gid);
            } else {
              g = (await execFileText('getent', ['group', String(st.gid)])).split(':')[0];
            }
            _groupCache.set(st.gid, g);
            if (_groupCache.size > 500) { const k = _groupCache.keys().next().value; _groupCache.delete(k); }
            return g;
          } catch { return String(st.gid); }
        })(),
        lst && lst.isSymbolicLink() ? fsPromises.readlink(p).catch(() => null) : Promise.resolve(null),
      ]);
      stat.owner = ownerRes;
      stat.group = groupRes;
      if (linkTarget) stat.linkTarget = linkTarget;
      res.json(stat);
    } catch (e) {
      sendErr(res, e);
    }
  });

  // ── Folder size ──────────────────────────────────────────────────────
  app.get('/api/files/size', readLimiter, checkPin, async (req, res) => {
    try {
      if (!req.query.path) {
        return res.status(400).json({ error: 'path is required', usage: 'GET /api/files/size?path=<dir>' });
      }
      const opts = reqPathOpts(req);
      const p = resolvePath(req.query.path, opts);
      await realPathAsync(path.dirname(p), opts);
      const lst = await fsPromises.lstat(p);
      if (lst.isSymbolicLink()) {
        // Don't follow symlink for size — report link size
        return res.json({ path: p, size: lst.size, isDir: false, isSymlink: true });
      }
      if (!lst.isDirectory()) {
        return res.json({ path: p, size: lst.size, isDir: false });
      }
      const size = await dirSize(p, 10, isViewerReq(req));
      res.json({ path: p, size, isDir: true });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // ── Batch delete ──────────────────────────────────────────────────────
  app.post('/api/files/batch-delete', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!Array.isArray(req.body.paths) || req.body.paths.length === 0) {
        console.warn('POST /api/files/batch-delete 400 — body requires { paths: [...] }');
        return res.status(400).json({ error: 'paths array is required', usage: 'POST JSON { "paths": ["<path1>", "<path2>", ...] }' });
      }
      if (req.body.paths.length > 100) return res.status(400).json({ error: 'too many paths max 100' });
      const results = await mapConcurrent(req.body.paths, 8, async raw => {
        let p;
        try { p = resolvePath(raw); } catch (e) { return { path: raw, success: false, error: errText(e) }; }
        if (!isDeletablePath(p)) return { path: raw, success: false, error: 'Refusing to delete this path' };
        try {
          const trashed = await moveToTrash(p);
          return { path: raw, success: true, trashId: trashed.id };
        } catch (e) {
          return { path: raw, success: false, error: errText(e) };
        }
      });
      res.json({ results, succeeded: results.filter(r => r.success).length, failed: results.filter(r => !r.success).length });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.get('/api/files/trash', readLimiter, checkPin, async (req, res) => {
    try {
      await sweepTrash();
      let names = [];
      try { names = await fsPromises.readdir(TRASH_DIR); } catch {}
      const entries = [];
      for (const name of names) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name)) continue;
        try {
          const m = JSON.parse(await fsPromises.readFile(path.join(TRASH_DIR, name, 'manifest.json'), 'utf8'));
          entries.push({ id: m.id, name: m.name, path: m.originalPath, isDirectory: !!m.isDirectory, deletedAt: m.deletedAt });
        } catch {}
      }
      entries.sort((a, b) => (b.deletedAt || 0) - (a.deletedAt || 0));
      res.json({ success: true, entries });
    } catch (e) { sendErr(res, e); }
  });

  app.post('/api/files/trash/restore', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      const entry = await readTrashEntry(req.body && req.body.id);
      if (!entry) return res.status(404).json({ error: 'Trash entry not found' });
      let dest = entry.originalPath;
      if (!ALLOW_FULL_FS && !pathContained(WORKSPACE_ROOT, dest)) return res.status(400).json({ error: 'Access denied: original path outside workspace' });
      let exists = false;
      try { await fsPromises.lstat(dest); exists = true; } catch {}
      if (exists) {
        if (req.body && req.body.asCopy) {
          const dir = path.dirname(dest);
          const ext = path.extname(dest);
          const base = path.basename(dest, ext);
          let candidate = '';
          for (let i = 1; i < 1000; i++) {
            candidate = path.join(dir, `${base} (restored${i > 1 ? ' ' + i : ''})${ext}`);
            try { await fsPromises.lstat(candidate); } catch { dest = candidate; exists = false; break; }
          }
          if (exists) return res.status(409).json({ error: 'Could not find a free restore name' });
        } else {
          return res.status(409).json({ error: 'A file or folder already exists at the original path' });
        }
      }
      const safeParent = await realPathAsync(path.dirname(dest), reqPathOpts(req));
      if (!ALLOW_FULL_FS && !pathContained(WORKSPACE_ROOT, safeParent)) {
        return res.status(403).json({ error: 'Access denied: restore destination escapes workspace' });
      }
      await fsPromises.mkdir(safeParent, { recursive: true });
      dest = path.join(safeParent, path.basename(dest));
      const entryDir = path.join(TRASH_DIR, entry.id);
      const payload = path.join(entryDir, 'payload');
      try { await fsPromises.rename(payload, dest); }
      catch (e) {
        if (e.code !== 'EXDEV') throw e;
        await fsPromises.cp(payload, dest, { recursive: true, verbatimSymlinks: true });
        await removePathSafe(payload);
      }
      await fsPromises.rm(entryDir, { recursive: true, force: true });
      invalidateDirCache(dest);
      res.json({ success: true, path: dest, restoredAsCopy: dest !== entry.originalPath });
    } catch (e) { sendErr(res, e); }
  });

  app.post('/api/files/trash/purge', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      const entry = await readTrashEntry(req.body && req.body.id);
      if (!entry) return res.status(404).json({ error: 'Trash entry not found' });
      await fsPromises.rm(path.join(TRASH_DIR, entry.id), { recursive: true, force: true });
      res.json({ success: true });
    } catch (e) { sendErr(res, e); }
  });

  app.post('/api/files/trash/empty', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      let names = [];
      try { names = await fsPromises.readdir(TRASH_DIR); } catch {}
      let count = 0;
      for (const name of names) {
        if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/.test(name)) continue;
        try { await fsPromises.rm(path.join(TRASH_DIR, name), { recursive: true, force: true }); count++; } catch {}
      }
      res.json({ success: true, count });
    } catch (e) { sendErr(res, e); }
  });

  // ── Batch copy ────────────────────────────────────────────────────────
  async function handleBatchCopyMove(req, res, isMove) {
    try {
      if (!Array.isArray(req.body.sources) || req.body.sources.length === 0 || !req.body.destination) {
        return res.status(400).json({ error: 'sources array and destination are required', usage: 'POST JSON { "sources": ["<src1>", ...], "destination": "<dir>", "conflict": "replace|skip|keep_both|merge|cancel" }' });
      }
      if (req.body.sources.length > 100) return res.status(400).json({ error: 'too many paths max 100' });
      const conflict = req.body.conflict === 'ask' ? '' : (req.body.conflict || 'skip');
      const destDir = resolvePath(req.body.destination);
      const results = await mapConcurrent(req.body.sources, 8, async raw => {
        let src;
        try { src = await realPathAsync(raw); } catch (e) { return { path: raw, success: false, error: errText(e) }; }
        try {
          const baseName = path.basename(src);
          const dst = path.join(destDir, baseName);
          // Guard dst containment and self-move
          if (!ALLOW_FULL_FS && !pathContained(WORKSPACE_ROOT, dst)) {
            return { path: raw, success: false, error: 'Access denied: destination outside workspace' };
          }
          // Prevent src === dst and dst inside src (move parent into child)
          if (src === dst) return { path: raw, success: false, error: 'source and destination are same' };
          if (pathContained(src, dst)) return { path: raw, success: false, error: 'destination inside source' };
          const result = await resolveCopyMove(src, dst, conflict, isMove);
          return { path: raw, ...result };
        } catch (e) {
          return { path: raw, success: false, error: errText(e) };
        }
      });
      invalidateDirCache(destDir);
      res.json({ results, succeeded: results.filter(r => r.success).length, failed: results.filter(r => !r.success).length });
    } catch (e) {
      sendErr(res, e);
    }
  }

  app.post('/api/files/batch-copy', writeLimiter, checkPin, requireWrite, (req, res) => handleBatchCopyMove(req, res, false));
  app.post('/api/files/batch-move', writeLimiter, checkPin, requireWrite, (req, res) => handleBatchCopyMove(req, res, true));

  // ── Change permissions (chmod) ─────────────────────────────────────────
  app.post('/api/files/chmod', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!req.body.path || !req.body.mode) {
        console.warn('POST /api/files/chmod 400 — body requires { path, mode }. Example: { "path": "/home/user/file.sh", "mode": "755" }');
        return res.status(400).json({ error: 'path and mode are required', usage: 'POST JSON { "path": "<path>", "mode": "<octal_perms>" }' });
      }
      const p = await realPathAsync(req.body.path, reqPathOpts(req));
      if (!/^[0-7]{3,4}$/.test(req.body.mode)) return res.status(400).json({ error: 'mode must be a 3-4 digit octal number (e.g. 755, 644, 1777)' });
      const mode = parseInt(req.body.mode, 8);
      await fsPromises.chmod(p, mode);
      invalidateDirCache(p);
      const warning = os.platform() === 'win32' ? 'chmod has no effect on Windows' : undefined;
      res.json({ success: true, mode: req.body.mode, ...(warning && { warning }) });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // ── Create symlink ────────────────────────────────────────────────────
  app.post('/api/files/symlink', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!req.body.target || !req.body.linkPath) {
        console.warn('POST /api/files/symlink 400 — body requires { target, linkPath }. Example: { "target": "/real/file.txt", "linkPath": "/home/user/link.txt" }');
        return res.status(400).json({ error: 'target and linkPath are required', usage: 'POST JSON { "target": "<existing_path>", "linkPath": "<symlink_path>" }' });
      }
      const [target, linkPath] = await Promise.all([
        realPathAsync(req.body.target),
        realPathAsync(req.body.linkPath),
      ]);
      await fsPromises.mkdir(path.dirname(linkPath), { recursive: true });
      await fsPromises.symlink(target, linkPath);
      invalidateDirCache(linkPath);
      res.json({ success: true, target, linkPath });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // Optional ripgrep fast-path probe (cached once) for literal content search
  let _rgAvailable = null;
  function hasRipgrep() {
    if (_rgAvailable !== null) return _rgAvailable;
    try {
      execFileSync('rg', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 2000 });
      _rgAvailable = true;
    } catch { _rgAvailable = false; }
    return _rgAvailable;
  }

  function runRipgrepLiteral(searchDir, query, maxResults, maxDepth, deadlineMs, confine = false) {
    const strictConfine = !ALLOW_FULL_FS || !!confine;
    return new Promise((resolve, reject) => {
      const args = [
        '--json', '--fixed-strings', '--ignore-case', '--no-follow',
        '--no-ignore', '--hidden', '--max-filesize', '10M',
        '--max-depth', String(maxDepth + 1),
        '--max-count', String(maxResults),
      ];
      for (const ig of SEARCH_IGNORE_DIRS) args.push('-g', '!' + ig + '/**');
      args.push('--', query, searchDir);
      const timeout = Math.max(1000, deadlineMs - Date.now());
      execFile('rg', args, { encoding: 'utf8', timeout, maxBuffer: 4 * 1024 * 1024 }, (err, stdout) => {
        // Exit code 1 means "no matches" in ripgrep — not an error.
        if (err && err.code !== 1) return reject(err);
        const out = [];
        const lines = String(stdout || '').split('\n');
        for (const l of lines) {
          if (!l || out.length >= maxResults) break;
          let msg;
          try { msg = JSON.parse(l); } catch { continue; }
          if (msg.type !== 'match' || !msg.data) continue;
          const filePath = msg.data.path && msg.data.path.text;
          if (!filePath) continue;
          const absPath = path.isAbsolute(filePath) ? filePath : path.resolve(searchDir, filePath);
          if (strictConfine && !pathContained(WORKSPACE_ROOT, absPath)) continue;
          const lineNo = msg.data.line_number || 1;
          const lineText = (msg.data.lines && typeof msg.data.lines.text === 'string' ? msg.data.lines.text : '').replace(/\r?\n$/, '');
          const col = Array.isArray(msg.data.submatches) && msg.data.submatches[0] ? (msg.data.submatches[0].start || 0) : 0;
          out.push({ path: absPath, line: lineNo, column: col, content: lineText.substring(0, 500) });
        }
        resolve(out);
      });
    });
  }

  // ── Full-text content search ──────────────────────────────────────────
  app.post('/api/files/search-content', searchLimiter, checkPin, async (req, res) => {
    try {
      if (!req.body.query || !req.body.path) {
        console.warn('POST /api/files/search-content 400 — body requires { query, path }. Example: { "query": "TODO", "path": "/home/user/project", "pattern": "string" }');
        return res.status(400).json({ error: 'query and path are required', usage: 'POST JSON { "query": "<text_or_regex>", "path": "<dir>", "pattern": "string|regex", "maxResults": 50, "maxDepth": 4 }' });
      }
      const searchDir = resolvePath(req.body.path, reqPathOpts(req));
      const strictConfine = !ALLOW_FULL_FS || isViewerReq(req);
      if (strictConfine) {
        try {
          const real = await fsPromises.realpath(searchDir);
          if (!pathContained(WORKSPACE_ROOT, real)) return res.status(403).json({ error: 'Access denied: path outside workspace' });
        } catch { return res.status(404).json({ error: 'Path not found' }); }
      }
      const queryRaw = req.body.query;
      if (typeof queryRaw !== 'string' || queryRaw.length === 0 || queryRaw.length > 500) return res.status(400).json({ error: 'query must be string 1-500 chars' });
      const query = queryRaw;
      const isRegex = req.body.pattern === 'regex';
      let mR = parseInt(req.body.maxResults, 10);
      if (!Number.isFinite(mR) || mR < 1) mR = 50;
      const maxResults = Math.min(mR, 200);
      let mD = parseInt(req.body.maxDepth, 10);
      if (!Number.isFinite(mD) || mD < 1) mD = 4;
      const maxDepth = Math.min(mD, 4);
      const results = [];
      const MAX_FILE_SIZE = 10 * 1024 * 1024;
      const BINARY_CHECK_LEN = 4096;

      if (isRegex) {
        if (query.length > 200) return res.status(400).json({ error: 'regex too long max 200' });
        try { new RegExp(query, 'gi'); } catch { return res.status(400).json({ error: 'invalid regex pattern' }); }
        if (/\([^)]*[+*][^)]*\)\s*(?:[+*]|\{\d*,?\d*\})/.test(query)) {
          return res.status(400).json({ error: 'regex rejected: nested quantifiers can hang the server — use a literal search' });
        }
      }
      const SCAN_DEADLINE = Date.now() + 15000;
      const SCAN_CAP = 2 * 1024 * 1024;
      let searchError = null;

      // Fast path: use ripgrep for literal queries when installed (SIMD + parallel walk)
      if (!isRegex && hasRipgrep()) {
        try {
          const rgResults = await runRipgrepLiteral(searchDir, query, maxResults, maxDepth, SCAN_DEADLINE, strictConfine);
          return res.json({ results: rgResults, count: rgResults.length, query, path: searchDir });
        } catch {
          // Fall through to built-in parallel JS scanner
        }
      }

      const lowerQuery = query.toLowerCase();
      const regexSearchMod = isRegex ? require('./regex-search') : null;

      async function scanSingleFile(full, isSymlink) {
        if (results.length >= maxResults || searchError || Date.now() > SCAN_DEADLINE) return;
        let st;
        if (isSymlink) {
          let targetReal;
          try { targetReal = await fsPromises.realpath(full); } catch { return; }
          if (strictConfine && !pathContained(WORKSPACE_ROOT, targetReal)) return;
          try { st = await fsPromises.stat(full); } catch { return; }
        } else {
          try { st = await fsPromises.stat(full); } catch { return; }
        }
        if (!st || !st.isFile() || st.size === 0 || st.size > MAX_FILE_SIZE) return;
        const ext = path.extname(full).toLowerCase().slice(1);
        if (ext && BINARY_EXTS.has(ext)) return;

        // Single-open streaming read: check first 4KB for NUL bytes on chunk 0,
        // avoiding a separate open/read/close cycle per file.
        const stream = fs.createReadStream(full, { highWaterMark: 64 * 1024 });
        let firstChunk = true;
        let scanned = 0;
        let stopped = false;

        if (isRegex) {
          const chunks = [];
          try {
            for await (const buf of stream) {
              if (firstChunk) {
                firstChunk = false;
                if (buf.subarray(0, Math.min(buf.length, BINARY_CHECK_LEN)).includes(0)) return;
              }
              scanned += buf.length;
              if (scanned > SCAN_CAP || Date.now() > SCAN_DEADLINE || results.length >= maxResults) break;
              chunks.push(buf);
            }
          } finally { try { stream.destroy(); } catch {} }
          if (!chunks.length || results.length >= maxResults || Date.now() > SCAN_DEADLINE) return;
          const text = Buffer.concat(chunks).toString('utf8');
          const matches = await regexSearchMod.matchRegex(query, text, maxResults - results.length, Math.max(1, Math.min(1000, SCAN_DEADLINE - Date.now())));
          for (const match of matches) {
            if (results.length >= maxResults) break;
            results.push({ path: full, ...match });
          }
          return;
        }

        const { StringDecoder } = require('string_decoder');
        const decoder = new StringDecoder('utf8');
        let carry = '';
        let lineNo = 0;
        const checkLine = (line, num) => {
          const idx = line.toLowerCase().indexOf(lowerQuery);
          if (idx !== -1 && results.length < maxResults) {
            results.push({ path: full, line: num, column: idx, content: line.substring(0, 500) });
          }
        };
        try {
          for await (const buf of stream) {
            if (firstChunk) {
              firstChunk = false;
              if (buf.subarray(0, Math.min(buf.length, BINARY_CHECK_LEN)).includes(0)) { stopped = true; break; }
            }
            if (results.length >= maxResults || Date.now() > SCAN_DEADLINE) { stopped = true; break; }
            scanned += buf.length;
            if (scanned > SCAN_CAP) { stopped = true; break; }
            carry += decoder.write(buf);
            let nl;
            while ((nl = carry.indexOf('\n')) !== -1) {
              const line = carry.slice(0, nl);
              carry = carry.slice(nl + 1);
              lineNo++;
              checkLine(line, lineNo);
              if (results.length >= maxResults) { stopped = true; break; }
            }
            if (stopped) break;
            if (carry.length > 1024 * 1024) { carry = carry.slice(-500); }
          }
          if (!stopped) {
            carry += decoder.end();
            if (carry && results.length < maxResults) checkLine(carry, lineNo + 1);
          }
        } catch {}
        finally { try { stream.destroy(); } catch {} }
      }

      async function walkContentSearch(currentDir, depth) {
        if (depth > maxDepth || results.length >= maxResults || searchError || Date.now() > SCAN_DEADLINE) return;
        let entries;
        try { entries = await fsPromises.readdir(currentDir, { withFileTypes: true }); } catch { return; }
        const dirs = [];
        const files = [];
        for (const e of entries) {
          if (e.isDirectory()) {
            if (SEARCH_IGNORE_DIRS.has(e.name.toLowerCase())) continue;
            dirs.push(e);
          } else if (e.isFile() || e.isSymbolicLink()) {
            files.push(e);
          }
        }
        // Scan files in parallel with bounded concurrency (12)
        if (files.length) {
          await mapConcurrent(files, 12, async e => {
            if (results.length >= maxResults || searchError || Date.now() > SCAN_DEADLINE) return;
            try {
              await scanSingleFile(path.join(currentDir, e.name), e.isSymbolicLink());
            } catch (err) {
              if (err && err.code === 'REGEX_TIMEOUT') searchError = err;
            }
          });
        }
        for (const d of dirs) {
          if (results.length >= maxResults || searchError || Date.now() > SCAN_DEADLINE) break;
          const full = path.join(currentDir, d.name);
          if (strictConfine) {
            try {
              const lst = await fsPromises.lstat(full);
              if (lst.isSymbolicLink()) {
                const targetReal = await fsPromises.realpath(full);
                if (!pathContained(WORKSPACE_ROOT, targetReal)) continue;
              }
            } catch { continue; }
          }
          await walkContentSearch(full, depth + 1);
        }
      }

      await walkContentSearch(searchDir, 0);
      if (searchError) throw searchError;
      res.json({ results, count: results.length, query, path: searchDir });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // ── Batch zip (multiple sources) ──────────────────────────────────────
  app.post('/api/files/batch-zip', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!Array.isArray(req.body.sources) || req.body.sources.length === 0 || !req.body.destination) {
        console.warn('POST /api/files/batch-zip 400 — body requires { sources: [...], destination: "<path>" }. Example: { "sources": ["/a", "/b"], "destination": "/home/user/archive.zip" }');
        return res.status(400).json({ error: 'sources array and destination are required', usage: 'POST JSON { "sources": ["<path1>", ...], "destination": "<zip_path>" }' });
      }
      if (req.body.sources.length > 100) return res.status(400).json({ error: 'too many sources max 100' });
      let dest = await realPathAsync(req.body.destination);
      if (!ALLOW_FULL_FS && !pathContained(WORKSPACE_ROOT, dest)) return res.status(403).json({ error: 'Access denied: destination outside workspace' });
      const resolved = await Promise.all(req.body.sources.map(s => realPathAsync(s)));
      // Auto-rename if destination exists
      let counter = 1;
      const ext = '.zip';
      const origDest = dest;
      while (true) {
        try { await fsPromises.access(dest); } catch { break; }
        dest = origDest.replace(/(\.zip)?$/i, ` (${counter})${ext}`);
        if (!ALLOW_FULL_FS && !pathContained(WORKSPACE_ROOT, dest)) return res.status(403).json({ error: 'Access denied' });
        counter++;
        if (counter > 1000) return res.status(400).json({ error: 'too many existing zips' });
      }
      await fsPromises.mkdir(path.dirname(dest), { recursive: true });
      const entries = resolved.map(s => ({ fullPath: s, nameInZip: path.basename(s) }));
      await createZipArchive(entries, dest);
      invalidateDirCache(dest);
      res.json({ success: true, name: path.basename(dest), files: req.body.sources.length });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // ── Log tail (SSE) ────────────────────────────────────────────────────
  const _tailCounts = new Map();
  let _tailTotal = 0;
  const TAIL_MAX_GLOBAL = 20;
  const TAIL_MAX_PER_KEY = 5;
  app.get('/api/files/tail', readLimiter, checkPin, async (req, res) => {
    const tailKey = req.authToken ? ('t:' + crypto.createHash('sha256').update(String(req.authToken)).digest('hex').slice(0, 16)) : ('ip:' + (req.ip || 'open'));
    let slotClaimed = false;
    const releaseTailSlot = () => {
      if (!slotClaimed) return;
      slotClaimed = false;
      _tailTotal = Math.max(0, _tailTotal - 1);
      const n = (_tailCounts.get(tailKey) || 1) - 1;
      if (n <= 0) _tailCounts.delete(tailKey);
      else _tailCounts.set(tailKey, n);
    };
    try {
      if (!req.query.path) {
        res.status(400).json({ error: 'path is required' });
        return;
      }
      if (_tailTotal >= TAIL_MAX_GLOBAL || (_tailCounts.get(tailKey) || 0) >= TAIL_MAX_PER_KEY) {
        return res.status(429).json({ error: 'Too many active log tail streams' });
      }
      const p = await realPathAsync(req.query.path, reqPathOpts(req));
      const lines = Math.min(Math.max(1, parseInt(req.query.lines, 10) || 50), 500);
      const pollInterval = Math.min(60000, Math.max(500, parseInt(req.query.interval, 10) || 2000));

      const st = await fsPromises.stat(p);
      if (st.isDirectory()) { res.status(400).json({ error: 'cannot tail a directory' }); return; }
      if (st.size > 100 * 1024 * 1024) { res.status(413).json({ error: 'file too large to tail (max 100MB)' }); return; }

      slotClaimed = true;
      _tailTotal++;
      _tailCounts.set(tailKey, (_tailCounts.get(tailKey) || 0) + 1);

      res.setHeader('Content-Type', 'text/event-stream');
      res.setHeader('Cache-Control', 'no-cache');
      res.setHeader('Connection', 'keep-alive');
      res.setHeader('X-Accel-Buffering', 'no');
      res.flushHeaders();

      // Read only a bounded tail window. This used to readFile() the ENTIRE file
      // (up to 100MB) for the initial payload, and compared `content.length`
      // (characters) against stat.size (bytes), so multibyte logs resynced at the
      // wrong offset. Everything below is byte-offset based.
      const MAX_TAIL_BYTES = 64 * 1024;
      const readRange = async (start, len) => {
        if (len <= 0) return Buffer.alloc(0);
        const fd = await fsPromises.open(p, 'r');
        try {
          const buf = Buffer.alloc(len);
          await fd.read(buf, 0, len, start);
          return buf;
        } finally { await fd.close(); }
      };

      const initStart = Math.max(0, st.size - MAX_TAIL_BYTES);
      let initBuf = await readRange(initStart, st.size - initStart);
      if (initStart > 0 && initBuf.length > 0) {
        let skip = 0;
        while (skip < initBuf.length && (initBuf[skip] & 0xc0) === 0x80) skip++;
        if (skip > 0 && skip < initBuf.length) initBuf = initBuf.subarray(skip);
      }
      const tailLines = initBuf.toString('utf8').split('\n').slice(-lines);
      res.write(`data: ${JSON.stringify({ type: 'init', lines: tailLines, total: tailLines.length })}\n\n`);

      // Poll for changes
      const { StringDecoder } = require('string_decoder');
      let tailDecoder = new StringDecoder('utf8');
      let lastSize = st.size;
      let lastIdentity = `${st.dev}:${st.ino}:${st.birthtimeMs}`;
      let lastMtime = st.mtimeMs;
      let polling = false;
      let ticks = 0;
      const timer = setInterval(async () => {
        if (res.writableEnded || res.destroyed) { clearInterval(timer); releaseTailSlot(); return; }
        ticks++;
        if (polling || res.writableLength > MAX_TAIL_BYTES * 4) return;
        polling = true;
        try {
          const newSt = await fsPromises.stat(p);
          const identity = `${newSt.dev}:${newSt.ino}:${newSt.birthtimeMs}`;
          if (identity !== lastIdentity || newSt.size < lastSize || (newSt.size === lastSize && newSt.mtimeMs !== lastMtime)) {
            tailDecoder = new StringDecoder('utf8');
            const start = Math.max(0, newSt.size - MAX_TAIL_BYTES);
            const buf = await readRange(start, newSt.size - start);
            res.write(`data: ${JSON.stringify({ type: 'reset', reason: identity !== lastIdentity ? 'rotated' : 'rewritten', lines: buf.toString('utf8').split('\n').slice(-lines) })}\n\n`);
          } else if (newSt.size > lastSize) {
            // Cap each poll at MAX_TAIL_BYTES so a burst of writes can't allocate
            // an unbounded buffer; anything older than the window is skipped.
            const start = Math.max(lastSize, newSt.size - MAX_TAIL_BYTES);
            const buf = await readRange(start, newSt.size - start);
            lastSize = newSt.size;
            const text = tailDecoder.write(buf);
            if (text) res.write(`data: ${JSON.stringify({ type: 'data', lines: text })}\n\n`);
          } else if (ticks % 10 === 0) {
            res.write(': heartbeat\n\n');
          }
          lastSize = newSt.size; lastIdentity = identity; lastMtime = newSt.mtimeMs;
        } catch (err) {
          if (err && err.code === 'ENOENT') {
            try { res.write(`data: ${JSON.stringify({ type: 'deleted' })}\n\n`); } catch {}
            clearInterval(timer);
            releaseTailSlot();
            try { res.end(); } catch {}
          }
        } finally { polling = false; }
      }, pollInterval);

      req.on('close', () => { clearInterval(timer); releaseTailSlot(); });
    } catch (e) {
      releaseTailSlot();
      if (!res.headersSent) sendErr(res, e);
    }
  });

  // ── Clipboard (server-side staging) ───────────────────────────────────
  // Per-IP clipboard to prevent cross-user leak
  // Keyed by the authenticated session, not the socket address: behind a tunnel
  // every client's req.ip is 127.0.0.1, so an IP key handed one user's cut/copy
  // set to another. Entries also expire — they used to live until a restart.
  const clipboards = new Map(); // key -> { sources, action, createdAt, expiresAt }
  const CLIPBOARD_TTL_MS = 15 * 60 * 1000;
  const CLIPBOARD_MAX = 200;
  function clipboardKey(req) {
    const t = (req && req.authToken) || '';
    if (t) return 't:' + crypto.createHash('sha256').update(String(t)).digest('hex').slice(0, 32);
    return 'ip:' + ((req && req.ip) || 'default');
  }
  function getClipboard(key) {
    const now = Date.now();
    // Expire unconditionally: entries without sources used to linger forever
    // (skipped by the old `!v.sources` guard) and the map had no size cap.
    for (const [k, v] of clipboards) {
      if (!v) { clipboards.delete(k); continue; }
      if (v.expiresAt && now > v.expiresAt) { clipboards.delete(k); continue; }
      if ((!v.sources || !v.sources.length) && k !== key) clipboards.delete(k);
    }
    while (clipboards.size > CLIPBOARD_MAX) {
      const first = clipboards.keys().next().value;
      if (first === undefined) break;
      if (first === key) break;
      clipboards.delete(first);
    }
    if (!clipboards.has(key)) clipboards.set(key, { sources: [], action: null, createdAt: null, expiresAt: 0 });
    return clipboards.get(key);
  }

  app.get('/api/clipboard', readLimiter, checkPin, (req, res) => {
    const cb = getClipboard(clipboardKey(req));
    res.json({ clipboard: cb });
  });

  app.post('/api/clipboard', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!Array.isArray(req.body.sources) || req.body.sources.length === 0) {
        return res.status(400).json({ error: 'sources array is required' });
      }
      if (req.body.sources.length > 100) return res.status(400).json({ error: 'too many sources max 100' });
      const action = req.body.action === 'cut' ? 'cut' : 'copy';
      const key = clipboardKey(req);
      const sources = await Promise.all(req.body.sources.map(s => realPathAsync(s)));
      const clipboard = {
        sources,
        action,
        createdAt: new Date().toISOString(),
        expiresAt: Date.now() + CLIPBOARD_TTL_MS
      };
      clipboards.set(key, clipboard);
      while (clipboards.size > CLIPBOARD_MAX) {
        const first = clipboards.keys().next().value;
        if (first === undefined || first === key) break;
        clipboards.delete(first);
      }
      res.json({ clipboard, count: clipboard.sources.length });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/clipboard/paste', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!req.body.destination) return res.status(400).json({ error: 'destination is required' });
      const key = clipboardKey(req);
      const clipboard = getClipboard(key);
      if (!clipboard.sources.length) return res.status(400).json({ error: 'clipboard is empty' });
      const destDir = await realPathAsync(req.body.destination);
      const conflict = req.body.conflict || 'replace';
      const isCut = clipboard.action === 'cut';
      const results = await mapConcurrent(clipboard.sources, 8, async src => {
        try {
          const baseName = path.basename(src);
          const dst = path.join(destDir, baseName);
          if (!ALLOW_FULL_FS && !pathContained(WORKSPACE_ROOT, dst)) {
            return { path: src, success: false, error: 'Access denied: destination outside workspace' };
          }
          const result = await resolveCopyMove(src, dst, conflict, isCut);
          return { path: src, ...result };
        } catch (e) {
          return { path: src, success: false, error: errText(e) };
        }
      });
      invalidateDirCache(destDir);
      const pasteAction = clipboard.action;
      const succeeded = results.filter(r => r.success).length;
      const failed = results.filter(r => !r.success).length;
      if (clipboard.action === 'cut') {
        // Do not retry items that were actually moved; skipped items stay staged.
        clipboard.sources = results.filter(r => !r.success || r.skipped).map(r => r.path);
        if (!clipboard.sources.length) clipboards.delete(key);
      }
      res.json({ results, succeeded, failed, pasteAction });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.delete('/api/clipboard', writeLimiter, checkPin, requireWrite, (req, res) => {
    clipboards.set(clipboardKey(req), { sources: [], action: null, createdAt: null, expiresAt: 0 });
    res.json({ success: true });
  });

  // ── Live File Push (SSE) ────────────────────────────────────────────────
  // Maps clientId -> authToken owner so one session cannot mutate another's watch set.
  const watchClientOwners = new Map();
  app.get('/api/files/events', readLimiter, checkPin, (req, res) => {
    if (!fileWatcher) return res.status(501).json({ error: 'File watcher unavailable' });
    const clientId = crypto.randomBytes(12).toString('hex');
    const ownerKey = req.authToken || 'open';
    watchClientOwners.set(clientId, ownerKey);

    res.setHeader('Content-Type', 'text/event-stream');
    res.setHeader('Cache-Control', 'no-cache');
    res.setHeader('Connection', 'keep-alive');
    res.setHeader('X-Accel-Buffering', 'no');
    res.flushHeaders();

    const send = (event, payload) => {
      if (res.writableEnded || res.destroyed) return;
      try { res.write(`event: ${event}\ndata: ${JSON.stringify(payload)}\n\n`); } catch {}
    };

    fileWatcher.registerClient(clientId, send);
    const opts = reqPathOpts(req);
    let initDir = null;
    if (typeof req.query.dir === 'string' && req.query.dir) {
      try { initDir = resolvePath(req.query.dir, opts); } catch {}
    }
    const initFiles = [];
    if (typeof req.query.files === 'string' && req.query.files) {
      try {
        const parsed = req.query.files.startsWith('[') ? JSON.parse(req.query.files) : req.query.files.split(',');
        if (Array.isArray(parsed)) {
          for (const raw of parsed.slice(0, 16)) {
            if (typeof raw !== 'string' || !raw.trim()) continue;
            try { initFiles.push(resolvePath(raw.trim(), opts)); } catch {}
          }
        }
      } catch {}
    }
    const sub = (initDir || initFiles.length)
      ? fileWatcher.updateSubscription(clientId, { dir: initDir, files: initFiles })
      : { ok: true, watchedDirs: 0, fallback: false };
    send('ready', { clientId, watchedDirs: sub.watchedDirs, fallback: !!sub.fallback });

    const hb = setInterval(() => {
      if (res.writableEnded || res.destroyed) { clearInterval(hb); return; }
      try { res.write(': ping\n\n'); } catch {}
    }, 25000);
    if (hb.unref) hb.unref();

    req.on('close', () => {
      clearInterval(hb);
      watchClientOwners.delete(clientId);
      try { fileWatcher.unregisterClient(clientId); } catch {}
    });
  });

  app.post('/api/files/watch', readLimiter, checkPin, (req, res) => {
    if (!fileWatcher) return res.status(501).json({ error: 'File watcher unavailable' });
    const body = req.body || {};
    const clientId = typeof body.clientId === 'string' ? body.clientId.trim() : '';
    if (!clientId || !watchClientOwners.has(clientId)) {
      return res.status(404).json({ error: 'Unknown file-watch stream' });
    }
    const ownerKey = req.authToken || 'open';
    if (watchClientOwners.get(clientId) !== ownerKey) {
      return res.status(403).json({ error: 'Watcher stream belongs to another session' });
    }
    const opts = reqPathOpts(req);
    let safeDir = null;
    if (typeof body.dir === 'string' && body.dir.trim()) {
      try { safeDir = resolvePath(body.dir.trim(), opts); }
      catch (e) { return sendErr(res, e, 403); }
    }
    const safeFiles = [];
    if (Array.isArray(body.files)) {
      for (const raw of body.files.slice(0, 16)) {
        if (typeof raw !== 'string' || !raw.trim()) continue;
        try { safeFiles.push(resolvePath(raw.trim(), opts)); } catch {}
      }
    }
    const result = fileWatcher.updateSubscription(clientId, { dir: safeDir, files: safeFiles });
    res.json({ success: true, ...result });
  });

  // ── File search (fuzzy finder) ──────────────────────────────────────
  app.get('/api/search', searchLimiter, checkPin, async (req, res) => {
    let q = (req.query.q || '').trim().toLowerCase();
    if (!q || q.length < 1) return res.json({ results: [] });
    if (q.length > 200) q = q.slice(0, 200);
    const dir = req.query.path || WORKSPACE_ROOT;
    if (typeof dir !== 'string' || dir.length > 1024) return res.status(400).json({ error: 'path too long' });

    try {
      const searchDir = resolvePath(dir, reqPathOpts(req));
      const strictConfine = !ALLOW_FULL_FS || isViewerReq(req);
      if (strictConfine) {
        try {
          const real = await fsPromises.realpath(searchDir);
          if (!pathContained(WORKSPACE_ROOT, real)) return res.status(403).json({ error: 'Access denied: path outside workspace' });
        } catch { return res.status(404).json({ error: 'Path not found' }); }
      }
      const maxResults = 50;
      const results = [];
      const maxDepth = 4;

      await asyncSafeWalk(searchDir, 0, maxDepth, q, results, maxResults, null, strictConfine);
      res.json({ results });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // ── Terminal Path Link Resolution ───────────────────────────────────
  app.get('/api/files/resolve', readLimiter, checkPin, async (req, res) => {
    try {
      const rawPath = typeof req.query.path === 'string' ? req.query.path.trim() : '';
      const rawCwd = typeof req.query.cwd === 'string' ? req.query.cwd.trim() : '';
      if (!rawPath || rawPath.length > 1024 || rawPath.includes('\0')) {
        return res.status(400).json({ error: 'Invalid path' });
      }
      const opts = reqPathOpts(req);
      let baseDir = WORKSPACE_ROOT;
      if (rawCwd) {
        try { baseDir = resolvePath(rawCwd, opts); } catch {}
      }
      const candidate = path.isAbsolute(rawPath) ? rawPath : path.resolve(baseDir, rawPath);
      const safe = resolvePath(candidate, opts);
      const real = await realPathAsync(safe, opts);
      const st = await fsPromises.stat(real);
      res.json({
        success: true,
        exists: true,
        path: real,
        isFile: st.isFile(),
        isDir: st.isDirectory(),
        size: st.size,
      });
    } catch (e) {
      if (e && e.status === 403) return sendErr(res, e, 403);
      res.json({ success: true, exists: false });
    }
  });

  // ── Allowlisted Save-Time Diagnostics (LSP-Lite) ────────────────────
  const _missingLinters = new Set();
  function runAllowlistedLinter(cmd, args, cwd) {
    if (_missingLinters.has(cmd)) return Promise.resolve({ code: 127, stdout: '', stderr: '' });
    return new Promise(resolve => {
      let stdout = '';
      let stderr = '';
      let done = false;
      let child;
      let killTimer;
      const finish = (code) => {
        if (done) return;
        done = true;
        if (killTimer) clearTimeout(killTimer);
        resolve({ code: code ?? 0, stdout, stderr });
      };
      try {
        child = execFile(cmd, args, { cwd, timeout: 4000, maxBuffer: 512 * 1024, windowsHide: true }, (err, out, errOut) => {
          if (err && err.code === 'ENOENT' && (cmd === 'ruff' || cmd === 'shellcheck')) {
            _missingLinters.add(cmd);
          }
          stdout = String(out || '');
          stderr = String(errOut || '');
          finish(err && typeof err.code === 'number' ? err.code : (err ? 1 : 0));
        });
      } catch (e) {
        if (e && e.code === 'ENOENT' && (cmd === 'ruff' || cmd === 'shellcheck')) {
          _missingLinters.add(cmd);
        }
        finish(1);
      }
      killTimer = setTimeout(() => {
        try { if (child && child.exitCode == null) child.kill('SIGKILL'); } catch {}
        finish(1);
      }, 4200);
      if (killTimer.unref) killTimer.unref();
    });
  }

  app.post('/api/files/diagnostics', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      const target = req.body && typeof req.body.path === 'string' ? req.body.path.trim() : '';
      if (!target || target.length > 1024) return res.status(400).json({ error: 'path required' });
      const opts = reqPathOpts(req);
      const resolved = await realPathAsync(resolvePath(target, opts), opts);
      const st = await fsPromises.stat(resolved).catch(() => null);
      if (!st || !st.isFile()) return res.status(404).json({ error: 'File not found' });

      const ext = path.extname(resolved).toLowerCase();
      const cwd = path.dirname(resolved);
      const diagnostics = [];

      if (['.js', '.jsx', '.mjs', '.cjs', '.ts', '.tsx'].includes(ext)) {
        // Quick syntax check for plain JS files via node --check; optional eslint if local binary exists
        if (['.js', '.mjs', '.cjs'].includes(ext)) {
          const chk = await runAllowlistedLinter(process.execPath, ['--check', resolved], cwd);
          if (chk.code !== 0 && chk.stderr) {
            const lm = chk.stderr.match(/:(\d+)/);
            const lines = chk.stderr.trim().split(/\r?\n/);
            const msg = lines.find(l => /SyntaxError|Error:/i.test(l)) || lines[lines.length - 1] || 'Syntax error';
            diagnostics.push({ line: lm ? Number(lm[1]) : 1, col: 1, severity: 'error', message: msg.slice(0, 240), source: 'node' });
          }
        }
        // Only run project-local ESLint when explicitly opted in, because
        // untrusted repos can execute arbitrary JS via .eslintrc.js or plugins.
        if (process.env.WEBTUN_ALLOW_LOCAL_LINTERS === 'true') {
          const binName = os.platform() === 'win32' ? 'eslint.cmd' : 'eslint';
          let localEslint = null;
          let searchDir = cwd;
          for (let i = 0; i < 8; i++) {
            const candidate = path.join(searchDir, 'node_modules', '.bin', binName);
            if (fs.existsSync(candidate)) { localEslint = candidate; break; }
            const parent = path.dirname(searchDir);
            if (parent === searchDir || (!ALLOW_FULL_FS && !pathContained(WORKSPACE_ROOT, parent))) break;
            searchDir = parent;
          }
          if (localEslint) {
            const es = await runAllowlistedLinter(localEslint, ['--format', 'json', '--no-ignore', resolved], searchDir);
            try {
              const parsed = JSON.parse(es.stdout);
              if (Array.isArray(parsed) && parsed[0] && Array.isArray(parsed[0].messages)) {
                for (const m of parsed[0].messages.slice(0, 40)) {
                  diagnostics.push({
                    line: Math.max(1, Number(m.line) || 1),
                    col: Math.max(1, Number(m.column) || 1),
                    severity: m.severity === 2 ? 'error' : 'warning',
                    message: String(m.message || '').slice(0, 240),
                    source: 'eslint',
                  });
                }
              }
            } catch {}
          }
        }
      } else if (ext === '.json') {
        if (st.size <= 1024 * 1024) {
          let raw = '';
          try {
            raw = await fsPromises.readFile(resolved, 'utf8');
            JSON.parse(raw);
          } catch (je) {
            const msg = (je && je.message) ? String(je.message) : 'Invalid JSON';
            let line = 1;
            const posM = msg.match(/position\s+(\d+)/i);
            if (posM && raw) {
              line = raw.slice(0, Number(posM[1])).split(/\r?\n/).length;
            } else {
              const lineM = msg.match(/line\s+(\d+)/i);
              if (lineM) line = Number(lineM[1]) || 1;
            }
            diagnostics.push({ line: Math.max(1, line), col: 1, severity: 'error', message: msg.slice(0, 240), source: 'json' });
          }
        }
      } else if (ext === '.py') {
        const rf = await runAllowlistedLinter('ruff', ['check', '--output-format', 'json', resolved], cwd);
        let parsedRuff = false;
        try {
          const parsed = JSON.parse(rf.stdout);
          if (Array.isArray(parsed)) {
            parsedRuff = true;
            for (const m of parsed.slice(0, 40)) {
              diagnostics.push({
                line: Math.max(1, Number(m.location && m.location.row) || 1),
                col: Math.max(1, Number(m.location && m.location.column) || 1),
                severity: 'warning',
                message: String(m.message || '').slice(0, 240),
                source: 'ruff',
              });
            }
          }
        } catch {}
        if (!parsedRuff) {
          const pyBin = os.platform() === 'win32' ? 'python' : 'python3';
          const py = await runAllowlistedLinter(pyBin, ['-B', '-m', 'py_compile', resolved], cwd);
          if (py.code !== 0 && py.stderr) {
            const lm = py.stderr.match(/line\s+(\d+)/i);
            const lines = py.stderr.trim().split(/\r?\n/);
            const msg = lines.find(l => /SyntaxError|IndentationError|TabError|Error:/i.test(l)) || lines[lines.length - 1] || 'Syntax error';
            diagnostics.push({ line: lm ? Number(lm[1]) : 1, col: 1, severity: 'error', message: msg.slice(0, 240), source: 'python' });
          }
        }
      } else if (['.sh', '.bash'].includes(ext)) {
        const sc = await runAllowlistedLinter('shellcheck', ['-f', 'json', resolved], cwd);
        let parsedSc = false;
        try {
          const parsed = JSON.parse(sc.stdout);
          if (Array.isArray(parsed)) {
            parsedSc = true;
            for (const m of parsed.slice(0, 40)) {
              diagnostics.push({
                line: Math.max(1, Number(m.line) || 1),
                col: Math.max(1, Number(m.column) || 1),
                severity: m.level === 'error' ? 'error' : 'warning',
                message: String(m.message || '').slice(0, 240),
                source: 'shellcheck',
              });
            }
          }
        } catch {}
        if (!parsedSc && os.platform() !== 'win32') {
          const sh = await runAllowlistedLinter('bash', ['-n', resolved], cwd);
          if (sh.code !== 0 && sh.stderr) {
            const lm = sh.stderr.match(/line\s+(\d+)/i);
            const lines = sh.stderr.trim().split(/\r?\n/);
            const msg = lines[lines.length - 1] || 'Syntax error';
            diagnostics.push({ line: lm ? Number(lm[1]) : 1, col: 1, severity: 'error', message: msg.slice(0, 240), source: 'bash' });
          }
        }
      }

      res.json({ success: true, path: resolved, diagnostics });
    } catch (e) {
      sendErr(res, e);
    }
  });
}

module.exports = { registerFileRoutes };
