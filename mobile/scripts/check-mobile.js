#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const ROOT = path.resolve(__dirname, '..', '..');
const MOBILE = path.resolve(__dirname, '..');
const errors = [];

function fail(msg) {
  errors.push(msg);
}

function readRel(rel) {
  const full = path.join(MOBILE, rel);
  if (!fs.existsSync(full)) {
    fail(`Missing required file: mobile/${rel}`);
    return '';
  }
  return fs.readFileSync(full, 'utf8');
}

// 1. Check JS syntax across launcher, scripts, and QR encoder
for (const rel of ['www/launcher.js', 'scripts/sync-version.js', 'scripts/check-mobile.js', 'scripts/generate-assets.js']) {
  const full = path.join(MOBILE, rel);
  if (!fs.existsSync(full)) {
    fail(`Missing JS file: mobile/${rel}`);
    continue;
  }
  try {
    execFileSync(process.execPath, ['--check', full], { stdio: 'pipe' });
  } catch (err) {
    fail(`Syntax check failed for mobile/${rel}: ${err.stderr?.toString() || err.message}`);
  }
}

// 2. Verify Capacitor plugin major-version alignment in mobile/package.json
const mobilePkg = JSON.parse(readRel('package.json') || '{}');
const coreVer = mobilePkg.dependencies && mobilePkg.dependencies['@capacitor/core'];
const coreMajor = coreVer ? String(coreVer).replace(/^[^\d]*/, '').split('.')[0] : '';
if (!coreMajor) {
  fail('mobile/package.json missing @capacitor/core');
} else {
  // Packages whose major version trails @capacitor/core (e.g. keep-awake@5.x targets Capacitor 6).
  const expectedMajorOverride = coreMajor === '6'
    ? { '@capacitor-community/keep-awake': '5' }
    : {};
  for (const [dep, ver] of Object.entries(mobilePkg.dependencies || {})) {
    if (dep.startsWith('@capacitor/') || dep.startsWith('@aparajita/') || dep.startsWith('@capacitor-community/') || dep.startsWith('@capacitor-mlkit/')) {
      const maj = String(ver).replace(/^[^\d]*/, '').split('.')[0];
      const expectedMaj = expectedMajorOverride[dep] || coreMajor;
      if (maj !== expectedMaj) {
        fail(`Plugin version mismatch: ${dep}@${ver} does not match expected major ${expectedMaj} for @capacitor/core ${coreMajor}`);
      }
    }
  }
}

// 3. Verify ISO/IEC 18004 QR format bits & dark module across multiple payloads
try {
  const qr = require(path.join(ROOT, 'public/vendor/qr-svg.js'));
  const formatInfoBits = (mask) => {
    const data = mask & 7;
    let d = data << 10;
    for (let i = 14; i >= 10; i--) if ((d >> i) & 1) d ^= 0x537 << (i - 10);
    return ((data << 10) | d) ^ 0x5412;
  };
  for (const payload of [
    'webtun://connect?url=https%3A%2F%2Fbox.example.com&name=Home',
    'webtun://connect?url=https%3A%2F%2Fvery-long-tunnel-subdomain.trycloudflare.com&name=Prod',
    'https://localhost:3000',
  ]) {
    const e = qr.encode(payload);
    if (e.modules[e.size - 8][8] !== 1) {
      fail(`QR dark module (size-8, 8) is not 1 for payload: ${payload}`);
    }
    const expected = formatInfoBits(e.mask).toString(2).padStart(15, '0');
    const copy1 = [
      e.modules[8][0], e.modules[8][1], e.modules[8][2], e.modules[8][3], e.modules[8][4], e.modules[8][5],
      e.modules[8][7], e.modules[8][8], e.modules[7][8],
      e.modules[5][8], e.modules[4][8], e.modules[3][8], e.modules[2][8], e.modules[1][8], e.modules[0][8],
    ].join('');
    const copy2 = [];
    for (let i = 0; i < 7; i++) copy2.push(e.modules[e.size - 1 - i][8]);
    for (let i = 7; i < 15; i++) copy2.push(e.modules[8][e.size - 15 + i]);
    if (copy1 !== expected || copy2.join('') !== expected) {
      fail(`QR format info mismatch for mask ${e.mask}: expected ${expected}, got copy1=${copy1} copy2=${copy2.join('')}`);
    }
  }
} catch (err) {
  fail(`QR encoder verification failed: ${err.message}`);
}

// 4. Ensure Host Launcher HTML has zero inline event handlers and zero external CDN refs
const html = readRel('www/index.html');
if (html) {
  if (/\son[a-z]+\s*=/i.test(html)) {
    fail('mobile/www/index.html contains forbidden inline event handler attribute (on*=)');
  }
  if (/<script[^>]+src=["']https?:/i.test(html) || /<link[^>]+href=["']https?:/i.test(html)) {
    fail('mobile/www/index.html must not depend on external CDN URLs');
  }
  if (!/Content-Security-Policy/i.test(html)) {
    fail('mobile/www/index.html is missing a Content-Security-Policy meta tag');
  }
}

// 5. Validate launcher shortcut & URL safety
try {
  const launcher = require(path.join(MOBILE, 'www/launcher.js'));
  if (!launcher.parsePairingLink('webtun://connect?shortcut=newTerm').shortcut) {
    fail('launcher.js must support webtun://connect?shortcut=newTerm');
  }
  if (launcher.validateServerUrl('javascript:alert(1)').ok) {
    fail('launcher.js must reject javascript: URLs');
  }
  if (launcher.parsePairingLink('webtun://connect?url=https%3A%2F%2Fbox.example.com&pin=1234').ok) {
    fail('launcher.js must reject pairing links containing pin=');
  }
} catch (err) {
  fail(`launcher.js check failed: ${err.message}`);
}

// 6. Validate capacitor.config.ts security invariants
const capCfg = readRel('capacitor.config.ts');
if (capCfg) {
  if (!/CapacitorHttp\s*:\s*\{[\s\S]*?enabled\s*:\s*false/.test(capCfg)) {
    fail('capacitor.config.ts must keep plugins.CapacitorHttp.enabled set to false');
  }
  if (/allowNavigation\s*:\s*\[[^\]]*['"]\*['"]/.test(capCfg)) {
    fail('capacitor.config.ts must not use wildcard allowNavigation: ["*"]');
  }
  if (!/allowMixedContent\s*:\s*false/.test(capCfg)) {
    fail('capacitor.config.ts must set android.allowMixedContent: false');
  }
  if (!/webContentsDebuggingEnabled\s*:\s*false/.test(capCfg)) {
    fail('capacitor.config.ts must set android.webContentsDebuggingEnabled: false');
  }
  if (!/io\.github\.unnknown1\.webtun/.test(capCfg)) {
    fail('capacitor.config.ts appId must match io.github.unnknown1.webtun');
  }
}

// 7. Validate Android & iOS bridge security & completeness invariants
const nsc = readRel('android/app/src/main/res/xml/network_security_config.xml');
if (nsc && !/cleartextTrafficPermitted="false"/.test(nsc)) {
  fail('network_security_config.xml must default cleartextTrafficPermitted="false"');
}
const manifest = readRel('android/app/src/main/AndroidManifest.xml');
if (manifest && !/networkSecurityConfig/.test(manifest)) {
  fail('AndroidManifest.xml must reference @xml/network_security_config');
}
readRel('android/app/build.gradle');
readRel('android/app/proguard-rules.pro');
readRel('android/app/src/main/res/xml/shortcuts.xml');
readRel('android/app/src/main/res/values/styles.xml');

const mainJava = readRel('android/app/src/main/java/io/github/unnknown1/webtun/MainActivity.java');
if (mainJava) {
  if (/new WebViewClient\s*\(/.test(mainJava)) {
    fail('MainActivity.java must extend BridgeWebViewClient rather than new WebViewClient()');
  }
  if (/new WebChromeClient\s*\(/.test(mainJava)) {
    fail('MainActivity.java must extend BridgeWebChromeClient rather than new WebChromeClient()');
  }
  if (/Collections\.singleton\(\s*"\*"\s*\)/.test(mainJava)) {
    fail('MainActivity.java must not pass wildcard "*" origin to addWebMessageListener');
  }
  if (/lower\.contains\(key\s*\+\s*"="\)/.test(mainJava)) {
    fail('MainActivity.java must parse query parameter keys exactly rather than substring matching');
  }
  if (!/addDocumentStartJavaScript/.test(mainJava)) {
    fail('MainActivity.java should inject window.webtunMobile via addDocumentStartJavaScript');
  }
  if (!/setOnCancelListener/.test(mainJava)) {
    fail('MainActivity.java must wire setOnCancelListener on sensitive file AlertDialog');
  }
  if (!/BuildConfig\.STORE_BUILD/.test(mainJava)) {
    fail('MainActivity.java must enforce BuildConfig.STORE_BUILD policy natively in switchHost');
  }
}

const infoPlist = readRel('ios/App/App/Info.plist');
for (const key of ['NSLocalNetworkUsageDescription', 'NSCameraUsageDescription', 'NSFaceIDUsageDescription', 'ITSAppUsesNonExemptEncryption', 'CFBundleURLTypes']) {
  if (infoPlist && !infoPlist.includes(key)) {
    fail(`Info.plist is missing required key: ${key}`);
  }
}
const privacy = readRel('ios/App/App/PrivacyInfo.xcprivacy');
for (const api of ['NSPrivacyAccessedAPICategoryUserDefaults', 'NSPrivacyAccessedAPICategoryFileTimestamp', 'NSPrivacyAccessedAPICategoryDiskSpace', 'NSPrivacyAccessedAPICategorySystemBootTime']) {
  if (privacy && !privacy.includes(api)) {
    fail(`PrivacyInfo.xcprivacy is missing required API declaration: ${api}`);
  }
}
readRel('ios/ExportOptions.plist');
const bridgeSwift = readRel('ios/App/App/WebTunBridge.swift');
if (bridgeSwift) {
  if (!/previousNavDelegate/.test(bridgeSwift)) {
    fail('WebTunBridge.swift must preserve and forward Capacitor navigationDelegate');
  }
  if (!/popoverPresentationController/.test(bridgeSwift)) {
    fail('WebTunBridge.swift must configure popoverPresentationController for iPadOS share sheet safety');
  }
  if (/allWebsiteDataTypes/.test(bridgeSwift)) {
    fail('WebTunBridge.swift clearCache must not wipe allWebsiteDataTypes (cookies/localStorage)');
  }
  if (!/URLSessionDownloadDelegate/.test(bridgeSwift)) {
    fail('WebTunBridge.swift must implement URLSessionDownloadDelegate for live download progress');
  }
  if (!/removeScriptMessageHandler/.test(bridgeSwift)) {
    fail('WebTunBridge.swift must call removeScriptMessageHandler before re-adding to prevent duplicate handler crash');
  }
  if (!/WeakScriptMessageHandler/.test(bridgeSwift)) {
    fail('WebTunBridge.swift should use WeakScriptMessageHandler to avoid retain cycle');
  }
}
readRel('ios/App/App/AppDelegate.swift');
readRel('ios/App/App/WebTunViewController.swift');

// 8. Verify required PNG icon/splash assets exist
for (const png of ['icon.png', 'icon-foreground.png', 'icon-background.png', 'splash.png', 'splash-dark.png']) {
  const full = path.join(MOBILE, 'resources', png);
  if (!fs.existsSync(full) || fs.statSync(full).size < 100) {
    fail(`Missing or empty asset: mobile/resources/${png}`);
  }
}

if (errors.length > 0) {
  console.error('Mobile checks failed:');
  for (const e of errors) console.error('  - ' + e);
  process.exit(1);
}

console.log('All mobile static checks passed.');
