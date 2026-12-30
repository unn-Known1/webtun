'use strict';

const fs = require('fs');
const fsPromises = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const WebSocket = require('ws');
const { execFile, execFileSync, execSync } = require('child_process');
const { getValidExecutable, buildSessionEnv, isValidPID } = require('./process');
const { atomicWriteJsonSync } = require('./atomic-write');

function execFileAsync(cmd, args, opts = {}) {
  return new Promise((resolve, reject) => {
    execFile(cmd, args, { encoding: 'utf8', timeout: 5000, maxBuffer: 4 * 1024 * 1024, ...opts }, (err, stdout) => {
      if (err) reject(err);
      else resolve(typeof stdout === 'string' ? stdout : String(stdout || ''));
    });
  });
}

function createTerminalService(options) {
  const { app, wss, pty, auth, paths, port: PORT, dataDir: DATA_DIR, shell: SHELL, workspaceRoot: WORKSPACE_ROOT, getPreviewClients, consumeExecTicket } = options;
  const { checkPin, getSession, rawPinAllowed, constantTimeEqual, wsTokenValid } = auth;
  const wsRoleAllowed = typeof auth.wsRoleAllowed === 'function' ? auth.wsRoleAllowed : wsTokenValid;
  const requireRole = typeof auth.requireRole === 'function' ? auth.requireRole : () => (_req, _res, next) => next();
  const requireWrite = requireRole('operator', 'admin');
  const { realPath } = paths;
  const realPathAsync = typeof paths.realPathAsync === 'function' ? paths.realPathAsync : (p, o) => Promise.resolve(realPath(p, o));
  const previewWSS = { get clients() { return getPreviewClients(); } };

  // ── Session persistence ──────────────────────────────────────────────
  let TMUX = options.tmux !== undefined ? options.tmux : (() => { try { const p = execSync('command -v tmux', { stdio: ['ignore','pipe','ignore'] }).toString().trim(); return getValidExecutable(p); } catch { return null; } })();
  const TMUX_PREFIX = 'wt-webtun-'; // namespaced to avoid collision with user wt-*
  function getTMUX() {
    if (!TMUX && options.tmux === undefined) { try { const p = execSync('command -v tmux', { stdio: ['ignore','pipe','ignore'] }).toString().trim(); TMUX = getValidExecutable(p); } catch { TMUX = null; } }
    return TMUX;
  }
  // Per-instance namespace: two servers on one box (repo checkout + global/npx
  // on another port, …) must never adopt or kill each other's sessions, so own
  // sessions live under `wt-webtun-<port>-<id>` — PORT is unique per box.
  // Legacy `wt-webtun-<id>` / `wt-<id>` sessions (pre-namespacing) are still
  // adopted for reconnect, but the sweeps below only kill legacy sessions with
  // no attached clients: a live foreign session always has its owner attached
  // and is therefore spared. Foreign port-namespaced sessions are never killed.
  function tmuxOwnName(id) { return `${TMUX_PREFIX}${Number(PORT)}-${id}`; }
  function tmuxLegacyNames(id) { return [TMUX_PREFIX + id, 'wt-' + id]; }
  // Names this server may attach to / resize / explicitly kill for an id: its
  // own plus legacy fallbacks — never a foreign port-namespace, even when a
  // crafted session id spells one out (id `5253-x` on a :5252 server would
  // otherwise resolve the legacy fallback to a sibling's live session).
  function tmuxAdoptableNames(id) {
    return [tmuxOwnName(id), ...tmuxLegacyNames(id).filter(n => tmuxKind(n) !== 'foreign')];
  }
  // 'ours' | 'legacy' | 'foreign' | null (not a WebTun session at all)
  function tmuxKind(name) {
    if (typeof name !== 'string' || !name.startsWith(TMUX_PREFIX)) return null;
    const m = /^(\d+)-/.exec(name.slice(TMUX_PREFIX.length));
    if (!m) return 'legacy';
    return Number(m[1]) === Number(PORT) ? 'ours' : 'foreign';
  }
  function tmuxHasClients(name) {
    try {
      const out = execFileSync(getTMUX(), ['list-clients', '-t', name], { stdio: 'pipe', encoding: 'utf8' , timeout: 5000}).trim();
      return out.length > 0;
    } catch { return false; }
  }

  // ── Instance ownership: tracked, never inferred ─────────────────────────
  // The port-namespace alone cannot tell two same-port servers apart (e.g. a
  // throwaway test instance and a live one both "own" wt-webtun-3000-* by
  // name — and the namespace follows $PORT, not the effective listen port, so
  // even different-port CLI instances can collide). Guessing ownership from
  // the name let one instance reap another's live sessions. Instead:
  //  - every tmux session THIS process creates is recorded in ownTmuxSessions;
  //    shutdown kills exactly those, never the whole namespace;
  //  - a box-shared claim file (pid + token, in os.tmpdir so repo checkouts
  //    and global installs see the same claim) records the live owner of this
  //    port-namespace; both sweeps stand down while another live process holds
  //    the claim;
  //  - the startup sweep runs only after the port binds successfully, so a
  //    process that cannot bind does nothing destructive.
  const ownTmuxSessions = new Set();
  let tmuxSweepsArmed = true; // false while a live sibling owns this namespace
  let tmuxClaimToken = null;
  function tmuxClaimPath(port = PORT) {
    // Per-UID claim file: os.tmpdir() is world-writable, so a shared name let
    // any local user read/tamper with (or pre-plant) another user's claim.
    let uid = '';
    try { uid = String(process.getuid ? process.getuid() : 'nouid'); } catch { uid = 'nouid'; }
    return path.join(os.tmpdir(), `webtun-tmux-${Number(port)}-u${uid}.json`);
  }
  function readTmuxClaim(port = PORT) {
    try {
      const c = JSON.parse(fs.readFileSync(tmuxClaimPath(port), 'utf8'));
      if (c && Number.isInteger(c.pid) && c.pid > 0 && typeof c.token === 'string') return c;
    } catch {}
    return null;
  }
  function tmuxClaimLive(c) {
    if (!c) return false;
    try { process.kill(c.pid, 0); }
    catch (e) {
      // EPERM means a live process owned by another user — never treat it as
      // dead (that let a second user steal the claim via PID-reuse logic).
      if (e && e.code === 'EPERM') return true;
      return false; // no such process (ESRCH)
    }
    // Guard PID reuse: the claimant must still be a WebTun server. Strict match
    // on the server entry (not a broad /webtun/ substring) so unrelated
    // processes don't keep the claim alive forever.
    try {
      const cmd = fs.readFileSync(`/proc/${c.pid}/cmdline`, 'utf8').replace(/\0/g, ' ');
      const base = path.basename(cmd.split(' ')[0] || '');
      if (/^server\.js$/.test(base) || /(^|\/)server\.js(\s|$)/.test(cmd)) return true;
      if (/(^|\/)(webtun)(\s|$)/.test(cmd) || /node_modules[\\/]\.bin[\\/]webtun(\s|$)/.test(cmd)) return true;
      return false;
    } catch { return true; } // non-Linux: kill-0 is the best signal available
  }
  function writeTmuxClaim(port = PORT) {
    tmuxClaimToken = crypto.randomBytes(16).toString('hex');
    const c = { pid: process.pid, token: tmuxClaimToken, startedAt: Date.now() };
    // Atomic tmp+rename with 0600: the old unconditional world-readable write
    // raced parallel starters (both passed the read check, both swept) and was
    // tamperable by local users.
    try {
      const dest = tmuxClaimPath(port);
      atomicWriteJsonSync(dest, c, 0, 0o600);
    } catch {}
    return c;
  }
  function releaseTmuxClaim(port = PORT) {
    // Release only what we hold: a sibling may have taken over since.
    try {
      const cur = readTmuxClaim(port);
      if (cur && cur.pid === process.pid && cur.token === tmuxClaimToken) fs.unlinkSync(tmuxClaimPath(port));
    } catch {}
  }

  // In-memory PTY session store — enables persistence without tmux (Windows + Linux)
  const ptySessions = new Map(); // sessionId -> { proc, exited, createdAt, lastActive, attached }
   // TTL sweep every 5min: delete sessions with no attached ws idle over 30min.
   // Sessions with a live connection are never swept, however long they run.
  const ptySessionSweep = setInterval(() => {
    const now = Date.now();
    for (const [sid, entry] of ptySessions) {
      if ((entry.attached || 0) > 0) continue;
      if (now - (entry.lastActive || entry.createdAt || 0) > 30 * 60 * 1000) {
        // Cap size also enforced — evict oldest; here we evict stale
        try { if (entry.proc) entry.proc.kill(); } catch {}
        ptySessions.delete(sid);
      }
    }
    // Cap Map size 100: evict oldest detached session only (never kill live attached PTYs)
    if (ptySessions.size > 100) {
      for (const [sid, e] of ptySessions) {
        if (ptySessions.size <= 100) break;
        if ((e && e.attached) > 0) continue;
        try { if (e && e.proc) e.proc.kill(); } catch {}
        ptySessions.delete(sid);
      }
    }
  }, 5 * 60 * 1000);
  if (ptySessionSweep.unref) ptySessionSweep.unref();

  function cleanupOrphanTmuxSessions() {
    if (!TMUX) return;
    if (!tmuxSweepsArmed) return; // a live sibling owns this namespace — hands off
    try {
      const out = execFileSync(TMUX, ['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8' , timeout: 5000}).trim();
      // Only our namespaced prefix — never bare 'wt-', which may belong to the user.
      // Within our family: own port-namespace + legacy names, clientless only.
      // Foreign port-namespaced sessions belong to a sibling server — never ours.
      const sessions = out.split('\n').filter(s => { const k = tmuxKind(s); return k === 'ours' || k === 'legacy'; });
      for (const s of sessions) {
        if (tmuxKind(s) === null) continue;
        try {
          const clients = execFileSync(TMUX, ['list-clients', '-t', s], { stdio: 'pipe', encoding: 'utf8' , timeout: 5000}).trim();
          if (!clients) {
            execFileSync(TMUX, ['kill-session', '-t', s], { stdio: 'ignore' , timeout: 5000});
          }
        } catch {}
      }
    } catch {}
  }

  let sessionLabels = new Map();
  function loadSessionLabels() {
    try {
      const f = path.join(DATA_DIR, '.session-labels.json');
      if (fs.existsSync(f)) {
        const data = JSON.parse(fs.readFileSync(f, 'utf8'));
        if (data && typeof data === 'object') sessionLabels = new Map(Object.entries(data));
      }
    } catch {}
  }
  function saveSessionLabels() {
    try {
      const f = path.join(DATA_DIR, '.session-labels.json');
      const obj = {};
      for (const [k, v] of sessionLabels) obj[k] = v;
      atomicWriteJsonSync(f, obj, 2, 0o600);
    } catch {}
  }
  loadSessionLabels();

  async function _findExternalShellProcessesImpl() {
    if (os.platform() === 'win32') return [];
    try {
      const ourPids = new Set();
      ourPids.add(process.pid);
      for (const [, entry] of ptySessions) {
        if (entry && entry.proc && entry.proc.pid) ourPids.add(entry.proc.pid);
      }
      const out = await execFileAsync('ps', ['-eo', 'pid,ppid,tty,stat,comm'], { timeout: 3000 });
      const lines = out.split('\n').slice(1);
      const candidates = [];
      for (const line of lines) {
        const parts = line.trim().split(/\s+/);
        if (parts.length < 5) continue;
        const pid = parseInt(parts[0], 10);
        const ppid = parseInt(parts[1], 10);
        const tty = parts[2];
        const comm = (parts[4] || '').toLowerCase();
        if (!pid || pid === 1 || ourPids.has(pid) || ourPids.has(ppid)) continue;
        if (['bash', 'zsh', 'fish', 'sh'].includes(comm) && tty !== '?' && tty !== '-') {
          candidates.push({ pid, tty, comm });
        }
      }
      return await Promise.all(candidates.map(async ({ pid, tty, comm }) => {
        const cwd = (await cachedResolvePtyCwdAsync(pid)) || '';
        return {
          id: `proc-${pid}`,
          name: `${comm} (PID ${pid}, ${tty})`,
          cwd,
          command: comm,
          attached: 1,
          label: sessionLabels.get(`proc-${pid}`) || '',
          type: 'process',
          external: true,
          source: 'system'
        };
      }));
    } catch {
      return [];
    }
  }
  let _extProcCache = { at: 0, val: null };
  async function findExternalShellProcesses() {
    const now = Date.now();
    if (_extProcCache.val && now - _extProcCache.at < 5000) return _extProcCache.val;
    const val = await _findExternalShellProcessesImpl();
    _extProcCache = { at: now, val };
    return val;
  }

  async function tmuxSessionExistsAsync(name, tmuxBin = TMUX) {
    if (!tmuxBin) return false;
    try {
      await execFileAsync(tmuxBin, ['has-session', '-t', name], { timeout: 5000 });
      return true;
    } catch { return false; }
  }

  async function listTmuxSessionNames(tmuxBin = TMUX) {
    if (!tmuxBin) return null;
    try {
      const out = (await execFileAsync(tmuxBin, ['list-sessions', '-F', '#{session_name}'], { timeout: 5000 })).trim();
      if (!out) return null;
      return new Set(out.split('\n').filter(Boolean));
    } catch { return null; }
  }

  app.get('/api/sessions', checkPin, requireWrite, async (req, res) => {
    const tmuxBin = getTMUX();
    if (tmuxBin) {
      try {
        const out = (await execFileAsync(tmuxBin, ['list-sessions', '-F', '#{session_name}\t#{pane_current_path}\t#{pane_current_command}\t#{session_attached}\t#{pane_pid}'], { timeout: 5000 })).trim();
        const rawLines = out.split('\n').filter(Boolean);
        const sessions = await Promise.all(rawLines.map(async line => {
          const parts = line.split('\t');
          const s = parts[0] || '';
          let cwd = parts[1] || '';
          const command = parts[2] || '';
          const attached = parseInt(parts[3] || '0', 10);
          const panePid = parseInt(parts[4] || '0', 10);
          if (!cwd && panePid > 0) {
            cwd = (await cachedResolvePtyCwdAsync(panePid)) || '';
          }
          const k = tmuxKind(s);
          let id;
          let isExt = false;
          let source = 'webtun';
          if (k === 'ours') {
            id = s.slice((TMUX_PREFIX + Number(PORT) + '-').length);
          } else if (k === 'legacy') {
            id = s.startsWith(TMUX_PREFIX) ? s.slice(TMUX_PREFIX.length) : s.slice(3);
          } else {
            id = s;
            isExt = true;
            source = k === 'foreign' ? 'webtun-peer' : 'external';
          }
          return {
            id,
            name: s,
            cwd,
            command,
            attached,
            label: sessionLabels.get(id) || sessionLabels.get(s) || '',
            type: 'tmux',
            external: isExt,
            source
          };
        }));
        const seen = new Set(sessions.map(s => s.id));
        const extraPty = [];
        for (const [id, entry] of ptySessions) {
          if (!seen.has(id) && entry && !entry.exited) extraPty.push([id, entry]);
        }
        const resolvedPty = await Promise.all(extraPty.map(async ([id, entry]) => {
          const cwd = entry.proc ? ((await cachedResolvePtyCwdAsync(entry.proc.pid)) || '') : '';
          return { id, name: tmuxOwnName(id), cwd, attached: entry.attached || 0, createdAt: entry.createdAt, label: sessionLabels.get(id) || '', type: 'pty', external: false, source: 'webtun' };
        }));
        sessions.push(...resolvedPty);
        return res.json({ tmux: true, sessions });
      } catch {
        return res.json({ tmux: true, sessions: [] });
      }
    }
    // In-memory sessions (no tmux)
    const livePty = [];
    for (const [id, entry] of ptySessions) {
      if (entry && !entry.exited) livePty.push([id, entry]);
    }
    const [sessions, extProcs] = await Promise.all([
      Promise.all(livePty.map(async ([id, entry]) => {
        const cwd = entry.proc ? ((await cachedResolvePtyCwdAsync(entry.proc.pid)) || '') : '';
        return { id, name: tmuxOwnName(id), cwd, attached: entry.attached || 0, createdAt: entry.createdAt, label: sessionLabels.get(id) || '', type: 'pty', external: false, source: 'webtun' };
      })),
      findExternalShellProcesses(),
    ]);
    sessions.push(...extProcs);
    res.json({ tmux: false, sessions });
  });

  const SESSION_LABELS_MAX = 500;
  app.post('/api/sessions/:id/label', checkPin, requireWrite, (req, res) => {
    const raw = req.params.id || '';
    const id = raw.replace(/[^a-zA-Z0-9_.-]/g, '');
    if (!id || id.length > 64) return res.status(400).json({ error: 'invalid session id' });
    const label = typeof req.body?.label === 'string' ? req.body.label.trim().slice(0, 60) : '';
    if (label) {
      if (!sessionLabels.has(id) && sessionLabels.size >= SESSION_LABELS_MAX) {
        const oldestKey = sessionLabels.keys().next().value;
        if (oldestKey !== undefined) sessionLabels.delete(oldestKey);
      }
      sessionLabels.set(id, label);
    } else {
      sessionLabels.delete(id);
    }
    saveSessionLabels();
    broadcastClientEvent({ event: 'sessions-changed' });
    res.json({ success: true, id, label });
  });

  app.delete('/api/sessions/:id', checkPin, requireWrite, async (req, res) => {
    const raw = req.params.id || '';
    const id = raw.replace(/[^a-zA-Z0-9_.-]/g, '');
    if (!id || id.length > 64) {
      return res.status(400).json({ error: 'invalid session id' });
    }
    const tmuxBin = getTMUX();
    if (tmuxBin) {
      const tryNames = [...new Set(tmuxAdoptableNames(id))];
      const existingSet = await listTmuxSessionNames(tmuxBin);
      let matches;
      if (existingSet) {
        matches = tryNames.filter(n => existingSet.has(n));
      } else {
        const checks = await Promise.all(tryNames.map(async n => (await tmuxSessionExistsAsync(n, tmuxBin)) ? n : null));
        matches = checks.filter(Boolean);
      }
      const found = matches.length > 0;
      if (found) {
        await Promise.all(matches.map(n => execFileAsync(tmuxBin, ['kill-session', '-t', n], { timeout: 5000 }).catch(() => {})));
      }
      const entry = ptySessions.get(id);
      if (entry) {
        try { if (entry.proc) entry.proc.kill(); } catch {}
        ptySessions.delete(id);
      }
      return res.json({ success: true, alreadyGone: !found });
    }
    // In-memory session
    const entry = ptySessions.get(id);
    if (entry) {
      try { if (entry.proc) entry.proc.kill(); } catch {}
      ptySessions.delete(id);
      return res.json({ success: true });
    }
    return res.json({ success: true, alreadyGone: true });
  });

  // ── Live terminal cwd ───────────────────────────────────────────────────
  // `tab.cwd` on the client is only refreshed by OSC 7, which most shells never
  // emit — so `cd` left "Go to terminal directory" pointing at the stale launch
  // dir. This endpoint resolves the session's CURRENT directory on demand, so
  // the button always lands where the shell actually is when pressed.
  const PTY_SHELL_NAMES = new Set(['sh', 'bash', 'dash', 'ash', 'zsh', 'fish', 'ksh', 'mksh',
    'lksh', 'tcsh', 'csh', 'yash', 'elvish', 'nu', 'nushell', 'oil', 'osh', 'powershell', 'pwsh']);
  function isShellComm(name) {
    if (!name) return false;
    return PTY_SHELL_NAMES.has(String(name).split('/').pop().toLowerCase());
  }
  // /proc/<pid>/stat: `pid (comm) state ppid … starttime(22)`. comm may hold
  // spaces/parens, so split off the trailing `) ` before tokenising.
  function procStatInfo(pid) {
    try {
      // trim(): the file ends with '\n', and JS `$` (no /m) matches end-of-input
      // only — without this every parse failed and the scan found nothing.
      const s = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').trim();
      const m = /^(\d+) \((.*)\) (.*)$/.exec(s);
      if (!m) return null;
      const parts = m[3].split(' ');
      return { pid, comm: m[2], ppid: parseInt(parts[1], 10), starttime: parseInt(parts[19], 10) || 0 };
    } catch { return null; }
  }
  function procChildrenMap(info) {
    const children = new Map();
    for (const [p, s] of info) {
      if (!Number.isInteger(s.ppid)) continue;
      if (!children.has(s.ppid)) children.set(s.ppid, []);
      children.get(s.ppid).push(p);
    }
    return children;
  }
  function bfsDescendants(rootPid, children, cap = 2000) {
    const depth = new Map([[rootPid, 0]]);
    const queue = [rootPid];
    const desc = [];
    while (queue.length && desc.length < cap) {
      const cur = queue.shift();
      for (const k of children.get(cur) || []) {
        if (depth.has(k)) continue;
        depth.set(k, depth.get(cur) + 1);
        queue.push(k);
        desc.push(k);
      }
    }
    return { depth, desc };
  }
  function procTaskChildren(pid) {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/task/${pid}/children`, 'utf8');
      return raw.trim().split(/\s+/).map(Number).filter(n => Number.isInteger(n) && n > 0);
    } catch {
      return null;
    }
  }

  // A bare `cd` changes the shell itself, but `bash`/`zsh` subshells (and
  // `sudo -i`) move only a descendant — so prefer the deepest descendant shell
  // (youngest wins ties) and fall back to the session shell itself.
  let _lastProcScanAt = 0;
  async function linuxDescendantShellCwd(rootPid) {
    const fastChildren = procTaskChildren(rootPid);
    if (fastChildren !== null) {
      if (fastChildren.length === 0) return null; // No descendants; caller uses rootPid cwd
      const depth = new Map([[rootPid, 0]]);
      const queue = [...fastChildren];
      const desc = [];
      for (const c of fastChildren) depth.set(c, 1);
      while (queue.length && desc.length < 500) {
        const cur = queue.shift();
        desc.push(cur);
        const kids = procTaskChildren(cur) || [];
        for (const k of kids) {
          if (depth.has(k)) continue;
          depth.set(k, (depth.get(cur) || 1) + 1);
          queue.push(k);
        }
      }
      let best = null;
      for (const d of desc) {
        const s = procStatInfo(d);
        if (!s) continue;
        let exe = '';
        try { exe = path.basename(await fsPromises.readlink(`/proc/${d}/exe`)); } catch {}
        if (!isShellComm(s.comm) && !isShellComm(exe)) continue;
        const cand = { pid: d, depth: depth.get(d) || 0, starttime: s.starttime || 0 };
        if (!best || cand.depth > best.depth ||
            (cand.depth === best.depth && (cand.starttime > best.starttime ||
              (cand.starttime === best.starttime && cand.pid > best.pid)))) best = cand;
      }
      if (best) {
        try {
          const cwd = await fsPromises.readlink(`/proc/${best.pid}/cwd`);
          if ((await fsPromises.stat(cwd)).isDirectory()) return cwd;
        } catch {}
      }
      return null;
    }

    const nowMs = Date.now();
    if (nowMs - _lastProcScanAt < 15000) return null;
    _lastProcScanAt = nowMs;
    let entries;
    try { entries = await fsPromises.readdir('/proc'); } catch { return null; }
    const pids = entries.filter(e => /^\d+$/.test(e)).map(Number).filter(n => n > 0);
    if (pids.length > 4000) return null; // be kind on huge boxes — caller falls back
    const info = new Map();
    const PROC_BATCH = 64;
    for (let i = 0; i < pids.length; i += PROC_BATCH) {
      const slice = pids.slice(i, i + PROC_BATCH);
      await Promise.all(slice.map(async p => {
        try {
          const raw = await fsPromises.readFile(`/proc/${p}/stat`, 'utf8');
          const rp = raw.lastIndexOf(')');
          const lp = raw.indexOf('(');
          if (lp === -1 || rp <= lp) return;
          const comm = raw.slice(lp + 1, rp);
          const rest = raw.slice(rp + 2).trim().split(/\s+/);
          const ppid = Number(rest[1]) || 0;
          const starttime = Number(rest[19]) || 0;
          info.set(p, { pid: p, ppid, comm, starttime });
        } catch {}
      }));
    }
    if (!info.has(rootPid)) return null;
    const { depth, desc } = bfsDescendants(rootPid, procChildrenMap(info));
    let best = null;
    for (const d of desc) {
      const s = info.get(d);
      if (!s) continue;
      let exe = '';
      try { exe = path.basename(await fsPromises.readlink(`/proc/${d}/exe`)); } catch {}
      if (!isShellComm(s.comm) && !isShellComm(exe)) continue;
      const cand = { pid: d, depth: depth.get(d) || 0, starttime: s.starttime || 0 };
      if (!best || cand.depth > best.depth ||
          (cand.depth === best.depth && (cand.starttime > best.starttime ||
            (cand.starttime === best.starttime && cand.pid > best.pid)))) best = cand;
    }
    if (!best) return null;
    try {
      const cwd = await fsPromises.readlink(`/proc/${best.pid}/cwd`);
      if ((await fsPromises.stat(cwd)).isDirectory()) return cwd;
    } catch {}
    return null;
  }
  async function darwinProcCwdAsync(pid) {
    try {
      const out = await execFileAsync('lsof', ['-a', '-d', 'cwd', '-p', String(pid), '-F', 'n'], { timeout: 5000 });
      const lines = String(out).split('\n');
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith('n') && lines[i].length > 1) return lines[i].slice(1);
      }
    } catch {}
    return null;
  }
  async function darwinDescendantShellCwdAsync(rootPid) {
    try {
      const out = await execFileAsync('ps', ['-eo', 'pid,ppid,comm'], { timeout: 5000 });
      const info = new Map();
      for (const r of String(out).split('\n').slice(1)) {
        const m = r.trim().match(/^(\d+)\s+(\d+)\s+(.+)$/);
        if (!m) continue;
        info.set(Number(m[1]), { ppid: Number(m[2]), comm: path.basename(m[3].trim()) });
      }
      const { depth, desc } = bfsDescendants(rootPid, procChildrenMap(info));
      const shells = desc
        .filter(d => isShellComm((info.get(d) || {}).comm))
        .sort((a, b) => ((depth.get(b) || 0) - (depth.get(a) || 0)) || (b - a))
        .slice(0, 10);
      for (const p of shells) {
        const cwd = await darwinProcCwdAsync(p);
        if (cwd) { try { if ((await fsPromises.stat(cwd)).isDirectory()) return cwd; } catch {} }
      }
    } catch {}
    return null;
  }
  async function resolvePtyCwdAsync(pid) {
    const plat = os.platform();
    if (plat === 'win32') return null;
    if (plat === 'darwin') {
      return (await darwinDescendantShellCwdAsync(pid)) || (await darwinProcCwdAsync(pid));
    }
    try {
      const nested = await linuxDescendantShellCwd(pid);
      if (nested) return nested;
      const cwd = await fsPromises.readlink(`/proc/${pid}/cwd`);
      if ((await fsPromises.stat(cwd)).isDirectory()) return cwd;
    } catch {}
    return null;
  }
  const _cwdCache = new Map();
  async function cachedResolvePtyCwdAsync(pid) {
    const now = Date.now();
    const e = _cwdCache.get(pid);
    if (e && now - e.at < 2000) return e.val;
    const val = await resolvePtyCwdAsync(pid);
    _cwdCache.set(pid, { at: now, val });
    if (_cwdCache.size > 256) {
      const first = _cwdCache.keys().next().value;
      _cwdCache.delete(first);
    }
    return val;
  }

  app.get('/api/sessions/:id/cwd', checkPin, async (req, res) => {
    const raw = req.params.id || '';
    const id = raw.replace(/[^a-zA-Z0-9_.-]/g, '');
    if (!id || id.length > 64) {
      return res.status(400).json({ error: 'invalid session id' });
    }
    const tmuxBin = getTMUX();
    if (tmuxBin) {
      const checkNames = [...new Set(tmuxAdoptableNames(id))];
      for (const n of checkNames) {
        try {
          let out = (await execFileAsync(tmuxBin, ['display-message', '-p', '-t', n, '-F', '#{pane_current_path}\t#{pane_pid}'], { timeout: 5000 })).trim();
          const [panePath, pidRaw] = out.split('\t');
          let resolved = panePath || '';
          if (!resolved) {
            const pid = parseInt(pidRaw || '0', 10);
            if (pid > 0) resolved = (await cachedResolvePtyCwdAsync(pid)) || '';
          }
          if (resolved && (await fsPromises.stat(resolved)).isDirectory()) return res.json({ cwd: resolved });
        } catch {}
      }
      if (!ptySessions.has(id)) return res.status(404).json({ error: 'session not found' });
    }
    const entry = ptySessions.get(id);
    if (!entry || !entry.proc || entry.exited) return res.status(404).json({ error: 'session not found' });
    if (!isValidPID(entry.proc.pid)) return res.status(404).json({ error: 'session not found' });
    if (os.platform() === 'win32') {
      return res.status(501).json({ error: 'live directory lookup not supported on this platform' });
    }
    const cwd = await cachedResolvePtyCwdAsync(entry.proc.pid);
    if (!cwd) return res.status(404).json({ error: 'directory unavailable' });
    return res.json({ cwd });
  });

  // ── WebSocket terminal ────────────────────────────────────────────────
  // Binary protocol (fast, no JSON per keystroke):
  //   Server → Client:  [type:1B][payload]
  //     0x00 = terminal data (UTF-8)
  //     0x01 = exit          (1B exit code)
  //     0x02 = error         (UTF-8 message)
  //     0x03 = event         (JSON: new-login alerts, session-revoked kicks)
  //   Client → Server:
  //     0x00 = input         (UTF-8) – max 1MB per message (client chunks ~45KB)
  //     0x01 = resize        (4B: cols uint16LE, rows uint16LE)
  //     0x02 = ping          (no payload)

  // Extra allowed WS origins for reverse-proxy / custom hostnames, comma-separated.
  // Evaluated dynamically from process.env.ALLOWED_ORIGINS so policy updates
  // (including removals) take effect immediately without restarting.
  function isAllowedWsOrigin(origin) {
    if (!origin) return true;
    if (process.env.APP_URL) {
      try {
        if (new URL(process.env.APP_URL).origin === origin) return true;
      } catch {}
    }
    const dynRaw = String(process.env.ALLOWED_ORIGINS || '');
    if (!dynRaw) return false;
    for (const part of dynRaw.split(',')) {
      const clean = part.trim().replace(/\/$/, '');
      if (clean && clean === origin) return true;
    }
    return false;
  }
  // Failed WS handshakes per IP (brute-force throttle), swept every minute.
  const wsAuthFails = new Map();
  const WS_AUTH_FAILS_MAX = 10000;
  const wsAuthFailsSweep = setInterval(() => {
    const _now = Date.now();
    for (const [_ip, _w] of wsAuthFails) { if (_now > _w.resetAt) wsAuthFails.delete(_ip); }
    while (wsAuthFails.size > WS_AUTH_FAILS_MAX) {
      const first = wsAuthFails.keys().next().value;
      if (first === undefined) break;
      wsAuthFails.delete(first);
    }
  }, 60000);
  if (wsAuthFailsSweep.unref) wsAuthFailsSweep.unref();

  // Push a JSON control event to terminal clients (server→client type 0x03).
  // Used for new-login alerts and session-revoked kicks.
  function sendClientEvent(ws, obj) {
    try {
      if (!ws || ws.readyState !== WebSocket.OPEN) return;
      const payload = Buffer.from(JSON.stringify(obj), 'utf8');
      const frame = Buffer.alloc(1 + payload.length);
      frame[0] = 0x03;
      payload.copy(frame, 1);
      ws.send(frame);
    } catch {}
  }
  function broadcastClientEvent(obj) {
    try {
      for (const ws of wss.clients) sendClientEvent(ws, obj);
    } catch {}
  }
  // Read-only session lookup: unlike getSession() it does NOT bump lastSeen, so
  // the periodic sweep below can't keep an idle session alive indefinitely.
  // Kick every socket whose credential no longer validates — including sockets
  // that handshook while the instance was still open (no token recorded).
  // Preview WS clients (previewWSS) authenticated once at upgrade and used to
  // outlive PIN rotation/revoke forever; they are reaped here too.
  function closeInvalidSockets(reason) {
    for (const ws of wss.clients) {
      try {
        const t = ws._authToken;
        if (t && wsTokenValid(t, ws._reqInfo)) continue;
        sendClientEvent(ws, { event: 'session-revoked' });
        ws.close(1008, reason || 'Session no longer valid');
      } catch {}
    }
    try {
      if (typeof previewWSS !== 'undefined' && previewWSS && previewWSS.clients) {
        for (const ws of previewWSS.clients) {
          try {
            const t = ws._authToken;
            if (t && wsTokenValid(t, ws._reqInfo)) continue;
            try { ws.close(1008, reason || 'Session no longer valid'); } catch {}
          } catch {}
        }
      }
    } catch {}
  }
  // Revoke one session: notify AND close it. The 0x03 event lets the client show
  // the right UI; the close is what actually stops the shell.
  function pushSessionRevoked(token) {
    try {
      for (const ws of wss.clients) {
        try {
          if (ws._authToken !== token) continue;
          sendClientEvent(ws, { event: 'session-revoked' });
          ws.close(1008, 'Session revoked');
        } catch {}
      }
      if (typeof previewWSS !== 'undefined' && previewWSS && previewWSS.clients) {
        for (const ws of previewWSS.clients) {
          try {
            if (ws._authToken !== token) continue;
            try { ws.close(1008, 'Session revoked'); } catch {}
          } catch {}
        }
      }
    } catch {}
  }
  // Sessions also die on their own (idle expiry, pending lapse, eviction).
  // Re-validate every terminal socket once a minute so a stale socket can never
  // outlive its session.
  const wsAuthSweep = setInterval(() => {
    if (!auth.pin && !auth.multiUser) return;
    try { closeInvalidSockets('Session no longer valid'); } catch {}
  }, 60000);
  if (wsAuthSweep.unref) wsAuthSweep.unref();
  function getWsOrigin(req) {
    return (req.headers['origin'] || '').replace(/\/$/, '');
  }

  function listTmuxSessionNamesSync(tmuxBin = TMUX) {
    if (!tmuxBin) return null;
    try {
      const out = execFileSync(tmuxBin, ['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
      if (!out) return null;
      return new Set(out.split('\n').filter(Boolean));
    } catch { return null; }
  }
  function tmuxSessionExistsSync(name, tmuxBin = TMUX) {
    if (!tmuxBin) return false;
    try { execFileSync(tmuxBin, ['has-session', '-t', name], { stdio: 'ignore', timeout: 5000 }); return true; } catch { return false; }
  }

  wss.on('connection', (ws, req) => {
    // Origin check to prevent Cross-Site WebSocket Hijacking (strict same-origin + ALLOWED_ORIGINS)
    const origin = getWsOrigin(req);
    if (origin) {
      const host = String(req.headers['host'] || '').trim().toLowerCase();
      const trustProxy = process.env.TRUST_PROXY === 'true';
      const fwdHost = trustProxy ? String(req.headers['x-forwarded-host'] || '').split(',')[0].trim().toLowerCase() : '';
      let originHost = '';
      try { originHost = new URL(origin).host.toLowerCase(); } catch {}

      const allowedOrigin =
        (host && originHost === host) ||
        (fwdHost && originHost === fwdHost) ||
        isAllowedWsOrigin(origin);

      if (!allowedOrigin) {
        ws.close(1008, 'Origin not allowed');
        return;
      }
    }

    const url   = new URL(req.url, `http://localhost`);
    const token = url.searchParams.get('token');

    let wsAuthToken = '';
    if (auth.pin || auth.multiUser) {
      const t = typeof token === 'string' ? token : '';
      const _s = t ? getSession(t) : null;
      const _pinOk = t && auth.pin && constantTimeEqual(t, auth.pin) && rawPinAllowed({ socket: req.socket, headers: req.headers, get ip() { return req.socket.remoteAddress; } });
      if (!t || (!_pinOk && (!_s || _s.status !== 'active'))) {
        try {
          const _ip = (typeof auth.clientIp === 'function' ? auth.clientIp(req) : '') || req.socket.remoteAddress || 'unknown';
          const _now = Date.now();
          let _w = wsAuthFails.get(_ip);
          if (!_w || _now > _w.resetAt) _w = { count: 0, resetAt: _now + 60000 };
          _w.count++;
          wsAuthFails.set(_ip, _w);
          if (wsAuthFails.size > WS_AUTH_FAILS_MAX) {
            const first = wsAuthFails.keys().next().value;
            if (first !== undefined && first !== _ip) wsAuthFails.delete(first);
          }
          if (_w.count > 20) { try { req.socket.destroy(); } catch {} }
        } catch {}
        ws.close(1008, 'Unauthorized'); return;
      }
      const reqInfo = { socket: req.socket, headers: req.headers, get ip() { return req.socket && req.socket.remoteAddress; } };
      if (!wsRoleAllowed(t, reqInfo)) {
        ws.close(1008, 'Viewer role cannot open shell sessions');
        return;
      }
      wsAuthToken = t;
      try { ws._authToken = t; ws._reqInfo = reqInfo; } catch {}
    }

    let cols = parseInt(url.searchParams.get('cols')) || 80;
    let rows = parseInt(url.searchParams.get('rows')) || 24;
    cols = Math.min(Math.max(2, cols), 500);
    rows = Math.min(Math.max(2, rows), 500);
    let cwd;
    try {
      cwd = realPath(url.searchParams.get('cwd') || WORKSPACE_ROOT);
    } catch {
      cwd = WORKSPACE_ROOT;
    }

    const rawExecTicket = url.searchParams.get('execTicket');
    let execTicket = null;
    if (rawExecTicket !== null && rawExecTicket !== '') {
      if (typeof consumeExecTicket !== 'function') {
        ws.close(1008, 'Container exec unavailable');
        return;
      }
      execTicket = consumeExecTicket(rawExecTicket, wsAuthToken || '');
      if (!execTicket) {
        ws.close(1008, 'Invalid or expired container exec ticket');
        return;
      }
    }

    const rawSession = execTicket ? null : url.searchParams.get('session');
    let sessionId = '';
    if (rawSession !== null) {
      const sanitized = rawSession.replace(/[^a-zA-Z0-9_.-]/g, '');
      if (!sanitized || sanitized.length > 64) {
        ws.close(1008, 'Invalid session id');
        return;
      }
      sessionId = sanitized;
    }
    if (sessionId && !TMUX && !ptySessions.has(sessionId) && ptySessions.size >= 100) {
      for (const [sid, e] of ptySessions) {
        if (ptySessions.size < 100) break;
        if ((e && e.attached) > 0) continue;
        try { if (e && e.proc) e.proc.kill(); } catch {}
        ptySessions.delete(sid);
      }
    }

    const sessionEnv = buildSessionEnv(SHELL);

    // Single-allocation binary frame sender (eliminates 3-buffer Buffer.concat overhead)
    const send = (type, payload) => {
      if (ws.readyState !== WebSocket.OPEN) return 0;
      let buf;
      if (Buffer.isBuffer(payload)) {
        buf = Buffer.allocUnsafe(1 + payload.length);
        buf[0] = type;
        payload.copy(buf, 1);
      } else if (typeof payload === 'string' && payload.length > 0) {
        const byteLen = Buffer.byteLength(payload, 'utf8');
        buf = Buffer.allocUnsafe(1 + byteLen);
        buf[0] = type;
        buf.write(payload, 1, byteLen, 'utf8');
      } else {
        buf = Buffer.allocUnsafe(1);
        buf[0] = type;
      }
      ws.send(buf);
      return buf.length - 1;
    };

    let proc;
    let reattached = false;
    try {
      if (execTicket) {
        proc = pty.spawn(execTicket.runtime, ['exec', '-it', execTicket.containerId, '/bin/sh', '-c', 'command -v bash >/dev/null 2>&1 && exec bash || exec sh'], {
          name: 'xterm-256color', cols, rows, cwd,
          env: sessionEnv
        });
      } else if (sessionId && !TMUX) {
        const existing = ptySessions.get(sessionId);
        if (existing && existing.exited && !existing.recoverable) {
          send(0x01, Buffer.from([existing.exitCode || 0]));
          ws.close(1000, 'Process exited');
          return;
        }
        if (existing && existing.proc && !existing.exited) {
          proc = existing.proc;
          proc.resize(cols, rows);
          reattached = true;
        } else {
          if (existing) ptySessions.delete(sessionId);
          const shellArgs = os.platform() === 'win32' ? ['-NoLogo'] : ['-l'];
          proc = pty.spawn(SHELL, shellArgs, {
            name: 'xterm-256color', cols, rows, cwd,
            env: sessionEnv
          });
        }
      } else if (TMUX && sessionId) {
        const tmuxName = tmuxOwnName(sessionId);
        const candidates = tmuxAdoptableNames(sessionId);
        // Single list-sessions call replaces up to 7 serial has-session calls.
        // Falls back to targeted has-session if list-sessions is empty/unsupported.
        const existingSet = listTmuxSessionNamesSync(TMUX);
        let exists = false;
        let effectiveName = tmuxName;
        if (existingSet) {
          if (existingSet.has(tmuxName)) {
            exists = true;
            effectiveName = tmuxName;
          } else if (existingSet.has(sessionId)) {
            exists = true;
            effectiveName = sessionId;
          } else {
            const legacy = candidates.slice(1).find(n => existingSet.has(n));
            if (legacy) { exists = true; effectiveName = legacy; }
          }
        } else {
          // Short-circuit: check own name first (1 spawn in common case)
          if (tmuxSessionExistsSync(tmuxName, TMUX)) {
            exists = true;
            effectiveName = tmuxName;
          } else if (sessionId !== tmuxName && tmuxSessionExistsSync(sessionId, TMUX)) {
            exists = true;
            effectiveName = sessionId;
          } else {
            const legacy = candidates.slice(1).find(n => tmuxSessionExistsSync(n, TMUX));
            if (legacy) { exists = true; effectiveName = legacy; }
          }
        }

        if (exists) {
          try { execFileSync(TMUX, ['set-environment', '-t', effectiveName, 'DISABLE_SCREEN', '1'], { stdio: 'ignore', timeout: 5000 }); } catch {}
          proc = pty.spawn(TMUX, ['attach-session', '-t', effectiveName], {
            name: 'xterm-256color', cols, rows, cwd,
            env: sessionEnv
          });
          // Apply non-blocking session options asynchronously in parallel (includes escape-time 10 for snappy Esc/arrows).
          Promise.all([
            execFileAsync(TMUX, ['set-option', '-t', effectiveName, 'window-size', 'latest'], { timeout: 5000 }).catch(() => {}),
            execFileAsync(TMUX, ['set-option', '-t', effectiveName, 'mouse', 'on'], { timeout: 5000 }).catch(() => {}),
            execFileAsync(TMUX, ['set-option', '-sg', 'escape-time', '10'], { timeout: 5000 }).catch(() => {}),
          ]).catch(() => {});
        } else {
          proc = pty.spawn(TMUX, ['new-session', '-s', tmuxName, '-e', 'DISABLE_SCREEN=1'], {
            name: 'xterm-256color', cols, rows, cwd,
            env: { ...sessionEnv, SHELL }
          });
          ownTmuxSessions.add(tmuxName);
          Promise.all([
            execFileAsync(TMUX, ['set-option', '-t', tmuxName, 'history-limit', '10000'], { timeout: 5000 }).catch(() => {}),
            execFileAsync(TMUX, ['set-option', '-t', tmuxName, 'window-size', 'latest'], { timeout: 5000 }).catch(() => {}),
            execFileAsync(TMUX, ['set-option', '-t', tmuxName, 'mouse', 'on'], { timeout: 5000 }).catch(() => {}),
            execFileAsync(TMUX, ['set-option', '-sg', 'escape-time', '10'], { timeout: 5000 }).catch(() => {}),
          ]).catch(() => {});
        }
      } else {
        const shellArgs = os.platform() === 'win32' ? ['-NoLogo'] : ['-l'];
        proc = pty.spawn(SHELL, shellArgs, {
          name: 'xterm-256color', cols, rows, cwd,
          env: sessionEnv
        });
      }
    } catch (e) {
      send(0x02, `Failed to spawn shell: ${e.message}\r\n`);
      ws.close();
      return;
    }

    // Back-pressure + adaptive burst coalescing + client xterm watermark ACK (0x04)
    let paused = false;
    let procExited = false;
    const HIGH_WATER = 4 * 1024 * 1024;
    const LOW_WATER  = 1 * 1024 * 1024;
    const ACK_HIGH_WATER = 512 * 1024;
    const ACK_LOW_WATER  = 128 * 1024;
    let ackEnabled = false;
    let unackedBytes = 0;

    let drainTimer = null;
    function maybeResumePty() {
      if (!paused || procExited) return;
      if (ws.bufferedAmount >= LOW_WATER) return;
      if (ackEnabled && unackedBytes >= ACK_LOW_WATER) return;
      try { proc.resume(); paused = false; } catch (_) {}
    }
    function scheduleDrain() {
      if (drainTimer) return;
      drainTimer = setTimeout(() => {
        drainTimer = null;
        maybeResumePty();
        if (paused) scheduleDrain();
      }, 30);
      if (drainTimer && drainTimer.unref) drainTimer.unref();
    }
    function checkBackpressure() {
      if (paused || procExited) return;
      if (ws.bufferedAmount > HIGH_WATER || (ackEnabled && unackedBytes > ACK_HIGH_WATER)) {
        try { proc.pause(); paused = true; } catch (_) {}
        scheduleDrain();
      }
    }

    // Adaptive output micro-coalescing:
    //  - Interactive typing / idle output (>8ms since previous chunk & <4KB): 0ms immediate flush.
    //  - Rapid bursts (e.g. builds, cat, find): coalesce up to 3ms or 32KB per WS frame.
    const COALESCE_MS = 3;
    const COALESCE_MAX_BYTES = 32 * 1024;
    const BURST_WINDOW_MS = 8;
    let pendingChunks = [];
    let pendingBytes = 0;
    let coalesceTimer = null;
    let lastDataAt = 0;

    function flushOutput() {
      if (coalesceTimer) { clearTimeout(coalesceTimer); coalesceTimer = null; }
      if (!pendingChunks.length) return;
      const chunks = pendingChunks;
      pendingChunks = [];
      pendingBytes = 0;
      if (ws.readyState !== WebSocket.OPEN) return;
      const payload = chunks.length === 1 ? chunks[0] : chunks.join('');
      const sentBytes = send(0x00, payload);
      if (ackEnabled) unackedBytes += sentBytes;
      checkBackpressure();
    }

    const dataSubscription = proc.onData(data => {
      if (ws.readyState !== WebSocket.OPEN) return;
      const now = Date.now();
      const str = typeof data === 'string' ? data : data.toString('utf8');
      const len = str.length;
      const isBurst = (now - lastDataAt) < BURST_WINDOW_MS;
      lastDataAt = now;

      if (!isBurst && pendingChunks.length === 0 && len < 4096) {
        const sentBytes = send(0x00, str);
        if (ackEnabled) unackedBytes += sentBytes;
        checkBackpressure();
        return;
      }
      pendingChunks.push(str);
      pendingBytes += len;
      if (pendingBytes >= COALESCE_MAX_BYTES) {
        flushOutput();
      } else if (!coalesceTimer) {
        coalesceTimer = setTimeout(flushOutput, COALESCE_MS);
        if (coalesceTimer && coalesceTimer.unref) coalesceTimer.unref();
      }
    });

    const useInMemory = sessionId && !TMUX;
    const useTmux = TMUX && sessionId;

    const exitSubscription = proc.onExit(({ exitCode } = {}) => {
      if (procExited) return;
      flushOutput();
      procExited = true;
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
      const code = Number.isInteger(exitCode) ? exitCode & 0xff : 0;
      if (!useTmux) send(0x01, Buffer.from([code]));
      ws.close(1000, useTmux ? 'Detached' : 'Process exited');
    });

    if (useInMemory && !reattached) {
      ptySessions.set(sessionId, { proc, exited: false, createdAt: Date.now(), lastActive: Date.now(), attached: 1 });
      proc.onExit(({ exitCode } = {}) => {
        const entry = ptySessions.get(sessionId);
        if (entry && entry.proc === proc) {
          entry.exited = true; entry.proc = null; entry.attached = 0;
          entry.exitCode = Number.isInteger(exitCode) ? exitCode & 0xff : 0;
          entry.lastActive = Date.now();
        }
      });
    } else if (useInMemory && reattached) {
      const entry = ptySessions.get(sessionId);
      if (entry) {
        entry.proc = proc; entry.exited = false;
        entry.lastActive = Date.now(); entry.attached = (entry.attached || 0) + 1;
      }
    }

    ws.isAlive = true;
    const pingInterval = setInterval(() => {
      if (!ws.isAlive) { clearInterval(pingInterval); ws.terminate(); return; }
      ws.isAlive = false;
      ws.ping();
    }, 30000);
    ws.on('pong', () => { ws.isAlive = true; });

    const handleWsMessage = raw => {
      if (procExited || ws.readyState !== WebSocket.OPEN) return;
      try {
        if (useInMemory && sessionId) {
          const _e = ptySessions.get(sessionId);
          if (_e) _e.lastActive = Date.now();
        }
        const buf  = Buffer.isBuffer(raw) ? raw : Buffer.from(raw);
        if (buf.length < 1) return;
        const type = buf[0];
        if (type === 0x00) {
          let end = Math.min(buf.length, 1048577);
          if (buf.length > end) {
            send(0x02, 'Input chunk exceeded 1 MB limit and was truncated.\r\n');
          }
          if (end > 1 && buf.length > end) {
            let back = end - 1;
            let cont = 0;
            while (back > 1 && cont < 3 && buf[back] >= 0x80 && buf[back] < 0xC0) { back--; cont++; }
            if (cont > 0 && cont < 4 && back > 1 && buf[back] >= 0xC0) {
              const need = buf[back] >= 0xF0 ? 4 : buf[back] >= 0xE0 ? 3 : 2;
              if (end - back < need) end = back;
            }
          }
          proc.write(buf.toString('utf8', 1, end));
        } else if (type === 0x02) {
          ws.isAlive = true;
          return;
        } else if (type === 0x04 && buf.length >= 5) {
          // Client xterm flow-control watermark ACK (uint32LE acked bytes)
          ackEnabled = true;
          const acked = buf.readUInt32LE(1);
          unackedBytes = Math.max(0, unackedBytes - acked);
          maybeResumePty();
          return;
        } else if (type === 0x01 && buf.length >= 5) {
          let c = buf.readUInt16LE(1), r = buf.readUInt16LE(3);
          c = Math.min(Math.max(2, c), 500);
          r = Math.min(Math.max(2, r), 500);
          proc.resize(c, r);
        }
      } catch (e) {
        if (e.code === 'EBADF' || /\bEBADF\b/.test(e.message || '')) {
          procExited = true;
          if (coalesceTimer) { clearTimeout(coalesceTimer); coalesceTimer = null; }
          if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
          if (useInMemory) {
            const prev = ptySessions.get(sessionId);
            ptySessions.set(sessionId, { proc: null, exited: true, recoverable: true, createdAt: (prev && prev.createdAt) || Date.now(), lastActive: Date.now(), attached: 0, exitCode: 1 });
          }
          send(0x02, 'Terminal connection lost. Reconnect to resume.\r\n');
          ws.close(1011, 'Terminal unavailable');
          try { proc.kill(); } catch {}
          return;
        }
        console.error('WS message error:', e.message);
      }
    };

    ws.on('message', handleWsMessage);

    let cleaned = false;
    const cleanup = () => {
      if (cleaned) return;
      cleaned = true;
      clearInterval(pingInterval);
      if (coalesceTimer) { clearTimeout(coalesceTimer); coalesceTimer = null; }
      if (drainTimer) { clearTimeout(drainTimer); drainTimer = null; }
      pendingChunks = [];
      pendingBytes = 0;
      dataSubscription?.dispose();
      exitSubscription?.dispose();
      if (paused) { try { proc.resume(); } catch {} paused = false; }
      if (useInMemory && sessionId) {
        const _e = ptySessions.get(sessionId);
        if (_e) { _e.attached = Math.max(0, (_e.attached || 1) - 1); _e.lastActive = Date.now(); }
        return;
      }
      try { proc.kill(); } catch {}
    };
    ws.on('close', cleanup);
    ws.on('error', cleanup);
  });
  function startNamespace() {
    const prior = readTmuxClaim();
    if (prior && prior.pid !== process.pid && tmuxClaimLive(prior)) {
      tmuxSweepsArmed = false;
      console.log(`  tmux namespace owned by live PID ${prior.pid} — orphan sweeps disabled`);
    } else {
      writeTmuxClaim();
      cleanupOrphanTmuxSessions();
    }
  }
  let disposed = false;
  function dispose() {
    if (disposed) return;
    disposed = true;
    clearInterval(wsAuthSweep);
    clearInterval(wsAuthFailsSweep);
    clearInterval(ptySessionSweep);
    for (const ws of wss.clients) { try { ws.terminate(); } catch {} }
    if (TMUX && (ownTmuxSessions.size || tmuxSweepsArmed)) {
      try {
        const out = execFileSync(TMUX, ['list-sessions', '-F', '#{session_name}'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], timeout: 5000 }).trim();
        // Kill owned sessions and eligible legacy orphans only. Foreign
        // namespaces and unowned sessions with attached clients are spared.
        for (const s of out.split('\n')) {
          const k = tmuxKind(s);
          if (k === null || k === 'foreign') continue;
          if (ownTmuxSessions.has(s)) {
            try { execFileSync(TMUX, ['kill-session', '-t', s], { stdio: 'ignore', timeout: 5000 }); } catch {}
          } else if (tmuxSweepsArmed && k === 'legacy' && !tmuxHasClients(s)) {
            try { execFileSync(TMUX, ['kill-session', '-t', s], { stdio: 'ignore', timeout: 5000 }); } catch {}
          }
        }
      } catch {}
    }
    releaseTmuxClaim();
    for (const entry of ptySessions.values()) {
      try { entry.proc.kill(); } catch {}
    }
    ptySessions.clear();
  }
  return { getTMUX, tmuxKind, tmuxClaimPath, readTmuxClaim, writeTmuxClaim,
    releaseTmuxClaim, tmuxClaimLive, startNamespace, dispose,
    broadcastClientEvent, pushSessionRevoked, closeInvalidSockets };
}

module.exports = { createTerminalService };
