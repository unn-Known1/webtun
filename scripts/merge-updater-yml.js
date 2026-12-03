#!/usr/bin/env node
'use strict';

// Merges multi-arch electron-updater YAML manifests (e.g. latest-mac.yml from
// arm64 and x64 runners) into a single deduplicated manifest while preserving
// top-level version/releaseDate/path/sha512 metadata.
// Usage: node scripts/merge-updater-yml.js <output.yml> <input1.yml> [input2.yml ...]

const fs = require('fs');

function parseUpdaterYaml(text) {
  const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
  const top = {};
  const files = [];
  let inFiles = false;
  let cur = null;

  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    if (/^files:\s*$/.test(raw)) {
      inFiles = true;
      continue;
    }
    if (inFiles && /^\s+-\s+/.test(raw)) {
      cur = {};
      files.push(cur);
      const rest = raw.replace(/^\s+-\s+/, '');
      const m = rest.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (m) cur[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
      continue;
    }
    if (inFiles && /^\s{4,}/.test(raw) && cur) {
      const m = raw.trim().match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
      if (m) cur[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
      continue;
    }
    inFiles = false;
    cur = null;
    const m = raw.match(/^([A-Za-z0-9_-]+):\s*(.*)$/);
    if (m) top[m[1]] = m[2].replace(/^['"]|['"]$/g, '');
  }
  return { top, files };
}

function serializeUpdaterYaml(merged) {
  const out = [];
  if (merged.top.version) out.push(`version: ${merged.top.version}`);
  out.push('files:');
  for (const f of merged.files) {
    if (!f.url) continue;
    out.push(`  - url: ${f.url}`);
    if (f.sha512) out.push(`    sha512: ${f.sha512}`);
    if (f.size !== undefined && f.size !== '') out.push(`    size: ${f.size}`);
    if (f.blockMapSize !== undefined && f.blockMapSize !== '') out.push(`    blockMapSize: ${f.blockMapSize}`);
  }
  for (const k of ['path', 'sha512', 'releaseDate']) {
    if (merged.top[k]) out.push(`${k}: ${merged.top[k]}`);
  }
  return out.join('\n') + '\n';
}

function mergeUpdaterYamlTexts(texts) {
  const top = {};
  const byUrl = new Map();
  for (const t of texts) {
    const parsed = parseUpdaterYaml(t);
    for (const [k, v] of Object.entries(parsed.top)) {
      if (!top[k] && v) top[k] = v;
    }
    for (const f of parsed.files) {
      if (f.url && !byUrl.has(f.url)) byUrl.set(f.url, f);
    }
  }
  const files = [...byUrl.values()].sort((a, b) => String(a.url).localeCompare(String(b.url)));
  if (!top.path && files[0]) {
    top.path = files[0].url;
    if (files[0].sha512) top.sha512 = files[0].sha512;
  }
  return serializeUpdaterYaml({ top, files });
}

if (require.main === module) {
  const [outPath, ...inputs] = process.argv.slice(2);
  if (!outPath || inputs.length === 0) {
    console.error('Usage: node scripts/merge-updater-yml.js <output.yml> <input1.yml> [input2.yml ...]');
    process.exit(2);
  }
  const texts = inputs.filter(p => fs.existsSync(p)).map(p => fs.readFileSync(p, 'utf8'));
  if (!texts.length) {
    console.error('merge-updater-yml: no readable input files');
    process.exit(1);
  }
  fs.writeFileSync(outPath, mergeUpdaterYamlTexts(texts), 'utf8');
  console.log(`merge-updater-yml: wrote ${outPath} from ${texts.length} input(s)`);
}

module.exports = { parseUpdaterYaml, serializeUpdaterYaml, mergeUpdaterYamlTexts };
