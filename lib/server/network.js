'use strict';

function canonicalizeIp(host) {
  let h = String(host == null ? '' : host).trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (!h) return '';
  if (h.startsWith('::ffff:')) h = h.slice('::ffff:'.length).replace(/^\[|\]$/g, '');
  // Parse single 32-bit integer (e.g. 2886729726 -> 169.254.169.254)
  if (/^(0x[0-9a-f]+|\d+)$/i.test(h)) {
    try {
      const num = Number(h);
      if (Number.isInteger(num) && num >= 0 && num <= 0xffffffff) {
        return [(num >>> 24) & 0xff, (num >>> 16) & 0xff, (num >>> 8) & 0xff, num & 0xff].join('.');
      }
    } catch {}
  }
  // Parse dotted hex/octal/decimal representations
  if (/^(0[0-7]+|0x[0-9a-f]+|\d+)(\.(0[0-7]+|0x[0-9a-f]+|\d+)){3}$/i.test(h)) {
    try {
      const parts = h.split('.').map(p => {
        if (p.startsWith('0x') || p.startsWith('0X')) return parseInt(p, 16);
        if (p.length > 1 && p.startsWith('0')) return parseInt(p, 8);
        return parseInt(p, 10);
      });
      if (parts.every(n => Number.isInteger(n) && n >= 0 && n <= 255)) {
        return parts.join('.');
      }
    } catch {}
  }
  return h;
}

// Link-local / cloud-metadata / unspecified / CGNAT / ULA addresses that must
// never be a tunnel or ping target, whether they arrive as a literal or via DNS.
function isBlockedTunnelIp(host, { allowLoopback = false } = {}) {
  let h = canonicalizeIp(host);
  if (!h) return false;
  // Unwrap IPv6-mapped IPv4 (::ffff:a.b.c.d) already handled in canonicalizeIp,
  // and NAT64 well-known prefix (64:ff9b::/96) containing embedded IPv4.
  const nat64 = h.match(/^64:ff9b::(\d+\.\d+\.\d+\.\d+)$/);
  if (nat64) h = canonicalizeIp(nat64[1]);
  if (h.startsWith('64:ff9b:')) return true; // 64:ff9b::/96 (NAT64 hex form)
  if (h === '0.0.0.0' || h === '::' || h === '0:0:0:0:0:0:0:0') return true;
  if (h.startsWith('0.')) return true;                // 0.0.0.0/8 ("this network")
  if (h === '100.100.100.200' || h === '192.0.0.192' || h === 'fd00:ec2::254') return true;
  if (h.startsWith('169.254.') || h === '169.254') return true; // IPv4 link-local (metadata)
  const v4 = h.match(/^(\d+)\.(\d+)\.(\d+)\.(\d+)$/);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 (CGNAT / Tailscale)
  }
  if (!allowLoopback && (h.startsWith('127.') || h === '::1')) return true;
  if (h.startsWith('fe80:') || /^fe[89ab][0-9a-f]:/.test(h)) return true; // IPv6 fe80::/10
  if (/^f[cd][0-9a-f]{2}:/.test(h)) return true;      // IPv6 fc00::/7 (ULA)
  return false;
}


module.exports = { canonicalizeIp, isBlockedTunnelIp };
