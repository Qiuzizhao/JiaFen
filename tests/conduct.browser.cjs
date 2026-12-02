const { test } = require('node:test');
const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { mkdtemp, rm } = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright');

test('选班、姓名和拼音搜索、学生及全班惩罚、记录隔离', async () => {
  const port = process.env.CONDUCT_TEST_PORT || '5057';
  const url = `http://127.0.0.1:${port}`;
  const directory = await mkdtemp(path.join(os.tmpdir(), 'jiafen-conduct-ui-'));
  const server = spawn(process.env.TEST_PYTHON || 'python3', [path.join(__dirname, '../application/app.py')], {
    env: {
      ...process.env, PORT: port, JIAFEN_DB_PATH: path.join(directory, 'test.db'),
      FIRST_USER: 'teacher', ADMIN_PASSWORD: 'test-password', TZ: 'Asia/Shanghai',
    },
    stdio: 'pipe',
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
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(8000);
    const errors = [];
    page.on('pageerror', error => errors.push(error.message));
    page.on('dialog', dialog => dialog.accept());
    const login = await page.request.post(`${url}/api/login`, { data: { username: 'teacher', password: 'test-password' } });
    assert.equal(login.status(), 200);
    async function post(route, data) {
      const response = await page.request.post(url + route, { data });
      assert.equal(response.status(), 200, await response.text());
      return response.json();
    }
    const cls = await post('/api/classes', { name: '一班' });
    const grp = await post(`/api/classes/${cls.id}/groups`, { name: '第一组' });
    await post(`/api/classes/${cls.id}/students`, { name: '林小雨', group_id: grp.id });
    await post(`/api/classes/${cls.id}/students`, { name: '曾乐' });
    const other = await post('/api/classes', { name: '二班' });
    await post(`/api/classes/${other.id}/students`, { name: '李晓雨' });
    for (let i = 3; i <= 8; i++) await post('/api/classes', { name: `演示班级 ${i}` });
    for (let i = 1; i <= 36; i++) {
      await post(`/api/classes/${cls.id}/students`, { name: `演示同学 ${i}` });
    }
    await post('/api/score', { group_id: grp.id, delta: 7 });
    for (let i = 1; i <= 8; i++) {
      const template = await page.request.post(url + '/api/conduct/templates/reasons', {
        data: { name: `手机滚动验证原因 ${i}` },
      });
      assert.equal(template.status(), 201);
    }
    await page.goto(url);
    await page.waitForFunction(() => sessionVerified && dataReady);
    await page.getByRole('button', { name: '惩罚', exact: true }).click();
    await page.getByRole('heading', { name: '惩罚', exact: true }).waitFor();
    const assign = page.locator('#conduct-assign');
    const list = page.locator('#conduct-record-list');
    const roster = page.locator('#conduct-student-list');
    const search = page.getByRole('searchbox', { name: '搜索学生' });
    const firstStudent = roster.getByRole('button', { name: /林小雨/ });
    await firstStudent.waitFor();
    for (const query of ['小雨', 'LIN XIAO YU', 'lxy', '林xy', "lín-xiǎo'yǔ"]) {
      await search.fill(query);
      assert.equal(await roster.getByRole('button').count(), 1);
      await firstStudent.waitFor();
    }
    await search.fill('zengyue');
    await roster.getByRole('button', { name: '曾乐' }).waitFor();
    await search.fill('does-not-exist');
    await roster.getByText('没有找到匹配的学生。').waitFor();
    await search.fill('');
    const manager = page.locator('#conduct-template-panel');
    const templateForm = page.locator('#conduct-template-form');
    await page.click('#conduct-template-open');
    await manager.waitFor();
    await templateForm.locator('[name=name]').fill('课后反思');
    await templateForm.getByRole('button', { name: '新增模板' }).click();
    const templateList = manager.locator('#conduct-template-list');
    await templateList.getByText('课后反思').waitFor();
    await manager.getByRole('button', { name: '班级惩罚模板' }).click();
    assert.equal(await templateList.getByText('课后反思').count(), 0);
    await templateForm.locator('[name=name]').fill('全班补做课堂任务');
    await templateForm.getByRole('button', { name: '新增模板' }).click();
    await templateList.getByText('全班补做课堂任务').waitFor();
    await manager.getByRole('button', { name: '学生惩罚模板' }).click();
    assert.equal(await templateList.getByText('全班补做课堂任务').count(), 0);
    await manager.getByRole('button', { name: '原因模板' }).click();
    await templateForm.locator('[name=name]').fill('违反课堂纪律');
    await templateForm.getByRole('button', { name: '新增模板' }).click();
    await manager.locator('#conduct-template-list').getByText('违反课堂纪律').waitFor();
    await page.click('#conduct-template-close');
    await search.fill('lxy');
    await search.press('Enter');
    await page.locator('#conduct-assignment-target').getByText('一班 · 林小雨').waitFor();
    assert.equal(await assign.locator('select').count(), 0);
    const measures = assign.getByRole('group', { name: '惩罚措施' });
    assert.equal(await measures.getByText('全班补做课堂任务').count(), 0);
    const reasons = assign.getByRole('group', { name: '原因' });
    const submit = assign.getByRole('button', { name: '保存记录' });
    assert.equal(await submit.isDisabled(), true);
    await measures.getByText('课后反思', { exact: true }).click();
    const customReason = reasons.getByRole('radio', { name: '自定义' });
    await customReason.focus();
    await customReason.press('Space');
    assert.equal(await customReason.isChecked(), true);
    const reasonEditor = reasons.getByRole('textbox', { name: '自定义原因' });
    await reasonEditor.fill('  ');
    assert.equal(await submit.isDisabled(), true);
    await reasonEditor.fill('自定义原因测试');
    assert.equal(await submit.isEnabled(), true);
    await reasons.getByText('违反课堂纪律', { exact: true }).click();
    assert.equal(await reasons.getByRole('radio', { name: '违反课堂纪律' }).isChecked(), true);
    assert.equal(await assign.locator('[name=content]').isVisible(), false);
    assert.equal(await assign.locator('[name=reason]').isVisible(), false);
    await page.click('#conduct-submit');
    await page.getByText('已保存 1 条记录。').waitFor();
    await list.getByText('课后反思').waitFor();
    assert.equal(await assign.isVisible(), false);
    await search.fill('');
    await page.click('#conduct-batch');
    await firstStudent.click();
    await roster.getByRole('button', { name: '曾乐' }).click();
    await page.getByRole('button', { name: '为 2 人记录' }).click();
    await page.getByRole('button', { name: '保存 2 条记录' }).click();
    await page.getByText('已保存 2 条记录。').waitFor();
    await list.locator('li').nth(2).waitFor();

    await page.locator('#conduct-classes').getByRole('button', { name: '二班' }).click();
    await roster.getByRole('button', { name: '李晓雨' }).waitFor();
    assert.equal(await firstStudent.count(), 0);
    await list.getByText('暂无符合条件的记录。').waitFor();
    await page.getByRole('button', { name: '班级惩罚' }).click();
    await page.locator('#conduct-assignment-target').getByText('二班 · 全班').waitFor();
    await page.setViewportSize({ width: 320, height: 420 });
    const assignmentDialog = page.locator('#conduct-assignment-panel');
    const assignmentBox = await assignmentDialog.boundingBox();
    assert.ok(assignmentBox.x >= 0 && assignmentBox.x + assignmentBox.width <= 320);
    assert.ok(assignmentBox.y >= 0 && assignmentBox.y + assignmentBox.height <= 420);
    const choiceBody = assignmentDialog.locator('.conduct-assignment-body');
    assert.equal(await choiceBody.evaluate(node => node.scrollHeight > node.clientHeight), true);
    const saveBoxBeforeScroll = await submit.boundingBox();
    await choiceBody.evaluate(node => { node.scrollTop = node.scrollHeight; });
    assert.equal(await choiceBody.evaluate(node => node.scrollTop > 0), true);
    const saveBoxAfterScroll = await submit.boundingBox();
    assert.equal(saveBoxAfterScroll.y, saveBoxBeforeScroll.y);
    assert.ok(saveBoxAfterScroll.y + saveBoxAfterScroll.height <= 420);
    assert.equal(await reasons.getByRole('radio', { name: '违反课堂纪律' }).isChecked(), true);
    assert.equal(await measures.getByText('课后反思').count(), 0);
    await measures.getByText('全班补做课堂任务', { exact: true }).click();
    await page.click('#conduct-submit');
    await assignmentDialog.waitFor({ state: 'hidden' });
    await page.setViewportSize({ width: 390, height: 780 });
    const mobileNav = page.locator('#conduct-mobile-nav');
    const recordsTab = mobileNav.getByRole('button', { name: '本班记录' });
    const studentsTab = mobileNav.getByRole('button', { name: '学生名单' });
    assert.equal(await studentsTab.getAttribute('aria-pressed'), 'true');
    assert.equal(await list.isVisible(), false);
    await recordsTab.click();
    await list.getByRole('button', { name: '全班的惩罚详情' }).waitFor();
    assert.equal(await roster.isVisible(), false);
    const classes = page.locator('#conduct-classes');
    assert.ok(await classes.evaluate(node => node.scrollWidth > node.clientWidth));
    const lastClass = classes.getByRole('button', { name: '演示班级 8' });
    await lastClass.click();
    await list.getByText('暂无符合条件的记录。').waitFor();
    const chip = await lastClass.boundingBox();
    const rail = await classes.boundingBox();
    assert.ok(chip.x >= rail.x && chip.x + chip.width <= rail.x + rail.width + 1);
    await classes.getByRole('button', { name: '二班' }).click();
    await list.getByRole('button', { name: '全班的惩罚详情' }).waitFor();
    await studentsTab.click();
    await roster.getByRole('button', { name: '李晓雨' }).waitFor();
    assert.equal(await list.isVisible(), false);
    await page.setViewportSize({ width: 1280, height: 900 });
    assert.equal(await mobileNav.isVisible(), false);
    await list.getByRole('button', { name: '全班的惩罚详情' }).waitFor();
    assert.equal(await list.locator('li').count(), 1);
    await page.locator('#conduct-classes').getByRole('button', { name: '一班' }).click();
    await firstStudent.waitFor();
    await list.locator('li').nth(2).waitFor();
    assert.equal(await list.getByRole('button', { name: '全班的惩罚详情' }).count(), 0);

    const statusFilter = page.locator('#conduct-status-filter');
    assert.deepEqual(await statusFilter.locator('option').allTextContents(), ['全部状态', '未执行', '已执行']);
    await statusFilter.selectOption('unexecuted');
    const dialog = page.locator('#conduct-detail');
    const zeng = list.getByRole('button', { name: '曾乐的惩罚详情' });
    await list.getByRole('button', { name: '曾乐：未执行，标为已执行' }).click();
    await zeng.waitFor({ state: 'hidden' });
    assert.equal(await dialog.isVisible(), false);
    await statusFilter.selectOption('executed');
    const executed = list.getByRole('button', { name: '曾乐：已执行，标为未执行' });
    await executed.waitFor();
    await statusFilter.selectOption('');
    await executed.click();
    await list.getByRole('button', { name: '曾乐：未执行，标为已执行' }).waitFor();
    assert.equal(await list.locator('li').count(), 3);
    await statusFilter.selectOption('unexecuted');
    await zeng.click();
    assert.equal(await dialog.locator('[name=notes]').isVisible(), false);
    await dialog.getByRole('button', { name: '标为已执行' }).click();
    await dialog.getByRole('button', { name: '标为未执行' }).waitFor();
    await dialog.getByRole('button', { name: '标为未执行' }).click();
    await dialog.getByRole('button', { name: '标为已执行' }).waitFor();
    await dialog.getByRole('button', { name: '标为已执行' }).click();
    await dialog.getByRole('button', { name: '标为未执行' }).waitFor();
    await dialog.getByText('已执行', { exact: true }).waitFor();
    await dialog.getByText('操作历史', { exact: true }).click();
    await dialog.locator('#conduct-audit').getByText('未执行 → 已执行', { exact: false }).first().waitFor();
    await page.click('#conduct-detail-close');
    await list.locator('li').nth(2).waitFor({ state: 'hidden' });

    await statusFilter.selectOption('executed');
    await list.getByRole('button', { name: '曾乐的惩罚详情' }).click();
    await dialog.getByText('编辑记录', { exact: true }).click();
    await dialog.locator('[name=notes]').fill('课后确认');
    await dialog.getByRole('button', { name: '保存修改' }).click();
    await dialog.locator('#conduct-detail-meta').getByText('课后确认', { exact: true }).waitFor();
    await dialog.getByText('操作历史', { exact: true }).click();
    await dialog.locator('#conduct-audit').getByText('课后确认', { exact: false }).waitFor();
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 780 });
      const rect = await dialog.boundingBox();
      assert.ok(rect.x >= 0 && rect.x + rect.width <= width);
      assert.equal(await page.evaluate(() => document.documentElement.scrollWidth > innerWidth), false);
    }
    await dialog.getByRole('button', { name: '撤销记录' }).click();
    await dialog.waitFor({ state: 'hidden' });
    await page.getByText('已撤销记录。').waitFor();
    await list.getByRole('button', { name: '曾乐的惩罚详情' }).waitFor({ state: 'hidden' });
    if (process.env.CONDUCT_SCREENSHOT) await page.screenshot({ path: process.env.CONDUCT_SCREENSHOT });
    await page.setViewportSize({ width: 1280, height: 900 });
    await page.click('#btn-projector');
    await page.locator('#projector').waitFor();
    assert.equal(await page.locator('#conduct-page').isVisible(), false);
    assert.equal(await list.getByText('林小雨', { exact: true }).first().isVisible(), false);
    await page.click('#projector-close');
    assert.equal((await (await page.request.get(url + '/api/classes')).json())[0].groups[0].score, 7);
    await page.click('#btn-conduct');
    await page.selectOption('#conduct-status-filter', '');
    await list.getByText('林小雨', { exact: true }).first().waitFor();
    await page.click('#btn-conduct');
    await page.locator('#layout').waitFor();
    await page.click('#btn-conduct');
    await list.getByText('林小雨', { exact: true }).first().waitFor();
    await page.setViewportSize({ width: 390, height: 700 });
    await page.click('#conduct-batch');
    await firstStudent.click();
    await page.evaluate(() => window.scrollTo(0, 400));
    const batchAction = await page.locator('#conduct-save-batch').boundingBox();
    assert.ok(batchAction.y >= 0 && batchAction.y + batchAction.height <= 700);
    const navBox = await mobileNav.boundingBox();
    assert.ok(navBox.y >= 0 && navBox.y + navBox.height <= 700);
    await recordsTab.click();
    await list.getByText('林小雨', { exact: true }).first().waitFor();
    assert.equal(await roster.isVisible(), false);
    await page.setViewportSize({ width: 1280, height: 900 });
    if (await page.locator('#btn-menu-logout').count()) {
      await page.click('#btn-backup');
      await page.click('#btn-menu-logout');
    } else {
      await page.click('#btn-account');
      await page.click('#btn-logout');
    }
    await page.locator('#login').waitFor();
    assert.equal(await list.locator('li').count(), 0);
    assert.equal(await dialog.locator('#conduct-audit li').count(), 0);
    assert.deepEqual(errors, []);
    const touchPage = await browser.newPage({ viewport: { width: 390, height: 700 }, hasTouch: true, isMobile: true });
    touchPage.setDefaultTimeout(8000);
    const touchLogin = await touchPage.request.post(`${url}/api/login`, {
      data: { username: 'teacher', password: 'test-password' },
    });
    assert.equal(touchLogin.status(), 200);
    await touchPage.goto(url);
    await touchPage.waitForFunction(() => sessionVerified && dataReady);
    await touchPage.locator('#btn-conduct').tap();
    const touchStudent = touchPage.locator('#conduct-student-list').getByRole('button', { name: /林小雨/ });
    await touchStudent.waitFor();
    const touchDialog = touchPage.locator('#conduct-assignment-panel');
    const touch = await touchPage.context().newCDPSession(touchPage);

    async function swipeFromStudent() {
      await touchPage.evaluate(() => window.scrollTo(0, 0));
      const card = await touchStudent.boundingBox();
      const x = Math.round(card.x + card.width / 2);
      const y = Math.round(card.y + card.height / 2);
      await touch.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x, y }] });
      for (let distance = 15; distance <= 165; distance += 15) {
        await touch.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: [{ x, y: y - distance }] });
      }
      await touch.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
      await touchPage.waitForFunction(() => window.scrollY > 0);
      // Reproduce the compatibility click some touch browsers deliver after a swipe.
      await touchStudent.dispatchEvent('click', { detail: 1 });
    }

    await swipeFromStudent();
    assert.equal(await touchDialog.isVisible(), false);
    await touchStudent.press('Enter');
    await touchDialog.waitFor();
    await touchPage.locator('#conduct-assignment-cancel').tap();
    await touchPage.evaluate(() => window.scrollTo(0, 0));
    await touchStudent.tap();
    await touchDialog.waitFor();
    await touchPage.locator('#conduct-assignment-cancel').tap();
    await touchPage.locator('#conduct-batch').tap();
    await swipeFromStudent();
    assert.equal(await touchStudent.getAttribute('aria-pressed'), 'false');
    const pointer = { pointerType: 'touch', pointerId: 17, isPrimary: true, clientX: 100, clientY: 450 };
    await touchStudent.dispatchEvent('pointerdown', pointer);
    await touchStudent.dispatchEvent('pointermove', { ...pointer, clientX: 125 });
    await touchStudent.dispatchEvent('pointerup', pointer);
    await touchStudent.dispatchEvent('click', { detail: 1 });
    assert.equal(await touchStudent.getAttribute('aria-pressed'), 'false');
    await touchPage.evaluate(() => window.scrollTo(0, 0));
    await touchStudent.tap();
    assert.equal(await touchStudent.getAttribute('aria-pressed'), 'true');

  } finally {
    await browser?.close();
    const exited = new Promise(resolve => server.once('exit', resolve));
    if (server.exitCode === null && server.signalCode === null && server.kill()) await exited;
    await rm(directory, { recursive: true, force: true });
  }
});
