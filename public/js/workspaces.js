// ── Workspace Presets ──
// Saves and restores named workspace layouts per host: tile mode/layout/columns,
// editor split orientation/size, sidebar open/active rail pane, and open tabs.
(function initWorkspacePresetsModule() {
  const MAX_PRESETS = 25;

  function presetStorageKey() {
    const host = (typeof location !== 'undefined' && location.host) ? location.host : 'default';
    return `wt-workspace-presets:${host}`;
  }

  function loadWorkspacePresets() {
    try {
      const raw = safeStorage.getItem(presetStorageKey());
      const parsed = JSON.parse(raw || '[]');
      return Array.isArray(parsed) ? parsed : [];
    } catch {
      return [];
    }
  }

  function saveWorkspacePresets(list) {
    try {
      safeStorage.setItem(presetStorageKey(), JSON.stringify((list || []).slice(0, MAX_PRESETS)));
    } catch {}
  }

  function formatPresetAge(ts) {
    if (!ts) return '';
    const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
    if (diff < 60) return 'just now';
    if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
    if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
    return `${Math.floor(diff / 86400)}d ago`;
  }

  async function captureWorkspacePreset(name) {
    const trimmed = String(name || '').trim().slice(0, 64);
    if (!trimmed) return null;

    const splitArea = document.getElementById('editor-split-area');
    const isHoriz = !!(splitArea && splitArea.classList.contains('horizontal'));
    const sizeKey = isHoriz ? 'wt-editor-width' : 'wt-editor-height';
    const editorSize = document.documentElement.style.getPropertyValue('--editor-size') || safeStorage.getItem(sizeKey) || '';

    const tabSnapshots = [];
    const currentTabs = Array.isArray(tabs) ? tabs.filter(t => t && !t.closed) : [];
    for (const t of currentTabs) {
      let liveCwd = t.cwd || null;
      if ((t.type || 'term') === 'term' && typeof getLiveTerminalCwd === 'function') {
        try {
          const resolved = await Promise.race([
            getLiveTerminalCwd(t),
            new Promise(r => setTimeout(() => r(null), 400)),
          ]);
          if (resolved) liveCwd = resolved;
        } catch {}
      }
      tabSnapshots.push({
        type: t.type || 'term',
        title: t.title || 'Term',
        sessionId: (t.type || 'term') === 'term' ? (t.sessionId || null) : null,
        cwd: liveCwd,
        path: t.type === 'file' ? t.path : (t.previewPath || '/'),
        port: t.type === 'preview' ? t.port : null,
        color: t.color || '',
        pinned: !!t.pinned,
        active: t.id === activeTabId,
      });
    }

    const sbEl = document.getElementById('sidebar');
    const sidebarWidth = sbEl ? Math.round(sbEl.offsetWidth || parseInt(safeStorage.getItem('wt-sidebar-width') || '', 10) || 0) : 0;

    return {
      id: `ws_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      name: trimmed,
      savedAt: Date.now(),
      tilesMode: typeof tilesMode !== 'undefined' ? !!tilesMode : false,
      tilesCols: typeof tilesCols === 'number' ? tilesCols : 0,
      tilesLayout: typeof tilesLayout === 'string' ? tilesLayout : 'grid',
      sidebarOpen: typeof sidebarOpen !== 'undefined' ? !!sidebarOpen : true,
      sidebarWidth: sidebarWidth >= 150 && sidebarWidth <= 600 ? sidebarWidth : 0,
      activeRailPane: typeof activeRailPane === 'string' ? activeRailPane : 'files',
      currentPath: typeof currentPath === 'string' ? currentPath : '',
      split: {
        orientation: isHoriz ? 'horizontal' : 'vertical',
        size: editorSize,
      },
      panelPath: (typeof panelState !== 'undefined' && panelState && panelState.path) ? panelState.path : '',
      tabs: tabSnapshots,
    };
  }

  function applySplitSettings(split) {
    if (!split) return;
    const area = document.getElementById('editor-split-area');
    const isHoriz = split.orientation === 'horizontal';
    if (area) area.classList.toggle('horizontal', isHoriz);
    try { safeStorage.setItem('wt-editor-split-orientation', isHoriz ? 'horizontal' : 'vertical'); } catch {}
    const btn = document.getElementById('editor-split-toggle');
    if (btn) {
      btn.classList.toggle('horizontal', isHoriz);
      btn.classList.toggle('active', isHoriz);
      btn.title = isHoriz ? 'Switch to vertical split' : 'Switch to horizontal split';
      const svg = btn.querySelector('svg');
      if (svg) {
        svg.innerHTML = isHoriz
          ? '<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="12" y1="3" x2="12" y2="21"/>'
          : '<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="12" x2="21" y2="12"/>';
      }
    }
    const handle = document.getElementById('editor-resize-handle');
    if (handle) handle.style.cursor = isHoriz ? 'col-resize' : 'row-resize';
    if (split.size) {
      const raw = String(split.size).trim();
      const val = /^\d+(\.\d+)?$/.test(raw) ? `${raw}px` : raw;
      document.documentElement.style.setProperty('--editor-size', val);
      try {
        safeStorage.setItem(isHoriz ? 'wt-editor-width' : 'wt-editor-height', val.replace(/px$/, ''));
      } catch {}
    }
  }

  function hasUnsavedWorkspaceChanges() {
    try {
      const hasDraft = (p) => !!(p && typeof loadDraft === 'function' && loadDraft(p) != null);
      const ev = document.getElementById('editor-view');
      if (ev && ev.classList.contains('open') && typeof panelState !== 'undefined' && (panelState?.buffer?.dirty || hasDraft(panelState?.path))) {
        return true;
      }
      if (Array.isArray(tabs)) {
        return tabs.some(t => {
          if (!t || t.closed || t.type !== 'file') return false;
          if (t.cm && t.document?.buffer) {
            t.document.buffer.setContent(t.cm.getValue());
            if (t.document.buffer.dirty) return true;
          }
          if (t.document?.buffer?.dirty) return true;
          return hasDraft(t.path);
        });
      }
    } catch {}
    return false;
  }

  async function saveWorkspacePresetByName(name) {
    const clean = String(name || '').trim();
    clearFieldError('ws-preset-error');
    if (!clean) {
      showFieldError('ws-preset-error', 'Preset name is required');
      return null;
    }
    const snap = await captureWorkspacePreset(clean);
    if (!snap) return null;
    const list = loadWorkspacePresets().filter(p => p && p.name.toLowerCase() !== clean.toLowerCase());
    list.unshift(snap);
    saveWorkspacePresets(list);
    renderWorkspacePresetsList();
    toast(`Saved workspace preset "${snap.name}"`, 'success');
    return snap;
  }

  async function promptSaveWorkspacePreset() {
    const name = await confirmDialog({
      title: 'Save Workspace Preset',
      message: 'Save current tabs, tile layout, split ratio, and sidebar view for this host.',
      okText: 'Save Preset',
      prompt: true,
      placeholder: 'e.g. Fullstack Dev, Monitoring, Mobile Triage',
      defaultValue: '',
    });
    if (!name || !String(name).trim()) return;
    await saveWorkspacePresetByName(name);
  }

  async function applyWorkspacePreset(id) {
    const list = loadWorkspacePresets();
    const preset = list.find(p => p && p.id === id);
    if (!preset) { toast('Preset not found', 'error'); return; }

    if (hasUnsavedWorkspaceChanges()) {
      const ok = await confirmDialog({
        title: 'Switch workspace preset?',
        message: 'You have unsaved editor changes. Replace the current workspace with this preset?',
        okText: 'Switch Preset',
        danger: true,
      });
      if (!ok) return;
    }

    closeOverlay('workspaces-overlay');

    // 1. Restore sidebar & rail pane
    try {
      if (typeof activeRailPane !== 'undefined' && preset.activeRailPane && typeof RAIL_PANES !== 'undefined' && RAIL_PANES.includes(preset.activeRailPane)) {
        activeRailPane = preset.activeRailPane;
        try { safeStorage.setItem('wt-rail-pane', activeRailPane); } catch {}
      }
      if (preset.sidebarWidth && preset.sidebarWidth >= 150 && preset.sidebarWidth <= 600) {
        const sb = document.getElementById('sidebar');
        if (sb && window.innerWidth > 768) {
          sb.style.width = preset.sidebarWidth + 'px';
          document.documentElement.style.setProperty('--sidebar-w', preset.sidebarWidth + 'px');
          try { safeStorage.setItem('wt-sidebar-width', String(preset.sidebarWidth)); } catch {}
          if (typeof applySidebarWidthToViewport === 'function') applySidebarWidthToViewport();
        }
      }
      if (typeof sidebarOpen !== 'undefined' && typeof applySidebarState === 'function') {
        sidebarOpen = !!preset.sidebarOpen;
        applySidebarState();
      }
      if (preset.sidebarOpen && typeof selectRailPane === 'function' && preset.activeRailPane) {
        selectRailPane(preset.activeRailPane, { forceOpen: true });
      } else if (typeof syncActivityRailUI === 'function') {
        syncActivityRailUI();
      }
    } catch {}

    // 2. Restore explorer directory
    if (preset.currentPath && typeof loadFiles === 'function') {
      try { loadFiles(preset.currentPath); } catch {}
    }

    // 3. Restore editor split layout
    applySplitSettings(preset.split);

    // 4. Restore/reattach tabs without killing live matching shell sessions
    if (Array.isArray(preset.tabs) && preset.tabs.length > 0) {
      if (typeof tilesMode !== 'undefined' && tilesMode && typeof toggleTiles === 'function') {
        toggleTiles(false);
      }

      // Check live sessions on the server for safe reattachment
      let liveSessions = [];
      try {
        const sr = await api('/api/sessions');
        if (sr && Array.isArray(sr.sessions)) liveSessions = sr.sessions;
      } catch {}

      const existing = Array.isArray(tabs) ? tabs.filter(t => t && !t.closed) : [];
      const reusedIds = new Set();
      const usedSessionIds = new Set();
      const planned = [];

      for (const spec of preset.tabs) {
        let matchedTab = null;
        if ((spec.type || 'term') === 'term') {
          if (spec.sessionId) {
            matchedTab = existing.find(t => !reusedIds.has(t.id) && (t.type || 'term') === 'term' && t.sessionId === spec.sessionId);
          }
          if (!matchedTab && spec.cwd) {
            matchedTab = existing.find(t => !reusedIds.has(t.id) && (t.type || 'term') === 'term' && t.cwd === spec.cwd);
          }
        } else if (spec.type === 'file' && spec.path) {
          matchedTab = existing.find(t => !reusedIds.has(t.id) && t.type === 'file' && t.path === spec.path);
        } else if (spec.type === 'preview' && spec.port) {
          matchedTab = existing.find(t => !reusedIds.has(t.id) && t.type === 'preview' && Number(t.port) === Number(spec.port));
        }

        if (matchedTab) {
          reusedIds.add(matchedTab.id);
          if (matchedTab.sessionId) usedSessionIds.add(matchedTab.sessionId);
        }
        planned.push({ spec, matchedTab });
      }

      for (const t of existing) {
        if (!reusedIds.has(t.id)) {
          try { await closeTab({ stopPropagation() {} }, t.id, { force: true }); } catch {}
        }
      }

      let activeResult = null;
      for (const { spec, matchedTab } of planned) {
        let tabObj = matchedTab;
        try {
          if (!tabObj) {
            if (spec.type === 'preview' && spec.port && typeof newPreviewTab === 'function') {
              tabObj = newPreviewTab(spec.port, spec.path || '/');
            } else if (spec.type === 'file' && spec.path) {
              // Keep heavy document viewers parked when restoring presets.
              tabObj = typeof newFileTab === 'function' ? newFileTab(spec.path) : null;
            } else if (typeof newTab === 'function') {
              let attachId;
              if (spec.sessionId && !usedSessionIds.has(spec.sessionId) && liveSessions.some(s => s.id === spec.sessionId)) {
                attachId = spec.sessionId;
              } else if (spec.cwd) {
                const byCwd = liveSessions.find(s => !usedSessionIds.has(s.id) && s.cwd === spec.cwd);
                if (byCwd) attachId = byCwd.id;
              }
              if (attachId) usedSessionIds.add(attachId);
              tabObj = newTab(spec.title || undefined, attachId, spec.cwd || preset.currentPath || undefined);
            }
          }
          if (tabObj) {
            if (spec.color && typeof setTabColor === 'function') setTabColor(tabObj.id, spec.color);
            if (spec.pinned && !tabObj.pinned) {
              tabObj.pinned = true;
              if (typeof groupPinnedTab === 'function') groupPinnedTab(tabObj);
              if (typeof applyTabMeta === 'function') applyTabMeta(tabObj);
            }
            if (spec.active) activeResult = tabObj;
          }
        } catch {}
      }
      if (activeResult && typeof activateTab === 'function') {
        try { activateTab(activeResult.id); } catch {}
      }
    }

    // 5. Restore split panel file if recorded
    if (preset.panelPath && typeof openFileEditor === 'function') {
      const alreadyTab = Array.isArray(tabs) && tabs.some(t => t.type === 'file' && t.path === preset.panelPath);
      if (!alreadyTab) {
        try { openFileEditor(preset.panelPath); } catch {}
      }
    } else if (typeof releasePanelSurface === 'function' && typeof panelState !== 'undefined' && panelState?.path) {
      try { releasePanelSurface(); } catch {}
    }

    // 6. Restore tiles layout / columns / mode
    setTimeout(() => {
      try {
        if (typeof setTilesColumns === 'function' && typeof preset.tilesCols === 'number') {
          setTilesColumns(preset.tilesCols);
        }
        if (typeof setTilesLayout === 'function' && preset.tilesLayout) {
          setTilesLayout(preset.tilesLayout);
        }
        if (typeof toggleTiles === 'function') {
          toggleTiles(!!preset.tilesMode);
        }
      } catch {}
    }, 120);

    toast(`Applied workspace "${preset.name}"`, 'success');
  }

  async function deleteWorkspacePreset(id) {
    const list = loadWorkspacePresets();
    const target = list.find(p => p && p.id === id);
    if (!target) return;
    const ok = await confirmDialog({
      title: 'Delete preset',
      message: `Delete workspace preset "${target.name}"?`,
      danger: true,
      okText: 'Delete',
    });
    if (!ok) return;
    saveWorkspacePresets(list.filter(p => p && p.id !== id));
    renderWorkspacePresetsList();
    toast(`Deleted preset "${target.name}"`, 'info');
  }

  function renderWorkspacePresetsList() {
    const container = document.getElementById('ws-presets-list');
    if (!container) return;
    const list = loadWorkspacePresets();
    if (!list.length) {
      container.innerHTML = '<div class="svc-empty">No saved workspace presets for this host yet. Arrange your tabs, tiles, and sidebar, then save a preset above.</div>';
      return;
    }
    container.innerHTML = list.map(p => {
      const tabCount = Array.isArray(p.tabs) ? p.tabs.length : 0;
      const layoutBadge = p.tilesMode ? `Tiles: ${p.tilesLayout || 'grid'}` : 'Single focus';
      const railBadge = p.activeRailPane ? `Rail: ${p.activeRailPane}` : '';
      const meta = [
        `${tabCount} tab${tabCount === 1 ? '' : 's'}`,
        layoutBadge,
        railBadge,
        formatPresetAge(p.savedAt),
      ].filter(Boolean).join(' · ');
      return `<div class="ws-preset-row">
        <div class="ws-preset-main">
          <div class="ws-preset-name">${esc(p.name)}</div>
          <div class="ws-preset-meta">${esc(meta)}</div>
        </div>
        <div class="ws-preset-actions">
          <button class="btn sm primary" data-action="ws-apply-preset" data-id="${esc(p.id)}">Apply</button>
          <button class="btn sm danger" data-action="ws-delete-preset" data-id="${esc(p.id)}" title="Delete preset" aria-label="Delete ${esc(p.name)}">✕</button>
        </div>
      </div>`;
    }).join('');
  }

  function openWorkspacePresetsModal() {
    if (typeof hideAllCtxMenus === 'function') hideAllCtxMenus();
    if (typeof closeMoreMenu === 'function') closeMoreMenu();
    clearFieldError('ws-preset-error');
    const inp = document.getElementById('ws-preset-name');
    if (inp) inp.value = '';
    renderWorkspacePresetsList();
    openOverlay('workspaces-overlay');
    setTimeout(() => inp?.focus(), 40);
  }

  async function saveFromModalInput() {
    const inp = document.getElementById('ws-preset-name');
    const res = await saveWorkspacePresetByName(inp ? inp.value : '');
    if (res && inp) inp.value = '';
  }

  window.promptSaveWorkspacePreset = promptSaveWorkspacePreset;
  window.openWorkspacePresetsModal = openWorkspacePresetsModal;
  window.applyWorkspacePreset = applyWorkspacePreset;
  window.loadWorkspacePresets = loadWorkspacePresets;

  uiActions.register('click', {
    'open-workspace-presets': function () { return openWorkspacePresetsModal(); },
    'close-workspaces-overlay': function () { return closeOverlay('workspaces-overlay'); },
    'ws-save-current': function () { return saveFromModalInput(); },
    'ws-apply-preset': function () { return applyWorkspacePreset(this.dataset.id); },
    'ws-delete-preset': function () { return deleteWorkspacePreset(this.dataset.id); },
  });
  uiActions.register('input', {
    'ws-clear-err': function () { clearFieldError('ws-preset-error'); },
  });
  uiActions.register('keydown', {
    'ws-save-enter': function (event) {
      if (event.key === 'Enter') {
        event.preventDefault();
        return saveFromModalInput();
      }
    },
  });
})();
