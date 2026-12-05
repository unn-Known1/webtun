// ── Editor Engine Adapter (F-08 Phase 2) ──
// Uniform interface over CodeMirror 5 so panel and file tabs never depend on
// CM5-specific APIs directly, enabling a drop-in swap to CM6 once vendored.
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
      lineCount() { return cm.lineCount(); },
      getLine(line) { return cm.getLine(line); },
      on(event, fn) { cm.on(event, fn); },
      off(event, fn) { cm.off(event, fn); },
      focus() { cm.focus(); },
      refresh() { cm.refresh(); },
      setSize(w, h) { cm.setSize(w, h); },
      getWrapperElement() { return cm.getWrapperElement(); },
      execCommand(cmd) { cm.execCommand(cmd); },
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

  function create(hostOrTextarea, opts) {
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
    engine: 'cm5',
    create,
    wrapCM5,
  };
})();
