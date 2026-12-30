// WebTun frontend - settings.js (settings UI, theme, sidebar, splits, wake.)

// ═══════════════════════════════════════════════════════
// SETTINGS
// ═══════════════════════════════════════════════════════
function loadSettings() {
  try {
    const s = JSON.parse(safeStorage.getItem('wt-settings'));
    if (s && typeof s === 'object' && !Array.isArray(s)) {
      if (typeof s.theme === 'string' && ['system','tokyonight','tokyo-night','light','catppuccin-latte','nord-light','solarized','gruvbox','dracula','monokai','oled','midnight-oled'].includes(s.theme)) settings.theme = s.theme;
      if (typeof s.fontSize === 'number' && s.fontSize >= 8 && s.fontSize <= 32) settings.fontSize = s.fontSize;
      if (typeof s.scrollback === 'number' && s.scrollback >= 100 && s.scrollback <= 50000) settings.scrollback = s.scrollback;
      if (typeof s.font === 'string') settings.font = s.font;
      if (typeof s.cursor === 'string' && ['block','underline','bar'].includes(s.cursor)) settings.cursor = s.cursor;
      if (typeof s.blink === 'boolean') settings.blink = s.blink;
      if (typeof s.bell === 'boolean') settings.bell = s.bell;
      if (typeof s.mobilekeys === 'boolean') settings.mobilekeys = s.mobilekeys;
      if (typeof s.confirmclose === 'boolean') settings.confirmclose = s.confirmclose;
      if (typeof s.datasaver === 'boolean') settings.datasaver = s.datasaver;
      if (typeof s.keepAwake === 'boolean') settings.keepAwake = s.keepAwake;
      if (typeof s.screensaver === 'boolean') settings.screensaver = s.screensaver;
      if (typeof s.screensaverMin === 'number' && s.screensaverMin >= 1 && s.screensaverMin <= 120) settings.screensaverMin = s.screensaverMin;
      if (typeof s.gitEnabled === 'boolean') settings.gitEnabled = s.gitEnabled;
      if (typeof s.gitSimple === 'boolean') settings.gitSimple = s.gitSimple;
      if (typeof s.sshEnabled === 'boolean') settings.sshEnabled = s.sshEnabled;
      if (typeof s.clipboardRead === 'boolean') settings.clipboardRead = s.clipboardRead;
      if (typeof s.clipboardWrite === 'boolean') settings.clipboardWrite = s.clipboardWrite;
      if (typeof s.passCtrlK === 'boolean') settings.passCtrlK = s.passCtrlK;
      if (typeof s.termRightClick === 'boolean') settings.termRightClick = s.termRightClick;
      if (typeof s.autostart === 'boolean') settings.autostart = s.autostart;
      if (typeof s.editorWrap === 'boolean') settings.editorWrap = s.editorWrap;
      if (typeof s.tabSize === 'number' && [2, 4, 8].includes(s.tabSize)) settings.tabSize = s.tabSize;
    }
  } catch(e) { console.warn(e); }
  const themeEl = document.getElementById('s-theme');
  if (themeEl) themeEl.value = settings.theme;
  try { applyTheme(settings.theme, false); } catch {}
  const fsEl = document.getElementById('s-fontsize');
  if (fsEl) fsEl.value = settings.fontSize;
  const sbEl = document.getElementById('s-scrollback');
  if (sbEl) sbEl.value = settings.scrollback;
  const fontEl = document.getElementById('s-font');
  if (fontEl) fontEl.value = settings.font;
  const curEl = document.getElementById('s-cursor');
  if (curEl) curEl.value = settings.cursor;
  const tsEl = document.getElementById('s-tabsize');
  if (tsEl) tsEl.value = String(settings.tabSize || 2);
  syncToggle('blink'); syncToggle('bell'); syncToggle('clipboardRead'); syncToggle('clipboardWrite'); syncToggle('passCtrlK'); syncToggle('mobilekeys'); syncToggle('confirmclose'); syncToggle('datasaver'); syncToggle('termRightClick'); syncToggle('screensaver'); syncToggle('gitEnabled'); syncToggle('gitSimple'); syncToggle('sshEnabled'); syncToggle('editorWrap');
  try { if (typeof applyEditorWrap === 'function') applyEditorWrap(settings.editorWrap, false); } catch {}
  try { if (typeof applyTabSize === 'function') applyTabSize(settings.tabSize || 2, false); } catch {}
  try { if (typeof applyGitEnabled === 'function') applyGitEnabled(); } catch {}
  try { if (typeof applyGitSimple === 'function') applyGitSimple(); } catch {}
  try { if (typeof applySshEnabled === 'function') applySshEnabled(); } catch {}
  try { updateThemeOptions(); } catch {}
  syncKeepAwakeUI();
  if (settings.keepAwake) { requestWakeLock().catch(() => {}); }
  if (isElectron) {
    document.querySelectorAll('.electron-only').forEach(el => el.style.display = '');
    window.electronAPI.getAutostart().then(enabled => {
      settings.autostart = enabled;
      syncToggle('autostart');
    }).catch(() => {});
  }
}

let _saveSettingsTimer = null;
function saveSettings(opts) {
  if (_saveSettingsTimer) clearTimeout(_saveSettingsTimer);
  _saveSettingsTimer = setTimeout(() => {
    _saveSettingsTimer = null;
    safeStorage.setItem('wt-settings', JSON.stringify(settings));
    if (!(opts && opts.fromSync) && window.wtSync && typeof window.wtSync.broadcastSettings === 'function') {
      try { window.wtSync.broadcastSettings(settings); } catch {}
    }
  }, 150);
}

const DEFAULT_SETTINGS = {
  theme: 'light', fontSize: 12, font: "'JetBrains Mono', 'SF Mono', 'Fira Code', Consolas, monospace",
  cursor: 'block', blink: true, scrollback: 5000, bell: false,
  mobilekeys: false, confirmclose: true, datasaver: false, autostart: false, keepAwake: false, termRightClick: true,
  screensaver: false, screensaverMin: 5, gitEnabled: true, gitSimple: true, sshEnabled: false,
  editorWrap: false, tabSize: 2,
  clipboardRead: false, // off: OSC 52 GET (program reads your clipboard) needs consent
  clipboardWrite: false, // off: OSC 52 SET (program writes your clipboard) needs consent
  passCtrlK: false // when true: Ctrl+K passes to terminal/TUI apps; Ctrl+Shift+K opens Finder
};


function saveSetting(k, v) { settings[k] = v; saveSettings(); }

function applyScreensaverMin(v) {
  v = Math.max(1, Math.min(120, Math.round(+v) || 5));
  settings.screensaverMin = v;
  saveSettings();
  document.getElementById('s-screensaver-min').value = v;
  // Only arm the idle countdown when the master screensaver toggle is on —
  // editing the duration with it off must not start the timer.
  if (settings.screensaver) {
    pokeScreensaver();
  }
}

function syncToggle(k) {
  const el = document.getElementById('s-' + k);
  if (el) {
    el.classList.toggle('on', !!settings[k]);
    el.setAttribute('aria-checked', String(!!settings[k]));
  }
}

function toggleSetting(k) {
  settings[k] = !settings[k];
  syncToggle(k);
  if (k === 'autostart') {
    if (isElectron) {
      window.electronAPI.setAutostart(settings.autostart).then(ok => {
        if (!ok) { settings.autostart = false; syncToggle('autostart'); saveSettings(); }
      }).catch(() => { settings.autostart = false; syncToggle('autostart'); saveSettings(); });
    }
    return;
  }
  saveSettings();
  if (k === 'mobilekeys') {
    // Turning the bar off must also clear any row the user had opened.
    if (!settings.mobilekeys) _ctrlRowOpen = false;
    if (typeof applyMobileKeyBarState === 'function') applyMobileKeyBarState();
  }
  if (k === 'bell' && settings.bell && 'Notification' in window && Notification.permission === 'default') {
    Notification.requestPermission();
  }
  if (k === 'datasaver') {
    if (settings.datasaver) {
      if (sysStatsTimer) { clearInterval(sysStatsTimer); sysStatsTimer = null; }
      try { stopSysIconPulse(); resetSysIcon(); } catch {}
      stopLpPulse();
    } else {
      try { startSysIconPulse(); } catch {}
      if (document.getElementById('launchpad')?.classList.contains('show')) startLpPulse();
      if (document.getElementById('sys-overlay').classList.contains('open')) {
        refreshSystemStats(true);
      }
    }
  }
  if (k === 'gitEnabled') {
    try { applyGitEnabled(); } catch {}
  }
  if (k === 'gitSimple') {
    try { applyGitSimple(); } catch {}
  }
  if (k === 'sshEnabled') {
    try { applySshEnabled(); } catch {}
    // Server-enforced master switch (teardown on OFF). Reverts on failure.
    try { if (typeof syncSshEnabledToServer === 'function') syncSshEnabledToServer(); } catch {}
  }
  if (k === 'editorWrap') {
    try { if (typeof applyEditorWrap === 'function') applyEditorWrap(settings.editorWrap, false); } catch {}
  }
  if (k === 'passCtrlK') {
    try { updatePaletteKbd(); } catch {}
  }
}

function applyGitSimple() {
  const panel = document.getElementById('git-panel');
  if (!panel) return;
  panel.classList.toggle('git-simple', settings.gitSimple === true);
  try { updateGitAdvToggle(); } catch {}
}
function toggleGitAdvanced() {
  if (typeof selectRailPane === 'function') selectRailPane('git', { forceOpen: true });
  const panel = document.getElementById('git-panel');
  if (!panel) return;
  panel.classList.add('open');
  panel.classList.toggle('show-rare');
  try { updateGitAdvToggle(); } catch {}
}
function updateGitAdvToggle() {
  const btn = document.getElementById('git-adv-toggle');
  const panel = document.getElementById('git-panel');
  if (!btn || !panel) return;
  const show = panel.classList.contains('show-rare');
  btn.textContent = show ? 'Show fewer' : 'Show advanced…';
  btn.setAttribute('aria-expanded', String(show));
  try { updateGitFootRow(); } catch {}
}
function updateGitFootRow() {
  const foot = document.getElementById('git-foot-row');
  const adv = document.getElementById('git-adv-toggle');
  if (!foot) return;
  let advShown = false;
  try { advShown = !!adv && getComputedStyle(adv).display !== 'none'; } catch {}
  const moreShown = !!foot.querySelector('.git-log-page');
  foot.style.display = (advShown || moreShown) ? '' : 'none';
}

function applySshEnabled() {
  // The header SSH button is always present, but dimmed while the feature is
  // off — the popup itself gates every control behind the same flag.
  const btn = document.getElementById('ssh-toggle');
  if (!btn) return;
  const on = settings.sshEnabled === true;
  btn.classList.toggle('ssh-off', !on);
  btn.setAttribute('aria-disabled', String(!on));
  btn.title = on
    ? 'SSH Access — on-demand keys for Termius & ssh'
    : 'SSH Access is off — enable it in Settings → Features';
}
function applyGitEnabled() {
  const section = document.getElementById('git-section');
  const note = document.getElementById('git-disabled-note');
  const railBtn = document.getElementById('rail-btn-git');
  const disabled = settings.gitEnabled === false;
  if (note) note.style.display = disabled ? '' : 'none';
  if (railBtn) railBtn.classList.toggle('is-muted', disabled);
  if (!section) return;
  if (disabled) {
    section.style.display = 'none';
    return;
  }
  section.style.display = '';
  try { if (typeof currentPath !== 'undefined' && currentPath) refreshGitPanel(currentPath, true); } catch {}
}

// Every element a modal sidebar/panel must block while it is open. #main is
// excluded because these panels are its children. #header stays interactive
// so the Settings toggle remains clickable while the panel is open (inert
// subtrees swallow event targets and corrupt the outside-click dismiss).
const BACKDROP_INERT_IDS = ['activity-rail', 'sidebar', 'content'];
function setBackdropInert(on) {
  for (const id of BACKDROP_INERT_IDS) {
    const el = document.getElementById(id);
    if (!el) continue;
    try { if (on) el.setAttribute('inert', ''); else el.removeAttribute('inert'); } catch {}
  }
}

// The drawers hide themselves with translateX(100%) alone, so while closed
// their ~200 Settings controls and the whole Notification Center stayed in
// the tab order — tabbing from the header walked all of it before reaching
// the workspace. inert removes them; the open helper reverses it so the
// slide-in transition still plays.
function setPanelInert(id, inert) {
  const el = document.getElementById(id);
  if (!el) return;
  try {
    if (inert) el.setAttribute('inert', '');
    else el.removeAttribute('inert');
  } catch {}
  el.setAttribute('aria-hidden', inert ? 'true' : 'false');
}
// Closed drawers start inert, before any script runs.
setPanelInert('settings-panel', true);
setPanelInert('notif-panel', true);

function openSettings(section) {
  const panel = document.getElementById('settings-panel');
  const isOpen = panel.classList.contains('open');
  const focusSection = (sec) => {
    if (typeof sec !== 'string' || !sec) return;
    selectSettingsCategory(sec);
  };
  if (isOpen && typeof section === 'string' && section) {
    focusSection(section);
    return;
  }
  // One right-side drawer at a time — the notification center yields to settings.
  try { closeNotifPanel(); } catch {}
  // Don't inert #main because the panel lives inside it — inert would disable
  // the panel itself. Inert the panel's visible siblings instead, so the
  // sidebar/header/tab strip can't be clicked or tabbed behind the dialog.
  if (!isOpen) {
    panel.classList.add('open');
    // The drawer is modal at every width (it inerts the workspace and traps
    // focus), so the scrim is no longer mobile-only — without it the drawer read
    // as a static third column while clicks silently did nothing.
    const scrim = document.getElementById('drawer-backdrop');
    if (scrim) { scrim.classList.add('active'); scrim.classList.toggle('desktop-modal', window.innerWidth > 768); }
    if (window.innerWidth <= 768 && typeof triggerHaptic === 'function') triggerHaptic('light');
    // Clear inert BEFORE focusing anything inside, or the focus call and the
    // focus trap both operate on an inert subtree.
    setPanelInert('settings-panel', false);
    setupSettingsSections();
    updateSecurityUI();
    try { refreshSessions(); } catch {}
    try { refreshLicense(); } catch {}
    // Tunnel ids change on auto-restart and dead rows otherwise linger until
    // reload — resync every time the panel opens, like sessions above.
    try { restoreTunnels(); } catch {}
    panel.setAttribute('aria-modal', 'true');
    panel.setAttribute('role', 'dialog');
    if (typeof section === 'string' && section) focusSection(section);
    // Defer inert + focus to next frame so panel transform can composite on GPU without reflowing sidebar/file-list
    requestAnimationFrame(() => {
      setBackdropInert(true);
      installFocusTrap(panel);
      const firstFocusable = panel.querySelector('select, button, input');
      if (firstFocusable) firstFocusable.focus({ preventScroll: true });
    });
    setTimeout(() => document.addEventListener('click', closeSettingsOnClickOutside, true), 50);
  } else {
    panel.classList.remove('open');
    panel.removeAttribute('aria-modal');
    setBackdropInert(false);
    setPanelInert('settings-panel', true);
    removeFocusTrap();
    document.removeEventListener('click', closeSettingsOnClickOutside, true);
    document.getElementById('drawer-backdrop')?.classList.remove('active', 'desktop-modal');
  }
}
function closeSettings() {
  const panel = document.getElementById('settings-panel');
  panel.classList.remove('open');
  panel.removeAttribute('aria-modal');
  setBackdropInert(false);
  setPanelInert('settings-panel', true);
  removeFocusTrap();
  document.removeEventListener('click', closeSettingsOnClickOutside, true);
  if (!document.getElementById('sidebar')?.classList.contains('mobile-open')) {
    document.getElementById('drawer-backdrop')?.classList.remove('active', 'desktop-modal');
  }
}
function closeSettingsOnClickOutside(e) {
  const panel = document.getElementById('settings-panel');
  const btn = document.getElementById('settings-btn');
  if (!panel.classList.contains('open')) { document.removeEventListener('click', closeSettingsOnClickOutside, true); return; }
  if (panel.contains(e.target) || (btn && btn.contains(e.target))) return;
  closeSettings();
}

// Collapsible settings groups — all closed by default, choice persisted per group.
let _settingsSecsSetup = false;
// Per-section SVG icons (12px, stroke) for the control-deck headers
const _secIcons = {
  security: '<rect x="3" y="11" width="18" height="11" rx="2"/><path d="M7 11V7a5 5 0 0 1 10 0v4"/>',
  appearance: '<path d="M12 2s6 6.5 6 11a6 6 0 0 1-12 0c0-4.5 6-11 6-11z"/>',
  terminal: '<polyline points="4 17 10 11 4 5"/><line x1="12" y1="19" x2="20" y2="19"/>',
  interface: '<line x1="3" y1="6" x2="21" y2="6"/><line x1="3" y1="12" x2="21" y2="12"/><line x1="3" y1="18" x2="21" y2="18"/><circle cx="9" cy="6" r="2.2"/><circle cx="15" cy="12" r="2.2"/><circle cx="7" cy="18" r="2.2"/>',
  tunnel: '<path d="M18 10h-1.26A8 8 0 1 0 9 20h9a5 5 0 0 0 0-10z"/>',
  system: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
  features: '<circle cx="18" cy="18" r="3"/><circle cx="6" cy="6" r="3"/><path d="M6 21V9a9 9 0 0 0 9 9"/>',
  reset: '<polyline points="23 4 23 10 17 10"/><path d="M20.49 15a9 9 0 1 1-2.12-9.36L23 10"/>',
  about: '<circle cx="12" cy="12" r="10"/><line x1="12" y1="16" x2="12" y2="12"/><line x1="12" y1="8" x2="12.01" y2="8"/>'
};
function paintSettingsSection(sec, open) {
  sec.classList.toggle('open', open);
  const heading = sec.querySelector('h3');
  const body = sec.querySelector('.settings-section-body');
  if (body) {
    body.inert = !open;
    body.setAttribute('aria-hidden', String(!open));
    heading?.setAttribute('aria-expanded', String(open));
  }
}
function setupSettingsSections() {
  if (_settingsSecsSetup) return;
  _settingsSecsSetup = true;
  document.querySelectorAll('#settings-panel .settings-section').forEach(sec => {
    // Static sections (e.g. About) stay open and untouched
    if (sec.hasAttribute('data-static')) return;
    const h3 = sec.querySelector('h3');
    if (!h3 || sec.dataset.secSetup) return;
    sec.dataset.secSetup = '1';
    const slug = sec.dataset.sec || h3.textContent.trim().toLowerCase().replace(/[^a-z0-9]+/g, '-');
    // Wrap body rows (everything after h3) in grid-animated body > inner
    const body = document.createElement('div');
    body.className = 'settings-section-body';
    body.id = 'settings-section-' + slug;
    h3.setAttribute('aria-controls', body.id);
    const inner = document.createElement('div');
    inner.className = 'settings-section-inner';
    [...sec.childNodes].forEach(n => { if (n !== h3) inner.appendChild(n); });
    body.appendChild(inner);
    sec.appendChild(body);
    // Section icon (inserted before title text / status pill)
    if (_secIcons[slug]) {
      const ico = document.createElement('span');
      ico.className = 'sec-ico';
      ico.setAttribute('aria-hidden', 'true');
      ico.innerHTML = '<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round">' + _secIcons[slug] + '</svg>';
      h3.insertBefore(ico, h3.firstChild);
    }
    // Chevron + toggle affordance on the header
    const chev = document.createElement('span');
    chev.className = 'sec-chev';
    chev.setAttribute('aria-hidden', 'true');
    chev.innerHTML = '<svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="9 18 15 12 9 6"/></svg>';
    h3.appendChild(chev);
    h3.setAttribute('role', 'button');
    h3.setAttribute('tabindex', '0');
    let open = false;
    try {
      const stored = safeStorage.getItem('wt-settings-sec-' + slug);
      if (stored === null && slug === 'security') open = true;
      else open = stored === 'true';
    } catch {}
    const paint = (v) => {
      paintSettingsSection(sec, v);
    };
    const apply = () => paint(open);
    sec._secApply = apply;
    sec._secSetOpen = (v) => { open = !!v; apply(); };
    const toggle = () => {
      if (sec._secPeeked) {
        // Click while peeked: pin it open instead of closing
        sec._secPeeked = false;
        open = true;
      } else {
        open = !open;
      }
      try { safeStorage.setItem('wt-settings-sec-' + slug, String(open)); } catch {}
      apply();
      if (open) syncSettingsNavActive(slug);
    };
    h3.addEventListener('click', toggle);
    h3.addEventListener('keydown', e => {
      if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); toggle(); }
    });
    // Hover-peek (mirrors bookmarks): auto-open on hover intent, auto-close
    // on leave. Click/Enter/Space while peeked pins the section open.
    let _secHoverTimer = null;
    sec.addEventListener('mouseenter', () => {
      clearTimeout(_secHoverTimer);
      if (sec.classList.contains('open')) return;
      if (window.matchMedia && window.matchMedia('(hover: none)').matches) return;
      const si = document.getElementById('settings-search');
      if (si && si.value.trim()) return; // search owns visibility while filtering
      _secHoverTimer = setTimeout(() => {
        if (!sec.classList.contains('open')) { sec._secPeeked = true; paint(true); }
      }, 110);
    });
    sec.addEventListener('mouseleave', () => {
      clearTimeout(_secHoverTimer);
      if (!sec._secPeeked) return;
      sec._secPeeked = false;
      apply(); // restore persisted open/closed state
    });
    apply();
  });
  // Live search filter (wired once)
  const si = document.getElementById('settings-search');
  if (si && !si.dataset.wired) {
    si.dataset.wired = '1';
    si.addEventListener('input', () => filterSettings(si.value));
    si.addEventListener('keydown', e => {
      if (e.key === 'Escape') { e.stopPropagation(); si.value = ''; filterSettings(''); si.blur(); }
    });
  }
  // Wire WAI-ARIA keyboard navigation on #settings-nav tablist
  const nav = document.getElementById('settings-nav');
  if (nav && !nav.dataset.wired) {
    nav.dataset.wired = '1';
    nav.addEventListener('keydown', e => {
      const items = [...nav.querySelectorAll('.settings-nav-item')];
      if (!items.length) return;
      const idx = items.indexOf(document.activeElement);
      if (idx < 0) return;
      let next = -1;
      if (e.key === 'ArrowDown' || e.key === 'ArrowRight') next = (idx + 1) % items.length;
      else if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') next = (idx - 1 + items.length) % items.length;
      else if (e.key === 'Home') next = 0;
      else if (e.key === 'End') next = items.length - 1;
      if (next >= 0) {
        e.preventDefault();
        items[next].focus();
        selectSettingsCategory(items[next].dataset.settingsCat);
      }
    });
  }
  // Sync initial active nav item to the first open section (defaults to security)
  const firstOpen = document.querySelector('#settings-panel .settings-section.open[data-sec]');
  syncSettingsNavActive(firstOpen ? firstOpen.dataset.sec : 'security');
}

function syncSettingsNavActive(cat) {
  if (!cat) return;
  document.querySelectorAll('#settings-nav .settings-nav-item').forEach(btn => {
    const active = btn.dataset.settingsCat === cat;
    btn.classList.toggle('active', active);
    btn.setAttribute('aria-selected', String(active));
  });
}

function selectSettingsCategory(cat) {
  if (!cat) return;
  const panel = document.getElementById('settings-panel');
  if (!panel) return;
  // Clear active search so category selection works cleanly
  const si = document.getElementById('settings-search');
  if (si && si.value.trim()) {
    si.value = '';
    filterSettings('');
  }
  const target = panel.querySelector(`.settings-section[data-sec="${cat}"]`);
  if (!target) return;
  panel.querySelectorAll('.settings-section[data-sec]').forEach(sec => {
    if (sec.hasAttribute('data-static')) return;
    const isTarget = sec === target;
    if (typeof sec._secSetOpen === 'function') sec._secSetOpen(isTarget);
    else paintSettingsSection(sec, isTarget);
    try { safeStorage.setItem('wt-settings-sec-' + sec.dataset.sec, String(isTarget)); } catch {}
  });
  syncSettingsNavActive(cat);
  setTimeout(() => {
    try { target.scrollIntoView({ behavior: 'smooth', block: 'start' }); } catch {}
  }, 40);
}
// Pre-search expansion snapshot: filterSettings adds .open while matching,
// so clearing must restore the exact prior states (not just persisted ones,
// which miss hover-peeks).
let _preSearchSectionStates = new Map();
let _preSearchChildDisplay = new Map();
function filterSettings(q) {
  q = (q || '').trim().toLowerCase();
  const secs = [...document.querySelectorAll('#settings-panel .settings-section')];
  if (q && _preSearchSectionStates.size === 0) {
    secs.forEach(s => _preSearchSectionStates.set(s, s.classList.contains('open')));
  }
  let anyVisible = false;
  secs.forEach(sec => {
    const h3 = sec.querySelector('h3');
    if (!q) {
      sec.style.display = '';
      const inner = sec.querySelector('.settings-section-inner');
      const kids = inner ? [...inner.children] : [...sec.children].filter(el => el.tagName !== 'H3');
      kids.forEach(ch => {
        if (_preSearchChildDisplay.has(ch)) ch.style.display = _preSearchChildDisplay.get(ch);
      });
      if (_preSearchSectionStates.has(sec)) {
        paintSettingsSection(sec, _preSearchSectionStates.get(sec));
      } else if (sec._secApply) sec._secApply();
      anyVisible = true;
      return;
    }
    const titleHit = h3 && h3.textContent.toLowerCase().includes(q);
    const inner = sec.querySelector('.settings-section-inner');
    const kids = inner ? [...inner.children] : [...sec.querySelectorAll(':scope > div:not(.settings-section-body)')];
    let show = !!titleHit;
    kids.forEach(ch => {
      if (!_preSearchChildDisplay.has(ch)) _preSearchChildDisplay.set(ch, ch.style.display);
      const text = (ch.textContent || '').toLowerCase();
      const kw = ((ch.dataset && ch.dataset.keywords) || '').toLowerCase();
      const hit = !!titleHit || text.includes(q) || (!!kw && kw.includes(q));
      const eligible = _preSearchChildDisplay.get(ch) !== 'none';
      ch.style.display = hit && eligible ? '' : 'none';
      if (hit && eligible) show = true;
    });
    if (show) { sec.style.display = ''; paintSettingsSection(sec, true); anyVisible = true; }
    else sec.style.display = 'none';
  });
  if (!q) { _preSearchSectionStates.clear(); _preSearchChildDisplay.clear(); }
  document.getElementById('settings-no-match').style.display = anyVisible ? 'none' : 'block';
}
const FREE_THEMES = ['system', 'light'];
function applyTheme(theme, save = true, opts = null) {
  // Free plan (when caps are enforced) only gets system + light themes.
  const enforce = window.licenseEnforce === true;
  const plan = window.licensePlan || 'free';
  if (enforce && plan === 'free' && !FREE_THEMES.includes(theme)) {
    if (save) { try { toast('Additional themes require a Pro or Team license', 'warning'); } catch {} }
    theme = FREE_THEMES.includes(settings.theme) ? settings.theme : 'light';
  }
  let resolved = theme;
  if (theme === 'tokyo-night') resolved = 'tokyonight';
  if (theme === 'system') {
    resolved = window.matchMedia('(prefers-color-scheme: dark)').matches ? 'dracula' : 'light';
  }
  document.documentElement.dataset.theme = resolved;
  if (document.body) document.body.dataset.theme = resolved;
  settings.theme = theme;
  const sel = document.getElementById('s-theme');
  if (sel) sel.value = theme;
  tabs.forEach(t => {
    if (t.term) {
      t.term.options.theme = getXtermTheme();
      t.term.options.selectionTheme = getXtermSelectionTheme();
      try { t.term.clearTextureAtlas?.(); } catch {}
      try { t.term.refresh(0, t.term.rows - 1); } catch {}
    }
  });
  const themeColor = getComputedStyle(document.documentElement || document.body).getPropertyValue('--bg2').trim();
  const meta = document.querySelector('meta[name="theme-color"]');
  if (meta && themeColor) meta.content = themeColor;
  if (typeof syncPinThemeBtn === 'function') syncPinThemeBtn();
  if (save) {
    saveSettings(opts);
    if (!(opts && opts.fromSync) && window.wtSync && typeof window.wtSync.broadcastTheme === 'function') {
      try { window.wtSync.broadcastTheme(theme); } catch {}
    }
  }
}

function updateThemeOptions() {
  const sel = document.getElementById('s-theme');
  if (!sel) return;
  const enforce = window.licenseEnforce === true;
  const plan = window.licensePlan || 'free';
  const gated = enforce && plan === 'free';
  Array.from(sel.options).forEach(opt => {
    const isFree = FREE_THEMES.includes(opt.value);
    opt.disabled = gated && !isFree;
    // manage (Pro) suffix
    const base = opt.value === 'catppuccin-latte' ? 'Catppuccin Latte'
      : opt.value === 'nord-light' ? 'Nord Light'
      : opt.value === 'tokyonight' ? 'Tokyo Night'
      : opt.value === 'solarized' ? 'Solarized Dark'
      : opt.value === 'gruvbox' ? 'Gruvbox'
      : opt.value === 'dracula' ? 'Dracula'
      : opt.value === 'monokai' ? 'Monokai'
      : opt.value === 'oled' ? 'Midnight OLED'
      : opt.value.charAt(0).toUpperCase() + opt.value.slice(1);
    opt.textContent = (gated && !isFree) ? base + ' (Pro)' : base;
  });
  // reset selection if current is gated
  if (gated && !FREE_THEMES.includes(settings.theme)) {
    settings.theme = 'light';
    try { applyTheme('light', false); } catch {}
    sel.value = 'light';
  }
}

function applyFontSize(size) {
  size = Math.max(8, Math.min(32, Number(size) || 12));
  settings.fontSize = size;
  // Clamped value written back so the input never shows an unvalidated number.
  try {
    const el = document.getElementById('s-fontsize');
    if (el && document.activeElement !== el) el.value = String(size);
  } catch {}
  tabs.forEach(t => { if (t.term) { t.term.options.fontSize = size; fitTerm(t); } });
  saveSettings();
}

function applyScrollback(lines) {
  lines = Math.max(100, Math.min(50000, Number(lines) || 1000));
  settings.scrollback = lines;
  try {
    const el = document.getElementById('s-scrollback');
    if (el && document.activeElement !== el) el.value = String(lines);
  } catch {}
  tabs.forEach(t => { if (t.term) t.term.options.scrollback = lines; });
  saveSettings();
}

function applyFont(font) {
  settings.font = font;
  tabs.forEach(t => { if (t.term) { t.term.options.fontFamily = font; fitTerm(t); } });
  saveSettings();
}

function applyCursor(style) {
  settings.cursor = style;
  tabs.forEach(t => { if (t.term) t.term.options.cursorStyle = style; });
  saveSettings();
}

// ═══════════════════════════════════════════════════════
// SIDEBAR
// ═══════════════════════════════════════════════════════
// Single source of truth for collapsed state across mobile/desktop, persisted
// so a resize between breakpoints can't desync the toggle.
let sidebarOpen = (() => { try { const v = safeStorage.getItem('wt-sidebar-collapsed'); if (v !== null) return v !== 'true'; } catch {} try { return window.innerWidth > 768; } catch { return true; } })();
function applySidebarState() {
  const sb = document.getElementById('sidebar');
  if (!sb) return;
  const isMobile = window.innerWidth <= 768;
  if (isMobile) {
    sb.classList.remove('hidden');
    sb.classList.toggle('mobile-open', sidebarOpen);
    const backdrop = document.getElementById('drawer-backdrop');
    if (backdrop) backdrop.classList.toggle('active', sidebarOpen);
    const mnavExplorer = document.getElementById('mnav-explorer');
    if (mnavExplorer) mnavExplorer.classList.toggle('active', sidebarOpen);
  } else {
    sb.classList.remove('mobile-open');
    sb.classList.toggle('hidden', !sidebarOpen);
    // Don't clear the scrim if a modal drawer is currently using it.
    if (!document.getElementById('settings-panel')?.classList.contains('open') &&
        !document.getElementById('notif-panel')?.classList.contains('open')) {
      document.getElementById('drawer-backdrop')?.classList.remove('active', 'desktop-modal');
    }
    const mnavExplorer = document.getElementById('mnav-explorer');
    if (mnavExplorer) mnavExplorer.classList.remove('active');
  }
  try { safeStorage.setItem('wt-sidebar-collapsed', String(!sidebarOpen)); } catch {}
  try { syncActivityRailUI(); } catch {}
}

// ═══════════════════════════════════════════════════════
// ACTIVITY RAIL (Files · Git · Services · Snippets)
// ═══════════════════════════════════════════════════════
const RAIL_PANES = ['files', 'git', 'services', 'snippets'];
let activeRailPane = (() => {
  try {
    const v = safeStorage.getItem('wt-rail-pane');
    if (RAIL_PANES.includes(v)) return v;
  } catch {}
  return 'files';
})();

function syncActivityRailUI() {
  const sb = document.getElementById('sidebar');
  if (sb) sb.dataset.activePane = activeRailPane;
  document.querySelectorAll('#activity-rail .rail-btn[data-rail]').forEach(btn => {
    const isSelected = btn.dataset.rail === activeRailPane;
    btn.classList.toggle('active', isSelected && sidebarOpen);
    btn.setAttribute('aria-selected', String(isSelected));
  });
  document.querySelectorAll('.sidebar-mobile-rail .mrail-btn[data-rail]').forEach(btn => {
    const isSelected = btn.dataset.rail === activeRailPane;
    btn.classList.toggle('active', isSelected);
    btn.setAttribute('aria-selected', String(isSelected));
  });
  RAIL_PANES.forEach(p => {
    const el = document.getElementById('rail-pane-' + p);
    if (el) el.classList.toggle('active', p === activeRailPane);
  });
  const toggleBtn = document.getElementById('sidebar-toggle');
  if (toggleBtn) toggleBtn.classList.toggle('active', sidebarOpen);
}

function selectRailPane(pane, opts = {}) {
  if (!RAIL_PANES.includes(pane)) return;
  const isMobile = window.innerWidth <= 768;
  const samePane = pane === activeRailPane;
  if (!isMobile && !opts.forceOpen && samePane && sidebarOpen) {
    toggleSidebar();
    return;
  }
  activeRailPane = pane;
  try { safeStorage.setItem('wt-rail-pane', pane); } catch {}
  if (!sidebarOpen && (!isMobile || opts.forceOpen)) {
    sidebarOpen = true;
    const sb = document.getElementById('sidebar');
    if (sb && !isMobile) sb.style.width = sb._savedWidth || '';
    applySidebarState();
    setTimeout(() => { const t = typeof getActiveTab === 'function' ? getActiveTab() : null; try { fitTerm(t); } catch {} }, 220);
  } else {
    syncActivityRailUI();
  }
  if (pane === 'git') {
    const gp = document.getElementById('git-panel');
    if (gp) gp.classList.add('open');
    try { if (typeof gitOpen !== 'undefined') gitOpen = true; } catch {}
    try { if (typeof refreshGitPanel === 'function' && typeof currentPath !== 'undefined' && currentPath) refreshGitPanel(currentPath, true); } catch {}
  } else if (pane === 'services') {
    try { if (typeof refreshServicesList === 'function') refreshServicesList(); } catch {}
  } else if (pane === 'snippets') {
    try { if (typeof renderRailSnippets === 'function') renderRailSnippets(); } catch {}
  }
}

try { syncActivityRailUI(); } catch {}

// ═══════════════════════════════════════════════════════
// POPOVER MENUS (Tab Strip More & Editor More)
// ═══════════════════════════════════════════════════════
function closeTabMoreMenu() {
  const menu = document.getElementById('tab-more-menu');
  const btn = document.getElementById('tab-more-btn');
  if (menu) menu.classList.remove('open');
  if (btn) { btn.classList.remove('active'); btn.setAttribute('aria-expanded', 'false'); }
  if (window.innerWidth <= 768) {
    const backdrop = document.getElementById('drawer-backdrop');
    if (backdrop && !document.getElementById('sidebar')?.classList.contains('mobile-open') && !document.getElementById('settings-panel')?.classList.contains('open') && !document.getElementById('tab-list-menu')?.offsetParent && !document.getElementById('more-menu')?.classList.contains('open') && !document.getElementById('editor-more-menu')?.classList.contains('open')) {
      backdrop.classList.remove('active', 'desktop-modal');
    }
  }
  document.removeEventListener('click', _closeTabMoreOnOutside, true);
}
function _closeTabMoreOnOutside(e) {
  const menu = document.getElementById('tab-more-menu');
  const btn = document.getElementById('tab-more-btn');
  if (!menu || !menu.classList.contains('open')) { document.removeEventListener('click', _closeTabMoreOnOutside, true); return; }
  if (btn && btn.contains(e.target)) return;
  if (menu.contains(e.target)) {
    if (e.target.closest('.pm-item')) setTimeout(closeTabMoreMenu, 0);
    return;
  }
  closeTabMoreMenu();
}
function toggleTabMoreMenu(e) {
  if (e) { try { e.preventDefault(); e.stopPropagation(); } catch {} }
  const menu = document.getElementById('tab-more-menu');
  const btn = document.getElementById('tab-more-btn');
  if (!menu) return;
  if (menu.classList.contains('open')) { closeTabMoreMenu(); return; }
  try { if (typeof hideAllCtxMenus === 'function') hideAllCtxMenus(); } catch {}
  if (window.innerWidth <= 768) {
    menu.classList.remove('align-left');
    document.getElementById('drawer-backdrop')?.classList.add('active');
  } else if (btn) {
    const r = btn.getBoundingClientRect();
    menu.classList.toggle('align-left', r.right < 210);
  }
  menu.classList.add('open');
  if (btn) { btn.classList.add('active'); btn.setAttribute('aria-expanded', 'true'); }
  setTimeout(() => document.addEventListener('click', _closeTabMoreOnOutside, true), 0);
}

function closeEditorMoreMenu() {
  const menu = document.getElementById('editor-more-menu');
  const btn = document.getElementById('editor-more-btn');
  if (menu) menu.classList.remove('open', 'flip-up');
  if (btn) { btn.classList.remove('active'); btn.setAttribute('aria-expanded', 'false'); }
  if (window.innerWidth <= 768) {
    const backdrop = document.getElementById('drawer-backdrop');
    if (backdrop && !document.getElementById('sidebar')?.classList.contains('mobile-open') && !document.getElementById('settings-panel')?.classList.contains('open') && !document.getElementById('tab-list-menu')?.offsetParent && !document.getElementById('more-menu')?.classList.contains('open')) {
      backdrop.classList.remove('active', 'desktop-modal');
    }
  }
  document.removeEventListener('click', _closeEditorMoreOnOutside, true);
}
function _closeEditorMoreOnOutside(e) {
  const menu = document.getElementById('editor-more-menu');
  const btn = document.getElementById('editor-more-btn');
  if (!menu || !menu.classList.contains('open')) { document.removeEventListener('click', _closeEditorMoreOnOutside, true); return; }
  if (btn && btn.contains(e.target)) return;
  if (menu.contains(e.target)) {
    if (e.target.closest('.pm-item')) setTimeout(closeEditorMoreMenu, 0);
    return;
  }
  closeEditorMoreMenu();
}
function toggleEditorMoreMenu(e) {
  if (e) { try { e.preventDefault(); e.stopPropagation(); } catch {} }
  const menu = document.getElementById('editor-more-menu');
  const btn = document.getElementById('editor-more-btn');
  if (!menu) return;
  if (menu.classList.contains('open')) { closeEditorMoreMenu(); return; }
  try { if (typeof hideAllCtxMenus === 'function') hideAllCtxMenus(); } catch {}
  if (window.innerWidth <= 768) {
    menu.classList.remove('flip-up');
    document.getElementById('drawer-backdrop')?.classList.add('active');
  } else if (btn) {
    const r = btn.getBoundingClientRect();
    menu.classList.toggle('flip-up', r.bottom + 260 > window.innerHeight && r.top > 260);
  }
  menu.classList.add('open');
  if (btn) { btn.classList.add('active'); btn.setAttribute('aria-expanded', 'true'); }
  setTimeout(() => document.addEventListener('click', _closeEditorMoreOnOutside, true), 0);
}
let _sidebarResizeWired = false;
function wireSidebarResizeSync() {
  if (_sidebarResizeWired) return;
  _sidebarResizeWired = true;
  let _sbResizeT = null;
  window.addEventListener('resize', () => {
    clearTimeout(_sbResizeT);
    _sbResizeT = setTimeout(() => {
      try { applySidebarState(); } catch {}
      try { applySidebarWidthToViewport(); } catch {}
    }, 120);
  });
}
wireSidebarResizeSync();
// Honor a persisted collapsed state on boot without forcing mobile open.
try { if (safeStorage.getItem('wt-sidebar-collapsed') === 'true') applySidebarState(); } catch {}
function toggleSidebar() {
  if (typeof triggerHaptic === 'function') triggerHaptic('light');
  const sb = document.getElementById('sidebar');
  sidebarOpen = !sidebarOpen;
  if (!sb) { try { safeStorage.setItem('wt-sidebar-collapsed', String(!sidebarOpen)); } catch {} return; }
  if (window.innerWidth <= 768) {
    applySidebarState();
  } else {
    if (!sidebarOpen) {
      sb._savedWidth = sb.style.width || '';
      sb.style.width = '';
    } else {
      sb.style.width = sb._savedWidth || '';
    }
    applySidebarState();
    setTimeout(() => { const t = typeof getActiveTab === 'function' ? getActiveTab() : null; try { fitTerm(t); } catch(e) { console.warn(e); } }, 220);
  }
}

let moreMenuOpen = false;
function closeMoreMenu() {
  const menu = document.getElementById('more-menu');
  const btn = document.getElementById('more-btn');
  const mbtn = document.getElementById('mnav-more');
  if (menu) menu.classList.remove('open');
  if (btn) btn.classList.remove('active');
  if (mbtn) mbtn.classList.remove('active');
  document.removeEventListener('click', closeMoreMenuOnClickOutside, true);
  if (window.innerWidth <= 768) {
    const backdrop = document.getElementById('drawer-backdrop');
    if (backdrop && !document.getElementById('sidebar')?.classList.contains('mobile-open') && !document.getElementById('settings-panel')?.classList.contains('open') && !document.getElementById('tab-list-menu')?.offsetParent) {
      backdrop.classList.remove('active');
    }
  }
  moreMenuOpen = false;
}
function closeMoreMenuOnClickOutside(e) {
  const menu = document.getElementById('more-menu');
  const btn = document.getElementById('more-btn');
  const mbtn = document.getElementById('mnav-more');
  if (menu && menu.contains(e.target)) return;
  if (btn && btn.contains(e.target)) return;
  if (mbtn && mbtn.contains(e.target)) return;
  closeMoreMenu();
}
function toggleMoreMenu(e) {
  if (e) {
    try { e.preventDefault(); e.stopPropagation(); } catch {}
  }
  if (moreMenuOpen) { closeMoreMenu(); return; }
  try { if (typeof hideTabMenus === 'function') hideTabMenus(); } catch {}
  try { if (typeof hideAllCtxMenus === 'function') hideAllCtxMenus(); } catch {}
  moreMenuOpen = true;
  const menu = document.getElementById('more-menu');
  const btn = document.getElementById('more-btn');
  const mbtn = document.getElementById('mnav-more');
  if (menu) menu.classList.add('open');
  if (btn) btn.classList.add('active');
  if (mbtn) mbtn.classList.add('active');
  if (window.innerWidth <= 768 && typeof triggerHaptic === 'function') triggerHaptic('light');
  setTimeout(() => {
    document.addEventListener('click', closeMoreMenuOnClickOutside, true);
    const first = menu && menu.querySelector('.mm-item');
    if (first) first.focus();
  }, 0);
}


function updateSidebarNarrowClass() {
  const sb = document.getElementById('sidebar');
  if (!sb) return;
  sb.classList.toggle('narrow', sb.clientWidth < 220);
}

// The class used to be applied only from the resize handler and from
// restoreSidebarWidth(), which returns early when nothing is stored — so a
// fresh load never had it, and the toolbar flipped layout mid-session.
// An observer tracks the real width however it got there.
function setupSidebarNarrowObserver() {
  const sb = document.getElementById('sidebar');
  if (!sb || typeof ResizeObserver !== 'function') return;
  const ro = new ResizeObserver(updateSidebarNarrowClass);
  ro.observe(sb);
  window._cleanups?.push(() => ro.disconnect());
  updateSidebarNarrowClass();
}

// The tablet range has its own sidebar width, but JS wrote an inline width
// (from dragging, or from a restored value) which beats both media queries and
// left a 500px sidebar on a 900px window. Clearing the inline width above the
// breakpoint hands control back to CSS; below it we clamp and also update
// --sidebar-w, which the horizontal editor split reads for its max-width.
function applySidebarWidthToViewport() {
  const sb = document.getElementById('sidebar');
  if (!sb || window.innerWidth <= 768) return;
  const TABLET_MAX = 200;
  if (window.innerWidth <= 1023) {
    const current = sb.clientWidth || parseInt(safeStorage.getItem('wt-sidebar-width') || '', 10) || TABLET_MAX;
    if (current > TABLET_MAX) {
      sb.style.width = TABLET_MAX + 'px';
      document.documentElement.style.setProperty('--sidebar-w', TABLET_MAX + 'px');
      try { fitTerm(getActiveTab()); } catch {}
    }
  } else if (sb.style.width) {
    // Above the tablet range the desktop default should govern again.
    const stored = parseInt(safeStorage.getItem('wt-sidebar-width') || '', 10);
    if (stored) {
      const clamped = Math.max(150, Math.min(600, stored));
      sb.style.width = clamped + 'px';
      document.documentElement.style.setProperty('--sidebar-w', clamped + 'px');
    } else {
      sb.style.width = '';
      document.documentElement.style.removeProperty('--sidebar-w');
    }
    try { fitTerm(getActiveTab()); } catch {}
  }
}

function setupSidebarResize() {
  const handle = document.querySelector('.sidebar-resize-handle');
  const sidebar = document.getElementById('sidebar');
  if (!handle || !sidebar) return;
  let isResizing = false;
  function startResize(e) {
    if (window.innerWidth <= 768) return;
    e.preventDefault();
    isResizing = true;
    sidebar.classList.add('dragging');
    document.body.style.cursor = 'col-resize';
    document.body.style.userSelect = 'none';
    document.addEventListener('mousemove', doResize);
    document.addEventListener('mouseup', stopResize);
    document.addEventListener('touchmove', doResize, { passive: false });
    document.addEventListener('touchend', stopResize);
  }
  function doResize(e) {
    if (!isResizing) return;
    const clientX = e.clientX || (e.touches && e.touches[0].clientX);
    if (!clientX) return;
    const railOffset = sidebar.getBoundingClientRect().left || 0;
    const width = Math.max(180, Math.min(600, clientX - railOffset));
    sidebar.style.width = width + 'px';
    document.documentElement.style.setProperty('--sidebar-w', width + 'px');
    updateSidebarNarrowClass();
    setTimeout(() => { const t = getActiveTab(); try { fitTerm(t); } catch(e) { console.warn(e); } }, 50);
  }
  function stopResize() {
    if (!isResizing) return;
    isResizing = false;
    sidebar.classList.remove('dragging');
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    document.removeEventListener('mousemove', doResize);
    document.removeEventListener('mouseup', stopResize);
    document.removeEventListener('touchmove', doResize);
    document.removeEventListener('touchend', stopResize);
    try { safeStorage.setItem('wt-sidebar-width', String(sidebar.offsetWidth)); } catch(e) { console.warn(e); }
  }
  handle.addEventListener('mousedown', startResize);
  handle.addEventListener('touchstart', startResize, { passive: false });
}

function restoreSidebarWidth() {
  if (window.innerWidth <= 768) return;
  try {
    const savedW = safeStorage.getItem('wt-sidebar-width');
    if (savedW) {
      const w = Math.max(150, Math.min(600, parseInt(savedW)));
      if (w) {
        const sidebar = document.getElementById('sidebar');
        if (sidebar) {
          sidebar.style.width = w + 'px';
          document.documentElement.style.setProperty('--sidebar-w', w + 'px');
          updateSidebarNarrowClass();
        }
      }
    }
  } catch(e) { console.warn(e); }
}

// ═══════════════════════════════════════════════════════
// EDITOR PANEL TOOLBAR DENSITY
// ═══════════════════════════════════════════════════════
// The toolbar needs roughly 350px but the panel defaults to 300px and
// #editor-view clips its overflow, so Save used to disappear. Below the
// threshold the optional toggles are dropped instead of clipping the primary
// action. Width comes from the observer, so it tracks dragging, the split
// orientation, and the panel being docked into a file tab.
function setupEditorToolbarDensity() {
  const view = document.getElementById('editor-view');
  if (!view) return;
  const apply = () => {
    const w = view.getBoundingClientRect().width;
    view.classList.toggle('compact', w > 0 && w < 420);
  };
  if (typeof ResizeObserver === 'function') {
    const ro = new ResizeObserver(apply);
    ro.observe(view);
    window._cleanups?.push(() => ro.disconnect());
  } else {
    window.addEventListener('resize', apply);
    window._cleanups?.push(() => window.removeEventListener('resize', apply));
  }
  apply();
}

// ═══════════════════════════════════════════════════════
// EDITOR RESIZE
// ═══════════════════════════════════════════════════════
function setupEditorResize() {
  const handle = document.getElementById('editor-resize-handle');
  if (!handle) return;
  let isResizing = false;
  let startPos = 0;
  let startSize = 0;

  function isHorizontal() {
    const area = document.getElementById('editor-split-area');
    return area && area.classList.contains('horizontal');
  }

  function startResize(e) {
    if (window.innerWidth <= 768) return;
    e.preventDefault();
    isResizing = true;
    const horiz = isHorizontal();
    startPos = horiz
      ? (e.clientX || (e.touches && e.touches[0].clientX))
      : (e.clientY || (e.touches && e.touches[0].clientY));
    startSize = parseInt(document.documentElement.style.getPropertyValue('--editor-size')) || (horiz ? 400 : 300);
    document.body.style.cursor = horiz ? 'col-resize' : 'row-resize';
    document.body.style.userSelect = 'none';
    document.addEventListener('mousemove', doResize);
    document.addEventListener('mouseup', stopResize);
    document.addEventListener('touchmove', doResize, { passive: false });
    document.addEventListener('touchend', stopResize);
  }

  function doResize(e) {
    if (!isResizing) return;
    const horiz = isHorizontal();
    const clientPos = horiz
      ? (e.clientX || (e.touches && e.touches[0].clientX))
      : (e.clientY || (e.touches && e.touches[0].clientY));
    if (!clientPos) return;
    const splitArea = document.getElementById('editor-split-area');
    if (!splitArea) return;
    const rect = splitArea.getBoundingClientRect();
    const available = horiz ? rect.width : rect.height;
    const newSize = Math.max(80, Math.min(available - 160, startSize + (startPos - clientPos)));
    document.documentElement.style.setProperty('--editor-size', newSize + 'px');
    requestAnimationFrame(() => {
      tabs.forEach(tab => { try { fitTerm(tab); } catch(e) { console.warn(e); } });
    });
  }

  function stopResize() {
    if (!isResizing) return;
    isResizing = false;
    document.body.style.cursor = '';
    document.body.style.userSelect = '';
    document.removeEventListener('mousemove', doResize);
    document.removeEventListener('mouseup', stopResize);
    document.removeEventListener('touchmove', doResize);
    document.removeEventListener('touchend', stopResize);
    try {
      const v = document.documentElement.style.getPropertyValue('--editor-size');
      if (v) {
        const key = isHorizontal() ? 'wt-editor-width' : 'wt-editor-height';
        safeStorage.setItem(key, v.replace('px', ''));
      }
    } catch(e) { console.warn(e); }
  }

  handle.addEventListener('mousedown', startResize);
  handle.addEventListener('touchstart', startResize, { passive: false });
}

function toggleEditorSplit() {
  const area = document.getElementById('editor-split-area');
  if (!area) return;
  const wasHorizontal = area.classList.contains('horizontal');
  area.classList.toggle('horizontal');
  const isHoriz = !wasHorizontal;

  // Update toggle button appearance
  const btn = document.getElementById('editor-split-toggle');
  if (btn) {
    btn.classList.toggle('horizontal', isHoriz);
    btn.classList.toggle('active', isHoriz);
    btn.title = isHoriz ? 'Switch to vertical split' : 'Switch to horizontal split';
    const svg = btn.querySelector('svg');
    if (svg) {
      if (isHoriz) {
        svg.innerHTML = '<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="12" y1="3" x2="12" y2="21"/>';
      } else {
        svg.innerHTML = '<rect x="3" y="3" width="18" height="18" rx="2"/><line x1="3" y1="12" x2="21" y2="12"/>';
      }
    }
  }

  // Update cursor on handle
  const handle = document.getElementById('editor-resize-handle');
  if (handle) handle.style.cursor = isHoriz ? 'col-resize' : 'row-resize';

  // Restore saved size for this orientation
  try {
    const key = isHoriz ? 'wt-editor-width' : 'wt-editor-height';
    const saved = safeStorage.getItem(key);
    if (saved) {
      document.documentElement.style.setProperty('--editor-size', saved + 'px');
    }
  } catch(e) { console.warn(e); }

  // Re-fit all terminals
  requestAnimationFrame(() => {
    tabs.forEach(tab => { try { fitTerm(tab); } catch(e) { console.warn(e); } });
  });

  // Persist orientation
  try { safeStorage.setItem('wt-editor-split-orientation', isHoriz ? 'horizontal' : 'vertical'); } catch(e) { console.warn(e); }
}

function toggleEditorFullscreen() {
  const view = document.getElementById('editor-view');
  if (!view || !view.classList.contains('open')) return;
  const isFS = view.classList.toggle('fullscreen');
  const btn = document.getElementById('editor-fullscreen-toggle');
  if (btn) {
    btn.setAttribute('aria-label', isFS ? 'Exit fullscreen' : 'Fullscreen');
    btn.title = isFS ? 'Exit fullscreen (Esc/F11)' : 'Fullscreen (F11)';
    btn.innerHTML = isFS
      ? '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="4 14 10 14 10 4"/><polyline points="20 10 14 10 14 20"/><line x1="14" y1="10" x2="21" y2="3"/><line x1="10" y1="14" x2="3" y2="21"/></svg><span>Exit Fullscreen</span>'
      : '<svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><polyline points="15 3 21 3 21 9"/><polyline points="9 21 3 21 3 15"/><line x1="21" y1="3" x2="14" y2="10"/><line x1="3" y1="21" x2="10" y2="14"/></svg><span>Fullscreen</span>';
  }
  if (isFS) {
    document.addEventListener('keydown', _fsEscHandler);
  } else {
    document.removeEventListener('keydown', _fsEscHandler);
    requestAnimationFrame(() => { tabs.forEach(t=>{try{fitTerm(t);}catch(e){console.warn(e);}}); if(editor) editor.refresh(); });
  }
  if (editor) setTimeout(()=>editor.refresh(), 80);
  // Keep sidebar visible — editor fullscreen now only covers terminal area (absolute inside #editor-split-area)
  requestAnimationFrame(() => { tabs.forEach(t=>{try{fitTerm(t);}catch(e){console.warn(e);}}); });
}
function _fsEscHandler(e) {
  if (e.key === 'Escape' || e.key === 'F11') {
    const v = document.getElementById('editor-view');
    if (v && v.classList.contains('fullscreen')) { e.preventDefault(); toggleEditorFullscreen(); }
  }
}

// Terminal fullscreen removed — per request, terminal fullscreen should not cover sidebar
// toggleTerminalFullscreen and _termFsEscHandler intentionally removed
let wakeLock = null;
let wakeVideo = null;
let wakePaintTimer = null;
let wakeGeneration = 0;
function cleanupWakeVideo() {
  clearInterval(wakePaintTimer); wakePaintTimer = null;
  if (wakeVideo) {
    try { wakeVideo.pause(); } catch {}
    try { wakeVideo.srcObject?.getTracks().forEach(track => track.stop()); } catch {}
    wakeVideo.srcObject = null;
    wakeVideo.remove(); wakeVideo = null;
  }
  window.wakeVideo = null;
}
window.wakeLock = null;
const hasWakeLock = typeof navigator !== 'undefined' && 'wakeLock' in navigator;
window.hasWakeLock = hasWakeLock;

async function requestWakeLock() {
  if (wakeLock) return true;
  const generation = ++wakeGeneration;
  // 0. Native mobile bridge (Capacitor keep-awake)
  if (window.webtunMobile && typeof window.webtunMobile.setKeepAwake === 'function') {
    try {
      const ok = await window.webtunMobile.setKeepAwake(true);
      if (generation !== wakeGeneration) {
        if (ok) { try { await window.webtunMobile.setKeepAwake(false); } catch {} }
        return false;
      }
      if (ok) {
        wakeLock = window.wakeLock = 'native';
        return true;
      }
      return false;
    } catch {
      return false;
    }
  }
  // 1. Primary: Native W3C Screen Wake Lock API
  if ('wakeLock' in navigator) {
    try {
      const lock = await navigator.wakeLock.request('screen');
      if (generation !== wakeGeneration) { await lock.release(); return false; }
      wakeLock = lock;
      window.wakeLock = lock;
      lock.addEventListener('release', () => {
        if (wakeLock === lock) {
          wakeLock = null;
          window.wakeLock = null;
        }
      });
      return true;
    } catch (err) {
      // Native wakeLock is restricted by iframe permissions policy — fail silently and proceed to video fallback
    }
  }

  // 2. Fallback: Hidden silent video loop (works in iframes, HTTP, WebViews, legacy browsers)
  try {
    if (generation !== wakeGeneration) return false;
    if (!wakeVideo) {
      wakeVideo = document.createElement('video');
      wakeVideo.muted = true;
      wakeVideo.volume = 0;
      wakeVideo.setAttribute('muted', '');
      wakeVideo.setAttribute('playsinline', '');
      wakeVideo.setAttribute('webkit-playsinline', '');
      wakeVideo.loop = true;
      wakeVideo.style.cssText = 'position:fixed;top:-9999px;left:-9999px;width:1px;height:1px;opacity:0;pointer-events:none;z-index:-9999';
      
      if (typeof HTMLCanvasElement !== 'undefined' && HTMLCanvasElement.prototype.captureStream) {
        const canvas = document.createElement('canvas');
        canvas.width = 1;
        canvas.height = 1;
        const ctx = canvas.getContext('2d');
        if (ctx) {
          ctx.fillRect(0, 0, 1, 1);
          // Continuous micro-repaint keeps stream active across all browser engines
          wakePaintTimer = setInterval(() => { try { ctx.fillRect(0, 0, 1, 1); } catch {} }, 1000);
        }
        wakeVideo.srcObject = canvas.captureStream(1);
      } else {
        wakeVideo.src = 'data:video/mp4;base64,AAAAHGZ0eXBpc29tAAAAAGlzb21pc28ybXA0MgAAAAptZGF0AAAAAB4AAAAGaGVhZAAAAAAAC3Bpc3AAMAAAAAABAAAAA21vb3YAAABsbXZoZAAAAADXUTIn11EyJwAAM4QAAAEsAAABAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAgAAABR0a2hkAAAAAQAAAAAAAABf434AAAEsAAAAAAABAAAAAAAAAAAAAAABAAAAAQAAAAAAAAAAAAAAAAAAAAEAAAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAABAAAAAAAAAAAAAAAAAAAAEAAAAAAG1kaWEAAAAgbWRoZAAAAADXUTIn11EyJwAAM4QAAAEsAAAAAAAAAAAAAAAAYaGRscgAAAAAAd2lkZW9zc3BhAAAAAAAAAAAAACRtaW5mAAAAFHZtaGQAAAAA';
      }
      document.body.appendChild(wakeVideo);
    }
    await wakeVideo.play();
    if (generation !== wakeGeneration) return false;
    wakeLock = 'video-fallback';
    window.wakeLock = wakeLock;
    window.wakeVideo = wakeVideo;
    return true;
  } catch (err) {
    if (generation !== wakeGeneration) return false;
    console.warn('Video fallback wake lock failed:', err);
    cleanupWakeVideo();
    wakeLock = null;
    window.wakeLock = null;
    window.wakeVideo = null;
    return false;
  }
}

async function releaseWakeLock() {
  ++wakeGeneration;
  const lock = wakeLock;
  wakeLock = window.wakeLock = null;
  cleanupWakeVideo();
  if (lock === 'native' && window.webtunMobile && typeof window.webtunMobile.setKeepAwake === 'function') {
    try { await window.webtunMobile.setKeepAwake(false); } catch {}
    return;
  }
  if (lock && typeof lock.release === 'function') { try { await lock.release(); } catch {} }
}

async function toggleKeepAwake(enabled) {
  settings.keepAwake = enabled;
  saveSettings();
  if (enabled) {
    const ok = await requestWakeLock().catch(() => false);
    if (!ok) {
      settings.keepAwake = false;
      saveSettings();
      if (window.webtunMobile) {
        toast('Keep screen awake is unavailable on this device', 'info');
      } else if (!isElectron) {
        toast('Screen wake lock not supported or denied', 'error');
      } else {
        toast('Wake lock not available in Electron', 'info');
      }
    }
  } else {
    await releaseWakeLock();
  }
  syncKeepAwakeUI();
}

function syncKeepAwakeUI() {
  const cb = document.getElementById('keep-awake-cb');
  if (cb) cb.checked = !!settings.keepAwake;
  const label = document.getElementById('keep-awake-toggle');
  // Merge with the live session-count title (security.js) instead of
  // overwriting it: last writer used to win and the count hint vanished.
  if (label) {
    const base = settings.keepAwake ? 'Keep Screen Awake — ON (screen stays on)' : 'Keep Screen Awake';
    let suffix = '';
    try { suffix = label.dataset.sessSuffix || ''; } catch {}
    // Keep the toggle's own tooltip about the toggle; the session-count hint
    // lives on the cup number itself (it is the part that opens Security).
    label.title = suffix ? base + ' · ' + suffix.replace(/^ — /, '').replace(/ \(open Security to review\)$/, '') : base;
  }
  const mmBtn = document.getElementById('mm-keep-awake-btn');
  const mmLbl = document.getElementById('mm-keep-awake-label');
  if (mmBtn) mmBtn.setAttribute('aria-checked', settings.keepAwake ? 'true' : 'false');
  if (mmLbl) mmLbl.textContent = settings.keepAwake ? 'Keep Screen Awake: On' : 'Keep Screen Awake';
}

document.addEventListener('visibilitychange', async () => {
  try {
    if (document.visibilityState === 'visible' && settings.keepAwake && !wakeLock) {
      await requestWakeLock().catch(() => {});
    }
  } catch {}
});

// Declarative controls owned by this feature.
uiActions.register("change", {
  "toggle-keep-awake": function (event) { return toggleKeepAwake(this.checked); },
  "apply-theme": function (event) { return applyTheme(this.value); },
  "apply-font-size": function (event) { return applyFontSize(+this.value); },
  "apply-font": function (event) { return applyFont(this.value); },
  "apply-cursor": function (event) { return applyCursor(this.value); },
  "apply-tab-size": function (event) { if (typeof applyTabSize === 'function') return applyTabSize(+this.value); },
  "apply-scrollback": function (event) { return applyScrollback(+this.value); },
  "apply-screensaver-min": function (event) { return applyScreensaverMin(+this.value); },
});
uiActions.register("click", {
  "toggle-sidebar": function (event) { return toggleSidebar(); },
  "toggle-more-menu": function (event) { return toggleMoreMenu(event); },
  "open-settings": function (event) { return openSettings(); },
  "toggle-git-advanced": function (event) { return toggleGitAdvanced(); },
  "toggle-editor-split": function (event) { return toggleEditorSplit(); },
  "toggle-editor-fullscreen": function (event) { return toggleEditorFullscreen(); },
  "close-settings": function (event) { return closeSettings(); },
  "toggle-setting-blink": function (event) { return toggleSetting('blink'); },
  "toggle-setting-editorwrap": function (event) { return toggleSetting('editorWrap'); },
  "toggle-setting-bell": function (event) { return toggleSetting('bell'); },
  "toggle-setting-clipboardread": function (event) { return toggleSetting('clipboardRead'); },
  "toggle-setting-clipboardwrite": function (event) { return toggleSetting('clipboardWrite'); },
  "toggle-setting-termrightclick": function (event) { return toggleSetting('termRightClick'); },
  "toggle-setting-passctrlk": function (event) { return toggleSetting('passCtrlK'); },
  "toggle-setting-mobilekeys": function (event) { return toggleSetting('mobilekeys'); },
  "toggle-setting-confirmclose": function (event) { return toggleSetting('confirmclose'); },
  "toggle-setting-datasaver": function (event) { return toggleSetting('datasaver'); },
  "toggle-setting-screensaver": function (event) { return toggleSetting('screensaver'); },
  "toggle-setting-autostart": function (event) { return toggleSetting('autostart'); },
  "toggle-setting-gitenabled": function (event) { return toggleSetting('gitEnabled'); },
  "toggle-setting-gitsimple": function (event) { return toggleSetting('gitSimple'); },
  "toggle-setting-sshenabled": function (event) { return toggleSetting('sshEnabled'); },
  "close-more-menu": function (event) { closeMoreMenu();return openTerminalSessionsModal(); },
  "close-more-menu-2": function (event) { closeMoreMenu();return openPortsModal(); },
  "close-more-menu-3": function (event) { closeMoreMenu();openSystemStats(); },
  "close-more-menu-4": function (event) { closeMoreMenu();toggleTiles(); },
  "close-more-menu-5": function (event) { closeMoreMenu();newPreviewPrompt(); },
  "close-more-menu-6": function (event) { closeMoreMenu();toggleCmdLib(); },
  "close-more-menu-7": function (event) { closeMoreMenu();openSshPanel(); },
  "close-more-menu-8": function (event) { closeMoreMenu();openShortcuts(); },
  "close-more-menu-find": function (event) { closeMoreMenu();if (typeof toggleTermSearch === 'function') return toggleTermSearch(); },
  "close-more-menu-lock": function (event) { closeMoreMenu();if (typeof lockApp === 'function') return lockApp(); },
  "toggle-keep-awake-mobile": function (event) { closeMoreMenu();return toggleKeepAwake(!settings.keepAwake); },
  "rail-select": function (event) { return selectRailPane(this.dataset.rail); },
  "select-settings-category": function (event) { return selectSettingsCategory(this.dataset.settingsCat); },
  "toggle-tab-more-menu": function (event) { return toggleTabMoreMenu(event); },
  "toggle-editor-more-menu": function (event) { return toggleEditorMoreMenu(event); },
  "open-ports-modal": function (event) { return openPortsModal(); },
});
uiActions.register("keydown", {
  "toggle-setting-blink": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('blink')}; },
  "toggle-setting-editorwrap": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('editorWrap')}; },
  "toggle-setting-bell": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('bell')}; },
  "toggle-setting-clipboardread": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('clipboardRead')}; },
  "toggle-setting-clipboardwrite": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('clipboardWrite')}; },
  "toggle-setting-termrightclick": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('termRightClick')}; },
  "toggle-setting-passctrlk": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('passCtrlK')}; },
  "toggle-setting-mobilekeys": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('mobilekeys')}; },
  "toggle-setting-confirmclose": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('confirmclose')}; },
  "toggle-setting-datasaver": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('datasaver')}; },
  "toggle-setting-screensaver": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('screensaver')}; },
  "toggle-setting-autostart": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('autostart')}; },
  "toggle-setting-gitenabled": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('gitEnabled')}; },
  "toggle-setting-gitsimple": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('gitSimple')}; },
  "toggle-setting-sshenabled": function (event) { if(event.key===' '||event.key==='Enter'){event.preventDefault();toggleSetting('sshEnabled')}; },
});
