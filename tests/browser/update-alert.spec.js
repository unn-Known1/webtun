'use strict';
const { test, expect } = require('@playwright/test');

function mockUpdatePayload(overrides = {}) {
  return {
    success: true,
    enabled: true,
    packageName: 'webtun',
    currentVersion: '2.4.9',
    latestVersion: '2.5.0',
    hasUpdate: true,
    isDowngrade: false,
    checkedAt: Date.now(),
    checking: false,
    error: null,
    isGlobal: true,
    updateCommand: 'webtun update',
    npmCommand: 'npm install -g webtun@latest',
    releaseUrl: 'https://www.npmjs.com/package/webtun',
    releasesUrl: 'https://github.com/unn-Known1/webtun/releases',
    ...overrides,
  };
}

test('auto update alert adapts to desktop and mobile, opens details modal, and remembers dismissal', async ({ page }, testInfo) => {
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  await page.route('**/api/update', route => route.fulfill({
    json: mockUpdatePayload(),
  }));

  await page.goto('/');
  await page.waitForFunction(() => window._appUnlocked);

  const banner = page.locator('#update-banner');
  await expect(banner).toBeVisible();
  await expect(banner).toContainText('WebTun v2.5.0 available');
  await expect(page.locator('#settings-btn')).toHaveClass(/has-update/);

  // Ensure zero horizontal overflow and responsive mobile vs desktop controls
  const isMobile = testInfo.project.name === 'mobile';
  const copyBtn = banner.locator('[data-action="copy-update-cmd"]');
  const subText = page.locator('#update-banner-sub');
  if (isMobile) {
    await expect(copyBtn).not.toBeVisible();
    await expect(subText).not.toBeVisible();
  } else {
    await expect(copyBtn).toBeVisible();
    await expect(subText).toBeVisible();
  }
  const fitsViewport = await banner.evaluate(el => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.right <= window.innerWidth + 1 && document.documentElement.scrollWidth <= document.documentElement.clientWidth;
  });
  expect(fitsViewport).toBe(true);

  // Open update modal from banner
  await banner.locator('[data-action="open-update-modal"]').click();
  const modal = page.locator('#update-overlay');
  await expect(modal).toHaveClass(/open/);
  await expect(page.locator('#update-cur-ver')).toHaveText('v2.4.9');
  await expect(page.locator('#update-lat-ver')).toHaveText('v2.5.0');
  await expect(page.locator('#update-cli-cmd')).toHaveText('webtun update');
  await expect(page.locator('#update-npm-cmd')).toHaveText('npm install -g webtun@latest');

  // Ensure modal fits cleanly inside mobile and desktop viewports
  const modalFits = await modal.locator('.update-modal').evaluate(el => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.right <= window.innerWidth + 1 && r.top >= 0 && r.bottom <= window.innerHeight + 1;
  });
  expect(modalFits).toBe(true);

  // Close modal via close button
  await modal.getByRole('button', { name: 'Close', exact: true }).click();
  await expect(modal).not.toHaveClass(/open/);

  // Dismiss banner and confirm persistence across reload
  await banner.locator('[data-action="dismiss-update-banner"]').click();
  await expect(banner).not.toBeVisible();
  await expect(page.locator('#settings-btn')).toHaveClass(/has-update/);

  await page.reload();
  await page.waitForFunction(() => window._appUnlocked);
  await page.waitForTimeout(400);
  await expect(page.locator('#update-banner')).not.toBeVisible();
  await expect(page.locator('#settings-btn')).toHaveClass(/has-update/);

  expect(errors).toEqual([]);
});

test('Settings About update check fetches latest npm status manually', async ({ page }) => {
  const errors = [];
  page.on('pageerror', err => errors.push(err.message));

  await page.route('**/api/update', route => route.fulfill({
    json: mockUpdatePayload({ hasUpdate: false, latestVersion: '2.4.9' }),
  }));
  await page.route('**/api/update/check', route => route.fulfill({
    json: mockUpdatePayload({ hasUpdate: true, latestVersion: '2.6.0' }),
  }));

  await page.goto('/');
  await page.waitForFunction(() => window._appUnlocked);
  await expect(page.locator('#update-banner')).not.toBeVisible();

  await page.locator('#settings-btn').click();
  await expect(page.locator('#settings-panel')).toHaveClass(/open/);

  const checkBtn = page.locator('#about-update-btn');
  await expect(checkBtn).toBeVisible();
  await checkBtn.click();

  await expect(page.locator('#about-update-status')).toContainText('Update available: v2.6.0');
  await expect(page.locator('#about-update-details-btn')).toBeVisible();
  await expect(page.locator('#update-banner')).toBeVisible();
  await expect(page.locator('#update-banner')).toContainText('WebTun v2.6.0 available');

  // Clicking View closes settings and opens the update modal cleanly
  await page.locator('#about-update-details-btn').click();
  await expect(page.locator('#settings-panel')).not.toHaveClass(/open/);
  await expect(page.locator('#update-overlay')).toHaveClass(/open/);
  await expect(page.locator('#update-lat-ver')).toHaveText('v2.6.0');

  expect(errors).toEqual([]);
});
