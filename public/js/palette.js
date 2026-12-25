// ── Unified Command Palette ──
// Upgrades #finder-overlay into a prefix-aware, fuzzy command & file palette
// with zero-char recents, instant local providers, and incremental /api/search merge.
let _paletteTimer = null;
let _paletteIdx = 0;
let _paletteAbort = null;
let _paletteLocalItems = [];
let _paletteRemoteItems = [];
let _paletteItems = [];
let _palettePortsCache = null;
let _palettePortsTs = 0;
let _paletteBranchesCache = null;
let _paletteBranchesTs = 0;
let _paletteRecentCmds = [];

const PALETTE_RECENT_KEY = 'wt-palette-recents';

try {
  const saved = JSON.parse(safeStorage.getItem(PALETTE_RECENT_KEY) || '[]');
  if (Array.isArray(saved)) _paletteRecentCmds = saved.slice(0, 12);
} catch {}

function _recordPaletteRecent(id) {
  if (!id) return;
  _paletteRecentCmds = [id, ..._paletteRecentCmds.filter(x => x !== id)].slice(0, 12);
  safeStorage.setItem(PALETTE_RECENT_KEY, JSON.stringify(_paletteRecentCmds));
}

function _fuzzyScore(query, target) {
  const q = String(query || '').toLowerCase();
  const t = String(target || '').toLowerCase();
  if (!q) return 1;
  if (!t) return 0;
  if (t === q) return 1000;
  if (t.startsWith(q)) return 800 - (t.length - q.length);
  const idx = t.indexOf(q);
  if (idx !== -1) return 500 - idx * 2 - (t.length - q.length) * 0.2;
  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti++) {
    if (t[ti] === q[qi]) {
      streak++;
      const boundary = ti === 0 || /[\s\-_./:]/.test(t[ti - 1]);
      score += 10 + streak * 4 + (boundary ? 12 : 0);
      qi++;
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? Math.max(1, score - (t.length - q.length) * 0.1) : 0;
}

function showGitAdvancedTool(fieldId) {
  try {
    if (typeof selectRailPane === 'function') selectRailPane('git', { forceOpen: true });
    const panel = document.getElementById('git-panel');
    if (panel) panel.classList.add('open');
    if (panel && !panel.classList.contains('show-rare') && typeof toggleGitAdvanced === 'function') toggleGitAdvanced();
    const el = fieldId ? document.getElementById(fieldId) : null;
    if (el) setTimeout(() => { try { el.focus(); } catch {} }, 30);
  } catch {}
}

function _paletteCommands() {
  const list = [
    { id: 'cmd:new-term', title: 'New Terminal Tab', subtitle: 'Open a new shell session', badge: 'Command', run: () => newTab() },
    { id: 'cmd:sessions', title: 'Terminal Sessions', subtitle: 'Attach or manage running shell sessions (Alt+S)', badge: 'Command', run: () => { if (typeof openTerminalSessionsModal === 'function') openTerminalSessionsModal(); } },
    { id: 'cmd:ports', title: 'Listening Ports & Preview', subtitle: 'Inspect local servers and open preview tabs', badge: 'Command', run: () => { if (typeof openPortsModal === 'function') openPortsModal(); } },
    { id: 'cmd:toggle-tiles', title: 'Toggle Tiles Mode', subtitle: 'Switch between tabs and multi-pane tiles', badge: 'Command', run: () => { if (typeof toggleTiles === 'function') toggleTiles(); } },
    { id: 'cmd:cycle-tiles-layout', title: 'Cycle Tiles Layout', subtitle: 'Grid / Columns / Rows / Main + Side', badge: 'Command', run: () => { if (typeof cycleTilesLayout === 'function') cycleTilesLayout(); } },
    { id: 'cmd:services', title: 'Services & Containers', subtitle: 'Manage Docker, Podman, and systemd services', badge: 'Command', run: () => { if (typeof openServicesPanel === 'function') openServicesPanel(); } },
    { id: 'cmd:hosts', title: 'Servers / Multi-Server Hub', subtitle: 'Switch or manage remote WebTun servers', badge: 'Command', run: () => { if (typeof openHostsModal === 'function') openHostsModal(); } },
    { id: 'cmd:settings', title: 'Open Settings', subtitle: 'Theme, terminal, security, tunnels, passkeys', badge: 'Command', run: () => openSettings() },
    { id: 'cmd:tunnels', title: 'Open Tunnels Settings', subtitle: 'Create Quick or Named Cloudflare Tunnels', badge: 'Command', run: () => openSettings('tunnel') },
    { id: 'cmd:security', title: 'Open Security Settings', subtitle: 'Passkeys, sessions, users, audit log', badge: 'Command', run: () => openSettings('security') },
    { id: 'cmd:ssh', title: 'SSH Access', subtitle: 'Copy SSH command or manage keys', badge: 'Command', run: () => { if (typeof openSshPanel === 'function') openSshPanel(); } },
    { id: 'cmd:sys', title: 'System & Network Monitor', subtitle: 'CPU, memory, disk, open ports', badge: 'Command', run: () => { if (typeof openSystemStats === 'function') openSystemStats(); } },
    { id: 'cmd:cmdlib', title: 'Command Library & Snippets', subtitle: 'Run or manage saved shell snippets', badge: 'Command', run: () => { if (typeof toggleCmdLib === 'function') toggleCmdLib(); } },
    { id: 'cmd:history', title: 'Command History', subtitle: 'Browse and re-run recent commands', badge: 'Command', run: () => { if (typeof toggleCmdLib === 'function') { toggleCmdLib(); if (typeof switchCmdTab === 'function') switchCmdTab('history'); } } },
    { id: 'cmd:shortcuts', title: 'Keyboard Shortcuts', subtitle: 'View all WebTun shortcuts', badge: 'Command', run: () => { if (typeof openShortcuts === 'function') openShortcuts(); } },
    { id: 'cmd:launchpad', title: 'Toggle Launchpad', subtitle: 'Open workspace home dashboard', badge: 'Command', run: () => { if (typeof toggleLaunchpad === 'function') toggleLaunchpad(); } },
    { id: 'cmd:split-files', title: 'Toggle File Explorer', subtitle: 'Show or hide the file sidebar', badge: 'Command', run: () => { if (typeof toggleSidebar === 'function') toggleSidebar(); } },
    { id: 'cmd:rail-files', title: 'Show Files Sidebar', subtitle: 'Switch left rail to File Explorer', badge: 'Command', run: () => { if (typeof selectRailPane === 'function') selectRailPane('files', { forceOpen: true }); } },
    { id: 'cmd:rail-git', title: 'Show Git Sidebar', subtitle: 'Switch left rail to Source Control', badge: 'Command', run: () => { if (typeof selectRailPane === 'function') selectRailPane('git', { forceOpen: true }); } },
    { id: 'cmd:git-merge', title: 'Git: Merge or Delete Branch…', subtitle: 'Show advanced Git actions and focus branch tools', badge: 'Command', run: () => showGitAdvancedTool('git-manage-branch') },
    { id: 'cmd:git-blame', title: 'Git: Blame File…', subtitle: 'Show advanced Git actions and focus blame tool', badge: 'Command', run: () => showGitAdvancedTool('git-blame-file') },
    { id: 'cmd:git-tag', title: 'Git: Create Tag…', subtitle: 'Show advanced Git actions and focus tag tool', badge: 'Command', run: () => showGitAdvancedTool('git-tag-input') },
    { id: 'cmd:rail-services', title: 'Show Services Sidebar', subtitle: 'Switch left rail to Services & Containers', badge: 'Command', run: () => { if (typeof selectRailPane === 'function') selectRailPane('services', { forceOpen: true }); } },
    { id: 'cmd:rail-snippets', title: 'Show Snippets Sidebar', subtitle: 'Switch left rail to Snippets & History', badge: 'Command', run: () => { if (typeof selectRailPane === 'function') selectRailPane('snippets', { forceOpen: true }); } },
    { id: 'cmd:trash', title: 'Open Trash', subtitle: 'Restore or permanently delete recently removed files', badge: 'Command', run: () => { if (typeof openTrash === 'function') openTrash(); } },
    { id: 'cmd:sym-outline', title: 'Editor: Symbol Outline', subtitle: 'Jump to functions, classes, headings in active file (Ctrl+Shift+O)', badge: 'Editor', run: () => { if (typeof openSymbolOutline === 'function') openSymbolOutline(); } },
    { id: 'cmd:fold-all', title: 'Editor: Fold All Blocks', subtitle: 'Collapse all foldable regions in active editor', badge: 'Editor', run: () => { const cm = typeof getActiveEditorInstance === 'function' ? getActiveEditorInstance() : null; if (cm && typeof cm.foldAll === 'function') cm.foldAll(); } },
    { id: 'cmd:unfold-all', title: 'Editor: Unfold All Blocks', subtitle: 'Expand all folded regions in active editor', badge: 'Editor', run: () => { const cm = typeof getActiveEditorInstance === 'function' ? getActiveEditorInstance() : null; if (cm && typeof cm.unfoldAll === 'function') cm.unfoldAll(); } },
    { id: 'cmd:ws-save', title: 'Workspace: Save Current Preset', subtitle: 'Save tile layout, split ratio, sidebar rail, and tab directories', badge: 'Workspace', run: () => { if (typeof promptSaveWorkspacePreset === 'function') promptSaveWorkspacePreset(); } },
    { id: 'cmd:ws-switch', title: 'Workspace: Switch Preset', subtitle: 'Open saved workspace layouts for this host', badge: 'Workspace', run: () => { if (typeof openWorkspacePresetsModal === 'function') openWorkspacePresetsModal(); } },
  ];
  try {
    if (typeof loadWorkspacePresets === 'function') {
      const presets = loadWorkspacePresets();
      for (const p of presets) {
        if (!p || !p.id || !p.name) continue;
        const cnt = Array.isArray(p.tabs) ? p.tabs.length : 0;
        list.push({
          id: `ws:${p.id}`,
          title: `Workspace: ${p.name}`,
          subtitle: `${cnt} tab${cnt === 1 ? '' : 's'} · ${p.tilesMode ? `Tiles (${p.tilesLayout || 'grid'})` : 'Single focus'}`,
          badge: 'Workspace',
          run: () => { if (typeof applyWorkspacePreset === 'function') return applyWorkspacePreset(p.id); },
        });
      }
    }
  } catch {}
  const themes = ['system', 'tokyonight', 'light', 'catppuccin-latte', 'nord-light', 'solarized', 'gruvbox', 'dracula', 'monokai', 'oled'];
  for (const th of themes) {
    list.push({
      id: `theme:${th}`,
      title: `Theme: ${th}`,
      subtitle: 'Switch interface color theme',
      badge: 'Theme',
      run: () => { if (typeof applyTheme === 'function') applyTheme(th, true); },
    });
  }
  return list;
}

function _parsePaletteQuery(raw) {
  const s = String(raw || '').trim();
  if (!s) return { prefix: '', q: '' };
  const ch = s[0];
  if (ch === '>' || ch === '@' || ch === ':' || ch === '/' || ch === '#') {
    return { prefix: ch, q: s.slice(1).trim() };
  }
  return { prefix: '', q: s };
}

function _collectLocalPaletteItems(prefix, q) {
  const items = [];
  const want = (p) => !prefix || prefix === p;

  if (want('@')) {
    const allTabs = Array.isArray(tabs) ? tabs : [];
    for (const t of allTabs) {
      const label = t.name || t.title || (t.type === 'file' ? (t.path || 'File') : 'Terminal');
      const sub = t.type === 'file' ? t.path : (t.type === 'preview' ? `Preview :${t.port || ''}` : 'Terminal tab');
      const score = _fuzzyScore(q, `${label} ${sub}`);
      if (score > 0) {
        items.push({
          id: `tab:${t.id}`,
          kind: 'tab',
          title: label,
          subtitle: sub,
          badge: t.type === 'file' ? 'File Tab' : (t.type === 'preview' ? 'Preview' : 'Tab'),
          score: score + (prefix === '@' ? 50 : 20),
          run: () => {
            if (typeof getTabById === 'function' && !getTabById(t.id)) { toast('Tab no longer open', 'warning'); return; }
            return activateTab(t.id);
          },
        });
      }
    }
    const syms = typeof getActiveEditorSymbols === 'function' ? getActiveEditorSymbols() : [];
    for (const sym of syms) {
      const score = _fuzzyScore(q, `${sym.name} ${sym.kind}`);
      if (score > 0) {
        items.push({
          id: `sym:${sym.line}:${sym.name}`,
          kind: 'symbol',
          title: sym.name,
          subtitle: `${sym.kind} · line ${sym.line}`,
          badge: 'Symbol',
          score: score + (prefix === '@' ? 65 : 15),
          run: () => {
            const cm = typeof getActiveEditorInstance === 'function' ? getActiveEditorInstance() : null;
            if (!cm) return;
            const ln = Math.max(0, (sym.line || 1) - 1);
            cm.setCursor({ line: ln, ch: 0 });
            if (typeof cm.scrollIntoView === 'function') cm.scrollIntoView({ line: ln, ch: 0 }, 80);
            if (typeof cm.flashLine === 'function') cm.flashLine(sym.line);
            cm.focus();
          },
        });
      }
    }
  }

  if (want('>')) {
    for (const c of _paletteCommands()) {
      const score = _fuzzyScore(q, `${c.title} ${c.subtitle}`);
      if (score > 0) {
        const recentBoost = _paletteRecentCmds.includes(c.id) ? (30 - _paletteRecentCmds.indexOf(c.id) * 2) : 0;
        items.push(Object.assign({}, c, { kind: 'cmd', score: score + recentBoost + (prefix === '>' ? 60 : 10) }));
      }
    }
    const snippets = typeof getCmdLib === 'function' ? getCmdLib() : [];
    if (Array.isArray(snippets)) {
      for (const s of snippets) {
        const score = _fuzzyScore(q, `${s.name || ''} ${s.desc || ''} ${s.cmd || ''} ${s.cat || ''}`);
        if (score > 0) {
          items.push({
            id: `snip:${s.id || s.name || s.cmd}`,
            kind: 'snippet',
            title: s.name || s.desc || s.cmd,
            subtitle: s.cmd || '',
            badge: 'Snippet',
            score: score + 5,
            run: () => {
              if (typeof runCmdLib === 'function') return runCmdLib(s.cmd);
              if (typeof sendInput === 'function') sendInput(`${s.cmd}\r`);
            },
          });
        }
      }
    }
  }

  if (want(':')) {
    const ports = Array.isArray(_palettePortsCache) ? _palettePortsCache : [];
    for (const p of ports) {
      const procName = p.proc || p.process || p.name || '';
      const score = _fuzzyScore(q, `${p.port} ${procName} ${p.addr || ''}`);
      if (score > 0) {
        items.push({
          id: `port:${p.port}`,
          kind: 'port',
          title: `Preview localhost:${p.port}`,
          subtitle: `${procName || 'Listening'}${p.addr ? ` (${p.addr})` : ''}`,
          badge: 'Port',
          score: score + (prefix === ':' ? 80 : 0),
          run: () => {
            if (typeof openPreviewTab === 'function') openPreviewTab(p.port);
            else if (typeof newPreviewTab === 'function') newPreviewTab(p.port);
          },
        });
      }
    }
  }

  if (want('#')) {
    const branches = Array.isArray(_paletteBranchesCache) ? _paletteBranchesCache : [];
    for (const b of branches) {
      const name = typeof b === 'string' ? b : (b.name || '');
      if (!name) continue;
      const score = _fuzzyScore(q, name);
      if (score > 0) {
        items.push({
          id: `branch:${name}`,
          kind: 'branch',
          title: name,
          subtitle: b.current ? 'Current Git branch' : 'Checkout Git branch',
          badge: 'Git',
          score: score + (prefix === '#' ? 80 : 0),
          run: async () => {
            if (b.current) { toast(`Already on ${name}`, 'info'); return; }
            const r = await api('/api/git/switch', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify({ path: currentPath, branch: name }),
            });
            if (r.error) toast(r.error, 'error');
            else {
              toast(`Switched to ${name}`, 'success');
              if (typeof refreshGitPanel === 'function') refreshGitPanel(currentPath, true);
            }
          },
        });
      }
    }
  }

  if (!prefix && !q) {
    // Zero-character state: show active tabs, recent commands, and top commands
    const seen = new Set();
    const zero = [];
    for (const it of items) {
      if (it.kind === 'tab' && !seen.has(it.id)) { seen.add(it.id); zero.push(it); }
    }
    for (const rid of _paletteRecentCmds) {
      const found = items.find(i => i.id === rid);
      if (found && !seen.has(found.id)) { seen.add(found.id); zero.push(found); }
    }
    for (const it of items) {
      if (it.kind === 'cmd' && !seen.has(it.id) && zero.length < 18) { seen.add(it.id); zero.push(it); }
    }
    return zero;
  }

  items.sort((a, b) => b.score - a.score);
  return items.slice(0, 30);
}

async function _primePaletteAsyncProviders(prefix) {
  const now = Date.now();
  if ((!prefix || prefix === ':') && (now - _palettePortsTs > 8000 || !_palettePortsCache)) {
    _palettePortsTs = now;
    try {
      const r = await api('/api/ports');
      if (Array.isArray(r.ports)) {
        _palettePortsCache = r.ports;
        if (document.getElementById('finder-overlay')?.classList.contains('open')) _rebuildPaletteResults(false);
      }
    } catch {}
  }
  const curPath = currentPath || '';
  if (prefix === '#' && (now - _paletteBranchesTs > 8000 || !_paletteBranchesCache || window._paletteBranchesPath !== curPath)) {
    _paletteBranchesTs = now;
    window._paletteBranchesPath = curPath;
    try {
      const r = await api(`/api/git/branches?path=${encodeURIComponent(curPath)}`);
      if (Array.isArray(r.branches) && window._paletteBranchesPath === curPath) {
        _paletteBranchesCache = r.branches;
        if (document.getElementById('finder-overlay')?.classList.contains('open')) _rebuildPaletteResults(false);
      }
    } catch {}
  }
}

function _renderPaletteList(preserveActiveId) {
  const res = document.getElementById('finder-results');
  if (!res) return;
  const merged = [..._paletteLocalItems, ..._paletteRemoteItems];
  _paletteItems = merged;
  if (!merged.length) {
    res.innerHTML = '<div style="padding:18px;text-align:center;color:var(--fg3);font-size:12px">No matching commands, tabs, or files</div>';
    _paletteIdx = 0;
    return;
  }
  if (preserveActiveId) {
    const idx = merged.findIndex(x => x.id === preserveActiveId);
    _paletteIdx = idx >= 0 ? idx : Math.min(_paletteIdx, merged.length - 1);
  } else {
    _paletteIdx = Math.min(_paletteIdx, merged.length - 1);
  }
  res.innerHTML = '';
  merged.forEach((item, idx) => {
    const row = document.createElement('div');
    row.className = 'finder-item' + (idx === _paletteIdx ? ' active' : '');
    row.dataset.paletteIdx = String(idx);
    row.innerHTML = `
      <span class="palette-badge">${esc(item.badge || 'Item')}</span>
      <span class="palette-main">
        <span class="fi-name">${esc(item.title)}</span>
        <span class="fi-path">${esc(item.subtitle || '')}</span>
      </span>
    `;
    row.addEventListener('click', () => _executePaletteItem(idx));
    row.addEventListener('mousemove', () => {
      if (_paletteIdx === idx) return;
      const prev = res.children[_paletteIdx];
      if (prev) prev.classList.remove('active');
      _paletteIdx = idx;
      row.classList.add('active');
    });
    res.appendChild(row);
  });
}

function _executePaletteItem(idx) {
  const item = _paletteItems[idx];
  if (!item) return;
  closeOverlay('finder-overlay');
  _recordPaletteRecent(item.id);
  try {
    const res = item.run && item.run();
    if (res && typeof res.catch === 'function') res.catch(e => toast(e.message || 'Action failed', 'error'));
  } catch (e) {
    toast(e.message || 'Action failed', 'error');
  }
}

function cancelPaletteSearch() {
  clearTimeout(_paletteTimer);
  _paletteTimer = null;
  if (_paletteAbort) { _paletteAbort.abort(); _paletteAbort = null; }
}

function _rebuildPaletteResults(resetIdx) {
  const inp = document.getElementById('finder-input');
  const raw = inp ? inp.value : '';
  const { prefix, q } = _parsePaletteQuery(raw);
  const prevId = !resetIdx && _paletteItems[_paletteIdx] ? _paletteItems[_paletteIdx].id : null;
  _paletteLocalItems = _collectLocalPaletteItems(prefix, q);
  if (prefix && prefix !== '/') _paletteRemoteItems = [];
  if (resetIdx) _paletteIdx = 0;
  _renderPaletteList(prevId);
}

function openFinder(initialPrefix) {
  openOverlay('finder-overlay');
  const inp = document.getElementById('finder-input');
  _paletteRemoteItems = [];
  _paletteIdx = 0;
  if (inp) {
    inp.value = typeof initialPrefix === 'string' ? initialPrefix : '';
    inp.focus();
  }
  _rebuildPaletteResults(true);
  _primePaletteAsyncProviders(_parsePaletteQuery(inp ? inp.value : '').prefix);
}

function doFinderSearch() {
  cancelPaletteSearch();
  const inp = document.getElementById('finder-input');
  const raw = inp ? inp.value : '';
  const { prefix, q } = _parsePaletteQuery(raw);
  _paletteRemoteItems = [];
  _rebuildPaletteResults(true);
  _primePaletteAsyncProviders(prefix);

  // Remote file search runs when prefix is '' or '/' and query length >= 2
  if ((prefix === '' || prefix === '/') && q.length >= 2) {
    _paletteTimer = setTimeout(async () => {
      const ac = new AbortController();
      _paletteAbort = ac;
      try {
        const data = await api(
          `/api/search?q=${encodeURIComponent(q)}&path=${encodeURIComponent(currentPath || '')}`,
          { signal: ac.signal }
        );
        if (ac.signal.aborted) return;
        const results = Array.isArray(data.results) ? data.results : [];
        const activeId = _paletteItems[_paletteIdx] ? _paletteItems[_paletteIdx].id : null;
        _paletteRemoteItems = results.slice(0, 40).map(item => ({
          id: `file:${item.path}`,
          kind: 'file',
          title: item.name,
          subtitle: item.rel || item.path,
          badge: item.isDir ? 'Folder' : 'File',
          score: 100,
          run: () => {
            if (item.isDir) {
              if (typeof selectRailPane === 'function') selectRailPane('files', { forceOpen: true });
              else if (typeof sidebarOpen !== 'undefined' && !sidebarOpen && typeof toggleSidebar === 'function') toggleSidebar();
              loadFiles(item.path);
            } else {
              openFileEditor(item.path);
            }
          },
        }));
        _renderPaletteList(activeId);
      } catch (e) {
        if (e && e.name !== 'AbortError') { /* ignore transient search errors */ }
      } finally {
        if (_paletteAbort === ac) _paletteAbort = null;
      }
    }, 150);
  }
}

function finderKeydown(e) {
  const res = document.getElementById('finder-results');
  if (!res) return;
  const items = res.querySelectorAll('.finder-item');
  if (e.key === 'ArrowDown') {
    e.preventDefault();
    if (!items.length) return;
    items[_paletteIdx]?.classList.remove('active');
    _paletteIdx = (_paletteIdx + 1) % items.length;
    items[_paletteIdx]?.classList.add('active');
    items[_paletteIdx]?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'ArrowUp') {
    e.preventDefault();
    if (!items.length) return;
    items[_paletteIdx]?.classList.remove('active');
    _paletteIdx = (_paletteIdx - 1 + items.length) % items.length;
    items[_paletteIdx]?.classList.add('active');
    items[_paletteIdx]?.scrollIntoView({ block: 'nearest' });
  } else if (e.key === 'Enter') {
    e.preventDefault();
    if (_paletteItems.length) _executePaletteItem(_paletteIdx);
  } else if (e.key === 'Escape') {
    e.preventDefault();
    closeOverlay('finder-overlay');
  }
}

function setPalettePrefix(el) {
  const p = el && el.dataset ? (el.dataset.prefix || '') : '';
  const inp = document.getElementById('finder-input');
  if (!inp) return;
  inp.value = p;
  inp.focus();
  doFinderSearch();
}

uiActions.register('click', {
  'open-finder': function () { return openFinder(''); },
  'open-command-palette': function () { return openFinder('> '); },
  'palette-prefix': function () { return setPalettePrefix(this); },
});
uiActions.register('input', {
  'do-finder-search': function () { return doFinderSearch(); },
});
uiActions.register('keydown', {
  'finder-keydown': function (event) { return finderKeydown(event); },
});
