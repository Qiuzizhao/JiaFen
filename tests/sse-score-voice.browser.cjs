const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

test('手机加分，电脑断线后直接重连或刷新都只补播一次', async () => {
  const port = process.env.VOICE_TEST_PORT || '5068';
  const url = `http://127.0.0.1:${port}`;
  const server = spawn(process.env.TEST_PYTHON || 'python3', [path.join(__dirname, 'monthly_server.py')], {
    env: { ...process.env, MONTHLY_TEST_PORT: port }, stdio: 'pipe',
  });
  let browser, stderr = '';
  server.stderr.on('data', data => { stderr += data; });
  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(url)).ok) { ready = true; break; } } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, stderr);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
    const desktop = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    const phone = await browser.newPage({ viewport: { width: 390, height: 800 }, hasTouch: true, isMobile: true });
    for (const page of [desktop, phone]) {
      page.setDefaultTimeout(10000);
      await page.bringToFront();
      await page.addInitScript(() => {
        localStorage.setItem('jiafen.currentClassId', '1');
        window.voiceCalls = [];
        Object.defineProperty(window, 'speechSynthesis', { configurable: true, value: {
          getVoices: () => [],
          speak(utterance) {
            window.voiceCalls.push(utterance.text);
            queueMicrotask(() => { utterance.onstart(); utterance.onend(); });
          },
          cancel() {},
        }});
      });
      await page.goto(url);
      await page.waitForFunction(() => dataReady && sseConnected && !!sseCursor);
      await page.click('#sync-status');
    }
    assert.ok(await phone.locator('#mobile-class-select').isVisible());
    const card = await phone.locator('#board .group-card').first().boundingBox();
    assert.ok(card.y < 220, '手机首屏的选班和操作区不应挤压记分卡片');
    const add = phone.locator('#board .group-card[data-gid="1"] button[data-delta="1"]').first();
    await add.tap();
    await desktop.waitForFunction(() => window.voiceCalls.length === 1);
    assert.deepEqual(await desktop.evaluate(() => window.voiceCalls), ['第1组加一分']);
    assert.deepEqual(await phone.evaluate(() => window.voiceCalls), ['第1组加一分']);

    await desktop.context().setOffline(true);
    await desktop.evaluate(() => es?.onerror());
    await desktop.waitForFunction(() => !sseConnected);
    await add.tap();
    await phone.waitForFunction(() => pendingOps === 0 && findGroup(1).score === 17);
    assert.equal(await desktop.evaluate(() => window.voiceCalls.length), 1);
    await desktop.context().setOffline(false);
    await desktop.waitForFunction(() => sseConnected && findGroup(1).score === 17 && window.voiceCalls.length === 2);
    await desktop.evaluate(() => es.onerror());
    await desktop.waitForFunction(() => sseConnected);
    assert.deepEqual(await desktop.evaluate(() => window.voiceCalls), ['第1组加一分', '第1组加一分']);
    assert.deepEqual(await phone.evaluate(() => window.voiceCalls), ['第1组加一分', '第1组加一分']);

    // 只阻止 SSE，刷新仍能请求页面和当前账号。
    const eventsURL = '**/api/events?*';
    await desktop.route(eventsURL, route => route.abort());
    await desktop.evaluate(() => es.onerror());
    await add.tap();
    await phone.waitForFunction(() => pendingOps === 0 && findGroup(1).score === 18);
    await desktop.reload({ waitUntil: 'domcontentloaded' });
    await desktop.waitForFunction(() => dataReady && !sseConnected);
    assert.equal(await desktop.evaluate(() => window.voiceCalls.length), 0);
    await desktop.unroute(eventsURL);
    await desktop.click('#current-class-name');
    await desktop.waitForFunction(() => sseConnected && findGroup(1).score === 18 && window.voiceCalls.length === 1);
    await desktop.evaluate(() => es.onerror());
    await desktop.waitForFunction(() => sseConnected);
    assert.deepEqual(await desktop.evaluate(() => window.voiceCalls), ['第1组加一分']);
  } finally {
    await browser?.close();
    server.kill();
  }
});
