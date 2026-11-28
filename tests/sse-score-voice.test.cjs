const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../application/static/app.js'), 'utf8');
const connect = source.slice(source.indexOf('function openSSE() {'), source.indexOf('function startSseWatchdog()'));
const remote = source.slice(source.indexOf('function announceRemoteScore(data) {'), source.indexOf('async function bootstrap()'));
const voice = source.slice(source.indexOf('const VOICE_KEY ='), source.indexOf('// ---------------- 小组组员积分'));

function desktop() {
  const listeners = {};
  const calls = [];
  const urls = [];
  const context = {
    es: null, sseCursor: '', lastSeq: 100, lastSseAt: 0, sseConnected: true,
    CLIENT_ID: 'desktop', state: { rewardOpen: false, classes: [{ id: 1, name: '班级' }] },
    Date, Set,
    EventSource: class {
      constructor(url) { urls.push(url); }
      addEventListener(name, fn) { listeners[name] = fn; }
      close() {}
    },
    renderSyncStatus() {},
    scheduleStartupSnapshot() {},
    refresh() { calls.push(['refresh']); },
    refreshRewards() {},
    setGroupScore(id, score) { calls.push(['score', id, score]); },
    setGroupScores(scores) { calls.push(['scores', scores]); },
    setPersonalScore(id, score) { calls.push(['student', id, score]); },
    findGroup() { return { name: '第一组' }; },
    findClassOfGroup() { return { name: '班级' }; },
    announceScore(label, delta) { calls.push(['voice', label, delta]); },
    prependHistoryLocal() {}, localStamp() { return 'now'; },
  };
  vm.createContext(context);
  vm.runInContext(connect + '\n' + remote + '\nopenSSE();', context);
  const send = (data, type = 'update', lastEventId = '') => listeners[type]({ data: JSON.stringify(data), lastEventId });
  const score = (seq, extra = {}) => send({ kind: 'score', seq, time: 'today', client: 'phone', group_id: 1, class_id: 1, score: 11, delta: 1, ...extra });
  return { context, calls, send, score, urls };
}

test('正常与跳号的手机加分都播报；跳号后核对数据', () => {
  for (const seq of [101, 102]) {
    const d = desktop(); d.score(seq);
    assert.deepEqual(d.calls.slice(0, 2), [['score', 1, 11], ['voice', '第一组', 1]]);
    assert.equal(d.calls.filter(x => x[0] === 'refresh').length, seq === 102 ? 1 : 0);
  }
});

test('个人记分用事件中的小组名和学生名播报，即使本机名单还未加载', () => {
  const d = desktop();
  d.context.findGroup = () => null;
  d.score(101, { group_name: '第一组', student_name: '学生甲', student_id: 7, student_score: 1 });
  d.score(102, { group_name: '第一组', student_name: '学生甲', student_id: 7, student_score: 0, delta: -1 });
  assert.deepEqual(d.calls.filter(call => call[0] === 'voice'), [
    ['voice', '第一组学生甲', 1],
    ['voice', '第一组学生甲', -1],
  ]);
});

test('全班扣分跳号仍播报一次，再核对', () => {
  const d = desktop();
  d.send({ kind: 'class_score', seq: 105, time: 'today', client: 'phone', class_id: 1, delta: -2, scores: [{ id: 1, score: 8 }] });
  assert.deepEqual(d.calls.map(x => x[0]), ['scores', 'voice', 'refresh']);
  assert.deepEqual(d.calls[1], ['voice', '全班', -2]);
});

test('重复事件不重复加分播报，下一次不同事件仍播报', () => {
  const d = desktop(); d.score(102); d.score(102); d.score(103, { score: 12 });
  assert.equal(d.calls.filter(x => x[0] === 'voice').length, 2);
  assert.equal(d.calls.filter(x => x[0] === 'score').length, 2);
});

test('服务重启序号回落或复用，仍播报新的操作', () => {
  const d = desktop(); d.score(101); d.score(1, { time: 'restart' }); d.score(101, { time: 'later' });
  assert.equal(d.calls.filter(x => x[0] === 'voice').length, 3);
  assert.equal(d.calls.filter(x => x[0] === 'refresh').length, 2);
});

test('本机操作的回推不重复播报；收到更新恢复连接状态', () => {
  const d = desktop(); d.context.sseConnected = false;
  d.score(102, { client: 'desktop' });
  assert.equal(d.calls.filter(x => x[0] === 'voice').length, 0);
  assert.equal(d.context.sseConnected, true);
  assert.equal(d.calls.filter(x => x[0] === 'refresh').length, 1);
});

test('重连携带最后收到的事件编号，只补播其他设备的新记分', () => {
  const d = desktop();
  d.send({ seq: 100 }, 'connected', 'epoch:100');
  d.calls.length = 0;
  vm.runInContext('openSSE()', d.context);
  assert.deepEqual(d.urls, ['/api/events', '/api/events?after=epoch%3A100']);
  const student = { kind: 'score', client: 'phone', group_name: '第一组', student_name: '学生甲', delta: 1 };
  d.send(student, 'score_replay', 'epoch:101');
  d.send(student, 'score_replay', 'epoch:101');
  d.send({ ...student, client: 'desktop' }, 'score_replay', 'epoch:102');
  d.send({ kind: 'class_score', client: 'phone', delta: -1 }, 'score_replay', 'epoch:103');
  d.send({ seq: 103 }, 'connected', 'epoch:103');
  assert.deepEqual(d.calls, [['voice', '第一组学生甲', 1], ['voice', '全班', -1], ['refresh']]);
});

function browserVoice({ activated = true } = {}) {
  const utterances = [];
  const timers = new Map();
  const controls = { classList: { toggle() {} } };
  let timerId = 0;
  let cancellations = 0;
  const context = vm.createContext({
    localStorage: { getItem() { return null; }, setItem() {} },
    navigator: { userActivation: { hasBeenActive: activated } },
    speechSynthesis: {
      getVoices: () => [{ name: 'Tingting', lang: 'zh-CN' }],
      speak: (utterance) => utterances.push(utterance),
      cancel: () => { cancellations++; },
    },
    SpeechSynthesisUtterance: class { constructor(text) { this.text = text; } },
    setTimeout(fn) { timers.set(++timerId, fn); return timerId; },
    clearTimeout(id) { timers.delete(id); },
    $: () => controls,
  });
  vm.runInContext(voice, context);
  return {
    utterances,
    controls,
    speak: (text) => context.speak(text),
    toggle: () => context.toggleVoice(),
    timeout: () => timers.values().next().value(),
    cancellations: () => cancellations,
  };
}

test('浏览器需要点击启用时暂存播报，启用后按顺序播放', () => {
  const b = browserVoice({ activated: false });
  b.speak('第一组学生甲加一分');
  b.speak('第二组加一分');
  assert.equal(b.utterances.length, 0);
  b.toggle();
  assert.equal(b.utterances[0].text, '第一组学生甲加一分');
  b.utterances[0].onend();
  assert.equal(b.utterances[1].text, '第二组加一分');
});

test('语音引擎报权限错误时可点击恢复，合成卡住时不会堵住后续播报', () => {
  const b = browserVoice();
  b.speak('第一组学生甲加一分');
  const [blocked] = b.utterances;
  blocked.onerror({ error: 'not-allowed' });
  assert.match(b.controls.textContent, /启用播报/);
  b.speak('第二组加一分');
  b.toggle();
  const hung = b.utterances[1];
  b.timeout();
  assert.equal(b.cancellations(), 1);
  assert.equal(b.utterances[2].text, hung.text);
  assert.equal(b.utterances[2].voice, undefined);
  hung.onend();
  assert.equal(b.utterances.length, 3);
  b.utterances[2].onstart();
  b.timeout();
  assert.equal(b.utterances[3].text, '第二组加一分');
});
