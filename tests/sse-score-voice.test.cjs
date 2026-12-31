const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

const source = readFileSync(join(__dirname, '../application/static/app.js'), 'utf8');
const connect = source.slice(source.indexOf('function rememberSseEvent(eventId) {'), source.indexOf('function startSseWatchdog()'));
const remote = source.slice(source.indexOf('function announceRemoteScore('), source.indexOf('async function bootstrap('));
const voice = source.slice(source.indexOf('const VOICE_KEY ='), source.indexOf('// ---------------- 小组组员积分'));

function desktop() {
  const listeners = {};
  const calls = [];
  const urls = [];
  let retry;
  const context = {
    es: null, sseCursor: '', lastSeq: 100, lastSseAt: 0, lastSseAttemptAt: 0, sseRetry: null,
    sseConnected: true, handledSseEvents: new Set(), voiceCursor: null,
    CLIENT_ID: 'desktop', state: { authed: true, rewardOpen: false, classes: [{ id: 1, name: '班级' }] },
    Date, Set, URLSearchParams,
    navigator: { onLine: true }, document: { hidden: false, dispatchEvent() {} }, CustomEvent: class {},
    sessionVerified: true, dashboardRevision: 0, dataReady: true, activeScores: 0,
    setTimeout(fn) { retry = fn; return 1; },
    clearTimeout() {},
    EventSource: class {
      constructor(url) { urls.push(url); }
      addEventListener(name, fn) { listeners[name] = fn; }
      close() {}
    },
    renderSyncStatus() {},
    scheduleStartupSnapshot() {},
    saveScoreVoiceState() {},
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
  return { context, calls, send, score, urls, reconnect: () => retry() };
}

test('正常与跳号的手机加分都播报；跳号后核对数据', () => {
  for (const seq of [101, 102]) {
    const d = desktop(); d.score(seq);
    assert.deepEqual(d.calls.slice(0, 2), [['voice', '第一组', 1], ['score', 1, 11]]);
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
  assert.deepEqual(d.calls.map(x => x[0]), ['voice', 'scores', 'refresh']);
  assert.deepEqual(d.calls[0], ['voice', '全班', -2]);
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
  assert.deepEqual(d.urls, ['/api/events?voice_after=latest', '/api/events?voice_after=latest&after=epoch%3A100']);
  const student = { kind: 'score', client: 'phone', group_name: '第一组', student_name: '学生甲', delta: 1 };
  d.send(student, 'score_replay', 'epoch:101');
  d.send(student, 'score_replay', 'epoch:101');
  d.send({ ...student, client: 'desktop' }, 'score_replay', 'epoch:102');
  d.send({ kind: 'class_score', client: 'phone', delta: -1 }, 'score_replay', 'epoch:103');
  d.send({ seq: 103 }, 'connected', 'epoch:103');
  assert.deepEqual(d.calls, [['voice', '第一组学生甲', 1], ['voice', '全班', -1], ['refresh']]);
});

test('出错后用页面确认过的编号重连，已处理的重播事件不重复播报', () => {
  const d = desktop();
  d.send({ seq: 100 }, 'connected', 'epoch:100');
  const score = { kind: 'score', seq: 101, time: 'today', client: 'phone', group_id: 1, score: 11, delta: 1 };
  d.send(score, 'update', 'epoch:101');
  d.context.es.onerror();
  assert.equal(d.context.es, null);
  d.reconnect();
  assert.equal(d.urls.at(-1), '/api/events?voice_after=latest&after=epoch%3A101');
  d.send(score, 'score_replay', 'epoch:101');
  d.send({ ...score, seq: 102 }, 'score_replay', 'epoch:102');
  d.send({ ...score, seq: 103 }, 'update', 'epoch:103');
  assert.equal(d.calls.filter(call => call[0] === 'voice').length, 3);
});

test('记分板渲染失败时也已把加分消息交给播报队列', () => {
  const d = desktop();
  d.context.setGroupScore = () => { throw new Error('test render failure'); };
  assert.throws(() => d.score(101), /test render failure/);
  assert.deepEqual(d.calls, [['voice', '第一组', 1]]);
});

test('实时记分和数据库补播共享游标，同一个记分只播一次', () => {
  const d = desktop();
  d.send({ voice_id: 14 }, 'voice_cursor');
  d.score(101, { voice_id: 15 });
  d.context.es.onerror();
  d.reconnect();
  assert.equal(d.urls.at(-1), '/api/events?voice_after=15');
  d.send({ kind: 'score', voice_id: 15, client: 'phone', delta: 1 }, 'score_voice');
  d.send({ kind: 'class_score', voice_id: 16, client: 'desktop', delta: 1 }, 'score_voice');
  d.send({ kind: 'class_score', voice_id: 17, client: 'phone', delta: -2 }, 'score_voice');
  assert.equal(d.context.voiceCursor, 17);
  assert.deepEqual(d.calls.filter(call => call[0] === 'voice'), [
    ['voice', '第一组', 1], ['voice', '全班', -2],
  ]);
});

function browserVoice({ android = false, activated = true, storage = new Map() } = {}) {
  const utterances = [];
  const timers = new Map();
  const controls = { classList: { toggle() {} } };
  let timerId = 0;
  let cancellations = 0;
  const context = vm.createContext({
    localStorage: { getItem() { return null; }, setItem() {} },
    sessionStorage: { getItem: key => storage.get(key), setItem: (key, value) => storage.set(key, value) },
    state: { user: { id: 1 } },
    voiceCursor: null,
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
  if (android) {
    context.navigator.userAgent = 'Android JiaFenApp/1.0.5 JiaFenAndroid/1';
    context.ReactNativeWebView = { postMessage: msg => utterances.push(JSON.parse(msg)) };
    delete context.speechSynthesis;
    delete context.SpeechSynthesisUtterance;
  }
  vm.runInContext(voice, context);
  return {
    utterances,
    native: (id, event) => context.nativeVoiceEvent(id, event),
    controls,
    speak: (text, id) => {
      if (id) context.voiceCursor = id;
      context.speak(text, id);
      if (id) context.saveScoreVoiceState();
    },
    restore: () => { context.restoreScoreVoiceState(); return context.voiceCursor; },
    toggle: () => context.toggleVoice(),
    timeout: () => {
      const [id, callback] = timers.entries().next().value;
      timers.delete(id);
      callback();
    },
    cancellations: () => cancellations,
  };
}

test('连续收到 30 条时排队播放，刷新后接续尚未开始的记录', () => {
  const storage = new Map();
  const first = browserVoice({ storage });
  for (let id = 1; id <= 30; id++) first.speak('记分 ' + id, id);
  first.utterances[0].onstart();
  first.utterances[0].onend();
  assert.equal(first.utterances[1].text, '记分 2');

  const reloaded = browserVoice({ activated: false, storage });
  assert.equal(reloaded.restore(), 30);
  assert.equal(reloaded.utterances.length, 0);
  reloaded.toggle();
  for (let id = 2; id <= 30; id++) {
    const utterance = reloaded.utterances[id - 2];
    assert.equal(utterance.text, '记分 ' + id);
    utterance.onstart();
    utterance.onend();
  }
  assert.equal(reloaded.utterances.length, 29);
  assert.deepEqual(JSON.parse(storage.get('jiafen.scoreVoice.1')), { cursor: 30, jobs: [] });
});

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
  b.timeout();
  assert.equal(b.utterances[2].text, hung.text);
  assert.equal(b.utterances[2].voice, undefined);
  hung.onend();
  assert.equal(b.utterances.length, 3);
  b.utterances[2].onstart();
  b.timeout();
  b.timeout();
  assert.equal(b.utterances[3].text, '第二组加一分');
});

test('浏览器取消尚未开始的语音时重试一次，正在念的语音不重复', () => {
  const b = browserVoice();
  b.speak('第一组加一分');
  b.utterances[0].onerror({ error: 'canceled' });
  b.speak('第二组加一分');
  assert.equal(b.utterances.length, 1);
  b.timeout();
  assert.equal(b.utterances[1].text, '第一组加一分');
  b.utterances[1].onstart();
  b.utterances[1].onerror({ error: 'interrupted' });
  b.timeout();
  assert.equal(b.utterances[2].text, '第二组加一分');
});

test('多次前台检查不抢占在途建连，网络断开时不重试，恢复后仅建一条连接', () => {
  const d = desktop();
  const check = () => vm.runInContext('recoverConnection()', d.context);
  d.context.es.readyState = 0;
  d.context.lastSseAttemptAt = Date.now() - 3000;
  check(); check();
  assert.equal(d.urls.length, 1);
  d.context.es.onerror();
  check();
  assert.equal(d.urls.length, 1);
  d.context.navigator.onLine = false;
  d.reconnect();
  check();
  assert.equal(d.urls.length, 1);
  d.context.navigator.onLine = true;
  check(); check();
  assert.equal(d.urls.length, 2);
});

test('安卓系统语音按确认顺序播放，忽略旧回调，静音取消当前朗读', () => {
  const a = browserVoice({ android: true });
  a.speak('第一组加一分', 1);
  a.speak('第二组扣一分', 2);
  assert.deepEqual(a.utterances, [{ type: 'speak', id: 1, text: '第一组加一分' }]);
  a.native(1, 'start');
  a.native(1, 'done');
  a.native(1, 'done');
  assert.deepEqual(a.utterances[1], { type: 'speak', id: 2, text: '第二组扣一分' });
  a.toggle();
  a.native(2, 'error');
  assert.deepEqual(a.utterances.slice(2), [{ type: 'stop-speech', id: 2 }]);
});
