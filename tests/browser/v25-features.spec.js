'use strict';
const { test, expect } = require('@playwright/test');

async function ready(page) {
  await page.goto('/');
  await page.waitForFunction(() => typeof homeDir === 'string' && homeDir && typeof openFileEditor === 'function');
  await page.waitForFunction(() => document.querySelector('#file-list .file-item'));
}

test('self-hosted CodeMirror 6 editor loads offline, indexes symbols, and renders save diagnostics', async ({ page }) => {
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.route('https://cdn.jsdelivr.net/**', route => route.abort());
  await page.route('**/api/files/read?*', async route => {
    if (route.request().url().includes('sample.js')) {
      return route.fulfill({ json: { content: 'function greet() {\n  return 1;\n}\n', mtime: Date.now(), size: 32 } });
    }
    return route.continue();
  });
  await page.route('**/api/files/write', async route => {
    if ((route.request().postData() || '').includes('sample.js')) {
      return route.fulfill({ json: { success: true } });
    }
    return route.continue();
  });
  await page.route('**/api/files/stat?*', async route => {
    if (route.request().url().includes('sample.js')) {
      return route.fulfill({ json: { mtime: Date.now(), size: 32 } });
    }
    return route.continue();
  });
  await page.route('**/api/files/diagnostics', route => route.fulfill({
    json: {
      diagnostics: [{ line: 1, column: 1, severity: 'error', message: 'Unexpected token' }],
    },
  }));
  await ready(page);
  await page.evaluate(() => openFileEditor(homeDir + '/sample.js'));
  await expect(page.locator('#editor-view')).toHaveClass(/open/);
  await page.waitForFunction(() => typeof editor !== 'undefined' && editor && editor.engine === 'cm6');
  await page.evaluate(() => {
    installPanelContent('function greet() {\n  return ;\n}\n');
    updateEditorDirty();
    void saveFile();
  });
  await expect(page.locator('#editor-diag-badge')).toBeVisible();
  await expect(page.locator('#editor-diag-badge')).toContainText('1');
  await page.locator('#editor-diag-badge').click();
  await expect(page.locator('#editor-diag-drawer')).toBeVisible();
  await expect(page.locator('#editor-diag-drawer')).toContainText('Unexpected token');
  expect(errors).toEqual([]);
});

test('workspace presets modal saves, persists, and restores layout state without errors', async ({ page }) => {
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await ready(page);
  await page.evaluate(() => openWorkspacePresetsModal());
  await expect(page.locator('#workspaces-overlay')).toBeVisible();
  await page.locator('#ws-preset-name').fill('V25 Dev Layout');
  await page.locator('[data-action="ws-save-current"]').click();
  await expect(page.locator('#ws-presets-list')).toContainText('V25 Dev Layout');
  await page.locator('.ws-preset-actions [data-action="ws-apply-preset"]').first().click();
  await expect(page.locator('#workspaces-overlay')).not.toBeVisible();
  expect(errors).toEqual([]);
});

test('services modal groups compose stacks and switches to scheduled jobs tab', async ({ page }) => {
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await page.route('**/api/services/containers', route => route.fulfill({
    json: {
      runtimes: { docker: true, podman: false },
      containers: [
        {
          id: 'c1',
          name: 'mystack-web-1',
          image: 'nginx:alpine',
          state: 'running',
          status: 'Up 5m',
          runtime: 'docker',
          compose: { project: 'mystack', service: 'web', workingDir: '/srv/mystack' },
        },
        {
          id: 'c2',
          name: 'mystack-db-1',
          image: 'postgres:16',
          state: 'running',
          status: 'Up 5m',
          runtime: 'docker',
          compose: { project: 'mystack', service: 'db', workingDir: '/srv/mystack' },
        },
      ],
    },
  }));
  await page.route('**/api/services/jobs', route => route.fulfill({
    json: {
      jobs: [
        { id: 'timer-1', name: 'nightly-backup.timer', provider: 'systemd-timer', scope: 'user', schedule: '03:00', active: 'active', nextRun: 'in 4h', lastRun: '20h ago', unit: 'nightly-backup.service' },
        { id: 'cron-1', name: 'cleanup.sh', provider: 'cron', schedule: '0 4 * * *', command: '/usr/local/bin/cleanup.sh', readOnly: true },
      ],
    },
  }));
  await ready(page);
  await page.evaluate(() => openServicesPanel());
  await expect(page.locator('#services-overlay')).toBeVisible();
  await expect(page.locator('#services-overlay .svc-stack-card')).toContainText('mystack');
  await expect(page.locator('#services-overlay .svc-stack-card')).toContainText('2/2 up');
  await expect(page.locator('#services-overlay [data-action="svc-stack-edit"]')).toBeVisible();
  await page.locator('#services-overlay [data-svc-tab="jobs"]').click();
  await expect(page.locator('#services-overlay')).toContainText('nightly-backup.timer');
  await expect(page.locator('#services-overlay')).toContainText('cleanup.sh');
  expect(errors).toEqual([]);
});

test('system stats renders historical telemetry SVG charts and saves resource alert rules', async ({ page }) => {
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  const now = Date.now();
  await page.route('**/api/system/history?*', route => {
    const url = new URL(route.request().url());
    const range = url.searchParams.get('range') || '15m';
    return route.fulfill({
      json: {
        range,
        samples: [
          { ts: now - 120000, cpu: 18, memPct: 40, rxBps: 1024, txBps: 512, load1: 0.42 },
          { ts: now - 60000, cpu: 36, memPct: 45, rxBps: 4096, txBps: 2048, load1: 0.65 },
          { ts: now, cpu: 28, memPct: 43, rxBps: 2048, txBps: 1024, load1: 0.55 },
        ],
      },
    });
  });
  let savedPayload = null;
  await page.route('**/api/system/alerts', async route => {
    if (route.request().method() === 'POST') {
      savedPayload = route.request().postDataJSON();
      return route.fulfill({ json: { rules: savedPayload.rules, activeAlerts: [] } });
    }
    return route.fulfill({
      json: {
        rules: [
          { id: 'cpu', label: 'CPU Usage', threshold: 90, cooldownSec: 300, enabled: true },
          { id: 'memory', label: 'Memory Usage', threshold: 88, cooldownSec: 300, enabled: true },
        ],
        activeAlerts: [{ metric: 'cpu', value: 94, threshold: 90, at: now }],
      },
    });
  });
  await ready(page);
  await page.evaluate(() => openSystemStats());
  await expect(page.locator('#sys-overlay')).toBeVisible();
  await expect(page.locator('#sys-history-charts svg')).toHaveCount(3);
  await page.locator('[data-action="sys-hist-range"][data-range="24h"]').click();
  await expect(page.locator('[data-action="sys-hist-range"][data-range="24h"]')).toHaveAttribute('aria-pressed', 'true');
  await expect(page.locator('#sys-alerts-active')).toContainText('cpu');
  await expect(page.locator('#sys-alerts-rules .sys-alert-sus')).toHaveCount(2);
  await page.locator('#sys-alerts-rules .sys-alert-sus').first().fill('30');
  await page.locator('#sys-alerts-save-btn').click();
  await expect.poll(() => !!savedPayload).toBe(true);
  expect(savedPayload.rules[0].sustainedSec).toBe(30);
  expect(errors).toEqual([]);
});

test('Launchpad checklist, sparkline range toggle, license matrix, grace banner, log filters, and cross-tab sync are wired', async ({ page }) => {
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));
  await ready(page);

  // BroadcastChannel cross-tab sync helper exists
  expect(await page.evaluate(() => typeof window.wtSync === 'object' && typeof window.wtSync.broadcastTheme === 'function')).toBe(true);

  // Launchpad checklist & history range buttons
  await page.evaluate(() => { if (!document.getElementById('launchpad').classList.contains('show')) toggleLaunchpad(); });
  await expect(page.locator('#lp-checklist')).toBeVisible();
  await expect(page.locator('#launchpad .lp-spark-range')).toHaveCount(3);
  await page.locator('#launchpad .lp-spark-range[data-range="1h"]').click();
  await expect(page.locator('#launchpad .lp-spark-range[data-range="1h"]')).toHaveAttribute('aria-pressed', 'true');

  // 3-tier license comparison matrix & proactive grace banner & Machine ID
  await page.evaluate(() => {
    updateLicenseGraceBanner({ enforce: true, plan: 'pro', grace: true, expiry: Date.now() });
  });
  await expect(page.locator('#lic-grace-banner')).toBeVisible();
  await expect(page.locator('.lic-matrix')).toContainText('Unlimited');
  await expect(page.locator('.lic-matrix')).toContainText('RBAC, audit & fleet batch');
  await page.evaluate(() => {
    if (typeof openSettings === 'function') openSettings();
    const sec = document.querySelector('#settings-panel .settings-section[data-sec="security"]');
    if (sec && typeof sec._secSetOpen === 'function') sec._secSetOpen(true);
  });
  await expect(page.locator('#lic-machine-id')).toHaveValue(/^wtm_/);
  expect(await page.evaluate(() => {
    const panel = document.getElementById('settings-panel').getBoundingClientRect();
    return ['lic-machine-id', 'lic-copy-machine-btn'].every(id => {
      const r = document.getElementById(id).getBoundingClientRect();
      return r.width > 0 && r.left >= panel.left && r.right <= panel.right;
    });
  })).toBe(true);
  await page.locator('#lic-copy-machine-btn').click();
  await expect(page.locator('#toast-container .toast-text').last()).toContainText('Machine ID copied');
  await page.getByRole('button', { name: 'Close settings', exact: true }).click();

  // Service logs structured filtering controls
  await page.evaluate(() => {
    openOverlay('service-logs-overlay');
    _svcLogEntries = [];
    _appendServiceLogLine('INFO server started');
    _appendServiceLogLine('ERROR database timeout');
    _appendServiceLogLine('WARN deprecated option');
  });
  await expect(page.locator('#service-logs-count')).toContainText('3 lines');
  await page.locator('#service-logs-overlay .svc-log-chip[data-level="error"]').click();
  await expect(page.locator('#service-logs-count')).toContainText('1 / 3 lines');
  await expect(page.locator('#service-logs-output')).toContainText('database timeout');

  expect(errors).toEqual([]);
});
