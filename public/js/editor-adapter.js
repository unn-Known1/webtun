// ── Editor Engine Adapter ──
// Uniform interface over CodeMirror 6 (vendored classic IIFE WebTunCM6) with
// seamless fallback to CodeMirror 5 (when present in tests) or native textarea.
(function initWebTunEditorAdapter() {
  if (window.WebTunEditorAdapter) return;

  function wrapCM5(cm) {
    if (!cm) return null;
    const adapter = {
      engine: 'cm5',
      raw: cm,
      getValue() { return cm.getValue(); },
      setValue(text) { cm.setValue(String(text ?? '')); },
      setOption(key, value) { cm.setOption(key, value); },
      getOption(key) { return cm.getOption(key); },
      getCursor() { return cm.getCursor(); },
      setCursor(pos) { cm.setCursor(pos); },
      setSelection(from, to) { if (typeof cm.setSelection === 'function') cm.setSelection(from, to); },
      scrollIntoView(pos, margin) { cm.scrollIntoView(pos, margin); },
      getScrollInfo() { return cm.getScrollInfo(); },
      scrollTo(x, y) { cm.scrollTo(x, y); },
      getHistory() { return cm.getHistory(); },
      setHistory(history) { cm.setHistory(history); },
      clearHistory() { cm.clearHistory(); },
      undo() { cm.undo(); },
      redo() { cm.redo(); },
      getSelection() { return cm.getSelection(); },
      replaceSelection(text) { cm.replaceSelection(text); },
      replaceRange(text, from, to) { if (typeof cm.replaceRange === 'function') cm.replaceRange(text, from, to); },
      lineCount() { return cm.lineCount(); },
      getLine(line) { return cm.getLine(line); },
      on(event, fn) { cm.on(event, fn); },
      off(event, fn) { cm.off(event, fn); },
      focus() { cm.focus(); },
      refresh() { cm.refresh(); },
      setSize(w, h) { cm.setSize(w, h); },
      getWrapperElement() { return cm.getWrapperElement(); },
      execCommand(cmd) { cm.execCommand(cmd); },
      setDiagnostics() {},
      setDiffLines() {},
      flashLine() {},
      setCompletions() {},
      foldAll() {},
      unfoldAll() {},
      destroy() {
        try {
          if (typeof cm.toTextArea === 'function') cm.toTextArea();
          else {
            const el = cm.getWrapperElement && cm.getWrapperElement();
            if (el && el.parentNode) el.parentNode.removeChild(el);
          }
        } catch {}
      },
    };
    return adapter;
  }

  function convertExtraKeysToCM6(extraKeys) {
    if (!extraKeys || typeof extraKeys !== 'object') return [];
    const bindings = [];
    for (const [k, fn] of Object.entries(extraKeys)) {
      if (typeof fn !== 'function') continue;
      let key = k.replace(/^Cmd-/i, 'Mod-').replace(/^Ctrl-/i, 'Mod-');
      if (key === 'Esc') key = 'Escape';
      bindings.push({
        key,
        run: () => { fn(); return true; },
      });
    }
    return bindings;
  }

  function createCM6(hostOrTextarea, opts) {
    const cm6 = window.WebTunCM6;
    if (!cm6) return null;
    const options = Object.assign({}, opts || {});
    let parentEl = hostOrTextarea;
    let hiddenTextarea = null;
    if (hostOrTextarea && hostOrTextarea.tagName === 'TEXTAREA') {
      hiddenTextarea = hostOrTextarea;
      hiddenTextarea.style.display = 'none';
      parentEl = hostOrTextarea.parentElement;
    }
    if (!parentEl) return null;

    const langComp = new cm6.Compartment();
    const wrapComp = new cm6.Compartment();
    const tabComp = new cm6.Compartment();
    const roComp = new cm6.Compartment();
    const histComp = new cm6.Compartment();
    const compComp = new cm6.Compartment();

    const listeners = { change: new Set(), cursorActivity: new Set(), blur: new Set(), focus: new Set() };
    let currentOptions = Object.assign({}, options);
    let completionWords = [];
    let pathCompletions = [];
    let suppressChangeEvents = false;
    let flashTimer = null;

    function posToOffset(doc, pos) {
      const lineNo = Math.min(doc.lines, Math.max(1, (pos?.line || 0) + 1));
      const lineObj = doc.line(lineNo);
      const ch = Math.min(lineObj.length, Math.max(0, pos?.ch || 0));
      return lineObj.from + ch;
    }

    function offsetToPos(doc, offset) {
      const clamped = Math.min(doc.length, Math.max(0, offset || 0));
      const lineObj = doc.lineAt(clamped);
      return { line: lineObj.number - 1, ch: clamped - lineObj.from };
    }

    function localCompletionSource(context) {
      const pathMatch = context.matchBefore(/["'`]\.?\.?\/[A-Za-z0-9_.\-/]*$/);
      if (pathMatch && pathCompletions.length) {
        const prefix = pathMatch.text.slice(1);
        return {
          from: pathMatch.from + 1,
          options: pathCompletions.map(p => ({ label: p, type: 'file' })),
          validFor: /^[A-Za-z0-9_.\-/]*$/,
        };
      }
      const word = context.matchBefore(/[A-Za-z_$][A-Za-z0-9_$]{1,}$/);
      if (!word || (word.from === word.to && !context.explicit)) return null;
      const seen = new Set();
      const items = [];
      for (const w of completionWords) {
        if (!w || w === word.text || seen.has(w)) continue;
        seen.add(w);
        items.push({ label: w, type: 'variable' });
        if (items.length >= 80) break;
      }
      if (!items.length) return null;
      return { from: word.from, options: items, validFor: /^[A-Za-z0-9_$]*$/ };
    }

    const customBindings = convertExtraKeysToCM6(options.extraKeys);
    const tabSizeVal = Math.max(2, Number(options.tabSize) || 2);
    const tabIndentStr = options.indentWithTabs ? '\t' : ' '.repeat(tabSizeVal);

    const extensions = [
      cm6.webtunTheme,
      cm6.syntaxHighlighting(cm6.webtunHighlight),
      cm6.EditorState.allowMultipleSelections.of(true),
      cm6.lineNumbers(),
      cm6.highlightActiveLineGutter(),
      cm6.highlightActiveLine(),
      cm6.drawSelection(),
      cm6.rectangularSelection(),
      cm6.crosshairCursor(),
      cm6.indentOnInput(),
      cm6.bracketMatching(),
      cm6.closeBrackets(),
      cm6.foldGutter(),
      cm6.highlightSelectionMatches(),
      cm6.lintGutter(),
      cm6.diffGutterExt,
      cm6.flashLineField,
      histComp.of(cm6.history()),
      langComp.of(cm6.languageForMode(options.mode)),
      wrapComp.of(options.lineWrapping ? cm6.EditorView.lineWrapping : []),
      tabComp.of([cm6.EditorState.tabSize.of(tabSizeVal), cm6.indentUnit.of(tabIndentStr)]),
      roComp.of(cm6.EditorState.readOnly.of(!!options.readOnly)),
      compComp.of(cm6.autocompletion({ override: [localCompletionSource], activateOnTyping: true })),
      cm6.Prec.highest(cm6.keymap.of([
        ...customBindings,
        { key: 'Mod-d', run: cm6.selectNextOccurrence, preventDefault: true },
        cm6.indentWithTab,
      ])),
      cm6.keymap.of([
        ...cm6.closeBracketsKeymap,
        ...cm6.defaultKeymap,
        ...cm6.searchKeymap,
        ...cm6.historyKeymap,
        ...cm6.foldKeymap,
        ...cm6.completionKeymap,
      ]),
      cm6.EditorView.updateListener.of(update => {
        if (update.docChanged && !suppressChangeEvents) {
          for (const fn of listeners.change) {
            try { fn(adapter, update); } catch (e) { console.warn(e); }
          }
        }
        if (update.selectionSet || update.docChanged) {
          for (const fn of listeners.cursorActivity) {
            try { fn(adapter, update); } catch (e) { console.warn(e); }
          }
        }
      }),
      cm6.EditorView.domEventHandlers({
        focus: () => { for (const fn of listeners.focus) { try { fn(adapter); } catch {} } },
        blur: () => { for (const fn of listeners.blur) { try { fn(adapter); } catch {} } },
      }),
    ];

    const initialDoc = String(options.value ?? (hiddenTextarea ? hiddenTextarea.value : '') ?? '');
    const state = cm6.EditorState.create({ doc: initialDoc, extensions });
    const view = new cm6.EditorView({ state, parent: parentEl });
    // Keep .CodeMirror class for layout & selector parity with existing WebTun panels/CSS
    view.dom.classList.add('CodeMirror', 'cm-s-webtun');

    const adapter = {
      engine: 'cm6',
      raw: view,
      getValue() { return view.state.doc.toString(); },
      setValue(text) {
        const str = String(text ?? '');
        if (str === view.state.doc.toString()) return;
        suppressChangeEvents = true;
        try {
          view.dispatch({
            changes: { from: 0, to: view.state.doc.length, insert: str },
          });
        } finally {
          suppressChangeEvents = false;
        }
      },
      setOption(key, value) {
        currentOptions[key] = value;
        if (key === 'mode') {
          view.dispatch({ effects: langComp.reconfigure(cm6.languageForMode(value)) });
        } else if (key === 'lineWrapping') {
          view.dispatch({ effects: wrapComp.reconfigure(value ? cm6.EditorView.lineWrapping : []) });
        } else if (key === 'tabSize' || key === 'indentUnit') {
          const sz = Math.max(2, Number(currentOptions.tabSize || value) || 2);
          const u = currentOptions.indentWithTabs ? '\t' : ' '.repeat(sz);
          view.dispatch({ effects: tabComp.reconfigure([cm6.EditorState.tabSize.of(sz), cm6.indentUnit.of(u)]) });
        } else if (key === 'readOnly') {
          view.dispatch({ effects: roComp.reconfigure(cm6.EditorState.readOnly.of(!!value)) });
        }
      },
      getOption(key) { return currentOptions[key]; },
      getCursor() { return offsetToPos(view.state.doc, view.state.selection.main.head); },
      setCursor(pos) {
        const off = posToOffset(view.state.doc, pos);
        view.dispatch({ selection: { anchor: off, head: off }, scrollIntoView: true });
      },
      setSelection(from, to) {
        const anchor = posToOffset(view.state.doc, from);
        const head = posToOffset(view.state.doc, to || from);
        view.dispatch({ selection: { anchor, head }, scrollIntoView: true });
      },
      scrollIntoView(pos, margin) {
        const off = posToOffset(view.state.doc, pos);
        view.dispatch({ effects: cm6.EditorView.scrollIntoView(off, { y: 'center', yMargin: margin || 60 }) });
      },
      getScrollInfo() {
        const s = view.scrollDOM;
        return {
          left: s.scrollLeft,
          top: s.scrollTop,
          width: s.scrollWidth,
          height: s.scrollHeight,
          clientWidth: s.clientWidth,
          clientHeight: s.clientHeight,
        };
      },
      scrollTo(x, y) {
        if (x != null) view.scrollDOM.scrollLeft = x;
        if (y != null) view.scrollDOM.scrollTop = y;
      },
      getHistory() {
        const histExt = cm6.history();
        const flat = Array.isArray(histExt) ? histExt.flat(Infinity) : [histExt];
        const hf = flat.find(x => x && typeof x.id === 'number' && view.state.field(x, false) !== undefined);
        return {
          doc: view.state.doc.toString(),
          cursor: this.getCursor(),
          historyState: hf ? view.state.field(hf, false) : null,
        };
      },
      setHistory(history) {
        if (!history || history.historyState === undefined || history.historyState === null) return;
        if (typeof history.doc === 'string' && history.doc !== view.state.doc.toString()) return;
        const histExt = cm6.history();
        const flat = Array.isArray(histExt) ? histExt.flat(Infinity) : [histExt];
        const hf = flat.find(x => x && typeof x.id === 'number' && typeof x.init === 'function' && view.state.field(x, false) !== undefined);
        if (!hf) return;
        const hv = history.historyState;
        const restoredExt = flat.map(x => (x === hf ? hf.init(() => hv) : x));
        view.dispatch({ effects: histComp.reconfigure([]) });
        view.dispatch({ effects: histComp.reconfigure(restoredExt) });
      },
      clearHistory() {
        view.dispatch({ effects: histComp.reconfigure([]) });
        view.dispatch({ effects: histComp.reconfigure(cm6.history()) });
      },
      undo() { cm6.undo(view); },
      redo() { cm6.redo(view); },
      getSelection() {
        const sel = view.state.selection.main;
        return view.state.sliceDoc(sel.from, sel.to);
      },
      replaceSelection(text) {
        view.dispatch(view.state.replaceSelection(String(text ?? '')));
      },
      replaceRange(text, from, to) {
        const f = posToOffset(view.state.doc, from);
        const t = posToOffset(view.state.doc, to || from);
        view.dispatch({ changes: { from: f, to: t, insert: String(text ?? '') } });
      },
      lineCount() { return view.state.doc.lines; },
      getLine(line) {
        const idx = (line || 0) + 1;
        if (idx < 1 || idx > view.state.doc.lines) return '';
        return view.state.doc.line(idx).text;
      },
      on(event, fn) { if (listeners[event] && typeof fn === 'function') listeners[event].add(fn); },
      off(event, fn) { if (listeners[event]) listeners[event].delete(fn); },
      focus() { view.focus(); },
      refresh() { view.requestMeasure(); },
      setSize(w, h) {
        if (w != null) view.dom.style.width = typeof w === 'number' ? w + 'px' : w;
        if (h != null) view.dom.style.height = typeof h === 'number' ? h + 'px' : h;
        view.requestMeasure();
      },
      getWrapperElement() { return view.dom; },
      execCommand(cmd) {
        if (cmd === 'selectAll') cm6.selectAll(view);
        else if (cmd === 'undo') cm6.undo(view);
        else if (cmd === 'redo') cm6.redo(view);
        else if (cmd === 'foldAll') cm6.foldAll(view);
        else if (cmd === 'unfoldAll') cm6.unfoldAll(view);
        else if (cmd === 'indentMore') cm6.indentMore(view);
        else if (cmd === 'indentLess') cm6.indentLess(view);
        else if (cmd === 'find' && typeof toggleEditorFind === 'function') toggleEditorFind();
      },
      setDiagnostics(diags) {
        try {
          const list = Array.isArray(diags) ? diags : [];
          const doc = view.state.doc;
          const mapped = list.map(d => {
            const ln = Math.min(doc.lines, Math.max(1, Number(d.line) || 1));
            const lineObj = doc.line(ln);
            const ch = Math.min(lineObj.length, Math.max(0, (Number(d.col) || 1) - 1));
            const from = lineObj.from + ch;
            const to = Math.min(lineObj.to, Math.max(from + 1, lineObj.from + lineObj.length));
            return {
              from,
              to: to <= from ? Math.min(doc.length, from + 1) : to,
              severity: d.severity === 'error' ? 'error' : 'warning',
              message: String(d.message || ''),
              source: d.source || 'webtun',
            };
          });
          view.dispatch(cm6.setDiagnostics(view.state, mapped));
        } catch {}
      },
      setDiffLines(diffMap) {
        try {
          view.dispatch({ effects: cm6.setDiffEffect.of(diffMap instanceof Map ? diffMap : new Map()) });
        } catch {}
      },
      flashLine(line1) {
        try {
          clearTimeout(flashTimer);
          view.dispatch({ effects: cm6.flashLineEffect.of(Number(line1) || 0) });
          flashTimer = setTimeout(() => {
            try { view.dispatch({ effects: cm6.flashLineEffect.of(0) }); } catch {}
          }, 1400);
        } catch {}
      },
      setCompletions(words, paths) {
        if (Array.isArray(words)) completionWords = words;
        if (Array.isArray(paths)) pathCompletions = paths;
      },
      foldAll() { cm6.foldAll(view); },
      unfoldAll() { cm6.unfoldAll(view); },
      destroy() {
        clearTimeout(flashTimer);
        try { view.destroy(); } catch {}
      },
    };
    return adapter;
  }

  function create(hostOrTextarea, opts) {
    if (typeof window.WebTunCM6 !== 'undefined') {
      const cm6 = createCM6(hostOrTextarea, opts);
      if (cm6) return cm6;
    }
    if (typeof CodeMirror === 'undefined') return null;
    const options = Object.assign({}, opts || {});
    let cm;
    if (hostOrTextarea && hostOrTextarea.tagName === 'TEXTAREA') {
      cm = CodeMirror.fromTextArea(hostOrTextarea, options);
    } else {
      cm = CodeMirror(hostOrTextarea, options);
    }
    return wrapCM5(cm);
  }

  window.WebTunEditorAdapter = {
    get engine() { return typeof window.WebTunCM6 !== 'undefined' ? 'cm6' : 'cm5'; },
    create,
    wrapCM5,
  };
})();
