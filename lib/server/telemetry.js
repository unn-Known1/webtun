'use strict';

const os = require('os');
const fs = require('fs');
const path = require('path');
const dns = require('dns');
const { execFileSync } = require('child_process');
const { atomicWriteJsonSync } = require('./atomic-write');

const SYS_STATS_TTL_MS = 2000;
const NET_STATS_TTL_MS = 2000;
const SHORT_RING_MAX = 90;   // 15 minutes at 10s cadence
const LONG_RING_MAX = 1440;  // 24 hours at 60s cadence

const DEFAULT_ALERT_RULES = [
  { id: 'cpu', metric: 'cpu', label: 'High CPU', threshold: 90, sustainedSec: 0, enabled: false, cooldownSec: 300 },
  { id: 'memory', metric: 'memory', label: 'High Memory', threshold: 88, sustainedSec: 0, enabled: false, cooldownSec: 300 },
  { id: 'disk', metric: 'disk', label: 'Low Disk Space', threshold: 92, sustainedSec: 0, enabled: false, cooldownSec: 900 },
];

function createTelemetryService(options) {
  const {
    app,
    server,
    checkPin,
    requirePinSet,
    requireRole = () => (_req, _res, next) => next(),
    isViewerReq = () => false,
    rateLimiter,
    dataDir,
    spawnRead,
    sendErr,
    logAudit = () => {},
    hasManagedPid = () => false,
    broadcastClientEvent = () => {},
    onCleanup = () => {},
  } = options;

  const ALERTS_FILE = path.join(dataDir, '.alerts.json');

  let _sysStatsCache = { at: 0, data: null };
  let _sysStatsInflight = null;
  let _sysStatsCpuPrev = null;
  let _samplerCpuPrev = null;

  let _netStatsCache = { at: 0, data: null };
  let _netStatsInflight = null;
  let _prevNetTotals = null;
  let _samplerNetTotals = null;

  const shortRing = []; // { ts, cpu, memPct, load1, diskPct, rxBps, txBps }
  const longRing = [];
  let _lastLongSampleTs = 0;

  let alertRules = DEFAULT_ALERT_RULES.map(r => ({ ...r }));
  const _alertCooldowns = new Map();
  const _alertBreachSince = new Map();
  const activeAlerts = [];
  let _samplerTimer = null;

  function loadAlertRules() {
    try {
      const parsed = JSON.parse(fs.readFileSync(ALERTS_FILE, 'utf8'));
      const list = Array.isArray(parsed) ? parsed : (parsed && Array.isArray(parsed.rules) ? parsed.rules : null);
      if (!list) return;
      const byId = new Map(DEFAULT_ALERT_RULES.map(r => [r.id, { ...r }]));
      for (const item of list) {
        if (!item || typeof item !== 'object') continue;
        const base = byId.get(item.id);
        if (!base) continue;
        const thr = Number(item.threshold);
        const cd = Number(item.cooldownSec);
        const sus = Number(item.sustainedSec);
        byId.set(base.id, {
          ...base,
          enabled: !!item.enabled,
          threshold: Number.isFinite(thr) && thr >= 1 && thr <= 100 ? Math.round(thr) : base.threshold,
          cooldownSec: Number.isFinite(cd) && cd >= 10 && cd <= 86400 ? Math.round(cd) : base.cooldownSec,
          sustainedSec: Number.isFinite(sus) && sus >= 0 && sus <= 3600 ? Math.round(sus) : base.sustainedSec,
        });
      }
      alertRules = Array.from(byId.values());
    } catch {}
  }

  function saveAlertRules() {
    try {
      atomicWriteJsonSync(ALERTS_FILE, { rules: alertRules, updatedAt: Date.now() }, 2, 0o600);
    } catch {}
  }

  function sanitizeSystemForReq(payload, req) {
    if (!isViewerReq(req) || !payload || !Array.isArray(payload.processes)) return payload;
    return {
      ...payload,
      processes: payload.processes.map(p => ({
        ...p,
        cmd: String(p.cmd || '').trim().split(/\s+/)[0] || '',
      })),
    };
  }

  function sampleCpuPercent(isSampler = false) {
    let cpuUsage = 0;
    try {
      const currentCpus = os.cpus();
      let totalIdle = 0;
      let totalTick = 0;
      currentCpus.forEach(cpu => {
        for (const type in cpu.times) totalTick += cpu.times[type];
        totalIdle += cpu.times.idle;
      });
      const nowSample = { idle: totalIdle / (currentCpus.length || 1), total: totalTick / (currentCpus.length || 1) };
      const prev = isSampler ? _samplerCpuPrev : _sysStatsCpuPrev;
      const nowMs = Date.now();
      if (prev && (nowMs - prev.at) >= 50) {
        const idleDiff = nowSample.idle - prev.sample.idle;
        const totalDiff = nowSample.total - prev.sample.total;
        cpuUsage = totalDiff > 0 ? Math.max(0, Math.min(100, Math.round((1 - idleDiff / totalDiff) * 100))) : 0;
      }
      if (isSampler) _samplerCpuPrev = { at: nowMs, sample: nowSample };
      else _sysStatsCpuPrev = { at: nowMs, sample: nowSample };
    } catch {}
    return cpuUsage;
  }

  async function sampleNetBytesPerSec(isSampler = false) {
    let rxTotal = 0;
    let txTotal = 0;
    let ok = false;
    try {
      if (os.platform() === 'linux') {
        const devRaw = await fs.promises.readFile('/proc/net/dev', 'utf8');
        for (const line of devRaw.split('\n').slice(2)) {
          const idx = line.indexOf(':');
          if (idx === -1) continue;
          const iface = line.slice(0, idx).trim();
          if (!iface || iface === 'lo') continue;
          const cols = line.slice(idx + 1).trim().split(/\s+/);
          if (cols.length >= 9) {
            rxTotal += Number(cols[0]) || 0;
            txTotal += Number(cols[8]) || 0;
            ok = true;
          }
        }
      }
    } catch {}
    if (!ok) return { rxBps: 0, txBps: 0 };
    const nowMs = Date.now();
    let rxBps = 0;
    let txBps = 0;
    const prev = isSampler ? _samplerNetTotals : _prevNetTotals;
    if (prev && nowMs > prev.at) {
      const dt = (nowMs - prev.at) / 1000;
      rxBps = Math.max(0, Math.round((rxTotal - prev.rx) / dt));
      txBps = Math.max(0, Math.round((txTotal - prev.tx) / dt));
    }
    const next = { at: nowMs, rx: rxTotal, tx: txTotal };
    if (isSampler) _samplerNetTotals = next;
    else _prevNetTotals = next;
    return { rxBps, txBps };
  }

  function maxDiskPercent(diskList) {
    let maxPct = 0;
    for (const d of diskList || []) {
      const pct = parseInt(String(d && d.usePercent || '0').replace('%', ''), 10);
      if (Number.isFinite(pct) && pct > maxPct) maxPct = pct;
    }
    return maxPct;
  }

  function evaluateAlerts(sample) {
    const nowMs = sample.ts || Date.now();
    for (const rule of alertRules) {
      if (!rule.enabled) {
        _alertBreachSince.delete(rule.id);
        continue;
      }
      let val = 0;
      if (rule.metric === 'cpu') val = sample.cpu;
      else if (rule.metric === 'memory') val = sample.memPct;
      else if (rule.metric === 'disk') val = sample.diskPct;
      else continue;

      if (val >= rule.threshold) {
        let since = _alertBreachSince.get(rule.id);
        if (since == null) {
          since = nowMs;
          _alertBreachSince.set(rule.id, since);
        }
        const sustainedMs = (Number(rule.sustainedSec) || 0) * 1000;
        if (nowMs - since < sustainedMs) continue;
        const last = _alertCooldowns.get(rule.id) || 0;
        if (nowMs - last >= rule.cooldownSec * 1000) {
          _alertCooldowns.set(rule.id, nowMs);
          const alertObj = {
            id: `${rule.id}-${nowMs}`,
            metric: rule.metric,
            label: rule.label,
            value: val,
            threshold: rule.threshold,
            sustainedSec: Number(rule.sustainedSec) || 0,
            at: nowMs,
            message: `${rule.label}: ${val}% (threshold ${rule.threshold}%${rule.sustainedSec > 0 ? ` for ${rule.sustainedSec}s` : ''})`,
          };
          activeAlerts.unshift(alertObj);
          if (activeAlerts.length > 50) activeAlerts.length = 50;
          try {
            broadcastClientEvent({ event: 'system-alert', ...alertObj });
          } catch {}
        }
      } else {
        _alertBreachSince.delete(rule.id);
      }
    }
  }

  function recordSample(sample) {
    shortRing.push(sample);
    if (shortRing.length > SHORT_RING_MAX) shortRing.shift();
    if (!sample.ts || sample.ts - _lastLongSampleTs >= 55000) {
      _lastLongSampleTs = sample.ts || Date.now();
      longRing.push(sample);
      if (longRing.length > LONG_RING_MAX) longRing.shift();
    }
    evaluateAlerts(sample);
  }

  async function collectLightweightSample() {
    const cpu = sampleCpuPercent(true);
    const totalMem = os.totalmem() || 1;
    const usedMem = totalMem - os.freemem();
    const memPct = Math.round((usedMem / totalMem) * 100);
    const load1 = Number((os.loadavg()[0] || 0).toFixed(2));
    const net = await sampleNetBytesPerSec(true);
    let cachedDisk = _sysStatsCache.data ? maxDiskPercent(_sysStatsCache.data.disk) : 0;
    if ((!_sysStatsCache.data || Date.now() - _sysStatsCache.at > 60000) && typeof fs.promises.statfs === 'function') {
      try {
        const sfs = await fs.promises.statfs(os.platform() === 'win32' ? (process.env.SystemDrive || 'C:') + '\\' : '/');
        if (sfs && sfs.blocks > 0) {
          cachedDisk = Math.max(cachedDisk, Math.round(((sfs.blocks - sfs.bfree) / sfs.blocks) * 100));
        }
      } catch {}
    }
    const sample = {
      ts: Date.now(),
      cpu,
      memPct,
      load1,
      diskPct: cachedDisk,
      rxBps: net.rxBps,
      txBps: net.txBps,
    };
    recordSample(sample);
    return sample;
  }

  function startSampler() {
    loadAlertRules();
    if (_samplerTimer) return;
    collectLightweightSample().catch(() => {});
    _samplerTimer = setInterval(() => {
      collectLightweightSample().catch(() => {});
    }, 10000);
    if (_samplerTimer.unref) _samplerTimer.unref();
  }

  async function buildNetworkPayload() {
    if (_netStatsCache.data && Date.now() - _netStatsCache.at < NET_STATS_TTL_MS) {
      return _netStatsCache.data;
    }
    if (_netStatsInflight) return _netStatsInflight;
    let _resolve, _reject;
    _netStatsInflight = new Promise((a, b) => { _resolve = a; _reject = b; });
    try {
      const plat = os.platform();
      const statsMap = new Map();
      try {
        if (plat === 'linux') {
          const devRaw = await fs.promises.readFile('/proc/net/dev', 'utf8');
          for (const line of devRaw.split('\n').slice(2)) {
            const idx = line.indexOf(':');
            if (idx === -1) continue;
            const ifaceName = line.slice(0, idx).trim();
            const cols = line.slice(idx + 1).trim().split(/\s+/);
            if (ifaceName && cols.length >= 9) {
              statsMap.set(ifaceName, {
                iface: ifaceName,
                rxBytes: Number(cols[0]) || 0,
                txBytes: Number(cols[8]) || 0,
              });
            }
          }
        } else if (plat === 'darwin') {
          const netOut = await spawnRead('netstat', ['-ibn']);
          for (const line of netOut.split('\n').slice(1)) {
            if (!line.includes('<Link#')) continue;
            const cols = line.trim().split(/\s+/);
            if (cols.length >= 10) {
              const ifaceName = cols[0];
              const rxBytes = Number(cols[cols.length - 5]) || Number(cols[6]) || 0;
              const txBytes = Number(cols[cols.length - 2]) || Number(cols[9]) || 0;
              if (ifaceName && !statsMap.has(ifaceName)) {
                statsMap.set(ifaceName, { iface: ifaceName, rxBytes, txBytes });
              }
            }
          }
        } else if (plat === 'win32') {
          const psNet = await spawnRead('powershell.exe', ['-Command', 'Get-NetAdapterStatistics | Select-Object Name,ReceivedBytes,SentBytes | ConvertTo-Json']);
          const parsed = JSON.parse(psNet);
          const list = Array.isArray(parsed) ? parsed : (parsed ? [parsed] : []);
          for (const item of list) {
            if (item && item.Name) {
              statsMap.set(item.Name, {
                iface: item.Name,
                rxBytes: Number(item.ReceivedBytes) || 0,
                txBytes: Number(item.SentBytes) || 0,
              });
            }
          }
        }
      } catch {}

      const interfaces = os.networkInterfaces();
      const result = [];
      for (const [name, addrs] of Object.entries(interfaces)) {
        if (!addrs || !addrs.length) continue;
        const primary = addrs.find(a => a.family === 'IPv4' || a.family === 4) || addrs[0];
        const macAddr = (addrs.find(a => a.mac && a.mac !== '00:00:00:00:00:00') || primary || {}).mac || '';
        const st = statsMap.get(name);
        result.push({
          name,
          interface: name,
          internal: addrs.every(a => a.internal),
          mac: macAddr,
          family: primary.family,
          address: primary.address,
          netmask: primary.netmask,
          cidr: primary.cidr,
          rxBytes: st ? st.rxBytes : null,
          txBytes: st ? st.txBytes : null,
          addresses: addrs.map(addr => ({
            family: addr.family,
            address: addr.address,
            netmask: addr.netmask,
            mac: addr.mac,
            internal: addr.internal,
            cidr: addr.cidr,
          })),
        });
      }

      let gateway = null;
      const dnsSet = new Set();
      try {
        if (plat === 'win32') {
          try {
            const route = (await spawnRead('powershell.exe', ['-Command', '(Get-NetRoute -DestinationPrefix "0.0.0.0/0" | Select-Object -First 1).NextHop'])).trim();
            gateway = route.split(/\r?\n/)[0].trim() || null;
          } catch {}
          try {
            const dnsOut = (await spawnRead('powershell.exe', ['-Command', '(Get-DnsClientServerAddress -AddressFamily IPv4).ServerAddresses'])).trim();
            dnsOut.split(/\r?\n/).map(s => s.trim()).filter(Boolean).forEach(s => dnsSet.add(s));
          } catch {}
        } else if (plat === 'darwin') {
          try {
            const route = await spawnRead('route', ['-n', 'get', 'default']);
            const m = route.match(/gateway:\s*(\S+)/);
            if (m) gateway = m[1];
          } catch {}
          try {
            const scOut = await spawnRead('scutil', ['--dns']);
            for (const m of scOut.matchAll(/nameserver\[\d+\]\s*:\s*(\S+)/g)) {
              if (m[1]) dnsSet.add(m[1]);
            }
          } catch {}
        } else {
          try {
            const routeOut = await spawnRead('ip', ['route', 'show', 'default']);
            const m = routeOut.match(/default\s+via\s+(\S+)/);
            if (m) gateway = m[1];
          } catch {}
          if (!gateway) {
            try {
              const procRoute = await fs.promises.readFile('/proc/net/route', 'utf8');
              for (const line of procRoute.split('\n').slice(1)) {
                const parts = line.trim().split(/\s+/);
                if (parts.length >= 3 && parts[1] === '00000000' && /^[0-9A-Fa-f]{8}$/.test(parts[2])) {
                  const hex = parts[2];
                  const b = [
                    parseInt(hex.slice(6, 8), 16),
                    parseInt(hex.slice(4, 6), 16),
                    parseInt(hex.slice(2, 4), 16),
                    parseInt(hex.slice(0, 2), 16),
                  ];
                  if (b.some(x => x !== 0)) { gateway = b.join('.'); break; }
                }
              }
            } catch {}
          }
          try {
            const resolv = await fs.promises.readFile('/etc/resolv.conf', 'utf8');
            for (const line of resolv.split('\n')) {
              const m = line.trim().match(/^nameserver\s+(\S+)/);
              if (m && m[1]) dnsSet.add(m[1]);
            }
          } catch {}
          if (dnsSet.size === 0 || (dnsSet.size === 1 && dnsSet.has('127.0.0.53'))) {
            try {
              const rctl = await spawnRead('resolvectl', ['status']);
              for (const m of rctl.matchAll(/DNS Servers:\s*([^\n]+)/g)) {
                m[1].trim().split(/\s+/).filter(Boolean).forEach(s => dnsSet.add(s));
              }
            } catch {}
          }
        }
      } catch {}
      try {
        for (const s of dns.getServers()) if (s) dnsSet.add(s);
      } catch {}
      const dnsServers = Array.from(dnsSet).slice(0, 6);

      const listenPorts = [];
      try {
        const seenPortKey = new Set();
        const pushPort = (port, address, proc) => {
          if (!Number.isInteger(port) || port < 1 || port > 65535) return;
          const key = `${address || ''}:${port}`;
          if (seenPortKey.has(key)) return;
          seenPortKey.add(key);
          listenPorts.push({ port, address: address || '', process: proc || '' });
        };
        if (plat === 'win32') {
          const out = await spawnRead('netstat', ['-ano', '-p', 'tcp']);
          for (const l of out.split(/\r?\n/)) {
            const m = l.match(/TCP\s+(\S+):(\d+)\s+\S+\s+LISTENING\s+(\d+)/i);
            if (m) pushPort(parseInt(m[2], 10), m[1], m[3]);
          }
        } else if (plat === 'darwin') {
          const out = await spawnRead('lsof', ['-iTCP', '-sTCP:LISTEN', '-P', '-n']);
          for (const l of out.split('\n').slice(1)) {
            const parts = l.trim().split(/\s+/);
            const addr = parts[8] || '';
            const m = addr.match(/:(\d+)$/);
            if (m) pushPort(parseInt(m[1], 10), addr, parts[0] || '');
          }
        } else {
          let out = '';
          try { out = await spawnRead('ss', ['-tlnp']); } catch {
            try { out = await spawnRead('ss', ['-tln']); } catch {}
          }
          for (const l of out.split('\n').slice(1)) {
            if (!l.trim()) continue;
            const parts = l.trim().split(/\s+/);
            const addr = parts[3] || '';
            const port = parseInt(addr.split(':').pop(), 10);
            const proc = parts.slice(5).join(' ');
            const m = proc.match(/users:\(\("([^"]+)"/);
            pushPort(port, addr, m ? m[1] : '');
          }
        }
      } catch {}

      const payload = {
        interfaces: result,
        stats: Array.from(statsMap.values()),
        gateway,
        dns: dnsServers,
        ports: listenPorts,
        listeningPorts: listenPorts,
      };
      _netStatsCache = { at: Date.now(), data: payload };
      _resolve(payload);
      return payload;
    } catch (err) {
      _reject(err);
      throw err;
    } finally {
      _netStatsInflight = null;
    }
  }

  app.get('/api/system/network', rateLimiter, checkPin, async (req, res) => {
    try {
      res.json(await buildNetworkPayload());
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.get('/api/system', checkPin, async (req, res) => {
    if (_sysStatsCache.data && Date.now() - _sysStatsCache.at < SYS_STATS_TTL_MS) {
      return res.json(sanitizeSystemForReq(_sysStatsCache.data, req));
    }
    if (_sysStatsInflight) {
      try {
        return res.json(sanitizeSystemForReq(await _sysStatsInflight, req));
      } catch (e) {
        return sendErr(res, e);
      }
    }
    let _resolve, _reject;
    _sysStatsInflight = new Promise((a, b) => { _resolve = a; _reject = b; });
    try {
      const cpus = os.cpus();
      const cpuModel = cpus.length > 0 ? cpus[0].model : 'unknown';
      const cpuCount = cpus.length;
      const loadAvg = os.loadavg();
      const cpuUsage = sampleCpuPercent();

      const totalMem = os.totalmem();
      const freeMem = os.freemem();
      const usedMem = totalMem - freeMem;
      const memPercent = Math.round((usedMem / (totalMem || 1)) * 100);

      const [disk, processes, gpus, net] = await Promise.all([
        (async () => {
          let out = [];
          try {
            if (os.platform() === 'win32') {
              const psOut = await spawnRead('powershell.exe', ['-Command', "Get-CimInstance -ClassName Win32_LogicalDisk | Where-Object {$_.DriveType -eq 3} | Select-Object DeviceID, Size, FreeSpace | ConvertTo-Json"]);
              const data = JSON.parse(psOut);
              const list = Array.isArray(data) ? data : [data];
              out = list.map(d => {
                const sizeBytes = d.Size || 0;
                const freeBytes = d.FreeSpace || 0;
                const usedBytes = sizeBytes - freeBytes;
                return {
                  filesystem: d.DeviceID,
                  size: (sizeBytes / (1024 ** 3)).toFixed(1) + ' GB',
                  used: (usedBytes / (1024 ** 3)).toFixed(1) + ' GB',
                  avail: (freeBytes / (1024 ** 3)).toFixed(1) + ' GB',
                  usePercent: sizeBytes > 0 ? Math.round((usedBytes / sizeBytes) * 100) + '%' : '0%',
                  mounted: d.DeviceID,
                };
              });
            } else {
              const dfOut = await spawnRead('df', ['-hP']);
              const lines = dfOut.trim().split('\n').slice(1);
              const seenFs = new Set();
              for (const line of lines) {
                const parts = line.trim().split(/\s+/);
                if (parts.length < 6) continue;
                const fsName = parts[0];
                const mounted = parts.slice(5).join(' ');
                if (/^(tmpfs|devtmpfs|udev|none|squashfs|efivarfs|proc|sysfs|cgroup|shm|nsfs)$/i.test(fsName)) continue;
                if (/^\/(proc|sys|dev|run|snap)(\/|$)/.test(mounted)) continue;
                if (seenFs.has(fsName) && mounted !== '/') continue;
                seenFs.add(fsName);
                out.push({ filesystem: fsName, size: parts[1], used: parts[2], avail: parts[3], usePercent: parts[4], mounted });
              }
              out.sort((a, b) => (a.mounted === '/' ? -1 : b.mounted === '/' ? 1 : a.mounted.localeCompare(b.mounted)));
              if (!out.length) {
                const dfRoot = await spawnRead('df', ['-h', '/']);
                const rLines = dfRoot.trim().split('\n');
                if (rLines.length > 1) {
                  const parts = rLines[1].split(/\s+/);
                  out = [{ filesystem: parts[0], size: parts[1], used: parts[2], avail: parts[3], usePercent: parts[4], mounted: parts[5] }];
                }
              }
            }
          } catch {}
          return out;
        })(),
        (async () => {
          const out = [];
          try {
            if (os.platform() === 'win32') {
              const psOut = await spawnRead('powershell.exe', ['-Command', "Get-Process | Where-Object {$_.CPU -ne $null} | Sort-Object CPU -Descending | Select-Object -First 15 | ForEach-Object { [PSCustomObject]@{ user = 'system'; pid = $_.Id.ToString(); cpu = [Math]::Round($_.CPU, 1).ToString(); mem = [Math]::Round($_.WorkingSet / 1MB, 1).ToString() + 'MB'; cmd = $_.ProcessName } } | ConvertTo-Json"]);
              const data = JSON.parse(psOut);
              const list = Array.isArray(data) ? data : [data];
              for (const p of list) out.push({ user: p.user || 'system', pid: p.pid || '', cpu: p.cpu || '', mem: p.mem || '', cmd: p.cmd || '' });
            } else if (os.platform() === 'darwin') {
              const psOut = await spawnRead('ps', ['-axo', 'pid,user,%cpu,%mem,command', '-r']);
              for (const line of psOut.trim().split('\n').slice(1, 16)) {
                const m = line.match(/^\s*(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)/);
                if (m) out.push({ user: m[2], pid: m[1], cpu: m[3], mem: m[4], cmd: m[5] });
              }
            } else {
              const psOut = await spawnRead('ps', ['-eo', 'pid,user,%cpu,%mem,cmd', '--no-headers', '--sort=-%cpu']);
              for (const line of psOut.trim().split('\n').slice(0, 15)) {
                const m = line.match(/^\s*(\S+)\s+(\S+)\s+(\S+)\s+(\S+)\s+(.*)/);
                if (m) out.push({ user: m[2], pid: m[1], cpu: m[3], mem: m[4], cmd: m[5] });
              }
            }
          } catch {}
          return out;
        })(),
        (async () => {
          const out = [];
          try {
            if (os.platform() === 'linux') {
              try {
                const nvOut = await spawnRead('nvidia-smi', ['--query-gpu=name,memory.total,memory.used,memory.free,utilization.gpu,temperature.gpu', '--format=csv,noheader,nounits']);
                if (nvOut && nvOut.trim()) {
                  for (const line of nvOut.trim().split('\n')) {
                    const parts = line.split(',').map(s => s.trim());
                    if (parts.length >= 6 && parts[0]) {
                      out.push({ name: parts[0], memTotal: +parts[1] || 0, memUsed: +parts[2] || 0, memFree: +parts[3] || 0, utilization: +parts[4] || 0, temp: +parts[5] || 0, driver: 'nvidia' });
                    }
                  }
                }
              } catch {}
              if (!out.length) {
                try {
                  const lspciOut = await spawnRead('lspci', []);
                  if (lspciOut && lspciOut.trim()) {
                    for (const line of lspciOut.split('\n').filter(l => /VGA|3D|Display/i.test(l))) {
                      const name = line.replace(/^[\da-f]+:[\da-f]+\.[\da-f]+\s+/, '').trim();
                      if (name) out.push({ name, driver: 'lspci' });
                    }
                  }
                } catch {}
              }
            } else if (os.platform() === 'darwin') {
              const spOut = await spawnRead('system_profiler', ['SPDisplaysDataType']);
              if (spOut) {
                for (const section of spOut.split(/(?=Chipset Model:)/)) {
                  const chipMatch = section.match(/Chipset Model:\s*(.+)/);
                  const vramMatch = section.match(/VRAM.*?:\s*(\d+)\s*MB/);
                  if (chipMatch) out.push({ name: chipMatch[1].trim(), memTotal: vramMatch ? +vramMatch[1] : 0, driver: 'macos' });
                }
              }
            } else if (os.platform() === 'win32') {
              const psGpu = await spawnRead('powershell.exe', ['-Command', "Get-CimInstance -ClassName Win32_VideoController | Select-Object Name,AdapterRAM,DriverVersion | ConvertTo-Json"]);
              if (psGpu) {
                const data = JSON.parse(psGpu);
                const list = Array.isArray(data) ? data : [data];
                for (const d of list) {
                  if (d && d.Name) {
                    out.push({ name: d.Name, memTotal: Math.round((d.AdapterRAM || 0) / (1024 * 1024)), driver: d.DriverVersion || '' });
                  }
                }
              }
            }
          } catch {}
          return out;
        })(),
        sampleNetBytesPerSec(),
      ]);

      const payload = {
        hostname: os.hostname(),
        platform: os.platform(),
        uptime: os.uptime(),
        cpu: { model: cpuModel, count: cpuCount, usage: cpuUsage, loadAvg },
        memory: { total: totalMem, free: freeMem, used: usedMem, percent: memPercent },
        networkRate: net,
        gpus,
        disk,
        processes,
      };
      _sysStatsCache = { at: Date.now(), data: payload };
      recordSample({
        ts: Date.now(),
        cpu: cpuUsage,
        memPct: memPercent,
        load1: Number((loadAvg[0] || 0).toFixed(2)),
        diskPct: maxDiskPercent(disk),
        rxBps: net.rxBps,
        txBps: net.txBps,
      });
      _resolve(payload);
      res.json(sanitizeSystemForReq(payload, req));
    } catch (e) {
      _reject(e);
      sendErr(res, e);
    } finally {
      _sysStatsInflight = null;
    }
  });

  app.get('/api/system/history', rateLimiter, checkPin, (req, res) => {
    const rawRange = String(req.query.range || '15m').toLowerCase();
    const range = ['15m', '1h', '24h'].includes(rawRange) ? rawRange : '15m';
    const nowMs = Date.now();
    let samples;
    if (range === '15m') {
      samples = shortRing.filter(s => nowMs - s.ts <= 15 * 60 * 1000);
    } else if (range === '1h') {
      const merged = longRing.filter(s => nowMs - s.ts <= 60 * 60 * 1000);
      samples = merged.length >= 4 ? merged : shortRing.slice();
    } else {
      samples = longRing.filter(s => nowMs - s.ts <= 24 * 60 * 60 * 1000);
      if (!samples.length) samples = shortRing.slice();
    }
    res.json({ success: true, range, samples });
  });

  app.get('/api/system/alerts', rateLimiter, checkPin, (req, res) => {
    res.json({ success: true, rules: alertRules, activeAlerts: activeAlerts.slice(0, 20) });
  });

  app.post('/api/system/alerts', rateLimiter, checkPin, requirePinSet, requireRole('admin'), (req, res) => {
    try {
      const body = req.body || {};
      const incoming = Array.isArray(body.rules) ? body.rules : null;
      if (!incoming) return res.status(400).json({ error: 'rules array required' });
      const byId = new Map(alertRules.map(r => [r.id, { ...r }]));
      for (const item of incoming) {
        if (!item || typeof item !== 'object') continue;
        const base = byId.get(item.id);
        if (!base) continue;
        const thr = Number(item.threshold);
        const cd = item.cooldownSec !== undefined ? Number(item.cooldownSec) : base.cooldownSec;
        const sus = item.sustainedSec !== undefined ? Number(item.sustainedSec) : base.sustainedSec;
        if (!Number.isFinite(thr) || thr < 1 || thr > 100) {
          return res.status(400).json({ error: `Invalid threshold for ${base.label} (1–100)` });
        }
        if (!Number.isFinite(cd) || cd < 10 || cd > 86400) {
          return res.status(400).json({ error: `Invalid cooldown for ${base.label} (10–86400s)` });
        }
        if (!Number.isFinite(sus) || sus < 0 || sus > 3600) {
          return res.status(400).json({ error: `Invalid sustained duration for ${base.label} (0–3600s)` });
        }
        byId.set(base.id, {
          ...base,
          enabled: !!item.enabled,
          threshold: Math.round(thr),
          cooldownSec: Math.round(cd),
          sustainedSec: Math.round(sus),
        });
      }
      alertRules = Array.from(byId.values());
      for (const r of alertRules) {
        if (!r.enabled) _alertBreachSince.delete(r.id);
      }
      saveAlertRules();
      try { logAudit('system.alerts.update', req, { enabled: alertRules.filter(r => r.enabled).map(r => r.id) }); } catch {}
      res.json({ success: true, rules: alertRules, activeAlerts: activeAlerts.slice(0, 20) });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/system/kill', checkPin, requirePinSet, requireRole('admin'), async (req, res) => {
    try {
      const raw = req.body && (req.body.pid ?? req.body.id);
      const pid = parseInt(raw, 10);
      if (!Number.isInteger(pid) || pid <= 0) return res.status(400).json({ error: 'invalid pid' });
      if (pid === 1) return res.status(400).json({ error: 'refusing to kill pid 1' });
      if (pid === process.pid) return res.status(400).json({ error: 'refusing to kill self' });
      if (hasManagedPid(pid)) return res.status(400).json({ error: 'refusing to kill managed cloudflared' });
      if (os.platform() === 'win32') {
        try { execFileSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore' }); } catch (e) { return sendErr(res, e && e.message ? e : new Error('kill failed'), 500); }
      } else {
        try { process.kill(pid, 'SIGTERM'); } catch (e) {
          if (e.code === 'ESRCH') return res.status(404).json({ error: 'process not found' });
          try { process.kill(pid, 'SIGKILL'); } catch (e2) { return sendErr(res, e2, 500); }
        }
        setTimeout(() => { try { process.kill(pid, 0); process.kill(pid, 'SIGKILL'); } catch {} }, 1500).unref?.();
      }
      try { logAudit('system.kill', req, { pid }); } catch {}
      res.json({ success: true, pid });
    } catch (e) {
      sendErr(res, e);
    }
  });

  app.post('/api/system/shutdown', checkPin, requirePinSet, requireRole('admin'), (req, res) => {
    try { logAudit('system.shutdown', req); } catch {}
    res.json({ success: true, message: 'Shutting down' });
    setTimeout(() => {
      try { onCleanup(); } catch {}
      try { server.close(() => { process.exit(0); }); } catch {}
      setTimeout(() => { process.exit(0); }, 1500).unref?.();
    }, 100);
  });

  function dispose() {
    if (_samplerTimer) {
      clearInterval(_samplerTimer);
      _samplerTimer = null;
    }
  }

  return { startSampler, loadAlertRules, collectLightweightSample, dispose };
}

module.exports = { createTelemetryService, DEFAULT_ALERT_RULES };
