'use strict';

function expandIpv6(addr) {
  const raw = String(addr || '').trim().toLowerCase();
  if (!raw.includes(':')) return null;
  let working = raw;
  // Convert trailing dotted-quad IPv4 (e.g. ::ffff:169.254.169.254) into two hex hextets
  const v4Tail = working.match(/^(.*:)(\d{1,3}\.\d{1,3}\.\d{1,3}\.\d{1,3})$/);
  if (v4Tail) {
    const octets = v4Tail[2].split('.').map(Number);
    if (!octets.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) return null;
    const h1 = ((octets[0] << 8) | octets[1]).toString(16);
    const h2 = ((octets[2] << 8) | octets[3]).toString(16);
    working = `${v4Tail[1]}${h1}:${h2}`;
  }
  const halves = working.split('::');
  if (halves.length > 2) return null;
  const left = halves[0] ? halves[0].split(':') : [];
  const right = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  let parts;
  if (halves.length === 2) {
    const missing = 8 - (left.length + right.length);
    if (missing < 0) return null;
    parts = [...left, ...new Array(missing).fill('0'), ...right];
  } else {
    parts = left;
  }
  if (parts.length !== 8) return null;
  const nums = [];
  for (const p of parts) {
    if (!/^[0-9a-f]{1,4}$/.test(p)) return null;
    nums.push(parseInt(p, 16));
  }
  return nums;
}

function hextetsToIpv4(hi, lo) {
  return [(hi >>> 8) & 0xff, hi & 0xff, (lo >>> 8) & 0xff, lo & 0xff].join('.');
}

function canonicalizeIp(host) {
  let h = String(host == null ? '' : host).trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return '';
  // Strip IPv6 zone ID (e.g. fe80::1%eth0)
  const zoneIdx = h.indexOf('%');
  if (zoneIdx !== -1) h = h.slice(0, zoneIdx);
  if (h.startsWith('::ffff:')) {
    const tail = h.slice('::ffff:'.length).replace(/^\[|\]$/g, '');
    if (/^\d{1,3}(\.\d{1,3}){3}$/.test(tail)) return tail;
  }
  // Parse IPv6 literals (expanded, compressed, mapped IPv4 hex or dotted, NAT64)
  if (h.includes(':')) {
    const hextets = expandIpv6(h);
    if (hextets) {
      const isZeroPrefix5 = hextets[0] === 0 && hextets[1] === 0 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0;
      if (isZeroPrefix5 && hextets[5] === 0xffff) {
        return hextetsToIpv4(hextets[6], hextets[7]);
      }
      if (hextets.every(x => x === 0)) return '::';
      if (isZeroPrefix5 && hextets[5] === 0 && hextets[6] === 0 && hextets[7] === 1) return '::1';
      return hextets.map(x => x.toString(16).padStart(4, '0')).join(':');
    }
  }
  // Parse single 32-bit integer (hex, octal, or decimal — e.g. 2886729726 or 017700000001)
  if (/^(0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(h)) {
    try {
      const num = /^0x/i.test(h)
        ? parseInt(h, 16)
        : (h.length > 1 && h.startsWith('0') ? parseInt(h, 8) : parseInt(h, 10));
      if (Number.isInteger(num) && num >= 0 && num <= 0xffffffff) {
        return [(num >>> 24) & 0xff, (num >>> 16) & 0xff, (num >>> 8) & 0xff, num & 0xff].join('.');
      }
    } catch {}
  }
  // Parse 2-, 3-, or 4-part dotted hex/octal/decimal IPv4 representations (including POSIX shorthand like 127.1 or 169.254.43518)
  if (/^(0x[0-9a-f]+|0[0-7]+|\d+)(\.(0x[0-9a-f]+|0[0-7]+|\d+)){1,3}$/i.test(h)) {
    try {
      const parts = h.split('.').map(p => {
        if (p.startsWith('0x') || p.startsWith('0X')) return parseInt(p, 16);
        if (p.length > 1 && p.startsWith('0')) return parseInt(p, 8);
        return parseInt(p, 10);
      });
      if (parts.every(n => Number.isInteger(n) && n >= 0)) {
        if (parts.length === 4 && parts.every(n => n <= 255)) {
          return parts.join('.');
        }
        if (parts.length === 3 && parts[0] <= 255 && parts[1] <= 255 && parts[2] <= 0xffff) {
          return [parts[0], parts[1], (parts[2] >>> 8) & 0xff, parts[2] & 0xff].join('.');
        }
        if (parts.length === 2 && parts[0] <= 255 && parts[1] <= 0xffffff) {
          return [parts[0], (parts[1] >>> 16) & 0xff, (parts[1] >>> 8) & 0xff, parts[1] & 0xff].join('.');
        }
      }
    } catch {}
  }
  return h;
}

// Link-local / cloud-metadata / unspecified / CGNAT / multicast / reserved / ULA addresses
// that must never be a tunnel or ping target, whether they arrive as a literal or via DNS.
// RFC1918 LAN ranges remain intentionally allowed for homelab/LAN access.
function isBlockedTunnelIp(host, { allowLoopback = false } = {}) {
  let h = canonicalizeIp(host);
  if (!h) return false;
  // Handle expanded IPv6 forms for NAT64, link-local, ULA, and metadata addresses
  if (h.includes(':') && h !== '::' && h !== '::1') {
    const hextets = expandIpv6(h);
    if (hextets) {
      // 64:ff9b::/96 (NAT64 well-known prefix)
      if (hextets[0] === 0x0064 && hextets[1] === 0xff9b) return true;
      // fd00:ec2::254 (AWS IPv6 metadata)
      if (hextets[0] === 0xfd00 && hextets[1] === 0x0ec2 && hextets[2] === 0 && hextets[3] === 0 && hextets[4] === 0 && hextets[5] === 0 && hextets[6] === 0 && hextets[7] === 0x0254) return true;
      // fe80::/10 (IPv6 link-local)
      if ((hextets[0] & 0xffc0) === 0xfe80) return true;
      // fc00::/7 (IPv6 ULA — covers fc00:: through fdff:: including fc::1, fd::1)
      if ((hextets[0] & 0xfe00) === 0xfc00) return true;
    }
  }
  if (h.startsWith('64:ff9b:')) return true;
  if (h === '0.0.0.0' || h === '::' || h === '0:0:0:0:0:0:0:0') return true;
  if (h.startsWith('0.')) return true;                // 0.0.0.0/8 ("this network")
  if (h === '100.100.100.200' || h === '192.0.0.192' || h === 'fd00:ec2::254') return true;
  if (h.startsWith('169.254.') || h === '169.254') return true; // IPv4 link-local (metadata)
  const v4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
    if (a >= 224) return true;                         // 224.0.0.0/4 multicast & 240.0.0.0/4 reserved
  }
  if (!allowLoopback && (h.startsWith('127.') || h === '::1')) return true;
  if (h.startsWith('fe80:') || /^fe[89ab][0-9a-f]:/.test(h)) return true; // IPv6 fe80::/10
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;      // IPv6 fc00::/7 (ULA)
  return false;
}


module.exports = { canonicalizeIp, isBlockedTunnelIp };
