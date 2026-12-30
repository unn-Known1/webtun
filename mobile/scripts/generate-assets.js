#!/usr/bin/env node
'use strict';

// Zero-dependency PNG generator reproducing public/icon.svg geometry for Capacitor resources.
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

const OUT_DIR = path.resolve(__dirname, '..', 'resources');

const CRC_TABLE = new Uint32Array(256);
for (let n = 0; n < 256; n++) {
  let c = n;
  for (let k = 0; k < 8; k++) {
    c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
  }
  CRC_TABLE[n] = c >>> 0;
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, 'ascii');
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

function writePng(filename, width, height, rgba, hasAlpha) {
  const colorType = hasAlpha ? 6 : 2;
  const bpp = hasAlpha ? 4 : 3;
  const raw = Buffer.alloc((width * bpp + 1) * height);
  for (let y = 0; y < height; y++) {
    const rowStart = y * (width * bpp + 1);
    raw[rowStart] = 0;
    for (let x = 0; x < width; x++) {
      const si = (y * width + x) * 4;
      const di = rowStart + 1 + x * bpp;
      raw[di] = rgba[si];
      raw[di + 1] = rgba[si + 1];
      raw[di + 2] = rgba[si + 2];
      if (hasAlpha) raw[di + 3] = rgba[si + 3];
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = colorType;
  const idat = zlib.deflateSync(raw, { level: 9 });
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
  fs.writeFileSync(path.join(OUT_DIR, filename), png);
}

function parseHex(hex) {
  const clean = hex.replace('#', '');
  return [
    parseInt(clean.slice(0, 2), 16),
    parseInt(clean.slice(2, 4), 16),
    parseInt(clean.slice(4, 6), 16),
  ];
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function distToRoundedRectStroke(px, py, x, y, w, h, r) {
  const cx = x + w / 2;
  const cy = y + h / 2;
  const hw = w / 2 - r;
  const hh = h / 2 - r;
  const dx = Math.abs(px - cx) - hw;
  const dy = Math.abs(py - cy) - hh;
  const outer = Math.hypot(Math.max(dx, 0), Math.max(dy, 0));
  const inner = Math.min(Math.max(dx, dy), 0);
  return Math.abs(outer + inner - r);
}

function renderGlyph(width, height, bgHex, fgHex, scale, transparentBg) {
  const buf = new Uint8Array(width * height * 4);
  const bg = parseHex(bgHex);
  const fg = parseHex(fgHex);
  const glyphSize = Math.min(width, height) * scale;
  const unit = glyphSize / 24;
  const ox = (width - glyphSize) / 2;
  const oy = (height - glyphSize) / 2;
  const halfStroke = 0.75 * unit;

  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const i = (y * width + x) * 4;
      const gx = (x + 0.5 - ox) / unit;
      const gy = (y + 0.5 - oy) / unit;

      let alpha = 0;
      if (gx >= 0 && gx <= 24 && gy >= 0 && gy <= 24) {
        const dRect = distToRoundedRectStroke(gx, gy, 2, 4, 20, 16, 2) * unit;
        const dL1 = distToSegment(gx, gy, 6, 8, 10, 8) * unit;
        const dL2 = distToSegment(gx, gy, 6, 12, 10, 12) * unit;
        const dL3 = distToSegment(gx, gy, 12, 8, 18, 8) * unit;
        const dL4 = distToSegment(gx, gy, 12, 12, 18, 12) * unit;
        const d = Math.min(dRect, dL1, dL2, dL3, dL4);
        alpha = Math.max(0, Math.min(1, halfStroke + 0.5 - d));
      }

      if (transparentBg) {
        buf[i] = fg[0];
        buf[i + 1] = fg[1];
        buf[i + 2] = fg[2];
        buf[i + 3] = Math.round(alpha * 255);
      } else {
        buf[i] = Math.round(bg[0] * (1 - alpha) + fg[0] * alpha);
        buf[i + 1] = Math.round(bg[1] * (1 - alpha) + fg[1] * alpha);
        buf[i + 2] = Math.round(bg[2] * (1 - alpha) + fg[2] * alpha);
        buf[i + 3] = 255;
      }
    }
  }
  return buf;
}

fs.mkdirSync(OUT_DIR, { recursive: true });

// Opaque 1024x1024 iOS/Store icon (no alpha channel)
writePng('icon.png', 1024, 1024, renderGlyph(1024, 1024, '#1a1b26', '#c0caf5', 0.62, false), false);
// Android adaptive foreground (transparent) & solid background
writePng('icon-foreground.png', 1024, 1024, renderGlyph(1024, 1024, '#1a1b26', '#c0caf5', 0.48, true), true);
writePng('icon-background.png', 1024, 1024, renderGlyph(1024, 1024, '#1a1b26', '#1a1b26', 0.1, false), false);
// Light & dark splashes (1024x1024 square centered art, compact size for git)
writePng('splash.png', 1024, 1024, renderGlyph(1024, 1024, '#f9f9fb', '#1f1f30', 0.24, false), false);
writePng('splash-dark.png', 1024, 1024, renderGlyph(1024, 1024, '#1a1b26', '#c0caf5', 0.24, false), false);

console.log('Generated mobile icon and splash PNG assets in mobile/resources/');
