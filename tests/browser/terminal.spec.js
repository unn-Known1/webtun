'use strict';
const { test, expect } = require('@playwright/test');

const prompt = 'test-workspace $ ';
const dataFrame = text => Buffer.concat([Buffer.from([0]), Buffer.from(text)]);

// Emulate the shell's clear-screen response while using the actual xterm
// renderer and binary WebSocket messages in the browser.
async function terminalPage(page) {
  const sockets = [];
  await page.routeWebSocket('**/ws?*', socket => {
    const state = { inputs: [], output: text => socket.send(dataFrame(text)) };
    socket.onMessage(message => {
      const frame = Buffer.from(message);
      if (frame[0] !== 0) return;
      const input = frame.subarray(1).toString();
      state.inputs.push(input);
      if (input === '\x0c') state.output('\x1b[H\x1b[2J' + prompt);
    });
    sockets.push(state);
  });
  await page.goto('/');
  await page.waitForFunction(() => tabs[0]?.term && tabs[0].ws?.readyState === WebSocket.OPEN);
  return sockets;
}

async function cursorRow(page, index = 0) {
  return page.evaluate(index => tabs[index].term.buffer.active.cursorY, index);
}

test('mobile Tabs button keeps the switcher open and can switch, filter and dismiss tabs', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'Mobile navigation only');
  await terminalPage(page);
  await page.evaluate(() => newTab('Second shell'));
  const button = page.locator('#mnav-tabs');
  const menu = page.locator('#tab-list-menu');
  await button.tap();
  await expect(menu).toBeVisible();
  await expect(button).toHaveAttribute('aria-expanded', 'true');
  await expect(page.locator('#tab-list-items .tab-list-row')).toHaveCount(2);
  await page.locator('#tab-list-search').fill('Second shell');
  await expect(page.locator('#tab-list-items .tab-list-row')).toHaveCount(1);
  await page.locator('#tab-list-items .tab-list-name').tap();
  await expect(menu).not.toBeVisible();
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await button.tap();
  await expect(menu).toBeVisible();
  await page.locator('#drawer-backdrop').tap({ position: { x: 10, y: 10 } });
  await expect(menu).not.toBeVisible();
  await expect(button).toHaveAttribute('aria-expanded', 'false');
  await button.tap();
  await expect(menu).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(menu).not.toBeVisible();
});

test('tab bar shows overflow controls only when needed and keeps creation reachable', async ({ page }) => {
  await terminalPage(page);
  await expect(page.locator('#tab-scroll-left')).not.toBeVisible();
  await expect(page.locator('#tab-scroll-right')).not.toBeVisible();
  await page.evaluate(() => {
    for (let i = 0; i < 9; i++) newTab('Long-running service ' + i);
    updateTabOverflow();
  });
  await expect(page.locator('#tab-scroll-left')).toBeVisible();
  const plus = page.locator('#new-tab-btn');
  expect(await plus.evaluate(el => {
    const r = el.getBoundingClientRect();
    return r.left >= 0 && r.right <= innerWidth;
  })).toBe(true);
  await page.locator('#tab-scroll-left').click();
  await expect(page.locator('#tab-scroll-right')).toBeVisible();
  await plus.click();
  await expect(page.locator('#tab-scroll .tab')).toHaveCount(11);
  await expect.poll(() => page.locator('#tab-scroll .tab.active').evaluate(el => {
    const tab = el.getBoundingClientRect();
    const scroll = el.parentElement.getBoundingClientRect();
    return tab.left >= scroll.left - 1 && tab.right <= scroll.right + 1;
  })).toBe(true);
  const first = await page.evaluate(() => {
    const first = tabs[0];
    first.pinned = true;
    applyTabMeta(first);
    activateTab(first.id);
    return first.id;
  });
  const pinned = page.locator('.tab[data-id="' + first + '"]');
  await expect(pinned).toHaveAttribute('aria-selected', 'true');
  expect(await pinned.evaluate(el => getComputedStyle(el).boxShadow.split('inset').length - 1)).toBe(2);
  await pinned.focus();
  await page.keyboard.press('ArrowRight');
  await expect(pinned).toHaveAttribute('aria-selected', 'false');
  await page.evaluate(() => {
    newFileTab(homeDir + '/alpha.txt');
    newTab('SSH · production');
  });
  await expect.poll(() => page.locator('#tab-scroll .tab.active').evaluate(el => {
    const tab = el.getBoundingClientRect();
    const scroll = el.parentElement.getBoundingClientRect();
    return tab.left >= scroll.left - 1 && tab.right <= scroll.right + 1;
  })).toBe(true);
  expect(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth)).toBe(true);
});

test('phone layout fills the viewport and keeps docked keys above a retained safe area', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'Mobile layout only');
  // Chromium does not expose an iPhone home-indicator inset. Retain 34px even
  // while the simulated keyboard is open, as in the physical-device report.
  await page.route(/\/css\/styles\.css(?:\?|$)/, async route => {
    const response = await route.fetch();
    const css = (await response.text())
      .replace(/env\(safe-area-inset-bottom(?:,\s*0px)?\)/g, '34px')
      // Reproduce a CSS viewport height shorter than the live browser height.
      .replaceAll('var(--app-height, 100dvh)', 'var(--app-height, calc(100dvh - 56px))');
    await route.fulfill({ response, body: css });
  });
  await page.route('**/api/home', async route => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), hostname: 'ip-10-192-27-102' } });
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await terminalPage(page);
  expect(await page.locator('#app').evaluate(el => Math.abs(el.getBoundingClientRect().bottom - innerHeight))).toBeLessThanOrEqual(1);
  expect(await page.locator('#mobile-nav-bar').evaluate(el => Math.abs(el.getBoundingClientRect().bottom - innerHeight))).toBeLessThanOrEqual(1);
  await expect(page.locator('#hostname-badge')).toHaveAttribute('title', /ip-10-192-27-102/);
  expect(await page.locator('#hostname-label').evaluate(el => {
    const label = el.getBoundingClientRect();
    const badge = el.parentElement.getBoundingClientRect();
    return label.right <= badge.right && el.scrollWidth > el.clientWidth && getComputedStyle(el).textOverflow === 'ellipsis';
  })).toBe(true);
  await page.evaluate(() => {
    tabs[0].term.focus();
    // Keep the real viewport event source/listeners; only mock its measurement.
    window._testKeyboardHeight = 300;
    Object.defineProperty(window.visualViewport, 'height', {
      configurable: true, get: () => innerHeight - window._testKeyboardHeight,
    });
    window.visualViewport.dispatchEvent(new Event('resize'));
  });
  await expect(page.locator('#mobile-nav-bar')).not.toBeVisible();
  await expect(page.locator('#mobile-keys')).toHaveClass(/keyboard-docked/);
  expect(await page.locator('#mobile-keys').evaluate(el => {
    const row = el.getBoundingClientRect();
    const buttons = [...el.querySelectorAll('.mkey')];
    return Math.abs(row.bottom - (innerHeight - 300)) <= 1 && buttons.every(button => {
      const rect = button.getBoundingClientRect();
      return rect.top >= row.top && rect.bottom <= row.bottom;
    });
  })).toBe(true);
  await page.evaluate(() => {
    window._testKeyboardHeight = 0;
    tabs[0].term.blur();
    window.visualViewport.dispatchEvent(new Event('resize'));
  });
  await expect(page.locator('#mobile-nav-bar')).toBeVisible();
  await expect(page.locator('#mobile-keys')).not.toHaveClass(/keyboard-docked/);
  await page.setViewportSize({ width: 690, height: 390 });
  await expect.poll(() => page.locator('#mobile-nav-bar').evaluate(el =>
    Math.abs(el.getBoundingClientRect().bottom - innerHeight))).toBeLessThanOrEqual(1);
  await page.setViewportSize({ width: 900, height: 600 });
  await expect.poll(() => page.evaluate(() =>
    document.documentElement.style.getPropertyValue('--app-height'))).toBe('');
});

test('iPhone standalone fills the screen while controls clear the curved bottom edge', async ({ page }, testInfo) => {
  test.skip(testInfo.project.name !== 'mobile', 'Mobile layout only');
  await page.setViewportSize({ width: 390, height: 844 });
  await page.addInitScript(() => {
    Object.defineProperty(navigator, 'standalone', { configurable: true, value: true });
    Object.defineProperty(screen, 'width', { configurable: true, get: () => innerWidth });
    Object.defineProperty(screen, 'height', { configurable: true, get: () => document.documentElement.clientHeight });
    Object.defineProperty(window, 'innerHeight', { configurable: true, get: () => document.documentElement.clientHeight - 56 });
    window._testKeyboardHeight = 0;
    Object.defineProperty(window.visualViewport, 'height', {
      configurable: true, get: () => innerHeight - window._testKeyboardHeight,
    });
  });
  await page.route(/\/css\/styles\.css(?:\?|$)/, async route => {
    const response = await route.fetch();
    const css = (await response.text()).replace(/env\(safe-area-inset-bottom(?:,\s*0px)?\)/g, '34px');
    await route.fulfill({ response, body: css });
  });
  await terminalPage(page);
  const nav = page.locator('#mobile-nav-bar');
  await page.evaluate(() => tabs[0].term.focus());
  await expect(nav).toBeVisible();
  expect(await nav.evaluate(el => {
    const edge = screen.height;
    return Math.abs(el.getBoundingClientRect().bottom - edge) <= 1 &&
      [...el.querySelectorAll('button')].every(button => button.getBoundingClientRect().bottom <= edge - 34 + 1);
  })).toBe(true);
  await page.evaluate(() => {
    window._testKeyboardHeight = 300;
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await expect(nav).not.toBeVisible();
  await expect.poll(() => page.locator('#mobile-keys').evaluate(el =>
    Math.abs(el.getBoundingClientRect().bottom - (visualViewport.offsetTop + visualViewport.height)))).toBeLessThanOrEqual(1);
  await page.evaluate(() => {
    window._testKeyboardHeight = 0;
    visualViewport.dispatchEvent(new Event('resize'));
  });
  await expect(nav).toBeVisible();
  await expect.poll(() => nav.evaluate(el =>
    Math.abs(el.getBoundingClientRect().bottom - screen.height))).toBeLessThanOrEqual(1);
});

test('fresh terminal prompts move above blank startup rows and fit their pane', async ({ page }) => {
  const sockets = await terminalPage(page);
  // tmux uses the alternate screen and asks xterm for its cursor position.
  sockets[0].output('\x1b[?1049h' + '\r\n'.repeat(12) + prompt + '\x1b[6n');
  await expect.poll(() => sockets[0].inputs.filter(input => input === '\x0c').length).toBe(1);
  await expect.poll(() => cursorRow(page)).toBe(0);
  expect(await page.evaluate(() => tabs[0].term.buffer.active.getLine(0).translateToString(true))).toBe(prompt);

  const size = await page.evaluate(() => [tabs[0].term.cols, tabs[0].term.rows]);
  await page.locator('#new-tab-btn').click();
  await page.waitForFunction(() => tabs[1]?.term && tabs[1].ws?.readyState === WebSocket.OPEN);
  sockets[1].output('\r\n'.repeat(12) + prompt);
  await expect.poll(() => cursorRow(page, 1)).toBe(0);
  await expect.poll(() => sockets[1].inputs.filter(input => input === '\x0c').length).toBe(1);

  expect(await page.evaluate(() => {
    fitTerm(tabs[0]);
    return [tabs[0].term.cols, tabs[0].term.rows];
  })).toEqual(size);
  await page.evaluate(() => toggleTiles());
  await expect.poll(() => page.evaluate(() => tabs.every(tab => {
    const screen = tab.term.element.querySelector('.xterm-screen').getBoundingClientRect();
    const wrapper = tab.wrapper.getBoundingClientRect();
    const style = getComputedStyle(tab.wrapper);
    return screen.top >= wrapper.top + parseFloat(style.paddingTop)
      && screen.bottom <= wrapper.bottom - parseFloat(style.paddingBottom) + 1;
  }))).toBe(true);

  sockets[1].output('\r\n'.repeat(5) + prompt);
  await expect.poll(() => cursorRow(page, 1)).toBe(5);
  expect(sockets[1].inputs.filter(input => input === '\x0c')).toHaveLength(1);
});

test('startup messages keep their text and cursor position', async ({ page }) => {
  const sockets = await terminalPage(page);
  sockets[0].output('\r\n'.repeat(12) + 'Welcome to this shell');
  sockets[0].output('\r\n' + prompt);
  await expect.poll(() => cursorRow(page)).toBe(13);
  await page.waitForFunction(() => !tabs[0]._initialPromptPending);
  expect(sockets[0].inputs).not.toContain('\x0c');
  expect(await page.evaluate(() => tabs[0].term.buffer.active.getLine(12).translateToString(true))).toBe('Welcome to this shell');
});

test('typing and mobile keys cancel the startup redraw', async ({ page }) => {
  const sockets = await terminalPage(page);
  await page.evaluate(() => tabs[0].term.focus());
  await page.keyboard.type('echo keep-this');
  await expect.poll(() => sockets[0].inputs.join('')).toBe('echo keep-this');
  sockets[0].output('\r\n'.repeat(12) + prompt + 'echo keep-this');
  await expect.poll(() => cursorRow(page)).toBe(12);
  expect(sockets[0].inputs).not.toContain('\x0c');

  await page.locator('#new-tab-btn').click();
  await page.waitForFunction(() => tabs[1]?.term && tabs[1].ws?.readyState === WebSocket.OPEN);
  await page.evaluate(() => sendKey('\x03'));
  await expect.poll(() => sockets[1].inputs).toContain('\x03');
  sockets[1].output('\r\n'.repeat(12) + prompt);
  await expect.poll(() => cursorRow(page, 1)).toBe(12);
  expect(sockets[1].inputs).not.toContain('\x0c');
});

test('restored and reconnected sessions retain their cursor position', async ({ page }) => {
  const sockets = await terminalPage(page);
  await page.evaluate(() => newTab('Restored', 'existing-session', homeDir));
  await page.waitForFunction(() => tabs[1]?.term && tabs[1].ws?.readyState === WebSocket.OPEN);
  sockets[1].output('\r\n'.repeat(12) + prompt);
  // A reattached session whose pane kept the blank-rows glitch is repaired now.
  await expect.poll(() => cursorRow(page, 1)).toBe(0);
  expect(sockets[1].inputs).toContain('\x0c');

  await page.evaluate(() => connectWebSocket(tabs[0], true));
  await expect.poll(() => sockets.length).toBe(3);
  await page.waitForFunction(() => tabs[0].ws?.readyState === WebSocket.OPEN);
  sockets[2].output('\x1b[H\x1b[2J' + '\r\n'.repeat(12) + prompt);
  await expect.poll(() => cursorRow(page)).toBe(12);
  expect(sockets[2].inputs).not.toContain('\x0c');
});

async function outputLogs(page, socket) {
  socket.output(Array.from({ length: 200 }, (_, i) => 'log line ' + i + '\r\n').join('') + prompt);
  await page.waitForFunction(() => tabs[0].term.buffer.active.baseY > 100);
  await page.waitForFunction(() => !tabs[0]._initialPromptPending);
  await page.evaluate(() => { tabs[0].term.options.smoothScrollDuration = 0; });
  return page.evaluate(() => tabs[0].term.buffer.active.baseY);
}

async function viewportRow(page) {
  return page.evaluate(() => tabs[0].term.buffer.active.viewportY);
}

async function swipeTerminal(page, distance) {
  const screen = await page.locator('.term-wrapper.active .xterm-screen').boundingBox();
  const client = await page.context().newCDPSession(page);
  const x = Math.round(screen.x + screen.width / 2);
  const y = Math.round(screen.y + screen.height / 2);
  await client.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
  await client.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y + distance }] });
  await client.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await client.detach();
}

test('wheel scrolling moves shell logs once and leaves shell input untouched', async ({ page }) => {
  const sockets = await terminalPage(page);
  const bottom = await outputLogs(page, sockets[0]);
  const screen = await page.locator('.term-wrapper.active .xterm-screen').boundingBox();
  const height = await page.evaluate(() => xtermCharHeight(tabs[0].term, tabs[0].wrapper));
  await page.mouse.move(screen.x + screen.width / 2, screen.y + screen.height / 2);
  await page.mouse.wheel(0, -height * 3);
  await expect.poll(() => viewportRow(page)).toBeLessThan(bottom);
  expect(await viewportRow(page)).toBeGreaterThanOrEqual(bottom - 3);
  await page.mouse.wheel(0, height * 3);
  await expect.poll(() => viewportRow(page)).toBe(bottom);
  expect(sockets[0].inputs).toEqual([]);
});

test('small trackpad deltas accumulate without jumping a line per event', async ({ page }) => {
  const sockets = await terminalPage(page);
  const bottom = await outputLogs(page, sockets[0]);
  await page.evaluate(async () => {
    const term = tabs[0].term;
    const screen = term.element.querySelector('.xterm-screen');
    const deltaY = -xtermCharHeight(term, tabs[0].wrapper) / 4;
    for (let i = 0; i < 4; i++) {
      screen.dispatchEvent(new WheelEvent('wheel', { deltaY, bubbles: true, cancelable: true }));
      await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
    }
  });
  await expect.poll(() => viewportRow(page)).toBe(bottom - 1);
  expect(sockets[0].inputs).toEqual([]);
});

test('TUI mouse wheel reports are delivered once at the pointed cell', async ({ page }) => {
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const sockets = await terminalPage(page);
  sockets[0].output('\x1b[?1049h\x1b[?1000h\x1b[?1006hTUI mouse scrolling');
  await page.waitForFunction(() => tabs[0].term.modes.mouseTrackingMode === 'vt200');
  const screen = await page.locator('.term-wrapper.active .xterm-screen').boundingBox();
  const point = await page.evaluate(() => {
    const cell = xtermCellMetrics(tabs[0].term);
    return { x: cell.actualCellWidth * 4.5, y: cell.actualCellHeight * 3.5 };
  });
  await page.mouse.move(screen.x + point.x, screen.y + point.y);
  await page.mouse.wheel(0, -80);
  await expect.poll(() => sockets[0].inputs.length).toBe(1);
  expect(sockets[0].inputs[0]).toBe('\x1b[<64;5;4M');
  await page.mouse.wheel(0, 80);
  await expect.poll(() => sockets[0].inputs.length).toBe(2);
  expect(sockets[0].inputs[1]).toBe('\x1b[<65;5;4M');
  expect(errors).toEqual([]);
});

test('TUIs without mouse tracking receive wheel navigation and restore log scrolling on exit', async ({ page }) => {
  const sockets = await terminalPage(page);
  const bottom = await outputLogs(page, sockets[0]);
  sockets[0].output('\x1b[?1049h\x1b[?1hTUI keyboard scrolling');
  await page.waitForFunction(() => tabs[0].term.buffer.active.type === 'alternate');
  const screen = page.locator('.term-wrapper.active .xterm-screen');
  await screen.dispatchEvent('wheel', { deltaY: -2, deltaMode: 1 });
  await expect.poll(() => sockets[0].inputs.join('')).toBe('\x1bOA\x1bOA');
  await screen.dispatchEvent('wheel', { deltaY: 2, deltaMode: 1 });
  await expect.poll(() => sockets[0].inputs.join('')).toBe('\x1bOA\x1bOA\x1bOB\x1bOB');
  await page.evaluate(() => tabs[0].term.focus());
  await page.keyboard.press('ArrowUp');
  await expect.poll(() => sockets[0].inputs.join('')).toBe('\x1bOA\x1bOA\x1bOB\x1bOB\x1bOA');
  sockets[0].output('\x1b[?1l\x1b[?1049l');
  await page.waitForFunction(() => tabs[0].term.buffer.active.type === 'normal');
  await screen.dispatchEvent('wheel', { deltaY: -3, deltaMode: 1 });
  await expect.poll(() => viewportRow(page)).toBe(bottom - 3);
  expect(sockets[0].inputs.join('')).toBe('\x1bOA\x1bOA\x1bOB\x1bOB\x1bOA');
});

test('touch gestures scroll shell logs without sending input or selecting text', async ({ page }) => {
  test.skip(test.info().project.name !== 'mobile', 'Requires a touch viewport');
  const sockets = await terminalPage(page);
  const bottom = await outputLogs(page, sockets[0]);
  const height = await page.evaluate(() => xtermCharHeight(tabs[0].term, tabs[0].wrapper));
  await swipeTerminal(page, height * 4);
  await expect.poll(() => viewportRow(page)).toBeLessThan(bottom);
  expect(await viewportRow(page)).toBeGreaterThanOrEqual(bottom - 4);
  await swipeTerminal(page, -height * 4);
  await expect.poll(() => viewportRow(page)).toBe(bottom);
  expect(await page.evaluate(() => tabs[0].term.hasSelection())).toBe(false);
  expect(sockets[0].inputs).toEqual([]);
});

test('touch gestures navigate TUIs with and without mouse tracking', async ({ page }) => {
  test.skip(test.info().project.name !== 'mobile', 'Requires a touch viewport');
  const errors = [];
  page.on('pageerror', error => errors.push(error.message));
  const sockets = await terminalPage(page);
  sockets[0].output('\x1b[?1049h\x1b[?1000h\x1b[?1006hTUI touch scrolling');
  await page.waitForFunction(() => tabs[0].term.modes.mouseTrackingMode === 'vt200');
  await swipeTerminal(page, 80);
  await expect.poll(() => sockets[0].inputs.length).toBe(1);
  expect(sockets[0].inputs[0]).toMatch(/^\x1b\[<64;\d+;\d+M$/);
  sockets[0].output('\x1b[?1000l\x1b[?1h');
  await page.waitForFunction(() => tabs[0].term.modes.mouseTrackingMode === 'none');
  await swipeTerminal(page, -80);
  await expect.poll(() => sockets[0].inputs.length).toBe(2);
  expect(sockets[0].inputs[1]).toMatch(/^(\x1bOB)+$/);
  expect(errors).toEqual([]);
});

test('mobile selection controls scroll terminal output up and down', async ({ page }) => {
  test.skip(test.info().project.name !== 'mobile', 'Requires the mobile scroll controls');
  const sockets = await terminalPage(page);
  const bottom = await outputLogs(page, sockets[0]);
  await page.evaluate(() => toggleTermSelect());
  const up = page.locator('#mkey-sel-row [title="Scroll up"]');
  const down = page.locator('#mkey-sel-row [title="Scroll down"]');
  await expect(up).toBeVisible();
  const step = await page.evaluate(() => Math.floor(tabs[0].term.rows / 2));
  await up.click();
  await expect.poll(() => viewportRow(page)).toBe(bottom - step);
  await down.click();
  await expect.poll(() => viewportRow(page)).toBe(bottom);
  expect(sockets[0].inputs).toEqual([]);
});
