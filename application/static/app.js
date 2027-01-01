const $ = (s) => document.querySelector(s);
// 手机横屏继续使用选班抽屉，避免侧栏挤占记分区。与两个样式表的断点一致。
const mobileLayoutQuery = window.matchMedia('(max-width: 720px), (max-width: 1000px) and (max-height: 599px)');
// App 已在 body 留出状态栏安全区，顶栏不再重复叠加同一段高度。
if (document.getElementById('jiafen-shell-safe-area')) {
  document.documentElement.classList.add('jiafen-app-shell');
}
const PALETTE = ['#3b82f6','#10b981','#f59e0b','#ef4444','#8b5cf6','#06b6d4','#ec4899','#84cc16','#f97316','#14b8a6'];
let colorIndex = 0;

// 页面重载后沿用标识，避免把重载前本页的记分当成其它设备的操作。
const CLIENT_ID = (() => {
  const id = Math.random().toString(36).slice(2, 10);
  try {
    const previous = history.state?.jiafenClientId;
    if (performance.getEntriesByType('navigation')[0]?.type === 'reload' && previous) return previous;
    history.replaceState({ ...history.state, jiafenClientId: id }, '');
  } catch (_) {}
  return id;
})();
let sessionVerified = false;
let dataReady = false;
let startupCheckingEnabled = true;

const state = {
  authed: false,
  user: null,
  classes: [],
  currentClassId: null,
  history: [],
  dragActive: false,
  pendingRefresh: false,
  leaderboardSubject: 'groups',
  leaderboardMode: 'class',
  personalLeaderboardMode: 'class',
  leaderboardMetric: 'total',
  leaderboardPeriod: 'current',
  leaderboardMonth: '',
  rewardOpen: false,
  rewardData: null,
  rewardMode: 'class',
  rewardClassId: null,
  rewardConfirmId: null,
  rewardConfirmCompleted: null,
  rewardAddGroupId: null,
  rewardReturnY: 0,
  rewardLockLimit: 10,
  rewardLockPending: null,
  rewardLockBusy: false,
  // 班级名单弹窗的状态（展开哪一行的菜单、批量导入面板是否打开等）
  rosterOpen: false,
  rosterMenu: null,
  rosterAddGid: '',
  rosterAdded: [],     // 本次连续添加的学生 id（栈顶＝撤销上一个）
  rosterImport: null,        // 批量导入面板的状态：见 rosterImportOpen()
  rosterImportSig: '',       // 面板指纹，没变就不重画（免得打字时输入框被重建）
  rosterMsg: '',
  rosterSig: '',       // 上次渲染的名单指纹，名单没变就不重画
};

function esc(s) {
  return String(s == null ? '' : s).replace(/[&<>"']/g, m => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  }[m]));
}
function pickColor() { return PALETTE[colorIndex++ % PALETTE.length]; }

// ---------------- 移动端辅助 ----------------
// 状态栏/地址栏配色跟随当前界面：投屏是深色底，其余是白色顶栏。
// （浮层打开时锁背景滚动统一由文件末尾的 lockPageBehindOverlays 处理）
function setThemeColor(dark) {
  const m = document.querySelector('meta[name="theme-color"]');
  if (m) m.setAttribute('content', dark ? '#0f172a' : '#ffffff');
}

const CLASS_SELECTION_API = '/api/me/current-class';
const CLASS_SELECTION_PREFIX = 'jiafen.currentClassId.';
let classSelectionWrite = Promise.resolve();

function saveSel() {
  const userId = state.user?.id;
  if (userId == null) return;
  try { localStorage.setItem(CLASS_SELECTION_PREFIX + userId, String(state.currentClassId ?? '')); } catch (_) {}
}
function loadSel(userId) {
  if (userId == null) return null;
  try {
    const value = localStorage.getItem(CLASS_SELECTION_PREFIX + userId) ?? localStorage.getItem('jiafen.currentClassId');
    const id = Number(value);
    return Number.isSafeInteger(id) && id > 0 ? id : null;
  } catch (_) { return null; }
}
function selectClass(id) {
  // 下拉框的原生 change 已经改变了显示值。保存成功之前保持当前班级和记分目标一致。
  renderMobileClassSelect();
  if (!allowOperation()) return;
  const user = state.user;
  classSelectionWrite = classSelectionWrite.then(async () => {
    if (state.user !== user || !sessionVerified) return;
    try {
      const result = await api(CLASS_SELECTION_API, { method: 'PUT', body: { class_id: id }, keepalive: true });
      if (result.ok !== true) throw new Error('未收到选班确认');
      if (state.user !== user || !sessionVerified) return;
      state.currentClassId = id;
      saveSel();
      renderDashboard();
    } catch (error) {
      if (state.user !== user || !sessionVerified) return;
      renderMobileClassSelect();
      alert('班级同步失败：' + error.message);
    }
    void refresh();
  });
}
function getCurrentClass() { return state.classes.find(c => c.id === state.currentClassId) || null; }
function findGroup(gid) {
  for (const c of state.classes) {
    const g = c.groups.find(x => x.id === gid);
    if (g) return g;
  }
  return null;
}
function findClassOfGroup(gid) {
  for (const c of state.classes) {
    if (c.groups.some(x => x.id === gid)) return c;
  }
  return null;
}

let siteSettingsBusy = false;
let siteSettingsRequest = 0;
let siteSettingsLoaded = false;
let siteSettingsSpecific = false;
let siteSettingsDateDraft = '';
function setSettingsTab(tab = 'general') {
  document.querySelectorAll('[data-settings-tab]').forEach(btn => {
    const active = btn.dataset.settingsTab === tab;
    btn.classList.toggle('on', active);
    btn.setAttribute('aria-selected', String(active));
  });
  $('#settings-pane-general')?.classList.toggle('hidden', tab !== 'general');
  $('#settings-pane-ui')?.classList.toggle('hidden', tab !== 'ui');
  $('#settings-pane-rules')?.classList.toggle('hidden', tab !== 'rules');
  if (tab === 'ui') syncUIPrefControls();
}
function renderSiteSettings() {
  const disabled = !siteSettingsLoaded || siteSettingsBusy;
  $('#student-score-updates-group').disabled = disabled;
  $('#class-score-updates-students').disabled = disabled;
  $('#average-start-clear').disabled = disabled;
  $('#average-start-specific').disabled = disabled;
  $('#average-start-clear').setAttribute('aria-pressed', String(!siteSettingsSpecific));
  $('#average-start-specific').setAttribute('aria-pressed', String(siteSettingsSpecific));
  $('#average-start-date').disabled = disabled || !siteSettingsSpecific;
  $('#average-start-date').required = siteSettingsSpecific;
  $('#average-settings-hint').textContent = siteSettingsSpecific ? '从所选日期当天开始计算课堂与积分。' : '使用全部已登记课堂与积分。';
}
function setSiteSettingsRange(specific) {
  if (!siteSettingsLoaded || siteSettingsBusy) return;
  if ($('#average-start-date').value) siteSettingsDateDraft = $('#average-start-date').value;
  siteSettingsSpecific = specific;
  $('#average-start-date').value = specific ? siteSettingsDateDraft || beijingMonth() + '-01' : '';
  renderSiteSettings();
}
async function openSiteSettings() {
  closeBackupMenu();
  closeBoardMoreMenu();
  setSettingsTab('general');
  const version = ++siteSettingsRequest;
  $('#site-settings-error').textContent = '';
  $('#average-start-date').value = '';
  $('#student-score-updates-group').checked = true;
  $('#class-score-updates-students').checked = false;
  siteSettingsLoaded = false;
  siteSettingsSpecific = false;
  siteSettingsDateDraft = '';
  renderSiteSettings();
  $('#site-settings-save').disabled = true;
  $('#site-settings-modal').classList.remove('hidden');
  $('#site-settings-close').focus();
  try {
    const data = await api('/api/settings');
    if (version !== siteSettingsRequest) return;
    $('#average-start-date').value = data.average_start_date || '';
    $('#student-score-updates-group').checked = data.student_score_updates_group !== false;
    $('#class-score-updates-students').checked = data.class_score_updates_students === true;
    siteSettingsDateDraft = data.average_start_date || '';
    siteSettingsSpecific = !!data.average_start_date;
    siteSettingsLoaded = true;
    renderSiteSettings();
    $('#site-settings-save').disabled = false;
  } catch (err) { if (version === siteSettingsRequest) $('#site-settings-error').textContent = err.message; }
}
function closeSiteSettings() {
  if (siteSettingsBusy) return;
  siteSettingsRequest++;
  $('#site-settings-modal').classList.add('hidden');
  $('#btn-settings').focus();
}
function invalidateAverageSettings() {
  averageRequest++;
  averageLeaderboard = null;
  if (state.leaderboardMetric === 'average') renderLeaderboard();
  scheduleMonthlyLeaderboardRefresh();
}
async function saveSiteSettings(e) {
  e.preventDefault();
  if (siteSettingsBusy || $('#site-settings-save').disabled) return;
  siteSettingsBusy = true;
  renderSiteSettings();
  $('#site-settings-save').disabled = true;
  $('#site-settings-error').textContent = '';
  const version = siteSettingsRequest;
  try {
    await api('/api/settings', { method: 'PUT', body: {
      average_start_date: $('#average-start-date').value || null,
      student_score_updates_group: $('#student-score-updates-group').checked,
      class_score_updates_students: $('#class-score-updates-students').checked,
      client: CLIENT_ID,
    } });
    if (version !== siteSettingsRequest) return;
    invalidateAverageSettings();
    siteSettingsBusy = false;
    closeSiteSettings();
  } catch (err) { if (version === siteSettingsRequest) $('#site-settings-error').textContent = err.message; }
  finally { siteSettingsBusy = false; $('#site-settings-save').disabled = false; renderSiteSettings(); }
}

let monthlyGoalBusy = false;
let monthlyGoalMonths = new Set();
function renderMonthlyGoalMonths() {
  const disabled = monthlyGoalBusy || !$('#reward-monthly-enabled').checked;
  $('#reward-monthly-enabled').disabled = monthlyGoalBusy;
  $('#reward-monthly-target').disabled = disabled;
  $('#reward-monthly-month').disabled = disabled;
  $('#reward-monthly-add').disabled = disabled;
  $('#reward-monthly-months').innerHTML = [...monthlyGoalMonths].sort().map(month =>
    `<button type="button" class="reward-month-chip" data-month="${esc(month)}" aria-label="移除${esc(month)}" ${disabled ? 'disabled' : ''}>${esc(month.replace('-', '年'))}月 <span aria-hidden="true">×</span></button>`
  ).join('') || '<span class="muted small">请选择并添加月份</span>';
}
function addMonthlyGoalMonth() {
  if (monthlyGoalBusy) return;
  const input = $('#reward-monthly-month'), month = input.value;
  if (!month || !input.checkValidity()) { $('#reward-monthly-error').textContent = '请选择有效的月份'; return; }
  if (monthlyGoalMonths.size >= 120 && !monthlyGoalMonths.has(month)) { $('#reward-monthly-error').textContent = '最多添加120个月'; return; }
  monthlyGoalMonths.add(month);
  $('#reward-monthly-error').textContent = '';
  renderMonthlyGoalMonths();
}
function openMonthlyGoal() {
  if (!state.rewardData) return;
  const goal = state.rewardData.monthly_goal || { enabled: false, target: 10 };
  $('#reward-monthly-enabled').checked = goal.enabled;
  $('#reward-monthly-target').value = goal.target;
  monthlyGoalMonths = new Set(goal.months || [beijingMonth()]);
  $('#reward-monthly-month').value = beijingMonth();
  renderMonthlyGoalMonths();
  $('#reward-monthly-error').textContent = '';
  $('#reward-monthly-modal').classList.remove('hidden');
  $('#reward-monthly-enabled').focus();
}
function closeMonthlyGoal() {
  if (monthlyGoalBusy) return;
  $('#reward-monthly-modal').classList.add('hidden');
  $('#reward-monthly-open').focus();
}
async function saveMonthlyGoal(e) {
  e.preventDefault();
  if (monthlyGoalBusy) return;
  const enabled = $('#reward-monthly-enabled').checked;
  const target = Number($('#reward-monthly-target').value);
  if (!Number.isInteger(target) || target < 1 || target > 10000) {
    $('#reward-monthly-error').textContent = '请输入 1 到 10000 之间的整数';
    return;
  }
  if (enabled && !monthlyGoalMonths.size) { $('#reward-monthly-error').textContent = '请至少添加一个计算月份'; return; }
  monthlyGoalBusy = true;
  renderMonthlyGoalMonths();
  $('#reward-monthly-save').disabled = true;
  $('#reward-monthly-error').textContent = '';
  try {
    await api('/api/rewards/monthly-goal', { method: 'PUT', body: { enabled, target, months: [...monthlyGoalMonths].sort(), client: CLIENT_ID } });
    await refreshRewards();
    monthlyGoalBusy = false;
    closeMonthlyGoal();
  } catch (err) { $('#reward-monthly-error').textContent = err.message; }
  finally { monthlyGoalBusy = false; $('#reward-monthly-save').disabled = false; renderMonthlyGoalMonths(); }
}

function openRewardSettings() {
  if (!state.rewardData) return;
  $('#reward-step').value = state.rewardData.step;
  $('#reward-settings-error').textContent = '';
  $('#reward-settings-modal').classList.remove('hidden');
  $('#reward-step').focus();
  $('#reward-step').select();
}

function renderRewardLocks() {
  if (!state.rewardData || $('#reward-lock-modal').classList.contains('hidden')) return;
  const step = Number(state.rewardData.step);
  const locked = new Set(state.rewardData.locked_thresholds || []);
  const thresholds = new Set(Array.from({ length: state.rewardLockLimit }, (_, i) => (i + 1) * step));
  locked.forEach(n => { if (n % step === 0) thresholds.add(n); });
  $('#reward-lock-tiers').innerHTML = [...thresholds].sort((a, b) => a - b).map(n => {
    const isLocked = locked.has(n);
    return `<button type="button" class="reward-token ${isLocked ? 'completed' : ''}" data-lock-tier="${n}" data-locked="${isLocked}" aria-pressed="${isLocked}" aria-label="${n}分，${isLocked ? '已锁定，点击解锁' : '已解锁，点击锁定'}" ${state.rewardLockBusy ? 'disabled' : ''}><span class="reward-token-disc" aria-hidden="true">✦</span><span class="reward-token-threshold">${n} 分</span></button>`;
  }).join('');
  $('#reward-lock-more').disabled = state.rewardLockBusy;
  const pending = state.rewardLockPending;
  if (pending && (pending.step !== step || locked.has(pending.threshold))) closeRewardLockConfirm();
}

function openRewardLocks() {
  if (!state.rewardData) return;
  state.rewardLockLimit = 10;
  $('#reward-lock-error').textContent = '';
  $('#reward-lock-modal').classList.remove('hidden');
  renderRewardLocks();
  $('#reward-lock-close').focus();
}

function closeRewardLockConfirm() {
  const threshold = state.rewardLockPending?.threshold;
  state.rewardLockPending = null;
  $('#reward-lock-confirm').classList.add('hidden');
  document.querySelector(`[data-lock-tier="${threshold}"]`)?.focus();
}

function closeRewardLocks(restoreFocus = true) {
  if (state.rewardLockBusy) return;
  closeRewardLockConfirm();
  $('#reward-lock-modal').classList.add('hidden');
  if (restoreFocus) $('#reward-lock-open').focus();
}

async function saveRewardLock(threshold, locked) {
  if (state.rewardLockBusy) return;
  state.rewardLockBusy = true;
  $('#reward-lock-error').textContent = '';
  $('#reward-lock-accept').disabled = true;
  renderRewardLocks();
  try {
    await api(`/api/rewards/locks/${threshold}`, {
      method: 'PUT', body: { locked, expected_locked: !locked, client: CLIENT_ID },
    });
    closeRewardLockConfirm();
    await refreshRewards();
  } catch (e) {
    closeRewardLockConfirm();
    $('#reward-lock-error').textContent = e.message;
    await refreshRewards();
  } finally {
    state.rewardLockBusy = false;
    $('#reward-lock-accept').disabled = false;
    renderRewardLocks();
    document.querySelector(`[data-lock-tier="${threshold}"]`)?.focus();
  }
}

function closeRewardSettings(restoreFocus = true) {
  if ($('#reward-settings-modal').classList.contains('hidden')) return;
  $('#reward-settings-modal').classList.add('hidden');
  $('#reward-settings-error').textContent = '';
  if (restoreFocus) $('#reward-settings-open').focus();
}

function findRewardOpportunity(oid) {
  for (const cls of state.rewardData?.classes || []) {
    for (const group of cls.groups) {
      const opportunity = (group.opportunities || []).find(item => item.id === oid);
      if (opportunity) return { cls, group, opportunity };
    }
  }
  return null;
}

function openRewardConfirm(oid) {
  const found = findRewardOpportunity(oid);
  if (!found) return;
  state.rewardConfirmId = oid;
  state.rewardConfirmCompleted = !!found.opportunity.completed;
  const source = found.opportunity.kind === 'manual' ? found.opportunity.note : `${found.opportunity.threshold} 分`;
  $('#reward-confirm-title').textContent = state.rewardConfirmCompleted ? '确认恢复奖励机会？' : '确认完成奖励？';
  $('#reward-confirm-detail').textContent = `${found.cls.name} ${found.group.name} · ${source}`;
  $('#reward-confirm-accept').textContent = state.rewardConfirmCompleted ? '确认恢复' : '确认完成';
  $('#reward-confirm-error').textContent = '';
  $('#reward-confirm-modal').classList.remove('hidden');
  $('#reward-confirm-accept').focus();
}

function openRewardAdd(gid) {
  const cls = state.rewardData?.classes.find(c => c.groups.some(g => g.id === gid));
  const group = cls?.groups.find(g => g.id === gid);
  if (!group) return;
  state.rewardAddGroupId = gid;
  $('#reward-add-detail').textContent = `${cls.name} ${group.name}`;
  $('#reward-add-note').value = '赠送';
  $('#reward-add-error').textContent = '';
  $('#reward-add-modal').classList.remove('hidden');
  $('#reward-add-note').focus();
  $('#reward-add-note').select();
}

function closeRewardAdd(restoreFocus = true) {
  if ($('#reward-add-modal').classList.contains('hidden')) return;
  const gid = state.rewardAddGroupId;
  state.rewardAddGroupId = null;
  $('#reward-add-modal').classList.add('hidden');
  $('#reward-add-error').textContent = '';
  if (restoreFocus) (document.querySelector(`.reward-add[data-reward-add="${gid}"]`) ||
    document.querySelector('[data-reward-mode="class"]'))?.focus();
}

async function saveRewardAdd(event) {
  event.preventDefault();
  const gid = state.rewardAddGroupId;
  const note = $('#reward-add-note').value.trim();
  if (!gid) return;
  if (!note || note.length > 20) {
    $('#reward-add-error').textContent = '请输入 1 到 20 个字的备注';
    $('#reward-add-note').focus();
    return;
  }
  const button = $('#reward-add-save');
  button.disabled = true;
  $('#reward-add-error').textContent = '';
  try {
    await api(`/api/rewards/groups/${gid}/opportunities`, {
      method: 'POST', body: { note, client: CLIENT_ID },
    });
    await refreshRewards();
    closeRewardAdd();
  } catch (e) { $('#reward-add-error').textContent = e.message; }
  finally { button.disabled = false; }
}

function closeRewardConfirm(restoreFocus = true) {
  if ($('#reward-confirm-modal').classList.contains('hidden')) return;
  const oid = state.rewardConfirmId;
  state.rewardConfirmId = null;
  state.rewardConfirmCompleted = null;
  $('#reward-confirm-modal').classList.add('hidden');
  $('#reward-confirm-error').textContent = '';
  if (restoreFocus) {
    (document.querySelector(`.reward-token[data-opportunity="${oid}"]`) ||
      document.querySelector('[data-reward-mode="pending"]'))?.focus();
  }
}

let activeWorkspaceView = 'board';
function switchWorkspaceView(view, options = {}) {
  if (view === activeWorkspaceView && !options.force) return true;
  if (activeWorkspaceView === 'lessons' && view !== 'lessons') {
    if (typeof window.closeLessonsView === 'function' && !window.closeLessonsView({ silentView: true })) return false;
  }
  if (activeWorkspaceView === 'archives' && view !== 'archives') {
    if (typeof window.closeArchivesView === 'function' && !window.closeArchivesView({ silentView: true })) return false;
  }
  if (activeWorkspaceView === 'rewards' && view !== 'rewards') {
    closeRewardLocks(false);
    closeRewardSettings(false);
    closeRewardConfirm(false);
    closeRewardAdd(false);
  }
  if (activeWorkspaceView === 'conduct' && view !== 'conduct') {
    $('#conduct-detail')?.close();
    $('#conduct-template-panel')?.close();
    $('#conduct-assignment-panel')?.close();
  }
  activeWorkspaceView = view;
  state.rewardOpen = view === 'rewards';
  $('#app').classList.toggle('reward-mode', state.rewardOpen);
  $('#layout')?.classList.toggle('hidden', view !== 'board');
  $('#rewards-page')?.classList.toggle('hidden', view !== 'rewards');
  $('#lessons-modal')?.classList.toggle('hidden', view !== 'lessons');
  $('#archives-modal')?.classList.toggle('hidden', view !== 'archives');
  $('#conduct-page')?.classList.toggle('hidden', view !== 'conduct');
  if (window.matchMedia('(max-width: 1000px)').matches) window.scrollTo(0, 0);
  const map = { board: '#btn-board', rewards: '#btn-rewards', lessons: '#btn-lessons', archives: '#btn-archives', conduct: '#btn-conduct' };
  Object.entries(map).forEach(([k, sel]) => {
    const btn = $(sel);
    if (!btn) return;
    const on = k === view;
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  return true;
}

function openConductWorkspace() {
  closeBackupMenu();
  closeBoardMoreMenu();
  return switchWorkspaceView('conduct');
}

function closeConductWorkspace() {
  if (activeWorkspaceView === 'conduct') switchWorkspaceView('board');
}

async function toggleRewardsPage() {
  closeBackupMenu();
  closeBoardMoreMenu();
  const opening = activeWorkspaceView !== 'rewards';
  if (opening) {
    state.rewardReturnY = window.scrollY;
    if (!switchWorkspaceView('rewards')) return;
    window.scrollTo(0, 0);
    await refreshRewards();
  } else {
    if (!switchWorkspaceView('board')) return;
    window.scrollTo(0, state.rewardReturnY);
  }
}

async function refreshRewards() {
  if (!state.rewardOpen) return;
  try {
    state.rewardData = await api('/api/rewards');
    if (!state.rewardClassId || !state.rewardData.classes.some(c => c.id === state.rewardClassId)) {
      const current = state.rewardData.classes.find(c => c.id === state.currentClassId);
      state.rewardClassId = current ? current.id : (state.rewardData.classes[0]?.id || null);
    }
    renderRewardsPage();
    renderRewardLocks();
    if (state.rewardConfirmId) {
      const current = findRewardOpportunity(state.rewardConfirmId);
      if (!current || !!current.opportunity.completed !== state.rewardConfirmCompleted) closeRewardConfirm();
    }
  } catch (e) {
    $('#reward-content').innerHTML = '<div class="reward-empty">奖励数据暂时无法加载</div>';
  }
}

function rewardGroupHTML(group, className = '') {
  const opportunities = group.opportunities || [];
  const name = className
    ? `<span class="reward-card-class">${esc(className)}</span> <span class="reward-card-group">${esc(group.name)}</span>`
    : `<span class="reward-card-group">${esc(group.name)}</span>`;
  const tokens = opportunities.map(o => {
      const done = !!o.completed;
      const manual = o.kind === 'manual';
      const source = manual ? o.note : `${o.threshold} 分`;
      const label = `${source}${manual ? '' : '奖励机会'}，${done ? '已完成，点击确认恢复' : '待奖励，点击确认完成'}`;
      return `<button class="reward-token ${manual ? 'manual' : ''} ${done ? 'completed' : 'available'}" data-opportunity="${o.id}" ${o.monthly_period ? `data-monthly-period="${esc(o.monthly_period)}"` : ''} title="${esc(label)}" aria-label="${esc(label)}" aria-pressed="${done}">
        <span class="reward-token-disc" aria-hidden="true">✦</span>
        <span class="reward-token-threshold">${esc(o.monthly_period ? Number(o.monthly_period.slice(5)) + '月达标' : source)}</span>
      </button>`;
    }).join('');
  return `<article class="reward-card${className ? ' has-class' : ''}" style="--group-color:${esc(group.color)}">
    <div class="reward-card-top">
      <div class="reward-card-identity">
        <span class="team-icon">${uiIcon('team')}</span>
        <div class="reward-card-names"><h3>${name}</h3></div>
      </div>
      <div class="reward-card-score"><strong>${group.score}</strong><span>分</span></div>
    </div>
    <div class="reward-card-tokens">${tokens}<button class="reward-add" type="button" data-reward-add="${group.id}" aria-label="给${esc(group.name)}增加奖励机会" title="增加奖励机会"><span aria-hidden="true">＋</span></button></div>
  </article>`;
}

// 只移动横向选择栏，避免刷新榜单时把整页滚回顶部。
function revealSelectedChip(nav) {
  if (!nav || nav.scrollWidth <= nav.clientWidth) return;
  const selected = nav.querySelector('[aria-pressed="true"], .rq-chip.on');
  if (!selected) return;
  const bounds = nav.getBoundingClientRect();
  const chip = selected.getBoundingClientRect();
  if (chip.left < bounds.left) nav.scrollLeft += chip.left - bounds.left - 4;
  else if (chip.right > bounds.right) nav.scrollLeft += chip.right - bounds.right + 4;
}

function renderRewardsPage() {
  const data = state.rewardData;
  if (!data) return;
  const stepInput = $('#reward-step');
  if ($('#reward-settings-modal').classList.contains('hidden')) stepInput.value = data.step;

  const classNav = $('#reward-class-nav');
  classNav.innerHTML = data.classes.map(c => {
    const count = c.groups.reduce((n, g) => n + (g.opportunities || []).filter(o => !o.completed).length, 0);
    const active = c.id === state.rewardClassId;
    return `<button type="button" class="reward-class-chip ${active ? 'on' : ''}" data-reward-class="${c.id}" aria-pressed="${active}">${esc(c.name)}${count ? `<span>${count}</span>` : ''}</button>`;
  }).join('');
  classNav.classList.toggle('hidden', state.rewardMode !== 'class' || data.classes.length < 2);
  revealSelectedChip(classNav);
  document.querySelectorAll('[data-reward-mode]').forEach(button => {
    const active = button.dataset.rewardMode === state.rewardMode;
    button.classList.toggle('on', active);
    button.setAttribute('aria-selected', String(active));
  });

  const content = $('#reward-content');
  if (!data.classes.length) {
    content.innerHTML = '<div class="reward-empty">先创建班级和小组</div>';
    return;
  }
  if (state.rewardMode === 'class') {
    const cls = data.classes.find(c => c.id === state.rewardClassId) || data.classes[0];
    if (!cls) { content.innerHTML = '<div class="reward-empty">暂无班级</div>'; return; }
    state.rewardClassId = cls.id;
    content.innerHTML = `<div class="reward-section-head"><h2>${esc(cls.name)}</h2><span>${cls.groups.length} 个小组</span></div>
      ${cls.groups.length ? `<div class="reward-grid">${cls.groups.map(g => rewardGroupHTML(g)).join('')}</div>` : '<div class="reward-empty">这个班级还没有小组</div>'}`;
    return;
  }
  const waiting = data.classes.flatMap(c => c.groups
    .filter(g => (g.opportunities || []).some(o => !o.completed))
    .map(g => ({ group: g, className: c.name })));
  if (!waiting.length) {
    content.innerHTML = '<div class="reward-empty reward-empty-clear"><span aria-hidden="true">✦</span><strong>目前没有待奖励的小组</strong></div>';
    return;
  }
  content.innerHTML = `<div class="reward-section-head"><h2>待奖励小组</h2><span>${waiting.length} 个小组</span></div>
    <div class="reward-grid">${waiting.map(item => rewardGroupHTML(item.group, item.className)).join('')}</div>`;
}

async function saveRewardStep(event) {
  event.preventDefault();
  const step = Number($('#reward-step').value);
  if (state.rewardData && step === Number(state.rewardData.step)) {
    closeRewardSettings();
    return;
  }
  if (!Number.isInteger(step) || step < 1 || step > 10000) {
    $('#reward-settings-error').textContent = '请输入 1 到 10000 之间的整数';
    $('#reward-step').focus();
    return;
  }
  $('#reward-settings-error').textContent = '';
  const button = $('#reward-save');
  button.disabled = true;
  try {
    await api('/api/rewards/settings', { method: 'PUT', body: { step, client: CLIENT_ID } });
    await refreshRewards();
    closeRewardSettings();
  } catch (e) { $('#reward-settings-error').textContent = e.message; }
  finally { button.disabled = false; }
}

async function updateRewardOpportunity(oid, expectedCompleted) {
  await api(`/api/rewards/opportunities/${oid}/toggle`, {
    method: 'POST', body: { client: CLIENT_ID, expected_completed: expectedCompleted },
  });
  await refreshRewards();
}

async function confirmRewardOpportunity() {
  const oid = state.rewardConfirmId;
  const expectedCompleted = state.rewardConfirmCompleted;
  const button = $('#reward-confirm-accept');
  if (!oid || button.disabled) return;
  const current = findRewardOpportunity(oid);
  if (!current || !!current.opportunity.completed !== expectedCompleted) { closeRewardConfirm(); return; }
  button.disabled = true;
  try {
    await updateRewardOpportunity(oid, expectedCompleted);
    closeRewardConfirm();
  } catch (e) {
    $('#reward-confirm-error').textContent = e.message;
    await refreshRewards();
  } finally { button.disabled = false; }
}

function localStamp() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}

const blockedMessage = '当前未连接，该操作未生效。正在尝试重连，请连接恢复后重试。';
function allowOperation(showAlert = true) {
  if (sessionVerified && dataReady && connectionHealthy()) return true;
  recoverConnection();
  if (window.ReactNativeWebView) {
    window.ReactNativeWebView.postMessage(JSON.stringify({ type: 'operation-blocked' }));
  } else if (showAlert) {
    alert(blockedMessage);
  }
  return false;
}

async function api(path, opts = {}) {
  const cfg = { ...opts, headers: { ...(opts.headers || {}) } };
  if (cfg.body && typeof cfg.body !== 'string') {
    cfg.body = JSON.stringify(cfg.body);
    cfg.headers['Content-Type'] = 'application/json';
  }
  const mutating = (cfg.method || 'GET').toUpperCase() !== 'GET' && !path.endsWith('/preview');
  const authRequest = /^\/(?:jiafen\/)?api\/(login|logout|register)(?:[?#]|$)/.test(path);
  if (mutating && !authRequest && !allowOperation(false)) throw new Error(blockedMessage);
  const scoring = mutating && /^\/(?:jiafen\/)?api\/(?:classes\/\d+\/)?score$/.test(path);
  const owner = state.user;
  const stream = es;
  if (mutating) { pendingOps++; renderSyncStatus(); }
  if (scoring) {
    // 多个记分响应可能乱序，最后一次返回后再核对一次。
    if (activeScores) refreshQueued = true;
    activeScores++;
    dashboardRevision++;
  }
  const controller = (!mutating || scoring || path === CLASS_SELECTION_API) && !cfg.signal ? new AbortController() : null;
  const timeout = controller ? setTimeout(() => controller.abort(), 8000) : null;
  if (controller) cfg.signal = controller.signal;
  let succeeded = false;
  try {
    let res, data;
    try {
      res = await fetch(path, cfg);
      if (res.status !== 401) data = await res.json();
      if (res.ok && scoring && data?.ok !== true) throw new Error('未收到记分确认');
    } catch (error) {
      // 响应丢失时服务器可能已经入账。只核对数据，绝不重发记分。
      if (!scoring || owner !== state.user) throw error;
      if (es === stream) {
        disconnectStream();
        recoverConnection();
      }
      throw new Error('未收到记分确认，正在重新同步。请先核对记分记录，避免重复操作。');
    }
    if (res.status === 401) {
      if (owner === state.user) showLogin();
      throw new Error('未登录');
    }
    if (!res.ok) throw new Error(data?.error || '请求失败');
    succeeded = true;
    return data;
  } finally {
    if (timeout !== null) clearTimeout(timeout);
    if (scoring) {
      activeScores--;
      if (!activeScores && refreshQueued && !refreshing && sessionVerified) {
        refreshQueued = false;
        void refresh();
      }
    }
    if (mutating) { pendingOps--; renderSyncStatus(); }
    if (mutating && succeeded && !authRequest && path !== CLASS_SELECTION_API && !path.startsWith('/api/conduct/')) {
      scheduleStartupSnapshot();
      document.dispatchEvent(new Event('jiafen:lessons'));
      scheduleMonthlyLeaderboardRefresh();
    }
  }
}

function showLogin() {
  siteSettingsRequest++;
  $('#site-settings-modal').classList.add('hidden');
  averageRequest++;
  averageLeaderboard = null;
  monthlyRequest++;
  monthlyLeaderboard = null;
  startupCheckingEnabled = false;
  clearStartupSnapshot();
  sessionVerified = false;
  dataReady = false;
  disconnectStream();
  sseCursor = '';
  lastSeq = 0;
  handledSseEvents.clear();
  clearVoiceQueue();
  try { sessionStorage.removeItem(scoreVoiceStorageKey()); } catch (_) {}
  voiceCursor = null;
  state.authed = false;
  state.user = null;
  document.dispatchEvent(new Event('jiafen:lesson-session-ended'));
  document.dispatchEvent(new Event('jiafen:archive-session-ended'));
  document.dispatchEvent(new Event('jiafen:conduct-session-ended'));
  switchWorkspaceView('board', { force: true });
  $('#group-create-modal').classList.add('hidden');
  $('#group-students-modal')?.close();
  $('#app').classList.add('hidden');
  $('#login').classList.remove('hidden');
  $('#login-pw').value = '';
  $('#login-err').textContent = '';
  renderSyncStatus();
}
function showApp() {
  $('#login').classList.add('hidden');
  $('#app').classList.remove('hidden');
}

// 浏览器会把「只有密码框、没有账号框」的表单当成登录表单，保存提示里还会把
// 密码本身当成用户名显示出来。处理办法：
// 1) 页面里放一个离屏的账号框（值是「管理员」），密码管理器优先用它当用户名；
// 2) 支持的浏览器把密码框改成普通文本框 + CSS 打码，密码管理器就完全不认它，
//    连保存提示都不会弹（不支持的浏览器保持原生密码框，靠第 1 条兜底）。
function hardenPasswordFields() {
  const canMask = !!(window.CSS && CSS.supports && CSS.supports('-webkit-text-security', 'disc'));
  // 登录框现在有真正的用户名字段，交给浏览器正常保存即可；
  // 这里只处理「没有用户名、要求重新输密码」的框，避免浏览器把它们当登录表单存起来
  ['#reset-pw', '#pw-old', '#pw-new'].forEach(sel => {
    const el = $(sel);
    if (!el || el.dataset.hardened) return;
    el.dataset.hardened = '1';
    el.setAttribute('autocomplete', 'off');
    el.setAttribute('spellcheck', 'false');
    el.setAttribute('autocapitalize', 'off');
    el.setAttribute('autocorrect', 'off');
    if (canMask) { el.type = 'text'; el.classList.add('masked'); }
  });
}

// 移动端班级弹窗（桌面端这些函数为空操作）
function openMobileClassPanel() {
  $('#class-backdrop').classList.add('open');
  document.querySelector('.sidebar').classList.add('open');
}
function closeMobileClassPanel() {
  $('#class-backdrop').classList.remove('open');
  document.querySelector('.sidebar').classList.remove('open');
}

// ---------------- 渲染 ----------------
function uiIcon(name) {
  return `<svg class="ui-icon" aria-hidden="true"><use href="#icon-${name}"/></svg>`;
}

function renderSidebar() {
  $('#class-count').textContent = state.classes.length;
  const el = $('#class-list');
  if (!state.classes.length) {
    el.innerHTML = '<div class="empty">还没有班级，先新建一个吧</div>';
    return;
  }
  el.innerHTML = state.classes.map(c => `
    <div class="class-item ${c.id === state.currentClassId ? 'active' : ''}" data-id="${c.id}">
      <button type="button" class="class-select" aria-pressed="${c.id === state.currentClassId}">
        <span class="name" title="${esc(c.name)}">${esc(c.name)}</span>
        <span class="class-meta">${c.groups.length} 个小组 · ${rosterStudents(c).length} 人</span>
      </button>
      <div class="tools">
        <button class="icon-btn" aria-label="重命名班级" onclick="renameClass(${c.id})">${uiIcon('edit')}</button>
        <button class="icon-btn danger" aria-label="删除班级" onclick="delClass(${c.id})">${uiIcon('trash')}</button>
      </div>
    </div>`).join('');
  el.querySelectorAll('.class-item').forEach(item => {
    item.addEventListener('click', e => {
      if (e.target.closest('.tools')) return;
      selectClass(Number(item.dataset.id));
      closeMobileClassPanel();
    });
  });
}

function renderMobileClassSelect() {
  const sel = $('#mobile-class-select');
  if (!sel) return;
  sel.innerHTML = '<option value="">请选择班级</option>' + state.classes.map(c =>
    `<option value="${c.id}"${c.id === state.currentClassId ? ' selected' : ''}>${esc(c.name)}</option>`
  ).join('');
}

function schoolRankMap() {
  const all = [];
  state.classes.forEach(c => c.groups.forEach(g => all.push({ id: g.id, score: g.score })));
  all.sort((a, b) => b.score - a.score);
  const m = new Map();
  all.forEach((g, i) => m.set(g.id, i + 1));
  return m;
}

const RANK_MEDALS = ['🥇', '🥈', '🥉'];
function rankBadgeHTML(rk) {
  const medal = rk <= 3 ? `<span class="rk-medal">${RANK_MEDALS[rk - 1]}</span>` : '';
  return `<div class="school-rank ${rk <= 3 ? 'rk' + rk : ''}" title="全校排名第 ${rk} 名">${medal}<span class="rk-num">全校 #${rk}</span></div>`;
}

// 分数变化后只原位刷新标题旁的全校排名，不重建整个看板。
function updateSchoolRanks() {
  const ranks = schoolRankMap();
  document.querySelectorAll('#board .group-card').forEach(card => {
    const rk = ranks.get(Number(card.dataset.gid));
    const badge = card.querySelector('.school-rank');
    if (rk == null) { if (badge) badge.remove(); return; }
    if (badge) badge.outerHTML = rankBadgeHTML(rk);
    else card.querySelector('.group-meta')?.insertAdjacentHTML('afterbegin', rankBadgeHTML(rk));
  });
}

// 分数变动后统一刷新：排行榜 + 投屏 + 全校排名角标
function refreshScoreViews() {
  renderLeaderboard();
  updateProjectorScores();
  updateSchoolRanks();
}

// 投屏看板只原位改分数，不重建卡片。
// 重建会让「按下还没抬起」的那次点击被浏览器丢掉（点了没反应），也会把滚动位置带跑。
function updateProjectorScores() {
  const cls = getCurrentClass();
  const el = $('#projector-board');
  if (!el) return;
  if (!cls || !cls.groups.length) { renderProjector(); return; }
  const cards = el.querySelectorAll('.proj-card');
  const sameSet = cards.length === cls.groups.length
    && Array.prototype.every.call(cards, (card, i) => Number(card.dataset.gid) === cls.groups[i].id);
  if (!sameSet) { renderProjector(); return; }   // 换班/增减小组这类结构变化才重建
  cls.groups.forEach(g => {
    const scoreEl = el.querySelector('.proj-card[data-gid="' + g.id + '"] .p-score');
    if (scoreEl && scoreEl.textContent !== String(g.score)) scoreEl.textContent = g.score;
  });
}

const QUICK_DELTAS = [1, 2, 3, -1, -2, -3];
const signedScore = value => value > 0 ? '+' + value : String(value);

const PREF_CARD_FULL_KEY = 'jiafen.cardFullQuick';
const PREF_CLASS_SCORE_KEY = 'jiafen.showClassScore';
const PREF_SIDEBAR_KEY = 'jiafen.sidebarCollapsed';
const PREF_RIGHT_TAB_KEY = 'jiafen.rightTab';

let prefCardFull = localStorage.getItem(PREF_CARD_FULL_KEY) === '1';
let prefShowClassScore = localStorage.getItem(PREF_CLASS_SCORE_KEY) === '1';
let prefSidebarCollapsed = localStorage.getItem(PREF_SIDEBAR_KEY) === '1';
let rightPanelTab = localStorage.getItem(PREF_RIGHT_TAB_KEY) === 'history' ? 'history' : 'leaderboard';
let boardManaging = false;
let openCardMoreGid = null;

function applyBoardPrefs() {
  const layout = $('#layout');
  if (layout) layout.classList.toggle('sidebar-collapsed', prefSidebarCollapsed);
  const sbBtn = $('#btn-toggle-sidebar');
  if (sbBtn) sbBtn.setAttribute('aria-expanded', String(!prefSidebarCollapsed));
  const csBar = $('#class-score');
  if (csBar) csBar.classList.toggle('hidden', !prefShowClassScore);
  const csBtn = $('#btn-toggle-class-score');
  if (csBtn) {
    csBtn.classList.toggle('on', prefShowClassScore);
    csBtn.setAttribute('aria-expanded', String(prefShowClassScore));
  }
  const densityBtn = $('#btn-card-density');
  if (densityBtn) densityBtn.textContent = prefCardFull ? '切换为简洁卡片（+1 / -1）' : '切换为多档快捷分值';
  syncUIPrefControls();
}

function syncUIPrefControls() {
  const f = $('#pref-card-full'); if (f) f.checked = prefCardFull;
  const c = $('#pref-show-class-score'); if (c) c.checked = prefShowClassScore;
  const s = $('#pref-collapse-sidebar'); if (s) s.checked = prefSidebarCollapsed;
}

function setRightTab(tab) {
  rightPanelTab = tab === 'history' ? 'history' : 'leaderboard';
  localStorage.setItem(PREF_RIGHT_TAB_KEY, rightPanelTab);
  const isLb = rightPanelTab === 'leaderboard';
  $('#tab-leaderboard')?.classList.toggle('on', isLb);
  $('#tab-leaderboard')?.setAttribute('aria-selected', String(isLb));
  $('#tab-history')?.classList.toggle('on', !isLb);
  $('#tab-history')?.setAttribute('aria-selected', String(!isLb));
  $('#pane-leaderboard')?.classList.toggle('hidden', !isLb);
  $('#pane-history')?.classList.toggle('hidden', isLb);
}

function closeCardMore() {
  if (openCardMoreGid == null) return;
  openCardMoreGid = null;
  document.querySelectorAll('#board .card-more-pop').forEach(el => el.classList.add('hidden'));
  document.querySelectorAll('#board [data-card-more]').forEach(btn => btn.setAttribute('aria-expanded', 'false'));
}

function toggleCardMore(gid) {
  const willOpen = openCardMoreGid !== gid;
  closeCardMore();
  if (!willOpen) return;
  openCardMoreGid = gid;
  const card = document.querySelector(`#board .group-card[data-gid="${gid}"]`);
  const pop = card?.querySelector('.card-more-pop');
  const btn = card?.querySelector('[data-card-more]');
  if (pop) {
    pop.classList.remove('hidden');
    // 利用页面的 scroll-padding-top，避开手机端固定导航。
    if (window.matchMedia('(max-width: 1000px)').matches) {
      pop.scrollIntoView({ block: 'nearest', inline: 'nearest' });
    }
  }
  if (btn) btn.setAttribute('aria-expanded', 'true');
}

function applyCardCustomScore(gid) {
  const card = document.querySelector(`#board .group-card[data-gid="${gid}"]`);
  const input = card?.querySelector('.card-custom-input');
  const val = parseInt(input?.value.trim() || '', 10);
  if (isNaN(val) || val === 0) { input?.focus(); return; }
  if (input) input.value = '';
  closeCardMore();
  addScore(gid, val);
}

function groupCard(g, ranks) {
  const rk = ranks.get(g.id);
  const rankBadge = rk != null ? rankBadgeHTML(rk) : '';
  const quickHTML = prefCardFull
    ? `<div class="quick">
        ${QUICK_DELTAS.map(v => `<button class="qbtn ${v > 0 ? 'up' : 'down'}" data-delta="${v}" onclick="addScore(${g.id},${v})">${signedScore(v)}</button>`).join('')}
      </div>`
    : `<div class="quick compact-quick">
        <button class="qbtn up" data-delta="1" onclick="addScore(${g.id},1)">+1</button>
        <button class="qbtn more-score" type="button" data-card-more="${g.id}" aria-expanded="false" title="更多分值">±</button>
        <button class="qbtn down" data-delta="-1" onclick="addScore(${g.id},-1)">-1</button>
      </div>
      <div class="card-more-pop hidden" role="group" aria-label="${esc(g.name)}更多分值">
        <div class="cmp-presets">
          ${[2, 3, -2, -3].map(v => `<button type="button" class="qbtn ${v > 0 ? 'up' : 'down'}" onclick="closeCardMore();addScore(${g.id},${v})">${signedScore(v)}</button>`).join('')}
        </div>
        <div class="cmp-custom">
          <input type="number" class="card-custom-input" placeholder="分值" aria-label="自定义分值">
          <button type="button" class="primary cmp-submit" data-card-custom="${g.id}">记分</button>
        </div>
      </div>`;
  return `
  <div class="group-card" data-gid="${g.id}" style="--c:${esc(g.color)}">
    <div class="group-head">
      <span class="team-icon">${uiIcon('team')}</span>
      <button class="gname group-students-open" type="button" aria-haspopup="dialog"
        aria-label="打开${esc(g.name)}组员名单" title="${esc(g.name)} · 组员名单">${esc(g.name)}</button>
      <div class="group-meta">${rankBadge}<div class="group-tools">
        <button class="icon-btn drag-handle" drag-gid="${g.id}" title="长按拖拽调整顺序" aria-label="调整小组顺序">☰</button>
        <button class="icon-btn" onclick="renameGroup(${g.id})" title="编辑小组" aria-label="编辑小组">✎</button>
        <button class="icon-btn danger" onclick="delGroup(${g.id})" title="删除小组" aria-label="删除小组">✕</button>
      </div></div>
    </div>
    <div class="group-score-row"><div class="gscore">${g.score}</div></div>
    ${quickHTML}
  </div>`;
}

function renderBoard() {
  const cls = getCurrentClass();
  const title = $('#current-class-name');
  const board = $('#board');
  const addBtn = $('#btn-add-group');
  const resetBtn = $('#btn-reset');
  const manageBtn = $('#btn-manage-groups');
  const csBar = $('#class-score');
  openCardMoreGid = null;
  csBar.classList.toggle('disabled', !cls || !cls.groups.length);
  if (!cls) {
    title.textContent = '请选择班级';
    board.innerHTML = '<div class="empty">请先选择或新建一个班级</div>';
    addBtn.disabled = true;
    resetBtn.disabled = true;
    if (manageBtn) manageBtn.disabled = true;
    return;
  }
  title.textContent = cls.name;
  addBtn.disabled = false;
  resetBtn.disabled = false;
  if (manageBtn) manageBtn.disabled = !cls.groups.length;
  board.classList.toggle('managing', boardManaging && cls.groups.length > 0);
  if (!cls.groups.length) {
    board.innerHTML = '<div class="empty">这个班级还没有小组，点击「＋ 小组」添加</div>';
    return;
  }
  const ranks = schoolRankMap();
  board.innerHTML = cls.groups.map(g => groupCard(g, ranks)).join('');
}

// Monthly totals always come from the server; cumulative card scores remain unchanged.
let monthlyLeaderboard = null;
let monthlyRequest = 0;
let monthlyRefreshTimer = null;
let averageLeaderboard = null;
let averageRequest = 0;
function isPersonalLeaderboard() {
  return state.leaderboardSubject === 'personal';
}
function refreshPersonalLeaderboardView() {
  if (isPersonalLeaderboard()) renderLeaderboard();
}
function writeLeaderboard(el, html) {
  // Keep unchanged rows alive during polling, SSE updates and scope renders.
  if (el._leaderboardHTML !== html) { el.innerHTML = html; el._leaderboardHTML = html; }
  el._leaderboardOwner = state.user?.id;
  el.classList.remove('lb-loading');
  el.setAttribute('aria-busy', 'false');
}
function loadingLeaderboard(el, message, preserveRows = true) {
  // On a cold metric/month switch, retain the row layout but hide old numeric results.
  // Never retain names from a different account or an unverified startup snapshot.
  if (!preserveRows || !sessionVerified || el._leaderboardOwner !== state.user?.id || !el.querySelector('.lb-item')) {
    writeLeaderboard(el, '<div class="empty">' + esc(message) + '</div>');
  }
  el.classList.add('lb-loading');
  el.setAttribute('aria-busy', 'true');
}
function averageContext() {
  const period = state.leaderboardPeriod === 'history' ? 'history' : 'month';
  return { period, month: period === 'month' ? selectedLeaderboardMonth() : null, userId: state.user?.id };
}
function sameAverageContext(data, context) {
  return data && data.userId === context.userId && data.period === context.period && data.month === context.month;
}
async function refreshAverageLeaderboard() {
  const context = averageContext(), version = ++averageRequest;
  const query = new URLSearchParams({ period: context.period });
  if (context.month) query.set('month', context.month);
  try {
    const data = await api('/api/statistics/averages?' + query);
    if (version !== averageRequest || !sessionVerified || !sameAverageContext(context, averageContext())) return;
    averageLeaderboard = { ...data, ...context };
  } catch (e) {
    if (version !== averageRequest || !sessionVerified || !sameAverageContext(context, averageContext())) return;
    averageLeaderboard = sameAverageContext(averageLeaderboard, context) && averageLeaderboard.classes
      ? { ...averageLeaderboard, refreshError: e.message }
      : { ...context, error: e.message };
  }
  renderLeaderboard();
}
function setLeaderboardMetric(metric) {
  if (state.leaderboardMetric === metric) return;
  state.leaderboardMetric = metric;
  averageRequest++;
  renderLeaderboard();
  scheduleMonthlyLeaderboardRefresh();
}
function formalAverage(item) {
  const r = item.result;
  return item.quality?.can_compute && r.average !== null && Number.isFinite(r.average) &&
    Number.isSafeInteger(r.exact_ratio?.numerator) && Number.isSafeInteger(r.exact_ratio?.denominator) && r.exact_ratio.denominator > 0;
}
function compareAverages(a, b) {
  const validA = formalAverage(a), validB = formalAverage(b);
  if (!!validA !== !!validB) return validA ? -1 : 1;
  if (!validA) return 0;
  const x = a.result.exact_ratio, y = b.result.exact_ratio;
  const difference = BigInt(x.numerator) * BigInt(y.denominator) - BigInt(y.numerator) * BigInt(x.denominator);
  return difference > 0n ? -1 : difference < 0n ? 1 : 0;
}
function renderAverageLeaderboard(el) {
  const snapshot = averageLeaderboard;
  if (!sessionVerified || !sameAverageContext(snapshot, averageContext()) || snapshot.error) {
    if (sameAverageContext(snapshot, averageContext()) && snapshot.error) writeLeaderboard(el, '<div class="empty">' + esc(snapshot.error + '，稍后自动重试') + '</div>');
    else loadingLeaderboard(el, '正在同步课均积分…');
    return;
  }
  let items = [];
  for (const cls of state.classes) {
    const statistics = snapshot.classes.find(c => c.class_id === cls.id);
    if (!statistics) continue;
    if (state.leaderboardMode === 'classes') {
      items.push({ tag: cls.name, color: cls.groups[0]?.color || '#3b82f6', result: statistics, quality: statistics.quality });
    } else if (state.leaderboardMode === 'school' || cls.id === state.currentClassId) {
      for (const g of cls.groups) {
        const result = statistics.groups.find(row => row.group_id === g.id && !row.removed);
        if (result) items.push({ tag: state.leaderboardMode === 'school' ? cls.name + ' · ' + g.name : g.name, color: g.color, result, quality: statistics.quality });
      }
    }
  }
  if (!items.length) { writeLeaderboard(el, '<div class="empty">暂无统计对象</div>'); return; }
  items.sort(compareAverages);
  let last = null, rank = 0;
  writeLeaderboard(el, items.map((item, i) => {
    const r = item.result, valid = formalAverage(item);
    if (valid && (!last || compareAverages(last, item))) rank = i + 1;
    if (valid) last = item;
    return `<div class="lb-average-entry" data-average-ranked="${!!valid}">
      <div class="lb-item ${valid && rank <= 3 ? 'rank' + rank : ''}" style="--c:${esc(item.color)}">
        <span class="rank">${valid ? rank : '—'}</span><span class="dot"></span>
        <span class="lb-name" title="${esc(item.tag)}">${esc(item.tag)}</span>
        <span class="lb-score">${valid ? r.average.toFixed(2) + '<small>分/节</small>' : '<small>' + (r.lesson_count ? '待校正' : '无课堂') + '</small>'}</span>
      </div>
      </div>`;
  }).join(''));
}
function beijingMonth() {
  const parts = new Intl.DateTimeFormat('en', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' }).formatToParts(new Date());
  return parts.find(p => p.type === 'year').value + '-' + parts.find(p => p.type === 'month').value;
}
function selectedLeaderboardMonth() {
  return state.leaderboardPeriod === 'month' ? state.leaderboardMonth : beijingMonth();
}
function scheduleMonthlyLeaderboardRefresh() {
  if (!sessionVerified || !state.authed) return;
  // Invalidate an in-flight result immediately when newer scoring activity arrives.
  monthlyRequest++;
  averageRequest++;
  // Retain a matching snapshot while refreshing; invalidate only in-flight requests.
  if (!isPersonalLeaderboard() && state.leaderboardMetric === 'average') $('#leaderboard').setAttribute('aria-busy', 'true');
  clearTimeout(monthlyRefreshTimer);
  monthlyRefreshTimer = setTimeout(refreshMonthlyLeaderboard, 80);
}
async function refreshMonthlyLeaderboard() {
  if (!sessionVerified || !state.authed) return;
  const personal = isPersonalLeaderboard();
  if (!personal && state.leaderboardMetric === 'average') return refreshAverageLeaderboard();
  if (state.leaderboardPeriod === 'history') return;
  const month = selectedLeaderboardMonth();
  const userId = state.user?.id;
  const version = ++monthlyRequest;
  try {
    const query = new URLSearchParams({ month });
    if (personal) query.set('include_students', '1');
    const data = await api('/api/statistics/monthly?' + query);
    if (personal && !Array.isArray(data.student_scores)) throw new Error('暂时无法读取个人月度积分');
    if (version !== monthlyRequest || state.user?.id !== userId || !sessionVerified) return;
    monthlyLeaderboard = { ...data, userId };
    renderLeaderboard();
  } catch (e) {
    if (version !== monthlyRequest || state.user?.id !== userId || !sessionVerified) return;
    monthlyLeaderboard = { month, userId, error: e.message };
    renderLeaderboard();
  }
}
function setLeaderboardPeriod(period) {
  state.leaderboardPeriod = period;
  monthlyRequest++;
  renderLeaderboard();
  scheduleMonthlyLeaderboardRefresh();
}
function monthlyScore(group) {
  if (state.leaderboardPeriod === 'history') return group.score;
  return monthlyLeaderboard?.scores?.find(row => row.group_id === group.id)?.score || 0;
}

function rankItemHTML(item, rank) {
  return `
    <div class="lb-item ${rank <= 3 ? 'rank' + rank : ''}" style="--c:${esc(item.color)}">
      <span class="rank" aria-label="第 ${rank} 名">${RANK_MEDALS[rank - 1] || rank}</span>
      <span class="dot"></span>
      <span class="lb-name" title="${esc(item.tag)}">${esc(item.tag)}</span>
      <span class="lb-score">${item.score > 0 ? '+' : ''}${item.score}<small>分</small></span>
    </div>`;
}

function renderPersonalLeaderboard(el, cumulative) {
  const school = state.personalLeaderboardMode === 'school';
  const monthlyScores = new Map((monthlyLeaderboard?.student_scores || []).map(row => [row.student_id, row.score]));
  const classes = school ? state.classes : [getCurrentClass()].filter(Boolean);
  const items = classes.flatMap(cls => rosterStudents(cls).map(student => {
    const group = groupOf(cls, student.group_id);
    const groupName = group?.name || '未分组';
    return {
      tag: [student.name, ...(school ? [cls.name] : []), groupName].join(' · '),
      color: group?.color || '#64748b',
      score: (cumulative ? student.score : monthlyScores.get(student.id)) ?? 0,
    };
  }));
  if (!items.length) { writeLeaderboard(el, '<div class="empty">暂无学生</div>'); return; }
  items.sort((a, b) => b.score - a.score);
  let rank = 0;
  writeLeaderboard(el, items.map((item, index) => {
    if (item.score !== items[index - 1]?.score) rank = index + 1;
    return rankItemHTML(item, rank);
  }).join(''));
}

function renderLeaderboard() {
  const el = $('#leaderboard');
  const personal = isPersonalLeaderboard();
  const cumulative = state.leaderboardPeriod === 'history';
  const month = selectedLeaderboardMonth();
  $('#pane-leaderboard').classList.toggle('lb-personal', personal);
  $('#lb-metric-controls').classList.toggle('hidden', personal);
  $('#lb-classes-btn').classList.toggle('hidden', personal);
  if (personal) el.tabIndex = 0;
  else el.removeAttribute('tabindex');
  const mode = personal ? state.personalLeaderboardMode : state.leaderboardMode;
  for (const [selector, active] of [
    ['#lb-groups-btn', !personal], ['#lb-personal-btn', personal],
    ['#lb-class-btn', mode === 'class'], ['#lb-school-btn', mode === 'school'], ['#lb-classes-btn', mode === 'classes'],
  ]) {
    const button = $(selector);
    button.classList.toggle('on', active);
    button.setAttribute('aria-pressed', String(active));
  }
  $('#lb-current-btn').classList.toggle('on', state.leaderboardPeriod === 'current');
  $('#lb-current-btn').setAttribute('aria-pressed', String(state.leaderboardPeriod === 'current'));
  $('#lb-history-btn').setAttribute('aria-pressed', String(cumulative));
  $('#lb-history-btn').classList.toggle('on', cumulative);
  $('#lb-month').disabled = cumulative;
  if (!cumulative || !$('#lb-month').value) $('#lb-month').value = month;
  $('#lb-basis-hint').textContent = cumulative || personal ? '' : '小组卡片显示累计分';
  const monthLabel = `${month.slice(0, 4)}年${Number(month.slice(5))}月`;
  $('#lb-period-label').textContent = cumulative ? (personal ? '个人累计积分' : '累计积分') : `${monthLabel} · ${personal ? '个人净积分' : '净积分'}`;
  const averageMetric = state.leaderboardMetric === 'average';
  $('#lb-total-btn').classList.toggle('on', !averageMetric);
  $('#lb-average-btn').classList.toggle('on', averageMetric);
  $('#lb-total-btn').setAttribute('aria-pressed', String(!averageMetric));
  $('#lb-average-btn').setAttribute('aria-pressed', String(averageMetric));
  if (!personal && averageMetric) {
    $('#lb-period-label').textContent = (cumulative ? '历史' : monthLabel) + ' · 课均积分';
    $('#lb-basis-hint').textContent = '小组卡片显示累计分';
    renderAverageLeaderboard(el);
    return;
  }
  if (personal && !dataReady) {
    loadingLeaderboard(el, '正在同步学生名单…', false);
    return;
  }
  if (!cumulative) {
    const snapshot = monthlyLeaderboard;
    const matches = sessionVerified && snapshot?.month === month && snapshot?.userId === state.user?.id;
    if (!matches || snapshot.error || (personal && !Array.isArray(snapshot.student_scores))) {
      if (matches && snapshot.error) writeLeaderboard(el, '<div class="empty">' + esc(snapshot.error + '，稍后自动重试') + '</div>');
      else loadingLeaderboard(el, personal ? '正在同步个人月度积分…' : '正在同步月度积分…', !personal);
      return;
    }
  }
  if (personal) { renderPersonalLeaderboard(el, cumulative); return; }
  let items = [];
  let empty = '暂无小组';
  if (state.leaderboardMode === 'school') {
    state.classes.forEach(c => c.groups.forEach(g => items.push({ ...g, score: monthlyScore(g), tag: c.name + ' · ' + g.name })));
  } else if (state.leaderboardMode === 'classes') {
    // 班级排行：以整个班级为单位，班级分数 = 全班所有小组积分之和
    empty = '暂无班级';
    items = state.classes.map(c => ({
      id: 'c' + c.id,
      tag: c.name,
      color: (c.groups[0] && c.groups[0].color) || '#3b82f6',
      score: c.groups.reduce((sum, g) => sum + monthlyScore(g), 0),
    }));
  } else {
    const cls = getCurrentClass();
    if (cls) items = cls.groups.map(g => ({ ...g, score: monthlyScore(g), tag: g.name }));
  }
  if (!items.length) { writeLeaderboard(el, `<div class="empty">${empty}</div>`); return; }
  items.sort((a, b) => b.score - a.score);
  writeLeaderboard(el, items.map((item, index) => rankItemHTML(item, index + 1)).join(''));
}

function setLeaderboardSubject(subject) {
  if (state.leaderboardSubject === subject) return;
  state.leaderboardSubject = subject;
  const el = $('#leaderboard');
  el.scrollTop = 0;
  writeLeaderboard(el, '');
  renderLeaderboard();
  scheduleMonthlyLeaderboardRefresh();
}

function setLeaderboardMode(mode) {
  if (isPersonalLeaderboard()) state.personalLeaderboardMode = mode;
  else state.leaderboardMode = mode;
  $('#leaderboard').scrollTop = 0;
  renderLeaderboard();
}

function renderHistory() {
  const el = $('#history');
  const badge = $('#history-badge');
  if (!state.history.length) {
    el.innerHTML = '<div class="empty">暂无记分记录</div>';
    if (badge) { badge.textContent = ''; badge.classList.add('hidden'); }
    return;
  }
  // 全班加减分同一批次插入多条记录，这里合并成一条显示
  const items = [];
  state.history.forEach(h => {
    const prev = items[items.length - 1];
    if (h.batch_id && prev && prev.batch_id === h.batch_id) { prev.count++; return; }
    items.push({ ...h, count: 1 });
  });
  if (badge) {
    badge.textContent = items.length > 99 ? '99+' : String(items.length);
    badge.classList.remove('hidden');
  }
  el.innerHTML = items.map(h => {
    const base = h.batch_id ? `全班 · ${h.count}组` : h.group_name;
    const label = [h.student_name, h.class_name, base, h.applies_to_group === false && '仅个人'].filter(Boolean).join(' · ');
    return `
    <div class="hist-item">
      <span class="hist-delta ${h.delta > 0 ? 'pos' : 'neg'}">${h.delta > 0 ? '+' : ''}${h.delta}</span>
      <span class="hist-group${h.batch_id ? ' batch' : ''}" title="${esc(label)}">${esc(label)}</span>
      ${h.reason ? `<span class="hist-reason" title="${esc(h.reason)}">${esc(h.reason)}</span>` : ''}
      <span class="hist-time">${esc(h.created_at.slice(5, 16))}</span>
      <button type="button" class="history-undo" data-undo-id="${Number.isInteger(h.id) ? h.id : ''}" ${!Number.isInteger(h.id) || recordUndoBusy ? 'disabled' : ''} aria-label="撤销这条积分记录" title="${h.batch_id ? '撤销本次全班记分' : '撤销这条记分'}">撤销</button>
    </div>`;
  }).join('');
}

function renderProjector() {
  const cls = getCurrentClass();
  const el = $('#projector-board');
  const title = $('#projector-title');
  if (!cls) { title.textContent = '课堂小组积分'; el.innerHTML = ''; return; }
  title.textContent = cls.name;
  if (!cls.groups.length) { el.innerHTML = '<div class="empty">暂无小组</div>'; return; }
  // Projector board lists groups in their fixed custom order (backend returns sort_order), not by score.
  const order = cls.groups;
  const keepScroll = el.scrollTop;   // 重建时保留滚动位置，避免卡片在手指底下移位
  el.innerHTML = order.map(g => `
    <div class="proj-card" data-gid="${g.id}" style="--c:${esc(g.color)}">
      <div class="p-name">${esc(g.name)}</div>
      <div class="p-score">${g.score}</div>
      <div class="p-actions">
        <button class="pbtn plus" data-gid="${g.id}" data-delta="1" title="加 1 分">+1</button>
        <button class="pbtn minus" data-gid="${g.id}" data-delta="-1" title="减 1 分">-1</button>
      </div>
    </div>`).join('');
  el.scrollTop = keepScroll;
}

// 只更新一个小组的分数，不重建整个看板（重建会丢焦点、引发布局抖动）
function setGroupScore(gid, score, rerender = true) {
  const g = findGroup(gid);
  if (g) g.score = score;
  const el = document.querySelector('#board .group-card[data-gid="' + gid + '"] .gscore');
  if (el) el.textContent = score;
  // 名单窗口开着的话，组头上的「小组分」也跟着变，但不动名单本身
  const pill = document.querySelector('#roster-body .roster-group[data-gid="' + gid + '"] .rg-score');
  if (pill) pill.textContent = '小组分 ' + score;
  if (groupStudentsId === gid) $('#group-students-score').textContent = score;
  if (rerender) refreshScoreViews();
}
function setGroupScores(list) {
  (list || []).forEach(s => setGroupScore(s.id, s.score, false));
  refreshScoreViews();
}
function prependHistoryLocal(entry) {
  if (Number.isInteger(entry.id)) state.history = state.history.filter(h => h.id !== entry.id);
  state.history.unshift(entry);
  if (state.history.length > 100) state.history.length = 100;
  renderHistory();
}

// 登录、重连、记分或收到其他设备的变更后，旧请求不能再覆盖当前分数和历史。
let dashboardRevision = 0;
let activeScores = 0;
let refreshing = false;
let refreshQueued = false;
let lastRefreshAt = 0;

const STARTUP_USER_KEY = 'jiafen.startup.user.v1';
const STARTUP_DATA_PREFIX = 'jiafen.startup.data.v1.';
function clearStartupSnapshot() {
  try {
    const id = localStorage.getItem(STARTUP_USER_KEY);
    if (id) localStorage.removeItem(STARTUP_DATA_PREFIX + id);
    localStorage.removeItem(STARTUP_USER_KEY);
  } catch (_) {}
}
function readStartupSnapshot(userId) {
  try {
    const id = userId == null ? localStorage.getItem(STARTUP_USER_KEY) : String(userId);
    if (!id) return null;
    const saved = JSON.parse(localStorage.getItem(STARTUP_DATA_PREFIX + id) || 'null');
    if (!saved || typeof saved.at !== 'number' || String(saved.user?.id) !== id || !Array.isArray(saved.classes) ||
        !Array.isArray(saved.history) || Date.now() - saved.at > 7 * 86400000) return null;
    return saved;
  } catch (_) { return null; }
}
function saveStartupSnapshot(user, classes, history) {
  if (!user || user.id == null) return;
  try {
    // 只存展示所需的账号字段和服务器确认的数据，不保存密码或会话凭据。
    const displayUser = { id: user.id, username: user.username, display_name: user.display_name };
    localStorage.setItem(STARTUP_DATA_PREFIX + user.id, JSON.stringify({
      user: displayUser, classes, history, at: Date.now(),
    }));
    localStorage.setItem(STARTUP_USER_KEY, String(user.id));
  } catch (_) {}
}
function scheduleStartupSnapshot() {
  // 等调用方处理完服务器响应再保存，不把未确认的乐观加分写进启动快照。
  setTimeout(() => {
    if (sessionVerified && dataReady && !pendingOps && !pendingDeltas.size && !refreshQueued && !refreshing) {
      saveStartupSnapshot(state.user, state.classes, state.history);
    }
  }, 0);
}
function renderDashboard() {
  renderSidebar();
  renderMobileClassSelect();
  renderBoard();
  renderLeaderboard();
  renderHistory();
  renderProjector();
  renderGroupStudents();
  refreshOpenStudentHistories();
}
function showStartupSnapshot(saved) {
  state.user = saved.user;
  state.classes = saved.classes;
  state.history = saved.history;
  state.currentClassId = loadSel(saved.user.id);
  showApp();
  renderAccount();
  renderDashboard();
  renderSyncStatus();
}

// 还没得到服务端确认的加减分：gid -> 净增量。
// 服务器确认一次记分后，界面仍保留其他尚未完成的点击。
const pendingDeltas = new Map();
function addPendingDelta(gid, delta) {
  pendingDeltas.set(gid, (pendingDeltas.get(gid) || 0) + delta);
}
function dropPendingDelta(gid, delta) {
  const left = (pendingDeltas.get(gid) || 0) - delta;
  if (left) pendingDeltas.set(gid, left);
  else pendingDeltas.delete(gid);
  return pendingDeltas.get(gid) || 0;
}
async function refresh() {
  // 已有请求在跑时排队一次，而不是直接丢弃（连点时不再漏掉最新状态）
  if (!sessionVerified) return;
  if (refreshing || activeScores) { refreshQueued = true; return; }
  if (state.dragActive) { state.pendingRefresh = true; return; }
  refreshing = true;
  const revision = dashboardRevision;
  const requestedUser = state.user;
  const requestedClassId = state.currentClassId;
  try {
    const [classes, history] = await Promise.all([
      api('/api/classes'),
      api('/api/history'),
    ]);
    // 退出或切换账号后，不能把旧请求的结果画到新账号的界面。
    if (!sessionVerified || !state.user || state.user !== requestedUser) return;
    if (revision !== dashboardRevision) { refreshQueued = true; return; }
    if (!Array.isArray(classes) || !Array.isArray(history)) return;
    saveStartupSnapshot(state.user, classes, history);
    state.classes = classes;
    state.history = history;
    if (state.currentClassId === requestedClassId && !getCurrentClass()) state.currentClassId = null;
    saveSel();
    lastRefreshAt = Date.now();
    dataReady = true;
    scheduleMonthlyLeaderboardRefresh();
    renderDashboard();
    document.dispatchEvent(new Event('jiafen:lessons'));
    renderSyncStatus();
    // 名单不进分数刷新链路：只有名单本身变了才重画，且拖拽中绝不重建 DOM
    if (state.rosterOpen && !state.dragActive && rosterSig(getCurrentClass()) !== state.rosterSig) renderRoster();
  } catch (e) { /* 忽略瞬时错误 */ } finally {
    refreshing = false;
    if (refreshQueued) { refreshQueued = false; refresh(); }
  }
}

// 切回本页/重新聚焦时对账一次，避免长时间不刷新造成状态漂移
function reconcileIfStale() {
  recoverConnection();
  if (!state.authed || !connectionHealthy() || !dataReady) return;
  // 手正在屏幕上操作时先别刷，否则重建会把「按下的那一次点击」吞掉
  if (Date.now() - lastInteractAt < 1500) return;
  if (Date.now() - lastRefreshAt > 20000) refresh();
}

// ---------------- 操作 ----------------
// 播报设备故障不能触发记分失败的回滚逻辑。
function announceConfirmedScore(label, delta) {
  try { announceScore(label, delta); } catch (error) { console.warn('记分已保存，语音播报失败', error); }
}

// 记分：先在界面显示变动，服务器确认后再播报。
async function addScore(gid, delta, reason = '', studentId = null) {
  if (!allowOperation()) return;
  const g = findGroup(gid);
  if (!g) { alert('小组不存在，请刷新页面'); return; }
  const student = studentId === null ? null : findStudent(studentId);
  if (studentId !== null && student?.stu.group_id !== gid) {
    alert('学生已不在这个小组，请刷新名单后重试');
    return;
  }
  if (student && pendingStudentScores.has(studentId)) return;
  if (student) {
    pendingStudentScores.add(studentId);
    renderGroupStudentPoints();
  }
  const user = state.user;
  const prev = g.score;
  if (!student) {
    addPendingDelta(gid, delta);
    setGroupScore(gid, prev + delta);
  }
  try {
    const res = await api('/api/score', {
      method: 'POST',
      body: { group_id: gid, delta, reason, client: CLIENT_ID, ...(student ? { student_id: studentId } : {}) },
    });
    const stillPending = student ? (pendingDeltas.get(gid) || 0) : dropPendingDelta(gid, delta);
    if (state.user !== user) return;
    announceConfirmedScore(g.name + (student?.stu.name || ''), delta);
    if (typeof res.score === 'number' && res.applies_to_group !== false) setGroupScore(gid, res.score + stillPending);
    if (student) setPersonalScore(studentId, res.student_score);
    const cls = findClassOfGroup(gid);
    prependHistoryLocal({
      id: res.transaction_id || ('local-' + Date.now()), delta, reason, created_at: localStamp(),
      group_id: gid, batch_id: null, group_name: g.name,
      class_name: cls ? cls.name : '',
      student_name: res.student_name || '',
      applies_to_group: res.applies_to_group,
    });
  } catch (e) {
    if (!student) dropPendingDelta(gid, delta);
    if (state.user !== user) return;
    if (!student) setGroupScore(gid, (findGroup(gid)?.score ?? prev + delta) - delta);
    if (student) void syncClassRoster(student.cls.id);
    alert(e.message);
  } finally {
    if (student) {
      pendingStudentScores.delete(studentId);
      renderGroupStudentPoints();
    }
  }
}
// 全班加减分：本班每个小组同时加减同一个分值
async function addClassScore(delta, reason = '') {
  if (!allowOperation()) return;
  const user = state.user;
  const cls = getCurrentClass();
  if (!cls) { alert('请先选择班级'); return; }
  if (!cls.groups.length) { alert('这个班级还没有小组'); return; }
  const prev = cls.groups.map(g => ({ id: g.id, score: g.score }));
  cls.groups.forEach(g => addPendingDelta(g.id, delta));
  cls.groups.forEach(g => setGroupScore(g.id, g.score + delta, false));
  refreshScoreViews();
  try {
    const res = await api('/api/classes/' + cls.id + '/score', {
      method: 'POST',
      body: { delta, reason, client: CLIENT_ID },
    });
    cls.groups.forEach(g => dropPendingDelta(g.id, delta));
    if (state.user !== user) return;
    announceConfirmedScore('全班', delta);
    if (Array.isArray(res.scores)) {
      setGroupScores(res.scores.map(s => ({ id: s.id, score: s.score + (pendingDeltas.get(s.id) || 0) })));
    }
    if (res.student_scores?.length) setClassStudentScores(cls.id, res.student_scores);
    const batchId = res.batch_id || ('local-' + Date.now());
    const stamp = localStamp();
    const entries = cls.groups.map(g => ({
      id: res.transaction_ids?.[g.id] || ('local-' + g.id + '-' + stamp), delta, reason, created_at: stamp,
      group_id: g.id, batch_id: batchId, group_name: g.name, class_name: cls.name,
    }));
    entries.reverse().forEach(prependHistoryLocal);
  } catch (e) {
    cls.groups.forEach(g => dropPendingDelta(g.id, delta));
    if (state.user !== user) return;
    prev.forEach(p => setGroupScore(p.id, p.score, false));
    refreshScoreViews();
    alert(e.message);
  }
}
function applyClassCustom() {
  const input = $('#class-amount');
  const amt = input.value.trim();
  if (!amt) { alert('请输入分值'); return; }
  const v = parseInt(amt, 10);
  if (isNaN(v) || v === 0) { alert('请输入有效的分值'); return; }
  addClassScore(v);
  input.value = '';
}
let recordUndoBusy = false;
function historyUndoDescription(h) {
  const subject = h.batch_id ? '全班' : [h.group_name || '小组', h.student_name].filter(Boolean).join(' · ');
  return `${h.class_name || ''} ${subject} · ${h.created_at} · ${signedScore(h.delta)}分`;
}
async function undoHistoryRecord(id, description, batch = false) {
  if (recordUndoBusy || !Number.isInteger(id) || id <= 0) return false;
  const detail = batch ? '\n这条属于全班记分，将撤销本次整批操作。' : '';
  if (!confirm('确认撤销这条积分记录？\n' + description + detail)) return false;
  recordUndoBusy = true; renderHistory();
  try {
    const res = await api('/api/transactions/' + id + '/undo', { method: 'POST', body: { client: CLIENT_ID } });
    if (Array.isArray(res.scores)) setGroupScores(res.scores);
    await refresh();
    return true;
  } catch (e) {
    alert(e.message); await refresh(); return false;
  } finally { recordUndoBusy = false; renderHistory(); }
}
async function doUndo() {
  const last = state.history[0];
  if (!last) { alert('没有可撤销的记录'); return; }
  if (!Number.isInteger(last.id)) { await refresh(); alert('正在核对记分记录，请稍后重试'); return; }
  return undoHistoryRecord(last.id, historyUndoDescription(last), !!last.batch_id);
}

function openReset() {
  const cls = getCurrentClass();
  if (!cls) return;
  $('#reset-class-name').textContent = cls.name;
  $('#reset-pw').value = '';
  $('#reset-err').textContent = '';
  $('#reset-modal').classList.remove('hidden');
  setTimeout(() => { try { $('#reset-pw').focus(); } catch (_) {} }, 60);
}
function closeReset() {
  $('#reset-modal').classList.add('hidden');
}
async function confirmReset() {
  const cls = getCurrentClass();
  if (!cls) return;
  const pw = $('#reset-pw').value;
  try {
    await api('/api/classes/' + cls.id + '/reset', { method: 'POST', body: { password: pw } });
    $('#reset-pw').value = '';
    closeReset();
    await refresh();
  } catch (e) {
    $('#reset-err').textContent = e.message;
  }
}

// ---------------- 班级/小组管理 ----------------
async function createClass() {
  const input = $('#class-name');
  const name = input.value.trim();
  if (!name) return;
  try {
    const res = await api('/api/classes', { method: 'POST', body: { name } });
    input.value = '';
    selectClass(res.id);
    closeMobileClassPanel();
  } catch (e) { alert(e.message); }
}
async function renameClass(id) {
  const cls = state.classes.find(c => c.id === id);
  const name = prompt('重命名班级', cls ? cls.name : '');
  if (name === null) return;
  try {
    await api('/api/classes/' + id, { method: 'PATCH', body: { name: name.trim() } });
    await refresh();
  } catch (e) { alert(e.message); }
}
async function delClass(id) {
  const cls = state.classes.find(c => c.id === id);
  if (!confirm('确定删除班级「' + (cls ? cls.name : '') + '」？该班级的小组和记分也会被清空。')) return;
  try {
    await api('/api/classes/' + id, { method: 'DELETE' });
    if (state.currentClassId === id) { state.currentClassId = null; saveSel(); }
    await refresh();
  } catch (e) { alert(e.message); }
}
let groupCreateTarget = null;
let groupCreateBusy = false;
function createGroup() {
  const cls = getCurrentClass();
  if (!cls) return;
  groupCreateTarget = { classId: cls.id, userId: state.user?.id };
  $('#group-create-class').textContent = cls.name;
  let number = cls.groups.length + 1;
  while (cls.groups.some(g => g.name === '第' + number + '组')) number++;
  $('#group-create-name').value = '第' + number + '组';
  $('#group-create-error').textContent = '';
  $('#group-create-modal').classList.remove('hidden');
  $('#group-create-name').focus();
  $('#group-create-name').select();
}
function closeGroupCreate() {
  if (groupCreateBusy) return;
  $('#group-create-modal').classList.add('hidden');
  groupCreateTarget = null;
  $('#btn-add-group').focus();
}
async function saveGroupCreate(event) {
  event.preventDefault();
  if (groupCreateBusy || !groupCreateTarget) return;
  const target = groupCreateTarget;
  const name = $('#group-create-name').value.trim();
  if (!name) { $('#group-create-error').textContent = '请输入小组名称'; $('#group-create-name').focus(); return; }
  if (target.userId !== state.user?.id || !state.classes.some(c => c.id === target.classId)) {
    $('#group-create-error').textContent = '当前班级已变化，请关闭后重新添加'; return;
  }
  groupCreateBusy = true;
  $('#group-create-save').disabled = true;
  $('#group-create-error').textContent = '';
  try {
    await api('/api/classes/' + target.classId + '/groups', { method: 'POST', body: { name, color: pickColor() } });
    // The server response confirms creation before the dialog closes.
    groupCreateBusy = false;
    closeGroupCreate();
    await refresh();
  } catch (e) {
    $('#group-create-error').textContent = e.message;
  } finally {
    groupCreateBusy = false;
    $('#group-create-save').disabled = false;
  }
}

async function renameGroup(id) {
  const g = state.classes.flatMap(c => c.groups).find(x => x.id === id);
  const name = prompt('重命名小组', g ? g.name : '');
  if (name === null) return;
  try {
    await api('/api/groups/' + id, { method: 'PATCH', body: { name: name.trim() } });
    await refresh();
  } catch (e) { alert(e.message); }
}
async function delGroup(id) {
  const g = state.classes.flatMap(c => c.groups).find(x => x.id === id);
  if (!confirm('确定删除小组「' + (g ? g.name : '') + '」？')) return;
  try {
    await api('/api/groups/' + id, { method: 'DELETE' });
    await refresh();
  } catch (e) { alert(e.message); }
}

// ---------------- 备份 & 菜单 ----------------
function closeBackupMenu(restoreFocus = false) {
  const menu = $('#backup-menu');
  if (!menu || menu.classList.contains('hidden')) return;
  menu.classList.add('hidden');
  $('#btn-backup')?.setAttribute('aria-expanded', 'false');
  if (restoreFocus) $('#btn-backup')?.focus();
}

function toggleBackupMenu() {
  closeBoardMoreMenu();
  const opening = $('#backup-menu').classList.contains('hidden');
  $('#backup-menu').classList.toggle('hidden', !opening);
  $('#btn-backup').setAttribute('aria-expanded', String(opening));
}

function closeBoardMoreMenu(restoreFocus = false) {
  const menu = $('#board-more-menu');
  if (!menu || menu.classList.contains('hidden')) return;
  menu.classList.add('hidden');
  $('#btn-board-more')?.setAttribute('aria-expanded', 'false');
  if (restoreFocus) $('#btn-board-more')?.focus();
}

function toggleBoardMoreMenu() {
  closeBackupMenu();
  const opening = $('#board-more-menu').classList.contains('hidden');
  $('#board-more-menu').classList.toggle('hidden', !opening);
  $('#btn-board-more').setAttribute('aria-expanded', String(opening));
}

// Android WebView 无法直接下载 blob。只在支持该协议的 App 中调用系统分享。
function shareAndroidFile(format, content) {
  if (!inAndroidApp()) return false;
  globalThis.ReactNativeWebView.postMessage(JSON.stringify({ type: 'share-file', format, content }));
  return true;
}

async function doExport() {
  try {
    const data = await api('/api/export');
    const json = JSON.stringify(data, null, 2);
    if (shareAndroidFile('json', json)) return;
    const blob = new Blob([json], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = '课堂积分备份_' + new Date().toISOString().slice(0, 10) + '.json';
    a.click();
    URL.revokeObjectURL(url);
  } catch (e) { alert(e.message); }
}
function doImport() { $('#import-file').click(); }
async function handleImportFile(e) {
  const file = e.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    if (!confirm('导入会覆盖当前所有数据，确定继续？')) { e.target.value = ''; return; }
    await api('/api/import', { method: 'POST', body: data });
    state.currentClassId = null;
    saveSel();
    await refresh();
  } catch (err) { alert('导入失败：' + err.message); }
  e.target.value = '';
}

// ---------------- 登录/SSE ----------------
async function doLogin() {
  const username = $('#login-name').value.trim();
  const pw = $('#login-pw').value;
  if (!username || !pw) { $('#login-err').textContent = '请输入用户名和密码'; return; }
  try {
    const res = await api('/api/login', { method: 'POST', body: { username, password: pw } });
    state.user = res.user || null;
    $('#login-pw').value = '';   // 登录成功后立刻清空，别把密码留在输入框里
    await bootstrap(res.current_class_id);
  } catch (e) { $('#login-err').textContent = e.message; }
}

async function doLogout() {
  closeAccount();   // 退出入口在账号弹窗里，顺手把弹窗关掉
  try { await api('/api/logout', { method: 'POST' }); } catch (e) {}
  showLogin();
}

// ---------------- 账号 ----------------
function renderAccount() {
  const u = state.user;
  const who = $('#who');
  if (who) who.textContent = u ? (u.display_name || u.username) : '';
}

function openAccount() {
  const u = state.user;
  $('#account-err').textContent = '';
  $('#pw-old').value = '';
  $('#pw-new').value = '';
  $('#profile-name').value = u ? (u.display_name || '') : '';
  $('#account-me').textContent = u
    ? `当前账号：${u.display_name || u.username}（${u.username}）`
    : '';
  renderAccount();
  $('#account-modal').classList.remove('hidden');
}
function closeAccount() {
  $('#account-modal').classList.add('hidden');
}

async function saveMyPassword() {
  const oldPw = $('#pw-old').value, newPw = $('#pw-new').value;
  if (!oldPw || !newPw) { $('#account-err').textContent = '请填写当前密码和新密码'; return; }
  try {
    await api('/api/me/password', { method: 'POST', body: { old_password: oldPw, new_password: newPw } });
    $('#pw-old').value = '';
    $('#pw-new').value = '';
    $('#account-err').textContent = '密码已更新';
  } catch (e) { $('#account-err').textContent = e.message; }
}

async function saveProfile() {
  const display_name = $('#profile-name').value.trim();
  try {
    const user = state.user;
    const res = await api('/api/me/profile', { method: 'POST', body: { display_name } });
    if (!user || user !== state.user) return;
    user.display_name = res.display_name;
    renderAccount();
    openAccount();
    $('#account-err').textContent = '显示名已更新';
  } catch (e) { $('#account-err').textContent = e.message; }
}

let es = null;
let sseCursor = '';
let voiceCursor = null;
let lastSeq = 0;
let lastSseAt = 0;
let lastSseAttemptAt = 0;
let sseRetry = null;
let sseWatchdog = null;
const handledSseEvents = new Set();
let sseConnected = false;
let pendingOps = 0;

function renderSyncStatus() {
  let cls = 'synced', text = '已同步', title = '实时同步已连接';
  if (!sessionVerified || !dataReady || !connectionHealthy()) { cls = 'offline'; text = '未同步'; title = '正在后台连接并核对数据，当前显示的内容可能尚未更新'; }
  else if (pendingOps > 0) { cls = 'syncing'; text = '同步中…'; title = '正在保存到服务器'; }
  document.querySelectorAll('.sync-status').forEach(el => {
    el.className = 'sync-status ' + cls;
    el.textContent = text;
    el.title = title;
  });
}

function rememberSseEvent(eventId) {
  if (!eventId) return true;
  if (handledSseEvents.has(eventId)) return false;
  handledSseEvents.add(eventId);
  if (handledSseEvents.size > 256) handledSseEvents.delete(handledSseEvents.values().next().value);
  return true;
}

function sseIsStalled() {
  return Date.now() - Math.max(lastSseAt, lastSseAttemptAt) > 35000;
}

function connectionHealthy() {
  return navigator.onLine !== false && sseConnected && es?.readyState === 1 && !sseIsStalled();
}

function disconnectStream() {
  clearTimeout(sseRetry);
  sseRetry = null;
  if (es) es.close();
  es = null;
  sseConnected = false;
  dashboardRevision++;
  renderSyncStatus();
}

// 定时器、页面交互、前后台切换和原生壳共用同一个重连入口。
function recoverConnection() {
  if (document.hidden || navigator.onLine === false) return;
  if (!sessionVerified) {
    if (state.user && startupCheckingEnabled && Date.now() - lastSessionAttemptAt >= 5000) void verifyStartupSession();
    return;
  }
  if (!state.authed || sseRetry || connectionHealthy()) return;
  // 正在建连时，触摸、聚焦和唤醒信号都不能抢先关闭这条连接。
  if (es && es.readyState !== 2 && Date.now() - lastSseAttemptAt < 15000) return;
  openSSE();
}

function openSSE() {
  clearTimeout(sseRetry);
  sseRetry = null;
  if (es) es.close();
  sseConnected = false;
  renderSyncStatus();
  lastSseAttemptAt = Date.now();
  const query = new URLSearchParams({ voice_after: String(voiceCursor ?? 'latest') });
  if (sseCursor) query.set('after', sseCursor);
  const source = new EventSource('/api/events?' + query);
  es = source;
  const rememberCursor = (ev) => {
    if (ev.lastEventId) sseCursor = ev.lastEventId;
    lastSseAt = Date.now();
  };

  source.addEventListener('connected', (ev) => {
    if (source !== es) return;
    rememberCursor(ev);
    dashboardRevision++;
    dataReady = false;
    sseConnected = true;
    renderSyncStatus();
    let d = {};
    try { d = JSON.parse(ev.data || '{}'); } catch (_) { d = {}; }
    if (typeof d.seq === 'number') lastSeq = d.seq;
    // 首次连接与重连都对账一次，确保连接建立前后的变更不漏
    refresh();
    refreshRewards();
  });

  source.addEventListener('update', (ev) => {
    if (source !== es) return;
    let data;
    try { data = JSON.parse(ev.data); } catch (_) { return; }
    const eventId = ev.lastEventId || (typeof data.seq === 'number' ? data.seq + ':' + (data.time || '') : '');
    if (!rememberSseEvent(eventId)) return;
    rememberCursor(ev);
    let needsReconcile = false;
    if (typeof data.seq === 'number') {
      // 全局序号还包含别的账号的改动。跳号只触发对账，当前事件仍照常处理。
      needsReconcile = !!lastSeq && (data.seq > lastSeq + 1 || data.seq < lastSeq);
      lastSeq = data.seq;
    }
    sseConnected = true;
    renderSyncStatus();
    dashboardRevision++;
    if (activeScores && data.client !== CLIENT_ID) refreshQueued = true;
    handleRemoteUpdate(data);
    scheduleStartupSnapshot();
    if (needsReconcile) refresh();
  });

  source.addEventListener('score_replay', (ev) => {
    if (source !== es || !rememberSseEvent(ev.lastEventId)) return;
    let data;
    try { data = JSON.parse(ev.data); } catch (_) { return; }
    rememberCursor(ev);
    if (data.client !== CLIENT_ID) announceRemoteScore(data);
  });

  source.addEventListener('score_voice', ev => {
    if (source !== es) return;
    receiveRemoteVoice(JSON.parse(ev.data));
  });

  source.addEventListener('voice_cursor', ev => {
    if (source !== es) return;
    const { voice_id: id } = JSON.parse(ev.data);
    if (Number.isSafeInteger(id) && id >= (voiceCursor ?? 0)) {
      voiceCursor = id;
      saveScoreVoiceState();
    }
  });

  source.addEventListener('ping', () => {
    if (source !== es) return;
    lastSseAt = Date.now();
    sseConnected = true;
    renderSyncStatus();
  });

  source.onerror = () => {
    if (source !== es) return;
    // 浏览器可能已读到事件编号，但尚未把事件交给页面。用页面处理到的编号重连。
    disconnectStream();
    if (navigator.onLine === false || document.hidden) return;
    sseRetry = setTimeout(() => {
      sseRetry = null;
      recoverConnection();
    }, 2000);
  };
}

function startSseWatchdog() {
  if (sseWatchdog) return;
  sseWatchdog = setInterval(recoverConnection, 5000);
  window.addEventListener('offline', disconnectStream);
  document.addEventListener('touchstart', recoverConnection, { passive: true });
  document.addEventListener('scroll', recoverConnection, { passive: true, capture: true });
}

// 新版 App 仅转发前台检查，不再单独重建 EventSource 或包装记分函数。
window.jiafenRecoverConnection = recoverConnection;

// 只同步一个班的名单（别的设备加/改/删/排序时用），不重建记分板和历史
async function syncClassRoster(cid) {
  if (!cid) { refresh(); return; }
  const userId = state.user?.id;
  try {
    const list = await api(`/api/classes/${cid}/students`);
    if (!sessionVerified || state.user?.id !== userId) return;
    const cls = state.classes.find(c => c.id === cid);
    if (cls) cls.students = list;
    renderSidebar();
    renderGroupStudents();
    refreshPersonalLeaderboardView();
    if (state.rosterOpen && state.currentClassId === cid
        && rosterSig(getCurrentClass()) !== state.rosterSig) renderRoster();
  } catch (e) { refresh(); }
}

// 其它设备的改动：能局部更新就局部更新，只有结构性变化才整页重新拉取
function announceRemoteScore(data, voiceId = null) {
  const name = data.kind === 'class_score'
    ? '全班'
    : (data.group_name || findGroup(data.group_id)?.name || '小组') + (data.student_name || '');
  announceScore(name, data.delta, voiceId);
}

function receiveRemoteVoice(data) {
  const id = data.voice_id;
  if (!Number.isSafeInteger(id)) {
    if (data.client !== CLIENT_ID) announceRemoteScore(data);
    return;
  }
  if (id <= (voiceCursor ?? 0)) return;
  voiceCursor = id;
  if (data.client !== CLIENT_ID) announceRemoteScore(data, id);
  saveScoreVoiceState();
}

function handleRemoteUpdate(data) {
  const fromThisPage = data.client && data.client === CLIENT_ID;
  if (data.kind === 'score' || data.kind === 'class_score') receiveRemoteVoice(data);
  if (data.kind === 'settings') { invalidateAverageSettings(); return; }
  if (typeof document !== 'undefined') document.dispatchEvent(new CustomEvent('jiafen:lessons', { detail: data }));
  if (typeof scheduleMonthlyLeaderboardRefresh === 'function') scheduleMonthlyLeaderboardRefresh();
  if (data.kind === 'lessons') return;
  if (state.rewardOpen && !fromThisPage) refreshRewards();
  if (fromThisPage) return;   // 自己的改动已本地生效
  if (data.kind === 'archives') {
    document.dispatchEvent(new Event('jiafen:archives'));
    return;
  }
  if (data.kind === 'score' && typeof data.score === 'number') {
    if (data.applies_to_group !== false) setGroupScore(data.group_id, data.score);
    const g = findGroup(data.group_id);
    const cls = findClassOfGroup(data.group_id);
    if (Number.isInteger(data.student_id)) setPersonalScore(data.student_id, data.student_score);
    const groupName = data.group_name || g?.name || '';
    prependHistoryLocal({
      id: data.transaction_id || ('remote-' + Date.now() + '-' + data.group_id), delta: data.delta,
      reason: data.reason || '', created_at: data.at || localStamp(),
      group_id: data.group_id, batch_id: null,
      group_name: groupName, class_name: cls ? cls.name : '',
      student_name: data.student_name || '',
      applies_to_group: data.applies_to_group,
    });
    return;
  }
  if (data.kind === 'class_score' && Array.isArray(data.scores)) {
    setGroupScores(data.scores);
    if (data.student_scores?.length) setClassStudentScores(data.class_id, data.student_scores);
    const stamp = data.at || localStamp();
    const cls = state.classes.find(c => c.id === data.class_id);
    const entries = data.scores.map(s => {
      const g = findGroup(s.id);
      return {
        id: data.transaction_ids?.[s.id] || ('remote-' + s.id + '-' + stamp), delta: data.delta,
        reason: data.reason || '', created_at: stamp,
        group_id: s.id, batch_id: data.batch_id || ('remote-' + stamp),
        group_name: g ? g.name : '', class_name: cls ? cls.name : '',
      };
    });
    entries.reverse().forEach(prependHistoryLocal);
    return;
  }
  if (data.kind === 'undo') {
    if (Array.isArray(data.scores)) setGroupScores(data.scores);
    refresh();   // 历史记录需要对账
    return;
  }
  if (data.kind === 'roster') {
    // 别的设备改了名单：只拉这个班的名单，不重建看板和历史
    if (data.groups_changed) { refresh(); return; }
    syncClassRoster(data.class_id);
    return;
  }
  refresh();
}
async function bootstrap(currentClassId = null) {
  startupCheckingEnabled = false;
  sessionVerified = true;
  dataReady = false;
  state.authed = true;
  try {
    if (localStorage.getItem(STARTUP_USER_KEY) !== String(state.user?.id)) {
      localStorage.removeItem(STARTUP_USER_KEY);
    }
  } catch (_) {}
  const saved = readStartupSnapshot(state.user?.id);
  state.classes = saved?.classes || [];
  state.history = saved?.history || [];
  showApp();
  renderAccount();
  state.currentClassId = currentClassId ?? loadSel(state.user?.id);
  renderDashboard();
  renderSyncStatus();
  restoreScoreVoiceState();
  startSseWatchdog();
  recoverConnection();
  void refresh();
}
let checkingSession = false;
let lastSessionAttemptAt = 0;
async function verifyStartupSession() {
  if (!startupCheckingEnabled || checkingSession || sessionVerified || document.hidden) return;
  checkingSession = true;
  lastSessionAttemptAt = Date.now();
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch('/api/me', { cache: 'no-store', signal: controller.signal });
    if (!startupCheckingEnabled || sessionVerified) return;
    if (response.status === 401) { showLogin(); return; }
    if (!response.ok) throw new Error('登录检查暂未完成');
    const m = await response.json();
    if (!startupCheckingEnabled || sessionVerified) return;
    if (m.authed) { state.user = m.user || null; await bootstrap(m.current_class_id); }
    else showLogin();
  } catch (e) {
    // 网络暂时不可用时保留已显示的界面，以「未同步」提示，稍后继续检查。
    renderSyncStatus();
  } finally {
    clearTimeout(timeout);
    checkingSession = false;
  }
}
async function init() {
  const saved = readStartupSnapshot();
  if (saved) showStartupSnapshot(saved);
  else { showApp(); renderSyncStatus(); }
  void verifyStartupSession();
  setInterval(() => {
    if (document.hidden || navigator.onLine === false) return;
    if (sessionVerified && !dataReady && !refreshing) void refresh();
    else void verifyStartupSession();
  }, 5000);
  window.addEventListener('online', verifyStartupSession);
  document.addEventListener('visibilitychange', verifyStartupSession);
}

// ---------------- 投屏 ----------------
function openProjector() {
  if (activeWorkspaceView === 'conduct') switchWorkspaceView('board');
  renderProjector();
  $('#projector').classList.remove('hidden');
  setThemeColor(true);
}
function closeProjector() {
  $('#projector').classList.add('hidden');
  setThemeColor(false);
}

// 投屏卡片上的 +1 / -1：按下时先记住「哪个按钮、在什么位置」，抬起时再按坐标重新找按钮。
// 这样即使按下和抬起之间卡片被重建（后台对账刷新、别台设备推送），这一次点击也不会丢，
// 同时用位移阈值把「滑动/拖拽」排除在外，不会误记分。
let projPress = null;
let lastInteractAt = 0;

function noteInteraction() { lastInteractAt = Date.now(); }

function onProjectorPointerDown(e) {
  const btn = e.target && e.target.closest ? e.target.closest('#projector-board .pbtn') : null;
  if (!btn) { projPress = null; return; }
  projPress = {
    x: e.clientX, y: e.clientY,
    gid: Number(btn.dataset.gid),
    delta: Number(btn.dataset.delta),
    at: Date.now(),
  };
}

function onProjectorPointerUp(e) {
  const press = projPress;
  projPress = null;
  if (!press || !press.gid || !press.delta) return;
  if (Date.now() - press.at > 1500) return;                         // 按住太久，当作不是点击
  if (Math.hypot(e.clientX - press.x, e.clientY - press.y) > 12) return;  // 滑动/拖拽不算点击
  let gid = press.gid, delta = press.delta;
  const el = document.elementFromPoint(e.clientX, e.clientY);
  const btn = el && el.closest ? el.closest('#projector-board .pbtn') : null;
  if (btn) { gid = Number(btn.dataset.gid); delta = Number(btn.dataset.delta); }
  addScore(gid, delta);
}

function cancelProjectorPress() { projPress = null; }

// ---------------- 语音播报（浏览器自带 TTS） ----------------
const VOICE_KEY = 'jiafen.voiceOn';
const VOICE_MAX_AGE = 30000;
// 默认开启：只有本机明确关过（存了 '0'）才保持关闭
const voiceStored = localStorage.getItem(VOICE_KEY);
let voiceOn = voiceStored === null ? true : voiceStored === '1';
let voiceNeedsGesture = navigator.userActivation?.hasBeenActive === false;
const voiceQueue = [];
let activeVoice = null;
let voiceResumeTimer = null;

function scoreVoiceStorageKey() {
  return `jiafen.scoreVoice.${state.user?.id}`;
}

function saveScoreVoiceState() {
  if (!state.user || voiceCursor === null) return;
  const jobs = voiceQueue.filter(job => job.voiceId);
  if (activeVoice?.job.voiceId && !activeVoice.started) jobs.unshift(activeVoice.job);
  try { sessionStorage.setItem(scoreVoiceStorageKey(), JSON.stringify({ cursor: voiceCursor, jobs })); } catch (_) {}
}

function restoreScoreVoiceState() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(scoreVoiceStorageKey()));
    if (!Number.isSafeInteger(saved?.cursor) || saved.cursor < 0) return;
    voiceCursor = saved.cursor;
    if (voiceOn && Array.isArray(saved.jobs)) {
      for (const job of saved.jobs) {
        if (Number.isSafeInteger(job.voiceId) && typeof job.text === 'string') voiceQueue.push(job);
      }
      drainVoiceQueue();
    }
  } catch (_) {}
}

// 安卓只替换朗读设备。排队、游标、超时和去重仍由同一套逻辑负责。
function inAndroidApp() {
  return navigator.userAgent?.includes('JiaFenAndroid/1') && !!globalThis.ReactNativeWebView;
}
let nativeVoiceId = 0;
function nativeVoiceEvent(id, event) {
  if (!activeVoice || activeVoice.nativeId !== id) return;
  const u = activeVoice.utterance;
  if (event === 'start') u.onstart();
  else if (event === 'done') u.onend();
  else u.onerror({ error: 'synthesis-failed' });
}
function cancelVoice(playback) {
  if (playback.nativeId) {
    globalThis.ReactNativeWebView.postMessage(JSON.stringify({ type: 'stop-speech', id: playback.nativeId }));
  } else speechSynthesis.cancel();
}

function voiceSupported() {
  if (inAndroidApp()) return true;
  return typeof speechSynthesis !== 'undefined' && typeof SpeechSynthesisUtterance !== 'undefined';
}

// 分数读成中文，避免个别语音包把数字念成英文
function cnNum(n) {
  const d = '零一二三四五六七八九';
  n = Math.abs(Math.round(n));
  if (n < 10) return d[n];
  if (n < 20) return '十' + (n % 10 ? d[n % 10] : '');
  if (n < 100) return d[Math.floor(n / 10)] + '十' + (n % 10 ? d[n % 10] : '');
  if (n < 1000) {
    const rest = n % 100;
    return d[Math.floor(n / 100)] + '百' + (rest === 0 ? '' : rest < 10 ? '零' + d[rest] : cnNum(rest));
  }
  return String(n);
}

function pickVoice() {
  if (!voiceSupported()) return null;
  const voices = speechSynthesis.getVoices() || [];
  if (!voices.length) return null;
  const isOnline = (v) => /online|natural/i.test(v.name);
  const pool = voices.filter(v => /^zh/i.test(v.lang));
  const zhCN = pool.filter(v => /zh[-_]CN/i.test(v.lang));
  // 优先设备本地音色（Windows 自带，如 Microsoft Huihui）：延迟低、断网也能用；
  // 在线音色（Microsoft Xiaoxiao Online 等）要联网合成、首字延迟高，只作兜底
  const local = (zhCN.length ? zhCN : pool).filter(v => !isOnline(v));
  return local.find(v => /huihui|yaoyao|kangkang|xiaoxiao|yunxi|xiaoyi|tingting|female/i.test(v.name))
    || local[0]
    || zhCN.find(isOnline)
    || pool.find(isOnline)
    || zhCN[0]
    || pool[0];
}

function drainVoiceQueue() {
  if (!voiceOn || voiceNeedsGesture || activeVoice || voiceResumeTimer !== null || !voiceSupported()) return;
  while (voiceQueue.length && !voiceQueue[0].voiceId && Date.now() - voiceQueue[0].at > VOICE_MAX_AGE) voiceQueue.shift();
  if (!voiceQueue.length) return;
  const job = voiceQueue.shift();
  const nativeId = inAndroidApp() ? ++nativeVoiceId : 0;
  const u = nativeId ? {} : new SpeechSynthesisUtterance(job.text);
  if (!nativeId) {
    u.lang = 'zh-CN';
    const v = !job.retried && pickVoice();
    if (v) u.voice = v;
    u.rate = 1.1;
  }
  const playback = { timer: null, job, started: false, nativeId, utterance: u };
  activeVoice = playback;
  const finish = (error, cancel = false) => {
    if (activeVoice !== playback) return;
    clearTimeout(playback.timer);
    activeVoice = null;
    if (cancel) cancelVoice(playback);
    if (error === 'not-allowed' && !playback.started) {
      voiceNeedsGesture = true;
      voiceQueue.unshift(job);
      renderVoiceButtons();
    } else if (error && !playback.started && !job.retried) {
      job.retried = true;
      voiceQueue.unshift(job);
    }
    if (job.voiceId) saveScoreVoiceState();
    if ((cancel || error === 'canceled' || error === 'interrupted') && voiceQueue.length) {
      // 等浏览器退出取消状态，再提交新一句，避免下一句一起被取消。
      voiceResumeTimer = setTimeout(() => {
        voiceResumeTimer = null;
        drainVoiceQueue();
      }, 0);
    } else {
      drainVoiceQueue();
    }
  };
  u.onstart = () => {
    if (activeVoice !== playback) return;
    playback.started = true;
    if (job.voiceId) saveScoreVoiceState();
    clearTimeout(playback.timer);
    playback.timer = setTimeout(() => finish('timeout', true), 12000);
  };
  u.onend = () => finish();
  u.onerror = (event) => finish(event.error || 'synthesis-failed');
  playback.timer = setTimeout(() => finish('timeout', true), 5000);
  try {
    if (nativeId) {
      globalThis.ReactNativeWebView.postMessage(JSON.stringify({ type: 'speak', id: nativeId, text: job.text }));
      return;
    }
    if (speechSynthesis.paused) speechSynthesis.resume();
    speechSynthesis.speak(u);
  } catch (_) { finish('synthesis-failed', true); }
}

function speak(text, voiceId = null) {
  if (!voiceOn || !voiceSupported()) return;
  if (!voiceId && voiceQueue.length >= 24) return;
  voiceQueue.push({ text, voiceId, at: Date.now(), retried: false });
  drainVoiceQueue();
}

function clearVoiceQueue() {
  voiceQueue.length = 0;
  clearTimeout(voiceResumeTimer);
  voiceResumeTimer = null;
  if (!activeVoice) return;
  const playback = activeVoice;
  clearTimeout(playback.timer);
  activeVoice = null;
  cancelVoice(playback);
}

function unlockVoiceOnInteraction(event) {
  if (!voiceOn || !voiceNeedsGesture || !event.isTrusted ||
      event.target.closest?.('#btn-voice, #projector-voice')) return;
  voiceNeedsGesture = false;
  renderVoiceButtons();
  drainVoiceQueue();
}

function toggleVoice() {
  if (voiceOn && voiceNeedsGesture) {
    voiceNeedsGesture = false;
    renderVoiceButtons();
    drainVoiceQueue();
    if (!activeVoice) speak('语音播报已开启');
    return;
  }
  setVoiceOn(!voiceOn);
}

// label 可以是小组、学生所在组和姓名，或「全班」。每次记分单独播报。
function announceScore(label, delta, voiceId = null) {
  if (!voiceOn || !voiceSupported() || !delta) return;
  speak(label + (delta > 0 ? '加' : '扣') + cnNum(delta) + '分', voiceId);
}

function renderVoiceButtons() {
  const top = $('#btn-voice');
  const needsGesture = voiceOn && voiceNeedsGesture;
  if (top) {
    top.classList.toggle('voice-on', voiceOn);
    const label = top.querySelector?.('.voice-label') || top;
    const compact = typeof matchMedia === 'function' && matchMedia('(max-width: 1000px)').matches;
    label.textContent = needsGesture ? '启用播报' : compact ? (voiceOn ? '播报' : '静音') : '语音播报';
    top.setAttribute?.('aria-pressed', String(voiceOn));
    top.title = needsGesture ? '点击启用本页声音' : voiceOn ? '语音播报已开启，点一下关闭' : '语音播报已关闭，点一下开启';
  }
  const pj = $('#projector-voice');
  if (pj) {
    pj.classList.toggle('voice-on', voiceOn);
    const label = pj.querySelector?.('.voice-label') || pj;
    label.textContent = needsGesture ? '启用播报' : voiceOn ? '语音：开' : '语音：关';
    pj.setAttribute?.('aria-pressed', String(voiceOn));
  }
}

function setVoiceOn(on) {
  const was = voiceOn;
  voiceOn = !!on;
  localStorage.setItem(VOICE_KEY, voiceOn ? '1' : '0');
  if (!voiceOn) {
    clearVoiceQueue();
    saveScoreVoiceState();
  } else voiceNeedsGesture = false;
  renderVoiceButtons();
  // 打开时念一句试听，方便当场确认音量和音色
  if (voiceOn && !was) speak('语音播报已开启');
}

// ---------------- 小组组员积分 ----------------
let groupStudentsId = null;
const pendingStudentScores = new Set();
const studentHistoryRequests = new WeakMap();

function openGroupStudents(gid) {
  if (!getCurrentClass()?.groups.some(g => g.id === gid)) return;
  groupStudentsId = gid;
  const dialog = $('#group-students-modal');
  dialog.showModal();
  renderGroupStudents();
}

function renderGroupStudents() {
  const dialog = $('#group-students-modal');
  if (!dialog?.open) return;
  const cls = getCurrentClass();
  const group = cls?.groups.find(g => g.id === groupStudentsId);
  if (!group) { dialog.close(); return; }
  dialog.style.setProperty('--group-accent', group.color || '#3b82f6');
  const title = $('#group-students-title');
  title.textContent = title.title = group.name;
  $('#group-students-score').textContent = group.score;
  const list = $('#group-students-list');
  const students = studentsOfGroup(cls, group.id);
  const members = JSON.stringify(students.map(s => [s.id, s.name]));
  if (list.dataset.members !== members) {
    list.dataset.members = members;
    list.innerHTML = students.length ? students.map(stu => `
      <div class="group-student-row" data-student-score-id="${stu.id}">
        <button type="button" class="group-student-name" data-student-history aria-expanded="false"
          aria-controls="student-score-records-${stu.id}" title="查看记分明细">${esc(stu.name)}</button>
        <div class="group-student-quick" role="group" aria-label="${esc(stu.name)}个人记分">
          <button type="button" class="qbtn up" data-student-delta="1" aria-label="${esc(stu.name)}加1分">+1</button>
          <span class="group-student-total" title="个人积分"><b class="student-points">0</b></span>
          <button type="button" class="qbtn down" data-student-delta="-1" aria-label="${esc(stu.name)}减1分">−1</button>
        </div>
        <div id="student-score-records-${stu.id}" class="student-score-records hidden"></div>
      </div>`).join('') : '<div class="empty">这个小组还没有组员，可在「班级名单」中添加。</div>';
  }
  renderGroupStudentPoints();
}

function renderGroupStudentPoints() {
  if (!$('#group-students-modal')?.open) return;
  const students = new Map(rosterStudents(getCurrentClass()).map(stu => [stu.id, stu]));
  $('#group-students-list').querySelectorAll('[data-student-score-id]').forEach(row => {
    const id = Number(row.dataset.studentScoreId);
    row.querySelector('.student-points').textContent = students.get(id)?.score ?? 0;
    row.querySelectorAll('[data-student-delta]').forEach(button => {
      button.disabled = pendingStudentScores.has(id);
    });
  });
}

function setPersonalScore(id, score) {
  const student = findStudent(id)?.stu;
  if (student && typeof score === 'number') student.score = score;
  renderGroupStudentPoints();
  refreshPersonalLeaderboardView();
  refreshOpenStudentHistories(id);
}

function setClassStudentScores(classId, scores) {
  const cls = state.classes.find(item => item.id === classId);
  if (!cls) return;
  const byId = new Map(scores.map(item => [item.id, item.score]));
  for (const student of rosterStudents(cls)) {
    if (byId.has(student.id)) student.score = byId.get(student.id);
  }
  refreshPersonalLeaderboardView();
  if (getCurrentClass()?.id === classId) {
    renderGroupStudentPoints();
    refreshOpenStudentHistories();
  }
}

function refreshOpenStudentHistories(id = null) {
  if (!$('#group-students-modal')?.open) return;
  $('#group-students-list').querySelectorAll('.student-score-records:not(.hidden)').forEach(body => {
    if (id === null || Number(body.parentElement.dataset.studentScoreId) === id) {
      void loadStudentScoreHistory(body);
    }
  });
}

async function loadStudentScoreHistory(body) {
  const id = Number(body.parentElement.dataset.studentScoreId);
  const token = {};
  studentHistoryRequests.set(body, token);
  if (!body.textContent) body.textContent = '正在加载…';
  const current = () => body.isConnected && !body.classList.contains('hidden') && studentHistoryRequests.get(body) === token;
  try {
    const entries = await api(`/api/students/${id}/score-history`);
    if (!current()) return;
    body.innerHTML = entries.length ? entries.map(entry => `
      <div class="student-score-record">
        <strong class="hist-delta ${entry.delta > 0 ? 'pos' : 'neg'}">${signedScore(entry.delta)}</strong>
        <span>${esc(entry.group_name)}${entry.reason ? ' · ' + esc(entry.reason) : ''}</span>
        <time>${esc(entry.created_at.slice(0, 16))}</time>
      </div>`).join('') : '暂无个人记分记录';
  } catch (error) {
    if (current()) body.textContent = error.message;
  }
}

// ---------------- 班级名单 ----------------
// 每个小组一份名单，汇总起来就是这个班的班级名单（group_id 为空 = 未分组）
function rosterStudents(cls) {
  return (cls && Array.isArray(cls.students)) ? cls.students : [];
}
function studentsOfGroup(cls, gid) {
  const want = (gid == null || gid === '') ? '' : String(gid);
  return rosterStudents(cls)
    .filter(s => ((s.group_id == null || s.group_id === '') ? '' : String(s.group_id)) === want)
    .sort((a, b) => (a.sort_order - b.sort_order) || (a.id - b.id));
}
function findStudent(sid) {
  for (const c of state.classes) {
    const s = rosterStudents(c).find(x => x.id === sid);
    if (s) return { cls: c, stu: s };
  }
  return null;
}
function groupColor(cls, gid) {
  const g = cls.groups.find(x => x.id === gid);
  return g ? g.color : '#94a3b8';
}
function stuInitial(name) { return (String(name || '?').trim().charAt(0)) || '?'; }

function openRoster() {
  const cls = getCurrentClass();
  if (!cls) { alert('请先选择班级'); return; }
  state.rosterOpen = true;
  state.rosterMenu = null;
  state.rosterImport = null;
  state.rosterImportSig = '';
  state.rosterAdded = [];
  state.rosterMsg = '';
  state.rosterAddGid = cls.groups.length ? String(cls.groups[0].id) : '';
  const msg = $('#roster-msg'); if (msg) msg.textContent = '';
  const search = $('#roster-search'); if (search) search.value = '';
  $('#roster-modal').classList.remove('hidden');
  renderRoster();
}
function closeRoster() {
  state.rosterOpen = false;
  state.rosterMenu = null;
  state.rosterImport = null;
  state.rosterImportSig = '';
  state.rosterAdded = [];
  state.rosterSig = '';
  closeRowMenus();
  hideImportPanel();
  $('#roster-modal').classList.add('hidden');
  renderSidebar();   // 名单人数变了，左边班级列表的「N人」跟着更新
}
function hideImportPanel() {
  const panel = $('#roster-import');
  if (panel) panel.classList.add('hidden');
  const box = document.querySelector('#roster-modal .roster-box');
  if (box) box.classList.remove('importing');
}
function rosterMsg(text) {
  state.rosterMsg = text || '';
  const el = $('#roster-msg');
  if (el) el.textContent = state.rosterMsg;
}

function groupOf(cls, gid) {
  const want = (gid == null || gid === '') ? '' : String(gid);
  if (want === '' || !cls) return null;
  return (cls.groups || []).find(g => String(g.id) === want) || null;
}
function studentGroupId(s) {
  return (s.group_id == null || s.group_id === '') ? '' : String(s.group_id);
}
function nextStudentOrder(cls) {
  return rosterStudents(cls).reduce((m, s) => Math.max(m, Number(s.sort_order) || 0), 0) + 1;
}
// 名单指纹：内容没变就不重画，这样加减分时的对账刷新不会重建整个名单
function rosterSig(cls) {
  if (!cls) return '';
  const stu = rosterStudents(cls).map(s => `${s.id}:${studentGroupId(s)}:${s.sort_order}:${s.name}`).join('|');
  // 分数不进指纹：加减分只更新那一张卡和名单里的「小组分」小标签，不重建名单
  const grp = (cls.groups || []).map(g => `${g.id}:${g.name}:${g.color}`).join(',');
  return stu + '#' + grp;
}
function isTouchDevice() {
  return !!(window.matchMedia && window.matchMedia('(pointer: coarse)').matches);
}
function quickGroupName(cls, gid) {
  const g = groupOf(cls, gid);
  return g ? g.name : '未分组';
}
function rosterGroupItems(cls) {
  const items = (cls.groups || []).map(g => ({ gid: String(g.id), name: g.name, color: g.color || '#5b9bd5' }));
  items.push({ gid: '', name: '未分组', color: '#cbd5e1' });
  return items;
}
function groupOptionsHTML(cls, sel) {
  return '<option value="">未分组</option>' + (cls.groups || []).map(g =>
    `<option value="${g.id}"${String(sel) === String(g.id) ? ' selected' : ''}>${esc(g.name)}</option>`
  ).join('');
}

function rosterRowHTML(cls, s) {
  const gid = studentGroupId(s);
  const g = groupOf(cls, gid);
  const color = g ? (g.color || '#5b9bd5') : '#94a3b8';
  return `<div class="stu-row" data-sid="${s.id}" data-gid="${esc(gid)}">`
    + `<button class="stu-grip" title="按住拖动可以换组" aria-label="拖动排序">⠿</button>`
    + `<span class="stu-av" style="--c:${esc(color)}">${esc(stuInitial(s.name))}</span>`
    + `<span class="stu-name">${esc(s.name)}</span>`
    + `<button class="stu-more" title="改名 / 换组 / 删除" aria-label="更多操作">⋯</button>`
    + `</div>`;
}

function rosterGroupHTML(cls, gid) {
  const want = (gid == null || gid === '') ? '' : String(gid);
  const g = groupOf(cls, want);
  const list = studentsOfGroup(cls, want);
  const color = g ? (g.color || '#5b9bd5') : '#cbd5e1';
  const rows = list.map(s => rosterRowHTML(cls, s)).join('');
  const empty = want === ''
    ? '没有学生'
    : '还没有学生';
  const score = g ? (Number(g.score) || 0) : null;
  return `<section class="roster-group${want === '' ? ' rg-ungrouped' : ''}" data-gid="${esc(want)}" style="--c:${esc(color)}">
      <div class="rg-head">
        <span class="rg-dot"></span>
        <span class="rg-name">${esc(g ? g.name : '未分组')}</span>
        <span class="rg-count">${list.length}人</span>
        ${score == null ? '' : `<span class="rg-score">小组分 ${score}</span>`}
        <span class="rg-btns">
          <button class="rg-add" data-gid="${esc(want)}">＋ 加学生</button>
          <button class="rg-import" data-gid="${esc(want)}" title="把一份名单批量粘进这一组">⇩ 批量导入</button>
        </span>
      </div>
      <div class="rg-rows">${rows || `<div class="rg-none">${empty}</div>`}</div>
    </section>`;
}

// ---- 顶部快速添加条：选一次组，然后一直敲名字回车 ----
function renderRosterChips(cls) {
  const box = $('#roster-chips');
  if (!box) return;
  box.innerHTML = rosterGroupItems(cls).map(it =>
    `<button type="button" class="rq-chip${String(state.rosterAddGid) === it.gid ? ' on' : ''}" data-gid="${esc(it.gid)}">`
    + `<i style="background:${esc(it.color)}"></i>${esc(it.name)}<span class="rq-n">0</span></button>`
  ).join('');
  updateQuickPlaceholder(cls);
}
function updateQuickPlaceholder(cls) {
  const input = $('#stu-new-name');
  if (!input) return;
  const group = quickGroupName(cls, state.rosterAddGid);
  input.placeholder = isTouchDevice() ? '输入姓名' : `输入姓名，回车加进「${group}」`;
  input.setAttribute('aria-label', `添加到「${group}」的学生姓名`);
}
function renderRosterNav(cls) {
  const nav = $('#roster-nav');
  if (!nav) return;
  nav.innerHTML = '<div class="rn-title">快速跳转</div>' + rosterGroupItems(cls).map(it =>
    `<button type="button" class="rn-item" data-gid="${esc(it.gid)}"><i style="background:${esc(it.color)}"></i>`
    + `<span>${esc(it.name)}</span><b>0</b></button>`
  ).join('');
}
function refreshRosterCounts() {
  const cls = getCurrentClass();
  if (!cls) return;
  refreshPersonalLeaderboardView();
  const all = rosterStudents(cls);
  const un = studentsOfGroup(cls, '').length;
  const sub = $('#roster-sub');
  if (sub) sub.textContent = `${cls.name} · ${all.length}人 · ${cls.groups.length}组` + (un ? ` · 未分组 ${un}人` : '');
  const chipBox = $('#roster-chips');
  if (chipBox) chipBox.querySelectorAll('.rq-chip').forEach(chip => {
    const el = chip.querySelector('.rq-n');
    if (el) el.textContent = studentsOfGroup(cls, chip.dataset.gid || '').length;
  });
  const nav = $('#roster-nav');
  if (nav) nav.querySelectorAll('.rn-item').forEach(item => {
    const b = item.querySelector('b');
    if (b) b.textContent = studentsOfGroup(cls, item.dataset.gid || '').length;
  });
  const body = $('#roster-body');
  if (!body) { state.rosterSig = rosterSig(cls); return; }
  body.querySelectorAll('.roster-group').forEach(sec => {
    const gid = sec.dataset.gid || '';
    const list = studentsOfGroup(cls, gid);
    const pill = sec.querySelector('.rg-count');
    if (pill) pill.textContent = list.length + '人';
    const rows = sec.querySelector('.rg-rows');
    if (!rows) return;
    const ph = rows.querySelector('.rg-none');
    const tip = gid === '' ? '没有学生' : '还没有学生';
    if (list.length && ph) ph.remove();
    else if (!list.length && !ph) rows.insertAdjacentHTML('beforeend', `<div class="rg-none">${tip}</div>`);
  });
  // 本地改完就把指纹更新掉，后台对账时才知道「名单没变，不用重画」
  state.rosterSig = rosterSig(cls);
}
function renderUndoBtn() {
  const btn = $('#roster-undo');
  if (!btn) return;
  const sid = state.rosterAdded[state.rosterAdded.length - 1];
  const found = (sid == null) ? null : findStudent(sid);
  if (!found) { btn.classList.add('hidden'); btn.textContent = ''; return; }
  btn.classList.remove('hidden');
  btn.textContent = `撤销上一个：${found.stu.name}`;
}
function rosterQuickFocus(gid) {
  const cls = getCurrentClass();
  if (!cls) return;
  state.rosterAddGid = (gid == null || gid === '') ? '' : String(gid);
  const box = $('#roster-chips');
  if (box) box.querySelectorAll('.rq-chip').forEach(chip =>
    chip.classList.toggle('on', (chip.dataset.gid || '') === state.rosterAddGid));
  revealSelectedChip(box);
  updateQuickPlaceholder(cls);
  const input = $('#stu-new-name');
  if (input) { input.focus(); if (!isTouchDevice()) input.select(); }
}
function rosterScrollToGroup(gid) {
  const body = $('#roster-body');
  const sec = groupSection(gid);
  if (!body || !sec) return;
  const top = sec.getBoundingClientRect().top - body.getBoundingClientRect().top + body.scrollTop - 2;
  if (body.scrollTo) body.scrollTo({ top: Math.max(0, top), behavior: 'smooth' });
  else body.scrollTop = Math.max(0, top);
  const want = (gid == null || gid === '') ? '' : String(gid);
  document.querySelectorAll('#roster-nav .rn-item').forEach(item =>
    item.classList.toggle('on', (item.dataset.gid || '') === want));
}
function stuRowEl(sid) {
  const body = $('#roster-body');
  return body ? body.querySelector(`.stu-row[data-sid="${Number(sid)}"]`) : null;
}
function groupSection(gid) {
  const body = $('#roster-body');
  if (!body) return null;
  const want = (gid == null || gid === '') ? '' : String(gid);
  let found = null;
  body.querySelectorAll('.roster-group').forEach(sec => {
    if (!found && (sec.dataset.gid || '') === want) found = sec;
  });
  return found;
}
function insertStudentRow(cls, stu) {
  const sec = groupSection(studentGroupId(stu));
  if (!sec) return null;
  const rows = sec.querySelector('.rg-rows');
  const ph = rows.querySelector('.rg-none');
  if (ph) ph.remove();
  rows.insertAdjacentHTML('beforeend', rosterRowHTML(cls, stu));
  const row = rows.lastElementChild;
  applyRosterSearchToRow(row);
  return row;
}
// ---- 搜索：本地过滤，不重新请求 ----
function applyRosterSearch() {
  const input = $('#roster-search');
  const q = input ? input.value.trim().toLowerCase() : '';
  const body = $('#roster-body');
  if (!body) return;
  body.querySelectorAll('.roster-group').forEach(sec => {
    let visible = 0;
    sec.querySelectorAll('.stu-row').forEach(row => {
      const nm = (row.querySelector('.stu-name') || {}).textContent || '';
      const hit = !q || nm.toLowerCase().indexOf(q) >= 0;
      row.classList.toggle('search-hidden', !hit);
      if (hit) visible++;
    });
    sec.classList.toggle('search-dim', !!q && visible === 0);
    const none = sec.querySelector('.rg-none');
    if (none) none.classList.toggle('search-hidden', !!q);
  });
}
function applyRosterSearchToRow(row) {
  if (!row) return;
  const input = $('#roster-search');
  const q = input ? input.value.trim().toLowerCase() : '';
  const nm = (row.querySelector('.stu-name') || {}).textContent || '';
  row.classList.toggle('search-hidden', !!q && nm.toLowerCase().indexOf(q) < 0);
}
// ---- 行内「⋯」：贴着这一行的小浮层，不再把下面的学生顶下去 ----
function buildRowMenu(cls, s) {
  const menu = document.createElement('div');
  menu.className = 'stu-menu';
  menu.innerHTML = `<div class="sm-grp">改名</div>
    <div class="sm-row"><input class="sm-name" value="${esc(s.name)}" maxlength="20" placeholder="学生姓名"><button class="sm-save primary">保存</button></div>
    <div class="sm-grp">换到哪一组</div>
    <div class="sm-row"><select class="sm-group">${groupOptionsHTML(cls, studentGroupId(s))}</select><button class="sm-del danger-ghost">删除</button></div>`;
  menu.querySelector('.sm-save').addEventListener('click', () => rosterRename(s.id));
  menu.querySelector('.sm-del').addEventListener('click', () => rosterDelete(s.id));
  menu.querySelector('.sm-group').addEventListener('change', e => rosterMove(s.id, e.target.value));
  const nameInput = menu.querySelector('.sm-name');
  nameInput.addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); rosterRename(s.id); }
    else if (e.key === 'Escape') { e.stopPropagation(); closeRowMenus(); }
  });
  return menu;
}
function rosterToggleMenu(sid) {
  const row = stuRowEl(sid);
  if (!row) return;
  if (state.rosterMenu === sid) { closeRowMenus(); return; }
  closeRowMenus();
  const found = findStudent(sid);
  if (!found) return;
  const menu = buildRowMenu(found.cls, found.stu);
  row.appendChild(menu);
  row.classList.add('menu-open');
  const more = row.querySelector('.stu-more');
  if (more) more.classList.add('on');
  state.rosterMenu = sid;
  // 下面放不下就翻到行的上方，保证不用滚动也能看清
  const body = $('#roster-body');
  if (body) {
    const br = body.getBoundingClientRect();
    const rr = row.getBoundingClientRect();
    if (rr.bottom + menu.offsetHeight + 8 > br.bottom && rr.top - menu.offsetHeight - 8 > br.top) menu.classList.add('up');
    // 短屏可能两侧都放不下，滚动名单使换组与删除操作也可见。
    if (mobileLayoutQuery.matches) menu.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }
  const inp = menu.querySelector('.sm-name');
  if (inp && !isTouchDevice()) { inp.focus(); inp.select(); }
}
function closeRowMenus() {
  document.querySelectorAll('#roster-body .stu-menu').forEach(m => m.remove());
  document.querySelectorAll('#roster-body .stu-row.menu-open').forEach(r => r.classList.remove('menu-open'));
  document.querySelectorAll('#roster-body .stu-more.on').forEach(b => b.classList.remove('on'));
  state.rosterMenu = null;
}

// ---------------- 批量导入到小组 ----------------
// 两个入口都进同一个面板：小组卡片上的「⇩ 批量导入」（目标组已锁定）、顶部的「批量导入」（自己选组）
// 四步：选目标组 → 粘贴名单（实时解析）→ 确认 → 完成（可一键撤销）
const IMPORT_SEP = /[,，、;；/\s]+/;
const NEW_GROUP_COLOR = '#8b5cf6';

// 解析粘贴的内容：谁落到哪一组、会不会撞上已有的同名（规则和服务器一致）
function importParseItems(cls, text, gid, dedupe) {
  const want = (gid == null || gid === '') ? '' : String(gid);
  const byName = new Map();
  (cls.groups || []).forEach(g => { if (!byName.has(g.name)) byName.set(g.name, String(g.id)); });
  const inGroup = new Map();
  const remember = (g, name) => {
    if (!inGroup.has(g)) inGroup.set(g, new Set());
    inGroup.get(g).add(name);
  };
  rosterStudents(cls).forEach(s => remember(studentGroupId(s), s.name));
  const out = [];
  String(text || '').replace(/\r/g, '').split('\n').forEach(line => {
    const parts = line.trim().split(IMPORT_SEP).map(x => x.trim()).filter(Boolean);
    if (!parts.length) return;
    let target = want;
    let names = parts;
    let fresh = '';
    const head = parts[0];
    // 行首是已知组名、或以「组」结尾时，这一行剩下的名字落到那个组
    if (parts.length >= 2 && (byName.has(head) || /组$/.test(head))) {
      names = parts.slice(1);
      if (byName.has(head)) {
        target = byName.get(head);
      } else {
        fresh = head.slice(0, 20);
        target = 'new:' + fresh;
      }
    }
    names.forEach(raw => {
      const nm = raw.slice(0, 20);
      if (!nm) return;
      const seen = inGroup.get(target);
      let kind = 'new';
      let note = '';
      if (seen && seen.has(nm)) {
        kind = dedupe === 'skip' ? 'dup' : 'same';
        note = '已有同名';
      } else {
        let other = '';
        inGroup.forEach((names2, g) => { if (!other && g !== target && names2.has(nm)) other = g; });
        if (other) { kind = 'other'; note = '别组也有'; }
      }
      const take = kind !== 'dup';
      if (take) remember(target, nm);
      out.push({
        name: nm,
        gid: target,
        group: fresh || quickGroupName(cls, target),
        color: fresh ? NEW_GROUP_COLOR : groupColor(cls, target),
        kind: kind,
        note: note,
        take: take,
      });
    });
  });
  return out;
}
function importItems() {
  const cls = getCurrentClass();
  const ri = state.rosterImport;
  if (!cls || !ri) return [];
  return importParseItems(cls, ri.text, ri.gid, ri.dedupe);
}
function importTake(items) { return (items || []).filter(x => x.take); }

function importGroupChipsHTML(cls) {
  const ri = state.rosterImport;
  const want = String(ri.gid == null ? '' : ri.gid);
  return rosterGroupItems(cls).map(it =>
    `<button type="button" class="ri-chip${it.gid === want ? ' on' : ''}" data-rig="${esc(it.gid)}" style="--c:${esc(it.color)}">`
    + `<i></i>${esc(it.name)}<small>${studentsOfGroup(cls, it.gid).length}人</small>`
    + (it.gid === want ? '<b>✓</b>' : '')
    + '</button>'
  ).join('');
}

function importParseHTML(items) {
  const n = importTake(items).length;
  const names = items.length
    ? items.map(it => `<span class="ri-nm ${it.kind}">${esc(it.name)}${it.note ? `<small>${esc(it.note)}</small>` : ''}</span>`).join('')
    : '<span class="ri-nm empty">还没有内容</span>';
  return `<div class="ri-parse" id="ri-parse">
      ${items.length ? `<div class="ri-psum" aria-live="polite">将导入 <b class="ok">${n}</b> 人 · 跳过 <b class="warn">${items.length - n}</b> 人</div>` : ''}
      <div class="ri-names">${names}</div>
    </div>`;
}

// 按「落到哪一组」把要导入的人分组，确认页就按这个分区显示
function importSections(take) {
  const order = [];
  const map = new Map();
  take.forEach(it => {
    if (!map.has(it.gid)) { map.set(it.gid, { gid: it.gid, name: it.group, color: it.color, list: [] }); order.push(it.gid); }
    map.get(it.gid).list.push(it);
  });
  return order.map(k => map.get(k));
}

function importPreviewHTML(list, skip) {
  const shown = list.slice(0, 8);
  const rows = shown.map(it => {
    const note = skip ? '跳过' : (it.kind === 'other' ? it.note : '');
    return `<div class="ri-prow${skip ? ' skip' : ''}">`
      + `<span class="ri-pav" style="--c:${esc(skip ? '#cbd5e1' : it.color)}">${esc(stuInitial(it.name))}</span>`
      + `<span class="ri-pname">${esc(it.name)}</span>`
      + (note ? `<span class="ri-pnote">${esc(note)}</span>` : '')
      + '</div>';
  }).join('');
  const more = list.length > shown.length
    ? `<div class="ri-more">还有 ${list.length - shown.length} 人（共 ${list.length} 人）</div>` : '';
  return rows + more;
}

function importHeadHTML(cls, ri) {
  const color = ri.gid === '' ? '#cbd5e1' : groupColor(cls, ri.gid);
  return `<span class="ri-bar" style="--c:${esc(color)}"></span>`
    + '<span class="ri-title">批量导入</span>'
    + `<span class="ri-lock" style="--c:${esc(color)}"><i></i>${esc(quickGroupName(cls, ri.gid))} · 现有 ${studentsOfGroup(cls, ri.gid).length} 人`
    + '<button type="button" data-rigo="step1">换组</button></span>'
    + '<button type="button" class="ri-close" id="ri-close-btn" data-rigo="close" aria-label="关闭导入面板">✕</button>';
}

function importStepsHTML(ri) {
  return ['目标组', '粘贴名单', '确认', '完成'].map((label, i) => {
    const k = i + 1;
    const cls = [(k === ri.step ? 'on' : ''), (k < ri.step ? 'done' : '')].join(' ').trim();
    return `<button type="button" class="${cls}" data-rigo="step${k}"${k === ri.step ? ' aria-current="step"' : ''}>`
      + `<i>${k < ri.step ? '✓' : k}</i>${label}</button>`;
  }).join('');
}

function importStepHTML(cls, ri, items) {
  const take = importTake(items);
  const skip = items.filter(x => !x.take);
  const gname = quickGroupName(cls, ri.gid);

  if (ri.step === 1) {
    return `<div class="ri-chips" role="group" aria-label="目标小组">${importGroupChipsHTML(cls)}</div>`
      + `<p class="ri-tip">${ri.locked ? '目标已选好，可以换组。' : '点一个小组，名字就进这一组。'}</p>`;
  }

  if (ri.step === 2) {
    return `<div class="ri-paste">
        <div class="ri-ph"><span>一行一个，空格 / 逗号 / 顿号都当分隔</span></div>
        <textarea id="ri-text" placeholder="张明轩&#10;李文博&#10;王雨欣，陈嘉禾&#10;第3组,宋佳琪" autocomplete="off" spellcheck="false"></textarea>
        <div class="ri-tools">
          <button type="button" class="ghost" id="ri-paste-btn">从剪贴板粘贴</button>
          <button type="button" class="ghost" id="ri-clear-btn">清空</button>
        </div>
      </div>
      ${importParseHTML(items)}
      <div class="ri-rule">
        <span>本组同名</span>
        <div class="ri-seg">
          <button type="button" data-ridedupe="skip" class="${ri.dedupe === 'skip' ? 'on' : ''}">自动跳过</button>
          <button type="button" data-ridedupe="allow" class="${ri.dedupe === 'allow' ? 'on' : ''}">仍然导入</button>
        </div>
      </div>`;
  }

  if (ri.step === 3) {
    const sections = importSections(take);
    const body = sections.map(sec => {
      const isNew = sec.gid.indexOf('new:') === 0;
      const label = isNew
        ? `${sec.name} +${sec.list.length}（新建）`
        : `${sec.name} +${sec.list.length}（现有 ${studentsOfGroup(cls, sec.gid).length} 人）`;
      return `<div class="ri-plabel">${esc(label)}</div>${importPreviewHTML(sec.list, false)}`;
    }).join('');
    const skipBlock = skip.length
      ? `<div class="ri-plabel">跳过 ${skip.length} 人</div>${importPreviewHTML(skip, true)}`
      : '';
    const tags = sections.map(sec => `<span class="ri-gtag" style="--c:${esc(sec.color)}"><i></i>${esc(sec.name)} +${sec.list.length}</span>`).join('');
    const mine = take.filter(x => x.gid === ri.gid).length;
    const before = studentsOfGroup(cls, ri.gid).length;
    const extra = take.length - mine;
    return `<div class="ri-confirm">将导入 <b>${take.length}</b> 人${tags}`
      + `<span class="ri-delta">${esc(gname)} ${before}人 → ${before + mine}人</span></div>`
      + `<div class="ri-preview">${body}${skipBlock}</div>`;
  }

  const round = ri.round || { added: 0, skipped: 0, groups: [] };
  const gl = round.groups || [];
  const head = gl.length === 1
    ? `已加到 ${esc(gl[0].name)}：${round.added} 人`
    : `已导入 ${round.added} 人：${gl.map(g => `${esc(g.name)} ${g.added}`).join('、')}`;
  return `<div class="ri-done" role="status"><span>${head}</span>`
    + '<button type="button" id="ri-undo-btn">撤销本次导入</button></div>'
    + (round.skipped ? `<p class="ri-tip">跳过 ${round.skipped} 个同名。</p>` : '');
}

function importFootHTML(cls, ri, items) {
  const n = importTake(items).length;
  if (ri.step === 1) {
    return '<button type="button" class="ghost" data-rigo="close">取消</button><span class="ri-gap"></span>'
      + '<button type="button" class="primary" data-rigo="next">下一步</button>';
  }
  if (ri.step === 2) {
    return '<button type="button" class="ghost" data-rigo="back">上一步</button><span class="ri-gap"></span>'
      + `<button type="button" class="primary" id="ri-submit" data-rigo="next"${n ? '' : ' disabled'}>下一步（${n} 人）</button>`;
  }
  if (ri.step === 3) {
    return '<button type="button" class="ghost" data-rigo="back">返回修改</button><span class="ri-gap"></span>'
      + `<button type="button" class="primary" id="ri-submit" data-rigo="submit">导入 ${n} 人</button>`;
  }
  return '<button type="button" class="ghost" data-rigo="again">再导入一批</button><span class="ri-gap"></span>'
    + '<button type="button" class="primary" data-rigo="close">完成</button>';
}

function renderImportPanel(focusText) {
  const panel = $('#roster-import');
  if (!panel) return;
  const cls = getCurrentClass();
  const ri = state.rosterImport;
  if (!cls || !ri) { hideImportPanel(); state.rosterImportSig = ''; return; }
  panel.classList.remove('hidden');
  const box = document.querySelector('#roster-modal .roster-box');
  if (box) box.classList.add('importing');
  const roundKey = ri.round ? `${ri.round.added}:${(ri.round.ids || []).length}` : '';
  const sig = [ri.step, ri.gid, ri.locked ? 1 : 0, ri.dedupe, roundKey, rosterSig(cls)].join('|');
  if (sig === state.rosterImportSig) { refreshImportParse(); return; }
  state.rosterImportSig = sig;
  const items = importItems();
  $('#ri-head').innerHTML = importHeadHTML(cls, ri);
  $('#ri-steps').innerHTML = importStepsHTML(ri);
  $('#ri-body').innerHTML = importStepHTML(cls, ri, items);
  $('#ri-foot').innerHTML = importFootHTML(cls, ri, items);
  const ta = $('#ri-text');
  if (ta) ta.value = ri.text;
  if (focusText && ta) { ta.focus(); if (!isTouchDevice()) ta.select(); }
}

// 只刷新「解析结果 + 底部按钮」：输入框和光标留在原地，打字不会卡
function refreshImportParse() {
  const cls = getCurrentClass();
  const ri = state.rosterImport;
  if (!cls || !ri) return;
  const items = importItems();
  const parse = $('#ri-parse');
  if (parse && ri.step === 2) parse.outerHTML = importParseHTML(items);
  const foot = $('#ri-foot');
  if (foot) foot.innerHTML = importFootHTML(cls, ri, items);
}

// 刚导入进来的学生在名单里闪一下蓝底
function flashStudents(ids) {
  const rows = (ids || []).map(sid => stuRowEl(sid)).filter(Boolean);
  if (!rows.length) return;
  rows.forEach(r => r.classList.add('flash'));
  setTimeout(() => rows.forEach(r => r.classList.remove('flash')), 3200);
}

function renderRoster() {
  if (!state.rosterOpen) return;
  const cls = getCurrentClass();
  if (!cls) { closeRoster(); return; }
  const body = $('#roster-body');
  if (!body) return;
  const all = rosterStudents(cls);
  const keepScroll = body.scrollTop;
  if (state.rosterAddGid !== '' && !groupOf(cls, state.rosterAddGid)) {
    state.rosterAddGid = cls.groups.length ? String(cls.groups[0].id) : '';
  }

  let html = '';
  if (!cls.groups.length && !all.length) {
    html += '<div class="roster-empty">还没有小组和学生。<br>先在记分板「＋ 添加小组」，再回来「批量导入」名单。</div>';
  } else {
    cls.groups.forEach(g => { html += rosterGroupHTML(cls, g.id); });
    html += rosterGroupHTML(cls, '');
  }
  body.innerHTML = html;
  body.scrollTop = keepScroll;

  renderRosterChips(cls);
  renderRosterNav(cls);
  refreshRosterCounts();
  revealSelectedChip($('#roster-chips'));
  renderUndoBtn();
  applyRosterSearch();
  state.rosterSig = rosterSig(cls);
  renderImportPanel();
}

// 一个名字框里可以用空格 / 逗号一次敲好几个人
function parseStudentNames(raw) {
  return String(raw || '').split(/[\s,，、;；\/]+/).map(s => s.trim()).filter(Boolean).slice(0, 60);
}

// 连续添加：加完光标和键盘都留在输入框，一个接一个敲；加错了用「撤销上一个」退回
async function rosterCreate() {
  const cls = getCurrentClass();
  if (!cls) return;
  const input = $('#stu-new-name');
  if (!input) return;
  const names = parseStudentNames(input.value);
  if (!names.length) { input.focus(); return; }
  const gid = state.rosterAddGid || '';
  const btn = $('#roster-add-btn');
  if (btn) btn.disabled = true;
  let added = 0;
  try {
    for (const name of names) {
      const res = await api(`/api/classes/${cls.id}/students`, {
        method: 'POST',
        body: { name, group_id: gid || null, client: CLIENT_ID },
      });
      const stu = {
        id: res.id, class_id: cls.id,
        group_id: gid ? Number(gid) : null,
        name: res.name || name,
        sort_order: nextStudentOrder(cls),
      };
      cls.students = rosterStudents(cls).concat([stu]);
      state.rosterAdded.push(stu.id);
      insertStudentRow(cls, stu);
      added += 1;
    }
    input.value = '';
    refreshRosterCounts();
    renderUndoBtn();
    rosterMsg(`已把 ${added} 人加进「${quickGroupName(cls, gid)}」`);
  } catch (e) {
    alert(e.message);
    if (added) { refreshRosterCounts(); renderUndoBtn(); }
  } finally {
    if (btn) btn.disabled = false;
    input.focus();
  }
}

// 撤销上一个：把刚加进名单的那个人删掉（只动名单，不影响小组分）
async function rosterUndoLast() {
  const sid = state.rosterAdded.pop();
  if (sid == null) { rosterMsg('没有刚添加的学生可以撤销'); return; }
  const found = findStudent(sid);
  if (!found) { renderUndoBtn(); return; }
  const name = found.stu.name;
  try {
    await api('/api/students/' + sid, { method: 'DELETE', body: { client: CLIENT_ID } });
    found.cls.students = rosterStudents(found.cls).filter(s => s.id !== sid);
    const row = stuRowEl(sid);
    if (row) row.remove();
    refreshRosterCounts();
    renderUndoBtn();
    applyRosterSearch();
    rosterMsg(`已撤销添加「${name}」`);
  } catch (e) {
    state.rosterAdded.push(sid);
    alert(e.message);
  }
}

async function rosterRename(sid) {
  const found = findStudent(sid);
  const row = stuRowEl(sid);
  if (!found || !row) { closeRowMenus(); return; }
  const el = row.querySelector('.sm-name');
  const name = ((el && el.value) || '').trim();
  if (!name) { alert('姓名不能为空'); return; }
  if (name === found.stu.name) { closeRowMenus(); return; }
  const old = found.stu.name;
  try {
    await api('/api/students/' + sid, { method: 'PATCH', body: { name, client: CLIENT_ID } });
    found.stu.name = name;
    refreshPersonalLeaderboardView();
    const nm = row.querySelector('.stu-name'); if (nm) nm.textContent = name;
    const av = row.querySelector('.stu-av'); if (av) av.textContent = stuInitial(name);
    state.rosterSig = rosterSig(found.cls);
    closeRowMenus();
    applyRosterSearch();
    rosterMsg(`「${old}」改名为「${name}」`);
  } catch (e) { alert(e.message); }
}

async function rosterMove(sid, gid) {
  const found = findStudent(sid);
  const row = stuRowEl(sid);
  if (!found || !row) { closeRowMenus(); return; }
  const want = (gid == null || gid === '') ? '' : String(gid);
  if (studentGroupId(found.stu) === want) { closeRowMenus(); return; }
  try {
    await api('/api/students/' + sid, {
      method: 'PATCH',
      body: { group_id: want || null, client: CLIENT_ID },
    });
    found.stu.group_id = want ? Number(want) : null;
    found.stu.sort_order = nextStudentOrder(found.cls);
    const sec = groupSection(want);
    if (sec) {
      const rows = sec.querySelector('.rg-rows');
      const ph = rows.querySelector('.rg-none');
      if (ph) ph.remove();
      rows.appendChild(row);
      row.dataset.gid = want;
      const g = groupOf(found.cls, want);
      const av = row.querySelector('.stu-av');
      if (av) av.style.setProperty('--c', g ? (g.color || '#5b9bd5') : '#94a3b8');
    }
    closeRowMenus();
    refreshRosterCounts();
    applyRosterSearch();
    rosterMsg(`「${found.stu.name}」移到${quickGroupName(found.cls, want)}`);
  } catch (e) { alert(e.message); }
}

async function rosterDelete(sid) {
  const found = findStudent(sid);
  if (!found) { closeRowMenus(); return; }
  if (!confirm(`把「${found.stu.name}」从班级名单里删除？\n（只是名单里去掉这个人，小组分数不受影响）`)) { closeRowMenus(); return; }
  try {
    await api('/api/students/' + sid, { method: 'DELETE', body: { client: CLIENT_ID } });
    found.cls.students = rosterStudents(found.cls).filter(s => s.id !== sid);
    const row = stuRowEl(sid);
    if (row) row.remove();
    state.rosterAdded = state.rosterAdded.filter(x => x !== sid);
    closeRowMenus();
    refreshRosterCounts();
    renderUndoBtn();
    applyRosterSearch();
    rosterMsg(`已删除「${found.stu.name}」`);
  } catch (e) { alert(e.message); }
}

// 打开面板：从小组卡片进来（locked）时目标组已经定好，直接从「粘贴名单」开始
function rosterImportOpen(gid, locked) {
  const cls = getCurrentClass();
  if (!cls) return;
  const want = (gid == null || gid === '') ? '' : String(gid);
  const last = localStorage.getItem('jiafen.importGid');
  const fallback = cls.groups.length ? String(cls.groups[0].id) : '';
  state.rosterImport = {
    step: locked ? 2 : 1,
    gid: locked ? want : (last == null ? fallback : last),
    locked: !!locked,
    dedupe: localStorage.getItem('jiafen.importDedupe') === 'allow' ? 'allow' : 'skip',
    text: '',
    round: null,
  };
  state.rosterImportSig = '';
  closeRowMenus();
  renderImportPanel(true);
}

function rosterImportClose() {
  state.rosterImport = null;
  state.rosterImportSig = '';
  hideImportPanel();
  rosterMsg('');
}

function importSetStep(n) {
  const ri = state.rosterImport;
  if (!ri) return;
  let to = Math.max(1, Math.min(4, n));
  if (to >= 3 && !importTake(importItems()).length) to = 2;
  ri.step = to;
  renderImportPanel(to === 2);
}

// 从剪贴板直接粘（手机上没有键盘，长按选择太麻烦）
async function rosterImportPaste() {
  const ri = state.rosterImport;
  if (!ri) return;
  const ta = $('#ri-text');
  try {
    const text = await navigator.clipboard.readText();
    if (!text || !text.trim()) throw new Error('empty');
    ri.text = text;
    if (ta) ta.value = text;
    refreshImportParse();
    rosterMsg(`已粘进来 ${importItems().length} 个姓名`);
  } catch (e) {
    if (ta) ta.focus();
    rosterMsg('浏览器不允许读取剪贴板，请手动粘贴');
  }
}

async function rosterImportSubmit() {
  const cls = getCurrentClass();
  const ri = state.rosterImport;
  if (!cls || !ri) return;
  if (!importTake(importItems()).length) {
    rosterMsg('还没有可以导入的姓名');
    const ta = $('#ri-text'); if (ta) ta.focus();
    return;
  }
  const btn = $('#ri-submit');
  if (btn) btn.disabled = true;
  try {
    const res = await api(`/api/classes/${cls.id}/students/import`, {
      method: 'POST',
      body: {
        text: ri.text,
        default_group_id: ri.gid || null,
        dedupe: ri.dedupe,
        client: CLIENT_ID,
      },
    });
    localStorage.setItem('jiafen.importGid', ri.gid);
    localStorage.setItem('jiafen.importDedupe', ri.dedupe);
    ri.round = res;
    ri.step = 4;
    state.rosterImportSig = '';
    await refresh();          // 名单变了：拉一次最新的，也让「现有 N 人」跟上
    renderImportPanel();
    flashStudents(res.ids || []);
    let msg = `已导入 ${res.added} 人`;
    if (res.skipped) msg += `（跳过 ${res.skipped} 个同名）`;
    if (res.groups_created && res.groups_created.length) msg += `；新建 ${res.groups_created.join('、')}`;
    rosterMsg(msg);
  } catch (e) {
    alert(e.message);
    if (btn) btn.disabled = false;
  }
}

// 撤销本次导入：一次删掉这次加进来的所有人，名单内容留在上一步，改一改还能再导
async function rosterImportUndo() {
  const ri = state.rosterImport;
  if (!ri || !ri.round) return;
  const ids = (ri.round.ids || []).slice();
  if (!ids.length) return;
  const btn = $('#ri-undo-btn');
  if (btn) btn.disabled = true;
  try {
    await api('/api/students/batch-delete', { method: 'POST', body: { ids, client: CLIENT_ID } });
    ri.round = null;
    ri.step = 2;
    state.rosterImportSig = '';
    await refresh();
    renderImportPanel(true);
    rosterMsg('已撤回本次导入');
  } catch (e) {
    if (btn) btn.disabled = false;
    alert(e.message);
  }
}

function onRosterImportClick(e) {
  const ri = state.rosterImport;
  if (!ri) return;
  const btn = e.target.closest ? e.target.closest('button') : null;
  if (!btn) return;
  const go = btn.dataset.rigo || '';
  if (btn.hasAttribute('data-rig')) { ri.gid = btn.dataset.rig || ''; renderImportPanel(); return; }
  if (btn.dataset.ridedupe) {
    ri.dedupe = btn.dataset.ridedupe;
    localStorage.setItem('jiafen.importDedupe', ri.dedupe);
    renderImportPanel();
    return;
  }
  if (go === 'close') { rosterImportClose(); return; }
  if (go === 'back') { importSetStep(ri.step - 1); return; }
  if (go === 'next') { importSetStep(ri.step + 1); return; }
  if (go === 'submit') { rosterImportSubmit(); return; }
  if (go === 'again') { ri.text = ''; ri.round = null; ri.step = 2; renderImportPanel(true); return; }
  if (go.indexOf('step') === 0) { importSetStep(Number(go.slice(4))); return; }
  if (btn.id === 'ri-clear-btn') {
    ri.text = '';
    const ta = $('#ri-text');
    if (ta) { ta.value = ''; ta.focus(); }
    refreshImportParse();
    return;
  }
  if (btn.id === 'ri-paste-btn') { rosterImportPaste(); return; }
  if (btn.id === 'ri-undo-btn') { rosterImportUndo(); }
}

function onRosterImportInput(e) {
  const ri = state.rosterImport;
  if (!ri || !e.target || e.target.id !== 'ri-text') return;
  ri.text = e.target.value;
  refreshImportParse();
}

// 导出名单：按「小组,姓名」两列导出成 CSV，Excel/WPS 直接打开
function rosterExport() {
  const cls = getCurrentClass();
  if (!cls) return;
  const rows = [];
  cls.groups.forEach(g => studentsOfGroup(cls, g.id).forEach(s => rows.push([g.name, s.name])));
  studentsOfGroup(cls, '').forEach(s => rows.push(['未分组', s.name]));
  if (!rows.length) { rosterMsg('名单还是空的，先导入或添加学生'); return; }
  const cell = (v) => (/[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v);
  const csv = '\ufeff' + '小组,姓名\n' + rows.map(r => r.map(cell).join(',')).join('\n');
  if (shareAndroidFile('csv', csv)) return;
  const blob = new Blob([csv], { type: 'text/csv;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  const safe = String(cls.name).replace(/[\\/:*?"<>|]/g, '_');
  a.href = url;
  a.download = `班级名单_${safe}_${new Date().toISOString().slice(0, 10)}.csv`;
  a.click();
  URL.revokeObjectURL(url);
  rosterMsg(`已导出 ${rows.length} 名学生`);
}

// ---- 名单里按住 ⠿ 拖动排序 / 跨组移动 ----
let rdrag = null;
let rframe = null;
let rlast = null;

function onRosterPointerDown(e) {
  if (rdrag || !state.rosterOpen) return;
  const grip = e.target.closest ? e.target.closest('.stu-grip') : null;
  if (!grip) return;
  const row = grip.closest('.stu-row');
  if (!row) return;
  e.preventDefault();
  rdrag = {
    row,
    startX: e.clientX,
    startY: e.clientY,
    active: false,
    armed: false,
    timer: null,
    type: e.pointerType,
  };
  if (e.pointerType === 'touch') {
    rdrag.timer = setTimeout(() => { if (rdrag && !rdrag.active) rdrag.armed = true; }, 320);
  }
}

function onRosterPointerMove(e) {
  if (!rdrag) return;
  const dx = e.clientX - rdrag.startX;
  const dy = e.clientY - rdrag.startY;
  if (!rdrag.active) {
    if (Math.hypot(dx, dy) > 8) {
      if (rdrag.type === 'mouse' || rdrag.armed) activateRosterDrag(e);
      else { clearTimeout(rdrag.timer); rdrag = null; }
    }
    return;
  }
  e.preventDefault();
  rlast = e;
  if (!rframe) rframe = requestAnimationFrame(processRosterDrag);
}

function activateRosterDrag(e) {
  rdrag.active = true;
  rdrag.row.classList.add('dragging');
  state.dragActive = true;          // 拖动期间先别让后台刷新重建 DOM
  try { rdrag.row.setPointerCapture(e.pointerId); } catch (_) {}
}

function processRosterDrag() {
  rframe = null;
  if (!rdrag || !rdrag.active || !rlast) return;
  const e = rlast;
  const body = $('#roster-body');
  if (body) {
    const br = body.getBoundingClientRect();
    if (e.clientY < br.top + 44) body.scrollTop -= 12;
    else if (e.clientY > br.bottom - 44) body.scrollTop += 12;
  }
  const el = document.elementFromPoint(e.clientX, e.clientY);
  const section = el && el.closest ? el.closest('.roster-group') : null;
  if (!section) return;
  const rowsBox = section.querySelector('.rg-rows');
  if (!rowsBox) return;
  const placeholder = rowsBox.querySelector('.rg-none');
  if (placeholder) placeholder.remove();
  const row = rdrag.row;
  const target = el.closest('.stu-row');
  if (!target || target === row) {
    if (!target && row.parentNode !== rowsBox) rowsBox.appendChild(row);
    return;
  }
  const rect = target.getBoundingClientRect();
  const after = (e.clientY - (rect.top + rect.height / 2)) > 0;
  const ref = after ? target.nextSibling : target;
  if (row !== ref) {
    row.remove();
    if (ref) rowsBox.insertBefore(row, ref);
    else rowsBox.appendChild(row);
  }
}

async function onRosterPointerUp() {
  if (!rdrag) return;
  clearTimeout(rdrag.timer);
  if (rframe) { cancelAnimationFrame(rframe); rframe = null; processRosterDrag(); }
  const wasActive = rdrag.active;
  const row = rdrag.row;
  rdrag = null;
  rlast = null;
  state.dragActive = false;
  if (row) row.classList.remove('dragging');
  if (wasActive) await commitRosterOrder();
}

async function commitRosterOrder() {
  const cls = getCurrentClass();
  if (!cls) return;
  const items = [];
  document.querySelectorAll('#roster-body .roster-group').forEach(sec => {
    const gid = sec.dataset.gid || '';
    sec.querySelectorAll('.rg-rows .stu-row').forEach(r => {
      items.push({ id: Number(r.dataset.sid), group_id: gid ? Number(gid) : null });
    });
  });
  const before = rosterStudents(cls)
    .slice()
    .sort((a, b) => (a.sort_order - b.sort_order) || (a.id - b.id))
    .map(s => ({ id: s.id, group_id: (s.group_id == null || s.group_id === '') ? null : s.group_id }));
  const same = items.length === before.length
    && items.every((it, i) => it.id === before[i].id && it.group_id === before[i].group_id);
  if (same) { refreshRosterCounts(); return; }
  // 先按界面上的顺序落到本地（不用等网络），再后台提交
  applyLocalRosterOrder(cls, items);
  refreshRosterCounts();
  applyRosterSearch();
  try {
    await api(`/api/classes/${cls.id}/students/reorder`, {
      method: 'POST',
      body: { items, client: CLIENT_ID },
    });
    rosterMsg('名单顺序已保存');
  } catch (e) {
    alert(e.message);
    await refresh();   // 提交失败：拉回服务端的权威顺序
  }
}

function applyLocalRosterOrder(cls, items) {
  const byId = new Map(rosterStudents(cls).map(s => [s.id, s]));
  items.forEach((it, idx) => {
    const s = byId.get(it.id);
    if (!s) return;
    s.group_id = it.group_id;
    s.sort_order = idx;
  });
}
// ---------------- 长按拖拽排序 ----------------
let drag = null;
let dragFrame = null;
let lastMove = null;

function onBoardPointerDown(e) {
  if (drag) return;
  const handle = e.target.closest('.drag-handle');
  if (!handle) return;
  e.preventDefault();
  const card = handle.closest('.group-card');
  if (!card) return;
  drag = {
    card,
    gid: Number(card.dataset.gid),
    startX: e.clientX,
    startY: e.clientY,
    active: false,
    armed: false,
    timer: null,
    type: e.pointerType,
  };
  if (e.pointerType === 'touch') {
    drag.timer = setTimeout(() => { if (drag && !drag.active) drag.armed = true; }, 380);
  }
}

function onDocPointerMove(e) {
  if (!drag) return;
  const dx = e.clientX - drag.startX;
  const dy = e.clientY - drag.startY;
  if (!drag.active) {
    if (Math.hypot(dx, dy) > 8) {
      if (drag.type === 'mouse' || drag.armed) {
        activateDrag(e);
      } else {
        clearTimeout(drag.timer);
        drag = null;
      }
    }
    return;
  }
  e.preventDefault();
  lastMove = e;
  if (!dragFrame) dragFrame = requestAnimationFrame(processReorder);
}

function processReorder() {
  dragFrame = null;
  if (!drag || !drag.active || !lastMove) return;
  const e = lastMove;
  // 靠近视口边缘自动滚动，方便拖到下面的位置
  if (e.clientY < 120) window.scrollBy(0, -8);
  else if (e.clientY > window.innerHeight - 120) window.scrollBy(0, 8);
  const el = document.elementFromPoint(e.clientX, e.clientY);
  const target = el && el.closest ? el.closest('.group-card') : null;
  if (!target || target === drag.card) return;
  const rect = target.getBoundingClientRect();
  const dx = e.clientX - (rect.left + rect.width / 2);
  const dy = e.clientY - (rect.top + rect.height / 2);
  // 网格布局：按指针相对目标中心的主轴决定插前还是插后（同行看水平，跨行看垂直）
  const after = Math.abs(dx) > Math.abs(dy) ? dx > 0 : dy > 0;
  const board = drag.card.parentNode;
  const ref = after ? target.nextSibling : target;
  if (drag.card !== ref) {
    drag.card.remove();
    if (ref) board.insertBefore(drag.card, ref);
    else board.appendChild(drag.card);
  }
}

function activateDrag(e) {
  drag.active = true;
  drag.card.classList.add('dragging');
  state.dragActive = true;
  const board = $('#board');
  if (board) board.classList.add('reordering');
  try { drag.card.setPointerCapture(e.pointerId); } catch (_) {}
}

function onDocPointerUp() {
  if (!drag) return;
  clearTimeout(drag.timer);
  if (dragFrame) {
    cancelAnimationFrame(dragFrame);
    dragFrame = null;
    processReorder();
  }
  lastMove = null;
  const wasActive = drag.active;
  const card = drag.card;
  drag = null;
  state.dragActive = false;
  const board = $('#board');
  if (board) board.classList.remove('reordering');
  if (card) card.classList.remove('dragging');
  if (wasActive) commitOrder();
}

async function commitOrder() {
  const cid = state.currentClassId;
  if (!cid) return;
  const ids = Array.from(document.querySelectorAll('#board .group-card')).map(c => Number(c.dataset.gid));
  const cls = getCurrentClass();
  const curIds = (cls && cls.groups) ? cls.groups.map(g => g.id) : [];
  if (ids.length && ids.length === curIds.length && ids.every((v, i) => v === curIds[i])) {
    if (state.pendingRefresh) { state.pendingRefresh = false; refresh(); }
    return;
  }
  try {
    await api(`/api/classes/${cid}/groups/reorder`, { method: 'POST', body: { order: ids } });
  } catch (e) { alert(e.message); }
  if (state.pendingRefresh) state.pendingRefresh = false;
  refresh();
}

// ---------------- 绑定 ----------------
document.addEventListener('DOMContentLoaded', () => {
  window.matchMedia('(max-width: 1000px)').addEventListener('change', renderVoiceButtons);
  mobileLayoutQuery.addEventListener('change', closeMobileClassPanel);
  hardenPasswordFields();
  $('#login-btn').addEventListener('click', doLogin);
  $('#login-pw').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
  $('#login-name').addEventListener('keydown', e => { if (e.key === 'Enter') doLogin(); });
  $('#btn-logout').addEventListener('click', doLogout);
  $('#btn-add-class').addEventListener('click', createClass);
  $('#class-name').addEventListener('keydown', e => { if (e.key === 'Enter') createClass(); });
  $('#mobile-class-select').addEventListener('change', e => {
    const v = e.target.value;
    if (v) selectClass(Number(v));
    else renderMobileClassSelect();
  });
  $('#btn-classes').addEventListener('click', openMobileClassPanel);
  $('#btn-class-close').addEventListener('click', closeMobileClassPanel);
  $('#class-backdrop').addEventListener('click', closeMobileClassPanel);
  $('#btn-add-group').addEventListener('click', createGroup);
  $('#group-create-form').addEventListener('submit', saveGroupCreate);
  $('#group-create-close').addEventListener('click', closeGroupCreate);
  $('#group-create-cancel').addEventListener('click', closeGroupCreate);
  $('#group-create-modal').addEventListener('click', e => { if (e.target === e.currentTarget) closeGroupCreate(); });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !$('#group-create-modal').classList.contains('hidden')) closeGroupCreate();
  });
  $('#btn-roster').addEventListener('click', openRoster);
  $('#roster-close').addEventListener('click', closeRoster);
  $('#roster-import-btn').addEventListener('click', () => rosterImportOpen('', false));
  $('#roster-export-btn').addEventListener('click', rosterExport);
  $('#roster-add-btn').addEventListener('click', rosterCreate);
  $('#roster-undo').addEventListener('click', rosterUndoLast);
  $('#roster-search').addEventListener('input', applyRosterSearch);
  $('#stu-new-name').addEventListener('keydown', e => {
    if (e.key === 'Enter') { e.preventDefault(); rosterCreate(); }
    else if (e.key === 'Escape') { e.preventDefault(); e.target.value = ''; }
  });
  // 点组标签＝把「快速添加」切到这一组；点组头「＋ 加学生」＝切到这一组并直接聚焦输入框
  $('#roster-chips').addEventListener('click', e => {
    const chip = e.target.closest ? e.target.closest('.rq-chip') : null;
    if (chip) rosterQuickFocus(chip.dataset.gid || '');
  });
  $('#roster-nav').addEventListener('click', e => {
    const item = e.target.closest ? e.target.closest('.rn-item') : null;
    if (item) rosterScrollToGroup(item.dataset.gid || '');
  });
  $('#roster-body').addEventListener('click', e => {
    const imp = e.target.closest ? e.target.closest('.rg-import') : null;
    if (imp) { rosterImportOpen(imp.dataset.gid || '', true); return; }
    const add = e.target.closest ? e.target.closest('.rg-add') : null;
    if (add) { rosterQuickFocus(add.dataset.gid || ''); return; }
    const more = e.target.closest ? e.target.closest('.stu-more') : null;
    if (more) {
      const row = more.closest('.stu-row');
      if (row) rosterToggleMenu(Number(row.dataset.sid));
    }
  });
  // 批量导入面板：选组、切换步骤、粘贴、提交都在这里代理
  $('#roster-import').addEventListener('click', onRosterImportClick);
  $('#roster-import').addEventListener('input', onRosterImportInput);
  $('#roster-import').addEventListener('keydown', e => {
    if (e.key !== 'Enter' || !(e.ctrlKey || e.metaKey)) return;
    if (!state.rosterImport || e.target.id !== 'ri-text') return;
    e.preventDefault();
    importSetStep(state.rosterImport.step + 1);
  });
  document.addEventListener('pointerdown', e => {
    if (!state.rosterOpen || state.rosterMenu == null) return;
    const t = e.target;
    if (!t || !t.closest) return;
    if (t.closest('.stu-menu') || t.closest('.stu-more')) return;
    closeRowMenus();
  }, true);
  $('#roster-modal').addEventListener('click', e => { if (e.target === $('#roster-modal')) closeRoster(); });
  // 名单里按住拖动手柄排序（监听挂在容器上，重画之后依然有效）
  $('#roster-body').addEventListener('pointerdown', onRosterPointerDown);
  document.addEventListener('pointermove', onRosterPointerMove);
  document.addEventListener('pointerup', onRosterPointerUp);
  document.addEventListener('pointercancel', onRosterPointerUp);
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape' || !state.rosterOpen) return;
    if (state.rosterMenu != null) { closeRowMenus(); return; }   // 先收浮层，再关窗口
    if (state.rosterImport) { rosterImportClose(); return; }     // 再收导入面板，才轮到关窗口
    if (!rdrag) closeRoster();
  });
  $('#btn-class-score').addEventListener('click', applyClassCustom);
  $('#class-amount').addEventListener('keydown', e => { if (e.key === 'Enter') applyClassCustom(); });
  $('#btn-reset').addEventListener('click', () => { closeBoardMoreMenu(); openReset(); });
  $('#reset-confirm').addEventListener('click', confirmReset);
  $('#reset-cancel').addEventListener('click', closeReset);
  $('#reset-pw').addEventListener('keydown', e => { if (e.key === 'Enter') confirmReset(); });
  $('#reset-modal').addEventListener('click', e => { if (e.target === e.currentTarget) closeReset(); });
  $('#account-close').addEventListener('click', closeAccount);
  $('#account-modal').addEventListener('click', e => { if (e.target === e.currentTarget) closeAccount(); });
  $('#pw-save').addEventListener('click', saveMyPassword);
  $('#profile-save').addEventListener('click', saveProfile);
  $('#show-register').addEventListener('click', e => {
    e.preventDefault();
    $('#login-err').textContent = '注册通道暂未开放';
  });
  $('#btn-undo').addEventListener('click', doUndo);
  $('#history').addEventListener('click', e => {
    const button = e.target.closest('[data-undo-id]');
    if (!button || button.disabled) return;
    const row = state.history.find(h => h.id === Number(button.dataset.undoId));
    if (row) void undoHistoryRecord(row.id, historyUndoDescription(row), !!row.batch_id);
  });
  $('#lb-current-btn').addEventListener('click', () => setLeaderboardPeriod('current'));
  $('#lb-groups-btn').addEventListener('click', () => setLeaderboardSubject('groups'));
  $('#lb-personal-btn').addEventListener('click', () => setLeaderboardSubject('personal'));
  $('#lb-history-btn').addEventListener('click', () => setLeaderboardPeriod('history'));
  $('#lb-total-btn').addEventListener('click', () => setLeaderboardMetric('total'));
  $('#lb-average-btn').addEventListener('click', () => setLeaderboardMetric('average'));
  $('#lb-month').addEventListener('change', e => {
    if (state.leaderboardPeriod === 'history') return;
    if (!e.target.value) { renderLeaderboard(); return; }
    state.leaderboardMonth = e.target.value;
    setLeaderboardPeriod('month');
  });
  $('#lb-class-btn').addEventListener('click', () => setLeaderboardMode('class'));
  $('#lb-school-btn').addEventListener('click', () => setLeaderboardMode('school'));
  $('#lb-classes-btn').addEventListener('click', () => setLeaderboardMode('classes'));
  if (voiceSupported()) {
    $('#btn-voice').addEventListener('click', toggleVoice);
    $('#projector-voice').addEventListener('click', toggleVoice);
    document.addEventListener('click', unlockVoiceOnInteraction, true);
    document.addEventListener('keydown', unlockVoiceOnInteraction, true);
  } else {
    $('#btn-voice').classList.add('hidden');
    $('#projector-voice').classList.add('hidden');
  }
  renderVoiceButtons();
  $('#btn-board').addEventListener('click', () => { closeBackupMenu(); closeBoardMoreMenu(); switchWorkspaceView('board'); });
  $('#btn-rewards').addEventListener('click', toggleRewardsPage);
  $('#btn-toggle-sidebar').addEventListener('click', () => {
    prefSidebarCollapsed = !prefSidebarCollapsed;
    localStorage.setItem(PREF_SIDEBAR_KEY, prefSidebarCollapsed ? '1' : '0');
    applyBoardPrefs();
  });
  $('#btn-toggle-class-score').addEventListener('click', () => {
    prefShowClassScore = !prefShowClassScore;
    localStorage.setItem(PREF_CLASS_SCORE_KEY, prefShowClassScore ? '1' : '0');
    applyBoardPrefs();
  });
  $('#btn-manage-groups').addEventListener('click', () => {
    boardManaging = !boardManaging;
    const btn = $('#btn-manage-groups');
    btn.classList.toggle('on', boardManaging);
    btn.setAttribute('aria-pressed', String(boardManaging));
    btn.textContent = boardManaging ? '完成' : '整理';
    $('#board').classList.toggle('managing', boardManaging);
  });
  $('#btn-board-more').addEventListener('click', toggleBoardMoreMenu);
  $('#btn-card-density').addEventListener('click', () => {
    closeBoardMoreMenu(true);
    prefCardFull = !prefCardFull;
    localStorage.setItem(PREF_CARD_FULL_KEY, prefCardFull ? '1' : '0');
    applyBoardPrefs();
    renderBoard();
  });
  $('#tab-leaderboard').addEventListener('click', () => setRightTab('leaderboard'));
  $('#tab-history').addEventListener('click', () => setRightTab('history'));
  document.querySelectorAll('[data-settings-tab]').forEach(btn => {
    btn.addEventListener('click', () => setSettingsTab(btn.dataset.settingsTab));
  });
  $('#pref-card-full').addEventListener('change', e => {
    prefCardFull = e.target.checked;
    localStorage.setItem(PREF_CARD_FULL_KEY, prefCardFull ? '1' : '0');
    applyBoardPrefs();
    renderBoard();
  });
  $('#pref-show-class-score').addEventListener('change', e => {
    prefShowClassScore = e.target.checked;
    localStorage.setItem(PREF_CLASS_SCORE_KEY, prefShowClassScore ? '1' : '0');
    applyBoardPrefs();
  });
  $('#pref-collapse-sidebar').addEventListener('change', e => {
    prefSidebarCollapsed = e.target.checked;
    localStorage.setItem(PREF_SIDEBAR_KEY, prefSidebarCollapsed ? '1' : '0');
    applyBoardPrefs();
  });
  $('#settings-open-lesson-window').addEventListener('click', () => {
    closeSiteSettings();
    $('#lessons-settings').click();
  });
  $('#settings-open-rewards').addEventListener('click', async () => {
    closeSiteSettings();
    if (activeWorkspaceView !== 'rewards') await toggleRewardsPage();
  });
  $('#settings-export-btn').addEventListener('click', () => { closeSiteSettings(); doExport(); });
  $('#settings-import-btn').addEventListener('click', () => { closeSiteSettings(); doImport(); });
  applyBoardPrefs();
  setRightTab(rightPanelTab);
  $('#reward-lock-open').addEventListener('click', openRewardLocks);
  $('#reward-lock-close').addEventListener('click', () => closeRewardLocks());
  $('#reward-lock-modal').addEventListener('click', e => {
    if (e.target === e.currentTarget) closeRewardLocks();
  });
  $('#reward-lock-more').addEventListener('click', () => {
    state.rewardLockLimit += 10;
    renderRewardLocks();
  });
  $('#reward-lock-tiers').addEventListener('click', e => {
    const button = e.target.closest('[data-lock-tier]');
    if (!button || state.rewardLockBusy) return;
    const threshold = Number(button.dataset.lockTier);
    if (button.dataset.locked === 'true') { saveRewardLock(threshold, false); return; }
    state.rewardLockPending = { threshold, step: Number(state.rewardData.step) };
    $('#reward-lock-confirm-detail').textContent = `${threshold} 分奖励`;
    $('#reward-lock-confirm').classList.remove('hidden');
    $('#reward-lock-accept').focus();
  });
  $('#reward-lock-cancel').addEventListener('click', () => { if (!state.rewardLockBusy) closeRewardLockConfirm(); });
  $('#reward-lock-confirm').addEventListener('click', e => {
    if (e.target === e.currentTarget && !state.rewardLockBusy) closeRewardLockConfirm();
  });
  $('#reward-lock-accept').addEventListener('click', () => {
    if (state.rewardLockPending) saveRewardLock(state.rewardLockPending.threshold, true);
  });
  $('#reward-settings-open').addEventListener('click', openRewardSettings);
  $('#btn-settings').addEventListener('click', openSiteSettings);
  $('#site-settings-close').addEventListener('click', closeSiteSettings);
  $('#site-settings-cancel').addEventListener('click', closeSiteSettings);
  $('#site-settings-form').addEventListener('submit', saveSiteSettings);
  $('#average-start-clear').addEventListener('click', () => setSiteSettingsRange(false));
  $('#average-start-specific').addEventListener('click', () => setSiteSettingsRange(true));
  $('#site-settings-modal').addEventListener('click', e => { if (e.target === e.currentTarget) closeSiteSettings(); });
  $('#reward-monthly-open').addEventListener('click', openMonthlyGoal);
  $('#reward-monthly-close').addEventListener('click', closeMonthlyGoal);
  $('#reward-monthly-cancel').addEventListener('click', closeMonthlyGoal);
  $('#reward-monthly-form').addEventListener('submit', saveMonthlyGoal);
  $('#reward-monthly-enabled').addEventListener('change', renderMonthlyGoalMonths);
  $('#reward-monthly-add').addEventListener('click', addMonthlyGoalMonth);
  $('#reward-monthly-months').addEventListener('click', e => {
    const button = e.target.closest('[data-month]');
    if (!button || monthlyGoalBusy || !$('#reward-monthly-enabled').checked) return;
    monthlyGoalMonths.delete(button.dataset.month);
    renderMonthlyGoalMonths();
  });
  $('#reward-monthly-modal').addEventListener('click', e => { if (e.target === e.currentTarget) closeMonthlyGoal(); });
  $('#reward-settings-close').addEventListener('click', () => closeRewardSettings());
  $('#reward-settings-cancel').addEventListener('click', () => closeRewardSettings());
  $('#reward-settings-modal').addEventListener('click', e => {
    if (e.target === e.currentTarget) closeRewardSettings();
  });
  $('#reward-confirm-cancel').addEventListener('click', () => closeRewardConfirm());
  $('#reward-confirm-accept').addEventListener('click', confirmRewardOpportunity);
  $('#reward-confirm-modal').addEventListener('click', e => {
    if (e.target === e.currentTarget) closeRewardConfirm();
  });
  $('#reward-add-cancel').addEventListener('click', () => closeRewardAdd());
  $('#reward-add-close').addEventListener('click', () => closeRewardAdd());
  $('#reward-add-modal').addEventListener('click', e => {
    if (e.target === e.currentTarget) closeRewardAdd();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !$('#site-settings-modal').classList.contains('hidden')) { closeSiteSettings(); return; }
    if (e.key === 'Escape' && !$('#reward-monthly-modal').classList.contains('hidden')) { closeMonthlyGoal(); return; }
    if (e.key === 'Escape' && !$('#reward-lock-confirm').classList.contains('hidden')) {
      if (!state.rewardLockBusy) closeRewardLockConfirm();
      return;
    }
    if (e.key === 'Escape' && !$('#reward-lock-modal').classList.contains('hidden')) {
      closeRewardLocks();
      return;
    }
    if (e.key === 'Escape' && !$('#reward-settings-modal').classList.contains('hidden')) closeRewardSettings();
    if (e.key === 'Escape' && !$('#reward-confirm-modal').classList.contains('hidden')) closeRewardConfirm();
    if (e.key === 'Escape' && !$('#reward-add-modal').classList.contains('hidden')) closeRewardAdd();
  });
  $('#reward-settings').addEventListener('submit', saveRewardStep);
  $('#reward-add-form').addEventListener('submit', saveRewardAdd);
  $('#reward-class-nav').addEventListener('click', e => {
    const button = e.target.closest('[data-reward-class]');
    if (!button) return;
    state.rewardClassId = Number(button.dataset.rewardClass) || null;
    renderRewardsPage();
  });
  document.querySelectorAll('[data-reward-mode]').forEach(button => {
    button.addEventListener('click', () => {
      state.rewardMode = button.dataset.rewardMode;
      renderRewardsPage();
    });
  });
  $('#reward-content').addEventListener('click', e => {
    const addButton = e.target.closest('.reward-add[data-reward-add]');
    if (addButton) { openRewardAdd(Number(addButton.dataset.rewardAdd)); return; }
    const button = e.target.closest('.reward-token[data-opportunity]');
    if (!button) return;
    openRewardConfirm(Number(button.dataset.opportunity));
  });
  $('#btn-backup').addEventListener('click', toggleBackupMenu);
  $('#btn-account').addEventListener('click', () => { closeBackupMenu(); openAccount(); });
  $('#btn-export').addEventListener('click', () => { closeBackupMenu(true); doExport(); });
  $('#btn-import').addEventListener('click', () => { closeBackupMenu(true); doImport(); });
  $('#btn-menu-logout').addEventListener('click', () => { closeBackupMenu(); doLogout(); });
  document.addEventListener('pointerdown', e => {
    if (!e.target.closest('.backup-wrap')) closeBackupMenu();
    if (!e.target.closest('.board-more-wrap')) closeBoardMoreMenu();
    if (openCardMoreGid != null && !e.target.closest('.card-more-pop') && !e.target.closest('[data-card-more]')) closeCardMore();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && !$('#backup-menu').classList.contains('hidden')) closeBackupMenu(true);
    if (e.key === 'Escape' && !$('#board-more-menu').classList.contains('hidden')) closeBoardMoreMenu(true);
    if (e.key === 'Escape' && openCardMoreGid != null) closeCardMore();
  });
  $('#import-file').addEventListener('change', handleImportFile);
  $('#btn-projector').addEventListener('click', openProjector);
  $('#projector-close').addEventListener('click', closeProjector);
  // 投屏加减分：用 pointerup 兜底，卡片被重建也不丢点击
  $('#projector-board').addEventListener('pointerdown', onProjectorPointerDown);
  document.addEventListener('pointerup', onProjectorPointerUp);
  document.addEventListener('pointercancel', cancelProjectorPress);
  // 记录最近一次操作时间：手在屏幕上时不要触发后台对账刷新
  document.addEventListener('pointerdown', noteInteraction, true);
  document.addEventListener('keydown', noteInteraction, true);
  $('#board').addEventListener('pointerdown', onBoardPointerDown);
  $('#board').addEventListener('click', e => {
    const moreBtn = e.target.closest('[data-card-more]');
    if (moreBtn) { toggleCardMore(Number(moreBtn.dataset.cardMore)); return; }
    const customBtn = e.target.closest('[data-card-custom]');
    if (customBtn) { applyCardCustomScore(Number(customBtn.dataset.cardCustom)); return; }
    const card = e.target.closest('.group-card');
    if (!card || state.dragActive || e.target.closest('.card-more-pop') || e.target.closest('button:not(.group-students-open)')) return;
    openGroupStudents(Number(card.dataset.gid));
  });
  $('#board').addEventListener('keydown', e => {
    if (e.key !== 'Enter') return;
    const input = e.target.closest('.card-custom-input');
    const card = e.target.closest('.group-card');
    if (input && card) { e.preventDefault(); applyCardCustomScore(Number(card.dataset.gid)); }
  });
  const groupStudents = $('#group-students-modal');
  $('#group-students-close').addEventListener('click', () => groupStudents.close());
  groupStudents.addEventListener('click', e => {
    if (e.target === groupStudents) {
      const bounds = groupStudents.getBoundingClientRect();
      if (e.clientX < bounds.left || e.clientX > bounds.right ||
          e.clientY < bounds.top || e.clientY > bounds.bottom) groupStudents.close();
    }
  });
  groupStudents.addEventListener('close', () => {
    groupStudentsId = null;
    const list = $('#group-students-list');
    delete list.dataset.members;
    list.replaceChildren();
  });
  $('#group-students-list').addEventListener('click', e => {
    const button = e.target.closest('button');
    if (!button) return;
    const row = button.closest('[data-student-score-id]');
    if (button.hasAttribute('data-student-history')) {
      const body = row.querySelector('.student-score-records');
      const expanded = !body.classList.toggle('hidden');
      button.setAttribute('aria-expanded', String(expanded));
      if (expanded) void loadStudentScoreHistory(body);
      return;
    }
    if (button.hasAttribute('data-student-delta')) {
      void addScore(groupStudentsId, Number(button.dataset.studentDelta), '', Number(row.dataset.studentScoreId));
    }
  });
  document.addEventListener('pointermove', onDocPointerMove);
  document.addEventListener('pointerup', onDocPointerUp);
  document.addEventListener('pointercancel', onDocPointerUp);
  document.addEventListener('visibilitychange', () => { if (!document.hidden) reconcileIfStale(); });
  window.addEventListener('focus', reconcileIfStale);
  window.addEventListener('online', reconcileIfStale);
  init();
});

/* ---- 浮层打开时锁住背后的页面滚动 ----
   名单、账号、清零这些窗口内部都有各自的滚动区，滚到头以后滚轮会「接力」传给背后的
   页面，看起来就是窗口还开着、底下的整页却在动。投屏模式和手机端的班级抽屉同理。
   这里在浮层打开期间把 body 的滚动关掉
   （名单里各个滚动区再靠 CSS 的 overscroll-behavior: contain 兜一层）。 */
(function lockPageBehindOverlays() {
  const sync = () => {
    const open = !!document.querySelector(
      '.modal:not(.hidden), #group-students-modal[open], #projector:not(.hidden), .sidebar.open'
    );
    if (open === document.body.classList.contains('modal-open')) return;
    // 先量再锁：滚动条消失会让页面宽度跳一下，用右边距补回来
    const gap = window.innerWidth - document.documentElement.clientWidth;
    document.body.classList.toggle('modal-open', open);
    document.body.style.paddingRight = open && gap > 0 ? gap + 'px' : '';
  };
  const watch = el => {
    if (el) new MutationObserver(sync).observe(el, { attributes: true, attributeFilter: ['class', 'open'] });
  };
  document.querySelectorAll('.modal').forEach(watch);
  watch(document.getElementById('group-students-modal'));
  watch(document.getElementById('projector'));
  watch(document.querySelector('.sidebar'));
  window.addEventListener('resize', sync);
  sync();
})();

// A selected historical month stays fixed; “当月” follows Beijing month boundaries.
setInterval(() => {
  if (!document.hidden && state.authed && sessionVerified &&
      (state.leaderboardPeriod !== 'history' || (!isPersonalLeaderboard() && state.leaderboardMetric === 'average'))) {
    renderLeaderboard();
    scheduleMonthlyLeaderboardRefresh();
  }
}, 15000);
document.addEventListener('visibilitychange', () => {
  if (!document.hidden) scheduleMonthlyLeaderboardRefresh();
});
// Detect the Beijing month boundary within one second, without resetting scores.
let observedLeaderboardMonth = beijingMonth();
setInterval(() => {
  const month = beijingMonth();
  if (month === observedLeaderboardMonth) return;
  observedLeaderboardMonth = month;
  if (state.authed && sessionVerified && state.leaderboardPeriod === 'current') {
    renderLeaderboard();
    scheduleMonthlyLeaderboardRefresh();
  }
}, 1000);
