#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');

const ROOT = path.resolve(__dirname, '..', '..');
const MOBILE = path.resolve(__dirname, '..');
const checkOnly = process.argv.includes('--check');

function computeVersionCode(version) {
  const parts = String(version).split('-')[0].split('.').map(Number);
  if (parts.length !== 3 || parts.some((n) => !Number.isInteger(n) || n < 0)) {
    throw new Error(`Invalid semver version: ${version}`);
  }
  const [major, minor, patch] = parts;
  return major * 1000000 + minor * 10000 + patch * 100;
}

const rootPkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const version = rootPkg.version;
const versionCode = Number(process.env.VERSION_CODE || computeVersionCode(version));
const buildNumber = String(process.env.BUILD_NUMBER || versionCode);

if (!Number.isInteger(versionCode) || versionCode < 1) {
  throw new Error(`Invalid VERSION_CODE: ${process.env.VERSION_CODE}`);
}

const errors = [];

function syncFile(relPath, transform) {
  const full = path.join(MOBILE, relPath);
  if (!fs.existsSync(full)) return;
  const before = fs.readFileSync(full, 'utf8');
  const after = transform(before);
  if (before !== after) {
    if (checkOnly) {
      errors.push(`${relPath} is out of sync with root version ${version}`);
    } else {
      fs.writeFileSync(full, after, 'utf8');
      console.log(`Updated ${relPath} -> ${version} (build ${versionCode})`);
    }
  }
}

syncFile('package.json', (src) => {
  const obj = JSON.parse(src);
  obj.version = version;
  return JSON.stringify(obj, null, 2) + '\n';
});

syncFile('android/app/build.gradle', (src) => {
  let out = src.replace(/versionName\s+["'][^"']+["']/, `versionName "${version}"`);
  out = out.replace(/versionCode\s+\d+/, `versionCode ${versionCode}`);
  return out;
});

syncFile('ios/App/App.xcodeproj/project.pbxproj', (src) => {
  let out = src.replace(/MARKETING_VERSION\s*=\s*[^;]+;/g, `MARKETING_VERSION = ${version};`);
  out = out.replace(/CURRENT_PROJECT_VERSION\s*=\s*[^;]+;/g, `CURRENT_PROJECT_VERSION = ${buildNumber};`);
  return out;
});

if (errors.length > 0) {
  for (const err of errors) console.error('ERROR:', err);
  process.exit(1);
}

console.log(`Mobile version check OK: ${version} (code ${versionCode}, ios build ${buildNumber})`);
