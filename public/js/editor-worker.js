// WebTun frontend - editor-worker.js
// Background worker (also safe in main thread) for zero-config symbol outlines,
// enclosing scope breadcrumbs, and local identifier completion.

(function initWebTunEditorWorker(root) {
  function extractSymbolsAndWords(text, fileName) {
    const src = String(text || '');
    const lines = src.split('\n');
    const ext = (String(fileName || '').match(/\.([^.]+)$/)?.[1] || '').toLowerCase();
    const symbols = [];
    const wordSet = new Set();

    const maxLines = Math.min(lines.length, 20000);
    for (let i = 0; i < maxLines; i++) {
      const line = lines[i];
      const trimmed = line.trim();
      const lineNo = i + 1;
      const indent = line.length - line.trimStart().length;

      if (trimmed) {
        if (ext === 'md' || ext === 'markdown') {
          const hm = trimmed.match(/^(#{1,6})\s+(.+?)\s*#*$/);
          if (hm) {
            symbols.push({ name: hm[2].slice(0, 80), kind: 'heading', line: lineNo, depth: hm[1].length - 1 });
          }
        } else if (ext === 'py') {
          let m = trimmed.match(/^(?:async\s+)?def\s+([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
          if (m) symbols.push({ name: m[1], kind: 'fn', line: lineNo, depth: Math.floor(indent / 4) });
          else if ((m = trimmed.match(/^class\s+([A-Za-z_][A-Za-z0-9_]*)/))) {
            symbols.push({ name: m[1], kind: 'class', line: lineNo, depth: Math.floor(indent / 4) });
          }
        } else if (ext === 'go') {
          let m = trimmed.match(/^func\s+(?:\([^)]+\)\s*)?([A-Za-z_][A-Za-z0-9_]*)\s*\(/);
          if (m) symbols.push({ name: m[1], kind: 'fn', line: lineNo, depth: 0 });
          else if ((m = trimmed.match(/^type\s+([A-Za-z_][A-Za-z0-9_]*)\s+(?:struct|interface)\b/))) {
            symbols.push({ name: m[1], kind: 'type', line: lineNo, depth: 0 });
          }
        } else if (ext === 'rs') {
          let m = trimmed.match(/^(?:pub\s+)?(?:async\s+)?fn\s+([A-Za-z_][A-Za-z0-9_]*)/);
          if (m) symbols.push({ name: m[1], kind: 'fn', line: lineNo, depth: Math.floor(indent / 4) });
          else if ((m = trimmed.match(/^(?:pub\s+)?(?:struct|enum|trait)\s+([A-Za-z_][A-Za-z0-9_]*)/))) {
            symbols.push({ name: m[1], kind: 'type', line: lineNo, depth: Math.floor(indent / 4) });
          } else if ((m = trimmed.match(/^impl(?:<[^>]+>)?\s+([A-Za-z_][A-Za-z0-9_:]*)/))) {
            symbols.push({ name: 'impl ' + m[1], kind: 'class', line: lineNo, depth: 0 });
          }
        } else if (ext === 'css' || ext === 'scss') {
          const m = trimmed.match(/^([.@#a-zA-Z][^{};]{1,64})\s*\{/);
          if (m && !/^(from|to|\d+%)$/.test(m[1].trim())) {
            symbols.push({ name: m[1].trim(), kind: 'rule', line: lineNo, depth: Math.floor(indent / 2) });
          }
        } else if (ext === 'sh' || ext === 'bash' || ext === 'zsh') {
          const m = trimmed.match(/^(?:function\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*\(\s*\)\s*\{?/);
          if (m) symbols.push({ name: m[1], kind: 'fn', line: lineNo, depth: 0 });
        } else {
          // JS / TS / Java / C# / C++ / PHP / Ruby / general brace languages
          let m = trimmed.match(/^(?:export\s+(?:default\s+)?)?(?:async\s+)?function\*?\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(/);
          if (m) {
            symbols.push({ name: m[1], kind: 'fn', line: lineNo, depth: Math.floor(indent / 2) });
          } else if ((m = trimmed.match(/^(?:export\s+(?:default\s+)?)?(?:abstract\s+)?class\s+([A-Za-z_$][A-Za-z0-9_$]*)/))) {
            symbols.push({ name: m[1], kind: 'class', line: lineNo, depth: Math.floor(indent / 2) });
          } else if ((m = trimmed.match(/^(?:export\s+)?(?:interface|type|enum)\s+([A-Za-z_$][A-Za-z0-9_$]*)/))) {
            symbols.push({ name: m[1], kind: 'type', line: lineNo, depth: Math.floor(indent / 2) });
          } else if ((m = trimmed.match(/^(?:export\s+)?(?:const|let|var)\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*=\s*(?:async\s+)?(?:\([^)]*\)|[A-Za-z_$][A-Za-z0-9_$]*)\s*=>/))) {
            symbols.push({ name: m[1], kind: 'fn', line: lineNo, depth: Math.floor(indent / 2) });
          } else if ((m = trimmed.match(/^(?:public|private|protected|static|async|\s)*([A-Za-z_$][A-Za-z0-9_$]*)\s*\([^;{}]*\)\s*\{/)) && !/^(if|for|while|switch|catch|else|return)$/.test(m[1])) {
            symbols.push({ name: m[1], kind: 'method', line: lineNo, depth: Math.floor(indent / 2) });
          }
        }
      }

      if (wordSet.size < 600) {
        const words = line.match(/[A-Za-z_$][A-Za-z0-9_$]{2,40}/g);
        if (words) {
          for (let w = 0; w < words.length && wordSet.size < 600; w++) {
            wordSet.add(words[w]);
          }
        }
      }
    }

    return {
      symbols: symbols.slice(0, 500),
      words: Array.from(wordSet),
    };
  }

  root.WebTunSymbolParser = { extractSymbolsAndWords };

  if (typeof window === 'undefined' && typeof self !== 'undefined' && typeof self.postMessage === 'function') {
    self.onmessage = function (ev) {
      const msg = ev && ev.data ? ev.data : {};
      if (msg.type === 'analyze') {
        const res = extractSymbolsAndWords(msg.text, msg.fileName);
        self.postMessage({ id: msg.id, path: msg.path, symbols: res.symbols, words: res.words });
      }
    };
  }
})(typeof self !== 'undefined' ? self : globalThis);
