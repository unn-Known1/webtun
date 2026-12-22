'use strict';
const { Worker, isMainThread, parentPort, workerData } = require('worker_threads');

if (!isMainThread) {
  parentPort.on('message', (msg) => {
    const { id, pattern, content, limit } = msg || {};
    const matches = [];
    try {
      const regex = new RegExp(pattern, 'gi');
      const lines = String(content).split('\n');
      for (let i = 0; i < lines.length && matches.length < (limit || 100); i++) {
        regex.lastIndex = 0;
        const match = regex.exec(lines[i]);
        if (match) matches.push({ line: i + 1, column: match.index, content: lines[i].slice(0, 500) });
      }
    } catch (e) {
      parentPort.postMessage({ id, error: String(e && e.message || e) });
      return;
    }
    parentPort.postMessage({ id, matches });
  });
} else {
  const activeWorkers = new Set();
  let idleWorker = null;
  let idleTimer = null;
  let nextId = 1;

  function terminateWorker() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (idleWorker) {
      try { idleWorker.terminate(); } catch {}
      idleWorker = null;
    }
    for (const w of activeWorkers) {
      try { w.terminate(); } catch {}
    }
    activeWorkers.clear();
  }

  function scheduleIdleCleanup() {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      idleTimer = null;
      if (idleWorker) {
        try { idleWorker.terminate(); } catch {}
        idleWorker = null;
      }
    }, 20000);
    try { idleTimer.unref(); } catch {}
  }

  function acquireWorker() {
    if (idleTimer) { clearTimeout(idleTimer); idleTimer = null; }
    if (idleWorker) {
      const w = idleWorker;
      idleWorker = null;
      activeWorkers.add(w);
      return w;
    }
    const w = new Worker(__filename, { resourceLimits: { maxOldGenerationSizeMb: 32, maxYoungGenerationSizeMb: 4, stackSizeMb: 2 } });
    try { w.unref(); } catch {}
    activeWorkers.add(w);
    return w;
  }

  function releaseWorker(w, healthy) {
    activeWorkers.delete(w);
    w.removeAllListeners('message');
    w.removeAllListeners('error');
    w.removeAllListeners('exit');
    if (healthy && !idleWorker) {
      idleWorker = w;
      scheduleIdleCleanup();
    } else {
      try { w.terminate(); } catch {}
    }
  }

  function matchRegex(pattern, content, limit, timeout = 1000) {
    return new Promise((resolve, reject) => {
      const id = nextId++;
      const w = acquireWorker();
      let settled = false;
      const done = (ok, val, healthy) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        releaseWorker(w, healthy);
        if (ok) resolve(val);
        else reject(val);
      };
      const timer = setTimeout(() => {
        done(false, Object.assign(new Error('Regex search exceeded its time budget; use a literal search or simplify the pattern'), { code: 'REGEX_TIMEOUT', status: 408 }), false);
      }, timeout);
      w.on('message', (msg) => {
        if (!msg || msg.id !== id) return;
        if (msg.error) done(false, new Error(msg.error), true);
        else done(true, msg.matches, true);
      });
      w.on('error', (err) => done(false, err, false));
      w.on('exit', (code) => {
        if (!settled) done(false, new Error('Regex worker exited (' + code + ')'), false);
      });
      try { w.postMessage({ id, pattern, content, limit }); }
      catch (e) { done(false, e, false); }
    });
  }
  module.exports = { matchRegex, terminateWorker };
}