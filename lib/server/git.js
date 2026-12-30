'use strict';

const fs = require('fs');
const fsPromises = fs.promises;
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { spawnRead: spawnProcess } = require('./process');
const { sendErr, gitErrText, gitErrStatus } = require('./errors');

function registerGitRoutes(options) {
  const { app, checkPin, rateLimiter, paths, workspaceRoot: WORKSPACE_ROOT, allowFullFs: ALLOW_FULL_FS } = options;
  const readLimiter = options.readRateLimiter || rateLimiter;
  const writeLimiter = options.writeRateLimiter || rateLimiter;
  const { resolvePath, pathContained } = paths;
  const requireRole = typeof options.requireRole === 'function' ? options.requireRole : () => (_req, _res, next) => next();
  const isViewerReq = typeof options.isViewerReq === 'function' ? options.isViewerReq : () => false;
  const logAudit = typeof options.logAudit === 'function' ? options.logAudit : () => {};
  const requireWrite = requireRole('operator', 'admin');

  // Treat file selections as literal names, including Git pathspec metacharacters.
  const spawnRead = (command, args, opts) => spawnProcess(command, ['--literal-pathspecs', ...args], opts);
  // Read-only git helper: avoids optional index locks so concurrent reads never block or serialize.
  const spawnGitRead = (root, args, opts) => spawnProcess('git', ['--no-optional-locks', '--literal-pathspecs', '-C', root, ...args], opts);

  // ── Git availability probe ────────────────────────────────────────────
  let GIT_STATE = null; // null = unchecked, 'ok' | 'missing'
  function gitAvailable() {
    if (GIT_STATE) return GIT_STATE === 'ok';
    try {
      execFileSync('git', ['--version'], { stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 });
      GIT_STATE = 'ok';
    } catch { GIT_STATE = 'missing'; }
    return GIT_STATE === 'ok';
  }

  // ── Pure-JS ref name validation (git-check-ref-format rules) ──────────
  function isValidGitRefName(name, isBranch) {
    if (typeof name !== 'string') return false;
    const s = name.trim();
    if (!s || s.length > (isBranch ? 100 : 200)) return false;
    if (s.startsWith('-') || s.startsWith('/') || s.endsWith('/') || s.endsWith('.')) return false;
    if (s === '@' || s.includes('..') || s.includes('//') || s.includes('@{') || s.includes('\\')) return false;
    if (/[\x00-\x1f\x7f ~^:?*[]/.test(s)) return false;
    const parts = s.split('/');
    for (const part of parts) {
      if (!part || part.startsWith('.') || part.endsWith('.lock')) return false;
    }
    if (isBranch && s === 'HEAD') return false;
    return true;
  }

  function assertSafeBranch(_root, name) {
    if (!isValidGitRefName(name, true)) {
      const e = new Error('invalid branch name'); e.status = 400; throw e;
    }
    return name.trim();
  }

  function assertSafeTag(_root, name) {
    if (!isValidGitRefName(name, false)) {
      const e = new Error('invalid tag name'); e.status = 400; throw e;
    }
    return name.trim();
  }

  // ── Pure-FS Repo Root & .git Dir Discovery (with 5s cache) ────────────
  // Replaces spawning `git rev-parse --show-toplevel` and `--absolute-git-dir`
  // on every single request (~0.08ms vs ~8-15ms per spawn).
  const _gitRootCache = new Map();
  const _gitMetaCache = new Map();
  const _hunkCache = new Map();
  const _repoEpoch = new Map();

  function invalidateGitCache(root) {
    if (!root) {
      _gitMetaCache.clear();
      _hunkCache.clear();
      return;
    }
    _repoEpoch.set(root, (_repoEpoch.get(root) || 0) + 1);
    const prefix = root + '|';
    for (const k of _gitMetaCache.keys()) {
      if (k.startsWith(prefix)) _gitMetaCache.delete(k);
    }
    for (const k of _hunkCache.keys()) {
      if (k.startsWith(prefix)) _hunkCache.delete(k);
    }
  }

  async function resolveGitDirs(rootDir, confine = false) {
    const dotGit = path.join(rootDir, '.git');
    let st;
    try { st = await fsPromises.lstat(dotGit); } catch { return null; }
    let gitDir;
    if (st.isDirectory()) {
      gitDir = dotGit;
    } else if (st.isFile()) {
      const txt = await fsPromises.readFile(dotGit, 'utf8');
      const m = txt.match(/^gitdir:\s*(.+?)\s*$/m);
      if (!m) return null;
      gitDir = path.resolve(rootDir, m[1]);
    } else {
      return null;
    }
    let commonDir = gitDir;
    try {
      const cdTxt = (await fsPromises.readFile(path.join(gitDir, 'commondir'), 'utf8')).trim();
      if (cdTxt) commonDir = path.resolve(gitDir, cdTxt);
    } catch {}
    if (!ALLOW_FULL_FS || confine) {
      let realGitDir = gitDir;
      let realCommonDir = commonDir;
      try { realGitDir = await fsPromises.realpath(gitDir); } catch {}
      try { realCommonDir = await fsPromises.realpath(commonDir); } catch {}
      if (!pathContained(WORKSPACE_ROOT, realGitDir) || !pathContained(WORKSPACE_ROOT, realCommonDir)) {
        return null;
      }
    }
    return { gitDir, commonDir };
  }

  async function gitRepoInfoFor(dir, confine = false) {
    const resolved = resolvePath(dir, confine ? { confine: true } : undefined);
    const now = Date.now();
    const cached = _gitRootCache.get(resolved);
    if (cached && now - cached.at < 5000) {
      if (cached.notRepo) {
        const e = new Error('not a git repository'); e.status = 404; throw e;
      }
      if ((!ALLOW_FULL_FS || confine) && !pathContained(WORKSPACE_ROOT, cached.root)) {
        const e = new Error('Access denied: repo outside workspace'); e.status = 403; throw e;
      }
      return cached;
    }

    // Walk up from resolved (or its dirname if resolved is a file) looking for .git
    let cur = resolved;
    try {
      const st = await fsPromises.stat(cur);
      if (!st.isDirectory()) cur = path.dirname(cur);
    } catch {
      cur = path.dirname(cur);
    }

    let foundRoot = null;
    let dirs = null;
    const visited = new Set();
    while (cur && !visited.has(cur)) {
      visited.add(cur);
      const d = await resolveGitDirs(cur, confine);
      if (d) {
        foundRoot = cur;
        dirs = d;
        break;
      }
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
    }

    if (!foundRoot && process.env.GIT_DIR) {
      try {
        const rawRoot = (await spawnRead('git', ['-C', resolved, 'rev-parse', '--show-toplevel'])).trim().split('\n')[0];
        if (rawRoot) {
          foundRoot = rawRoot;
          const gd = (await spawnRead('git', ['-C', rawRoot, 'rev-parse', '--absolute-git-dir'])).trim();
          dirs = { gitDir: gd, commonDir: gd };
        }
      } catch {}
    }

    if (!foundRoot || !dirs) {
      _gitRootCache.set(resolved, { at: now, notRepo: true });
      if (_gitRootCache.size > 128) _gitRootCache.delete(_gitRootCache.keys().next().value);
      const e = new Error('not a git repository'); e.status = 404; throw e;
    }

    // Match git's canonical path (resolves symlinks like /var -> /private/var)
    let canonicalRoot = foundRoot;
    try { canonicalRoot = await fsPromises.realpath(foundRoot); } catch {}
    if ((!ALLOW_FULL_FS || confine) && !pathContained(WORKSPACE_ROOT, canonicalRoot) && !pathContained(WORKSPACE_ROOT, foundRoot)) {
      const e = new Error('Access denied: repo outside workspace'); e.status = 403; throw e;
    }

    const info = { at: now, root: canonicalRoot, gitDir: dirs.gitDir, commonDir: dirs.commonDir };
    _gitRootCache.set(resolved, info);
    if (_gitRootCache.size > 128) _gitRootCache.delete(_gitRootCache.keys().next().value);
    return info;
  }

  async function gitRootFor(dir, confine = false) {
    return (await gitRepoInfoFor(dir, confine)).root;
  }

  // ── Pure-FS .git readers & fingerprint cache ──────────────────────────
  async function statMtime(p) {
    try { const s = await fsPromises.stat(p); return `${Math.floor(s.mtimeMs)}:${s.size}`; } catch { return '0'; }
  }

  async function repoFingerprint(info) {
    const ep = _repoEpoch.get(info.root) || 0;
    const [headM, idxM, packedM, headsM, tagsM, stashM, cfgM] = await Promise.all([
      statMtime(path.join(info.gitDir, 'HEAD')),
      statMtime(path.join(info.gitDir, 'index')),
      statMtime(path.join(info.commonDir, 'packed-refs')),
      statMtime(path.join(info.commonDir, 'refs', 'heads')),
      statMtime(path.join(info.commonDir, 'refs', 'tags')),
      statMtime(path.join(info.commonDir, 'logs', 'refs', 'stash')),
      statMtime(path.join(info.commonDir, 'config')),
    ]);
    return `${ep}|${headM}|${idxM}|${packedM}|${headsM}|${tagsM}|${stashM}|${cfgM}`;
  }

  function cacheGet(key, fp) {
    const rec = _gitMetaCache.get(key);
    if (rec && rec.fp === fp) return rec.val;
    return undefined;
  }

  function cacheSet(key, fp, val) {
    _gitMetaCache.set(key, { fp, val });
    if (_gitMetaCache.size > 256) _gitMetaCache.delete(_gitMetaCache.keys().next().value);
    return val;
  }

  async function gitOperationFast(info) {
    const exists = name => fsPromises.stat(path.join(info.gitDir, name)).then(() => true, () => false);
    const [rm, ra, mh] = await Promise.all([exists('rebase-merge'), exists('rebase-apply'), exists('MERGE_HEAD')]);
    if (rm || ra) return 'rebase';
    if (mh) return 'merge';
    return null;
  }

  async function readHeadHashFast(info) {
    try {
      const headRaw = (await fsPromises.readFile(path.join(info.gitDir, 'HEAD'), 'utf8')).trim();
      if (/^[0-9a-f]{40}$/i.test(headRaw)) return headRaw;
      if (headRaw.startsWith('ref:')) {
        const ref = headRaw.slice(4).trim();
        try {
          const sha = (await fsPromises.readFile(path.join(info.commonDir, ref), 'utf8')).trim();
          if (/^[0-9a-f]{40}$/i.test(sha)) return sha;
        } catch {}
        try {
          const packed = await fsPromises.readFile(path.join(info.commonDir, 'packed-refs'), 'utf8');
          const lines = packed.split('\n');
          for (const l of lines) {
            if (!l || l[0] === '#' || l[0] === '^') continue;
            const sp = l.indexOf(' ');
            if (sp === 40 && l.slice(41).trim() === ref) return l.slice(0, 40);
          }
        } catch {}
      }
    } catch {}
    return null;
  }

  async function readStashesFast(info) {
    try {
      const raw = await fsPromises.readFile(path.join(info.commonDir, 'logs', 'refs', 'stash'), 'utf8');
      const lines = raw.split('\n').filter(Boolean);
      const stashes = [];
      for (let i = lines.length - 1, idx = 0; i >= 0; i--, idx++) {
        const tab = lines[i].indexOf('\t');
        const message = tab !== -1 ? lines[i].slice(tab + 1) : '';
        stashes.push({ index: idx, ref: `stash@{${idx}}`, message });
      }
      return stashes;
    } catch (e) {
      if (e && e.code === 'ENOENT') return [];
      // Fallback to git if unreadable
      try {
        const raw = await spawnGitRead(info.root, ['stash', 'list', '--format=%gd%x1f%gs']);
        return raw.split('\n').filter(Boolean).map((l, idx) => {
          const [ref, ...msg] = l.split('\x1f');
          return { index: idx, ref, message: msg.join('\x1f') };
        });
      } catch { return []; }
    }
  }

  async function hasAnyTagsFast(info) {
    try {
      const loose = await fsPromises.readdir(path.join(info.commonDir, 'refs', 'tags'));
      if (loose.length > 0) return true;
    } catch {}
    try {
      const packed = await fsPromises.readFile(path.join(info.commonDir, 'packed-refs'), 'utf8');
      if (packed.includes(' refs/tags/')) return true;
    } catch {}
    return false;
  }

  function parseGitNumstat(raw) {
    const map = new Map();
    const records = (raw || '').split('\0');
    for (let i = 0; i < records.length; i++) {
      const line = records[i];
      if (!line) continue;
      const match = /^(\d+|-)\t(\d+|-)\t([\s\S]*)$/.exec(line);
      if (!match) continue;
      const [, aRaw, dRaw] = match;
      let p = match[3];
      if (!p) { i++; p = records[++i]; }
      if (!p) continue;
      if (aRaw === '-' || dRaw === '-') { map.set(p, { binary: true }); continue; }
      const added = parseInt(aRaw, 10), deleted = parseInt(dRaw, 10);
      if (isNaN(added) || isNaN(deleted)) continue;
      const prev = map.get(p);
      if (prev && !prev.binary) map.set(p, { added: prev.added + added, deleted: prev.deleted + deleted });
      else map.set(p, { added, deleted });
    }
    return map;
  }

  // Line-count untracked files so new files show as "+N" like GitHub.
  // Capped: max 100 files, skip dirs / files >1MB / unreadable / likely binary.
  async function countUntrackedLines(root, files) {
    const out = new Map();
    const capped = (files || []).slice(0, 100);
    await Promise.all(capped.map(async (f) => {
      try {
        if (!f || /[/\\]$/.test(f)) return;
        const abs = path.resolve(root, f);
        if (!pathContained(root, abs)) return;
        const st = await fsPromises.stat(abs);
        if (!st.isFile() || st.size > 1024 * 1024) return;
        const buf = await fsPromises.readFile(abs);
        if (buf.includes(0)) return; // binary
        let lines = 0;
        for (let i = 0; i < buf.length; i++) {
          if (buf[i] === 0x0a) lines++;
        }
        if (buf.length > 0 && buf[buf.length - 1] !== 0x0a) lines++;
        out.set(f, lines);
      } catch {}
    }));
    return out;
  }

  // Parse `git status --porcelain=v2 --branch -z` output (single spawn includes
  // branch name, detached OID, upstream, ahead/behind, staged/unstaged/unmerged/untracked).
  function parseGitStatusV2(raw) {
    const records = (raw || '').split('\0');
    let branch = '?', detached = false, ahead = 0, behind = 0, upstream = '', oid = '';
    const staged = [], unstaged = [], untracked = [], unmerged = [];

    for (let i = 0; i < records.length; i++) {
      const rec = records[i];
      if (!rec) continue;
      if (rec.startsWith('# ')) {
        if (rec.startsWith('# branch.oid ')) {
          oid = rec.slice(13).trim();
        } else if (rec.startsWith('# branch.head ')) {
          const h = rec.slice(14).trim();
          if (h === '(detached)') {
            detached = true;
            branch = '(detached)';
          } else {
            branch = h;
          }
        } else if (rec.startsWith('# branch.upstream ')) {
          upstream = rec.slice(18).trim();
        } else if (rec.startsWith('# branch.ab ')) {
          const m = rec.slice(12).match(/^\+(\d+)\s+-(\d+)/);
          if (m) {
            ahead = parseInt(m[1], 10);
            behind = parseInt(m[2], 10);
          }
        }
        continue;
      }
      const kind = rec[0];
      if (kind === '?') {
        const p = rec.slice(2);
        if (p) untracked.push({ path: p });
      } else if (kind === '1') {
        // 1 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <path>
        const x = rec[2], y = rec[3];
        // Skip 8 space-separated fields to get path (which itself may contain spaces)
        let pos = 0;
        for (let sp = 0; sp < 8 && pos !== -1; sp++) pos = rec.indexOf(' ', pos) + 1;
        const p = pos > 0 ? rec.slice(pos) : '';
        if (!p) continue;
        const entry = { path: p, x: x === '.' ? ' ' : x, y: y === '.' ? ' ' : y };
        if (entry.x !== ' ') staged.push(entry);
        if (entry.y !== ' ') unstaged.push(entry);
      } else if (kind === '2') {
        // 2 <XY> <sub> <mH> <mI> <mW> <hH> <hI> <X><score> <path>\0<origPath>
        const x = rec[2], y = rec[3];
        let pos = 0;
        for (let sp = 0; sp < 9 && pos !== -1; sp++) pos = rec.indexOf(' ', pos) + 1;
        const p = pos > 0 ? rec.slice(pos) : '';
        const origPath = records[++i] || '';
        if (!p) continue;
        const entry = { path: p, x: x === '.' ? ' ' : x, y: y === '.' ? ' ' : y, originalPath: origPath };
        if (entry.x !== ' ') staged.push(entry);
        if (entry.y !== ' ') unstaged.push(entry);
      } else if (kind === 'u') {
        // u <XY> <sub> <m1> <m2> <m3> <mW> <h1> <h2> <h3> <path>
        const x = rec[2], y = rec[3];
        let pos = 0;
        for (let sp = 0; sp < 10 && pos !== -1; sp++) pos = rec.indexOf(' ', pos) + 1;
        const p = pos > 0 ? rec.slice(pos) : '';
        if (!p) continue;
        unmerged.push({ path: p, x, y });
      }
    }

    if (detached && oid && oid !== '(initial)') {
      branch = oid.slice(0, 7) + ' (detached)';
    }
    return { branch, detached, ahead, behind, upstream, staged, unstaged, untracked, unmerged };
  }

  async function computeGitStatus(info) {
    const [raw, stashes, operation] = await Promise.all([
      spawnGitRead(info.root, ['status', '--porcelain=v2', '--branch', '-z'], { timeout: 60000 }),
      readStashesFast(info),
      gitOperationFast(info),
    ]);
    const st = parseGitStatusV2(raw);

    // Only spawn diff --numstat when there are actually unstaged/staged files!
    const needUnstaged = st.unstaged.length > 0;
    const needStaged = st.staged.length > 0;
    const needUntracked = st.untracked.length > 0;

    if (needUnstaged || needStaged || needUntracked) {
      const [unstagedRaw, stagedRaw, lineCounts] = await Promise.all([
        needUnstaged ? spawnGitRead(info.root, ['diff', '--numstat', '-z'], { timeout: 60000 }).catch(() => '') : Promise.resolve(''),
        needStaged ? spawnGitRead(info.root, ['diff', '--cached', '--numstat', '-z'], { timeout: 60000 }).catch(() => '') : Promise.resolve(''),
        needUntracked ? countUntrackedLines(info.root, st.untracked.map(e => e.path)).catch(() => new Map()) : Promise.resolve(new Map()),
      ]);
      if (needUnstaged && unstagedRaw) {
        const unstagedMap = parseGitNumstat(unstagedRaw);
        for (const e of st.unstaged) {
          const s = unstagedMap.get(e.path);
          if (s && s.binary) e.binary = true;
          else if (s) { e.added = s.added; e.deleted = s.deleted; }
        }
      }
      if (needStaged && stagedRaw) {
        const stagedMap = parseGitNumstat(stagedRaw);
        for (const e of st.staged) {
          const s = stagedMap.get(e.path);
          if (s && s.binary) e.binary = true;
          else if (s) { e.added = s.added; e.deleted = s.deleted; }
        }
      }
      if (needUntracked) {
        for (const e of st.untracked) {
          if (lineCounts.has(e.path)) { e.added = lineCounts.get(e.path); e.deleted = 0; }
        }
      }
    }

    let totalAdded = 0, totalDeleted = 0;
    for (const e of st.staged) {
      if (typeof e.added === 'number') totalAdded += e.added;
      if (typeof e.deleted === 'number') totalDeleted += e.deleted;
    }
    for (const e of st.unstaged) {
      if (typeof e.added === 'number') totalAdded += e.added;
      if (typeof e.deleted === 'number') totalDeleted += e.deleted;
    }
    for (const e of st.untracked) {
      if (typeof e.added === 'number') totalAdded += e.added;
      if (typeof e.deleted === 'number') totalDeleted += e.deleted;
    }
    st.totalAdded = totalAdded;
    st.totalDeleted = totalDeleted;
    st.stashCount = stashes.length;
    st.operation = operation;
    return { git: true, isRepo: true, root: info.root, ...st };
  }

  async function getBranchesData(info, fp) {
    const key = `${info.root}|branches`;
    const hit = cacheGet(key, fp);
    if (hit) return hit;
    const raw = await spawnGitRead(info.root, ['branch', '--format=%(refname:short)%1f%(HEAD)%1f%(upstream:short)']);
    const branches = raw.split('\n').filter(Boolean).map(l => {
      const [name, head, upstream] = l.split('\x1f');
      return { name, current: head === '*', upstream: upstream || '' };
    });
    return cacheSet(key, fp, branches);
  }

  async function getLogData(info, fp, n, skip) {
    const key = `${info.root}|log|${n}|${skip}`;
    const hit = cacheGet(key, fp);
    if (hit) return hit;
    let raw = '';
    try {
      raw = await spawnGitRead(info.root, ['log', '-n', String(n + 1), '--skip=' + skip, '--format=%H%x1f%h%x1f%an%x1f%ad%x1f%s', '--date=short']);
    } catch (e) {
      // Unborn branch (no commits yet) — return empty commits instead of 500
      const msg = String((e && e.stderr) || (e && e.message) || '');
      if (/does not have any commits yet/i.test(msg)) {
        return cacheSet(key, fp, { commits: [], hasMore: false, next: skip });
      }
      throw e;
    }
    const commits = raw.split('\n').filter(Boolean).map(l => {
      const [hash, short, author, date, ...subj] = l.split('\x1f');
      return { hash, short, author, date, subject: subj.join('\x1f') };
    });
    return cacheSet(key, fp, { commits: commits.slice(0, n), hasMore: commits.length > n, next: skip + Math.min(commits.length, n) });
  }

  async function getTagsData(info, fp) {
    const key = `${info.root}|tags`;
    const hit = cacheGet(key, fp);
    if (hit) return hit;
    if (!(await hasAnyTagsFast(info))) {
      return cacheSet(key, fp, []);
    }
    const raw = await spawnGitRead(info.root, ['tag', '--list', '--sort=-creatordate']);
    const tags = raw.split('\n').map(t => t.trim()).filter(Boolean).slice(0, 50);
    return cacheSet(key, fp, tags);
  }

  async function gitIdentityFor(info, fp) {
    const globalCfgM = await statMtime(path.join(os.homedir(), '.gitconfig'));
    const fullFp = `${fp}|${globalCfgM}`;
    const key = `${info.root}|identity`;
    const hit = cacheGet(key, fullFp);
    if (hit) return hit;
    let name = '', email = '';
    try {
      const raw = await spawnGitRead(info.root, ['config', '--get-regexp', '^user\\.(name|email)$']);
      for (const line of raw.split('\n')) {
        if (!line) continue;
        const sp = line.indexOf(' ');
        if (sp === -1) continue;
        const k = line.slice(0, sp).toLowerCase();
        const v = line.slice(sp + 1).trim();
        if (k === 'user.name') name = v;
        else if (k === 'user.email') email = v;
      }
    } catch {}
    return cacheSet(key, fullFp, { name, email });
  }

  function sendJsonWithEtag(req, res, payload) {
    const body = JSON.stringify(payload);
    const etag = 'W/"' + crypto.createHash('sha1').update(body).digest('base64url').slice(0, 22) + '"';
    res.setHeader('ETag', etag);
    res.setHeader('Cache-Control', 'no-cache');
    if (req.headers['if-none-match'] === etag) return res.status(304).end();
    res.setHeader('Content-Type', 'application/json; charset=utf-8');
    res.send(body);
  }

  // ── Consolidated Git Summary (1 HTTP call for the entire Git panel) ───
  app.get('/api/git/summary', readLimiter, checkPin, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      let info;
      try { info = await gitRepoInfoFor(req.query.path, isViewerReq(req)); }
      catch (e) {
        if (e.status === 404) return res.json({ git: true, isRepo: false });
        throw e;
      }
      let n = parseInt(req.query.n, 10);
      if (isNaN(n) || n < 1) n = 10;
      if (n > 20) n = 20;
      const fp = await repoFingerprint(info);
      const [status, branches, stashes, logData, identity, tags] = await Promise.all([
        computeGitStatus(info),
        getBranchesData(info, fp).catch(() => []),
        readStashesFast(info).catch(() => []),
        getLogData(info, fp, n, 0).catch(() => ({ commits: [], hasMore: false, next: 0 })),
        gitIdentityFor(info, fp).catch(() => ({ name: '', email: '' })),
        getTagsData(info, fp).catch(() => []),
      ]);
      sendJsonWithEtag(req, res, {
        git: true,
        isRepo: true,
        root: info.root,
        status,
        branches,
        stashes,
        log: logData,
        identity,
        tags,
      });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.get('/api/git/status', readLimiter, checkPin, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      let info;
      try { info = await gitRepoInfoFor(req.query.path, isViewerReq(req)); }
      catch (e) {
        if (e.status === 404) return res.json({ git: true, isRepo: false });
        throw e;
      }
      const status = await computeGitStatus(info);
      sendJsonWithEtag(req, res, status);
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.get('/api/git/diff', readLimiter, checkPin, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.query.path, isViewerReq(req));
      const file = req.query.file;
      if (!file || typeof file !== 'string' || Array.isArray(file)) return res.status(400).json({ error: 'file is required' });
      const abs = path.resolve(root, file);
      if (!pathContained(root, abs)) return res.status(400).json({ error: 'file outside repo' });
      const rel = path.relative(root, abs) || '.';
      if (rel === '.' || rel === '..' || rel.startsWith('..' + path.sep)) return res.status(400).json({ error: 'invalid file path' });
      const args = ['diff', '--no-color'];
      if (req.query.cached === '1') args.push('--cached');
      if (req.query.head === '1') args.push('HEAD');
      args.push('--', rel);
      let diff = await spawnGitRead(root, args, { timeout: 15000, maxBytes: 400000 });
      const binary = diff.includes('Binary files');
      const truncated = diff.length > 200000;
      if (truncated) diff = diff.slice(0, 200000);
      res.json({ success: true, diff, binary, truncated });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.get('/api/git/log', readLimiter, checkPin, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const info = await gitRepoInfoFor(req.query.path, isViewerReq(req));
      let n = parseInt(req.query.n, 10);
      if (isNaN(n) || n < 1) n = 10;
      if (n > 20) n = 20;
      const skip = Number(req.query.skip || 0);
      if (!Number.isSafeInteger(skip) || skip < 0 || skip > 1000000) return res.status(400).json({ error: 'invalid history offset' });
      const fp = await repoFingerprint(info);
      const data = await getLogData(info, fp, n, skip);
      sendJsonWithEtag(req, res, { success: true, ...data });
    } catch (e) {
      sendErr(res, e);
    }
  });

  function gitFileArgs(root, files) {
    if (!Array.isArray(files) || !files.length || files.length > 100) {
      const e = new Error('files must be an array of 1-100 paths'); e.status = 400; throw e;
    }
    return files.map(f => {
      if (typeof f !== 'string' || !f || f.includes('\0')) { const e = new Error('invalid file path'); e.status = 400; throw e; }
      const abs = path.resolve(root, f);
      if (!pathContained(root, abs)) { const e = new Error('file outside repo: ' + f); e.status = 400; throw e; }
      const rel = path.relative(root, abs) || '.';
      if (rel === '.' || rel === '..' || rel.startsWith('..' + path.sep)) { const e = new Error('invalid file path: ' + f); e.status = 400; throw e; }
      return rel;
    });
  }

  app.post('/api/git/stage', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body && req.body.path);
      const rels = gitFileArgs(root, req.body && req.body.files);
      await spawnRead('git', ['-C', root, 'add', '--', ...rels]);
      invalidateGitCache(root);
      res.json({ success: true });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/unstage', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const info = await gitRepoInfoFor(req.body && req.body.path);
      const root = info.root;
      const rels = gitFileArgs(root, req.body && req.body.files);
      const hasHead = !!(await readHeadHashFast(info));
      // Detect staged renames via index-only `diff --cached --name-status -M -z`
      // (avoids scanning the entire working tree with `git status`).
      let selectedPaths = rels;
      if (hasHead) {
        try {
          const raw = await spawnGitRead(root, ['diff', '--cached', '--name-status', '-M', '-z']);
          const tokens = raw.split('\0');
          const selected = new Set(rels.map(p => p.split(path.sep).join('/')));
          const originals = [];
          for (let i = 0; i < tokens.length; i++) {
            const st = tokens[i];
            if (!st) continue;
            if (st[0] === 'R' || st[0] === 'C') {
              const oldP = tokens[++i];
              const newP = tokens[++i];
              if (newP && oldP && selected.has(newP)) originals.push(oldP);
            } else {
              i++; // skip single path token
            }
          }
          if (originals.length) {
            selectedPaths = [...new Set([...rels, ...gitFileArgs(root, originals)])];
          }
        } catch {}
        await spawnRead('git', ['-C', root, 'restore', '--staged', '--', ...selectedPaths]);
      } else {
        await spawnRead('git', ['-C', root, 'rm', '--cached', '--force', '--', ...selectedPaths]);
      }
      invalidateGitCache(root);
      res.json({ success: true });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/commit', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const info = await gitRepoInfoFor(req.body && req.body.path);
      const root = info.root;
      let message = req.body && req.body.message;
      if (typeof message !== 'string' || !message.trim()) return res.status(400).json({ error: 'commit message is required' });
      message = message.trim().slice(0, 1000);
      if (req.body && req.body.all) await spawnRead('git', ['-C', root, 'add', '-A']);
      try {
        await spawnRead('git', ['-C', root, 'commit', '-m', message]);
      } catch (e) {
        return res.status(400).json({ error: gitErrText(e, 'commit failed') });
      }
      invalidateGitCache(root);
      const fullHash = await readHeadHashFast(info);
      let hash = fullHash ? fullHash.slice(0, 7) : '';
      if (!hash) {
        try { hash = (await spawnGitRead(root, ['rev-parse', '--short', 'HEAD'])).trim(); } catch {}
      }
      res.json({ success: true, hash });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/pull', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body && req.body.path);
      const mode = req.body && req.body.mode;
      const flag = mode === 'rebase' ? '--rebase' : mode === 'ff-only' ? '--ff-only' : '--no-rebase';
      let out = '';
      try { out = await spawnRead('git', ['-C', root, 'pull', flag], { timeout: 60000 }); }
      catch (e) {
        const status = gitErrStatus(e);
        const body = { error: gitErrText(e, 'pull failed', 1000) };
        if (status === 422) body.code = 'GIT_AUTH_FAILED';
        return res.status(status).json(body);
      }
      try { logAudit('git.pull', req, { root }); } catch {}
      invalidateGitCache(root);
      res.json({ success: true, output: out.slice(-5000) });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/push', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body && req.body.path);
      const args = ['-C', root, 'push'];
      if (req.body && req.body.upstream) args.push('-u', 'origin', 'HEAD');
      let out = '';
      try { out = await spawnRead('git', args, { timeout: 60000 }); }
      catch (e) {
        const status = gitErrStatus(e);
        const body = { error: gitErrText(e, 'push failed', 1000) };
        if (status === 422) body.code = 'GIT_AUTH_FAILED';
        return res.status(status).json(body);
      }
      try { logAudit('git.push', req, { root }); } catch {}
      invalidateGitCache(root);
      res.json({ success: true, output: out.slice(-5000) });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.get('/api/git/branches', readLimiter, checkPin, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const info = await gitRepoInfoFor(req.query.path, isViewerReq(req));
      const fp = await repoFingerprint(info);
      const branches = await getBranchesData(info, fp);
      sendJsonWithEtag(req, res, { success: true, branches });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/switch', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body && req.body.path);
      const branch = assertSafeBranch(root, req.body && req.body.branch);
      try { await spawnRead('git', ['-C', root, 'switch', '--', branch]); }
      catch (e) { return res.status(400).json({ error: gitErrText(e, 'switch failed') }); }
      invalidateGitCache(root);
      res.json({ success: true, branch });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/branch', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body && req.body.path);
      const branch = assertSafeBranch(root, req.body && req.body.name);
      try { await spawnRead('git', ['-C', root, 'switch', '-c', branch]); }
      catch (e) { return res.status(400).json({ error: gitErrText(e, 'create failed') }); }
      invalidateGitCache(root);
      res.json({ success: true, branch });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/branch/delete', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body?.path);
      const name = assertSafeBranch(root, req.body?.name);
      await spawnRead('git', ['-C', root, 'branch', req.body.force === true ? '-D' : '-d', '--', name]);
      invalidateGitCache(root);
      res.json({ success: true, name });
    } catch (e) { sendErr(res, e, 400); }
  });

  app.post('/api/git/merge', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const info = await gitRepoInfoFor(req.body?.path);
      const root = info.root;
      if (await gitOperationFast(info)) return res.status(409).json({ error: 'Finish or abort the current operation first' });
      const branch = assertSafeBranch(root, req.body?.branch);
      const hash = (await spawnGitRead(root, ['rev-parse', '--verify', '--end-of-options', 'refs/heads/' + branch + '^{commit}'])).trim();
      const output = await spawnRead('git', ['-C', root, 'merge', '--no-edit', '--', hash], { timeout: 60000, env: { GIT_EDITOR: 'true' } });
      invalidateGitCache(root);
      res.json({ success: true, output });
    } catch (e) { sendErr(res, e, 400); }
  });

  for (const action of ['continue', 'abort']) app.post('/api/git/' + action, writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const info = await gitRepoInfoFor(req.body?.path);
      const root = info.root;
      const operation = await gitOperationFast(info);
      if (!operation) return res.status(409).json({ error: 'No merge or rebase is in progress' });
      const output = await spawnRead('git', ['-C', root, operation, '--' + action], { timeout: 60000, env: { GIT_EDITOR: 'true', GIT_SEQUENCE_EDITOR: 'true' } });
      invalidateGitCache(root);
      res.json({ success: true, operation, action, output });
    } catch (e) { sendErr(res, e, 400); }
  });

  app.get('/api/git/blame', readLimiter, checkPin, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.query.path, isViewerReq(req));
      const [file] = gitFileArgs(root, [req.query.file]);
      const start = Number(req.query.start || 1), count = Number(req.query.count || 200);
      if (!Number.isSafeInteger(start) || start < 1 || !Number.isSafeInteger(count) || count < 1 || count > 500) {
        return res.status(400).json({ error: 'Blame needs a positive start and 1–500 lines' });
      }
      const absFile = path.join(root, file);
      const realFile = await fsPromises.realpath(absFile);
      if (!pathContained(root, realFile)) return res.status(400).json({ error: 'file outside repo' });
      const stat = await fsPromises.stat(realFile);
      if (!stat.isFile() || stat.size > 2 * 1024 * 1024) return res.status(413).json({ error: 'Blame supports text files up to 2MB' });
      // Sample only the first 4KB for binary NUL check (instead of reading whole file into RAM)
      const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
      const fh = await fsPromises.open(realFile, openFlags);
      try {
        const probe = Buffer.alloc(Math.min(4096, stat.size));
        if (probe.length > 0) {
          const { bytesRead } = await fh.read(probe, 0, probe.length, 0);
          if (probe.subarray(0, bytesRead).includes(0)) {
            return res.status(415).json({ error: 'Cannot blame a binary file' });
          }
        }
      } finally { try { await fh.close(); } catch {} }
      if (stat.size === 0) return res.json({ success: true, blame: '', truncated: false, start, next: start, done: true });
      let blame;
      try {
        blame = await spawnGitRead(root, ['blame', '--date=short', '-L', `${start},+${count}`, '--', file], { timeout: 15000, maxBytes: 200001 });
      } catch (e) {
        const msg = String((e && e.stderr) || (e && e.message) || '');
        if (/has only \d+ lines/i.test(msg)) {
          return res.json({ success: true, blame: '', truncated: false, start, next: start, done: true });
        }
        throw e;
      }
      const truncated = blame.length > 200000;
      blame = blame.slice(0, 200000);
      const returnedLines = blame ? blame.split('\n').filter(Boolean).length : 0;
      res.json({ success: true, blame, truncated, start, next: start + returnedLines, done: returnedLines < count });
    } catch (e) { sendErr(res, e, 400); }
  });

  const handleGetStash = async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const info = await gitRepoInfoFor(req.query.path, isViewerReq(req));
      const stashes = await readStashesFast(info);
      sendJsonWithEtag(req, res, { success: true, stashes });
    } catch (e) {
      sendErr(res, e);
    }
  };
  app.get('/api/git/stash', readLimiter, checkPin, handleGetStash);
  app.get('/api/git/stashes', readLimiter, checkPin, handleGetStash);

  app.post('/api/git/stash', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body && req.body.path);
      const action = (req.body && req.body.action) || 'push';
      if (action === 'apply' || action === 'pop' || action === 'drop') {
        const refInput = req.body.ref !== undefined ? req.body.ref : (req.body.index !== undefined ? `stash@{${Number(req.body.index) || 0}}` : '');
        const args = ['-C', root, 'stash', action];
        if (refInput !== '') {
          if (typeof refInput !== 'string' || !/^stash@\{\d+\}$/.test(refInput)) {
            return res.status(400).json({ error: 'invalid stash ref' });
          }
          args.push(refInput);
        }
        try { await spawnRead('git', args); }
        catch (e) { return res.status(400).json({ error: gitErrText(e, action + ' failed') }); }
        invalidateGitCache(root);
        return res.json({ success: true });
      }
      let message = req.body && req.body.message;
      message = typeof message === 'string' ? message.trim().slice(0, 200) : '';
      const args = ['-C', root, 'stash', 'push'];
      if (message) args.push('-m', message);
      try { await spawnRead('git', args); }
      catch (e) { return res.status(400).json({ error: gitErrText(e, 'stash failed') }); }
      invalidateGitCache(root);
      res.json({ success: true });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/stash/pop', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body && req.body.path);
      const ref = req.body && req.body.ref;
      const args = ['-C', root, 'stash', 'pop'];
      if (ref !== undefined && ref !== null && ref !== '') {
        if (typeof ref !== 'string' || !/^stash@\{\d+\}$/.test(ref)) {
          return res.status(400).json({ error: 'invalid stash ref' });
        }
        args.push(ref);
      }
      try { await spawnRead('git', args); }
      catch (e) { return res.status(400).json({ error: gitErrText(e, 'pop failed') }); }
      invalidateGitCache(root);
      res.json({ success: true });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/discard', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body && req.body.path);
      const rels = gitFileArgs(root, req.body && req.body.files);
      await spawnRead('git', ['-C', root, 'restore', '--', ...rels]);
      invalidateGitCache(root);
      res.json({ success: true });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/init', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const dir = resolvePath(req.body && req.body.path);
      let st;
      try { st = await fsPromises.stat(dir); } catch { return res.status(400).json({ error: 'directory not found' }); }
      if (!st.isDirectory()) return res.status(400).json({ error: 'not a directory' });
      try {
        await gitRepoInfoFor(dir);
        return res.json({ success: true, already: true });
      } catch (e) {
        if (e.status !== 404) throw e;
      }
      await spawnRead('git', ['-C', dir, 'init']);
      _gitRootCache.clear();
      invalidateGitCache(dir);
      res.json({ success: true });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.get('/api/git/identity', readLimiter, checkPin, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const info = await gitRepoInfoFor(req.query.path, isViewerReq(req));
      const fp = await repoFingerprint(info);
      const id = await gitIdentityFor(info, fp);
      sendJsonWithEtag(req, res, { success: true, ...id });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/identity', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body && req.body.path);
      const clean = v => {
        if (typeof v !== 'string') return '';
        const t = v.trim().slice(0, 100);
        if (!t || /[\x00-\x1f\x7f]/.test(t)) { const e = new Error('invalid identity value'); e.status = 400; throw e; }
        return t;
      };
      const name = clean(req.body && req.body.name);
      const email = clean(req.body && req.body.email);
      if (!name || !email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return res.status(400).json({ error: 'name and a valid email are required' });
      }
      await spawnRead('git', ['-C', root, 'config', 'user.name', name]);
      await spawnRead('git', ['-C', root, 'config', 'user.email', email]);
      invalidateGitCache(root);
      res.json({ success: true, name, email });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // ── Git fetch / amend / reset ───────────────────────────────────────
  app.post('/api/git/fetch', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body && req.body.path);
      let out = '';
      try { out = await spawnRead('git', ['-C', root, 'fetch', '--all'], { timeout: 60000 }); }
      catch (e) {
        const status = gitErrStatus(e);
        const body = { error: gitErrText(e, 'fetch failed', 1000) };
        if (status === 422) body.code = 'GIT_AUTH_FAILED';
        return res.status(status).json(body);
      }
      invalidateGitCache(root);
      res.json({ success: true, output: out.slice(-5000) });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/amend', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const info = await gitRepoInfoFor(req.body && req.body.path);
      const root = info.root;
      if (!(await readHeadHashFast(info))) {
        return res.status(400).json({ error: 'nothing to amend (no commits yet)' });
      }
      const raw = req.body && req.body.message;
      const args = ['-C', root, 'commit', '--amend'];
      if (typeof raw === 'string' && raw.trim()) args.push('-m', raw.trim().slice(0, 1000));
      else args.push('--no-edit');
      try {
        await spawnRead('git', args);
      } catch (e) { return res.status(400).json({ error: gitErrText(e, 'amend failed') }); }
      invalidateGitCache(root);
      const fullHash = await readHeadHashFast(info);
      let hash = fullHash ? fullHash.slice(0, 7) : '';
      if (!hash) {
        try { hash = (await spawnGitRead(root, ['rev-parse', '--short', 'HEAD'])).trim(); } catch {}
      }
      res.json({ success: true, hash });
    } catch (e) {
      sendErr(res, e);
    }
  });

  async function assertCommitRef(root, ref) {
    const r = typeof ref === 'string' ? ref.trim() : '';
    if (!r || r.length > 100 || (!/^[0-9a-f]{4,40}$/i.test(r) && !/^HEAD([~^]\d*)*$/.test(r))) {
      const e = new Error('invalid ref'); e.status = 400; throw e;
    }
    try {
      const hash = (await spawnGitRead(root, ['rev-parse', '--verify', r + '^{commit}'])).trim();
      if (!/^[0-9a-f]{40}$/i.test(hash)) throw new Error('bad ref');
      return hash;
    } catch {
      const e = new Error('ref does not resolve to a commit'); e.status = 400; throw e;
    }
  }

  app.post('/api/git/reset', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body && req.body.path);
      const mode = req.body && req.body.mode;
      if (!['mixed', 'soft', 'hard'].includes(mode)) return res.status(400).json({ error: 'mode must be mixed, soft or hard' });
      const hash = await assertCommitRef(root, (req.body && req.body.ref) || 'HEAD');
      try {
        await spawnRead('git', ['-C', root, 'reset', '--' + mode, hash]);
      } catch (e) { return res.status(400).json({ error: gitErrText(e, 'reset failed') }); }
      invalidateGitCache(root);
      res.json({ success: true, mode, hash: hash.slice(0, 7) });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // ── Git tags ────────────────────────────────────────────────────────
  app.get('/api/git/tags', readLimiter, checkPin, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const info = await gitRepoInfoFor(req.query.path, isViewerReq(req));
      const fp = await repoFingerprint(info);
      const tags = await getTagsData(info, fp);
      sendJsonWithEtag(req, res, { success: true, tags });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/tag', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body && req.body.path);
      const name = assertSafeTag(root, req.body && req.body.name);
      const msg = req.body && req.body.message;
      const args = ['-C', root, 'tag'];
      if (typeof msg === 'string' && msg.trim()) args.push('-a', '-m', msg.trim().slice(0, 500));
      args.push('--', name);
      try {
        await spawnRead('git', args);
      } catch (e) { return res.status(400).json({ error: gitErrText(e, 'tag failed') }); }
      invalidateGitCache(root);
      res.json({ success: true, name });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/untag', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.body && req.body.path);
      const name = assertSafeTag(root, req.body && req.body.name);
      try {
        await spawnRead('git', ['-C', root, 'tag', '-d', '--', name]);
      } catch (e) { return res.status(400).json({ error: gitErrText(e, 'delete tag failed') }); }
      invalidateGitCache(root);
      res.json({ success: true, name });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // ── Git show (commit detail) ────────────────────────────────────────
  app.get('/api/git/show', readLimiter, checkPin, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.query.path, isViewerReq(req));
      const hash = await assertCommitRef(root, req.query.ref || req.query.hash);
      const args = ['show', '--no-color', '--find-renames', '--format=fuller', hash];
      if (req.query.file && typeof req.query.file === 'string') {
        const [rel] = gitFileArgs(root, [req.query.file]);
        args.push('--', rel);
      }
      let out = await spawnGitRead(root, args, { timeout: 15000, maxBytes: 400000 });
      const binary = out.includes('Binary files');
      const truncated = out.length > 200000;
      if (truncated) out = out.slice(0, 200000);
      res.json({ success: true, hash, diff: out, binary, truncated });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // ── Per-File Commit Log ─────────────────────────────────────────────
  app.get('/api/git/file-log', readLimiter, checkPin, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const root = await gitRootFor(req.query.path, isViewerReq(req));
      const file = req.query.file;
      if (!file || typeof file !== 'string' || Array.isArray(file)) return res.status(400).json({ error: 'file is required' });
      const [rel] = gitFileArgs(root, [file]);
      const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 40));
      const raw = await spawnGitRead(root, ['log', '--follow', '-n', String(limit), '--format=%H%x1f%h%x1f%an%x1f%ad%x1f%s', '--date=short', '--', rel]);
      const commits = raw.split('\n').filter(Boolean).map(l => {
        const [hash, short, author, date, ...subj] = l.split('\x1f');
        return { hash, short, author, date, subject: subj.join('\x1f') };
      });
      res.json({ success: true, commits, file: rel, root });
    } catch (e) {
      sendErr(res, e);
    }
  });

  // ── Git hunks (per-hunk stage / unstage) ────────────────────────────
  const HUNK_HEAD_RE = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/;
  function splitDiffHunks(raw) {
    const lines = (raw || '').split('\n');
    const header = [];
    const hunks = [];
    let cur = null;
    for (const line of lines) {
      if (HUNK_HEAD_RE.test(line) && line.startsWith('@@')) {
        cur = { header: line, lines: [] };
        hunks.push(cur);
      } else if (cur) cur.lines.push(line);
      else header.push(line);
    }
    return { header, hunks };
  }
  function hunkPatchText(headerLines, hunk) {
    const patch = headerLines.join('\n') + '\n' + hunk.header + '\n' + hunk.lines.join('\n');
    return patch.endsWith('\n') ? patch : patch + '\n';
  }
  async function gitHunksFor(info, file, cached) {
    const root = info.root;
    const abs = path.resolve(root, file);
    if (!pathContained(root, abs)) { const e = new Error('file outside repo'); e.status = 400; throw e; }
    const rel = path.relative(root, abs) || '.';
    if (rel === '.' || rel === '..' || rel.startsWith('..' + path.sep)) { const e = new Error('invalid file path'); e.status = 400; throw e; }
    const [fileStamp, idxStamp] = await Promise.all([
      statMtime(abs),
      statMtime(path.join(info.gitDir, 'index')),
    ]);
    const cacheKey = `${root}|${rel}|${cached ? 1 : 0}`;
    const stamp = `${fileStamp}|${idxStamp}`;
    const hit = _hunkCache.get(cacheKey);
    if (hit && hit.stamp === stamp && Date.now() - hit.at < 5000) {
      return hit.val;
    }
    const args = ['diff', '--no-color', '-U3'];
    if (cached) args.push('--cached');
    args.push('--', rel);
    const raw = await spawnGitRead(root, args, { timeout: 15000 });
    if (!raw.trim()) { const e = new Error(cached ? 'no staged changes for this file' : 'no unstaged changes for this file (untracked files must be staged whole)'); e.status = 400; throw e; }
    if (raw.length > 200000) { const e = new Error('diff too large for hunk view — use the full file diff'); e.status = 400; throw e; }
    const { header, hunks } = splitDiffHunks(raw);
    if (!hunks.length) { const e = new Error('no hunks found (binary file?)'); e.status = 400; throw e; }
    if (hunks.length > 200) { const e = new Error('too many hunks for hunk view — use the full file diff'); e.status = 400; throw e; }
    const val = { header, hunks };
    _hunkCache.set(cacheKey, { stamp, at: Date.now(), val });
    if (_hunkCache.size > 64) _hunkCache.delete(_hunkCache.keys().next().value);
    return val;
  }

  app.get('/api/git/hunks', readLimiter, checkPin, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const info = await gitRepoInfoFor(req.query.path, isViewerReq(req));
      const file = req.query.file;
      if (!file || typeof file !== 'string' || Array.isArray(file)) return res.status(400).json({ error: 'file is required' });
      const { hunks } = await gitHunksFor(info, file, req.query.cached === '1');
      res.json({
        success: true,
        hunks: hunks.map((h, i) => {
          let added = 0, deleted = 0;
          for (const l of h.lines) {
            if (l.startsWith('+') && !l.startsWith('+++')) added++;
            else if (l.startsWith('-') && !l.startsWith('---')) deleted++;
          }
          const preview = h.lines.slice(0, 120);
          return { index: i, header: h.header, added, deleted, lines: preview, truncated: h.lines.length > preview.length };
        })
      });
    } catch (e) {
      sendErr(res, e);
    }
  });

  async function applyHunk(info, file, index, unstage, expectedHeader) {
    const root = info.root;
    const { header, hunks } = await gitHunksFor(info, file, unstage);
    const i = Number(index);
    if (!Number.isInteger(i) || i < 0) { const e = new Error('invalid hunk index'); e.status = 400; throw e; }
    const expected = typeof expectedHeader === 'string' ? expectedHeader.trim() : '';
    let target = i;
    if (expected) {
      const matches = [];
      for (let n = 0; n < hunks.length; n++) if (hunks[n].header.trim() === expected) matches.push(n);
      if (!matches.length) {
        const e = new Error('hunk changed on disk — refresh and retry');
        e.status = 409;
        throw e;
      }
      target = matches.includes(i) ? i : matches[0];
    } else if (i >= hunks.length) {
      const e = new Error('invalid hunk index'); e.status = 400; throw e;
    }
    const patch = hunkPatchText(header, hunks[target]);
    const args = ['-C', root, 'apply', '--cached'];
    if (unstage) args.push('--reverse');
    args.push('-');
    try {
      await spawnRead('git', args, { input: patch });
    } catch (e) {
      const msg = gitErrText(e, '', 500);
      throw Object.assign(new Error(msg.includes('patch does not apply') || !msg ? 'hunk no longer applies — refresh and retry' : msg), { status: 400 });
    }
    invalidateGitCache(root);
  }

  app.post('/api/git/stage-hunk', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const info = await gitRepoInfoFor(req.body && req.body.path);
      if (!req.body || typeof req.body.file !== 'string') return res.status(400).json({ error: 'file is required' });
      await applyHunk(info, req.body.file, req.body.index, false, req.body.expected);
      res.json({ success: true });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/git/unstage-hunk', writeLimiter, checkPin, requireWrite, async (req, res) => {
    try {
      if (!gitAvailable()) return res.status(501).json({ error: 'git not installed' });
      const info = await gitRepoInfoFor(req.body && req.body.path);
      if (!req.body || typeof req.body.file !== 'string') return res.status(400).json({ error: 'file is required' });
      await applyHunk(info, req.body.file, req.body.index, true, req.body.expected);
      res.json({ success: true });
    } catch (e) {
      sendErr(res, e);
    }
  });
}

module.exports = { registerGitRoutes };
