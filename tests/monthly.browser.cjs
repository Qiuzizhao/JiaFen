const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');
const pause = ms => new Promise(r => setTimeout(r, ms));

test('三个范围切换、指定历史月、真实双页面SSE同步及北京时间月初切换', async () => {
  const port = 5039, url = 'http://127.0.0.1:' + port;
  const server = spawn(process.env.TEST_PYTHON || 'python3', [path.join(__dirname, 'monthly_server.py')], { env: { ...process.env, MONTHLY_TEST_PORT: String(port) }, stdio: 'pipe' });
  let stderr = ''; server.stderr.on('data', d => stderr += d);
  let browser;
  try {
    let ready = false;
    for (let i = 0; i < 80; i++) {
      try { if ((await fetch(url)).ok) { ready = true; break; } } catch {}
      await pause(100);
    }
    assert.ok(ready, stderr);
    browser = await chromium.launch({ headless: true, ...(process.env.CHROME_PATH ? { executablePath: process.env.CHROME_PATH } : {}) });
    const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
    const p = await context.newPage(), q = await context.newPage();
    const errors = [];
    for (const page of [p, q]) {
      page.on('pageerror', e => errors.push(e.message));
      // Leave room for slow/parallel browser runs before the deliberate month rollover.
      await page.clock.install({ time: new Date('2026-11-30T23:58:00+08:00') });
      await page.addInitScript(() => { localStorage.setItem('jiafen.voiceOn', '0'); localStorage.setItem('jiafen.currentClassId', '1'); });
      await page.goto(url);
      await page.waitForFunction(() => document.querySelector('#leaderboard .lb-score'));
    }
    const scores = page => page.locator('#leaderboard .lb-score').allTextContents();
    async function controlsLayout() {
      const boxes = await Promise.all(['#lb-current-btn','#lb-history-btn','#lb-total-btn','#lb-average-btn','#lb-class-btn','#lb-school-btn','#lb-classes-btn','#lb-month','.leaderboard-heading > span'].map(selector => p.locator(selector).boundingBox()));
      assert.ok(boxes.every(Boolean));
      assert.ok(boxes.slice(0,4).every(box => Math.abs(box.y-boxes[0].y)<1));
      assert.ok(boxes.slice(4,7).every(box => Math.abs(box.y-boxes[4].y)<1));
      assert.ok(boxes[4].y >= boxes[0].y+boxes[0].height);
      assert.ok(boxes[7].x > boxes[8].x+boxes[8].width);
      assert.ok(Math.abs(boxes[7].y+boxes[7].height/2-boxes[8].y-boxes[8].height/2)<1);
    }
    await controlsLayout();
    assert.deepEqual(await scores(p), ['+3分', '-1分']);
    await p.click('#lb-school-btn');
    assert.deepEqual(await scores(p), ['+4分', '+3分', '-1分']);
    await p.click('#lb-classes-btn');
    assert.deepEqual(await scores(p), ['+4分', '+2分']);
    await p.click('#lb-history-btn');
    assert.deepEqual(await scores(p), ['+14分', '+4分']);
    assert.equal(await p.locator('#lb-month').isVisible(), true);
    assert.equal(await p.locator('#lb-month').isDisabled(), true);
    await controlsLayout();
    await p.locator('#lb-month').evaluate(el => { el.value='2026-09'; el.dispatchEvent(new Event('change',{bubbles:true})); });
    assert.deepEqual(await scores(p), ['+14分', '+4分']);
    assert.equal(await p.locator('#lb-history-btn').getAttribute('aria-pressed'), 'true');
    await p.click('#lb-current-btn');
    assert.equal(await p.locator('#lb-month').isDisabled(), false);
    await p.fill('#lb-month', '2026-10'); await p.dispatchEvent('#lb-month', 'change');
    await p.waitForFunction(() => document.querySelector('#lb-period-label').textContent.includes('10月') && document.querySelector('#leaderboard .lb-score')?.textContent === '+7分');
    await q.click('#lb-school-btn');
    const scoreResponse = await p.request.post(url + '/api/score', { data: { group_id: 1, delta: 2 } });
    assert.equal(scoreResponse.status(), 200);
    // Real EventSource on the second page must trigger a monthly refresh.
    await q.clock.runFor(300);
    await q.waitForFunction(() => document.querySelector('#leaderboard .lb-score')?.textContent === '+5分');
    await p.click('#lb-current-btn');
    await p.waitForFunction(() => document.querySelector('#leaderboard .lb-score')?.textContent === '+4分');
    // Fix second page to November; it must not follow the new month.
    await q.fill('#lb-month', '2026-11'); await q.dispatchEvent('#lb-month', 'change');
    await q.clock.runFor(200);
    await p.request.post(url + '/__test_clock', { data: { time: '2026-12-01T00:00:10+08:00' } });
    await p.clock.fastForward(140000);
    await p.waitForFunction(() => document.querySelector('#lb-period-label').textContent.includes('12月') && document.querySelector('#leaderboard .lb-score')?.textContent === '0分');
    await q.clock.fastForward(140000);
    await q.waitForFunction(() => document.querySelector('#leaderboard .lb-score')?.textContent === '+5分');
    assert.match(await q.locator('#lb-period-label').textContent(), /11月/);
    // Hold an older class snapshot until the December score is visible via SSE.
    // Releasing it must not roll back the cards or the history leaderboard.
    await p.waitForFunction(() => !refreshing && !refreshQueued && sseConnected);
    const snapshot = await p.request.get(url + '/api/classes');
    assert.equal(snapshot.status(), 200);
    let release;
    const delayed = new Promise(resolve => { release = resolve; });
    await p.route('**/api/classes', async route => {
      await delayed;
      await route.fulfill({ response: snapshot });
    }, { times: 1 });
    try {
      const captured = p.waitForRequest('**/api/classes');
      await p.evaluate(() => { void refresh(); });
      await captured;
      const result = await p.request.post(url + '/api/score', { data: { group_id: 1, delta: 1 } });
      assert.equal(result.status(), 200);
      await p.waitForFunction(() => findGroup(1).score === 18);
    } finally {
      release();
    }
    await p.waitForFunction(() => !refreshing && !refreshQueued);
    assert.equal(await p.locator('.group-card[data-gid="1"] .gscore').textContent(), '18');
    await p.clock.runFor(300); await q.clock.runFor(300);
    await p.waitForFunction(() => document.querySelector('#leaderboard .lb-score')?.textContent === '+1分');
    assert.equal((await scores(q))[0], '+5分');
    await p.click('#lb-history-btn');
    assert.equal((await scores(p))[0], '+17分'); // A: (5+7+3+2+1)-1
    // Mobile layout does not overflow horizontally.
    assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    for (const width of [320, 1440]) {
      await p.setViewportSize({ width, height: 900 });
      assert.equal(await p.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
      await controlsLayout();
    }

    const createStudent = async (classId, name, groupId) => {
      const response = await p.request.post(url + `/api/classes/${classId}/students`, { data: { name, group_id: groupId } });
      assert.equal(response.status(), 200);
      return (await response.json()).id;
    };
    const student = await createStudent(1, '学生甲', 1);
    const peer = await createStudent(1, '学生乙', 1);
    await createStudent(1, '未分组学生', null);
    const other = await createStudent(2, '学生甲', 3);
    const studentScore = async (id, group, delta) => {
      const response = await p.request.post(url + '/api/score', { data: { student_id: id, group_id: group, delta } });
      assert.equal(response.status(), 200);
      return (await response.json()).transaction_id;
    };
    await studentScore(student, 1, 2);
    await studentScore(peer, 1, 2);
    const deduction = await studentScore(other, 3, -1);
    await p.click('#lb-personal-btn');
    await p.waitForFunction(() => document.querySelectorAll('#leaderboard .lb-score').length === 3 && document.querySelector('#leaderboard .lb-score').textContent === '+2分');
    assert.equal(await p.locator('#lb-average-btn').isVisible(), false);
    assert.equal(await p.locator('#lb-classes-btn').isVisible(), false);
    assert.deepEqual(await p.locator('#leaderboard .rank').allTextContents(), ['🥇', '🥇', '🥉']);
    assert.deepEqual(await scores(p), ['+2分', '+2分', '0分']);

    await q.click('#lb-personal-btn');
    await q.click('#lb-school-btn');
    await q.waitForFunction(() => document.querySelectorAll('#leaderboard .lb-score').length === 4);
    assert.deepEqual(await scores(q), ['0分', '0分', '0分', '0分']); // November is still selected.
    await q.click('#lb-current-btn');
    await q.waitForFunction(() => [...document.querySelectorAll('#leaderboard .lb-score')].some(e => e.textContent === '-1分'));
    assert.deepEqual(await q.locator('#leaderboard .lb-name').allTextContents(), ['学生甲 · A班 · 第1组', '学生乙 · A班 · 第1组', '未分组学生 · A班 · 未分组', '学生甲 · B班 · 第3组']);
    assert.deepEqual(await q.locator('#leaderboard .rank').allTextContents(), ['🥇', '🥇', '🥉', '4']);

    const undo = await p.request.post(url + `/api/transactions/${deduction}/undo`);
    assert.equal(undo.status(), 200);
    await q.waitForFunction(() => ![...document.querySelectorAll('#leaderboard .lb-score')].some(e => e.textContent === '-1分'));
    assert.deepEqual(await scores(q), ['+2分', '+2分', '0分', '0分']);
    await q.setViewportSize({ width: 320, height: 844 });
    assert.equal(await q.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    await p.locator('.group-card[data-gid="1"] .group-students-open').click();
    await p.getByRole('button', { name: '学生甲加1分', exact: true }).click();
    const firstPersonalScore = () => document.querySelector('#leaderboard .lb-score')?.textContent === '+3分';
    await p.waitForFunction(firstPersonalScore);
    await q.waitForFunction(firstPersonalScore);
    await p.keyboard.press('Escape');
    await p.click('#lb-groups-btn');
    assert.equal(await p.locator('#lb-classes-btn').getAttribute('aria-pressed'), 'true');
    assert.equal(await p.locator('#lb-average-btn').isVisible(), true);
    assert.deepEqual(errors, []);
  } finally {
    if (browser) await browser.close();
    server.kill('SIGTERM');
  }
});
