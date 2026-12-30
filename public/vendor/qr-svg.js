/* Minimal zero-dependency QR Code SVG encoder (ISO/IEC 18004, byte mode, EC-L/M, versions 1–10).
 * Exposes window.WebTunQR.toSvg(text, opts) and module.exports = { toSvg, encode }.
 * Used offline for Settings → Mobile pairing QR codes (webtun://connect?...).
 */
(function (root, factory) {
  'use strict';
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.WebTunQR = factory();
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  // GF(256) with primitive polynomial 0x11d (x^8 + x^4 + x^3 + x^2 + 1)
  const EXP = new Uint8Array(512);
  const LOG = new Uint8Array(256);
  (function initGF() {
    let x = 1;
    for (let i = 0; i < 255; i++) {
      EXP[i] = x;
      LOG[x] = i;
      x <<= 1;
      if (x & 0x100) x ^= 0x11d;
    }
    for (let i = 255; i < 512; i++) EXP[i] = EXP[i - 255];
  })();

  function gfMul(a, b) {
    if (a === 0 || b === 0) return 0;
    return EXP[LOG[a] + LOG[b]];
  }

  function polyMul(a, b) {
    const out = new Uint8Array(a.length + b.length - 1);
    for (let i = 0; i < a.length; i++) {
      for (let j = 0; j < b.length; j++) out[i + j] ^= gfMul(a[i], b[j]);
    }
    return out;
  }

  function rsGenerator(degree) {
    let g = new Uint8Array([1]);
    for (let i = 0; i < degree; i++) g = polyMul(g, new Uint8Array([1, EXP[i]]));
    return g;
  }

  function rsCompute(data, ecCount) {
    const gen = rsGenerator(ecCount);
    const rem = new Uint8Array(data.length + ecCount);
    rem.set(data, 0);
    for (let i = 0; i < data.length; i++) {
      const coef = rem[i];
      if (coef !== 0) {
        for (let j = 0; j < gen.length; j++) rem[i + j] ^= gfMul(gen[j], coef);
      }
    }
    return rem.slice(data.length);
  }

  // EC level M (format bits 00, masked with 101010000010010)
  // [version, totalDataCodewords, ecPerBlock, blocksG1, dataG1, blocksG2, dataG2, alignCenters]
  const VERSION_SPECS = [
    null,
    [1, 16, 10, 1, 16, 0, 0, []],
    [2, 28, 16, 1, 28, 0, 0, [6, 18]],
    [3, 44, 26, 1, 44, 0, 0, [6, 22]],
    [4, 64, 18, 2, 32, 0, 0, [6, 26]],
    [5, 86, 24, 2, 43, 0, 0, [6, 30]],
    [6, 108, 16, 4, 27, 0, 0, [6, 34]],
    [7, 124, 18, 4, 31, 0, 0, [6, 22, 38]],
    [8, 154, 22, 2, 38, 2, 39, [6, 24, 42]],
    [9, 182, 22, 3, 36, 2, 37, [6, 26, 46]],
    [10, 216, 26, 4, 43, 1, 44, [6, 28, 50]],
  ];

  // BCH(18,6) version info for versions 7..10
  function versionInfoBits(ver) {
    let d = ver << 12;
    const g = 0x1f25;
    for (let i = 17; i >= 12; i--) {
      if ((d >> i) & 1) d ^= g << (i - 12);
    }
    return (ver << 12) | d;
  }

  // BCH(15,5) format info for EC-M (00) + mask (0..7)
  function formatInfoBits(mask) {
    const data = mask & 7; // EC-M = 0b00
    let d = data << 10;
    const g = 0x537;
    for (let i = 14; i >= 10; i--) {
      if ((d >> i) & 1) d ^= g << (i - 10);
    }
    return ((data << 10) | d) ^ 0x5412;
  }

  function utf8Bytes(str) {
    if (typeof TextEncoder !== 'undefined') return Array.from(new TextEncoder().encode(str));
    const out = [];
    for (let i = 0; i < str.length; i++) {
      let c = str.charCodeAt(i);
      if (c < 0x80) out.push(c);
      else if (c < 0x800) out.push(0xc0 | (c >> 6), 0x80 | (c & 0x3f));
      else if (c < 0xd800 || c >= 0xe000) out.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      else {
        i++;
        c = 0x10000 + (((c & 0x3ff) << 10) | (str.charCodeAt(i) & 0x3ff));
        out.push(0xf0 | (c >> 18), 0x80 | ((c >> 12) & 0x3f), 0x80 | ((c >> 6) & 0x3f), 0x80 | (c & 0x3f));
      }
    }
    return out;
  }

  function pickVersion(byteLen) {
    for (let v = 1; v < VERSION_SPECS.length; v++) {
      const capBits = VERSION_SPECS[v][1] * 8;
      const countBits = v <= 9 ? 8 : 16;
      const needBits = 4 + countBits + byteLen * 8;
      if (needBits <= capBits) return VERSION_SPECS[v];
    }
    throw new Error('QR payload too long (max ~213 bytes at EC-M v10)');
  }

  function buildCodewords(bytes, spec) {
    const [ver, totalData, ecPerBlock, b1, d1, b2, d2] = spec;
    const countBits = ver <= 9 ? 8 : 16;
    const bits = [];
    const pushBits = (val, len) => {
      for (let i = len - 1; i >= 0; i--) bits.push((val >> i) & 1);
    };
    pushBits(0b0100, 4); // byte mode
    pushBits(bytes.length, countBits);
    for (const b of bytes) pushBits(b, 8);
    const maxBits = totalData * 8;
    const term = Math.min(4, maxBits - bits.length);
    for (let i = 0; i < term; i++) bits.push(0);
    while (bits.length % 8 !== 0) bits.push(0);
    const data = [];
    for (let i = 0; i < bits.length; i += 8) {
      let v = 0;
      for (let j = 0; j < 8; j++) v = (v << 1) | bits[i + j];
      data.push(v);
    }
    const pads = [0xec, 0x11];
    let pi = 0;
    while (data.length < totalData) { data.push(pads[pi & 1]); pi++; }

    const dataBlocks = [];
    const ecBlocks = [];
    let off = 0;
    for (let i = 0; i < b1; i++) {
      const blk = Uint8Array.from(data.slice(off, off + d1));
      off += d1;
      dataBlocks.push(blk);
      ecBlocks.push(rsCompute(blk, ecPerBlock));
    }
    for (let i = 0; i < b2; i++) {
      const blk = Uint8Array.from(data.slice(off, off + d2));
      off += d2;
      dataBlocks.push(blk);
      ecBlocks.push(rsCompute(blk, ecPerBlock));
    }

    const out = [];
    const maxD = Math.max(d1, d2);
    for (let i = 0; i < maxD; i++) {
      for (const blk of dataBlocks) if (i < blk.length) out.push(blk[i]);
    }
    for (let i = 0; i < ecPerBlock; i++) {
      for (const blk of ecBlocks) out.push(blk[i]);
    }
    return out;
  }

  function createMatrix(ver, alignCenters) {
    const size = ver * 4 + 17;
    const mat = Array.from({ length: size }, () => new Int8Array(size)); // 0/1
    const fn = Array.from({ length: size }, () => new Uint8Array(size)); // 1 = function module

    const setFn = (r, c, v) => {
      if (r < 0 || c < 0 || r >= size || c >= size) return;
      mat[r][c] = v ? 1 : 0;
      fn[r][c] = 1;
    };

    const drawFinder = (r0, c0) => {
      for (let dr = -1; dr <= 7; dr++) {
        for (let dc = -1; dc <= 7; dc++) {
          const r = r0 + dr, c = c0 + dc;
          if (r < 0 || c < 0 || r >= size || c >= size) continue;
          const dark =
            dr >= 0 && dr <= 6 && dc >= 0 && dc <= 6 &&
            (dr === 0 || dr === 6 || dc === 0 || dc === 6 || (dr >= 2 && dr <= 4 && dc >= 2 && dc <= 4));
          setFn(r, c, dark);
        }
      }
    };

    drawFinder(0, 0);
    drawFinder(0, size - 7);
    drawFinder(size - 7, 0);

    // Alignment patterns
    for (const r of alignCenters) {
      for (const c of alignCenters) {
        if ((r <= 8 && c <= 8) || (r <= 8 && c >= size - 9) || (r >= size - 9 && c <= 8)) continue;
        for (let dr = -2; dr <= 2; dr++) {
          for (let dc = -2; dc <= 2; dc++) {
            const dark = Math.max(Math.abs(dr), Math.abs(dc)) !== 1;
            setFn(r + dr, c + dc, dark);
          }
        }
      }
    }

    // Timing patterns
    for (let i = 8; i < size - 8; i++) {
      const dark = i % 2 === 0;
      if (!fn[6][i]) setFn(6, i, dark);
      if (!fn[i][6]) setFn(i, 6, dark);
    }

    // Dark module + format placeholders
    setFn(size - 8, 8, 1);
    for (let i = 0; i < 9; i++) {
      if (i !== 6) {
        if (!fn[8][i]) setFn(8, i, 0);
        if (!fn[i][8]) setFn(i, 8, 0);
      }
    }
    for (let i = 0; i < 8; i++) {
      if (!fn[8][size - 1 - i]) setFn(8, size - 1 - i, 0);
      if (!fn[size - 1 - i][8]) setFn(size - 1 - i, 8, 0);
    }

    // Version info (v >= 7)
    if (ver >= 7) {
      const vBits = versionInfoBits(ver);
      for (let i = 0; i < 18; i++) {
        const bit = (vBits >> i) & 1;
        const a = Math.floor(i / 3);
        const b = size - 11 + (i % 3);
        setFn(a, b, bit);
        setFn(b, a, bit);
      }
    }

    return { size, mat, fn };
  }

  function placeData(mat, fn, size, codewords) {
    let bitIdx = 0;
    const totalBits = codewords.length * 8;
    let up = true;
    for (let col = size - 1; col >= 1; col -= 2) {
      if (col === 6) col--;
      for (let step = 0; step < size; step++) {
        const r = up ? size - 1 - step : step;
        for (let dc = 0; dc < 2; dc++) {
          const c = col - dc;
          if (fn[r][c]) continue;
          let bit = 0;
          if (bitIdx < totalBits) {
            bit = (codewords[bitIdx >> 3] >> (7 - (bitIdx & 7))) & 1;
            bitIdx++;
          }
          mat[r][c] = bit;
        }
      }
      up = !up;
    }
  }

  function maskBit(mask, r, c) {
    switch (mask) {
      case 0: return (r + c) % 2 === 0;
      case 1: return r % 2 === 0;
      case 2: return c % 3 === 0;
      case 3: return (r + c) % 3 === 0;
      case 4: return (Math.floor(r / 2) + Math.floor(c / 3)) % 2 === 0;
      case 5: return ((r * c) % 2) + ((r * c) % 3) === 0;
      case 6: return (((r * c) % 2) + ((r * c) % 3)) % 2 === 0;
      case 7: return (((r + c) % 2) + ((r * c) % 3)) % 2 === 0;
      default: return false;
    }
  }

  function writeFormat(mat, size, mask) {
    const bits = formatInfoBits(mask);
    // Copy 1: around top-left finder (bit 14 MSB at (8,0) -> bit 0 LSB at (0,8))
    const coords1 = [
      [8, 0], [8, 1], [8, 2], [8, 3], [8, 4], [8, 5], [8, 7], [8, 8],
      [7, 8], [5, 8], [4, 8], [3, 8], [2, 8], [1, 8], [0, 8],
    ];
    for (let i = 0; i < 15; i++) {
      const bit = (bits >> (14 - i)) & 1;
      mat[coords1[i][0]][coords1[i][1]] = bit;
    }
    // Copy 2: bottom-left vertical (bits 14..8, i=0..6) and top-right horizontal (bits 7..0, i=7..14).
    // Preserves mandatory dark module at (size - 8, 8).
    mat[size - 8][8] = 1;
    for (let i = 0; i < 7; i++) {
      mat[size - 1 - i][8] = (bits >> (14 - i)) & 1;
    }
    for (let i = 7; i < 15; i++) {
      mat[8][size - 15 + i] = (bits >> (14 - i)) & 1;
    }
  }

  function penaltyScore(mat, size) {
    let score = 0;
    // Rule 1: runs of >= 5
    for (let r = 0; r < size; r++) {
      let run = 1;
      for (let c = 1; c < size; c++) {
        if (mat[r][c] === mat[r][c - 1]) run++;
        else { if (run >= 5) score += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    for (let c = 0; c < size; c++) {
      let run = 1;
      for (let r = 1; r < size; r++) {
        if (mat[r][c] === mat[r - 1][c]) run++;
        else { if (run >= 5) score += 3 + (run - 5); run = 1; }
      }
      if (run >= 5) score += 3 + (run - 5);
    }
    // Rule 2: 2x2 blocks
    for (let r = 0; r < size - 1; r++) {
      for (let c = 0; c < size - 1; c++) {
        const v = mat[r][c];
        if (v === mat[r][c + 1] && v === mat[r + 1][c] && v === mat[r + 1][c + 1]) score += 3;
      }
    }
    // Rule 3: 1:1:3:1:1 finder-like pattern with 4 light modules on either side
    const hasFinderPat = (line) => {
      let hits = 0;
      for (let i = 0; i <= line.length - 11; i++) {
        const a = line[i] === 0 && line[i + 1] === 0 && line[i + 2] === 0 && line[i + 3] === 0 &&
          line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 && line[i + 7] === 1 &&
          line[i + 8] === 1 && line[i + 9] === 0 && line[i + 10] === 1;
        const b = line[i] === 1 && line[i + 1] === 0 && line[i + 2] === 1 && line[i + 3] === 1 &&
          line[i + 4] === 1 && line[i + 5] === 0 && line[i + 6] === 1 && line[i + 7] === 0 &&
          line[i + 8] === 0 && line[i + 9] === 0 && line[i + 10] === 0;
        if (a || b) hits++;
      }
      return hits;
    };
    for (let r = 0; r < size; r++) score += hasFinderPat(mat[r]) * 40;
    const colBuf = new Int8Array(size);
    for (let c = 0; c < size; c++) {
      for (let r = 0; r < size; r++) colBuf[r] = mat[r][c];
      score += hasFinderPat(colBuf) * 40;
    }
    // Rule 4: dark ratio balance
    let dark = 0;
    for (let r = 0; r < size; r++) for (let c = 0; c < size; c++) if (mat[r][c]) dark++;
    const pct = (dark * 100) / (size * size);
    score += Math.floor(Math.abs(pct - 50) / 5) * 10;
    return score;
  }

  function encode(text) {
    const bytes = utf8Bytes(String(text || ''));
    const spec = pickVersion(bytes.length);
    const codewords = buildCodewords(bytes, spec);
    const { size, mat, fn } = createMatrix(spec[0], spec[7]);
    placeData(mat, fn, size, codewords);

    let bestMask = 0;
    let bestScore = Infinity;
    let bestMat = null;
    for (let m = 0; m < 8; m++) {
      const cand = mat.map(row => Int8Array.from(row));
      for (let r = 0; r < size; r++) {
        for (let c = 0; c < size; c++) {
          if (!fn[r][c] && maskBit(m, r, c)) cand[r][c] ^= 1;
        }
      }
      writeFormat(cand, size, m);
      const s = penaltyScore(cand, size);
      if (s < bestScore) { bestScore = s; bestMask = m; bestMat = cand; }
    }
    return { size, version: spec[0], mask: bestMask, modules: bestMat };
  }

  function toSvg(text, opts) {
    const o = opts || {};
    const margin = Number.isInteger(o.margin) && o.margin >= 0 ? o.margin : 4;
    const pixelSize = Number(o.size) > 0 ? Number(o.size) : 200;
    const fg = typeof o.fg === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(o.fg) ? o.fg : '#1a1b26';
    const bg = typeof o.bg === 'string' && /^#[0-9a-fA-F]{3,8}$/.test(o.bg) ? o.bg : '#ffffff';
    const { size, modules } = encode(text);
    const total = size + margin * 2;
    let path = '';
    for (let r = 0; r < size; r++) {
      let c = 0;
      while (c < size) {
        if (!modules[r][c]) { c++; continue; }
        let run = 1;
        while (c + run < size && modules[r][c + run]) run++;
        path += `M${c + margin},${r + margin}h${run}v1h-${run}z`;
        c += run;
      }
    }
    return `<svg xmlns="http://www.w3.org/2000/svg" width="${pixelSize}" height="${pixelSize}" viewBox="0 0 ${total} ${total}" shape-rendering="crispEdges" role="img" aria-label="Pairing QR code"><rect width="${total}" height="${total}" fill="${bg}"/><path d="${path}" fill="${fg}"/></svg>`;
  }

  return { encode, toSvg };
});
