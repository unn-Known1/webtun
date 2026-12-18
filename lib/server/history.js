'use strict';

const fs = require('fs');
const path = require('path');

function createHistoryService(options) {
  const {
    app,
    checkPin,
    requireRole = () => (_req, _res, next) => next(),
    dataDir,
    historyMaxAllowed = () => 500,
    sendErr,
  } = options;

  const HISTORY_FILE = path.join(dataDir, '.cmdhist.json');
  let cmdHistory = [];
  let cmdHistMax = 50;
  let _cmdHistSaveTimer = null;
  let _cmdHistWriteChain = Promise.resolve();

  function loadCmdHistory() {
    try {
      const parsed = JSON.parse(fs.readFileSync(HISTORY_FILE, 'utf8'));
      const items = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.items) ? parsed.items : []);
      const cap = historyMaxAllowed();
      cmdHistory = items.filter(it => it && typeof it.cmd === 'string').slice(0, cap);
      if (parsed && !Array.isArray(parsed) && Number.isInteger(parsed.max) && parsed.max >= 10 && parsed.max <= cap) {
        cmdHistMax = parsed.max;
      }
      if (cmdHistory.length > cmdHistMax) cmdHistory.length = cmdHistMax;
    } catch {
      cmdHistory = [];
    }
  }

  function saveCmdHistory() {
    if (_cmdHistSaveTimer) clearTimeout(_cmdHistSaveTimer);
    _cmdHistSaveTimer = setTimeout(() => {
      _cmdHistSaveTimer = null;
      const payload = JSON.stringify({ max: cmdHistMax, items: cmdHistory });
      _cmdHistWriteChain = _cmdHistWriteChain.then(async () => {
        try {
          const tmp = HISTORY_FILE + '.tmp';
          await fs.promises.writeFile(tmp, payload, { mode: 0o600 });
          try { await fs.promises.chmod(tmp, 0o600); } catch {}
          await fs.promises.rename(tmp, HISTORY_FILE);
        } catch {}
      });
    }, 1000);
    if (_cmdHistSaveTimer && _cmdHistSaveTimer.unref) _cmdHistSaveTimer.unref();
  }

  app.get('/api/history', checkPin, (req, res) => {
    try {
      const cap = historyMaxAllowed();
      if (cmdHistMax > cap) cmdHistMax = cap;
      if (cmdHistory.length > cmdHistMax) {
        cmdHistory.length = cmdHistMax;
        saveCmdHistory();
      }
    } catch {}
    res.json({ history: cmdHistory, max: cmdHistMax });
  });

  app.post('/api/history', checkPin, requireRole('operator', 'admin'), (req, res) => {
    try {
      const { cmd, max, compact } = req.body || {};
      if (max !== undefined) {
        const cap = historyMaxAllowed();
        if (!Number.isInteger(max) || max < 10 || max > cap) {
          return res.status(400).json({ error: `max must be integer 10-${cap}` });
        }
        cmdHistMax = max;
      }
      if (!cmd || typeof cmd !== 'string' || !cmd.trim()) {
        saveCmdHistory();
        if (compact) return res.json({ success: true, count: cmdHistory.length, max: cmdHistMax });
        return res.json({ success: true, history: cmdHistory, max: cmdHistMax });
      }
      let clean = cmd.trim();
      if (clean.length > 1000) clean = clean.slice(0, 1000);
      if (!clean) return res.status(400).json({ error: 'cmd is empty' });
      let entry;
      if (cmdHistory.length && cmdHistory[0].cmd === clean) {
        cmdHistory[0].time = Date.now();
        cmdHistory[0].count = (cmdHistory[0].count || 1) + 1;
        entry = cmdHistory[0];
      } else {
        entry = { cmd: clean, time: Date.now(), count: 1 };
        cmdHistory.unshift(entry);
      }
      if (cmdHistory.length > cmdHistMax) cmdHistory.length = cmdHistMax;
      saveCmdHistory();
      if (compact) return res.json({ success: true, entry, count: cmdHistory.length, max: cmdHistMax });
      res.json({ success: true, history: cmdHistory });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.delete('/api/history', checkPin, requireRole('operator', 'admin'), (req, res) => {
    cmdHistory = [];
    saveCmdHistory();
    res.json({ success: true });
  });

  app.delete('/api/history/:index', checkPin, requireRole('operator', 'admin'), (req, res) => {
    const idx = parseInt(req.params.index, 10);
    if (isNaN(idx) || idx < 0 || idx >= cmdHistory.length) {
      return res.status(400).json({ error: 'invalid index' });
    }
    cmdHistory.splice(idx, 1);
    saveCmdHistory();
    res.json({ success: true, history: cmdHistory });
  });

  function dispose() {
    if (_cmdHistSaveTimer) {
      clearTimeout(_cmdHistSaveTimer);
      _cmdHistSaveTimer = null;
    }
  }

  return { loadCmdHistory, saveCmdHistory, dispose };
}

module.exports = { createHistoryService };
