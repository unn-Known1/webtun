// WebTun frontend - misc.js (bookmarks, finder, cmglib/history, sys stats, PWA, boot.)

// ═══════════════════════════════════════════════════════
// BOOKMARKS
// ═══════════════════════════════════════════════════════
function getBookmarks() {
  try { return JSON.parse(safeStorage.getItem('wt-bookmarks')) || []; } catch(e) { console.warn('Failed to parse bookmarks:', e); return []; }
}
function saveBookmarks(bm) {
  safeStorage.setItem('wt-bookmarks', JSON.stringify(bm));
  renderBookmarks();
  if (window._appUnlocked && authToken) {
    api('/api/bookmarks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bookmarks: bm }) })
      .then(r => { if (r && r.error && typeof toast === 'function') toast('Could not sync bookmarks: ' + r.error, 'warning'); })
      .catch(e => { if (typeof toast === 'function') toast('Could not sync bookmarks: ' + ((e && e.message) || 'network error'), 'warning'); });
  }
}
async function syncBookmarksFromServer() {
  if (!window._appUnlocked || !authToken) return;
  try {
    const r = await api('/api/bookmarks');
    if (!r || !Array.isArray(r.bookmarks)) return;
    if (window._multiUserAuth) {
      safeStorage.setItem('wt-bookmarks', JSON.stringify(r.bookmarks));
      renderBookmarks();
      return;
    }
    const local = getBookmarks();
    if (r.bookmarks.length === 0 && local.length > 0) {
      await api('/api/bookmarks', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ bookmarks: local }) }).catch(() => {});
      return;
    }
    safeStorage.setItem('wt-bookmarks', JSON.stringify(r.bookmarks));
    renderBookmarks();
  } catch {}
}

function renderBookmarks() {
  const list = document.getElementById('bookmarks-list');
  const inner = document.getElementById('bookmarks-inner');
  const header = document.getElementById('bookmarks-header');
  const bm = getBookmarks();
  document.getElementById('bm-count').textContent = bm.length ? String(bm.length) : '';
  inner.innerHTML = '';
  if (bm.length === 0) {
    list.classList.remove('open');
    bmHoverOpened = false;
    if (header) header.setAttribute('aria-expanded', 'false');
    return;
  }
  list.classList.toggle('open', bookmarksOpen);
  if (header) header.setAttribute('aria-expanded', String(bookmarksOpen));
  bm.forEach((b) => {
    const div = document.createElement('div');
    div.className = 'bookmark-item';
    div.setAttribute('tabindex', '0');
    div.setAttribute('role', 'button');
    div.setAttribute('aria-label', 'Open bookmark ' + b.name);
    const go = () => loadFiles(b.path);
    div.addEventListener('click', e => {
      if (e.target.closest('.bm-remove')) return;
      go();
    });
    div.addEventListener('keydown', e => {
      if ((e.key === 'Enter' || e.key === ' ') && !e.target.closest('.bm-remove')) { e.preventDefault(); go(); }
    });
    const ico = document.createElement('span');
    ico.className = 'bm-ico';
    ico.setAttribute('aria-hidden', 'true');
    ico.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 01-2 2H4a2 2 0 01-2-2V5a2 2 0 012-2h5l2 3h9a2 2 0 012 2z"/></svg>';
    div.appendChild(ico);
    const tx = document.createElement('span');
    tx.className = 'bm-text';
    const bmName = document.createElement('span');
    bmName.className = 'bm-name';
    bmName.textContent = b.name;
    tx.appendChild(bmName);
    const bmPath = document.createElement('span');
    bmPath.className = 'bm-path';
    bmPath.textContent = b.path;
    tx.appendChild(bmPath);
    div.appendChild(tx);
    const rmBtn = document.createElement('button');
    rmBtn.type = 'button';
    rmBtn.className = 'bm-remove';
    rmBtn.setAttribute('aria-label', 'Remove bookmark ' + b.name);
    rmBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
    rmBtn.title = 'Remove';
    rmBtn.addEventListener('click', e => {
      e.stopPropagation();
      const bm2 = getBookmarks();
      const idx = bm2.findIndex(x => x.path === b.path);
      if (idx !== -1) bm2.splice(idx, 1);
      saveBookmarks(bm2);
    });
    div.appendChild(rmBtn);
    inner.appendChild(div);
  });
}

function bookmarkCurrentDir() {
  const bm = getBookmarks();
  if (bm.some(b => b.path === currentPath)) { toast('Already bookmarked', 'info'); return; }
  const sep = currentPath.includes('\\') ? '\\' : '/';
  bm.push({ name: currentPath.split(sep).filter(Boolean).pop() || currentPath, path: currentPath });
  saveBookmarks(bm);
  toast('Bookmarked', 'success');
}

let bookmarksOpen = (() => { try { const v = safeStorage.getItem('wt-bm-open'); return v !== null ? v === 'true' : true; } catch(e) { console.warn('Failed to read bookmarksOpen:', e); return true; } })();
let bmHoverOpened = false; // true while the list is open via hover-peek (not pinned)
function applyBookmarksOpen() {
  document.getElementById('bookmarks-list').classList.toggle('open', bookmarksOpen);
  const header = document.getElementById('bookmarks-header');
  if (header) header.setAttribute('aria-expanded', String(bookmarksOpen));
  try { safeStorage.setItem('wt-bm-open', bookmarksOpen); } catch(e) { console.warn(e); }
}
function toggleBookmarks() {
  if (bmHoverOpened) {
    // Click while peeked: pin it open instead of closing
    bmHoverOpened = false;
    bookmarksOpen = true;
  } else {
    bookmarksOpen = !bookmarksOpen;
  }
  applyBookmarksOpen();
}
// Hover-peek: auto-open on hover intent, auto-close on leave.
// Click (or Enter/Space) while peeked pins it open.
let _bmHoverTimer = null;
(() => {
  const bmHeader = document.getElementById('bookmarks-header');
  const bmList = document.getElementById('bookmarks-list');
  if (!bmHeader || !bmList) return;
  const inBmRegion = (t) => !!(t && t.closest && t.closest('#bookmarks-header, #bookmarks-list'));
  bmHeader.addEventListener('mouseenter', () => {
    clearTimeout(_bmHoverTimer);
    if (bookmarksOpen) return;
    if (window.matchMedia && window.matchMedia('(hover: none)').matches) return;
    if (!getBookmarks().length) return;
    _bmHoverTimer = setTimeout(() => {
      if (!bookmarksOpen && getBookmarks().length) { toggleBookmarks(); bmHoverOpened = true; }
    }, 110);
  });
  bmHeader.addEventListener('mouseleave', () => clearTimeout(_bmHoverTimer));
  const maybePeekClose = (e) => {
    if (!bmHoverOpened) return;
    if (inBmRegion(e.relatedTarget)) return;
    bmHoverOpened = false;
    bookmarksOpen = false;
    applyBookmarksOpen();
  };
  bmHeader.addEventListener('mouseleave', maybePeekClose);
  bmList.addEventListener('mouseleave', maybePeekClose);
})();

// ═══════════════════════════════════════════════════════
// COMMAND LIBRARY
// ═══════════════════════════════════════════════════════
// public/commands.js is deferred, so this global only exists after parsing.
// Read it lazily instead of snapshotting it at parse time (the snapshot would
// silently become an empty library).
const defaultCmds = () => (Array.isArray(window.DEFAULT_CMDS) ? window.DEFAULT_CMDS : []);

let _activeCmdCat = 'all';
let _editingCmdOriginal = null;

function getCmdLib() {
  try { return JSON.parse(safeStorage.getItem('wt-cmdlib')) || []; } catch(e) { return []; }
}
function saveCmdLib(cmds) {
  safeStorage.setItem('wt-cmdlib', JSON.stringify(cmds));
  if (window._appUnlocked && authToken) {
    api('/api/library', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commands: cmds }) })
      .then(r => { if (r && r.error && typeof toast === 'function') toast('Could not sync command library: ' + r.error, 'warning'); })
      .catch(e => { if (typeof toast === 'function') toast('Could not sync command library: ' + ((e && e.message) || 'network error'), 'warning'); });
  }
}
async function syncCmdLibFromServer() {
  if (!window._appUnlocked || !authToken) return;
  try {
    const r = await api('/api/library');
    if (!r || !Array.isArray(r.commands)) return;
    if (window._multiUserAuth) {
      safeStorage.setItem('wt-cmdlib', JSON.stringify(r.commands));
      renderCmdLib();
      return;
    }
    const local = getCmdLib();
    if (r.commands.length === 0 && local.length > 0) {
      await api('/api/library', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ commands: local }) }).catch(() => {});
      return;
    }
    safeStorage.setItem('wt-cmdlib', JSON.stringify(r.commands));
    renderCmdLib();
  } catch {}
}

// Backdrop for the Command Library: block the workspace behind the panel
// while its keyboard focus trap is engaged. #content is deliberately NOT
// inerted — the panel lives inside it, so that would disable the panel
// itself. #header stays interactive (same rule as Settings).
function setCmdLibInert(on) {
  ['sidebar', 'terminals'].forEach(id => {
    const el = document.getElementById(id);
    if (!el) return;
    try { if (on) el.setAttribute('inert', ''); else el.removeAttribute('inert'); } catch {}
  });
}

function toggleCmdLib() {
  const panel = document.getElementById('cmd-lib-panel');
  const isOpen = panel.classList.contains('open');
  panel.classList.toggle('open');
  panel.setAttribute('role', 'dialog');
  // aria-modal only while open: leaving "false" behind mislabels the closed
  // drawer for audits.
  if (!isOpen) panel.setAttribute('aria-modal', 'true');
  else panel.removeAttribute('aria-modal');
  // Reflect the open state on the More-menu item.
  document.querySelectorAll('[data-more-item="cmdlib"]').forEach(el => {
    el.classList.toggle('active', !isOpen);
    el.setAttribute('aria-expanded', String(!isOpen));
  });
  if (!isOpen) {
    const composer = document.getElementById('cmd-lib-composer');
    if (composer && !composer.dataset.initialized) {
      composer.open = window.innerWidth > 768;
      composer.dataset.initialized = 'true';
    }
    loadHistMax();
    syncCmdLibFromServer();
    switchCmdTab('library');
    setCmdLibInert(true);
    installFocusTrap(panel);
    setTimeout(() => {
      document.addEventListener('click', closeCmdLibOnClickOutside, true);
      document.getElementById('cmd-lib-search')?.focus();
    }, 50);
  } else {
    cancelEditCustomCmd();
    setCmdLibInert(false);
    removeFocusTrap();
    document.removeEventListener('click', closeCmdLibOnClickOutside, true);
  }
}

function closeCmdLibOnClickOutside(e) {
  const panel = document.getElementById('cmd-lib-panel');
  if (!panel || !panel.classList.contains('open')) {
    document.removeEventListener('click', closeCmdLibOnClickOutside, true);
    return;
  }
  if (panel.contains(e.target)) return;
  toggleCmdLib();
}

function onCmdSearchInput() {
  const q = document.getElementById('cmd-lib-search')?.value || '';
  const clearBtn = document.getElementById('cmd-search-clear-btn');
  if (clearBtn) clearBtn.style.display = q ? 'flex' : 'none';
  const isHist = document.getElementById('cmd-tab-hist')?.classList.contains('active');
  if (isHist) {
    renderCmdHist();
  } else {
    renderCmdLib();
  }
}

function clearCmdSearch() {
  const search = document.getElementById('cmd-lib-search');
  if (search) {
    search.value = '';
    search.focus();
  }
  const clearBtn = document.getElementById('cmd-search-clear-btn');
  if (clearBtn) clearBtn.style.display = 'none';
  const isHist = document.getElementById('cmd-tab-hist')?.classList.contains('active');
  if (isHist) renderCmdHist();
  else renderCmdLib();
}

function selectCmdCategory(cat) {
  _activeCmdCat = cat;
  renderCmdLib();
}

function copyCmdText(text, btn) {
  if (!text) return;
  const val = String(text);
  writeClipboardText(val).then(ok => {
    if (!ok) {
      toast('Copy failed', 'error');
      return;
    }
    if (btn) {
      const origHtml = btn.innerHTML;
      btn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><polyline points="20 6 9 17 4 12"/></svg>';
      btn.classList.add('copied');
      setTimeout(() => {
        btn.innerHTML = origHtml;
        btn.classList.remove('copied');
      }, 1500);
    }
    toast('Copied to clipboard', 'info');
  });
}

let _snippetParamContext = null;

function parseSnippetPlaceholders(cmd) {
  if (!cmd || typeof cmd !== 'string') return [];
  const seen = new Set();
  const list = [];
  for (const m of cmd.matchAll(/\{\{\s*([a-zA-Z0-9_-]+)(?:=([^}]*))?\s*\}\}/g)) {
    const name = m[1];
    if (!seen.has(name)) {
      seen.add(name);
      list.push({ name, defaultValue: m[2] !== undefined ? m[2] : '' });
    }
  }
  for (const m of cmd.matchAll(/<([a-zA-Z][a-zA-Z0-9_-]{0,24})>/g)) {
    const name = m[1];
    if (!seen.has(name)) {
      seen.add(name);
      list.push({ name, defaultValue: '' });
    }
  }
  return list;
}

function applySnippetPlaceholders(cmd, values) {
  let out = String(cmd || '');
  out = out.replace(/\{\{\s*([a-zA-Z0-9_-]+)(?:=([^}]*))?\s*\}\}/g, (_, name, def) => {
    return Object.prototype.hasOwnProperty.call(values, name) ? values[name] : (def || '');
  });
  out = out.replace(/<([a-zA-Z][a-zA-Z0-9_-]{0,24})>/g, (full, name) => {
    return Object.prototype.hasOwnProperty.call(values, name) && values[name] !== '' ? values[name] : full;
  });
  return out;
}

function updateSnippetPreview() {
  if (!_snippetParamContext) return;
  const fieldsWrap = document.getElementById('snippet-params-fields');
  const previewEl = document.getElementById('snippet-params-preview');
  if (!fieldsWrap || !previewEl) return;
  const values = {};
  fieldsWrap.querySelectorAll('input[data-param]').forEach(inp => {
    values[inp.dataset.param] = inp.value;
  });
  previewEl.textContent = applySnippetPlaceholders(_snippetParamContext.cmd, values);
}

function openSnippetParamsModal(cmd, mode) {
  const params = parseSnippetPlaceholders(cmd);
  if (!params.length) return false;
  const fieldsWrap = document.getElementById('snippet-params-fields');
  const okBtn = document.getElementById('snippet-params-ok') || document.getElementById('snippet-params-ok-btn');
  if (!fieldsWrap) return false;
  _snippetParamContext = { cmd, mode, params };
  fieldsWrap.innerHTML = '';
  params.forEach(p => {
    const row = document.createElement('div');
    row.style.cssText = 'display:flex;flex-direction:column;gap:4px';
    const lbl = document.createElement('label');
    lbl.style.cssText = 'font-size:11px;font-weight:600;color:var(--fg2)';
    lbl.textContent = p.name;
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.dataset.param = p.name;
    inp.value = p.defaultValue || '';
    inp.placeholder = p.defaultValue || `Enter ${p.name}…`;
    inp.addEventListener('input', updateSnippetPreview);
    inp.addEventListener('keydown', e => {
      if (e.key === 'Enter') { e.preventDefault(); confirmSnippetParams(); }
    });
    row.appendChild(lbl);
    row.appendChild(inp);
    fieldsWrap.appendChild(row);
  });
  if (okBtn) okBtn.textContent = mode === 'run' ? 'Run' : 'Paste';
  updateSnippetPreview();
  openOverlay('snippet-params-overlay');
  setTimeout(() => {
    const first = fieldsWrap.querySelector('input');
    if (first) { first.focus(); try { first.select(); } catch {} }
  }, 60);
  return true;
}

function confirmSnippetParams() {
  if (!_snippetParamContext) return;
  const fieldsWrap = document.getElementById('snippet-params-fields');
  const values = {};
  if (fieldsWrap) {
    fieldsWrap.querySelectorAll('input[data-param]').forEach(inp => {
      values[inp.dataset.param] = inp.value;
    });
  }
  const resolved = applySnippetPlaceholders(_snippetParamContext.cmd, values);
  const mode = _snippetParamContext.mode;
  _snippetParamContext = null;
  closeOverlay('snippet-params-overlay');
  if (mode === 'run') runCmdLib(resolved, true);
  else pasteCmdToTerminal(resolved, true);
}

function pasteCmdToTerminal(cmd, skipParamCheck = false) {
  const tab = getActiveTab();
  if (!tab || !tab.term) {
    toast('No active terminal to paste into', 'warning');
    return;
  }
  if (!skipParamCheck && parseSnippetPlaceholders(cmd).length > 0) {
    if (openSnippetParamsModal(cmd, 'paste')) return;
  }
  tab.term.focus();
  tab.term.paste(cmd);
  if (document.getElementById('cmd-lib-panel')?.classList.contains('open')) toggleCmdLib();
  toast('Command pasted into terminal', 'info');
}

function renderCmdLib(filter) {
  const list = document.getElementById('cmd-lib-list');
  if (!list) return;
  const custom = getCmdLib();
  const q = (filter !== undefined ? filter : (document.getElementById('cmd-lib-search')?.value || '')).toLowerCase().trim();
  const all = defaultCmds().concat(custom.map(c => ({ ...c, custom: true })));

  // Update Library Tab badge count
  const countBadge = document.getElementById('cmd-lib-count');
  if (countBadge) countBadge.textContent = all.length;

  // Build category list with item counts
  const catCounts = { 'all': all.length };
  const catList = new Set();
  all.forEach(c => {
    const cat = c.cat || (c.custom ? 'My Commands' : 'Other');
    catList.add(cat);
    catCounts[cat] = (catCounts[cat] || 0) + 1;
  });

  // Populate datalist for category autocomplete
  const datalist = document.getElementById('cmd-cat-datalist');
  if (datalist) {
    datalist.innerHTML = '';
    catList.forEach(cat => {
      const opt = document.createElement('option');
      opt.value = cat;
      datalist.appendChild(opt);
    });
  }

  // Render category chips
  const chipsContainer = document.getElementById('cmd-lib-cat-chips');
  if (chipsContainer) {
    chipsContainer.innerHTML = '';
    const allChip = document.createElement('button');
    allChip.className = 'cmd-cat-chip' + (_activeCmdCat === 'all' ? ' active' : '');
    allChip.setAttribute('aria-pressed', String(_activeCmdCat === 'all'));
    allChip.innerHTML = `All <span class="chip-count">${all.length}</span>`;
    allChip.onclick = () => selectCmdCategory('all');
    chipsContainer.appendChild(allChip);

    Array.from(catList).sort().forEach(cat => {
      const chip = document.createElement('button');
      chip.className = 'cmd-cat-chip' + (_activeCmdCat === cat ? ' active' : '');
      chip.setAttribute('aria-pressed', String(_activeCmdCat === cat));
      chip.innerHTML = `${escapeHtml(cat)} <span class="chip-count">${catCounts[cat] || 0}</span>`;
      chip.onclick = () => selectCmdCategory(cat);
      chipsContainer.appendChild(chip);
    });
  }

  // Filter commands by query and selected category
  const filtered = all.filter(c => {
    const cat = c.cat || (c.custom ? 'My Commands' : 'Other');
    if (_activeCmdCat !== 'all' && cat !== _activeCmdCat) return false;
    if (!q) return true;
    return c.name.toLowerCase().includes(q) || c.cmd.toLowerCase().includes(q) || cat.toLowerCase().includes(q);
  });

  if (filtered.length === 0) {
    list.innerHTML = `
      <div id="cmd-lib-empty">
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="opacity:0.4;margin-bottom:8px"><circle cx="11" cy="11" r="8"/><line x1="21" y1="21" x2="16.65" y2="16.65"/></svg>
        <div>No matching commands found</div>
        ${q ? `<button class="btn btn-sm" style="margin-top:12px" data-action="clear-cmd-search">Clear Search</button>` : ''}
      </div>
    `;
    return;
  }

  list.innerHTML = '';
  const cats = {};
  filtered.forEach(c => {
    const cat = c.cat || (c.custom ? 'My Commands' : 'Other');
    if (!cats[cat]) cats[cat] = [];
    cats[cat].push(c);
  });

  Object.keys(cats).forEach(cat => {
    const section = document.createElement('div');
    section.className = 'cmd-lib-section';

    const header = document.createElement('div');
    header.className = 'cmd-lib-section-header';
    const title = document.createElement('span');
    title.className = 'cmd-lib-section-title';
    title.textContent = cat;
    const countSpan = document.createElement('span');
    countSpan.className = 'cmd-lib-section-count';
    countSpan.textContent = cats[cat].length;
    header.appendChild(title);
    header.appendChild(countSpan);
    section.appendChild(header);

    cats[cat].forEach(c => {
      const item = document.createElement('div');
      item.className = 'cmd-lib-item' + (c.custom ? ' is-custom' : '');
      item.setAttribute('role', 'listitem');
      item.title = `${c.name} — Click to paste into terminal`;

      const mainWrap = document.createElement('div');
      mainWrap.className = 'cmd-lib-main';

      const topRow = document.createElement('div');
      topRow.className = 'cmd-lib-top-row';

      const name = document.createElement('span');
      name.className = 'cmd-lib-name';
      name.textContent = c.name;
      topRow.appendChild(name);

      if (c.custom) {
        const customBadge = document.createElement('span');
        customBadge.className = 'cmd-badge-custom';
        customBadge.textContent = 'Custom';
        topRow.appendChild(customBadge);
      }

      const catBadge = document.createElement('span');
      catBadge.className = 'cmd-badge-cat';
      catBadge.textContent = cat;
      catBadge.title = cat;
      topRow.appendChild(catBadge);

      mainWrap.appendChild(topRow);

      const codeBox = document.createElement('div');
      codeBox.className = 'cmd-lib-cmd-wrap';
      const cmd = document.createElement('code');
      cmd.className = 'cmd-lib-cmd';
      cmd.textContent = c.cmd;
      cmd.title = c.cmd;
      codeBox.appendChild(cmd);
      mainWrap.appendChild(codeBox);

      item.appendChild(mainWrap);

      // Actions cluster
      const actions = document.createElement('div');
      actions.className = 'cmd-lib-actions';

      // Run button
      const runBtn = document.createElement('button');
      runBtn.className = 'cmd-action-btn cmd-lib-run';
      runBtn.title = 'Run in terminal';
      runBtn.setAttribute('aria-label', `Run ${c.name}`);
      runBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="6,3 20,12 6,21"/></svg>';
      const runLabel = document.createElement('span');
      runLabel.textContent = 'Run';
      runBtn.appendChild(runLabel);
      runBtn.addEventListener('click', e => {
        e.stopPropagation();
        runCmdLib(c.cmd);
      });
      actions.appendChild(runBtn);

      // Paste button
      const pasteBtn = document.createElement('button');
      pasteBtn.className = 'cmd-action-btn cmd-lib-paste';
      pasteBtn.title = 'Paste into terminal';
      pasteBtn.setAttribute('aria-label', `Paste ${c.name}`);
      pasteBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/></svg>';
      pasteBtn.addEventListener('click', e => {
        e.stopPropagation();
        pasteCmdToTerminal(c.cmd);
      });
      actions.appendChild(pasteBtn);

      // Copy button
      const copyBtn = document.createElement('button');
      copyBtn.className = 'cmd-action-btn cmd-lib-copy';
      copyBtn.title = 'Copy command';
      copyBtn.setAttribute('aria-label', `Copy ${c.name}`);
      copyBtn.innerHTML = '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
      copyBtn.addEventListener('click', e => {
        e.stopPropagation();
        copyCmdText(c.cmd, copyBtn);
      });
      actions.appendChild(copyBtn);

      if (c.custom) {
        // Edit button
        const editBtn = document.createElement('button');
        editBtn.className = 'cmd-action-btn cmd-lib-edit';
        editBtn.title = 'Edit command';
        editBtn.setAttribute('aria-label', `Edit ${c.name}`);
        editBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.121 2.121 0 0 1 3 3L7 19l-4 1 1-4L16.5 3.5z"/></svg>';
        editBtn.addEventListener('click', e => {
          e.stopPropagation();
          editCustomCmd(c);
        });
        actions.appendChild(editBtn);

        // Delete button
        const delBtn = document.createElement('button');
        delBtn.className = 'cmd-action-btn cmd-lib-del';
        delBtn.title = 'Delete command';
        delBtn.setAttribute('aria-label', `Delete ${c.name}`);
        delBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
        delBtn.addEventListener('click', e => {
          e.stopPropagation();
          deleteCustomCmd(c.name, c.cmd);
        });
        actions.appendChild(delBtn);
      }

      item.appendChild(actions);

      // Clicking whole item pastes to terminal
      item.addEventListener('click', () => {
        pasteCmdToTerminal(c.cmd);
      });

      section.appendChild(item);
    });

    list.appendChild(section);
  });
  try {
    if (document.getElementById('rail-pane-snippets')?.classList.contains('active') && _railSnipTab === 'library') {
      renderRailSnippets();
    }
  } catch {}
}

function filterCmdLib() {
  renderCmdLib();
}

async function runCmdLib(cmd, skipParamCheck = false) {
  const tab = getActiveTab();
  if (!tab || !tab.ws || tab.ws.readyState !== WebSocket.OPEN) {
    toast('No active terminal', 'error');
    return;
  }
  if (!skipParamCheck && parseSnippetPlaceholders(cmd).length > 0) {
    if (openSnippetParamsModal(cmd, 'run')) return;
  }
  // RCE guard: downloaded scripts piped directly into an interpreter require confirmation (U91)
  const pipedExecRe = /\b(?:curl|wget)\b[^|]*\|\s*(?:sudo\s+)?(?:sh|bash|zsh|dash|ksh|python3?|perl|node)\b|\b(?:iwr|irm|invoke-webrequest|invoke-restmethod)\b[^|]*\|\s*(?:iex|invoke-expression)\b/i;
  const needsConfirm = defaultCmds().some(c => c.cmd === cmd && c.requiresConfirm) || pipedExecRe.test(cmd);
  if (needsConfirm) {
    const ok = await confirmDialog({ title: 'Confirm run', message: `Run sensitive command?\n\n${cmd}`, okText: 'Run', cancelText: 'Cancel', danger: true });
    if (!ok) return;
  }
  const text = cmd + '\n';
  sendTerminalInput(tab, text);
  tab.term?.focus();
  addToCmdHist(cmd);
  toast('Running: ' + (cmd.length > 30 ? cmd.slice(0, 30) + '…' : cmd), 'info');
}

function saveCustomCmdFromForm() {
  const nameInput = document.getElementById('cmd-lib-name-input');
  const catInput = document.getElementById('cmd-lib-cat-input');
  const cmdInput = document.getElementById('cmd-lib-cmd-input');
  const name = (nameInput?.value || '').trim();
  const cat = (catInput?.value || '').trim() || 'My Commands';
  const cmd = (cmdInput?.value || '').trim();

  if (!cmd) {
    showFieldError('cmd-lib-field-error', 'Enter a command to save.');
    cmdInput?.focus();
    return;
  }
  clearFieldError('cmd-lib-field-error');

  let custom = getCmdLib();

  if (_editingCmdOriginal) {
    // Updating existing command
    custom = custom.filter(c => !(c.name === _editingCmdOriginal.name && c.cmd === _editingCmdOriginal.cmd));
    custom.push({ name: name || cmd, cmd, cat });
    saveCmdLib(custom);
    cancelEditCustomCmd();
    renderCmdLib();
    toast('Command updated', 'success');
  } else {
    // Adding new command
    if (custom.some(c => c.name === name && c.cmd === cmd)) {
      toast('Command already exists in library', 'info');
      return;
    }
    custom.push({ name: name || cmd, cmd, cat });
    saveCmdLib(custom);
    if (nameInput) nameInput.value = '';
    if (catInput) catInput.value = '';
    if (cmdInput) cmdInput.value = '';
    renderCmdLib();
    toast('Command saved to library', 'success');
  }
}

function addCustomCmd() {
  saveCustomCmdFromForm();
}

function editCustomCmd(c) {
  clearFieldError('cmd-lib-field-error');
  const composer = document.getElementById('cmd-lib-composer');
  if (composer) composer.open = true;
  document.getElementById('cmd-lib-composer-title').textContent = 'Edit command';
  _editingCmdOriginal = { name: c.name, cmd: c.cmd, cat: c.cat || 'My Commands' };
  const nameInput = document.getElementById('cmd-lib-name-input');
  const catInput = document.getElementById('cmd-lib-cat-input');
  const cmdInput = document.getElementById('cmd-lib-cmd-input');
  const saveBtn = document.getElementById('cmd-lib-save-btn');
  const cancelBtn = document.getElementById('cmd-lib-cancel-edit-btn');

  if (nameInput) nameInput.value = c.name;
  if (catInput) catInput.value = c.cat || 'My Commands';
  if (cmdInput) cmdInput.value = c.cmd;
  if (saveBtn) saveBtn.textContent = 'Update';
  if (cancelBtn) cancelBtn.style.display = '';

  cmdInput?.focus();
  cmdInput?.select();
}

function cancelEditCustomCmd() {
  clearFieldError('cmd-lib-field-error');
  document.getElementById('cmd-lib-composer-title').textContent = 'Save a command';
  _editingCmdOriginal = null;
  const nameInput = document.getElementById('cmd-lib-name-input');
  const catInput = document.getElementById('cmd-lib-cat-input');
  const cmdInput = document.getElementById('cmd-lib-cmd-input');
  const saveBtn = document.getElementById('cmd-lib-save-btn');
  const cancelBtn = document.getElementById('cmd-lib-cancel-edit-btn');

  if (nameInput) nameInput.value = '';
  if (catInput) catInput.value = '';
  if (cmdInput) cmdInput.value = '';
  if (saveBtn) saveBtn.textContent = 'Add';
  if (cancelBtn) cancelBtn.style.display = 'none';
}

function deleteCustomCmd(name, cmd) {
  let custom = getCmdLib();
  custom = custom.filter(c => !(c.name === name && c.cmd === cmd));
  saveCmdLib(custom);
  if (_editingCmdOriginal && _editingCmdOriginal.name === name && _editingCmdOriginal.cmd === cmd) {
    cancelEditCustomCmd();
  }
  renderCmdLib();
  toast('Command removed', 'info');
}

function exportCmdLibrary() {
  const custom = getCmdLib();
  if (!custom || !custom.length) {
    toast('No custom commands to export. Add some first!', 'info');
    return;
  }
  const data = JSON.stringify(custom, null, 2);
  const fileName = `webtun-commands-${new Date().toISOString().slice(0, 10)}.json`;
  if (window.webtunMobile && typeof window.webtunMobile.saveFile === 'function') {
    const bytes = new TextEncoder().encode(data);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    window.webtunMobile.saveFile(fileName, btoa(bin), 'application/json;charset=utf-8')
      .then(() => toast(`Exported ${custom.length} custom commands`, 'success'))
      .catch(() => toast('Export failed', 'error'));
    return;
  }
  const blob = new Blob([data], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  toast(`Exported ${custom.length} custom commands`, 'success');
}

function triggerImportCmdLib() {
  const input = document.getElementById('cmd-lib-file-input');
  if (input) {
    input.value = '';
    input.click();
  }
}

function importCmdLibFile(e) {
  const file = e.target.files?.[0];
  if (!file) return;
  const reader = new FileReader();
  reader.onload = () => {
    try {
      const parsed = JSON.parse(reader.result);
      if (!Array.isArray(parsed)) {
        toast('Invalid format: JSON must be an array of commands', 'error');
        return;
      }
      let valid = 0;
      const custom = getCmdLib();
      parsed.forEach(item => {
        if (item && item.cmd && typeof item.cmd === 'string') {
          const name = (item.name && typeof item.name === 'string') ? item.name : item.cmd;
          const cat = (item.cat && typeof item.cat === 'string') ? item.cat : 'Imported';
          if (!custom.some(c => c.name === name && c.cmd === item.cmd)) {
            custom.push({ name, cmd: item.cmd, cat });
            valid++;
          }
        }
      });
      if (valid > 0) {
        saveCmdLib(custom);
        renderCmdLib();
        toast(`Imported ${valid} new command${valid === 1 ? '' : 's'}`, 'success');
      } else {
        toast('No new unique commands found in file', 'info');
      }
    } catch (err) {
      toast('Failed to parse JSON file', 'error');
    }
  };
  reader.readAsText(file);
}

// ═══════════════════════════════════════════════════════
// COMMAND HISTORY (server-side storage)
// ═══════════════════════════════════════════════════════
let cmdHistMax = 50;
let _cmdHistCache = [];

function histHeaders() {
  return { 'Content-Type': 'application/json', 'x-pin-token': authToken || '' };
}
function histHeadersDelete() {
  return { 'x-pin-token': authToken || '' };
}
async function getCmdHist() {
  try {
    const r = await fetch('/api/history', { headers: histHeadersDelete() });
    if (!r.ok) return _cmdHistCache;
    const data = await r.json();
    _cmdHistCache = data.history || [];
    if (data.max) cmdHistMax = data.max;
    const histCountBadge = document.getElementById('cmd-hist-count');
    if (histCountBadge) histCountBadge.textContent = _cmdHistCache.length;
    return _cmdHistCache;
  } catch { return _cmdHistCache; }
}
function loadHistMax() {
  getCmdHist().then(() => {
    const el = document.getElementById('cmd-hist-max');
    if (el) el.value = cmdHistMax;
  });
}
let _histChain = Promise.resolve();
function _histEnqueue(fn) {
  _histChain = _histChain.then(fn, fn);
  return _histChain;
}
async function addToCmdHist(cmd) {
  if (!cmd || !cmd.trim()) return;
  return _histEnqueue(async () => {
  // Strip all ANSI/VT escape sequences and control characters
  let clean = cmd
    .replace(/\x1b[^a-zA-Z0-9]*[a-zA-Z0-9~]/g, '')       // CSI: ESC [ ... final
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')    // OSC: ESC ] ... BEL/ST
    .replace(/\x1b[OPP][^\x40-\x7e]*[\x40-\x7e]/g, '')    // SS3/DCS: ESC O/P ... final
    .replace(/\x1b./g, '')                                   // Any other ESC sequence
    .replace(/[\x00-\x1f\x7f]/g, '');                        // All remaining control chars
  // Then peel VT replies that reached the buffer without their introducer
  // (xterm.js answers DA/DSR/OSC colour queries through onData, and a
  // reply split across chunks kept only its body). Repeat: a session start
  // emits DA, DA2 and OSC 10/11 back to back. Narrow on purpose — "2to3" or
  // "2;3" style commands must survive.
  for (let guard = 0; guard < 8; guard++) {
    const stripped = clean
      .replace(/^[>?][0-9;]*c(?=[a-zA-Z/\\~.-]|$)/, '')
      .replace(/^[0-9]{1,3};(?:[0-9]{1,3};)?rgb:[0-9a-fA-F/]{3,}/, '')
      .trim();
    if (stripped === clean) break;
    clean = stripped;
  }
  if (!clean) return;
  try {
    const r = await fetch('/api/history', {
      method: 'POST',
      headers: histHeaders(),
      body: JSON.stringify({ cmd: clean, max: cmdHistMax, compact: true })
    });
    if (r.ok) {
      const data = await r.json().catch(() => null);
      if (data && data.entry) {
        if (data.max) cmdHistMax = data.max;
        if (_cmdHistCache.length && _cmdHistCache[0].cmd === data.entry.cmd) {
          _cmdHistCache[0] = data.entry;
        } else {
          _cmdHistCache.unshift(data.entry);
          if (_cmdHistCache.length > cmdHistMax) _cmdHistCache.length = cmdHistMax;
        }
        const histCountBadge = document.getElementById('cmd-hist-count');
        if (histCountBadge) histCountBadge.textContent = typeof data.count === 'number' ? data.count : _cmdHistCache.length;
      } else {
        await getCmdHist();
      }
    }
    const isHist = document.getElementById('cmd-tab-hist')?.classList.contains('active');
    if (isHist) renderCmdHist();
  } catch {}
  });
}
async function removeCmdHistItem(idx) {
  try {
    const r = await api('/api/history/' + idx, { method: 'DELETE' });
    if (!r || r.error) {
      toast((r && r.error) || 'Failed to remove history item', 'error');
      return;
    }
    await getCmdHist();
    renderCmdHist();
    toast('History item removed', 'info');
  } catch {
    toast('Failed to remove history item', 'error');
  }
}
async function clearCmdHist() {
  try {
    const r = await api('/api/history', { method: 'DELETE' });
    if (!r || r.error) {
      toast((r && r.error) || 'Failed to clear history', 'error');
      return;
    }
    _cmdHistCache = [];
    renderCmdHist();
    const histCountBadge = document.getElementById('cmd-hist-count');
    if (histCountBadge) histCountBadge.textContent = '0';
    toast('History cleared', 'info');
  } catch {
    toast('Failed to clear history', 'error');
  }
}
async function confirmClearCmdHist() {
  const ok = await confirmDialog({
    title: 'Clear History',
    message: 'Are you sure you want to clear all command history?',
    okText: 'Clear All',
    cancelText: 'Cancel',
    danger: true
  });
  if (ok) clearCmdHist();
}
async function updateHistMax(val) {
  // Client allows up to 5000; the server clamps to the license plan
  // (Free 200, Pro 1000, Team 5000, legacy 500) and tells the truth back.
  cmdHistMax = Math.max(10, Math.min(5000, val || 50));
  // Max-only update: no cmd key at all, so a blind-append server can never
  // store a blank row (the old {cmd:''} polluted history).
  return _histEnqueue(async () => {
    try {
      const r = await api('/api/history', { method: 'POST', body: JSON.stringify({ max: cmdHistMax }) });
      if (!r || r.error) {
        toast((r && r.error) || 'Failed to update history limit', 'error');
        return;
      }
      await getCmdHist();
      toast('History limit updated', 'info');
    } catch {
      toast('Failed to update history limit', 'error');
    }
  });
}
function exportCmdHist() {
  if (!_cmdHistCache || !_cmdHistCache.length) {
    toast('No command history to export', 'info');
    return;
  }
  const lines = _cmdHistCache.map(h => h.cmd).join('\n');
  const fileName = `webtun-history-${new Date().toISOString().slice(0, 10)}.txt`;
  if (window.webtunMobile && typeof window.webtunMobile.saveFile === 'function') {
    const bytes = new TextEncoder().encode(lines);
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    window.webtunMobile.saveFile(fileName, btoa(bin), 'text/plain;charset=utf-8')
      .then(() => toast(`Exported ${_cmdHistCache.length} history commands`, 'success'))
      .catch(() => toast('Export failed', 'error'));
    return;
  }
  const blob = new Blob([lines], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  URL.revokeObjectURL(url);
  toast(`Exported ${_cmdHistCache.length} history commands`, 'success');
}
function saveHistToLibrary(cmd) {
  if (!cmd) return;
  const custom = getCmdLib();
  if (custom.some(c => c.cmd === cmd)) {
    toast('Command already saved in Library', 'info');
    switchCmdTab('library');
    return;
  }
  const defaultName = cmd.length > 28 ? cmd.slice(0, 28) + '…' : cmd;
  custom.push({ name: defaultName, cmd, cat: 'Saved from History' });
  saveCmdLib(custom);
  toast('Saved to Library ("Saved from History")', 'success');
  const countBadge = document.getElementById('cmd-lib-count');
  if (countBadge) countBadge.textContent = defaultCmds().length + custom.length;
}
function switchCmdTab(tab) {
  const libBtn = document.getElementById('cmd-tab-lib');
  const histBtn = document.getElementById('cmd-tab-hist');
  const libList = document.getElementById('cmd-lib-list');
  const histList = document.getElementById('cmd-hist-list');
  const chipsContainer = document.getElementById('cmd-lib-cat-chips');
  const histHeader = document.getElementById('cmd-hist-header');
  const footer = document.getElementById('cmd-lib-footer');
  const search = document.getElementById('cmd-lib-search');
  const clearBtn = document.getElementById('cmd-search-clear-btn');

  if (tab === 'library') {
    libBtn.tabIndex = 0;
    histBtn.tabIndex = -1;
    libBtn.classList.add('active'); libBtn.setAttribute('aria-selected','true');
    histBtn.classList.remove('active'); histBtn.setAttribute('aria-selected','false');
    libList.style.display = '';
    histList.style.display = 'none';
    if (chipsContainer) chipsContainer.style.display = 'flex';
    histHeader.style.display = 'none';
    footer.style.display = '';
    if (search) search.placeholder = 'Search name, command or category…';
    renderCmdLib();
  } else {
    histBtn.classList.add('active'); histBtn.setAttribute('aria-selected','true');
    histBtn.tabIndex = 0;
    libBtn.tabIndex = -1;
    libBtn.classList.remove('active'); libBtn.setAttribute('aria-selected','false');
    histList.style.display = 'flex';
    histList.setAttribute('aria-live','polite');
    libList.style.display = 'none';
    if (chipsContainer) chipsContainer.style.display = 'none';
    histHeader.style.display = 'flex';
    footer.style.display = 'none';
    if (search) search.placeholder = 'Search executed command history…';
    renderCmdHist();
  }
  if (search) {
    search.value = '';
    if (clearBtn) clearBtn.style.display = 'none';
    search.focus();
  }
}
async function renderCmdHist() {
  const list = document.getElementById('cmd-hist-list');
  if (!list) return;
  const hist = await getCmdHist();
  const q = (document.getElementById('cmd-lib-search')?.value || '').toLowerCase().trim();
  const filtered = q ? hist.filter(h => h.cmd.toLowerCase().includes(q)) : hist;

  const histCountBadge = document.getElementById('cmd-hist-count');
  if (histCountBadge) histCountBadge.textContent = hist.length;

  list.innerHTML = '';
  if (!filtered.length) {
    list.innerHTML = `
      <div id="cmd-hist-empty">
        <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.5" style="opacity:0.4;margin-bottom:8px"><circle cx="12" cy="12" r="10"/><polyline points="12 6 12 12 16 14"/></svg>
        <div>${q ? 'No matching commands in history' : 'No commands run yet'}</div>
        ${q ? `<button class="btn btn-sm" style="margin-top:12px" data-action="clear-cmd-search">Clear Search</button>` : ''}
      </div>
    `;
    return;
  }

  filtered.forEach((h, i) => {
    const realIdx = q ? hist.indexOf(h) : i;
    const item = document.createElement('div');
    item.className = 'cmd-hist-item';
    item.setAttribute('role', 'listitem');
    item.title = `${h.cmd}\nExecuted ${new Date(h.time).toLocaleString()}`;

    const mainWrap = document.createElement('div');
    mainWrap.className = 'cmd-hist-main';

    const cmdSpan = document.createElement('code');
    cmdSpan.className = 'cmd-hist-cmd';
    cmdSpan.textContent = h.cmd;
    mainWrap.appendChild(cmdSpan);

    const metaRow = document.createElement('div');
    metaRow.className = 'cmd-hist-meta';

    if (h.count > 1) {
      const countPill = document.createElement('span');
      countPill.className = 'cmd-hist-count-pill';
      countPill.textContent = `×${h.count} runs`;
      metaRow.appendChild(countPill);
    }

    const timeSpan = document.createElement('span');
    timeSpan.className = 'cmd-hist-time';
    const ago = Date.now() - h.time;
    const formattedDate = new Date(h.time).toLocaleString();
    timeSpan.title = formattedDate;
    timeSpan.textContent = ago < 60000 ? 'just now' : ago < 3600000 ? Math.floor(ago / 60000) + 'm ago' : ago < 86400000 ? Math.floor(ago / 3600000) + 'h ago' : new Date(h.time).toLocaleDateString();
    metaRow.appendChild(timeSpan);

    mainWrap.appendChild(metaRow);
    item.appendChild(mainWrap);

    // Actions cluster
    const actions = document.createElement('div');
    actions.className = 'cmd-hist-actions-cluster';

    // Run button
    const runBtn = document.createElement('button');
    runBtn.className = 'cmd-action-btn cmd-hist-run';
    runBtn.title = 'Run in terminal';
    runBtn.setAttribute('aria-label', `Run ${h.cmd}`);
    runBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="currentColor" stroke="none"><polygon points="6,3 20,12 6,21"/></svg>';
    const runLabel = document.createElement('span');
    runLabel.textContent = 'Run';
    runBtn.appendChild(runLabel);
    runBtn.addEventListener('click', e => {
      e.stopPropagation();
      runCmdLib(h.cmd);
    });
    actions.appendChild(runBtn);

    // Paste button
    const pasteBtn = document.createElement('button');
    pasteBtn.className = 'cmd-action-btn cmd-hist-paste';
    pasteBtn.title = 'Paste into terminal';
    pasteBtn.setAttribute('aria-label', `Paste ${h.cmd}`);
    pasteBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M16 4h2a2 2 0 0 1 2 2v14a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2h2"/><rect x="8" y="2" width="8" height="4" rx="1" ry="1"/></svg>';
    pasteBtn.addEventListener('click', e => {
      e.stopPropagation();
      pasteCmdToTerminal(h.cmd);
    });
    actions.appendChild(pasteBtn);

    // Copy button
    const copyBtn = document.createElement('button');
    copyBtn.className = 'cmd-action-btn cmd-hist-copy';
    copyBtn.title = 'Copy command';
    copyBtn.setAttribute('aria-label', `Copy ${h.cmd}`);
    copyBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="9" y="9" width="13" height="13" rx="2" ry="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>';
    copyBtn.addEventListener('click', e => {
      e.stopPropagation();
      copyCmdText(h.cmd, copyBtn);
    });
    actions.appendChild(copyBtn);

    // Save to Library button
    const starBtn = document.createElement('button');
    starBtn.className = 'cmd-action-btn cmd-hist-star';
    starBtn.title = 'Save to Library';
    starBtn.setAttribute('aria-label', `Save ${h.cmd} to Library`);
    starBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polygon points="12 2 15.09 8.26 22 9.27 17 14.14 18.18 21.02 12 17.77 5.82 21.02 7 14.14 2 9.27 8.91 8.26 12 2"/></svg>';
    starBtn.addEventListener('click', e => {
      e.stopPropagation();
      saveHistToLibrary(h.cmd);
    });
    actions.appendChild(starBtn);

    // Delete button
    const delBtn = document.createElement('button');
    delBtn.className = 'cmd-action-btn cmd-hist-del';
    delBtn.title = 'Remove from history';
    delBtn.setAttribute('aria-label', 'Remove from history');
    delBtn.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
    delBtn.addEventListener('click', e => {
      e.stopPropagation();
      removeCmdHistItem(realIdx);
    });
    actions.appendChild(delBtn);

    item.appendChild(actions);

    item.addEventListener('click', () => {
      pasteCmdToTerminal(h.cmd);
    });
    list.appendChild(item);
  });
  try {
    if (document.getElementById('rail-pane-snippets')?.classList.contains('active') && _railSnipTab === 'history') {
      renderRailSnippets();
    }
  } catch {}
}

// ── Inline Snippets & History Pane (Activity Rail) ──
let _railSnipTab = 'library';

function switchRailSnipTab(tab) {
  _railSnipTab = tab === 'history' ? 'history' : 'library';
  const libBtn = document.getElementById('rail-snip-tab-lib');
  const histBtn = document.getElementById('rail-snip-tab-hist');
  if (libBtn) {
    libBtn.classList.toggle('active', _railSnipTab === 'library');
    libBtn.setAttribute('aria-selected', String(_railSnipTab === 'library'));
  }
  if (histBtn) {
    histBtn.classList.toggle('active', _railSnipTab === 'history');
    histBtn.setAttribute('aria-selected', String(_railSnipTab === 'history'));
  }
  renderRailSnippets();
}

async function renderRailSnippets() {
  const list = document.getElementById('rail-snippets-list');
  if (!list) return;
  const q = (document.getElementById('rail-snippets-filter')?.value || '').trim().toLowerCase();
  list.innerHTML = '';

  if (_railSnipTab === 'history') {
    const hist = await getCmdHist();
    const filtered = q ? hist.filter(h => (h.cmd || '').toLowerCase().includes(q)) : hist;
    if (!filtered.length) {
      list.innerHTML = `<div class="rail-pane-empty">${q ? 'No matching history' : 'No commands run yet'}</div>`;
      return;
    }
    filtered.slice(0, 80).forEach(h => {
      const row = document.createElement('div');
      row.className = 'rail-snip-row';
      row.title = `${h.cmd} — click to paste into terminal`;
      const main = document.createElement('div');
      main.className = 'rail-snip-main';
      const code = document.createElement('code');
      code.className = 'rail-snip-cmd';
      code.textContent = h.cmd;
      main.appendChild(code);
      if (h.count > 1) {
        const meta = document.createElement('span');
        meta.className = 'rail-snip-meta';
        meta.textContent = `${h.count} runs`;
        main.appendChild(meta);
      }
      row.appendChild(main);
      const runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.className = 'rail-snip-run';
      runBtn.title = 'Run in terminal';
      runBtn.setAttribute('aria-label', 'Run ' + h.cmd);
      runBtn.textContent = 'Run';
      runBtn.addEventListener('click', e => { e.stopPropagation(); runCmdLib(h.cmd); });
      row.appendChild(runBtn);
      row.addEventListener('click', () => pasteCmdToTerminal(h.cmd));
      list.appendChild(row);
    });
    return;
  }

  const all = defaultCmds().concat(getCmdLib().map(c => ({ ...c, custom: true })));
  const filtered = all.filter(c => {
    if (!q) return true;
    const cat = c.cat || (c.custom ? 'My Commands' : 'Other');
    return (c.name || '').toLowerCase().includes(q) || (c.cmd || '').toLowerCase().includes(q) || cat.toLowerCase().includes(q);
  });
  if (!filtered.length) {
    list.innerHTML = `<div class="rail-pane-empty">${q ? 'No matching snippets' : 'No snippets yet'}</div>`;
    return;
  }
  const byCat = {};
  filtered.forEach(c => {
    const cat = c.cat || (c.custom ? 'My Commands' : 'Other');
    if (!byCat[cat]) byCat[cat] = [];
    byCat[cat].push(c);
  });
  Object.keys(byCat).forEach(cat => {
    const head = document.createElement('div');
    head.className = 'rail-snip-group';
    head.textContent = `${cat} · ${byCat[cat].length}`;
    list.appendChild(head);
    byCat[cat].forEach(c => {
      const row = document.createElement('div');
      row.className = 'rail-snip-row';
      row.title = `${c.name} — click to paste into terminal`;
      const main = document.createElement('div');
      main.className = 'rail-snip-main';
      const nm = document.createElement('div');
      nm.className = 'rail-snip-name';
      nm.textContent = c.name;
      const code = document.createElement('code');
      code.className = 'rail-snip-cmd';
      code.textContent = c.cmd;
      main.append(nm, code);
      row.appendChild(main);
      const runBtn = document.createElement('button');
      runBtn.type = 'button';
      runBtn.className = 'rail-snip-run';
      runBtn.title = 'Run in terminal';
      runBtn.setAttribute('aria-label', 'Run ' + c.name);
      runBtn.textContent = 'Run';
      runBtn.addEventListener('click', e => { e.stopPropagation(); runCmdLib(c.cmd); });
      row.appendChild(runBtn);
      row.addEventListener('click', () => pasteCmdToTerminal(c.cmd));
      list.appendChild(row);
    });
  });
}

uiActions.register('input', {
  'clear-command-form-error': function () { clearFieldError('cmd-lib-field-error'); },
  'rail-snip-filter': function () { return renderRailSnippets(); },
});
uiActions.register('keydown', {
  'navigate-command-tabs': function (event) {
    if (!event.target.closest('[role="tab"]')) return;
    if (!['ArrowLeft', 'ArrowRight', 'Home', 'End'].includes(event.key)) return;
    event.preventDefault();
    const current = event.target.id === 'cmd-tab-hist' ? 'history' : 'library';
    const next = event.key === 'Home' ? 'library' : event.key === 'End' ? 'history' : current === 'library' ? 'history' : 'library';
    switchCmdTab(next);
    document.getElementById(next === 'library' ? 'cmd-tab-lib' : 'cmd-tab-hist').focus();
  },
});

// ═══════════════════════════════════════════════════════
// SYSTEM STATS
// ═══════════════════════════════════════════════════════
let sysStatsTimer = null;

// ── Live header icon: twin CPU/MEM gauge (same idea as the coffee-cup count) ──
// Paints actual usage into #sys-ico-cpu / #sys-ico-mem: width = %, color =
// base (accent/cyan) ≤50%, yellow ≤80%, red above. Tooltip carries the numbers.
function paintSysIcon(cpuPct, memPct) {
  const cpu = document.getElementById('sys-ico-cpu');
  const mem = document.getElementById('sys-ico-mem');
  const btn = document.getElementById('system-stats-btn');
  if (!cpu || !mem || !btn) return;
  const W = 14.8; // max inner fill width of the gauge tracks
  const c = Math.max(0, Math.min(100, Number(cpuPct) || 0));
  const m = Math.max(0, Math.min(100, Number(memPct) || 0));
  cpu.setAttribute('width', (c / 100 * W).toFixed(1));
  mem.setAttribute('width', (m / 100 * W).toFixed(1));
  const col = (v, base) => v > 80 ? 'var(--red)' : v > 50 ? 'var(--yellow)' : base;
  cpu.style.fill = col(c, 'var(--accent)');
  mem.style.fill = col(m, 'var(--cyan)');
  btn.classList.toggle('sys-warn', (c > 50 && c <= 80) || (m > 50 && m <= 80));
  btn.classList.toggle('sys-hot', c > 80 || m > 80);
  const label = `System Stats — CPU ${Math.round(c)}% · MEM ${Math.round(m)}%`;
  btn.setAttribute('title', label);
  btn.setAttribute('aria-label', label);
}
function resetSysIcon() {
  const cpu = document.getElementById('sys-ico-cpu');
  const mem = document.getElementById('sys-ico-mem');
  const btn = document.getElementById('system-stats-btn');
  if (!cpu || !mem || !btn) return;
  cpu.setAttribute('width', 0);
  mem.setAttribute('width', 0);
  cpu.style.fill = 'var(--accent)';
  mem.style.fill = 'var(--cyan)';
  btn.classList.remove('sys-warn', 'sys-hot');
  btn.setAttribute('title', 'System Stats');
  btn.setAttribute('aria-label', 'System Stats');
}
// One shared /api/system memo. Three independent pollers (launchpad pulse, header
// sys icon, stats panel) each fired their own request on their own schedule, which
// is what made the backend shell out to df/ps/nvidia-smi repeatedly. The TTL matches
// the server-side cache window so both sides agree on what "fresh" means.
const SYS_STATS_TTL_MS = 2000;
let _sysStatsFetch = { at: 0, promise: null };
function fetchSystemStats(force) {
  const now = Date.now();
  if (!force && _sysStatsFetch.promise && now - _sysStatsFetch.at < SYS_STATS_TTL_MS) {
    return _sysStatsFetch.promise;
  }
  const p = api('/api/system').catch(() => null);
  _sysStatsFetch = { at: now, promise: p };
  return p;
}

async function updateSysIcon() {
  if (!window._appUnlocked || !authToken) return;
  if (typeof settings !== 'undefined' && settings.datasaver) return;
  if (document.hidden) return;
  try {
    const s = await fetchSystemStats();
    if (!s || !s.cpu || !s.memory) return;
    paintSysIcon(s.cpu.usage, s.memory.percent);
  } catch {}
}
let _sysIconTimer = null;
function startSysIconPulse() {
  stopSysIconPulse();
  try { updateSysIcon(); } catch {}
  _sysIconTimer = setInterval(() => { try { updateSysIcon(); } catch {} }, 10000);
}
function stopSysIconPulse() {
  if (_sysIconTimer) { clearInterval(_sysIconTimer); _sysIconTimer = null; }
}
document.addEventListener('visibilitychange', () => {
  if (document.hidden) {
    stopSysIconPulse();
  } else if (window._appUnlocked && !settings.datasaver) {
    startSysIconPulse();
  }
});

function openSystemStats() {
  openOverlay('sys-overlay');
  document.getElementById('sys-loading').style.display = 'block';
  document.getElementById('sys-content').style.display = 'none';
  refreshSystemStats(true);
  try { refreshSystemHistory(true); } catch {}
  try { refreshSystemAlerts(true); } catch {}
  clearInterval(sysStatsTimer);
  if (!settings.datasaver) {
    sysStatsTimer = setInterval(() => {
      if (document.hidden || !window._appUnlocked) return;
      refreshSystemStats(false);
    }, 5000);
  }
}

function closeSystemStats() {
  clearInterval(sysStatsTimer);
  sysStatsTimer = null;
  Object.keys(_sysKillConfirmTimers).forEach(pid => {
    clearTimeout(_sysKillConfirmTimers[pid]);
    delete _sysKillConfirmTimers[pid];
  });
  closeOverlay('sys-overlay');
}

async function refreshSystemStats(showLoading) {
  const status = document.getElementById('sys-update-status');
  if (settings.datasaver) {
    document.getElementById('sys-loading').style.display = 'block';
    document.getElementById('sys-loading').textContent = 'System stats are paused. Turn off Data Saver in Settings to resume.';
    document.getElementById('sys-content').style.display = 'none';
    status.textContent = 'Paused · Data Saver is on';
    return;
  }
  if (showLoading) {
    document.getElementById('sys-loading').style.display = 'block';
    document.getElementById('sys-loading').textContent = 'Loading system stats…';
    document.getElementById('sys-content').style.display = 'none';
    status.textContent = 'Fetching latest stats…';
  }
  // A manual open should not wait on the shared memo.
  const data = await fetchSystemStats(!!showLoading);
  if (showLoading) {
    document.getElementById('sys-loading').style.display = 'none';
    document.getElementById('sys-content').style.display = '';
  }
  if (!data || !data.cpu) {
    status.textContent = 'Update failed · Try Refresh';
    if (showLoading) {
      document.getElementById('sys-loading').style.display = 'block';
      document.getElementById('sys-loading').textContent = 'Could not load system stats. Select Refresh to try again.';
      document.getElementById('sys-content').style.display = 'none';
    }
    toast('Failed to load system stats', 'error');
    return;
  }
  status.textContent = 'Updated ' + new Date().toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) + ' · Every 5s';

  const fmtUptime = (s) => { const d = Math.floor(s / 86400); const h = Math.floor((s % 86400) / 3600); const m = Math.floor((s % 3600) / 60); return `${d}d ${h}h ${m}m`; };

  document.getElementById('sys-cpu-val').textContent = `${data.cpu.usage}%`;
  document.getElementById('sys-cpu-sub').textContent = `${data.cpu.count} cores · ${data.cpu.loadAvg[0].toFixed(2)} avg`;
  document.getElementById('sys-cpu-bar').style.width = Math.min(data.cpu.usage, 100) + '%';
  document.getElementById('sys-cpu-bar').className = 'sys-bar-fill' + (data.cpu.usage > 80 ? ' danger' : data.cpu.usage > 50 ? ' warn' : '');

  document.getElementById('sys-mem-val').textContent = `${data.memory.percent}%`;
  document.getElementById('sys-mem-sub').textContent = `${formatSize(data.memory.used)} / ${formatSize(data.memory.total)}`;
  document.getElementById('sys-mem-bar').style.width = Math.min(data.memory.percent, 100) + '%';
  document.getElementById('sys-mem-bar').className = 'sys-bar-fill' + (data.memory.percent > 80 ? ' danger' : data.memory.percent > 50 ? ' warn' : '');

  // Overlay already paid for this payload — mirror it onto the header gauge for free
  try { paintSysIcon(data.cpu.usage, data.memory.percent); } catch {}
  try { updateSysSparklines(data.cpu.usage, data.memory.percent); } catch {}

  const disksListEl = document.getElementById('sys-disks-list');
  if (disksListEl) disksListEl.innerHTML = '';
  if (data.disk && data.disk.length > 0) {
    const d = data.disk[0];
    const pct = parseInt(d.usePercent) || 0;
    document.getElementById('sys-disk-val').textContent = d.usePercent;
    document.getElementById('sys-disk-sub').textContent = `${d.used} / ${d.size}${d.mount ? ' (' + d.mount + ')' : ''}`;
    document.getElementById('sys-disk-bar').style.width = Math.min(pct, 100) + '%';
    document.getElementById('sys-disk-bar').className = 'sys-bar-fill' + (pct > 80 ? ' danger' : pct > 50 ? ' warn' : '');
    if (disksListEl && data.disk.length > 1) {
      data.disk.slice(1, 6).forEach(extra => {
        const row = document.createElement('div');
        row.style.cssText = 'font-size:10px;color:var(--fg2);display:flex;justify-content:space-between;gap:6px';
        const mountSpan = document.createElement('span');
        mountSpan.style.cssText = 'font-family:var(--font);overflow:hidden;text-overflow:ellipsis;white-space:nowrap';
        mountSpan.textContent = extra.mount || extra.fs || 'mount';
        const valSpan = document.createElement('span');
        valSpan.style.fontFamily = 'var(--font)';
        valSpan.textContent = `${extra.used}/${extra.size} (${extra.usePercent})`;
        row.appendChild(mountSpan);
        row.appendChild(valSpan);
        disksListEl.appendChild(row);
      });
    }
  } else {
    document.getElementById('sys-disk-val').textContent = '—';
    document.getElementById('sys-disk-sub').textContent = 'Not available';
    document.getElementById('sys-disk-bar').style.width = '0%';
  }

  try { refreshSystemNetwork(false); } catch {}
  try { refreshSystemHistory(false); } catch {}
  try { refreshSystemAlerts(false); } catch {}

  document.getElementById('sys-uptime-val').textContent = fmtUptime(data.uptime);
  document.getElementById('sys-uptime-sub').textContent = data.hostname + ' · ' + data.platform;

  const gpuContainer = document.getElementById('sys-gpu-container');
  gpuContainer.innerHTML = '';
  const gpuList = data.gpus || (data.gpu ? [data.gpu] : []);
  if (gpuList.length) {
    gpuList.forEach((g, i) => {
      const card = document.createElement('div');
      card.className = 'sys-card';
      const label = gpuList.length > 1 ? `GPU ${i + 1}` : 'GPU';
      let sub = '';
      if (g.memTotal > 0) sub += formatSize(g.memTotal * 1024 * 1024) + ' VRAM';
      else if (g.memTotal === 0 && g.driver !== 'lspci') sub += 'Shared memory';
      if (g.utilization != null) sub += (sub ? ' · ' : '') + g.utilization + '% util';
      if (g.temp) sub += (sub ? ' · ' : '') + g.temp + '°C';
      if (g.driver && g.driver !== 'nvidia' && g.driver !== 'macos' && g.driver !== 'lspci') sub += (sub ? ' · ' : '') + 'Driver: ' + g.driver;
      let barHtml = '';
      if (g.memTotal > 0 && g.memUsed) {
        const pct = Math.round((g.memUsed / g.memTotal) * 100);
        const cls = pct > 80 ? ' danger' : pct > 50 ? ' warn' : '';
        barHtml = `<div class="sys-bar"><div class="sys-bar-fill${cls}" style="width:${Math.min(pct, 100)}%"></div></div>`;
      }
      card.innerHTML = `<h3>${label}</h3><div class="sys-val">${escHtml(String(g.name || ''))}</div><div class="sys-sub">${escHtml(sub || 'No details available')}</div>${barHtml}`;
      gpuContainer.appendChild(card);
    });
  }

  _sysProcList = data.processes || [];
  updateSortCarets();
  // Do not replace a Kill button between the first tap and confirmation.
  if (!Object.keys(_sysKillConfirmTimers).length) renderSysProcessTable();
}

let _sysProcList = [];
let _sysProcSortCol = 'cpu';
let _sysProcSortAsc = false;
let _sysKillConfirmTimers = {};
let _sysCpuHistory = [];
let _sysMemHistory = [];

function renderSparklineSvg(el, values, color) {
  if (!el) return;
  const pts = values.slice(-24);
  if (pts.length < 2) { el.innerHTML = ''; return; }
  const w = 120, h = 18;
  const coords = pts.map((v, idx) => {
    const x = ((idx / (pts.length - 1)) * w).toFixed(1);
    const y = (h - Math.max(1, Math.min(h - 1, (v / 100) * (h - 2)))).toFixed(1);
    return `${x},${y}`;
  }).join(' ');
  el.innerHTML = `<svg width="100%" height="${h}" viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" style="display:block;opacity:0.85"><polyline fill="none" stroke="${color}" stroke-width="1.5" points="${coords}"/></svg>`;
}

function updateSysSparklines(cpuPct, memPct) {
  _sysCpuHistory.push(Math.max(0, Math.min(100, Number(cpuPct) || 0)));
  _sysMemHistory.push(Math.max(0, Math.min(100, Number(memPct) || 0)));
  if (_sysCpuHistory.length > 24) _sysCpuHistory.shift();
  if (_sysMemHistory.length > 24) _sysMemHistory.shift();
  renderSparklineSvg(document.getElementById('sys-cpu-sparkline'), _sysCpuHistory, 'var(--accent)');
  renderSparklineSvg(document.getElementById('sys-mem-sparkline'), _sysMemHistory, 'var(--cyan)');
}

let _sysHistRange = '15m';
let _sysHistLastAt = 0;
let _sysAlertRules = [];
let _sysActiveAlerts = [];
let _sysAlertsLastAt = 0;

function setSysHistRange(el) {
  const range = el && el.dataset ? el.dataset.range : '15m';
  if (!['15m', '1h', '24h'].includes(range)) return;
  _sysHistRange = range;
  document.querySelectorAll('#sys-history-section .sys-range-btn').forEach(btn => {
    const active = btn.dataset.range === _sysHistRange;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-pressed', active ? 'true' : 'false');
  });
  refreshSystemHistory(true);
}

function _buildTelemetryChartSvg(samples, getter, maxFixed, color) {
  const w = 220;
  const h = 48;
  if (!samples || samples.length < 2) {
    return `<svg viewBox="0 0 ${w} ${h}" class="sys-hist-svg" aria-hidden="true"><line x1="0" y1="${h - 4}" x2="${w}" y2="${h - 4}" stroke="var(--border)" stroke-width="1" stroke-dasharray="3 3"/></svg>`;
  }
  const vals = samples.map(s => Math.max(0, Number(getter(s)) || 0));
  const peak = maxFixed != null ? maxFixed : Math.max(1, ...vals);
  const pts = vals.map((v, i) => {
    const x = ((i / (vals.length - 1)) * w).toFixed(1);
    const y = (h - 3 - Math.min(1, v / peak) * (h - 8)).toFixed(1);
    return `${x},${y}`;
  }).join(' ');
  const areaPts = `0,${h} ${pts} ${w},${h}`;
  return `<svg viewBox="0 0 ${w} ${h}" preserveAspectRatio="none" class="sys-hist-svg" aria-hidden="true">
    <polygon points="${areaPts}" fill="${color}" fill-opacity="0.14"/>
    <polyline fill="none" stroke="${color}" stroke-width="1.8" stroke-linejoin="round" points="${pts}"/>
  </svg>`;
}

async function refreshSystemHistory(force) {
  const grid = document.getElementById('sys-history-charts');
  const metaEl = document.getElementById('sys-history-meta');
  if (!grid) return;
  const now = Date.now();
  if (!force && now - _sysHistLastAt < 9500) return;
  _sysHistLastAt = now;
  try {
    const r = await api(`/api/system/history?range=${encodeURIComponent(_sysHistRange)}`);
    if (!r || r.error) {
      if (metaEl) metaEl.textContent = (r && r.error) || 'Telemetry history unavailable';
      return;
    }
    const samples = Array.isArray(r.samples) ? r.samples : [];
    if (metaEl) {
      const firstTs = samples.length ? new Date(samples[0].ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      const lastTs = samples.length ? new Date(samples[samples.length - 1].ts).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      metaEl.textContent = samples.length
        ? `${samples.length} sample${samples.length === 1 ? '' : 's'} · ${firstTs}–${lastTs}`
        : 'Collecting telemetry samples…';
    }
    const latest = samples[samples.length - 1] || {};
    const avg = (fn) => samples.length ? Math.round(samples.reduce((a, s) => a + (Number(fn(s)) || 0), 0) / samples.length) : 0;
    const peak = (fn) => samples.length ? Math.max(...samples.map(s => Number(fn(s)) || 0)) : 0;
    const fmtBps = (v) => `${formatSize(v || 0)}/s`;
    const cards = [
      {
        title: 'CPU Trend',
        cur: `${latest.cpu ?? 0}%`,
        sub: `avg ${avg(s => s.cpu)}% · peak ${peak(s => s.cpu)}% · load ${latest.load1 ?? 0}`,
        svg: _buildTelemetryChartSvg(samples, s => s.cpu, 100, 'var(--accent)'),
      },
      {
        title: 'Memory Trend',
        cur: `${latest.memPct ?? 0}%`,
        sub: `avg ${avg(s => s.memPct)}% · peak ${peak(s => s.memPct)}%`,
        svg: _buildTelemetryChartSvg(samples, s => s.memPct, 100, 'var(--cyan)'),
      },
      {
        title: 'Network Throughput',
        cur: `↓ ${fmtBps(latest.rxBps)} · ↑ ${fmtBps(latest.txBps)}`,
        sub: `peak ↓ ${fmtBps(peak(s => s.rxBps))} · ↑ ${fmtBps(peak(s => s.txBps))}`,
        svg: _buildTelemetryChartSvg(samples, s => (s.rxBps || 0) + (s.txBps || 0), null, 'var(--green)'),
      },
    ];
    grid.innerHTML = cards.map(c => `<div class="sys-hist-card">
      <div class="sys-hist-head">
        <span class="sys-hist-title">${esc(c.title)}</span>
        <span class="sys-hist-cur">${esc(c.cur)}</span>
      </div>
      ${c.svg}
      <div class="sys-hist-sub">${esc(c.sub)}</div>
    </div>`).join('');
  } catch {
    if (metaEl) metaEl.textContent = 'Could not load telemetry history';
  }
}

function renderSystemAlerts() {
  const rulesEl = document.getElementById('sys-alerts-rules');
  const activeEl = document.getElementById('sys-alerts-active');
  const saveBtn = document.getElementById('sys-alerts-save-btn');
  if (!rulesEl || !activeEl) return;
  const isAdmin = document.body.classList.contains('role-admin') ||
    (!document.body.classList.contains('role-operator') && !document.body.classList.contains('role-viewer'));
  if (saveBtn) saveBtn.style.display = isAdmin ? '' : 'none';

  if (!_sysAlertRules.length) {
    rulesEl.innerHTML = '<div class="svc-empty">No alert rules configured.</div>';
  } else {
    rulesEl.innerHTML = _sysAlertRules.map(rule => `<div class="sys-alert-rule" data-rule-id="${esc(rule.id)}">
      <label class="sys-alert-enable">
        <input type="checkbox" class="sys-alert-enabled-cb" ${rule.enabled ? 'checked' : ''} ${isAdmin ? '' : 'disabled'}>
        <span>${esc(rule.label)}</span>
      </label>
      <div class="sys-alert-inputs">
        <label>Threshold % <input type="number" class="sys-alert-thr" min="1" max="100" value="${Number(rule.threshold) || 90}" ${isAdmin ? '' : 'disabled'}></label>
        <label>Sustained s <input type="number" class="sys-alert-sus" min="0" max="3600" value="${Number(rule.sustainedSec) || 0}" ${isAdmin ? '' : 'disabled'}></label>
        <label>Cooldown s <input type="number" class="sys-alert-cd" min="10" max="86400" value="${Number(rule.cooldownSec) || 300}" ${isAdmin ? '' : 'disabled'}></label>
      </div>
    </div>`).join('');
  }

  if (!_sysActiveAlerts.length) {
    activeEl.innerHTML = '<div class="sys-alert-none">No recent alert triggers.</div>';
  } else {
    activeEl.innerHTML = _sysActiveAlerts.slice(0, 8).map(a => {
      const when = a.at ? new Date(a.at).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : '';
      return `<div class="sys-alert-event">
        <span class="svc-badge err">${esc(a.label || a.metric || 'alert')}</span>
        <span class="sys-alert-msg">${esc(a.message || a.label)}</span>
        <span class="sys-alert-time">${esc(when)}</span>
      </div>`;
    }).join('');
  }
}

async function refreshSystemAlerts(force) {
  const rulesEl = document.getElementById('sys-alerts-rules');
  if (!rulesEl) return;
  const now = Date.now();
  if (!force && now - _sysAlertsLastAt < 9500) return;
  _sysAlertsLastAt = now;
  try {
    const r = await api('/api/system/alerts');
    if (!r || r.error) return;
    _sysAlertRules = Array.isArray(r.rules) ? r.rules : [];
    _sysActiveAlerts = Array.isArray(r.activeAlerts) ? r.activeAlerts : [];
    renderSystemAlerts();
  } catch {}
}

async function saveSystemAlerts(btn) {
  const rulesEl = document.getElementById('sys-alerts-rules');
  if (!rulesEl) return;
  const rows = Array.from(rulesEl.querySelectorAll('.sys-alert-rule'));
  const payload = rows.map(row => ({
    id: row.dataset.ruleId,
    enabled: !!row.querySelector('.sys-alert-enabled-cb')?.checked,
    threshold: Number(row.querySelector('.sys-alert-thr')?.value || 90),
    sustainedSec: Number(row.querySelector('.sys-alert-sus')?.value || 0),
    cooldownSec: Number(row.querySelector('.sys-alert-cd')?.value || 300),
  }));
  if (btn) setBtnBusy(btn, true);
  try {
    const r = await api('/api/system/alerts', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rules: payload }),
    });
    if (r.error) { toast(r.error, 'error'); return; }
    _sysAlertRules = Array.isArray(r.rules) ? r.rules : payload;
    _sysActiveAlerts = Array.isArray(r.activeAlerts) ? r.activeAlerts : _sysActiveAlerts;
    renderSystemAlerts();
    toast('System alert rules saved', 'success');
  } finally {
    if (btn) setBtnBusy(btn, false);
  }
}

async function refreshSystemNetwork(manual) {
  const summaryEl = document.getElementById('sys-net-summary');
  const listEl = document.getElementById('sys-net-interfaces');
  const btn = manual ? document.querySelector('[data-action="refresh-sys-network"]') : null;
  if (!summaryEl || !listEl) return;
  if (btn) setBtnBusy(btn, true);
  try {
    const r = await api('/api/system/network');
    if (!r || r.error) {
      summaryEl.textContent = (r && r.error) || 'Network telemetry unavailable';
      return;
    }
    const rawIfaces = Array.isArray(r.interfaces) ? r.interfaces : [];
    const stats = Array.isArray(r.stats) ? r.stats : [];
    const ports = Array.isArray(r.listeningPorts) ? r.listeningPorts : (Array.isArray(r.ports) ? r.ports : []);
    const dnsList = Array.isArray(r.dns) ? r.dns.filter(Boolean) : [];
    const gateway = r.gateway ? String(r.gateway).trim() : '';

    // Normalize both grouped ({ name, addresses }) and flat ({ interface, address }) responses
    const groupedMap = new Map();
    rawIfaces.forEach(item => {
      if (!item) return;
      const name = item.name || item.interface || 'iface';
      if (!groupedMap.has(name)) {
        groupedMap.set(name, {
          name,
          internal: Boolean(item.internal),
          mac: item.mac && item.mac !== '00:00:00:00:00:00' ? item.mac : '',
          rxBytes: item.rxBytes != null ? item.rxBytes : null,
          txBytes: item.txBytes != null ? item.txBytes : null,
          addresses: [],
        });
      }
      const entry = groupedMap.get(name);
      if (!entry.mac && item.mac && item.mac !== '00:00:00:00:00:00') entry.mac = item.mac;
      if (Array.isArray(item.addresses) && item.addresses.length) {
        item.addresses.forEach(a => {
          if (a && a.address && !entry.addresses.some(x => x.address === a.address)) {
            entry.addresses.push(a);
          }
        });
      } else if (item.address) {
        if (!entry.addresses.some(x => x.address === item.address)) {
          entry.addresses.push({
            family: item.family,
            address: item.address,
            cidr: item.cidr,
            netmask: item.netmask,
            internal: item.internal,
          });
        }
      }
    });
    const ifaces = Array.from(groupedMap.values());

    const parts = [
      `${ifaces.length} interface${ifaces.length === 1 ? '' : 's'}`,
    ];
    if (gateway) parts.push(`Gateway: ${gateway}`);
    if (dnsList.length) parts.push(`DNS: ${dnsList.join(', ')}`);
    parts.push(`${ports.length} listening port${ports.length === 1 ? '' : 's'}`);
    summaryEl.textContent = parts.join(' · ');

    listEl.innerHTML = '';
    ifaces.forEach(iface => {
      const st = stats.find(s => s && s.iface === iface.name);
      const rxBytes = st && st.rxBytes != null ? st.rxBytes : iface.rxBytes;
      const txBytes = st && st.txBytes != null ? st.txBytes : iface.txBytes;

      const card = document.createElement('div');
      card.style.cssText = 'padding:8px 10px;border:1px solid var(--border);border-radius:var(--radius);font-size:11px;background:var(--bg2);display:flex;flex-direction:column;gap:3px';

      const head = document.createElement('div');
      head.style.cssText = 'display:flex;align-items:center;justify-content:space-between;gap:6px';
      const title = document.createElement('span');
      title.style.cssText = 'font-weight:600;font-family:var(--font);color:var(--fg)';
      title.textContent = iface.name;
      const badge = document.createElement('span');
      badge.style.cssText = 'font-size:9.5px;padding:1px 5px;border-radius:4px;background:var(--bg3);color:' + (iface.internal ? 'var(--fg3)' : 'var(--cyan)') + ';font-family:var(--font)';
      badge.textContent = iface.internal ? 'loopback' : (iface.mac || 'net');
      head.appendChild(title);
      head.appendChild(badge);
      card.appendChild(head);

      const addrs = document.createElement('div');
      addrs.style.cssText = 'color:var(--fg2);font-family:var(--font);font-size:10px;display:flex;flex-wrap:wrap;gap:4px';
      if (iface.addresses && iface.addresses.length) {
        iface.addresses.forEach(a => {
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.style.cssText = 'background:var(--bg3);border:1px solid var(--border);border-radius:4px;padding:1px 5px;font-family:var(--font);font-size:10px;color:var(--fg2);cursor:pointer;text-align:left';
          chip.textContent = a.cidr || a.address;
          chip.title = 'Click to copy ' + a.address;
          chip.addEventListener('click', () => {
            copyCmdText(a.address);
          });
          addrs.appendChild(chip);
        });
      } else {
        addrs.textContent = 'No IP';
      }
      card.appendChild(addrs);

      if (rxBytes != null || txBytes != null) {
        const rxTx = document.createElement('div');
        rxTx.style.cssText = 'color:var(--fg3);font-family:var(--font);font-size:10px;margin-top:1px';
        rxTx.textContent = `↓ ${formatSize(rxBytes || 0)} · ↑ ${formatSize(txBytes || 0)}`;
        card.appendChild(rxTx);
      }
      listEl.appendChild(card);
    });
  } catch {
    summaryEl.textContent = 'Could not load network interfaces';
  } finally {
    if (btn) setBtnBusy(btn, false);
  }
}

function sortSysProcesses(col) {
  if (_sysProcSortCol === col) {
    _sysProcSortAsc = !_sysProcSortAsc;
  } else {
    _sysProcSortCol = col;
    _sysProcSortAsc = (col === 'cmd' || col === 'user');
  }
  updateSortCarets();
  renderSysProcessTable();
}

function updateSortCarets() {
  ['pid', 'user', 'cpu', 'mem', 'cmd'].forEach(c => {
    const el = document.getElementById('sort-' + c);
    if (!el) return;
    el.closest('th').setAttribute('aria-sort', _sysProcSortCol === c ? (_sysProcSortAsc ? 'ascending' : 'descending') : 'none');
    if (_sysProcSortCol === c) {
      el.textContent = _sysProcSortAsc ? '▲' : '▼';
    } else {
      el.textContent = '';
    }
  });
}

function filterSysProcesses() {
  renderSysProcessTable();
}

function renderSysProcessTable() {
  const tbody = document.getElementById('sys-proc-body');
  if (!tbody) return;
  tbody.innerHTML = '';
  const filterInput = document.getElementById('sys-proc-filter');
  const q = (filterInput?.value || '').trim().toLowerCase();

  let list = [..._sysProcList];
  if (q) {
    list = list.filter(p => 
      String(p.pid).includes(q) ||
      String(p.user || '').toLowerCase().includes(q) ||
      String(p.cmd || '').toLowerCase().includes(q)
    );
  }
  document.getElementById('sys-proc-count').textContent = q ? `${list.length} / ${_sysProcList.length}` : String(list.length);

  list.sort((a, b) => {
    let va = a[_sysProcSortCol];
    let vb = b[_sysProcSortCol];
    if (_sysProcSortCol === 'cpu' || _sysProcSortCol === 'mem') {
      va = parseFloat(va) || 0;
      vb = parseFloat(vb) || 0;
    } else if (_sysProcSortCol === 'pid') {
      va = parseInt(va, 10) || 0;
      vb = parseInt(vb, 10) || 0;
    } else {
      va = String(va || '').toLowerCase();
      vb = String(vb || '').toLowerCase();
    }
    if (va < vb) return _sysProcSortAsc ? -1 : 1;
    if (va > vb) return _sysProcSortAsc ? 1 : -1;
    return 0;
  });

  if (list.length === 0) {
    const tr = document.createElement('tr');
    const td = document.createElement('td');
    td.colSpan = 6;
    td.style.textAlign = 'center';
    td.style.padding = '14px';
    td.style.color = 'var(--fg3)';
    td.textContent = q ? 'No matching processes' : 'No processes reported';
    tr.appendChild(td);
    tbody.appendChild(tr);
    return;
  }

  list.forEach(p => {
    const tr = document.createElement('tr');
    const addTd = (txt, cls, style) => {
      const td = document.createElement('td');
      if (cls) td.className = cls;
      if (style) td.style.cssText = style;
      td.textContent = txt;
      tr.appendChild(td);
    };
    addTd(p.pid, 'sys-cell-mono');
    addTd(p.user, 'sys-cell-user');
    addTd(p.cpu, 'sys-cell-mono sys-cell-num');
    addTd(p.mem, 'sys-cell-mono sys-cell-num');
    addTd(p.cmd, 'sys-cell-cmd');
    tr.lastElementChild.title = String(p.cmd || '');
    tr.children[1].title = String(p.user || '');

    const killTd = document.createElement('td');
    killTd.style.textAlign = 'center';
    const killBtn = document.createElement('button');
    killBtn.className = 'btn btn-danger btn-kill-proc';
    killBtn.textContent = 'Kill';
    killBtn.setAttribute('aria-label', 'Kill process ' + p.pid);
    killBtn.title = 'Kill PID ' + p.pid;

    killBtn.onclick = async (e) => {
      e.stopPropagation();
      if (killBtn.dataset.confirming === 'true') {
        clearTimeout(_sysKillConfirmTimers[p.pid]);
        delete _sysKillConfirmTimers[p.pid];
        killBtn.textContent = '…';
        killBtn.disabled = true;
        const r = await api('/api/system/kill', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid: Number(p.pid) }) });
        if (r && r.success) {
          toast('Killed PID ' + p.pid, 'success');
          refreshSystemStats(false);
        } else {
          toast((r && r.error) || 'Kill failed', 'error');
          killBtn.disabled = false;
          killBtn.textContent = 'Kill';
          killBtn.dataset.confirming = 'false';
        }
      } else {
        killBtn.dataset.confirming = 'true';
        killBtn.textContent = 'Confirm?';
        killBtn.style.background = 'var(--red)';
        killBtn.style.color = '#fff';
        _sysKillConfirmTimers[p.pid] = setTimeout(() => {
          delete _sysKillConfirmTimers[p.pid];
          killBtn.dataset.confirming = 'false';
          killBtn.textContent = 'Kill';
          killBtn.style.background = '';
          killBtn.style.color = '';
        }, 3000);
      }
    };
    killTd.appendChild(killBtn);
    tr.appendChild(killTd);
    tbody.appendChild(tr);
  });
}

async function killProcess(pid, cmd) {
  const display = cmd ? `${pid} (${cmd.split('/').pop().slice(0,30)})` : String(pid);
  const ok = await confirmDialog({ title: 'Kill process', message: `Kill process ${display}?\n\nThis will send SIGTERM (then SIGKILL).`, okText: 'Kill', cancelText: 'Cancel', danger: true });
  if (!ok) return;
  const r = await api('/api/system/kill', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ pid: Number(pid) }) });
  if (r && r.success) { toast('Killed ' + pid, 'success'); refreshSystemStats(false); }
  else toast(r && r.error ? r.error : 'Kill failed', 'error');
}

async function exitApp() {
  if (window.webtunMobile && typeof window.webtunMobile.openHostLauncher === 'function') {
    await window.webtunMobile.openHostLauncher();
    return;
  }
  const ok = await confirmDialog({ title: 'Exit app?', message: 'This will stop the server and disconnect all sessions.', okText: 'Exit app', cancelText: 'Cancel', danger: true });
  if (!ok) return;
  // Electron: quit the whole app (window + server child process).
  if (isElectron && window.electronAPI && typeof window.electronAPI.exitApp === 'function') {
    try { await window.electronAPI.exitApp(); } catch { toast('Exit failed', 'error'); }
    return;
  }
  const btn = document.getElementById('exit-app-btn');
  setBtnBusy(btn, true);
  try {
    const r = await api('/api/system/shutdown', { method: 'POST' });
    if (r && r.success) toast('Shutting down…', 'success');
    else { toast((r && r.error) || 'Exit failed', 'error'); setBtnBusy(btn, false); }
  } catch {
    toast('Exit failed', 'error');
    setBtnBusy(btn, false);
  }
}

// ═══════════════════════════════════════════════════════
// PWA / SERVICE WORKER
// ═══════════════════════════════════════════════════════
let deferredPrompt = null;
let installBannerDismissed = false;
try { installBannerDismissed = safeStorage.getItem('wt-install-dismissed') === 'true'; } catch(e) { console.warn(e); }

window.addEventListener('beforeinstallprompt', e => {
  if (window.webtunMobile) return;
  e.preventDefault();
  deferredPrompt = e;
  setTimeout(() => {
    if (!installBannerDismissed && !window.webtunMobile) showInstallBanner(false);
  }, 3000);
});

if (!window.webtunMobile && (/iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1))) {
  setTimeout(() => {
    if (!deferredPrompt && !installBannerDismissed && !window.webtunMobile) showInstallBanner(true);
  }, 5000);
}

function showInstallBanner(isIOS) {
  const el = document.getElementById('install-banner');
  if (!el || el.style.display === 'flex') return;
  if (isIOS) {
    el.querySelector('.install-msg').textContent = 'Tap Share → Add to Home Screen';
    el.querySelector('.btn-primary').style.display = 'none';
    el.querySelector('.btn-ghost').textContent = 'Dismiss';
  }
  const mk = document.getElementById('mobile-keys');
  if (mk && window.getComputedStyle(mk).display !== 'none') {
    el.style.bottom = 'calc(var(--mobilekey-h) + env(safe-area-inset-bottom, 0px) + var(--kb-inset))';
  } else {
    el.style.bottom = 'calc(env(safe-area-inset-bottom, 0px) + var(--kb-inset))';
  }
  el.style.display = 'flex';
  document.getElementById('toast-container').classList.add('banner-visible');
}

function installPWA() {
  if (!deferredPrompt) return;
  deferredPrompt.prompt();
  deferredPrompt.userChoice.then(() => { deferredPrompt = null; });
  document.getElementById('install-banner').style.display = 'none';
  document.getElementById('toast-container').classList.remove('banner-visible');
}

function dismissInstall() {
  document.getElementById('install-banner').style.display = 'none';
  document.getElementById('toast-container').classList.remove('banner-visible');
  try { safeStorage.setItem('wt-install-dismissed', 'true'); } catch(e) { console.warn(e); }
  installBannerDismissed = true;
}

function registerSW() {
  if ('serviceWorker' in navigator) {
    navigator.serviceWorker.register('/sw.js')
      .then(reg => {
        if (reg.active && !navigator.serviceWorker.controller) {
          toast('Offline support ready', 'success');
        }
        // New worker found (e.g. after an app update): activate it in the
        // background and tell the user a reload applies it. No auto-reload —
        // this is a live terminal, a surprise refresh would interrupt work.
        reg.addEventListener('updatefound', () => {
          const nw = reg.installing;
          if (!nw) return;
          nw.addEventListener('statechange', () => {
            if (nw.state === 'installed' && navigator.serviceWorker.controller) {
              toast('Update downloaded — reload the page to apply it', 'info');
              try { reg.waiting?.postMessage('skipWaiting'); } catch {}
            }
          });
        });
      })
      .catch(err => console.warn('SW registration failed:', err));
  }
}

// ═══════════════════════════════════════════════════════
// START
// ═══════════════════════════════════════════════════════
// Wait for DOMContentLoaded: deferred scripts (public/commands.js, the CDN
// bundles) run before it, and waiting lets the whole document finish parsing
// and paint before the heavy init work starts.
function startApp() {
  init().catch(e => console.error('Init failed:', e));
}
if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', startApp, { once: true });
else startApp();

// Set version in About section (authed — call only after unlock; api() injects the token)
let serverPort = 0; // real WebTun port — location.port lies behind a tunnel (empty → 443)
let _appUpdateInfo = null;
let _appUpdateCheckPromise = null;

function webtunSelfPort() {
  return serverPort || Number(location.port) || (location.protocol === 'https:' ? 443 : 80);
}

function refitAfterUpdateBanner() {
  try {
    requestAnimationFrame(() => {
      try {
        if (typeof _tilesMode !== 'undefined' && _tilesMode && typeof fitAllTiledTerms === 'function') {
          fitAllTiledTerms();
          return;
        }
        const t = typeof getActiveTab === 'function' ? getActiveTab() : null;
        if (t && typeof fitTerm === 'function') fitTerm(t);
      } catch {}
    });
  } catch {}
}

function formatUpdateCheckedAgo(ts) {
  if (!ts || !Number.isFinite(ts)) return '';
  const diff = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (diff < 60) return 'Checked just now';
  const m = Math.floor(diff / 60);
  if (m < 60) return `Checked ${m}m ago`;
  const h = Math.floor(m / 60);
  if (h < 24) return `Checked ${h}h ago`;
  return `Checked ${Math.floor(h / 24)}d ago`;
}

function renderUpdateBanner(info) {
  const banner = document.getElementById('update-banner');
  const titleEl = document.getElementById('update-banner-title');
  const subEl = document.getElementById('update-banner-sub');
  if (!banner) return;
  const wasVisible = banner.style.display !== 'none';
  let dismissedVer = '';
  try { dismissedVer = safeStorage.getItem('wt-update-dismissed') || ''; } catch {}
  const show = !!(info && info.hasUpdate && info.latestVersion && dismissedVer !== info.latestVersion);
  if (show) {
    const isMobileApp = !!window.webtunMobile;
    if (titleEl) titleEl.textContent = isMobileApp ? `Server v${info.latestVersion} available` : `WebTun v${info.latestVersion} available`;
    if (subEl) subEl.textContent = info.currentVersion ? `Current v${info.currentVersion} · ${isMobileApp ? 'server npm package' : 'npm package'}` : (isMobileApp ? 'server npm package' : 'npm package');
    banner.style.display = 'flex';
  } else {
    banner.style.display = 'none';
  }
  if (wasVisible !== show) refitAfterUpdateBanner();
}

function renderSettingsUpdateBadge(info) {
  const btn = document.getElementById('settings-btn');
  if (!btn) return;
  const has = !!(info && info.hasUpdate && info.latestVersion);
  btn.classList.toggle('has-update', has);
  const label = has ? `Settings (Update available: v${info.latestVersion})` : 'Settings';
  btn.title = label;
  btn.setAttribute('aria-label', label);
}

function renderAboutUpdateStatus(info, opts = {}) {
  const st = document.getElementById('about-update-status');
  const detailsBtn = document.getElementById('about-update-details-btn');
  const has = !!(info && info.hasUpdate && info.latestVersion);
  if (detailsBtn) detailsBtn.style.display = has ? '' : 'none';
  if (!st) return;
  st.classList.toggle('is-update', has);
  if (has) {
    st.textContent = `Update available: v${info.latestVersion}`;
  } else if (info && info.error && opts.manual) {
    st.textContent = 'Update check failed: ' + info.error;
  } else if (info && info.checkedAt && opts.manual) {
    st.textContent = `Up to date (v${info.currentVersion || ''})`;
  } else if (info && info.checkedAt && !info.error) {
    st.textContent = 'Up to date';
  }
}

function renderUpdateModal(info) {
  const curFallback = (document.getElementById('about-version')?.textContent || '').replace(/^v/i, '');
  const cur = (info && info.currentVersion) || curFallback || '—';
  const lat = (info && info.latestVersion) || '—';
  const has = !!(info && info.hasUpdate && info.latestVersion);
  const titleEl = document.getElementById('update-modal-title');
  const subEl = document.getElementById('update-modal-subtitle');
  const curEl = document.getElementById('update-cur-ver');
  const latEl = document.getElementById('update-lat-ver');
  const cliEl = document.getElementById('update-cli-cmd');
  const npmEl = document.getElementById('update-npm-cmd');
  const npmLink = document.getElementById('update-npm-link');
  const relLink = document.getElementById('update-releases-link');
  const metaEl = document.getElementById('update-modal-meta');
  const hintEl = document.getElementById('update-modal-hint');

  const isDesktop = !!(window.electronAPI && typeof window.electronAPI.checkForUpdates === 'function');
  const isMobileApp = !!window.webtunMobile;
  const cmdsSec = document.querySelector('#update-overlay .update-cmds-section');
  if (cmdsSec) cmdsSec.style.display = isDesktop ? 'none' : '';
  if (npmLink) npmLink.style.display = isDesktop ? 'none' : '';

  if (titleEl) titleEl.textContent = has ? (isMobileApp ? 'Server Update Available' : 'Update Available') : (isMobileApp ? 'Server Version' : 'WebTun Version');
  if (subEl) {
    if (isDesktop) subEl.textContent = has ? 'A newer WebTun Desktop release is available on GitHub.' : 'WebTun Desktop auto-updates via GitHub Releases.';
    else if (isMobileApp) {
      subEl.textContent = has
        ? 'A newer WebTun server release is published on npm (update the mobile app via your app store or GitHub Releases).'
        : 'Server is up to date (mobile app updates are delivered via your app store or GitHub Releases).';
    }
    else if (has) subEl.textContent = `A newer version of WebTun is published on npm.`;
    else if (info && info.error) subEl.textContent = `Could not reach npm registry (${info.error}).`;
    else if (info && info.checkedAt) subEl.textContent = `You are running the latest published npm release.`;
    else subEl.textContent = `Checking npm registry…`;
  }
  if (curEl) curEl.textContent = cur === '—' ? '—' : `v${cur}`;
  if (latEl) latEl.textContent = lat === '—' ? '—' : `v${lat}`;
  if (cliEl) cliEl.textContent = (info && info.updateCommand) || 'webtun update';
  if (npmEl) npmEl.textContent = (info && info.npmCommand) || 'npm install -g webtun@latest';
  if (npmLink && info && info.releaseUrl) npmLink.href = info.releaseUrl;
  if (relLink && info && info.releasesUrl) relLink.href = info.releasesUrl;
  if (hintEl) {
    if (isDesktop) {
      hintEl.textContent = 'WebTun Desktop downloads updates automatically in the background and installs on quit, or grab the latest installer from Releases.';
    } else if (isMobileApp) {
      const mobileVer = window.webtunMobile.appVersion ? ` (Mobile app v${window.webtunMobile.appVersion})` : '';
      hintEl.textContent = `Run either command on the remote host machine to update the server${mobileVer}. Update the phone app separately via the App Store, Google Play, or GitHub Releases.`;
    } else {
      hintEl.textContent = has
        ? 'Run either command on the host machine, then restart WebTun to apply the new version.'
        : 'Run either command anytime on the host machine to keep your npm installation updated.';
    }
  }
  if (metaEl) {
    if (info && info.error) metaEl.textContent = `Last attempt failed: ${info.error}`;
    else metaEl.textContent = formatUpdateCheckedAgo(info && info.checkedAt);
  }
}

function handleAppUpdateStatus(info, opts = {}) {
  if (!info || typeof info !== 'object') return;
  if (!info.currentVersion && !info.latestVersion && !info.error) return;
  _appUpdateInfo = { ...(_appUpdateInfo || {}), ...info };
  renderUpdateBanner(_appUpdateInfo);
  renderSettingsUpdateBadge(_appUpdateInfo);
  renderAboutUpdateStatus(_appUpdateInfo, opts);
  const modal = document.getElementById('update-overlay');
  if (modal && modal.classList.contains('open')) renderUpdateModal(_appUpdateInfo);

  if (_appUpdateInfo.hasUpdate && _appUpdateInfo.latestVersion) {
    let toastedVer = '';
    try { toastedVer = safeStorage.getItem('wt-update-toasted') || ''; } catch {}
    if (toastedVer !== _appUpdateInfo.latestVersion) {
      try { safeStorage.setItem('wt-update-toasted', _appUpdateInfo.latestVersion); } catch {}
      const curLabel = _appUpdateInfo.currentVersion ? ` (current v${_appUpdateInfo.currentVersion})` : '';
      toast(`WebTun v${_appUpdateInfo.latestVersion} is available${curLabel}`, 'info', {
        duration: 6500,
        action: { label: 'Update', onClick: () => openUpdateModal() },
      });
    }
  }
}

async function checkAppUpdate(opts = {}) {
  const force = !!opts.force;
  const manual = !!opts.manual;
  const btn = opts.btn || null;
  if (_appUpdateCheckPromise && !force) return _appUpdateCheckPromise;
  if (btn) setBtnBusy(btn, true);
  const st = document.getElementById('about-update-status');
  if (manual && st) st.textContent = 'Checking for updates…';

  const run = (async () => {
    try {
      const r = await api(force ? '/api/update/check' : '/api/update', force ? { method: 'POST', timeout: 12000 } : { timeout: 12000 });
      if (r && (r.currentVersion || r.latestVersion || r.error)) {
        handleAppUpdateStatus(r, { manual });
      } else if (manual && st) {
        st.textContent = 'Update check unavailable.';
      }
      return r;
    } catch (e) {
      if (manual && st) st.textContent = 'Update check failed: ' + ((e && e.message) || e);
      return null;
    } finally {
      if (btn) setBtnBusy(btn, false);
      if (!force) _appUpdateCheckPromise = null;
    }
  })();

  if (!force) _appUpdateCheckPromise = run;
  return run;
}

function openUpdateModal() {
  try {
    const sp = document.getElementById('settings-panel');
    if (sp && sp.classList.contains('open') && typeof closeSettings === 'function') closeSettings();
  } catch {}
  renderUpdateModal(_appUpdateInfo);
  openOverlay('update-overlay');
  if (!_appUpdateInfo || !_appUpdateInfo.checkedAt) {
    checkAppUpdate({ force: false, manual: false });
  }
}

function dismissUpdateBanner() {
  if (_appUpdateInfo && _appUpdateInfo.latestVersion) {
    try { safeStorage.setItem('wt-update-dismissed', _appUpdateInfo.latestVersion); } catch {}
  }
  const banner = document.getElementById('update-banner');
  if (banner) banner.style.display = 'none';
  refitAfterUpdateBanner();
}

function resetAppUpdateUI() {
  _appUpdateInfo = null;
  _appUpdateCheckPromise = null;
  renderUpdateBanner(null);
  renderSettingsUpdateBadge(null);
  const detailsBtn = document.getElementById('about-update-details-btn');
  if (detailsBtn) detailsBtn.style.display = 'none';
  const st = document.getElementById('about-update-status');
  if (st) { st.textContent = ''; st.classList.remove('is-update'); }
}

async function copyUpdateText(text, btn, feedbackMsg) {
  const ok = typeof writeClipboardText === 'function' ? await writeClipboardText(text) : false;
  if (!ok) {
    toast('Copy failed — copy manually: ' + text, 'warning');
    return;
  }
  if (btn) {
    const prev = btn.textContent;
    btn.textContent = 'Copied';
    setTimeout(() => { try { btn.textContent = prev; } catch {} }, 1400);
  }
  toast(feedbackMsg || ('Copied: ' + text), 'success');
}

function copyUpdateBannerCmd(btn) {
  const cmd = (_appUpdateInfo && _appUpdateInfo.npmCommand) || 'npm install -g webtun@latest';
  return copyUpdateText(cmd, btn, `Copied "${cmd}"`);
}

function copyUpdateCliCmd(btn) {
  const cmd = (_appUpdateInfo && _appUpdateInfo.updateCommand) || 'webtun update';
  return copyUpdateText(cmd, btn, `Copied "${cmd}"`);
}

function copyUpdateNpmCmd(btn) {
  const cmd = (_appUpdateInfo && _appUpdateInfo.npmCommand) || 'npm install -g webtun@latest';
  return copyUpdateText(cmd, btn, `Copied "${cmd}"`);
}

function refreshVersion() {
  api('/api/version').then(d => {
    const el = document.getElementById('about-version');
    if (el && d && d.version) el.textContent = 'v' + d.version;
    if (d && Number.isInteger(d.port)) serverPort = d.port;
  }).catch(() => {});
  try { syncBookmarksFromServer(); } catch {}
  try { syncCmdLibFromServer(); } catch {}
  try {
    const btn = document.getElementById('about-update-btn');
    if (btn) btn.style.display = '';
  } catch {}
  try {
    if (!window.electronAPI || typeof window.electronAPI.checkForUpdates !== 'function') {
      setTimeout(() => {
        if (window._appUnlocked) checkAppUpdate({ force: false, manual: false });
      }, 250);
    }
  } catch {}
}

async function checkForElectronUpdates(btn) {
  const st = document.getElementById('about-update-status');
  if (!window.electronAPI || typeof window.electronAPI.checkForUpdates !== 'function') {
    return checkAppUpdate({ force: true, manual: true, btn });
  }
  if (btn) setBtnBusy(btn, true);
  if (st) st.textContent = 'Checking for updates…';
  try {
    const msg = await window.electronAPI.checkForUpdates();
    if (st) st.textContent = String(msg || 'Check completed.');
  } catch (e) {
    if (st) st.textContent = 'Update check failed: ' + ((e && e.message) || e);
  } finally {
    if (btn) setBtnBusy(btn, false);
  }
}

// Warn before closing if there are unsaved changes or active terminals
window.addEventListener('beforeunload', e => {
  const editorOpen = document.getElementById('editor-view').classList.contains('open');
  const editorDirty = editorOpen && !!panelState.buffer?.dirty;
  // File tabs own their buffers; parked tabs hold a crash-safety draft. The
  // panel check alone missed all of them. Buffer dirty is line-ending
  // normalized, so a just-opened CRLF file does not warn.
  let fileDirty = false;
  try {
    fileDirty = tabs.some(t => {
      if (!t || t.type !== 'file' || t.closed) return false;
      if (t.cm && t.document?.buffer) { t.document.buffer.setContent(t.cm.getValue()); return t.document.buffer.dirty; }
      try { return typeof loadDraft === 'function' && loadDraft(t.path) != null; } catch { return false; }
    });
  } catch {}
  const hasActiveSessions = tabs.some(t => t.ws && t.ws.readyState === WebSocket.OPEN);
  if (editorDirty || fileDirty || hasActiveSessions) {
    e.preventDefault();
    e.returnValue = '';
  }
});

// Declarative controls owned by this feature.
uiActions.register("click", {
  "open-system-stats": function (event) { return openSystemStats(); },
  "toggle-bookmarks": function (event) { return toggleBookmarks(); },
  "bookmark-current-dir": function (event) { return bookmarkCurrentDir(); },
  "toggle-cmd-lib": function (event) { return toggleCmdLib(); },
  "export-cmd-library": function (event) { return exportCmdLibrary(); },
  "trigger-import-cmd-lib": function (event) { return triggerImportCmdLib(); },
  "switch-cmd-tab-library": function (event) { return switchCmdTab('library'); },
  "switch-cmd-tab-history": function (event) { return switchCmdTab('history'); },
  "clear-cmd-search": function (event) { return clearCmdSearch(); },
  "export-cmd-hist": function (event) { return exportCmdHist(); },
  "confirm-clear-cmd-hist": function (event) { return confirmClearCmdHist(); },
  "save-custom-cmd-from-form": function (event) { return saveCustomCmdFromForm(); },
  "cancel-edit-custom-cmd": function (event) { return cancelEditCustomCmd(); },
  "exit-app": function (event) { return exitApp(); },
  "sort-sys-processes-pid": function (event) { return sortSysProcesses('pid'); },
  "sort-sys-processes-user": function (event) { return sortSysProcesses('user'); },
  "sort-sys-processes-cpu": function (event) { return sortSysProcesses('cpu'); },
  "sort-sys-processes-mem": function (event) { return sortSysProcesses('mem'); },
  "sort-sys-processes-cmd": function (event) { return sortSysProcesses('cmd'); },
  "refresh-system-stats": function (event) { return refreshSystemStats(true); },
  "refresh-sys-network": function (event) { return refreshSystemNetwork(true); },
  "sys-hist-range": function () { return setSysHistRange(this); },
  "refresh-sys-history": function () { return refreshSystemHistory(true); },
  "save-sys-alerts": function () { return saveSystemAlerts(this); },
  "refresh-sys-alerts": function () { return refreshSystemAlerts(true); },
  "close-system-stats": function (event) { return closeSystemStats(); },
  "dismiss-install": function (event) { return dismissInstall(); },
  "install-pwa": function (event) { return installPWA(); },
  "confirm-snippet-params": function () { return confirmSnippetParams(); },
  "close-overlay-snippet-params-overlay": function () { _snippetParamContext = null; return closeOverlay('snippet-params-overlay'); },
  "rail-snip-tab": function () { return switchRailSnipTab(this.dataset.snipTab); },
  "check-electron-updates": function () { return checkForElectronUpdates(this); },
  "open-update-modal": function () { return openUpdateModal(); },
  "copy-update-cmd": function () { return copyUpdateBannerCmd(this); },
  "dismiss-update-banner": function () { return dismissUpdateBanner(); },
  "close-overlay-update-overlay": function () { return closeOverlay('update-overlay'); },
  "copy-update-cli": function () { return copyUpdateCliCmd(this); },
  "copy-update-npm": function () { return copyUpdateNpmCmd(this); },
  "recheck-app-update": function () { return checkAppUpdate({ force: true, manual: true, btn: this }); },
});
uiActions.register("keydown", {
  "toggle-bookmarks": function (event) { if(event.key==='Enter'||event.key===' '){event.preventDefault();toggleBookmarks();}; },
  "save-custom-cmd-from-form": function (event) { if(event.key==='Enter')saveCustomCmdFromForm(); },
});
uiActions.register("change", {
  "import-cmd-lib-file": function (event) { return importCmdLibFile(event); },
  "update-hist-max": function (event) { return updateHistMax(+this.value); },
});
uiActions.register("input", {
  "on-cmd-search-input": function (event) { return onCmdSearchInput(); },
  "filter-sys-processes": function (event) { return filterSysProcesses(); },
});
