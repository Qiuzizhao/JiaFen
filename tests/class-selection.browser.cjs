const { test } = require('node:test');
const assert = require('node:assert/strict');
const { execFileSync, spawn } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

test('同账号登入和重开网页时进入最近选班，正在使用的页面和其他账号各自独立', async () => {
  const port = process.env.CLASS_SELECTION_TEST_PORT || '5059';
  const url = `http://127.0.0.1:${port}`;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jiafen-class-selection-'));
  const dbPath = path.join(directory, 'test.db');
  const credentials = { username: 'teacher', password: 'test-password' };
  const python = process.env.TEST_PYTHON || 'python3';
  const server = spawn(python, [path.join(__dirname, '../application/app.py')], {
    env: {
      ...process.env, PORT: port, JIAFEN_DB_PATH: dbPath,
      FIRST_USER: credentials.username, ADMIN_PASSWORD: credentials.password,
    },
    stdio: 'pipe',
  });
  let browser, stderr = '';
  server.stderr.on('data', data => { stderr += data; });

  async function expectClass(page, id) {
    await page.waitForFunction(id => dataReady && state.currentClassId === id, id);
    assert.equal(await page.locator('#mobile-class-select').inputValue(), id === null ? '' : String(id));
  }

  async function selectClass(page, action) {
    const [response] = await Promise.all([
      page.waitForResponse(response => response.url().endsWith('/api/me/current-class')),
      action(),
    ]);
    assert.equal(response.status(), 200);
  }

  try {
    let ready = false;
    for (let i = 0; i < 100; i++) {
      try { if ((await fetch(url)).ok) { ready = true; break; } } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    assert.ok(ready, stderr);
    execFileSync(python, ['-c', `
import sqlite3, sys
with sqlite3.connect(sys.argv[1]) as db:
    db.execute("INSERT INTO users(username, password_hash) SELECT 'other', password_hash FROM users WHERE username='teacher'")
`, dbPath]);
    browser = await chromium.launch({ headless: true, executablePath: process.env.CHROME_PATH });
    const desktop = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    const mobile = await browser.newPage({ viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true });
    const fresh = await browser.newPage();
    const other = await browser.newContext();
    const errors = [];
    for (const page of [desktop, mobile, fresh]) {
      page.setDefaultTimeout(8000);
      page.on('pageerror', error => errors.push(error.message));
    }

    const login = await desktop.request.post(url + '/api/login', { data: credentials });
    assert.equal(login.status(), 200);
    const { user } = await login.json();
    const classes = {};
    for (const name of ['A班', 'B班', 'C班']) {
      const response = await desktop.request.post(url + '/api/classes', { data: { name } });
      assert.equal(response.status(), 200);
      classes[name] = (await response.json()).id;
    }
    const [a, b, c] = Object.values(classes);
    await desktop.goto(url);
    await expectClass(desktop, null);
    await selectClass(desktop, () => desktop.locator(`.class-item[data-id="${a}"]`).click());
    await expectClass(desktop, a);

    await mobile.goto(url);
    await mobile.locator('#login-name').fill(credentials.username);
    await mobile.locator('#login-pw').fill(credentials.password);
    await mobile.evaluate(({ userId, classId }) => {
      localStorage.setItem(`jiafen.currentClassId.${userId}`, String(classId));
    }, { userId: user.id, classId: c });
    await mobile.locator('#login-btn').click();
    await expectClass(mobile, a);

    assert.equal((await fresh.request.post(url + '/api/login', { data: credentials })).status(), 200);
    await fresh.goto(url);
    await expectClass(fresh, a);
    await selectClass(mobile, () => mobile.locator('#mobile-class-select').selectOption(String(b)));
    await expectClass(mobile, b);
    await expectClass(desktop, a);
    await desktop.reload();
    await expectClass(desktop, b);

    const selectionUrl = url + '/api/me/current-class';
    assert.equal((await other.request.put(selectionUrl, { data: { class_id: b } })).status(), 401);
    assert.equal((await other.request.post(url + '/api/login', {
      data: { username: 'other', password: credentials.password },
    })).status(), 200);
    assert.equal((await other.request.put(selectionUrl, { data: { class_id: b } })).status(), 404);
    assert.equal((await (await other.request.get(url + '/api/me')).json()).current_class_id, null);
    assert.equal((await (await desktop.request.get(url + '/api/me')).json()).current_class_id, b);

    assert.equal((await desktop.request.delete(`${url}/api/classes/${b}`)).status(), 200);
    assert.equal((await (await desktop.request.get(url + '/api/me')).json()).current_class_id, null);
    await desktop.reload();
    await expectClass(desktop, null);

    await desktop.locator('#class-name').fill('新班级');
    await selectClass(desktop, () => desktop.locator('#btn-add-class').click());
    const createdId = (await (await desktop.request.get(url + '/api/me')).json()).current_class_id;
    assert.ok(createdId > c);
    await expectClass(desktop, createdId);
    assert.deepEqual(errors, []);
  } finally {
    await browser?.close();
    server.kill();
    await rm(directory, { recursive: true, force: true });
  }
});
