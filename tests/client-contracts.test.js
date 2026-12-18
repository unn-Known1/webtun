'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const { clientFunction, sourceFunction } = require('./helpers/client-functions');
const { createStore } = require('../public/js/editor-buffers');

test('overlapping uploads have isolated cancellation and ignore navigation changes', async () => {
  const jobs = [], xhrs = [];
  class Xhr {
    constructor() { this.upload = { addEventListener() {} }; this.status = 200; this.responseText = '{"success":true}'; xhrs.push(this); }
    open(_method, url) { this.url = url; } setRequestHeader() {} send() {}
    abort() { this.aborted = true; this.onabort(); }
  }
  const context = { currentPath: '/first', authToken: 'dummy', XMLHttpRequest: Xhr, FormData: class { append() {} },
    txCreate: () => { const job = {}; jobs.push(job); return job; }, txTick() {}, txFinish: (job, status) => { job.status = status; }, toast() {}, refreshFiles() {}, console, setTimeout, clearTimeout };
  const upload = clientFunction('public/js/transfers.js', 'uploadFileList', context);
  const a = upload([{ name: 'a', size: 1 }]); context.currentPath = '/second'; const b = upload([{ name: 'b', size: 1 }]);
  jobs[0].abort(); assert.equal(xhrs[0].aborted, true); assert.equal(xhrs[1].aborted, undefined);
  assert.match(xhrs[0].url, /%2Ffirst/); assert.match(xhrs[1].url, /%2Fsecond/);
  xhrs[1].onload(); await Promise.all([a, b]);
  assert.equal(jobs[0].status, 'cancelled'); assert.equal(jobs[1].status, 'done');
});
test('upload retries a 429 after Retry-After without double-counting a file', async () => {
  const jobs = [], waits = []; let attempts = 0;
  class Xhr {
    constructor() { this.upload = { addEventListener() {} }; this.status = ++attempts === 1 ? 429 : 200; this.responseText = '{"success":true}'; }
    open() {} setRequestHeader() {} getResponseHeader() { return '2'; } send() { this.onload(); }
  }
  const upload = clientFunction('public/js/transfers.js', 'uploadFileList', { currentPath: '/dummy', authToken: 'dummy', XMLHttpRequest: Xhr, FormData: class { append() {} },
    txCreate: () => { const job = {}; jobs.push(job); return job; }, txTick() {}, txFinish: (job, status) => { job.status = status; }, toast() {}, refreshFiles() {}, console,
    setTimeout: (fn, ms) => { waits.push(ms); queueMicrotask(fn); return 1; }, clearTimeout() {} });
  await upload([{ name: 'tiny', size: 1 }]);
  assert.equal(attempts, 2); assert.deepEqual(waits, [2000]); assert.equal(jobs[0].filesDone, 1); assert.equal(jobs[0].status, 'done');
});
test('old tab preview completions cannot overwrite a newer rendering', async () => {
  const gates = [], md = { innerHTML: '' }, buffer = {};
  const tab = { path: '/dummy/a.md', previewOn: true, document: { buffer }, cm: { getValue: () => tab.text }, text: 'older', fteMd: md };
  const render = clientFunction('public/js/file-tabs.js', 'renderTabPreview', { tabPreviewKind: () => 'md', tabBaseDir: () => '/dummy', tabIsDark: () => false,
    mintPreviewFileToken: () => new Promise(resolve => gates.push(resolve)), ensurePreviewLibs: async () => true,
    marked: { parse: v => v }, DOMPurify: { sanitize: v => v }, rewriteHtmlRelativeUrls: v => v, tabMdCss: () => '', toast() {}, escHtml: v => v, console });
  const a = render(tab); tab.text = 'newer'; const b = render(tab);
  gates[1]('dummy-new'); await b; assert.match(md.innerHTML, /newer/);
  gates[0]('dummy-old'); await a; assert.match(md.innerHTML, /newer/);
});
test('panel Markdown fails closed when scoped asset authorization fails', async () => {
  const md = { style: {}, innerHTML: '', textContent: '' };
  const nodes = { 'editor-preview': {}, 'md-preview-content': md, 'editor-preview-iframe': { style: {} } };
  let rewritten = false;
  const render = clientFunction('public/js/viewers.js', 'renderMdPreview', { capturePanelPreview: () => ({ raw: 'dummy markdown', path: '/dummy/a.md', current: () => true }),
    document: { getElementById: id => nodes[id] }, ensurePreviewLibs: async () => {}, marked: { parse: () => '<img src="a.png">' }, DOMPurify: { sanitize: v => v }, getHtmlBaseDir: () => '/dummy',
    mintPreviewFileToken: async () => { throw new Error('Authorization refused'); }, rewriteHtmlRelativeUrls: () => { rewritten = true; }, console: { warn() {} } });
  await render(); assert.equal(rewritten, false); assert.match(md.textContent, /Preview unavailable/); assert.equal(md.innerHTML, '');
});
test('fallback wake lock release stops paint, stream tracks and removes the video', async () => {
  const source = fs.readFileSync('public/js/settings.js', 'utf8');
  const timers = new Set(); let stopped = 0, removed = 0;
  const video = { style: {}, setAttribute() {}, pause() {}, play: async () => {}, remove() { removed++; } };
  const canvas = { getContext: () => ({ fillRect() {} }), captureStream: () => ({ getTracks: () => [{ stop() { stopped++; } }] }) };
  const context = { navigator: {}, window: {}, console, HTMLCanvasElement: { prototype: { captureStream() {} } },
    document: { body: { appendChild() {} }, createElement: tag => tag === 'video' ? video : canvas },
    setInterval: fn => { timers.add(fn); return fn; }, clearInterval: fn => timers.delete(fn) };
  vm.createContext(context); vm.runInContext(source.slice(source.indexOf('let wakeLock ='), source.indexOf('async function toggleKeepAwake')), context);
  await context.requestWakeLock(); assert.equal(timers.size, 1); await context.releaseWakeLock();
  assert.equal(timers.size, 0); assert.equal(stopped, 1); assert.equal(removed, 1);
});
test('locking releases vanished file owners without discarding drafts or erasing a later PIN', () => {
  const drafts = new Map(), store = createStore({ storage: { getItem: k => drafts.get(k), setItem: (k, v) => drafts.set(k, v), removeItem: k => drafts.delete(k) } });
  const doc = store.createSurface('tab:1'); doc.open('/a.txt', { content: 'disk' }); doc.buffer.setContent('draft');
  const el = { style: {}, value: '', textContent: '', classList: { add() {}, remove() {}, contains: () => false }, focus() {} };
  const context = { window: { _appUnlocked: true }, tabs: [{ type: 'file', document: doc, cm: { getValue: () => 'draft' }, path: '/a.txt' }],
    document: { getElementById: () => el, querySelectorAll: () => [] }, _confirmQueue: [], _confirmState: null, lastFocusedElement: null,
    _dockedFileTabId: null, _termSessionsPollTimer: null, _sysStatsFetch: {}, _gitReq: 0, finderTimer: null, finderAbort: null,
    panelState: { buffer: null }, panelContent: () => '', releasePanelSurface() {}, cleanupDocViewers() {}, cleanupWebSocket() {},
    closeSystemStats() {}, stopSysIconPulse() {}, stopLpPulse() {}, closeAllDrawers() {}, toggleCmdLib() {}, removeFocusTrap() {}, releaseWakeLock() {},
    clearInterval() {}, clearTimeout() {}, console,
  };
  context.releaseFileTabResources = clientFunction('public/js/file-tabs.js', 'releaseFileTabResources', context);
  vm.createContext(context); vm.runInContext(sourceFunction('public/js/ui.js', 'showPinScreen'), context); context.showPinScreen();
  assert.equal(store.find('/a.txt'), null); assert.equal(drafts.get('wt-draft:/a.txt'), 'draft');
  el.value = '123'; context.showPinScreen(); assert.equal(el.value, '123');
});

test('panel Save uses the installed file while its CodeMirror language mode is still pending', async () => {
  let text = 'contents of A', releaseMode, enteredMode;
  const modeEntered = new Promise(resolve => { enteredMode = resolve; });
  const drafts = new Map(), writes = [];
  const store = createStore({ storage: { getItem: k => drafts.get(k) ?? null, setItem: (k, v) => drafts.set(k, v), removeItem: k => drafts.delete(k) } });
  const panelState = store.createSurface('panel'); panelState.open('/A.txt', { content: text });
  const cm = { getValue: () => text, setValue: v => { text = v; }, setOption() {}, clearHistory() {}, refresh() {}, focus() {} };
  const node = { style: {}, classList: { add() {}, remove() {} }, focus() {} };
  const context = { _panelGen: 0, panelState, editor: cm, mdPreviewActive: false, window: { innerWidth: 500 }, tabs: [], console,
    document: { getElementById: () => node, querySelector: () => node }, initCodeMirror: async () => cm,
    resolveCMmode: () => { enteredMode(); return new Promise(resolve => { releaseMode = resolve; }); },
    paintEditorDirty() {}, setPanelExtChanged() {}, cleanupDocViewers() {}, clearPreviewDoc() {}, clearPreviewLiveReload() {},
    setFullBtnVisible() {}, stopLogTail() {}, updateEditorCursorStatus() {}, checkEditorConflicts() {}, requestAnimationFrame() {},
    setBtnBusy() {}, toast() {}, flashPanelStatus() {}, fileTabName: v => v,
    updateEditorDirty: () => panelState.buffer?.setContent(text), saveEditorBuffer: buffer => buffer.save(async snapshot => { writes.push(snapshot); return { success: true }; }),
  };
  context.panelContent = clientFunction('public/js/editor-panel.js', 'panelContent', context);
  context.installPanelContent = clientFunction('public/js/editor-panel.js', 'installPanelContent', context);
  const open = clientFunction('public/js/editor-panel.js', 'showTextInPanel', context);
  const save = clientFunction('public/js/editor-panel.js', 'saveFile', context);
  const pending = open('/B.py', 'contents of B', 'contents of B');
  await modeEntered; await save();
  assert.equal(writes.length, 1); assert.equal(writes[0].path, '/B.py'); assert.equal(writes[0].content, 'contents of B');
  text = 'typed while loading'; context.updateEditorDirty();
  releaseMode('python'); await pending;
  assert.equal(text, 'typed while loading'); assert.equal(panelState.buffer.dirty, true);
});

test('toggling panel Markdown and HTML preview renders content without cancelling its own generation', async () => {
  const source = fs.readFileSync('public/js/viewers.js', 'utf8');
  const makeClassList = () => {
    const set = new Set();
    return { add: c => set.add(c), remove: c => set.delete(c), contains: c => set.has(c), toggle: (c, f) => (f === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : (f ? set.add(c) : set.delete(c))) };
  };
  const mdEl = { style: {}, innerHTML: '', textContent: '' };
  let lastDoc = '';
  const iframeEl = { style: {}, removeAttribute() {}, set srcdoc(v) { lastDoc = v; }, set src(v) { lastDoc = v; } };
  const previewEl = { classList: makeClassList() };
  const cmEl = { style: {} };
  const nodes = {
    'editor-preview': previewEl,
    'md-preview-content': mdEl,
    'editor-preview-iframe': iframeEl,
    'editor-textarea': { style: {}, focus() {} },
    'preview-refresh-btn': { style: {} },
    'pdf-viewer': { classList: makeClassList() },
    'epub-viewer': { classList: makeClassList() },
  };
  let content = '# Hello World';
  const buffer = {};
  const context = {
    panelState: { path: '/dummy/README.md', buffer },
    panelContent: () => content,
    editor: { focus() {}, getValue: () => content },
    mdPreviewActive: false,
    htmlFullPreview: false,
    _panelGen: 1,
    document: {
      documentElement: {},
      getElementById: id => nodes[id] || null,
      querySelector: sel => (sel === '#editor-area .CodeMirror' ? cmEl : null),
    },
    getComputedStyle: () => ({ getPropertyValue: () => '#111111' }),
    setPreviewToggleState() {},
    setFullBtnVisible() {},
    getHtmlBaseDir: () => '/dummy',
    mintPreviewFileToken: async () => null,
    ensurePreviewLibs: async () => true,
    rewriteHtmlRelativeUrls: v => v,
    rewriteFullHtmlUrls: v => v,
    marked: { parse: v => '<h1>' + v.replace(/^#\s*/, '') + '</h1>' },
    DOMPurify: { sanitize: v => v },
    escHtml: v => v,
    toast() {},
    setTimeout,
    clearTimeout,
    console,
    Blob: undefined,
    URL: undefined,
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('function toggleHtmlPreview()'), source.indexOf('function toggleFullHtmlPreview()')), context);
  vm.runInContext(source.slice(source.indexOf('let _previewDocUrl = null;'), source.indexOf('// Declarative controls owned by this feature.')), context);

  // Markdown preview toggle
  await context.toggleMdPreview();
  assert.equal(previewEl.classList.contains('active'), true);
  assert.equal(mdEl.style.display, 'block');
  assert.match(mdEl.innerHTML, /<h1>Hello World<\/h1>/);

  // Toggle back to edit
  context.toggleMdPreview();
  assert.equal(previewEl.classList.contains('active'), false);

  // HTML preview toggle
  context.panelState.path = '/dummy/page.html';
  content = '<p>Hello HTML</p>';
  await context.toggleMdPreview();
  assert.equal(previewEl.classList.contains('active'), true);
  assert.equal(iframeEl.style.display, 'block');
  assert.match(lastDoc, /<p>Hello HTML<\/p>/);
});

test('notification badge syncs empty string on zero and clearAllNotifs respects active filter', () => {
  const source = fs.readFileSync('public/js/ui.js', 'utf8');
  const countEl = { textContent: '0' };
  const btnEl = { classList: { contains: () => false, toggle() {} } };
  const headEl = { textContent: '' };
  const allEl = { textContent: '' };
  const errEl = { textContent: '' };
  const warnEl = { textContent: '' };
  const succEl = { textContent: '' };
  const clearBtn = { textContent: '', disabled: false };
  const storage = new Map();
  const context = {
    document: {
      getElementById: id => {
        if (id === 'notif-count') return countEl;
        if (id === 'notif-btn') return btnEl;
        if (id === 'notif-head-count') return headEl;
        if (id === 'notif-chip-all-count') return allEl;
        if (id === 'notif-chip-error-count') return errEl;
        if (id === 'notif-chip-warning-count') return warnEl;
        if (id === 'notif-chip-success-count') return succEl;
        if (id === 'notif-clear-all') return clearBtn;
        if (id === 'notif-list') return { innerHTML: '', appendChild() {}, addEventListener() {} };
        return null;
      },
      querySelectorAll: () => [],
      createElement: () => ({ style: {}, dataset: {}, classList: { add() {} }, setAttribute() {}, appendChild() {}, append() {}, addEventListener() {} }),
    },
    safeStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    TOAST_ICONS: {},
    console,
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('const NOTIF_MAX = 100;'), source.indexOf('// ── Context menus')), context);

  // Initial state should have empty textContent so :empty hides it
  context.updateNotifBadge();
  assert.equal(countEl.textContent, '');

  // Log some notifications
  context.logNotification('Process started', 'info');
  context.logNotification('Disk failure', 'error');
  context.logNotification('Memory warning', 'warning');

  assert.equal(countEl.textContent, '3');
  assert.equal(allEl.textContent, 3);
  assert.equal(errEl.textContent, 1);

  // Filter by error and clear matching
  context.setNotifFilterType('error');
  context.clearAllNotifs();

  // Only the error should be cleared; info and warning remain
  assert.equal(allEl.textContent, 2);
  assert.equal(errEl.textContent, 0);
  assert.equal(warnEl.textContent, 1);

  // Now switch filter back to all and clear all
  context.setNotifFilterType('all');
  context.clearAllNotifs();
  assert.equal(allEl.textContent, 0);
  assert.equal(countEl.textContent, '');
});

test('playNotifSound reuses shared AudioContext singleton without leak', () => {
  const source = fs.readFileSync('public/js/ui.js', 'utf8');
  let contextsCreated = 0;
  let resumed = 0;
  class MockAudioContext {
    constructor() {
      contextsCreated++;
      this.state = 'suspended';
      this.currentTime = 0;
      this.destination = {};
    }
    resume() {
      resumed++;
      this.state = 'running';
      return Promise.resolve();
    }
    createOscillator() {
      return {
        connect() {},
        disconnect() {},
        start() {},
        stop() {},
        frequency: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }
      };
    }
    createGain() {
      return {
        connect() {},
        disconnect() {},
        gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} }
      };
    }
  }
  const storage = new Map([['wt-notif-prefs', JSON.stringify({ sound: true })]]);
  const context = {
    window: { AudioContext: MockAudioContext },
    safeStorage: {
      getItem: k => storage.get(k) ?? null,
      setItem: (k, v) => storage.set(k, String(v)),
    },
    console,
  };
  vm.createContext(context);
  vm.runInContext(source.slice(source.indexOf('// Notification Preferences'), source.indexOf('function sendDesktopNotification')), context);

  context.playNotifSound('success');
  context.playNotifSound('error');
  context.playNotifSound('info');

  assert.equal(contextsCreated, 1);
  assert.equal(resumed, 1);
});

