const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

test('手机密度、窄屏和横屏安全区变化时，导航与记分按钮不重叠，选班保持不变', async () => {
  const port = process.env.DENSITY_TEST_PORT || '5073';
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
    const page = await browser.newPage({ isMobile: true, hasTouch: true });
    page.setDefaultTimeout(8000);
    await page.request.get(url + '/api/me');
    for (let i = 3; i <= 6; i++) {
      const result = await page.request.post(url + '/api/classes/1/groups', { data: { name: '第' + i + '组' } });
      assert.ok(result.ok());
    }
    for (const name of ['学生甲', '学生乙', '学生丙']) {
      const response = await page.request.post(url + '/api/classes/1/students', { data: { name, group_id: 1 } });
      assert.ok(response.ok());
    }
    await page.addInitScript(() => localStorage.setItem('jiafen.currentClassId', '1'));
    await page.goto(url);
    await page.waitForSelector('.group-card');
    const selection = (target, selector) =>
      target.locator(selector).first().evaluate(el => getComputedStyle(el).userSelect);
    assert.equal(await selection(page, '.brand'), 'none');
    assert.equal(await selection(page, '#login-name'), 'text');
    assert.equal(await selection(page, 'textarea'), 'text');
    const device = await page.context().newCDPSession(page);
    async function measure(width, height, dpr, inset = 0, top = 0, bottom = 0) {
      await device.send('Emulation.setDeviceMetricsOverride', {
        width, height, mobile: true, deviceScaleFactor: dpr,
      });
      await device.send('Emulation.setSafeAreaInsetsOverride', { insets: { left: inset, right: inset, top, bottom } });
      const layout = await page.evaluate(() => {
        // 播报等待授权时按钮文字最长。
        voiceNeedsGesture = voiceOn = true;
        renderVoiceButtons();
        const rect = selector => document.querySelector(selector).getBoundingClientRect();
        const first = rect('.group-card');
        const button = rect('.compact-quick .qbtn');
        return {
          width: document.documentElement.scrollWidth, dpr: devicePixelRatio,
          left: rect('#board').left, right: rect('#board').right,
          overlap: rect('#sync-status').right > rect('.actions').left,
          columns: [...document.querySelectorAll('.group-card')].filter(el => el.getBoundingClientRect().top === first.top).length,
          top: first.top, tapWidth: button.width, tapHeight: button.height,
        };
      });
      assert.equal(layout.dpr, dpr);
      assert.equal(layout.width, width);
      assert.equal(layout.overlap, false);
      assert.ok(layout.left >= inset && layout.right <= width - inset);
      assert.ok(layout.tapWidth >= 36 && layout.tapHeight >= 44);
      assert.equal(await page.inputValue('#mobile-class-select'), '1');
      return layout;
    }
    assert.equal((await measure(280, 560, 3.5)).columns, 2);
    const normal = await measure(360, 800, 1);
    for (const dpr of [2, 2.625, 3, 4]) {
      assert.deepEqual(await measure(360, 800, dpr), { ...normal, dpr });
    }
    const landscape = await measure(812, 375, 3, 44);
    assert.equal(landscape.columns, 4);
    assert.ok(landscape.top < 120);
    await page.tap('#btn-classes');
    await page.waitForSelector('.sidebar.open');
    await measure(390, 844, 3);
    await page.tap('#btn-class-close');

    // 检查实际点按位置，避免元素虽在屏幕内却被滚动容器或吸顶导航盖住。
    async function assertReachable(selector) {
      const reachable = await page.locator(selector).first().evaluate(el => {
        const rect = el.getBoundingClientRect();
        return [rect.top + 2, rect.bottom - 2].every(y =>
          el.contains(document.elementFromPoint(rect.left + rect.width / 2, y)));
      });
      assert.ok(reachable, selector + ' 应完整可点');
    }
    await measure(720, 700, 2);
    await page.locator('.more-score').first().tap();
    await assertReachable('.card-more-pop:not(.hidden) .qbtn');
    await page.locator('.more-score').first().tap();
    for (const size of [[320, 568, 2], [568, 320, 2], [812, 375, 3, 44, 0, 21], [390, 844, 3, 0, 47, 34]]) {
      await measure(...size);
      await page.tap('#btn-roster');
      await page.locator('.stu-more').first().tap();
      await assertReachable('.sm-save');
      await assertReachable('.sm-group');
      await assertReachable('.sm-del');
      await page.tap('#roster-import-btn');
      await assertReachable('#ri-foot [data-rigo="next"]');
      await page.tap('#ri-foot [data-rigo="next"]');
      await assertReachable('#ri-foot [data-rigo="back"]');
      await page.tap('#ri-close-btn');
      assert.equal(await page.locator('#roster-import').isVisible(), false);
      assert.equal(await page.locator('#roster-body').isVisible(), true);
      await page.tap('#roster-close');
    }
    await measure(390, 844, 3);
    await page.tap('#btn-conduct');
    await page.waitForSelector('#conduct-mobile-nav');
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), 390);
    assert.equal(await selection(page, '#conduct-title'), 'none');

    // 外接鼠标时 App 仍应防误选，普通桌面浏览器保留选词。
    const desktop = await browser.newPage();
    await desktop.goto(url);
    assert.notEqual(await selection(desktop, '.brand'), 'none');
    await desktop.evaluate(() => document.documentElement.classList.add('jiafen-app-shell'));
    assert.equal(await selection(desktop, '.brand'), 'none');
    assert.equal(await selection(desktop, '#login-name'), 'text');
  } finally {
    await browser?.close();
    server.kill();
  }
});
