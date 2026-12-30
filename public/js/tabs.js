// WebTun frontend - tabs.js (tabs (term tabs, close, tiles, tab-bar DnD).)


// ═══════════════════════════════════════════════════════
// TAB ENHANCEMENTS: color, pin, reopen, activity, menus
// ═══════════════════════════════════════════════════════
// tab.color: '' | 'blue' | 'green' | 'amber' | 'red' | 'purple' | 'cyan'
// tab.pinned: boolean — pinned tabs group left, shrink to icons, survive
// bulk-close (others/right), and ask first on any single close.
const TAB_COLORS = ['', 'blue', 'green', 'amber', 'red', 'purple', 'cyan'];
const CLOSED_STACK_MAX = 15;
let closedTabsHistory = [];
let _tabCtxId = null;
let _tabCtxLongPress = null;

function getTabById(id) { return tabs.find(t => t.id === id); }

function applyTabMeta(tab) {
  const el = tab.el;
  if (!el) return;
  TAB_COLORS.forEach(c => { if (c) el.classList.remove('tab-color-' + c); });
  if (tab.color && TAB_COLORS.includes(tab.color) && tab.color) el.classList.add('tab-color-' + tab.color);
  el.classList.toggle('pinned', !!tab.pinned);
  el.title = tab.title + (tab.pinned ? ' (pinned)' : '');
  try {
    const pinLbl = document.getElementById('tab-ctx-pin-label');
    if (pinLbl && _tabCtxId === tab.id) pinLbl.textContent = tab.pinned ? 'Unpin Tab' : 'Pin Tab';
  } catch {}
  try { if (typeof refreshTileHeader === 'function') refreshTileHeader(tab); } catch {}
}

function setTabColor(id, color) {
  const tab = getTabById(id);
  if (!tab) return;
  tab.color = TAB_COLORS.includes(color) ? color : '';
  if (!tab.color) tab.color = '';
  applyTabMeta(tab);
  try { saveTabState(); } catch {}
}

// Pinned tabs live as a group at the left of the bar, so the persistent set
// stays together. Shared by togglePinTab (pinning) and reopenLastClosedTab
// (restoring a closed pinned tab).
function groupPinnedTab(tab) {
  const idx = tabs.findIndex(t => t.id === tab.id);
  if (idx === -1) return;
  const [moved] = tabs.splice(idx, 1);
  let at = 0;
  while (at < tabs.length && tabs[at].pinned) at++;
  tabs.splice(at, 0, moved);
  const bar = document.getElementById('tab-scroll');
  try {
    if (moved.el && moved.el.parentNode === bar) {
      const next = tabs[at + 1];
      const ref = next && next.el && next.el.parentNode === bar ? next.el : null;
      if (ref) bar.insertBefore(moved.el, ref);
      else bar.appendChild(moved.el);
    }
  } catch {}
  // Tiles grid follows wrapper DOM order, not the strip — keep both in sync
  // or a pin regroup moves the strip button while the tile stays put (B7).
  try { if (typeof syncTileWrapperOrder === 'function') syncTileWrapperOrder(); } catch {}
}

function togglePinTab(id) {
  const tab = getTabById(id);
  if (!tab) return;
  tab.pinned = !tab.pinned;
  // Pin to the left: a newly pinned tab moves ahead of unpinned ones.
  // Unpinning keeps the position.
  if (tab.pinned) groupPinnedTab(tab);
  applyTabMeta(tab);
  try { saveTabState(); } catch {}
  try { toast(tab.pinned ? 'Tab pinned — closing it will ask first' : 'Tab unpinned', 'info'); } catch {}
}

// Snapshot a tab for the reopen stack. Terminal sessions are killed on close
// (DELETE /api/sessions), so a reopen is always a fresh shell in the same cwd —
// scrollback cannot be restored. Preview/file tabs restore port/path.
function snapshotTabForReopen(tab) {
  if (!tab) return null;
  const snap = { type: tab.type || 'term', title: tab.title, color: tab.color || '', pinned: !!tab.pinned, cwd: tab.cwd || null };
  if (tab.type === 'preview') { snap.port = tab.port; snap.path = tab.previewPath || '/'; }
  else if (tab.type === 'file') { snap.path = tab.path; if (!snap.path) return null; }
  return snap;
}

function pushClosedTab(tab) {
  try {
    const snap = snapshotTabForReopen(tab);
    if (!snap) return;
    closedTabsHistory.push(snap);
    if (closedTabsHistory.length > CLOSED_STACK_MAX) closedTabsHistory.splice(0, closedTabsHistory.length - CLOSED_STACK_MAX);
  } catch {}
}

function reopenLastClosedTab() {
  const snap = closedTabsHistory.pop();
  if (!snap) { try { toast('Nothing to reopen', 'info'); } catch {} return null; }
  try {
    let tab = null;
    // A survivor for the same path was never closed: focus it untouched
    // instead of recoloring/regrouping a tab the user kept.
    if (snap.type === 'file' && snap.path && typeof findFileTab === 'function') {
      const survivor = findFileTab(snap.path);
      if (survivor) { activateTab(survivor.id); return survivor; }
    }
    if (snap.type === 'preview' && snap.port) {
      tab = newPreviewTab(snap.port, snap.path || '/');
    } else if (snap.type === 'file' && snap.path) {
      tab = (typeof openFileAsTab === 'function') ? openFileAsTab(snap.path) : newFileTab(snap.path);
    } else {
      tab = newTab(snap.title, undefined, snap.cwd || undefined);
    }
    if (tab && snap.color) setTabColor(tab.id, snap.color);
    // A reopened pinned tab comes back pinned and regrouped left, so the
    // protection the user asked for survives an accidental close.
    if (tab && snap.pinned) {
      if (!tab.pinned) { tab.pinned = true; try { applyTabMeta(tab); } catch {} }
      groupPinnedTab(tab);
      try { saveTabState(); } catch {}
    }
    return tab;
  } catch (e) { console.warn('reopenLastClosedTab failed:', e); return null; }
}

function duplicateTab(id) {
  const tab = getTabById(id == null ? activeTabId : id);
  if (!tab) { try { toast('No active tab to duplicate', 'error'); } catch {} return null; }
  try {
    if (tab.type === 'preview') {
      const t = newPreviewTab(tab.port, tab.previewPath || '/');
      if (t && tab.color) setTabColor(t.id, tab.color);
      return t;
    }
    if (tab.type === 'file') {
      try { toast('File tabs open one path once — focusing the existing tab instead', 'info'); } catch {}
      activateTab(tab.id);
      return tab;
    }
    const t = newTab(tab.title, undefined, tab.cwd || currentPath);
    if (t && tab.color) setTabColor(t.id, tab.color);
    return t;
  } catch (e) { console.warn('duplicateTab failed:', e); return null; }
}

function triggerTabRename(id) {
  const tab = getTabById(id == null ? activeTabId : id);
  if (!tab?.el) return;
  // Prefer the direct starter when available (no synthetic event bubbling).
  try {
    if (typeof tab._startRename === 'function') { tab._startRename(); return; }
  } catch {}
  const span = tab.el.querySelector('.tab-title');
  if (!span) return;
  try { span.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true })); } catch {}
  // Fallback when the rename wiring is missing: focus the span.
  setTimeout(() => { try { if (!document.getElementById('tab-rename-input')) span.focus?.(); } catch {} }, 50);
}

// TR-07: dedicated rename entry point for the terminal context menu (and
// anywhere else) — scrolls the tab into view first so the inline editor
// never opens on a tab scrolled off-screen or hidden in Tile View, then
// starts editing directly instead of dispatching a synthetic dblclick.
function promptTabRename(tabOrId) {
  const tab = (tabOrId && typeof tabOrId === 'object' && tabOrId.el)
    ? tabOrId
    : getTabById(tabOrId == null ? activeTabId : tabOrId);
  if (!tab?.el) return;
  try { tab.el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' }); } catch {}
  const start = () => {
    try {
      if (typeof tab._startRename === 'function') tab._startRename();
      else triggerTabRename(tab.id);
    } catch {}
  };
  // Let the smooth scroll bring the tab into view before opening the editor.
  setTimeout(start, 60);
}

// Background activity / bell / exited badges. Activity + bell clear the moment
// the user visits the tab; exited persists until reconnect/restart.
function notifyTabOutput(tab) {
  try {
    if (!tab || tab.closed || tab.id === activeTabId) return;
    if (tab.type !== 'term') return;
    if (tab._hasActivity) return;
    tab._hasActivity = true;
    tab.el?.classList.add('has-activity');
    if (typeof refreshTileHeader === 'function') refreshTileHeader(tab);
  } catch {}
}
function notifyTabBell(tab) {
  try {
    if (!tab || tab.closed) return;
    tab._hasActivity = false;
    if (tab.id !== activeTabId) { tab.el?.classList.add('has-bell'); tab.el?.classList.remove('has-activity'); }
    if (typeof refreshTileHeader === 'function') refreshTileHeader(tab);
  } catch {}
}
function notifyTabExited(tab) {
  try {
    if (!tab || tab.closed) return;
    tab._hasActivity = false;
    tab.el?.classList.add('is-exited');
    tab.el?.classList.remove('has-activity');
    if (typeof refreshTileHeader === 'function') refreshTileHeader(tab);
    if (tab.id !== activeTabId || document.hidden) {
      const name = tab.customTitle || tab.title || ('Tab ' + tab.id);
      if (typeof toast === 'function') toast(`Terminal process exited (${name})`, 'info');
    }
  } catch {}
}
function clearTabExited(tab) {
  try { tab?.el?.classList.remove('is-exited'); } catch {}
  try { if (typeof refreshTileHeader === 'function' && tab) refreshTileHeader(tab); } catch {}
}
function clearTabBadges(tab) {
  try {
    if (tab) tab._hasActivity = false;
    tab?.el?.classList.remove('has-activity', 'has-bell');
  } catch {}
  try { if (typeof refreshTileHeader === 'function' && tab) refreshTileHeader(tab); } catch {}
}

function clearTabBuffer(id) {
  const tab = getTabById(id == null ? activeTabId : id);
  if (!tab) return;
  if (tab.type === 'term' && tab.term) { try { tab.term.clear(); toast('Terminal cleared', 'success'); } catch {} return; }
  if (tab.type === 'preview') { try { previewReload(tab); } catch {} return; }
  try { toast('Nothing to clear on this tab', 'info'); } catch {}
}

function restartTabSession(id) {
  const tab = getTabById(id == null ? activeTabId : id);
  if (!tab) return;
  try {
    if (tab.type === 'preview') { previewReload(tab); toast('Preview reloaded', 'success'); return; }
    if (tab.type === 'file') {
      if (tab.viewer === 'text' && tab.cm) { reloadTabFile(tab); return; }
      if (tab.viewer === 'image') {
        try { if (tab.imgUrl) URL.revokeObjectURL(tab.imgUrl); } catch {}
        tab.imgUrl = null;
        if (tab.bodyEl) delete tab.bodyEl.dataset.mounted;
        mountImageIntoTab(tab);
        return;
      }
      mountFileTab(tab);
      return;
    }
    // Terminal: fresh server session in the same cwd, badges reset.
    clearTabExited(tab); clearTabBadges(tab);
    try { cleanupWebSocket(tab); } catch {}
    clearTimeout(tab.reconnectTimer);
    tab.sessionId = (typeof uuid === 'function') ? uuid() : String(Date.now());
    try { tab.term?.clear(); } catch {}
    try { tab.term?.writeln('\x1b[33m[Restarting session…]\x1b[0m'); } catch {}
    terminalRetryPolicy(tab).reset();
    connectWebSocket(tab, false);
    toast('Session restarting…', 'info');
  } catch (e) { console.warn('restartTabSession failed:', e); }
}

let _bulkClosing = false;
async function bulkCloseTabs(targetIds, label) {
  if (_bulkClosing) { try { toast('A bulk close is already running', 'info'); } catch {} return; }
  _bulkClosing = true;
  try {
  const targets = (targetIds || []).map(getTabById).filter(t => t && !t.closed);
  if (!targets.length) { try { toast('Nothing to close', 'info'); } catch {} return; }
  // Pinned tabs are never bulk-closed.
  const closable = targets.filter(t => !t.pinned);
  const skipped = targets.length - closable.length;
  if (!closable.length) { try { toast('Pinned tabs are protected — unpin first', 'warning'); } catch {} return; }
  // One confirm for the whole batch (per-tab prompts would spam N dialogs).
  // Parked tabs (restored, never mounted) have cm == null — check their
  // crash-safety draft instead of calling them clean.
  const dirtyFile = closable.some(t => {
    if (t.type !== 'file') return false;
    if (t.cm && t.document?.buffer) { t.document.buffer.setContent(t.cm.getValue()); return t.document.buffer.dirty; }
    try { return typeof loadDraft === 'function' && loadDraft(t.path) != null; } catch { return false; }
  });
  if (dirtyFile) {
    const ok = await confirmDialog({ title: 'Discard changes?', message: `Close ${closable.length} tabs? Unsaved file edits will be lost.`, okText: 'Discard', cancelText: 'Cancel', danger: true });
    if (!ok) return;
  } else if (settings.confirmclose) {
    const ok = await confirmDialog({ title: 'Close ' + (label || 'tabs'), message: `Close ${closable.length} tab${closable.length === 1 ? '' : 's'}?${skipped ? ` (${skipped} pinned skipped)` : ''}`, okText: 'Close', cancelText: 'Cancel' });
    if (!ok) return;
  }
  const fakeEv = { stopPropagation() {} };
  for (const t of closable) {
    if (!t || t.closed) continue; // re-check: an overlapping run may have closed it
    try { await closeTab(fakeEv, t.id, { force: true }); } catch (e) { console.warn('bulk close failed:', e); }
    // force:true skips closeTab's discard purge: the batch confirm above was
    // the explicit discard, so drop the draft or it resurrects on next open.
    try { if (t.type === 'file' && t.path && typeof removeDraft === 'function') removeDraft(t.path); } catch {}
  }
  if (skipped) { try { toast(`Skipped ${skipped} pinned tab${skipped === 1 ? '' : 's'}`, 'info'); } catch {} }
  } finally { _bulkClosing = false; }
}

function closeOtherTabs(id) {
  const keep = id == null ? activeTabId : id;
  bulkCloseTabs(tabs.filter(t => t.id !== keep).map(t => t.id), 'other tabs');
}

function closeTabsToRight(id) {
  const ref = id == null ? activeTabId : id;
  const idx = tabs.findIndex(t => t.id === ref);
  if (idx === -1) return;
  bulkCloseTabs(tabs.slice(idx + 1).map(t => t.id), 'tabs to the right');
}

// ── Tab overflow (scroll arrows + count) ────────────────────────────────
function updateTabOverflow() {
  try {
    const scroll = document.getElementById('tab-scroll');
    const left = document.getElementById('tab-scroll-left');
    const right = document.getElementById('tab-scroll-right');
    const titleCount = document.getElementById('tab-list-title-count');
    const mnavBadge = document.getElementById('mnav-tab-badge');
    // The badge hides itself when empty, so no display juggling is needed.
    if (mnavBadge) mnavBadge.textContent = tabs.length > 0 ? String(tabs.length) : '';
    if (titleCount) titleCount.textContent = String(tabs.length);
    if (!scroll) return;
    const overflow = scroll.scrollWidth > scroll.clientWidth + 2;
    const maxScroll = scroll.scrollWidth - scroll.clientWidth;
    scroll.classList.toggle('can-scroll-right', overflow && scroll.scrollLeft < maxScroll - 2);
    if (left) left.style.display = (overflow && scroll.scrollLeft > 2) ? 'flex' : 'none';
    if (right) right.style.display = (overflow && scroll.scrollLeft < maxScroll - 2) ? 'flex' : 'none';
  } catch {}
}

function scrollTabBar(dir) {
  try {
    const scroll = document.getElementById('tab-scroll');
    if (!scroll) return;
    scroll.scrollBy({ left: dir * Math.max(160, Math.floor(scroll.clientWidth * 0.6)), behavior: 'smooth' });
    setTimeout(updateTabOverflow, 250);
  } catch {}
}

function scrollActiveTabIntoView() {
  try {
    const tab = getTabById(activeTabId);
    tab?.el?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  } catch {}
  setTimeout(() => {
    try {
      const scroll = document.getElementById('tab-scroll');
      if (!scroll) { updateTabOverflow(); return; }
      // Appearing/disappearing overflow arrows change #tab-scroll's width. On
      // mobile, @container sizing scales every .tab from that width, shifting
      // the active tab's offset after the first reveal — re-reveal until stable.
      for (let i = 0; i < 3; i++) {
        const prevW = scroll.clientWidth;
        const current = getTabById(activeTabId);
        current?.el?.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'instant' });
        updateTabOverflow();
        if (scroll.clientWidth === prevW) break;
      }
    } catch {}
  }, 60);
}

// ── Tab quick-switcher (overflow menu) ──────────────────────────────────
function toggleTabListMenu(e) {
  try {
    if (e) { e.preventDefault(); e.stopPropagation(); }
    const menu = document.getElementById('tab-list-menu');
    if (!menu) return;
    if (menu.style.display === 'flex' || menu.style.display === 'block') { hideTabMenus(); return; }
    hideTabMenus();
    renderTabListMenu('');
    const isMobile = window.innerWidth <= 768;
    if (isMobile) {
      if (typeof triggerHaptic === 'function') triggerHaptic('light');
      const backdrop = document.getElementById('drawer-backdrop');
      if (backdrop) backdrop.classList.add('active');
      document.getElementById('mnav-tabs')?.classList.add('active');
      menu.style.left = '';
      menu.style.right = '';
      menu.style.top = '';
      menu.style.bottom = '';
      menu.style.minWidth = '';
      menu.style.maxWidth = '';
      menu.style.display = 'flex';
    } else {
      menu.style.display = 'flex';
      const mw = Math.min(320, window.innerWidth - 16);
      menu.style.minWidth = mw + 'px';
      menu.style.maxWidth = mw + 'px';
      let left = Math.max(8, window.innerWidth - mw - 16);
      menu.style.left = left + 'px';
      menu.style.top = '44px';
    }
    document.getElementById('tab-list-btn')?.setAttribute('aria-expanded', 'true');
    document.getElementById('mnav-tabs')?.setAttribute('aria-expanded', 'true');
    const search = document.getElementById('tab-list-search');
    if (search) {
      search.value = '';
      search.oninput = () => renderTabListMenu(search.value);
      if (!isMobile) setTimeout(() => { try { search.focus(); } catch {} }, 40);
    }
  } catch (e) { console.warn('toggleTabListMenu failed:', e); }
}

function renderTabListMenu(filter) {
  try {
    const box = document.getElementById('tab-list-items');
    const titleCount = document.getElementById('tab-list-title-count');
    if (titleCount) titleCount.textContent = String(tabs.length);
    if (!box) return;
    box.innerHTML = '';
    const q = String(filter || '').trim().toLowerCase();
    tabs.forEach((t, i) => {
      if (q && !(t.title || '').toLowerCase().includes(q) && !(t.path || '').toLowerCase().includes(q)) return;
      const row = document.createElement('div');
      row.className = 'tab-list-row' + (t.id === activeTabId ? ' active' : '');
      row.setAttribute('role', 'menuitem');
      row.tabIndex = 0;
      const num = document.createElement('span');
      num.className = 'tab-list-num';
      num.textContent = i < 9 ? String(i + 1) : '•';
      const dot = document.createElement('span');
      dot.className = 'tab-list-dot' + (t.color ? ' sw-' + t.color : '');
      const name = document.createElement('span');
      name.className = 'tab-list-name';
      name.textContent = (t.pinned ? '📌 ' : '') + t.title;
      name.title = t.type === 'file' ? t.path : t.title;
      const kind = document.createElement('span');
      kind.className = 'tab-list-kind';
      kind.textContent = t.type === 'preview' ? 'preview' : t.type === 'file' ? 'file' : 'term';
      const close = document.createElement('button');
      close.className = 'tab-list-close';
      close.setAttribute('aria-label', 'Close ' + t.title);
      close.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
      close.addEventListener('click', ev => { ev.stopPropagation(); hideTabMenus(); closeTab({ stopPropagation() {} }, t.id); });
      row.append(num, dot, name, kind, close);
      row.addEventListener('click', () => { hideTabMenus(); activateTab(t.id); });
      row.addEventListener('keydown', ev => {
        if (ev.key === 'Enter' || ev.key === ' ') { ev.preventDefault(); hideTabMenus(); activateTab(t.id); }
      });
      box.appendChild(row);
    });
    if (!box.children.length) {
      const empty = document.createElement('div');
      empty.className = 'tab-list-empty';
      empty.textContent = 'No tabs match';
      box.appendChild(empty);
    }
  } catch (e) { console.warn('renderTabListMenu failed:', e); }
}

// ── Context menus ───────────────────────────────────────────────────────
function positionMenu(menu, x, y) {
  menu.style.display = 'block';
  const mw = menu.offsetWidth, mh = menu.offsetHeight;
  const vw = window.innerWidth, vh = window.innerHeight;
  let left = x, top = y;
  if (left + mw > vw) left = Math.max(0, x - mw);
  if (top + mh > vh) top = Math.max(0, y - mh);
  menu.style.left = Math.max(0, Math.min(left, vw - mw)) + 'px';
  menu.style.top = Math.max(0, Math.min(top, vh - mh)) + 'px';
}

function hideTabMenus() {
  try { if (typeof closeTileMenu === 'function') closeTileMenu(); } catch {}
  try { document.getElementById('tab-ctx-menu').style.display = 'none'; } catch {}
  try { document.getElementById('new-tab-menu').style.display = 'none'; } catch {}
  try {
    const m = document.getElementById('tab-list-menu');
    if (m) m.style.display = 'none';
    document.getElementById('tab-list-btn')?.setAttribute('aria-expanded', 'false');
    document.getElementById('mnav-tabs')?.setAttribute('aria-expanded', 'false');
  } catch {}
  try { document.getElementById('tab-ctx-color-wrap')?.classList.remove('open'); } catch {}
  if (window.innerWidth <= 768) {
    const backdrop = document.getElementById('drawer-backdrop');
    if (backdrop && !document.getElementById('sidebar')?.classList.contains('mobile-open') && !document.getElementById('settings-panel')?.classList.contains('open')) {
      backdrop.classList.remove('active');
    }
    document.getElementById('mnav-tabs')?.classList.remove('active');
  }
  _tabCtxId = null;
}

function openTabContextMenu(e, id) {
  const tab = getTabById(id);
  if (!tab) return;
  e.preventDefault();
  e.stopPropagation();
  try { if (typeof hideAllCtxMenus === 'function') hideAllCtxMenus(); } catch {}
  try { document.getElementById('ctx-menu')?.classList.remove('open'); } catch {}
  try { hideTermCtxMenu(); } catch {}
  hideTabMenus();
  _tabCtxId = id;
  applyTabMeta(tab);
  const menu = document.getElementById('tab-ctx-menu');
  if (!menu) return;
  // Per-type affordances: Clear/Restart always available, Duplicate is a no-op
  // for file tabs (one path = one tab) and says so on click.
  const dup = document.getElementById('tab-ctx-duplicate');
  if (dup) dup.style.opacity = tab.type === 'file' ? '0.55' : '';
  const clear = document.getElementById('tab-ctx-clear');
  if (clear) clear.style.opacity = tab.type === 'file' && !(tab.cm) ? '0.55' : '';
  // Mark the active color.
  try {
    menu.querySelectorAll('#tab-ctx-colors .ctx-item').forEach(el => {
      el.classList.toggle('ctx-current', (el.dataset.tabColor || '') === (tab.color || ''));
    });
  } catch {}
  positionMenu(menu, e.clientX, e.clientY);
  try { menu.querySelector('.ctx-item')?.focus(); } catch {}
}

function openNewTabMenu(e) {
  e.preventDefault();
  e.stopPropagation();
  try { if (typeof hideAllCtxMenus === 'function') hideAllCtxMenus(); } catch {}
  try { document.getElementById('ctx-menu')?.classList.remove('open'); } catch {}
  try { hideTermCtxMenu(); } catch {}
  hideTabMenus();
  const menu = document.getElementById('new-tab-menu');
  if (!menu) return;
  const x = e.clientX || (window.innerWidth - 220);
  const y = e.clientY || 40;
  positionMenu(menu, x, y);
  try { menu.querySelector('.ctx-item')?.focus(); } catch {}
}

function setupTabCtxMenuItems() {
  if (window._tabCtxWired) return;
  window._tabCtxWired = true;
  const on = (id, fn) => { try { document.getElementById(id)?.addEventListener('click', ev => { ev.stopPropagation(); fn(ev); }); } catch {} };
  on('tab-ctx-rename', () => { const id = _tabCtxId; hideTabMenus(); triggerTabRename(id); });
  on('tab-ctx-duplicate', () => { const id = _tabCtxId; hideTabMenus(); duplicateTab(id); });
  on('tab-ctx-pin', () => { const id = _tabCtxId; hideTabMenus(); togglePinTab(id); });
  on('tab-ctx-clear', () => { const id = _tabCtxId; hideTabMenus(); clearTabBuffer(id); });
  on('tab-ctx-restart', () => { const id = _tabCtxId; hideTabMenus(); restartTabSession(id); });
  on('tab-ctx-close', () => { const id = _tabCtxId; hideTabMenus(); if (id != null) closeTab({ stopPropagation() {} }, id); });
  on('tab-ctx-close-others', () => { const id = _tabCtxId; hideTabMenus(); closeOtherTabs(id); });
  on('tab-ctx-close-right', () => { const id = _tabCtxId; hideTabMenus(); closeTabsToRight(id); });
  try {
    document.querySelectorAll('#tab-ctx-colors .ctx-item').forEach(el => {
      el.addEventListener('click', ev => { ev.stopPropagation(); const id = _tabCtxId; const c = el.dataset.tabColor || ''; hideTabMenus(); setTabColor(id, c); });
    });
    document.querySelector('#tab-ctx-color-wrap > .ctx-item')?.addEventListener('click', e => {
      e.stopPropagation();
      document.getElementById('tab-ctx-color-wrap')?.classList.toggle('open');
    });
  } catch {}
  on('newtab-term', () => { hideTabMenus(); newTab(); });
  on('newtab-sessions', () => { hideTabMenus(); openTerminalSessionsModal(); });
  on('newtab-duplicate', () => { hideTabMenus(); duplicateTab(activeTabId); });
  on('newtab-preview', () => { hideTabMenus(); newPreviewPrompt(); });
  on('newtab-tiles', () => { hideTabMenus(); toggleTiles(); });
  // Dismiss on outside click / resize.
  document.addEventListener('click', e => {
    try {
      // Delegated actions and this listener both run on document, so stopping
      // propagation in the opener does not prevent this listener from running.
      if (!e.target.closest('#tab-ctx-menu,#new-tab-menu,#tab-list-menu,#tab-list-btn,#mnav-tabs')) hideTabMenus();
    } catch {}
  });
  window.addEventListener('resize', () => { hideTabMenus(); updateTabOverflow(); });
  // Keyboard nav inside the tab menus (mirrors setupCtxMenuKeyboard).
  ['tab-ctx-menu', 'new-tab-menu'].forEach(mid => {
    const menu = document.getElementById(mid);
    if (!menu) return;
    menu.querySelectorAll('.ctx-item').forEach(el => { if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '-1'); });
    menu.addEventListener('keydown', e => {
      const items = [...menu.querySelectorAll('.ctx-item')].filter(el => {
        const sub = el.closest('.ctx-submenu-items');
        if (sub && !sub.parentElement.classList.contains('open')) return false;
        return el.offsetParent !== null;
      });
      if (!items.length) return;
      let idx = items.indexOf(document.activeElement);
      if (e.key === 'Escape') { e.preventDefault(); hideTabMenus(); return; }
      if (e.key === 'ArrowDown') idx = (idx + 1) % items.length;
      else if (e.key === 'ArrowUp') idx = (idx - 1 + items.length) % items.length;
      else if (e.key === 'Home') idx = 0;
      else if (e.key === 'End') idx = items.length - 1;
      else if (e.key === 'Enter' || e.key === ' ') {
        if (document.activeElement?.classList.contains('ctx-item')) { e.preventDefault(); document.activeElement.click(); }
        return;
      } else return;
      e.preventDefault();
      items[idx]?.focus();
    });
  });
  try {
    document.getElementById('tab-list-search')?.addEventListener('input', e => renderTabListMenu(e.target.value));
    document.getElementById('tab-list-search')?.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.stopPropagation(); hideTabMenus(); }
      if (e.key === 'Enter') {
        e.preventDefault();
        const first = document.querySelector('#tab-list-items .tab-list-row');
        if (first) { hideTabMenus(); first.click(); }
      }
      if (e.key === 'ArrowDown') { e.preventDefault(); document.querySelector('#tab-list-items .tab-list-row')?.focus(); }
    });
  } catch {}
}

function setupTabEnhancements() {
  setupTabCtxMenuItems();
  try {
    const scroll = document.getElementById('tab-scroll');
    scroll?.addEventListener('scroll', () => requestAnimationFrame(updateTabOverflow), { passive: true });
    window.addEventListener('resize', () => requestAnimationFrame(() => {
      try { updateTabOverflow(); } catch {}
      // Crossing the narrow breakpoint must re-assert the 1-column rule.
      try { if (typeof applyTilesColumns === 'function') applyTilesColumns(); } catch {}
    }));
    // Right-click or touch long-press the + button or empty tab-bar gutter for the new-tab menu.
    const newTabBtn = document.getElementById('new-tab-btn');
    if (newTabBtn) {
      newTabBtn.addEventListener('contextmenu', e => openNewTabMenu(e));
      let _newTabLongPress = null;
      newTabBtn.addEventListener('touchstart', e => {
        const t = e.touches[0];
        _newTabLongPress = setTimeout(() => {
          try {
            if (typeof triggerHaptic === 'function') triggerHaptic('medium');
            openNewTabMenu({ preventDefault() {}, stopPropagation() {}, clientX: t.clientX, clientY: t.clientY });
          } catch {}
        }, 500);
      }, { passive: true });
      ['touchend', 'touchcancel', 'touchmove'].forEach(ev => newTabBtn.addEventListener(ev, () => clearTimeout(_newTabLongPress), { passive: true }));
    }
    document.getElementById('tab-bar')?.addEventListener('contextmenu', e => {
      if (e.target.closest('.tab') || e.target.closest('#tab-ctx-menu') || e.target.closest('#new-tab-menu') || e.target.closest('#tab-list-menu')) return;
      openNewTabMenu(e);
    });
    // Long-press a tab on touch opens the menu (title long-press still renames:
    // the rename input existing aborts the menu).
    // (Per-tab touch wiring lives in createTabButton.)
  } catch {}
  try { setupTilesShortcuts(); } catch {}
  try { injectTilesColsMenu(); } catch {}
  updateTabOverflow();
}

// Enhancement: Alt+G toggles Tile View (shown on the More menu item via title),
// Esc restores a zoomed tile. Guarded so typing in inputs is unaffected.
function setupTilesShortcuts() {
  if (window._tilesShortcutsWired) return;
  window._tilesShortcutsWired = true;
  try {
    document.querySelectorAll('[data-more-item="tiles"]').forEach(el => {
      try { el.title = 'Tiles Mode (Alt+G)'; } catch {}
    });
  } catch {}
  document.addEventListener('keydown', e => {
    try {
      const tag = (e.target && e.target.tagName) || '';
      const typing = /^(INPUT|TEXTAREA|SELECT)$/.test(tag) || (e.target && e.target.isContentEditable);
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && (e.key === 'g' || e.key === 'G')) {
        if (typing) return;
        e.preventDefault();
        toggleTiles();
        return;
      }
      if (e.key === 'Escape' && !typing) {
        const termWrap = document.getElementById('terminals');
        if (termWrap && termWrap.classList.contains('has-tile-zoom')) {
          e.preventDefault();
          clearTileZoom();
          try { persistTilesState(); } catch {}
          setTimeout(() => { try { refitTiles(); } catch {} }, 50);
        }
      }
    } catch {}
  });
}

// Enhancement: column picker row injected into the More menu (no index.html
// change needed). Cycles Auto / 1 / 2 / 3 / 4.
function injectTilesColsMenu() {
  try {
    const menu = document.getElementById('more-menu');
    if (!menu || document.getElementById('tiles-cols-row')) return;
    const btn = document.createElement('button');
    btn.className = 'mm-item';
    btn.id = 'tiles-cols-row';
    btn.type = 'button';
    btn.setAttribute('role', 'menuitem');
    const label = document.createElement('span');
    label.setAttribute('data-tiles-cols-label', '');
    label.textContent = 'Columns: ' + (tilesCols ? tilesCols : 'Auto');
    btn.appendChild(label);
    btn.addEventListener('click', e => {
      e.stopPropagation();
      cycleTilesColumns();
    });
    const tilesItem = menu.querySelector('[data-more-item="tiles"]');
    if (tilesItem && tilesItem.nextSibling) menu.insertBefore(btn, tilesItem.nextSibling);
    else menu.appendChild(btn);
  } catch {}
}

// G10: restore persisted Tile View after the tab-restore block in core.js
// finishes recreating wrappers (poll briefly — restores are staggered ~100ms).
function restoreTilesState() {
  try {
    const raw = safeStorage.getItem('wt-tiles-mode');
    if (!raw) return;
    const saved = JSON.parse(raw);
    if (!saved || !saved.on) return;
    if (typeof saved.cols === 'number' && saved.cols >= 0 && saved.cols <= 4) tilesCols = saved.cols;
    let tries = 0;
    const attempt = () => {
      tries++;
      try {
        if (!tabs.length || !tabs.some(t => t.wrapper)) {
          if (tries < 40) setTimeout(attempt, 150);
          return;
        }
        toggleTiles(true);
        if (saved.zoomId != null) {
          const ztab = tabs.find(t => String(t.id) === String(saved.zoomId));
          if (ztab && ztab.wrapper) {
            ztab.wrapper.classList.add('tile-zoomed');
            document.getElementById('terminals')?.classList.add('has-tile-zoom');
            try { refreshTileHeader(ztab); } catch {}
          }
        }
      } catch (e) { console.warn('restoreTilesState failed:', e); }
    };
    setTimeout(attempt, 600);
  } catch {}
}


// ═══════════════════════════════════════════════════════
// TERMINAL TABS
// ═══════════════════════════════════════════════════════
function nextTermNumber() {
  const used = new Set(tabs.map(t => {
    const m = t.title.match(/^Term (\d+)$/);
    return m ? parseInt(m[1]) : 0;
  }));
  let n = 1;
  while (used.has(n)) n++;
  return n;
}

const TAB_DND_TYPE = 'application/x-webtun-tab';
function tabDndId(dt) {
  // Typed payload only: a bare OS text drop containing digits must never
  // reorder tabs.
  try {
    if (dt.types && Array.prototype.indexOf.call(dt.types, TAB_DND_TYPE) !== -1) {
      const v = parseInt(dt.getData(TAB_DND_TYPE), 10);
      if (!isNaN(v)) return v;
    }
  } catch {}
  return NaN;
}
function setupTabDragDrop(tabEl, id) {
  tabEl.addEventListener('dragstart', e => {
    e.dataTransfer.effectAllowed = 'move';
    try { e.dataTransfer.setData(TAB_DND_TYPE, String(id)); } catch {}
    e.dataTransfer.setData('text/plain', 'webtun-tab:' + id);
    tabEl.classList.add('dragging');
  });
  tabEl.addEventListener('dragenter', e => { e.preventDefault(); tabEl.classList.add('drag-over'); });
  tabEl.addEventListener('dragleave', () => { tabEl.classList.remove('drag-over'); });
  tabEl.addEventListener('dragover', e => {
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
  });
  const finishDrop = (fromId, after) => {
    if (isNaN(fromId) || fromId === id) return;
    const fromIdx = tabs.findIndex(t => t.id === fromId);
    if (fromIdx === -1) return;
    const [moved] = tabs.splice(fromIdx, 1);
    let targetIdx = tabs.findIndex(t => t.id === id);
    if (after) targetIdx++;
    tabs.splice(targetIdx, 0, moved);
    const bar = document.getElementById('tab-scroll');
    if (moved.el && moved.el.parentNode === bar) {
      const ref = after ? tabEl.nextSibling : tabEl;
      bar.insertBefore(moved.el, ref);
    }
    try { if (typeof syncTileWrapperOrder === 'function') syncTileWrapperOrder(); } catch {}
    saveTabState();
    updateTabOverflow();
  };
  tabEl.addEventListener('dragover', e => {
    // Before/after affordance: dropping on the right half inserts after.
    try {
      const r = tabEl.getBoundingClientRect();
      tabEl.classList.toggle('drop-after', (e.clientX - r.left) > r.width / 2);
    } catch {}
  });
  tabEl.addEventListener('dragleave', () => { tabEl.classList.remove('drop-after'); });
  tabEl.addEventListener('drop', e => {
    e.preventDefault();
    let after = tabEl.classList.contains('drop-after');
    try {
      const r = tabEl.getBoundingClientRect();
      after = (e.clientX - r.left) > r.width / 2;
    } catch {}
    tabEl.classList.remove('drag-over');
    tabEl.classList.remove('drop-after');
    [...document.querySelectorAll('.tab-drop-placeholder')].forEach(el => el.remove());
    finishDrop(tabDndId(e.dataTransfer), after);
  });
  tabEl.addEventListener('dragend', () => {
    tabEl.classList.remove('dragging');
    tabEl.classList.remove('drag-over');
    [...document.querySelectorAll('.tab-drop-placeholder')].forEach(el => el.remove());
  });
}

function setupTabInlineRename(tabTitleSpan, tab) {
  const startRename = (span) => {
    // Guard against double-invocation (e.g. promptTabRename + dblclick racing):
    // only one rename input may exist at a time.
    try { if (document.getElementById('tab-rename-input')) return; } catch {}
    if (!span || !span.isConnected) {
      span = tab.el?.querySelector('.tab-title');
      if (!span) return;
    }
    const input = document.createElement('input');
    input.id = 'tab-rename-input';
    input.name = 'tab-rename';
    input.type = 'text';
    input.value = tab.title;
    input.style.cssText = `width:${Math.max(60, tab.title.length * 9)}px;height:22px;font-size:12px;padding:0 6px`;
    span.replaceWith(input);
    input.focus();
    input.select();
    let finished = false;
    const done = () => {
      if (finished) return;
      finished = true;
      const val = input.value.trim() || tab.title;
      tab.title = val;
      try { tab.el?.querySelector('.tab-close')?.setAttribute('aria-label', 'Close ' + val); } catch {}
      const newSpan = document.createElement('span');
      newSpan.className = 'tab-title';
      newSpan.textContent = val;
      if (input.isConnected) input.replaceWith(newSpan);
      // The replacement span is a fresh node: re-wire rename onto it, or the
      // renamed tab silently loses dblclick/long-press rename.
      try { setupTabInlineRename(newSpan, tab); } catch {}
      try { if (typeof refreshTileHeader === 'function') refreshTileHeader(tab); } catch {}
      saveTabState();
    };
    input.addEventListener('blur', done);
    input.addEventListener('keydown', ev => {
      if (ev.key === 'Enter') { ev.preventDefault(); input.blur(); }
      if (ev.key === 'Escape') { ev.preventDefault(); input.value = tab.title; input.blur(); }
    });
  };
  tabTitleSpan.addEventListener('dblclick', e => {
    e.stopPropagation();
    startRename(e.target);
  });
  let renameTimer = null;
  tabTitleSpan.addEventListener('touchstart', () => {
    renameTimer = setTimeout(() => { renameTimer = null; startRename(tabTitleSpan); }, 400);
  }, { passive: true });
  tabTitleSpan.addEventListener('touchend', () => {
    if (renameTimer) { clearTimeout(renameTimer); renameTimer = null; }
  }, { passive: true });
  tabTitleSpan.addEventListener('touchcancel', () => {
    if (renameTimer) { clearTimeout(renameTimer); renameTimer = null; }
  }, { passive: true });
  tabTitleSpan.addEventListener('touchmove', () => {
    if (renameTimer) { clearTimeout(renameTimer); renameTimer = null; }
  }, { passive: true });
  // Direct entry point for promptTabRename()/triggerTabRename() — always
  // resolves the *current* .tab-title node (the span is replaced on every
  // rename, so a captured reference would go stale).
  try {
    tab._startRename = () => {
      const cur = tab.el?.querySelector('.tab-title');
      if (cur) startRename(cur);
    };
  } catch {}
}

function setupTabSwipeGesture(tabEl, id) {
  let swipeStartX = 0, swipeStartY = 0;
  let swipeStartScroll = 0;
  let isVerticalSwipe = false;
  const reset = () => {
    tabEl.style.transform = tabEl.style.opacity = tabEl.style.background = '';
    swipeStartX = 0; swipeStartY = 0; isVerticalSwipe = false;
  };
  tabEl.addEventListener('touchstart', e => {
    if (e.touches.length !== 1) { reset(); return; }
    swipeStartX = e.touches[0].clientX;
    swipeStartY = e.touches[0].clientY;
    swipeStartScroll = tabEl.parentElement ? tabEl.parentElement.scrollLeft : 0;
    isVerticalSwipe = false;
  }, { passive: true });
  tabEl.addEventListener('touchmove', e => {
    if (e.touches.length !== 1) { reset(); return; }
    if (swipeStartX === 0) return;
    const dx = e.touches[0].clientX - swipeStartX;
    const dy = e.touches[0].clientY - swipeStartY;
    // If horizontal scroll is active or movement is predominantly horizontal, ignore swipe-to-close to allow smooth tab strip scrolling
    if (Math.abs(dx) > Math.abs(dy)) return;
    // Upward swipe gesture for tab dismissal (dy < -8)
    if (dy < -8 && Math.abs(dy) > Math.abs(dx) * 1.5) {
      isVerticalSwipe = true;
      if (e.cancelable) e.preventDefault();
      tabEl.style.transform = `translateY(${dy}px)`;
      tabEl.style.opacity = Math.max(0.3, 1 - Math.abs(dy) / 120);
      tabEl.style.background = `rgba(247,118,142,${Math.min(Math.abs(dy) / 60, 1) * 0.25})`;
    }
  }, { passive: false });
  tabEl.addEventListener('touchend', e => {
    if (swipeStartX === 0) return;
    const dy = e.changedTouches[0].clientY - swipeStartY;
    const dx = e.changedTouches[0].clientX - swipeStartX;
    tabEl.style.transform = '';
    tabEl.style.opacity = '';
    tabEl.style.background = '';
    if (isVerticalSwipe && dy < -50 && Math.abs(dy) > Math.abs(dx) * 1.5) {
      closeTab({ stopPropagation() {} }, id);
    }
    reset();
  }, { passive: true });
  tabEl.addEventListener('touchcancel', reset, { passive: true });
}

// Shells report their executable path as the terminal title
// (C:\Windows\...\powershell.exe, /usr/bin/bash). Show only the basename in
// the strip; the full title stays on the tab as a tooltip.
function displayTabTitle(title) {
  const t = String(title || '');
  if (!/[\\/]/.test(t)) return t;
  const parts = t.split(/[\\/]/).filter(Boolean);
  return parts.length ? parts[parts.length - 1] : t;
}

function createTabButton(tab) {
  const id = tab.id;
  const tabEl = document.createElement('div');
  tabEl.className = 'tab';
  tabEl.setAttribute('role', 'tab');
  tabEl.setAttribute('aria-selected', 'false');
  // Roving tabindex: only the active tab is in the tab order, so Tab reaches
  // the strip and the arrow keys move between tabs (activateTab updates this).
  tabEl.tabIndex = -1;
  tabEl.dataset.id = id;
  tabEl.draggable = true;

  const icon = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  icon.setAttribute('width', '12'); icon.setAttribute('height', '12'); icon.setAttribute('viewBox', '0 0 24 24');
  icon.setAttribute('aria-hidden', 'true'); icon.setAttribute('fill', 'none'); icon.setAttribute('stroke', 'currentColor'); icon.setAttribute('stroke-width', '2');
  if (tab.type === 'preview') {
    tabEl.classList.add('preview-tab');
    icon.innerHTML = '<circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/>';
  } else if (tab.type === 'file') {
    tabEl.classList.add('file-tab');
    icon.innerHTML = '<path d="M14 2H6a2 2 0 0 0-2 2v16a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V8z"/><polyline points="14 2 14 8 20 8"/>';
  } else {
    icon.innerHTML = '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>';
  }
  tabEl.appendChild(icon);

  const pinIco = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  pinIco.setAttribute('width', '10'); pinIco.setAttribute('height', '10'); pinIco.setAttribute('viewBox', '0 0 24 24');
  pinIco.setAttribute('fill', 'none'); pinIco.setAttribute('stroke', 'currentColor'); pinIco.setAttribute('stroke-width', '2');
  pinIco.setAttribute('class', 'tab-pin-ico');
  pinIco.setAttribute('aria-hidden', 'true');
  pinIco.innerHTML = '<path d="M19 21l-7-5-7 5V5a2 2 0 0 1 2-2h10a2 2 0 0 1 2 2z"/>';
  tabEl.appendChild(pinIco);

  const titleSpan = document.createElement('span');
  titleSpan.className = 'tab-title';
  titleSpan.textContent = (tab.type || 'term') === 'term' ? displayTabTitle(tab.title) : tab.title;
  if (titleSpan.textContent !== tab.title) tabEl.title = tab.title;
  tabEl.appendChild(titleSpan);

  const closeBtn = document.createElement('button');
  closeBtn.className = 'tab-close';
  closeBtn.setAttribute('aria-label', 'Close ' + tab.title);
  closeBtn.title = 'Close ' + tab.title;
  closeBtn.onclick = e => closeTab(e, id);
  const closeSvg = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  closeSvg.setAttribute('aria-hidden', 'true');
  closeSvg.setAttribute('width', '10'); closeSvg.setAttribute('height', '10'); closeSvg.setAttribute('viewBox', '0 0 24 24');
  closeSvg.setAttribute('fill', 'none'); closeSvg.setAttribute('stroke', 'currentColor'); closeSvg.setAttribute('stroke-width', '2.5');
  closeSvg.innerHTML = '<line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/>';
  closeBtn.appendChild(closeSvg);
  tabEl.appendChild(closeBtn);

  tabEl.addEventListener('click', e => { if (!e.target.closest('.tab-close')) { unpinLaunchpad(); activateTab(id); } });

  // Right-click → tab menu; middle-click → close (both desktop conventions).
  tabEl.addEventListener('contextmenu', e => openTabContextMenu(e, id));
  tabEl.addEventListener('auxclick', e => {
    if (e.button === 1) { e.preventDefault(); e.stopPropagation(); closeTab({ stopPropagation() {} }, id); }
  });
  // Touch long-press on the tab chrome opens the menu. The title span has its
  // own 400ms rename timer — this 650ms timer aborts when a rename input is
  // already open so both don't fire.
  tabEl.addEventListener('touchstart', e => {
    clearTimeout(_tabCtxLongPress);
    const t = e.touches[0];
    _tabCtxLongPress = setTimeout(() => {
      if (document.getElementById('tab-rename-input')) return;
      try { openTabContextMenu({ preventDefault() {}, stopPropagation() {}, clientX: t.clientX, clientY: t.clientY }, id); } catch {}
    }, 650);
  }, { passive: true });
  ['touchend', 'touchcancel', 'touchmove'].forEach(ev => tabEl.addEventListener(ev, () => clearTimeout(_tabCtxLongPress), { passive: true }));

  setupTabDragDrop(tabEl, id);
  setupTabInlineRename(titleSpan, tab);
  setupTabSwipeGesture(tabEl, id);

  // Tabs append straight in. The create buttons moved out of #tab-scroll so
  // they no longer serve as an insertion anchor and can hold a stable position
  // regardless of scroll overflow.
  const scroll = document.getElementById('tab-scroll');
  scroll.appendChild(tabEl);
  tab.el = tabEl;
  applyTabMeta(tab);
  scrollActiveTabIntoView();
}

function createTerminalWrapper(tab) {
  const wrapper = document.createElement('div');
  wrapper.className = 'term-wrapper';
  wrapper.dataset.id = tab.id;
  const loading = document.createElement('div');
  loading.className = 'term-loading';
  // Announced: a screen-reader user otherwise gets silence through the connect
  // window and every reconnect.
  loading.setAttribute('role', 'status');
  loading.setAttribute('aria-live', 'polite');
  loading.innerHTML = '<span class="tl-spinner"></span><span>Connecting…</span>';
  wrapper.appendChild(loading);
  tab.loadingEl = loading;
  document.getElementById('terminals').appendChild(wrapper);
  tab.wrapper = wrapper;
}


function terminalCap() {
  const plan = window.licensePlan || 'free';
  if (plan !== 'free') return Infinity;
  // A failed status request must never truncate a saved terminal workspace.
  if (window.licenseEnforce !== true) return Infinity;
  return 3;
}
function newTab(title, sessionId, dir, opts = {}) {
  const termCount = tabs.filter(t => (t.type || 'term') === 'term').length;
  if (termCount >= terminalCap()) {
    try { toast('Free plan allows up to 3 terminals. Upgrade to Pro for unlimited.', 'warning'); } catch {}
    return null;
  }
  const id = ++tabCounter;
  const sid = sessionId || uuid();
  const tab = { id, type: 'term', sessionId: sid, title: title || `Term ${nextTermNumber()}`, term: null, fitAddon: null, ws: null, el: null, wrapper: null, closed: false, dataDisposable: null, resizeDisposable: null, resizeObserver: null, cwd: dir || currentPath, color: (opts && opts.color) || '', pinned: !!(opts && opts.pinned), execTicket: (opts && opts.execTicket) || '' };
  // Run the gap repair on restored sessions too: when a reattached tmux pane
  // was left with blank rows above the prompt, the pane keeps them and the
  // normal screen path never gets a "fresh" prompt to fix. The check bails
  // safely on any real content above the cursor, so an active pane is left
  // alone. On a true network reconnect it is suppressed (isReconnect path).
  tab._initialPromptPending = true;
  tabs.push(tab);
  createTabButton(tab);
  createTerminalWrapper(tab);
  activateTab(id);
  requestAnimationFrame(() => { if (!tab.closed) { initTerminal(tab); if (tilesMode) layoutTiles(); } });
  saveTabState();
  unpinLaunchpad();
  updateLaunchpad();
  return tab;
}

async function editSessionLabel(id, currentLabel) {
  const newLabel = typeof promptDialog === 'function'
    ? await promptDialog({
        title: 'Label Terminal Session',
        message: 'Enter a custom label for this persistent session (leave empty to clear):',
        defaultValue: currentLabel || '',
        placeholder: 'e.g. API Server, DB Tunnel',
        okText: 'Save Label'
      })
    : prompt('Enter custom label for terminal session:', currentLabel || '');
  if (newLabel === null) return;
  try {
    await api(`/api/sessions/${encodeURIComponent(id)}/label`, {
      method: 'POST',
      body: JSON.stringify({ label: newLabel.trim() })
    });
    toast(newLabel.trim() ? `Session labeled "${newLabel.trim()}"` : 'Session label cleared', 'success');
    refreshTerminalSessionsModal(true);
    updateLaunchpad();
  } catch {
    toast('Failed to update session label', 'error');
  }
}

function connectToTerminalSession(sessionId, dir, title) {
  if (!sessionId) return newTab(title, undefined, dir);
  if (sessionId.startsWith('proc-')) {
    const folderName = dir ? dir.split(/[\\/]/).filter(Boolean).pop() : '';
    const displayTitle = title || (folderName ? `Term (${folderName})` : 'Term (proc)');
    const tab = newTab(displayTitle, undefined, dir);
    toast(`Started shell at process working directory (${dir || 'default'})`, 'success');
    return tab;
  }
  const existing = tabs.find(t => (t.type === 'term' || !t.type) && t.sessionId === sessionId);
  if (existing) {
    activateTab(existing.id);
    unpinLaunchpad();
    toast(`Switched to active terminal tab (${existing.title})`, 'info');
    return existing;
  }
  const folderName = dir ? dir.split(/[\\/]/).filter(Boolean).pop() : '';
  const displayTitle = title || (folderName ? `Term (${folderName})` : `Term (${sessionId.length > 12 ? sessionId.slice(0, 10) + '…' : sessionId})`);
  const tab = newTab(displayTitle, sessionId, dir);
  toast(`Connected to terminal session "${displayTitle}"`, 'success');
  return tab;
}

let _termSessionsPollTimer = null;
let _cachedSessions = [];
let _termSessionFilter = 'all';
let _termSessionsRefreshing = false;

function setTerminalSessionsFilter(filter, resetScroll = true) {
  _termSessionFilter = filter || 'all';
  const filterBtns = document.querySelectorAll('.term-sess-filter-btn');
  filterBtns.forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-filter') === _termSessionFilter);
    btn.setAttribute('aria-pressed', String(btn.getAttribute('data-filter') === _termSessionFilter));
  });
  filterTerminalSessionsList(resetScroll);
}

function filterTerminalSessionsList(resetScroll = false) {
  const listEl = document.getElementById('term-sessions-list');
  const searchInput = document.getElementById('term-sessions-search');
  if (!listEl) return;
  const q = (searchInput?.value || '').trim().toLowerCase();
  
  let filtered = _cachedSessions.slice();
  if (_termSessionFilter === 'webtun') {
    filtered = filtered.filter(s => !s.external);
  } else if (_termSessionFilter === 'external') {
    filtered = filtered.filter(s => !!s.external);
  }

  if (q) {
    filtered = filtered.filter(s => {
      const name = (s.name || '').toLowerCase();
      const id = (s.id || '').toLowerCase();
      const label = (s.label || '').toLowerCase();
      const cwd = (s.cwd || '').toLowerCase();
      const cmd = (s.command || '').toLowerCase();
      return name.includes(q) || id.includes(q) || label.includes(q) || cwd.includes(q) || cmd.includes(q);
    });
  }

  if (resetScroll) listEl.scrollTop = 0;
  document.getElementById('term-sess-result-count').textContent = `${filtered.length} of ${_cachedSessions.length} sessions`;
  renderFilteredSessions(filtered);
}

function renderFilteredSessions(sessions) {
  const listEl = document.getElementById('term-sessions-list');
  if (!listEl) return;
  if (!sessions.length) {
    listEl.innerHTML = `
      <div class="term-sess-empty" role="status">
        <span>${_cachedSessions.length ? 'No sessions match these filters.' : 'No active terminal sessions.'}</span>
        <div class="term-sess-empty-actions">
          ${_cachedSessions.length ? '<button class="btn btn-ghost" data-action="clear-terminal-session-filters">Clear filters</button>' : ''}
          <button class="btn btn-primary" data-action="close-overlay-term-sessions-overlay">New Terminal</button>
        </div>
      </div>`;
    return;
  }

  const scrollTop = listEl.scrollTop;
  const focused = document.activeElement;
  const focusedSession = focused?.closest('.term-sess-item')?.dataset.sessionId;
  const focusedAction = focused?.dataset.sessionAction;
  listEl.innerHTML = '';
  // A "WebTun"/"External" source badge on every row repeats information the list
  // has already established (and the filter chips repeat it again). Only show
  // it when the visible list actually mixes both sources.
  const listHasExternal = sessions.some(s => !!s.external);
  const listHasWebtun = sessions.some(s => !s.external);
  const listIsMixed = listHasExternal && listHasWebtun;
  for (const sess of sessions) {
    const openTab = tabs.find(t => (t.type === 'term' || !t.type) && t.sessionId === sess.id);
    const folderName = sess.cwd ? sess.cwd.split(/[\\/]/).filter(Boolean).pop() || sess.cwd : '';
    const isExt = !!sess.external;
    const isProc = sess.type === 'process';

    const item = document.createElement('div');
    item.className = 'term-sess-item';
    item.dataset.sessionId = sess.id;
    item.setAttribute('role', 'listitem');

    // Top row: info and badges
    const topRow = document.createElement('div');
    topRow.className = 'term-sess-item-top';

    const nameGroup = document.createElement('div');
    nameGroup.className = 'term-sess-name-group';

    const ico = document.createElement('span');
    ico.className = 'term-sess-icon';
    ico.setAttribute('aria-hidden', 'true');
    ico.innerHTML = '<svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>';
    nameGroup.appendChild(ico);

    let displayName = sess.label;
    if (!displayName) {
      if (sess.external) {
        displayName = sess.name || sess.id;
      } else {
        displayName = folderName ? `Terminal (${folderName})` : `Terminal (${sess.id.slice(0, 8)})`;
      }
    }

    const titleSpan = document.createElement('span');
    titleSpan.className = 'term-sess-title';
    titleSpan.textContent = displayName;
    titleSpan.title = sess.label ? `${sess.label} (${sess.name || sess.id})` : (sess.name || sess.id);
    nameGroup.appendChild(titleSpan);

    topRow.appendChild(nameGroup);

    const badges = document.createElement('div');
    badges.className = 'term-sess-badges';

    // External vs WebTun badge — only when the list mixes both sources.
    if (listIsMixed) {
      const srcBadge = document.createElement('span');
      if (isExt) {
        srcBadge.className = 'badge-ext';
        srcBadge.textContent = isProc ? 'External Process' : 'External Tmux';
      } else {
        srcBadge.className = 'badge-webtun';
        srcBadge.textContent = 'WebTun';
      }
      badges.appendChild(srcBadge);
    }

    // Tab vs Background badge
    const statusBadge = document.createElement('span');
    if (openTab) {
      statusBadge.className = 'badge-tab';
      statusBadge.textContent = `Tab #${openTab.id}`;
    } else {
      statusBadge.className = 'badge-bg';
      statusBadge.textContent = 'Background';
    }
    badges.appendChild(statusBadge);

    // Attached count badge
    if (typeof sess.attached === 'number' && sess.attached > 0) {
      const attBadge = document.createElement('span');
      attBadge.className = 'badge-bg';
      attBadge.textContent = `${sess.attached} client${sess.attached > 1 ? 's' : ''}`;
      badges.appendChild(attBadge);
    }

    topRow.appendChild(badges);
    item.appendChild(topRow);

    // Meta row: CWD and running command
    const metaRow = document.createElement('div');
    metaRow.className = 'term-sess-meta';

    const dirSpan = document.createElement('span');
    dirSpan.className = 'term-sess-detail';
    dirSpan.innerHTML = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M22 19a2 2 0 0 1-2 2H4a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h5l2 3h9a2 2 0 0 1 2 2z"/></svg>';
    const directory = document.createElement('span');
    directory.className = 'term-sess-detail-value';
    directory.textContent = sess.cwd || 'Default Directory';
    directory.title = directory.textContent;
    dirSpan.appendChild(directory);
    metaRow.appendChild(dirSpan);

    if (sess.command) {
      const cmdSpan = document.createElement('span');
      cmdSpan.className = 'term-sess-detail';
      cmdSpan.innerHTML = '<svg aria-hidden="true" width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg>';
      const command = document.createElement('code');
      command.className = 'term-sess-detail-value';
      command.textContent = sess.command;
      command.title = sess.command;
      cmdSpan.appendChild(command);
      metaRow.appendChild(cmdSpan);
    }
    item.appendChild(metaRow);

    // Action buttons row
    const actionsRow = document.createElement('div');
    actionsRow.className = 'term-sess-actions';

    // Label button (for naming or organizing sessions)
    const labelBtn = document.createElement('button');
    labelBtn.className = 'btn btn-ghost';
    labelBtn.dataset.sessionAction = 'label';
    labelBtn.setAttribute('aria-label', 'Label session ' + displayName);
    labelBtn.title = 'Set custom label for this session';
    labelBtn.style.flexShrink = '0';
    labelBtn.innerHTML = '<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M17 3a2.85 2.83 0 1 1 4 4L7.5 20.5 2 22l1.5-5.5Z"/><path d="m15 5 4 4"/></svg>Label';
    labelBtn.onclick = (e) => {
      e.stopPropagation();
      editSessionLabel(sess.id, sess.label || '');
    };
    actionsRow.appendChild(labelBtn);

    // Connect button
    const connBtn = document.createElement('button');
    connBtn.className = 'btn btn-primary';
    connBtn.dataset.sessionAction = 'connect';
    connBtn.setAttribute('aria-label', (openTab ? 'Switch to tab for ' : isProc ? 'Open shell for ' : 'Connect to ') + displayName);
    connBtn.innerHTML = openTab 
      ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink:0"><polyline points="9 18 15 12 9 6"/></svg> Switch to Tab' 
      : (isProc 
          ? '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink:0"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg> Open Shell' 
          : '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" style="flex-shrink:0"><polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/></svg> Connect');
    connBtn.onclick = () => {
      closeOverlay('term-sessions-overlay');
      const termTitle = sess.label || (sess.name ? `Term (${sess.name})` : `Term (${folderName || sess.id.slice(0, 8)})`);
      connectToTerminalSession(sess.id, sess.cwd, openTab ? openTab.title : termTitle);
    };
    actionsRow.appendChild(connBtn);

    // Terminate button
    const killBtn = document.createElement('button');
    killBtn.className = 'btn btn-ghost term-sess-terminate';
    killBtn.dataset.sessionAction = 'terminate';
    killBtn.setAttribute('aria-label', 'Terminate session ' + displayName);
    killBtn.style.flexShrink = '0';
    killBtn.title = 'Terminate session';
    killBtn.innerHTML = '<svg aria-hidden="true" width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>Terminate';
    killBtn.onclick = async (e) => {
      e.stopPropagation();
      const killDisplayName = sess.label || sess.name || sess.id;
      const ok = await confirmDialog({
        title: 'Terminate Session?',
        message: `Are you sure you want to terminate session "${killDisplayName}"? Any running processes will be terminated.`,
        okText: 'Kill Session',
        cancelText: 'Cancel',
        danger: true
      });
      if (ok) {
        try {
          await api(`/api/sessions/${encodeURIComponent(sess.id)}`, { method: 'DELETE' });
          toast(`Terminated session "${killDisplayName}"`, 'info');
          if (openTab) closeTab(null, openTab.id, { force: true });
          refreshTerminalSessionsModal();
          updateLaunchpad();
        } catch (err) {
          toast('Failed to kill session', 'error');
        }
      }
    };
    actionsRow.appendChild(killBtn);

    item.appendChild(actionsRow);
    listEl.appendChild(item);
  }
  listEl.scrollTop = scrollTop;
  if (focusedSession && focusedAction) {
    const row = [...listEl.children].find(el => el.dataset.sessionId === focusedSession);
    row?.querySelector('[data-session-action="' + focusedAction + '"]')?.focus({ preventScroll: true });
  }
}

async function openTerminalSessionsModal() {
  openOverlay('term-sessions-overlay');
  await refreshTerminalSessionsModal();
  if (_termSessionsPollTimer) clearInterval(_termSessionsPollTimer);
  _termSessionsPollTimer = setInterval(() => {
    const modal = document.getElementById('term-sessions-overlay');
    if (modal && modal.classList.contains('open')) {
      refreshTerminalSessionsModal(true);
    } else {
      clearInterval(_termSessionsPollTimer);
      _termSessionsPollTimer = null;
    }
  }, 4000);
}

async function refreshTerminalSessionsModal(silent = false) {
  const listEl = document.getElementById('term-sessions-list');
  const countEl = document.getElementById('term-sessions-count');
  const allCountEl = document.getElementById('sess-filter-all-count');
  const webtunCountEl = document.getElementById('sess-filter-webtun-count');
  const extCountEl = document.getElementById('sess-filter-ext-count');
  if (!listEl || _termSessionsRefreshing) return;
  _termSessionsRefreshing = true;
  const refreshBtn = document.getElementById('term-sessions-refresh-btn');
  const status = document.getElementById('term-sess-update-status');
  listEl.setAttribute('aria-busy', 'true');
  if (!silent) {
    setBtnBusy(refreshBtn, true);
    status.textContent = 'Refreshing sessions…';
    if (!_cachedSessions.length) listEl.innerHTML = '<div class="term-sess-empty" role="status">Loading active terminal sessions…</div>';
  }
  try {
    const res = await api('/api/sessions');
    if (!res || !Array.isArray(res.sessions)) throw new Error('Sessions unavailable');
    const sessions = res.sessions;
    _cachedSessions = sessions;
    
    const webtunCount = sessions.filter(s => !s.external).length;
    const extCount = sessions.filter(s => !!s.external).length;

    if (countEl) countEl.textContent = String(sessions.length);
    if (allCountEl) allCountEl.textContent = String(sessions.length);
    if (webtunCountEl) webtunCountEl.textContent = String(webtunCount);
    if (extCountEl) extCountEl.textContent = String(extCount);

    // (5) A zero-count filter is not actionable. Disable it rather than
    // leaving a live-looking chip that silently does nothing, and drop it out
    // of the tab order so keyboard users don't land on it.
    const extChip = extCountEl && extCountEl.closest('.term-sess-filter-btn');
    if (extChip) {
      const dead = extCount === 0;
      extChip.disabled = dead;
      extChip.setAttribute('aria-disabled', String(dead));
      if (dead && _termSessionFilter === 'external') _termSessionFilter = 'all';
    }
    const webtunChip = webtunCountEl && webtunCountEl.closest('.term-sess-filter-btn');
    if (webtunChip) {
      const dead = webtunCount === 0;
      webtunChip.disabled = dead;
      webtunChip.setAttribute('aria-disabled', String(dead));
      if (dead && _termSessionFilter === 'webtun') _termSessionFilter = 'all';
    }

    setTerminalSessionsFilter(_termSessionFilter, false);
    status.textContent = 'Updates every 4 seconds';
  } catch (err) {
    status.textContent = 'Update failed · Try Refresh';
    if (!silent && !_cachedSessions.length) {
      listEl.innerHTML = '<div class="term-sess-empty" role="alert"><span>Could not load terminal sessions.</span><button class="btn btn-ghost" data-action="refresh-terminal-sessions-modal">Try again</button></div>';
    }
  } finally {
    _termSessionsRefreshing = false;
    listEl.setAttribute('aria-busy', 'false');
    if (!silent) setBtnBusy(refreshBtn, false);
  }
}

async function activateTab(id) {
  const prevActiveId = activeTabId;
  activeTabId = id;
  try { if (navigator.vibrate && window.innerWidth <= 768) navigator.vibrate(12); } catch {}
  tabs.forEach(t => {
    t.el?.classList.toggle('active', t.id === id);
    if (t.el) {
      t.el.setAttribute('aria-selected', t.id === id ? 'true' : 'false');
      t.el.tabIndex = t.id === id ? 0 : -1;
    }
    if (t.wrapper) {
      t.wrapper.classList.toggle('active', t.id === id);
      // Wire tab ↔ panel for assistive tech (ids are generated once).
      if (!t.wrapper.id) t.wrapper.id = 'tabpanel-' + t.id;
      if (!t.wrapper.getAttribute('role')) t.wrapper.setAttribute('role', 'tabpanel');
      if (t.el) {
        if (!t.el.id) t.el.id = 'tab-' + t.id;
        t.el.setAttribute('aria-controls', t.wrapper.id);
        t.wrapper.setAttribute('aria-labelledby', t.el.id);
      }
    }
  });
  // B3: activating any other tile while zoomed left the active tab hidden.
  // Auto-unzoom unless the newly active tab is the zoomed one itself.
  try {
    if (typeof tilesMode !== 'undefined' && tilesMode) {
      const termWrap = document.getElementById('terminals');
      const zoomed = termWrap?.querySelector('.term-wrapper.tile-zoomed');
      if (zoomed && zoomed.dataset.id != String(id) && typeof clearTileZoom === 'function') clearTileZoom();
    }
  } catch {}
  const tab = tabs.find(t => t.id === id);
  if (tab) tab._lastActiveAt = Date.now();
  if (tab && (!tab.type || tab.type === 'term') && tab.term && !tab._webglAddon && typeof ensureTabWebGL === 'function') {
    ensureTabWebGL(tab);
  }
  if (tab?.fitAddon) setTimeout(() => fitTerm(tab), 60);
  // Visiting a tab clears its unread/activity + bell badges.
  if (tab) clearTabBadges(tab);
  try { hideTabMenus(); } catch {}
  // Mobile key bar is terminal-only — the reconciler already hides it for
  // preview/file tabs, and re-showing it here could restore it without the
  // docked class.
  try { if (typeof applyMobileKeyBarState === 'function') applyMobileKeyBarState(); } catch {}
  // File tabs share one editor panel: mount it into the tab that just became
  // active, and hand it back to its own split when any other tab takes over.
  // Awaited: a refused open abandons the tab and re-activates elsewhere, so
  // firing-and-forgetting let activation jump twice.
  // Lazy CodeMirror: release the previous file tab's editor to free
  // memory when switching away (unless tile view keeps all tabs live).
  try {
    if (typeof tilesMode === 'undefined' || !tilesMode) {
      const prevTab = tabs.find(t => t.id === prevActiveId);
      if (prevTab && prevTab.type === 'file' && prevTab.id !== id && typeof releaseTabEditor === 'function') {
        releaseTabEditor(prevTab);
      }
    }
  } catch {}
  if (tab && tab.type === 'file') { try { await mountFileTab(tab); } catch (e) { console.warn('mountFileTab failed:', e); } }
  else if (_dockedFileTabId != null) undockEditor();
  scrollActiveTabIntoView();
  try { if (typeof refreshConnStatus === 'function') refreshConnStatus(); } catch {}
}
async function closeTab(e, id, opts = {}) {
  if (e && typeof e.stopPropagation === 'function') e.stopPropagation();
  const closing = tabs.find(t => t.id === id);
  // Pinned tabs resist every single-close path (× button, middle-click,
  // Ctrl+W, swipe, context menu, quick-switcher, tiles, panel ×): one
  // explicit confirm, even when the global close-confirm is off. Bulk close
  // never reaches here for pinned tabs — it filters them out first and
  // closes the rest with `opts.force`, which bypasses this guard.
  let pinConfirmed = false;
  if (closing && closing.pinned && !opts.force) {
    pinConfirmed = await confirmDialog({ title: 'Tab is pinned', message: `'${closing.title}' is pinned. Close it anyway?`, okText: 'Close', cancelText: 'Keep', danger: true });
    if (!pinConfirmed) return;
  }
  // `opts.force` means the caller has already taken ownership of the buffer (see
  // moveTabToPanel), so neither the close prompt nor the discard prompt applies.
  // A passed pin confirm already covers the generic close prompt — no double dialog.
  if (settings.confirmclose && !opts.force && !pinConfirmed) {
    const kind = closing?.type === 'preview' ? 'preview' : closing?.type === 'file' ? 'file' : 'terminal';
    const ok = await confirmDialog({ title: 'Close ' + kind, message: tabs.length === 1 ? `Close last ${kind}?` : `Close ${kind}?`, okText: 'Close', cancelText: 'Cancel' });
    if (!ok) return;
  }

  // Unsaved-changes check. Doc previews (PDF/EPUB/Office) hold no CodeMirror
  // document — the buffer is stale, so comparing it raised false prompts.
  const evEl = document.getElementById('editor-view');
  const editorOpen = !!evEl && evEl.classList.contains('open');
  const currentContent = editor ? editor.getValue() : '';
  const isDocPreview = !!(_pdfDoc || _epubBook || _officePath);
  // Sync the panel buffer before reading its (line-ending normalized) dirty
  // flag below, so the check sees the latest keystrokes, not a stale snapshot.
  if (panelState.buffer && editor) panelState.buffer.setContent(currentContent);
  if (closing && closing.type === 'file' && closing.viewer === 'text') {
    // Text tabs own their buffer, so this is their own editor — not the panel's.
    // A parked tab (restored, never mounted) has cm == null: its draft is the
    // only record of unsaved work, so check that instead of calling it clean.
    if (closing.cm) closing.document.buffer?.setContent(closing.cm.getValue());
    let dirty = !!closing.document.buffer?.dirty;
    if (!closing.document.buffer && closing.path) {
      try { dirty = typeof loadDraft === 'function' && loadDraft(closing.path) != null; } catch {}
    }
    if (dirty && !opts.force) {
      const ok = await confirmDialog({ title: 'Unsaved changes', message: 'You have unsaved changes. Close anyway?', okText: 'Discard', cancelText: 'Keep Editing', danger: true });
      if (!ok) return;
      // Explicit discard: drop the crash-safety draft so it is not offered again.
      if (closing.path) removeDraft(closing.path);
    }
  } else if (_dockedFileTabId != null && closing && closing.id === _dockedFileTabId && !isDocPreview && panelState.buffer?.dirty) {
    // The closing tab owns the live panel buffer: discarding the tab discards
    // those edits. Unrelated terminal/preview tabs never prompt for the panel.
    const ok = await confirmDialog({ title: 'Unsaved changes', message: 'You have unsaved changes. Close anyway?', okText: 'Discard', cancelText: 'Keep Editing', danger: true });
    if (!ok) return;
    if (closing.path) removeDraft(closing.path);
  } else if (_dockedFileTabId == null && editorOpen && !isDocPreview && panelState.buffer?.dirty && closing && (closing.type !== 'term' && closing.type !== 'preview')) {
    // Panel mode (nothing docked): only a file-tab close can discard the
    // panel buffer. Closing an unrelated terminal/preview tab leaves it alone.
    const ok = await confirmDialog({ title: 'Unsaved changes', message: 'You have unsaved changes. Close anyway?', okText: 'Close', cancelText: 'Cancel', danger: true });
    if (!ok) return;
  }

  const tab = tabs.find(t => t.id === id);
  if (!tab) return;
  const isPreview = tab.type === 'preview';
  const isFile = tab.type === 'file';
  tab.closed = true;
  // Remember for Ctrl+Shift+T — after the confirms above, so a cancelled
  // close never lands in the reopen stack. Handoffs via moveTabToPanel pass
  // noReopen:true (the file moved, it wasn't closed).
  if (!opts.noReopen) pushClosedTab(tab);
  clearTimeout(tab.reconnectTimer);
  if (!isPreview && !isFile) cleanupWebSocket(tab);
  // Hand the shared editor panel back before the wrapper is removed, then free
  // this tab's viewer docs / object URL / snapshots.
  if (isFile) {
    if (_dockedFileTabId === id) { undockEditor(false); try { cleanupDocViewers(); tab.mountedOnce = false; } catch {} }
    releaseFileTabResources(tab);
  }
  // Clean up selection/scroll mode state
  if (termSelectMode) {
    const ta = tab.textarea || tab.term?.textarea || tab.term?.element?.querySelector('.xterm-textarea, textarea');
    if (ta) ta.disabled = false;
    cleanupScrollHandlers();
  }
  tab.resizeObserver?.disconnect();
  // Release the GL context explicitly: browsers cap WebGL contexts (~16), and
  // after that new terminals silently lose the GPU renderer.
  try { tab._webglAddon?.dispose(); } catch {}
  tab._webglAddon = null;
  tab.term?.dispose();
  try { if (tab.iframe) tab.iframe.src = 'about:blank'; } catch {}
  tab.el?.remove();
  tab.wrapper?.remove();
  try { if (typeof unobserveTileMount === 'function') unobserveTileMount(tab); } catch {}
  // Kill the backing session (tmux or in-memory) so it doesn't pile up (terminals only)
  if (!isPreview && !isFile && tab.sessionId) api(`/api/sessions/${tab.sessionId}`, { method: 'DELETE' });
  tabs = tabs.filter(t => t.id !== id);
  saveTabState();
  try { hideTabMenus(); } catch {}
  if (activeTabId === id && tabs.length > 0) activateTab(tabs[tabs.length - 1].id);
  else updateTabOverflow();
  try { if (typeof refreshConnStatus === 'function') refreshConnStatus(); } catch {}
  // B1: dropping the zoomed wrapper must clear `has-tile-zoom` before (or
  // inside) layoutTiles, or the grid renders empty.
  try { if (typeof reconcileTileZoom === 'function') reconcileTileZoom(); } catch {}
  if (tilesMode) layoutTiles();
  const termsEl = document.getElementById('terminals');
  if (termsEl) termsEl.style.marginBottom = '';
  updateLaunchpad();
}
// ═══════════════════════════════════════════════════════
// TILES MODE
// ═══════════════════════════════════════════════════════
// B1: zoom state must follow the zoomed wrapper. When the zoomed tab is
// closed/abandoned, `has-tile-zoom` alone hides every remaining tile.
function clearTileZoom() {
  try {
    const termWrap = document.getElementById('terminals');
    if (!termWrap) return;
    termWrap.classList.remove('has-tile-zoom');
    termWrap.querySelectorAll('.term-wrapper.tile-zoomed').forEach(el => el.classList.remove('tile-zoomed'));
    termWrap.querySelectorAll('.tth-zoom.active').forEach(el => {
      el.classList.remove('active');
      el.setAttribute('aria-pressed', 'false');
    });
  } catch {}
}
// Reconcile after any add/remove: no zoomed wrapper left -> drop the zoom
// container class so the grid renders again (B1).
function reconcileTileZoom() {
  try {
    const termWrap = document.getElementById('terminals');
    if (!termWrap) return;
    const zoomed = termWrap.querySelector('.term-wrapper.tile-zoomed');
    if (!zoomed) {
      termWrap.classList.remove('has-tile-zoom');
      termWrap.querySelectorAll('.tth-zoom.active').forEach(el => {
        el.classList.remove('active');
        el.setAttribute('aria-pressed', 'false');
      });
    } else {
      termWrap.classList.add('has-tile-zoom');
    }
  } catch {}
}
// B7: the grid follows wrapper DOM order, the strip follows button order.
// Keep both in `tabs` order or a strip DnD/pin regroup leaves tiles behind.
function syncTileWrapperOrder() {
  try {
    const termWrap = document.getElementById('terminals');
    if (!termWrap) return;
    tabs.forEach(tab => {
      if (tab.wrapper && tab.wrapper.parentNode === termWrap) termWrap.appendChild(tab.wrapper);
    });
  } catch {}
}
// B4+B6: single place that paints a tile header from live tab state.
// Priority: disconnected > dirty > connected. Called from rename, dirty
// paint, applyTabMeta, and WS transitions — not just layout.
function refreshTileHeader(tab) {
  try {
    if (!tab || !tab.wrapper) return;
    const hdr = tab.wrapper.querySelector('.term-tile-header');
    if (!hdr) return;
    const nameEl = hdr.querySelector('.tth-name');
    if (nameEl) {
      nameEl.textContent = tab.title;
      nameEl.setAttribute('aria-label', 'Activate ' + tab.title);
    }
    hdr.setAttribute('aria-label', 'Tab ' + tab.title);
    const zoomBtn = hdr.querySelector('.tth-zoom');
    if (zoomBtn) {
      const zoomed = tab.wrapper.classList.contains('tile-zoomed');
      zoomBtn.setAttribute('aria-label', (zoomed ? 'Restore ' : 'Maximize ') + tab.title);
      zoomBtn.classList.toggle('active', zoomed);
      zoomBtn.setAttribute('aria-pressed', String(!!zoomed));
    }
    const closeBtn = hdr.querySelector('.tth-close');
    if (closeBtn) closeBtn.setAttribute('aria-label', 'Close ' + tab.title);
    // Enhancement: mirror strip badges onto the tile so a noisy/exited/pinned
    // background tile is visible from the grid itself (report G3).
    try {
      const isExited = !!tab.el?.classList.contains('is-exited');
      const hasBell = !!tab.el?.classList.contains('has-bell');
      const hasActivity = !!tab.el?.classList.contains('has-activity');
      hdr.classList.toggle('is-exited', isExited);
      hdr.classList.toggle('has-bell', hasBell);
      hdr.classList.toggle('has-activity', hasActivity && !hasBell);
      hdr.classList.toggle('pinned', !!tab.pinned);
      const pinMark = hdr.querySelector('.tth-pin');
      if (tab.pinned && !pinMark) {
        const s = document.createElement('span');
        s.className = 'tth-pin';
        s.textContent = '📌';
        s.setAttribute('aria-hidden', 'true');
        hdr.insertBefore(s, hdr.querySelector('.tth-name'));
      } else if (!tab.pinned && pinMark) pinMark.remove();
      if (tab.color) hdr.setAttribute('data-tab-color', tab.color);
      else hdr.removeAttribute('data-tab-color');
      // Broadcast exclude marker (⊘) mirrors toggleBroadcastExclude state.
      hdr.classList.toggle('no-broadcast', !!tab.broadcastExclude);
      const nobc = hdr.querySelector('.tth-nobc');
      if (tab.broadcastExclude && !nobc) {
        const s = document.createElement('span');
        s.className = 'tth-nobc';
        s.textContent = '⊘';
        s.title = 'Excluded from broadcast input';
        s.setAttribute('aria-hidden', 'true');
        hdr.insertBefore(s, hdr.querySelector('.tth-name'));
      } else if (!tab.broadcastExclude && nobc) nobc.remove();
    } catch {}
    // Merged file-tile chrome: the fte-bar zoom button mirrors tile zoom state.
    try {
      const fz = tab.fteZoomBtn;
      if (fz) {
        const zoomed = tab.wrapper.classList.contains('tile-zoomed');
        fz.classList.toggle('active', zoomed);
        fz.setAttribute('aria-pressed', String(!!zoomed));
        fz.setAttribute('aria-label', (zoomed ? 'Restore tile ' : 'Maximize tile ') + tab.title);
      }
    } catch {}
    const dotEl = hdr.querySelector('.tth-dot');
    if (dotEl) {
      const isDisc = tab.type === 'term' && (!tab.ws || tab.ws.readyState !== WebSocket.OPEN);
      const isDirty = !!tab.dirty;
      dotEl.classList.toggle('disconnected', isDisc);
      dotEl.classList.toggle('dirty', !isDisc && isDirty);
      dotEl.classList.toggle('connected', !isDisc && !isDirty);
    }
  } catch {}
}
// B8: one shared refit (terms + per-tab CM + docked editor) for every tiles
// path — exit-tiles, zoom, layout, and the resize observer.
function refitTiles() {
  try { tabs.forEach(tab => { try { if (typeof fitTerm === 'function') fitTerm(tab); } catch (e) { console.warn(e); } }); } catch {}
  try { if (typeof _dockedFileTabId !== 'undefined' && _dockedFileTabId != null && typeof editor !== 'undefined') editor?.refresh(); } catch (e) { console.warn(e); }
  try { tabs.forEach(tab => { try { if (tab.cm) tab.cm.refresh(); } catch (e) { console.warn(e); } }); } catch {}
}
let _refitTilesTimer = null;
function scheduleRefitTiles() {
  try { clearTimeout(_refitTilesTimer); } catch {}
  _refitTilesTimer = setTimeout(() => { try { refitTiles(); } catch (e) { console.warn(e); } }, 60);
}
// Enhancement: column picker (Auto / 1 / 2 / 3 / 4). `auto-fit` is unpredictable
// with 3-5 tabs, so let the user pin the column count. Persisted in storage.
let tilesCols = 0;
let tilesLayout = 'grid'; // 'grid' | 'columns' | 'rows' | 'main-side'
const TILES_LAYOUTS = ['grid', 'columns', 'rows', 'main-side'];
try {
  const _savedCols = parseInt((typeof safeStorage !== 'undefined' && safeStorage.getItem('wt-tiles-cols')) || '0', 10);
  if (_savedCols >= 0 && _savedCols <= 4) tilesCols = _savedCols;
  const _savedMode = JSON.parse((typeof safeStorage !== 'undefined' && safeStorage.getItem('wt-tiles-mode')) || 'null');
  if (_savedMode && TILES_LAYOUTS.includes(_savedMode.layout)) tilesLayout = _savedMode.layout;
} catch {}
function applyTilesLayout() {
  try {
    const termWrap = document.getElementById('terminals');
    if (!termWrap) return;
    if (tilesMode) termWrap.setAttribute('data-tiles-layout', tilesLayout);
    else termWrap.removeAttribute('data-tiles-layout');
    updateTilesLayoutLabel();
  } catch {}
}
function setTilesLayout(layout) {
  if (!TILES_LAYOUTS.includes(layout)) return;
  tilesLayout = layout;
  try { applyTilesLayout(); } catch {}
  try { applyTilesColumns(); } catch {}
  try { persistTilesState(); } catch {}
  try { if (tilesMode) scheduleRefitTiles(); } catch {}
}
function cycleTilesLayout() {
  const next = TILES_LAYOUTS[(TILES_LAYOUTS.indexOf(tilesLayout) + 1) % TILES_LAYOUTS.length];
  setTilesLayout(next);
  const labels = { grid: 'Grid', columns: 'Columns', rows: 'Rows', 'main-side': 'Main + Side' };
  try { toast('Tile layout: ' + (labels[next] || next), 'info'); } catch {}
}
function updateTilesLayoutLabel() {
  const labels = { grid: 'Grid', columns: 'Columns', rows: 'Rows', 'main-side': 'Main + Side' };
  try {
    document.querySelectorAll('[data-tiles-layout-label]').forEach(el => {
      el.textContent = 'Layout: ' + (labels[tilesLayout] || tilesLayout);
    });
  } catch {}
}
function syncTileActiveStates() {
  try {
    tabs.forEach(t => {
      if (!t || !t.wrapper) return;
      const isAct = t.id === activeTabId;
      t.wrapper.classList.toggle('tile-active', !!tilesMode && isAct);
      t.wrapper.classList.toggle('tile-inactive', !!tilesMode && !isAct);
      const nameEl = t.wrapper.querySelector('.tth-name');
      if (nameEl) nameEl.setAttribute('tabindex', isAct ? '0' : '-1');
    });
  } catch {}
}
function applyTilesColumns() {
  try {
    const termWrap = document.getElementById('terminals');
    if (!termWrap) return;
    // Narrow screens force a single readable column (G8): an explicit desktop
    // column choice must not squeeze a phone grid.
    const narrow = window.innerWidth <= 560;
    if (!tilesMode || !tilesCols || narrow || tilesLayout !== 'grid') termWrap.style.gridTemplateColumns = '';
    else termWrap.style.gridTemplateColumns = `repeat(${tilesCols}, minmax(0, 1fr))`;
  } catch {}
}
function setTilesColumns(n) {
  n = parseInt(n, 10) || 0;
  if (n < 0 || n > 4) return;
  tilesCols = n;
  try { safeStorage.setItem('wt-tiles-cols', String(n)); } catch {}
  try { applyTilesColumns(); } catch {}
  try { updateTilesColsLabel(); } catch {}
  try { if (tilesMode) scheduleRefitTiles(); } catch {}
}
function cycleTilesColumns() {
  setTilesColumns((tilesCols + 1) % 5);
  try { toast('Tile columns: ' + (tilesCols ? tilesCols : 'Auto'), 'info'); } catch {}
}
function updateTilesColsLabel() {
  try {
    document.querySelectorAll('[data-tiles-cols-label]').forEach(el => {
      el.textContent = 'Columns: ' + (tilesCols ? tilesCols : 'Auto');
    });
  } catch {}
}
function persistTilesState() {
  try {
    if (!tilesMode) { safeStorage.removeItem('wt-tiles-mode'); return; }
    const zoomed = document.querySelector('#terminals .term-wrapper.tile-zoomed');
    safeStorage.setItem('wt-tiles-mode', JSON.stringify({
      on: true, cols: tilesCols, layout: tilesLayout,
      zoomId: zoomed ? zoomed.dataset.id : null,
    }));
  } catch {}
}
function toggleTiles(force) {
  if (typeof force === 'boolean') tilesMode = force;
  else tilesMode = !tilesMode;
  // Degenerate single-tab toggle gets a hint instead of an empty grid.
  if (tilesMode && tabs.filter(t => !t.closed).length < 2) {
    try { toast('Tile View needs at least 2 tabs — open another tab first', 'info'); } catch {}
  }
  // Reflect the active state on the More-menu item.
  document.querySelectorAll('[data-more-item="tiles"]').forEach(el => {
    el.classList.toggle('active', tilesMode);
    el.setAttribute('aria-pressed', String(tilesMode));
  });
  document.getElementById('terminals').classList.toggle('tiles-mode', tilesMode);
  if (tilesMode) {
    try { applyTilesLayout(); } catch {}
    try { applyTilesColumns(); } catch {}
    layoutTiles();
  } else {
    const termWrap = document.getElementById('terminals');
    termWrap.removeAttribute('data-tiles-layout');
    termWrap.classList.remove('has-tile-zoom');
    termWrap.querySelectorAll('.term-wrapper.tile-zoomed, .term-wrapper.tile-active, .term-wrapper.tile-inactive').forEach(el => {
      el.classList.remove('tile-zoomed', 'tile-active', 'tile-inactive');
    });
    termWrap.querySelectorAll('.term-tile-header').forEach(el => el.remove());
    try { termWrap.style.gridTemplateColumns = ''; } catch {}
    try { if (typeof disconnectTileMountObserver === 'function') disconnectTileMountObserver(); } catch {}
    try {
      tabs.forEach(t => {
        if (t.type === 'file' && t.viewer === 'text' && t.cm && t.id !== activeTabId && typeof releaseTabEditor === 'function') releaseTabEditor(t);
      });
    } catch (e) { console.warn('exit-tiles release failed:', e); }
    setTimeout(() => { try { refitTiles(); } catch (e) { console.warn(e); } }, 60);
  }
  try { syncTileActiveStates(); } catch {}
  try { persistTilesState(); } catch {}
}

function toggleTileZoom(tabId) {
  const termWrap = document.getElementById('terminals');
  const tab = tabs.find(t => t.id === tabId);
  if (!termWrap || !tab || !tab.wrapper) return;
  const isZoomed = tab.wrapper.classList.contains('tile-zoomed');
  termWrap.querySelectorAll('.term-wrapper.tile-zoomed').forEach(el => el.classList.remove('tile-zoomed'));
  termWrap.querySelectorAll('.tth-zoom.active').forEach(el => {
    el.classList.remove('active');
    el.setAttribute('aria-pressed', 'false');
  });
  if (!isZoomed) {
    tab.wrapper.classList.add('tile-zoomed');
    termWrap.classList.add('has-tile-zoom');
    const zBtn = tab.wrapper.querySelector('.tth-zoom');
    if (zBtn) { zBtn.classList.add('active'); zBtn.setAttribute('aria-pressed', 'true'); }
    activateTab(tab.id);
    try { if (tab.type === 'term') tab.term?.focus(); else if (tab.cm) tab.cm.focus(); } catch {}
  } else {
    termWrap.classList.remove('has-tile-zoom');
    try { if (tab.type === 'term') tab.term?.focus(); else if (tab.cm) tab.cm.focus(); } catch {}
  }
  try { refreshTileHeader(tab); } catch {}
  try { persistTilesState(); } catch {}
  setTimeout(() => { try { refitTiles(); } catch (e) { console.warn(e); } }, 50);
}

function layoutTiles() {
  const termWrap = document.getElementById('terminals');
  if (!termWrap) return;
  try { applyTilesColumns(); } catch {}
  // B7: grid follows wrapper order — re-assert `tabs` order first.
  try { syncTileWrapperOrder(); } catch {}
  // B1: a closed zoomed tab leaves `has-tile-zoom` with no zoomed wrapper.
  try { reconcileTileZoom(); } catch {}
  tabs.forEach(tab => {
    if (!tab.wrapper) return;
    let hdr = tab.wrapper.querySelector('.term-tile-header');
    if (hdr) {
      try { refreshTileHeader(tab); } catch {}
      try { syncMergedTileChrome(tab); } catch {}
      return;
    }
    hdr = document.createElement('div');
    hdr.className = 'term-tile-header';
    hdr.setAttribute('role', 'group');
    hdr.setAttribute('aria-label', 'Tab ' + tab.title);
    const tthDot = document.createElement('span');
    tthDot.className = 'tth-dot';
    const _isDisc = tab.type === 'term' && (!tab.ws || tab.ws.readyState !== WebSocket.OPEN);
    if (_isDisc) tthDot.classList.add('disconnected');
    else if (tab.dirty) tthDot.classList.add('dirty');
    else tthDot.classList.add('connected');
    hdr.appendChild(tthDot);
    const tthName = document.createElement('span');
    tthName.className = 'tth-name';
    // The name span is the single button: the header is a group so the
    // close <button> is not nested inside another button (invalid ARIA).
    tthName.setAttribute('role', 'button');
    tthName.setAttribute('tabindex', '0');
    tthName.setAttribute('aria-label', 'Activate ' + tab.title);
    tthName.textContent = tab.title;
    hdr.appendChild(tthName);
    const tthZoom = document.createElement('button');
    tthZoom.className = 'tth-zoom';
    tthZoom.type = 'button';
    tthZoom.title = 'Maximize / Restore Tile';
    tthZoom.setAttribute('aria-label', 'Maximize ' + tab.title);
    tthZoom.setAttribute('aria-pressed', 'false');
    tthZoom.textContent = '⤢';
    hdr.appendChild(tthZoom);
    const tthClose = document.createElement('button');
    tthClose.className = 'tth-close';
    tthClose.setAttribute('aria-label', 'Close ' + tab.title);
    tthClose.setAttribute('tabindex', '0');
    tthClose.innerHTML = '<svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>';
    hdr.appendChild(tthClose);
    const tthMenu = document.createElement('button');
    tthMenu.className = 'tth-menu';
    tthMenu.type = 'button';
    tthMenu.title = 'Tile actions';
    tthMenu.setAttribute('aria-label', 'Tile actions for ' + tab.title);
    tthMenu.setAttribute('aria-haspopup', 'menu');
    tthMenu.textContent = '⋯';
    tthMenu.addEventListener('click', e => openTileMenu(e, tab.id));
    hdr.insertBefore(tthMenu, tthClose);
    hdr.addEventListener('click', e => {
      if (e.target.closest('.tth-close') || e.target.closest('.tth-zoom') || e.target.closest('.tth-menu')) return;
      activateTab(tab.id);
      try { if (tab.type === 'term') tab.term?.focus(); else if (tab.cm) tab.cm.focus(); } catch {}
    });
    // G7: dblclick anywhere on the header (not just the name) zooms the tile.
    hdr.addEventListener('dblclick', e => {
      if (e.target.closest('.tth-close') || e.target.closest('.tth-zoom') || e.target.closest('.tth-menu')) return;
      e.preventDefault();
      toggleTileZoom(tab.id);
    });
    tthName.addEventListener('click', e => { e.stopPropagation(); activateTab(tab.id); try { if (tab.type === 'term') tab.term?.focus(); else if (tab.cm) tab.cm.focus(); } catch {} });
    tthName.addEventListener('dblclick', e => { e.stopPropagation(); toggleTileZoom(tab.id); });
    tthName.addEventListener('keydown', e => {
      // Enter/Space on the name activates and focuses the terminal.
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); activateTab(tab.id); tab.term?.focus(); return; }
      // Enhancement: arrow keys move between tiles in grid order.
      if (e.key === 'ArrowRight' || e.key === 'ArrowDown' || e.key === 'ArrowLeft' || e.key === 'ArrowUp') {
        e.preventDefault();
        try {
          const live = tabs.filter(t => !t.closed && t.wrapper);
          const i = live.findIndex(t => t.id === tab.id);
          if (i === -1) return;
          const d = (e.key === 'ArrowRight' || e.key === 'ArrowDown') ? 1 : -1;
          const next = live[(i + d + live.length) % live.length];
          if (next) {
            activateTab(next.id);
            next.wrapper.querySelector('.tth-name')?.focus();
          }
        } catch {}
      }
    });
    tthZoom.addEventListener('click', e => {
      e.stopPropagation();
      toggleTileZoom(tab.id);
    });
    hdr.querySelector('.tth-close').addEventListener('click', e => {
      e.stopPropagation();
      closeTab(e, tab.id);
    });
    // Tile drag-reorder: the header is the handle (terminals/editors keep
    // native selection). Dropping on a tile reorders the strip + grid in sync.
    try {
      hdr.draggable = true;
      hdr.addEventListener('dragstart', e => {
        if (e.target.closest('button')) { e.preventDefault(); return; }
        try {
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData(TAB_DND_TYPE, String(tab.id));
          e.dataTransfer.setData('text/plain', 'webtun-tab:' + tab.id);
        } catch {}
        try { tab.wrapper.classList.add('tile-dragging'); } catch {}
      });
      hdr.addEventListener('dragend', () => {
        try { tab.wrapper.classList.remove('tile-dragging'); } catch {}
        try { clearTileDropMarks(); } catch {}
      });
      tab.wrapper.addEventListener('dragover', e => {
        try {
          const types = e.dataTransfer && e.dataTransfer.types;
          if (!types || Array.prototype.indexOf.call(types, TAB_DND_TYPE) === -1) return;
        } catch { return; }
        e.preventDefault();
        try { e.dataTransfer.dropEffect = 'move'; } catch {}
        try {
          const r = tab.wrapper.getBoundingClientRect();
          const after = (e.clientY - r.top) > r.height / 2;
          tab.wrapper.classList.toggle('tile-drop-after', after);
          tab.wrapper.classList.toggle('tile-drop-before', !after);
        } catch {}
      });
      tab.wrapper.addEventListener('dragleave', () => {
        try { tab.wrapper.classList.remove('tile-drop-before', 'tile-drop-after'); } catch {}
      });
      tab.wrapper.addEventListener('drop', e => {
        let after = false;
        try {
          const r = tab.wrapper.getBoundingClientRect();
          after = (e.clientY - r.top) > r.height / 2;
        } catch {}
        try { tab.wrapper.classList.remove('tile-drop-before', 'tile-drop-after'); } catch {}
        const fromId = tabDndId(e.dataTransfer);
        if (isNaN(fromId) || fromId === tab.id) return;
        e.preventDefault();
        reorderTabTo(fromId, tab.id, after);
      });
    } catch (e) { console.warn('tile DnD wiring failed:', e); }
    tab.wrapper.prepend(hdr);
    try { refreshTileHeader(tab); } catch {}
    try { syncMergedTileChrome(tab); } catch {}
  });
  try { syncTileActiveStates(); } catch {}
  // B3: a new/activated non-zoomed tab while zoomed would be invisible —
  // drop zoom so the active tab shows instead of an empty-looking grid.
  try {
    if (termWrap.classList.contains('has-tile-zoom')) {
      const zoomed = termWrap.querySelector('.term-wrapper.tile-zoomed');
      const active = tabs.find(t => t.id === activeTabId);
      if (!zoomed || (active && active.wrapper && !active.wrapper.classList.contains('tile-zoomed'))) clearTileZoom();
    }
  } catch {}
  // Tile view shows every tile at once, so mount the text tabs' editors here.
  // B9: cheap stay-live image tabs mount too. Heavy viewers stay single-live
  // and show their parked card rather than holding several docs in memory.
  // B5: background mounts are prompt-free and never abandon the tab — a large
  // file, differing draft, or failed read shows an inline review/error card
  // with retry instead of a modal or a vanishing tab.
  const refitAll = () => { try { refitTiles(); } catch (e) { console.warn(e); } };
  if (tilesMode) {
    // G6: lazy-mount — only tiles already in the viewport mount now; the rest
    // mount when scrolled into view (200px prefetch). Entering tiles with 10
    // unmounted files no longer fires 10 concurrent fetches + mode loads.
    const mountOne = (tab) => {
      try { unobserveTileMount(tab); } catch {}
      if (tab.closed || tab.cm || tab.bodyEl?.dataset.mounted) return Promise.resolve();
      return mountFileTab(tab, { background: true })
        .catch(e => console.warn('Tile mount failed:', e))
        .then(() => { try { scheduleRefitTiles(); } catch {} });
    };
    const candidates = tabs
      .filter(tab => tab.type === 'file' && !tab.closed && (tab.viewer === 'text' || tab.viewer === 'image') && !tab.cm && !tab.bodyEl?.dataset.mounted);
    let pending;
    try {
      const termRect = termWrap.getBoundingClientRect();
      const visible = [], hidden = [];
      candidates.forEach(tab => {
        try {
          const r = tab.wrapper?.getBoundingClientRect();
          if (r && r.bottom > termRect.top && r.top < termRect.bottom) visible.push(tab);
          else hidden.push(tab);
        } catch { visible.push(tab); }
      });
      pending = visible.map(mountOne);
      hidden.forEach(tab => { try { observeTileMount(tab); } catch {} });
    } catch {
      pending = candidates.map(mountOne);
    }
    // Refit after the mounts settle: a fixed 60ms fires before slow
    // fetch/mode-load finishes and leaves zero-size CodeMirror panes.
    Promise.allSettled(pending).then(() => requestAnimationFrame(refitAll));
  } else {
    try { disconnectTileMountObserver(); } catch {}
  }
  setTimeout(refitAll, 60);
}
// G6: offscreen tile mounts wait for scroll. One observer rooted at the tiles
// scroll container; entries mount once with a 200px prefetch margin.
let _tileMountObserver = null;
function observeTileMount(tab) {
  try {
    if (!tab || !tab.wrapper || tab.closed) return;
    if (typeof IntersectionObserver === 'undefined') {
      mountFileTab(tab, { background: true }).catch(e => console.warn('Tile mount failed:', e));
      return;
    }
    const termWrap = document.getElementById('terminals');
    if (!_tileMountObserver) {
      _tileMountObserver = new IntersectionObserver(entries => {
        entries.forEach(en => {
          if (!en.isIntersecting) return;
          try {
            const id = en.target?.dataset?.id;
            const t = tabs.find(x => String(x.id) === String(id));
            if (t && !t.closed && typeof tilesMode !== 'undefined' && tilesMode) {
              mountFileTab(t, { background: true })
                .catch(e => console.warn('Tile mount failed:', e))
                .then(() => { try { scheduleRefitTiles(); } catch {} });
            }
          } catch {}
          try { _tileMountObserver.unobserve(en.target); } catch {}
        });
      }, { root: termWrap, rootMargin: '200px' });
    }
    _tileMountObserver.observe(tab.wrapper);
  } catch (e) { console.warn('observeTileMount failed:', e); }
}
function unobserveTileMount(tab) {
  try { if (_tileMountObserver && tab?.wrapper) _tileMountObserver.unobserve(tab.wrapper); } catch {}
}
function disconnectTileMountObserver() {
  try { if (_tileMountObserver) _tileMountObserver.disconnect(); } catch {}
  _tileMountObserver = null;
}
// Per-tile broadcast exclude: opted-out terminals stay silent on broadcast.
function toggleBroadcastExclude(id) {
  const tab = getTabById(id);
  if (!tab || tab.type !== 'term') return;
  tab.broadcastExclude = !tab.broadcastExclude;
  try { refreshTileHeader(tab); } catch {}
  try { toast(tab.broadcastExclude ? `'${tab.title}' excluded from broadcast input` : `'${tab.title}' included in broadcast input`, 'info'); } catch {}
}
// Per-tile ⋯ menu: Rename, Restart session, Clear buffer, broadcast exclude
// (terminals only), Close others.
function openTileMenu(e, tabId) {
  if (e) { try { e.stopPropagation(); e.preventDefault(); } catch {} }
  closeTileMenu();
  const tab = tabs.find(t => t.id === tabId);
  if (!tab) return;
  let menu = document.getElementById('tile-menu');
  if (!menu) {
    menu = document.createElement('div');
    menu.id = 'tile-menu';
    menu.setAttribute('role', 'menu');
    document.body.appendChild(menu);
  }
  menu.innerHTML = '';
  const items = [
    { label: 'Rename', fn: () => { if (typeof promptTabRename === 'function') promptTabRename(tab.id); else if (typeof triggerTabRename === 'function') triggerTabRename(tab.id); } },
    { label: 'Restart session', fn: () => restartTabSession(tab.id) },
    { label: 'Clear buffer', fn: () => clearTabBuffer(tab.id) },
    tab.type === 'term' ? { label: tab.broadcastExclude ? 'Include in broadcast' : 'Exclude from broadcast', fn: () => toggleBroadcastExclude(tab.id) } : null,
    { label: 'Close other tabs', danger: true, fn: () => closeOtherTabs(tab.id) },
  ].filter(Boolean);
  items.forEach(it => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'tile-menu-item' + (it.danger ? ' danger' : '');
    b.setAttribute('role', 'menuitem');
    b.textContent = it.label;
    b.addEventListener('click', ev => {
      try { ev.stopPropagation(); } catch {}
      closeTileMenu();
      try { it.fn(); } catch (err) { console.warn('tile menu action failed:', err); }
    });
    menu.appendChild(b);
  });
  menu.style.display = 'block';
  const mw = menu.offsetWidth || 180, mh = menu.offsetHeight || 150;
  const cx = (e && e.clientX != null) ? e.clientX : (window.innerWidth - mw) / 2;
  const cy = (e && e.clientY != null) ? e.clientY : (window.innerHeight - mh) / 2;
  menu.style.left = Math.max(4, Math.min(cx, window.innerWidth - mw - 4)) + 'px';
  menu.style.top = Math.max(4, Math.min(cy, window.innerHeight - mh - 4)) + 'px';
  menu._tileMenuOutside = ev => { try { if (!menu.contains(ev.target)) closeTileMenu(); } catch {} };
  setTimeout(() => { try { document.addEventListener('click', menu._tileMenuOutside); } catch {} }, 0);
  menu._tileMenuKey = ev => {
    if (ev.key === 'Escape') { try { ev.stopPropagation(); } catch {} closeTileMenu(); }
  };
  try { document.addEventListener('keydown', menu._tileMenuKey); } catch {}
  try { menu.querySelector('.tile-menu-item')?.focus(); } catch {}
}
function closeTileMenu() {
  try {
    const menu = document.getElementById('tile-menu');
    if (!menu) return;
    menu.style.display = 'none';
    if (menu._tileMenuOutside) { try { document.removeEventListener('click', menu._tileMenuOutside); } catch {} menu._tileMenuOutside = null; }
    if (menu._tileMenuKey) { try { document.removeEventListener('keydown', menu._tileMenuKey); } catch {} menu._tileMenuKey = null; }
  } catch {}
}
// Tile drag-reorder target: move one tab before/after another, keeping the
// strip buttons and tile wrappers in `tabs` order.
function reorderTabTo(fromId, targetId, after) {
  if (fromId === targetId) return;
  const fromIdx = tabs.findIndex(t => t.id === fromId);
  if (fromIdx === -1) return;
  const [moved] = tabs.splice(fromIdx, 1);
  let targetIdx = tabs.findIndex(t => t.id === targetId);
  if (targetIdx === -1) { tabs.splice(fromIdx, 0, moved); return; }
  if (after) targetIdx++;
  tabs.splice(targetIdx, 0, moved);
  try {
    const bar = document.getElementById('tab-scroll');
    const targetTab = tabs.find(t => t.id === targetId);
    if (bar && moved.el && moved.el.parentNode === bar && targetTab?.el?.parentNode === bar) {
      bar.insertBefore(moved.el, after ? targetTab.el.nextSibling : targetTab.el);
    }
  } catch {}
  try { syncTileWrapperOrder(); } catch {}
  try { saveTabState(); } catch {}
  try { updateTabOverflow(); } catch {}
  try { refreshTileHeader(moved); } catch {}
}
function clearTileDropMarks() {
  try {
    document.querySelectorAll('#terminals .term-wrapper.tile-drop-before, #terminals .term-wrapper.tile-drop-after')
      .forEach(el => el.classList.remove('tile-drop-before', 'tile-drop-after'));
  } catch {}
}
// Merged file-tile chrome: a text tab's fte-bar carries zoom/close in tiles
// mode, so the separate 24px tile header is redundant — hide it to save 24px
// per tile. Only once the bar buttons exist; otherwise a failed mount would
// leave the tile with no close affordance at all.
function syncMergedTileChrome(tab) {
  try {
    if (!tab || !tab.wrapper) return;
    const hdr = tab.wrapper.querySelector('.term-tile-header');
    if (!hdr) return;
    const merged = typeof tilesMode !== 'undefined' && tilesMode && tab.type === 'file' && tab.viewer === 'text' && !!tab.fteZoomBtn;
    hdr.style.display = merged ? 'none' : '';
  } catch {}
}
function moveTabToEnd(fromId) {
  if (isNaN(fromId)) return;
  const fromIdx = tabs.findIndex(t => t.id === fromId);
  if (fromIdx === -1) return;
  const [moved] = tabs.splice(fromIdx, 1);
  tabs.push(moved);
  const bar = document.getElementById('tab-scroll');
  if (moved.el && moved.el.parentNode === bar) bar.appendChild(moved.el);
  try { if (typeof syncTileWrapperOrder === 'function') syncTileWrapperOrder(); } catch {}
  saveTabState();
  updateTabOverflow();
}

function setupTabBarDnD() {
  const bar = document.getElementById('tab-bar');
  const btn = document.getElementById('new-tab-btn');
  if (!bar || !btn) return;
  let dragEnterCount = 0;
  function setOver(el, v) { if (v) el.classList.add('drag-over'); else el.classList.remove('drag-over'); }
  bar.addEventListener('dragenter', e => { e.preventDefault(); dragEnterCount++; setOver(bar, true); });
  bar.addEventListener('dragleave', e => { dragEnterCount--; if (dragEnterCount <= 0) { dragEnterCount = 0; setOver(bar, false); } });
  bar.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; });
  bar.addEventListener('drop', e => {
    e.preventDefault(); dragEnterCount = 0; setOver(bar, false);
    moveTabToEnd(tabDndId(e.dataTransfer));
  });
  btn.addEventListener('dragenter', () => setOver(btn, true));
  btn.addEventListener('dragleave', () => setOver(btn, false));
  btn.addEventListener('dragover', e => { e.preventDefault(); e.dataTransfer.dropEffect = 'move'; });
  btn.addEventListener('drop', e => {
    e.preventDefault(); setOver(btn, false);
    moveTabToEnd(tabDndId(e.dataTransfer));
  });
}

// Declarative controls owned by this feature.
uiActions.register("click", {
  "scroll-tab-bar": function (event) { return scrollTabBar(-1); },
  "new-tab": function (event) { return newTab(); },
  "scroll-tab-bar-2": function (event) { return scrollTabBar(1); },
  "open-terminal-sessions-modal": function (event) { return openTerminalSessionsModal(); },
  "hide-tab-menus": function (event) { hideTabMenus();return openTerminalSessionsModal(); },
  "hide-tab-menus-2": function (event) { hideTabMenus();newTab(); },
  "hide-tab-menus-3": function (event) { hideTabMenus();newPreviewPrompt(); },
  "hide-tab-menus-4": function (event) { return hideTabMenus(); },
  "refresh-terminal-sessions-modal": function (event) { return refreshTerminalSessionsModal(); },
  "set-terminal-sessions-filter-all": function (event) { return setTerminalSessionsFilter('all'); },
  "set-terminal-sessions-filter-webtun": function (event) { return setTerminalSessionsFilter('webtun'); },
  "set-terminal-sessions-filter-external": function (event) { return setTerminalSessionsFilter('external'); },
  "clear-terminal-session-filters": function () {
    document.getElementById('term-sessions-search').value = '';
    setTerminalSessionsFilter('all');
    document.getElementById('term-sessions-search').focus();
  },
  "cycle-tiles-layout": function () { return cycleTilesLayout(); },
});
uiActions.register("input", {
  "filter-terminal-sessions-list": function (event) { return filterTerminalSessionsList(true); },
});
