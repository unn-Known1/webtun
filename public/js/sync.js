// WebTun frontend - sync.js (cross-tab BroadcastChannel sync for theme, settings,
// session revocations, and dirty-file presence warnings).
(function initCrossTabSync() {
  const CHANNEL_NAME = 'webtun-sync-v1';
  const TAB_UID = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 9)}`;
  const SAFE_SETTING_KEYS = [
    'theme', 'fontSize', 'font', 'cursor', 'blink', 'scrollback', 'bell',
    'mobilekeys', 'confirmclose', 'datasaver', 'keepAwake', 'termRightClick',
    'screensaver', 'screensaverMin', 'gitEnabled', 'gitSimple', 'editorWrap',
    'tabSize', 'clipboardRead', 'clipboardWrite', 'passCtrlK',
  ];

  // Map<path, Set<senderTabUid>> for files currently dirty in sibling browser tabs/windows.
  const siblingDirty = new Map();
  // Paths this tab itself marked dirty so pagehide never clears another tab's flags.
  const myDirtyPaths = new Set();
  let bc = null;

  function post(type, payload) {
    if (!bc || !type) return;
    try {
      bc.postMessage({
        v: 1,
        type,
        sender: TAB_UID,
        at: Date.now(),
        payload: payload && typeof payload === 'object' ? payload : {},
      });
    } catch {}
  }

  function applyRemoteSettings(incoming) {
    if (!incoming || typeof incoming !== 'object' || typeof settings === 'undefined') return;
    let changed = false;
    for (const k of SAFE_SETTING_KEYS) {
      if (k in incoming && incoming[k] !== settings[k]) {
        settings[k] = incoming[k];
        changed = true;
        if (typeof syncToggle === 'function') syncToggle(k);
      }
    }
    if (!changed) return;
    if (incoming.theme && typeof applyTheme === 'function') {
      try { applyTheme(incoming.theme, false, { fromSync: true }); } catch {}
    }
    if (incoming.fontSize != null) {
      const el = document.getElementById('s-fontsize');
      if (el && document.activeElement !== el) el.value = String(settings.fontSize);
      if (Array.isArray(tabs)) {
        tabs.forEach(t => { if (t.term) { t.term.options.fontSize = settings.fontSize; try { fitTerm(t); } catch {} } });
      }
    }
    if (incoming.editorWrap != null && typeof applyEditorWrap === 'function') {
      try { applyEditorWrap(settings.editorWrap, false); } catch {}
    }
    if (incoming.gitEnabled != null && typeof applyGitEnabled === 'function') {
      try { applyGitEnabled(); } catch {}
    }
    if (incoming.gitSimple != null && typeof applyGitSimple === 'function') {
      try { applyGitSimple(); } catch {}
    }
    if (incoming.mobilekeys != null && typeof applyMobileKeyBarState === 'function') {
      try { applyMobileKeyBarState(); } catch {}
    }
  }

  function updateDirtyPresenceBanner() {
    const badge = document.getElementById('editor-sibling-dirty');
    if (!badge) return;
    const p = (typeof panelState !== 'undefined' && panelState && panelState.path) ? panelState.path : '';
    const count = p && siblingDirty.has(p) ? siblingDirty.get(p).size : 0;
    if (count > 0) {
      badge.textContent = `Edited in ${count === 1 ? 'another tab' : `${count} tabs`}`;
      badge.style.display = '';
    } else {
      badge.style.display = 'none';
      badge.textContent = '';
    }
  }

  function handleMessage(ev) {
    const msg = ev && ev.data;
    if (!msg || typeof msg !== 'object' || msg.v !== 1 || msg.sender === TAB_UID) return;
    const payload = msg.payload || {};
    if (msg.type === 'theme' && typeof payload.theme === 'string') {
      if (typeof applyTheme === 'function') {
        try { applyTheme(payload.theme, false, { fromSync: true }); } catch {}
      }
    } else if (msg.type === 'settings' && payload.settings) {
      applyRemoteSettings(payload.settings);
    } else if (msg.type === 'session-revoked') {
      if (typeof window._clearHostSessionTokens === 'function') {
        try { window._clearHostSessionTokens(); } catch {}
      }
      if (window._appUnlocked && typeof showPinScreen === 'function') {
        try {
          if (typeof storeSessionToken === 'function') storeSessionToken('');
          if (typeof clearSafeDevice === 'function') clearSafeDevice();
          if (typeof authToken !== 'undefined') authToken = '';
          showPinScreen();
          if (typeof toast === 'function') toast('Signed out in another tab', 'info');
        } catch {}
      }
    } else if (msg.type === 'dirty-file' && typeof payload.path === 'string' && payload.path) {
      let set = siblingDirty.get(payload.path);
      if (payload.dirty) {
        if (!set) { set = new Set(); siblingDirty.set(payload.path, set); }
        set.add(msg.sender);
      } else if (set) {
        set.delete(msg.sender);
        if (!set.size) siblingDirty.delete(payload.path);
      }
      updateDirtyPresenceBanner();
    }
  }

  try {
    if (typeof BroadcastChannel === 'function') {
      bc = new BroadcastChannel(CHANNEL_NAME);
      bc.addEventListener('message', handleMessage);
    }
  } catch {
    bc = null;
  }

  window.addEventListener('pagehide', () => {
    try {
      for (const p of myDirtyPaths) {
        post('dirty-file', { path: p, dirty: false });
      }
      myDirtyPaths.clear();
      if (typeof panelState !== 'undefined' && panelState?.path) {
        post('dirty-file', { path: panelState.path, dirty: false });
      }
      bc?.close();
    } catch {}
  });

  window.wtSync = {
    isAvailable: () => !!bc,
    broadcastTheme(theme) {
      post('theme', { theme });
    },
    broadcastSettings(obj) {
      if (!obj || typeof obj !== 'object') return;
      const safe = {};
      for (const k of SAFE_SETTING_KEYS) {
        if (k in obj) safe[k] = obj[k];
      }
      post('settings', { settings: safe });
    },
    broadcastSessionRevoked() {
      post('session-revoked', {});
    },
    broadcastDirtyFile(path, dirty) {
      if (!path) return;
      if (dirty) myDirtyPaths.add(path);
      else myDirtyPaths.delete(path);
      post('dirty-file', { path, dirty: !!dirty });
    },
    isDirtyInSiblingTab(path) {
      const set = siblingDirty.get(path);
      return !!(set && set.size > 0);
    },
    refreshDirtyPresenceBanner: updateDirtyPresenceBanner,
  };
})();
