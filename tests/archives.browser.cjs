const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

test('归档按月查看个人榜、课均和历史小组榜', async () => {
  const port = process.env.ARCHIVE_TEST_PORT || '5066';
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
    const page = await browser.newPage({ viewport: { width: 1280, height: 850 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    await page.goto(url);
    await page.waitForFunction(() => sessionVerified && dataReady);
    async function post(route, data, status = 200) {
      const result = await page.request.post(url + route, { data });
      assert.equal(result.status(), status, await result.text());
      return result.json();
    }
    await post('/api/archives', { title: '缺少验证班' }, 201);
    const cls = await post('/api/classes', { name: '归档验证班' });
    const group = await post(`/api/classes/${cls.id}/groups`, { name: '验证组' });
    const student = await post(`/api/classes/${cls.id}/students`, { name: '个人榜同学', group_id: group.id });
    await post(`/api/classes/${cls.id}/lessons`, {
      start_at: '2026-11-29 10:00:00', end_at: '2026-11-29 10:45:00',
    }, 201);
    await post('/__test_clock', { time: '2026-11-29T10:10:00+08:00' });
    await post('/api/score', { student_id: student.id, group_id: group.id, delta: 9 });

    await page.click('#btn-archives');
    await page.click('#archives-new');
    await page.fill('#archive-name', '完整榜单');
    assert.equal(await page.locator('#archive-cutoff').isVisible(), false);
    await page.click('#archive-create-save');
    const detail = page.locator('#archives-detail');
    await detail.getByRole('heading', { name: '完整榜单' }).waitFor();
    const names = detail.locator('.lb-name');
    const scores = detail.locator('.lb-score');
    await detail.getByRole('button', { name: '归档验证班', exact: true }).click();
    await detail.getByRole('button', { name: '个人榜' }).click();
    await detail.getByRole('button', { name: '历史' }).click();
    assert.equal(await names.first().textContent(), '个人榜同学 · 验证组');
    assert.equal(await scores.first().textContent(), '+9分');
    assert.equal(await detail.getByRole('button', { name: '课均' }).count(), 0);
    assert.equal(await detail.locator('#archive-rank-month').isDisabled(), true);
    await detail.getByRole('button', { name: '当月' }).click();
    await detail.locator('#archive-rank-month').fill('2026-11');
    await detail.locator('#archive-rank-month').dispatchEvent('change');
    assert.equal(await scores.first().textContent(), '+9分');
    await detail.getByRole('button', { name: '全校' }).click();
    await names.getByText('个人榜同学 · 归档验证班 · 验证组').waitFor();
    await detail.getByRole('button', { name: '小组榜' }).click();
    await detail.getByRole('button', { name: '课均' }).click();
    assert.equal(await scores.first().textContent(), '9.00分/节');
    await detail.getByRole('button', { name: '班级', exact: true }).click();
    assert.equal(await names.first().textContent(), '归档验证班');

    for (const width of [844, 768, 390, 320]) {
      await page.setViewportSize({ width, height: width > 720 ? 390 : 780 });
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
      const header = await page.locator('.topbar').boundingBox();
      assert.ok(header.height <= (width > 720 ? 60 : 100), `${width}px 下导航栏不应额外换行`);
    }
    await page.click('#archives-new');
    await page.fill('#archive-name', '指定时刻');
    await page.check('#archive-select-cutoff');
    await page.click('#archive-create-save');
    await detail.getByRole('heading', { name: '指定时刻' }).waitFor();
    await detail.getByText(/月度、个人和课均依据留存记录恢复/).waitFor();
    await detail.getByRole('button', { name: '个人榜' }).click();
    await detail.getByRole('button', { name: '全校' }).click();
    await names.getByText('个人榜同学 · 归档验证班 · 验证组').waitFor();
    await detail.getByRole('button', { name: '小组榜' }).click();
    await detail.getByRole('button', { name: '历史' }).click();
    await detail.getByRole('button', { name: '总分' }).click();
    await detail.getByRole('button', { name: '全校' }).click();
    await names.getByText('归档验证班 · 验证组').waitFor();
    await detail.getByRole('button', { name: '全班', exact: true }).click();
    const selectedClass = detail.locator('[data-archive-class][aria-pressed="true"]');
    const boardClass = await page.evaluate(() => state.currentClassId);
    assert.notEqual(boardClass, cls.id);
    assert.equal(await selectedClass.textContent(), '归档验证班');
    async function switchArchive(title, expectedClass) {
      await page.locator('#archives-list .archive-tile').filter({ hasText: title }).click();
      await detail.getByRole('heading', { name: title, exact: true }).waitFor();
      assert.equal(await selectedClass.textContent(), expectedClass);
    }
    await switchArchive('完整榜单', '归档验证班');
    await switchArchive('缺少验证班', 'A班');
    await switchArchive('指定时刻', '归档验证班');
    assert.equal(await page.evaluate(() => state.currentClassId), boardClass);

    // 删除前面的班级，让同一个班在新归档里的位置发生变化。
    assert.ok((await page.request.delete(url + '/api/classes/2')).ok());
    await page.click('#archives-new');
    await page.fill('#archive-name', '调整后');
    await page.click('#archive-create-save');
    await detail.getByRole('heading', { name: '调整后' }).waitFor();
    assert.equal(await selectedClass.textContent(), '归档验证班');
    assert.equal(await selectedClass.getAttribute('data-archive-class'), '1');
    await switchArchive('完整榜单', '归档验证班');
    assert.equal(await selectedClass.getAttribute('data-archive-class'), '2');
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server.kill();
  }
});
