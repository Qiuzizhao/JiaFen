(() => {
  const archiveState = { list: [], selectedId: null, availableFrom: null, data: null, mode: 'class', personalMode: 'class', subject: 'groups', period: 'current', metric: 'total', month: '', classIndex: 0, preferredClass: null, request: 0, listRequest: 0, session: 0, saving: false };
  const beijingParts = value => {
    const parts = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' }).formatToParts(new Date(value));
    return Object.fromEntries(parts.map(p => [p.type, p.value]));
  };
  const inputTime = value => {
    const p = beijingParts(value);
    return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}`;
  };
  const displayTime = value => inputTime(value).replace('T', ' ');
  const closeCreate = () => {
    if (archiveState.saving) return;
    $('#archive-create-modal').classList.add('hidden');
    $('#archives-new').focus();
  };
  const closeArchives = ({ silentView = false } = {}) => {
    if (archiveState.saving) return false;
    closeCreate();
    archiveState.request++;
    archiveState.listRequest++;
    if (!silentView && typeof switchWorkspaceView === 'function') switchWorkspaceView('board', { force: true });
    else $('#archives-modal').classList.add('hidden');
    if (!silentView) $('#btn-archives').focus();
    return true;
  };
  window.closeArchivesView = closeArchives;
  const archivePalette = ['#3b82f6', '#10b981', '#f59e0b', '#ef4444', '#8b5cf6', '#06b6d4', '#ec4899', '#84cc16', '#f97316'];
  function archiveRankRows(items, personal, average) {
    if (!items.length) return `<div class="empty">${personal ? '暂无学生' : '暂无排名对象'}</div>`;
    items.sort(average ? compareAverages : (a, b) => b.score - a.score);
    let rank = 0;
    return items.map((item, i) => {
      const previous = items[i - 1];
      if (!average) {
        if (!personal || item.score !== previous?.score) rank = i + 1;
        return rankItemHTML(item, rank);
      }
      const valid = formalAverage(item);
      if (valid && (!previous || compareAverages(previous, item))) rank = i + 1;
      const result = item.result;
      const score = valid ? `${result.average.toFixed(2)}<small>分/节</small>`
        : `<small>${result.lesson_count ? '待校正' : '无课堂'}</small>`;
      return `<div class="lb-item ${valid && rank <= 3 ? 'rank' + rank : ''}" style="--c:${esc(item.color)}">
        <span class="rank">${valid ? rank : '—'}</span><span class="dot"></span>
        <span class="lb-name" title="${esc(item.tag)}">${esc(item.tag)}</span><span class="lb-score">${score}</span>
      </div>`;
    }).join('');
  }

  function renderRanking() {
    const data = archiveState.data;
    if (!data) return;
    const snapshot = data.leaderboard;
    const classes = snapshot?.classes ?? data.classes;
    const personal = !!snapshot && archiveState.subject === 'personal';
    const mode = personal ? archiveState.personalMode : archiveState.mode;
    const historical = !snapshot || archiveState.period === 'history';
    const average = !!snapshot && !personal && archiveState.metric === 'average';
    const month = archiveState.month;
    const monthly = snapshot?.monthly[month];
    const averages = snapshot?.averages[historical ? 'history' : month];
    const visibleClasses = mode === 'class' ? classes.slice(archiveState.classIndex, archiveState.classIndex + 1) : classes;
    const items = visibleClasses.flatMap(cls => {
      const clsAverage = averages?.[cls.id];
      const groups = cls.groups.map((group, i) => ({
        ...group, color: group.color || archivePalette[i % archivePalette.length],
        score: historical ? group.score : monthly?.groups[group.id] ?? 0,
      }));
      if (personal) {
        const byId = new Map(groups.map(group => [group.id, group]));
        return cls.students.map(student => {
          const group = byId.get(student.group_id);
          return {
            tag: [student.name, ...(mode === 'school' ? [cls.name] : []), group?.name || '未分组'].join(' · '),
            color: group?.color || '#64748b',
            score: historical ? student.score : monthly?.students[student.id] ?? 0,
          };
        });
      }
      if (mode === 'classes') {
        return [{ tag: cls.name, color: groups[0]?.color || archivePalette[0],
          score: groups.reduce((sum, group) => sum + group.score, 0), result: clsAverage || {},
          quality: clsAverage?.quality }];
      }
      return groups.map(group => ({
        tag: mode === 'school' ? `${cls.name} · ${group.name}` : group.name,
        color: group.color, score: group.score,
        result: clsAverage?.groups[group.id] || { lesson_count: clsAverage?.lesson_count },
        quality: clsAverage?.quality,
      }));
    });
    const choices = (name, options, selected) => options.map(([value, label]) =>
      `<button type="button" aria-pressed="${selected === value}" data-archive-${name}="${value}" class="${selected === value ? 'on' : ''}">${label}</button>`).join('');
    const scopeOptions = [['class', '全班'], ['school', '全校']];
    if (!personal) scopeOptions.push(['classes', '班级']);
    const periodCaption = historical ? '累计' : `${month.slice(0, 4)}年${Number(month.slice(5))}月`;
    const metricCaption = average ? '课均积分' : personal ? '个人积分' : '小组积分';

    $('#archives-detail').innerHTML = `
      <div class="panel-head leaderboard-heading">
        <h4 class="archive-detail-title">${esc(data.title)}</h4>
        ${snapshot ? `<div class="lb-month-control"><input type="month" id="archive-rank-month" aria-label="归档排行榜月份" min="1900-01" max="${esc(snapshot.month)}" value="${esc(month)}" ${historical ? 'disabled' : ''}></div>` : ''}
      </div>
      <p class="archive-cutoff-label">截止 ${esc(displayTime(data.cutoff_at))}（北京时间）</p>
      ${snapshot?.reconstructed ? '<p class="archive-cutoff-label">小组累计分取自归档。月度、个人和课均依据留存记录恢复，个人名单、课堂状态和课均起始日期可能与当时不同。</p>' : ''}
      ${snapshot ? `<div class="lb-toggle" role="group" aria-label="排行榜对象">
        ${choices('subject', [['groups', '小组榜'], ['personal', '个人榜']], archiveState.subject)}
      </div>
      <div class="lb-period-controls">
        <div class="lb-toggle" role="group" aria-label="排行榜时间">
          ${choices('period', [['current', '当月'], ['history', '历史']], archiveState.period)}
        </div>
        ${personal ? '' : `<div class="lb-toggle" role="group" aria-label="排行榜指标">
          ${choices('metric', [['total', '总分'], ['average', '课均']], archiveState.metric)}
        </div>`}
      </div>` : '<p class="archive-cutoff-label">这份归档只保存了小组累计积分。</p>'}
      <div class="lb-toggle archive-rank-tabs" role="group" aria-label="归档排名范围" style="grid-template-columns:repeat(${scopeOptions.length}, minmax(0, 1fr))">
        ${choices('mode', scopeOptions, mode)}
      </div>
      ${mode === 'class' ? `<nav class="reward-class-nav archive-class-nav" aria-label="选择班级">${classes.map((c,i) => `<button type="button" class="reward-class-chip ${i === archiveState.classIndex ? 'on' : ''}" data-archive-class="${i}" aria-pressed="${i === archiveState.classIndex}">${esc(c.name)}</button>`).join('')}</nav>` : ''}
      ${snapshot ? `<p class="archive-cutoff-label">${periodCaption} · ${metricCaption}${average && snapshot.average_start_date ? ' · 起始日期 ' + esc(snapshot.average_start_date) : ''}</p>` : ''}
      <div class="leaderboard archive-rank-list" role="region" aria-label="归档排行榜结果">${personal && snapshot.reconstructed && !items.length
        ? '<div class="empty">没有可恢复的个人榜记录</div>'
        : archiveRankRows(items, personal, average)}</div>`;
    revealSelectedChip($('#archives-detail .archive-class-nav'));
  }
  const archiveIcon = '<svg viewBox="0 0 24 24" fill="none" aria-hidden="true"><path d="M3 7.5h18v12a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 19.5v-12Z" fill="currentColor" opacity=".12"/><path d="M3 7.5h18v12a1.5 1.5 0 0 1-1.5 1.5h-15A1.5 1.5 0 0 1 3 19.5v-12ZM2 3h20v4.5H2V3Z" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round"/><path d="M9 12h6" stroke="currentColor" stroke-width="1.5" stroke-linecap="round"/></svg>';
  function renderArchiveList() {
    $('#archives-list').innerHTML = archiveState.list.length ? archiveState.list.map(a => `
      <button type="button" class="archive-tile ${String(a.id) === String(archiveState.selectedId) ? 'on' : ''}" data-archive-id="${a.id}" aria-pressed="${String(a.id) === String(archiveState.selectedId)}">
        <span class="archive-tile-icon">${archiveIcon}</span>
        <span class="archive-tile-info"><span class="archive-tile-name">${esc(a.title)}</span><span class="archive-tile-time">${esc(displayTime(a.cutoff_at).slice(0,16))}</span></span>
      </button>`).join('') : '<div class="empty">暂无归档</div>';
  }
  function selectArchiveClass(classes, index) {
    archiveState.classIndex = index;
    const cls = classes[index];
    if (cls) archiveState.preferredClass = { id: cls.id, name: cls.name };
  }

  function restoreArchiveClass(classes) {
    const preferred = archiveState.preferredClass;
    if (!preferred) {
      const initial = classes.findIndex(cls => cls.id != null && cls.id === state.currentClassId);
      selectArchiveClass(classes, Math.max(0, initial));
      return;
    }
    let index = classes.findIndex(cls => cls.id != null && cls.id === preferred.id);
    // 仅在旧归档缺少 ID 时按唯一班名匹配。
    if (index < 0 && (preferred.id == null || classes.every(cls => cls.id == null))) {
      const matches = classes.filter(cls => cls.name === preferred.name);
      if (matches.length === 1) index = classes.indexOf(matches[0]);
    }
    // 缺班时临时展示首班，切回有该班的归档时继续沿用原选择。
    if (index < 0) archiveState.classIndex = 0;
    else if (classes[index].id == null) archiveState.classIndex = index;
    else selectArchiveClass(classes, index);
  }

  async function loadArchive(id) {
    const sameArchive = String(archiveState.data?.id) === String(id);
    archiveState.selectedId = id;
    $('#archives-list').querySelectorAll('[data-archive-id]').forEach(tile => {
      const selected = tile.dataset.archiveId === String(id);
      tile.classList.toggle('on', selected);
      tile.setAttribute('aria-pressed', String(selected));
    });
    revealSelectedChip($('#archives-list'));
    const version = ++archiveState.request;
    archiveState.data = null;
    $('#archives-error').textContent = '';
    $('#archives-detail').innerHTML = '<div class="empty">加载中…</div>';
    try {
      const data = await api(`/api/archives/${id}`);
      if (version !== archiveState.request) return;
      archiveState.data = data;
      if (!sameArchive) {
        archiveState.period = 'current';
        archiveState.month = data.leaderboard?.month ?? '';
      }
      restoreArchiveClass(data.leaderboard?.classes ?? data.classes);
      renderRanking();
    } catch (e) {
      if (version !== archiveState.request) return;
      $('#archives-detail').innerHTML = '';
      $('#archives-error').textContent = e.message;
    }
  }
  async function refreshList(selectedId) {
    const version = ++archiveState.listRequest;
    const data = await api('/api/archives');
    if (version !== archiveState.listRequest) return;
    archiveState.list = data.archives;
    archiveState.availableFrom = data.available_from;
    const id = archiveState.list.find(a => String(a.id) === String(selectedId))?.id || data.archives[0]?.id;
    archiveState.selectedId = id || null;
    renderArchiveList();
    if (id) {
      await loadArchive(id);
    } else {
      archiveState.data = null;
      $('#archives-detail').innerHTML = '<div class="empty">暂无归档</div>';
    }
  }
  document.addEventListener('jiafen:archive-session-ended', () => {
    archiveState.request++;
    archiveState.listRequest++;
    archiveState.session++;
    archiveState.saving = false;
    archiveState.list = [];
    archiveState.data = null;
    archiveState.selectedId = null;
    archiveState.preferredClass = null;
    archiveState.availableFrom = null;
    $('#archive-create-modal').classList.add('hidden');
    $('#archive-create-save').disabled = false;
    $('#archives-list').replaceChildren();
    $('#archives-detail').replaceChildren();
  });
  document.addEventListener('jiafen:archives', async () => {
    if ($('#archives-modal').classList.contains('hidden') || archiveState.saving) return;
    try { await refreshList(archiveState.selectedId); }
    catch (e) { $('#archives-error').textContent = e.message; }
  });
  $('#btn-archives').addEventListener('click', async () => {
    closeBackupMenu();
    if (typeof closeBoardMoreMenu === 'function') closeBoardMoreMenu();
    if (!$('#archives-modal').classList.contains('hidden')) { closeArchives(); return; }
    if (typeof switchWorkspaceView === 'function' && !switchWorkspaceView('archives')) return;
    archiveState.preferredClass = null;
    $('#archives-modal').classList.remove('hidden');
    $('#archives-error').textContent = '';
    $('#archives-detail').innerHTML = '<div class="empty">加载中…</div>';
    $('#archives-new').disabled = true;
    try { await refreshList(); }
    catch (e) { $('#archives-detail').innerHTML = ''; $('#archives-error').textContent = e.message; }
    finally { $('#archives-new').disabled = false; }
    $('#archives-close').focus();
  });
  $('#archives-close').addEventListener('click', () => closeArchives());
  $('#archives-list').addEventListener('click', e => {
    const tile = e.target.closest('[data-archive-id]');
    if (tile) loadArchive(tile.dataset.archiveId);
  });
  $('#archives-detail').addEventListener('click', event => {
    const button = event.target.closest('button');
    if (!button) return;
    const { archiveMode, archiveClass, archiveSubject, archivePeriod, archiveMetric } = button.dataset;
    if (archiveMode) {
      if (archiveState.data.leaderboard && archiveState.subject === 'personal') archiveState.personalMode = archiveMode;
      else archiveState.mode = archiveMode;
    } else if (archiveClass !== undefined) {
      const data = archiveState.data;
      selectArchiveClass(data.leaderboard?.classes ?? data.classes, Number(archiveClass));
    } else if (archiveSubject) archiveState.subject = archiveSubject;
    else if (archivePeriod) {
      archiveState.period = archivePeriod;
      if (archivePeriod === 'current') archiveState.month = archiveState.data.leaderboard.month;
    }
    else if (archiveMetric) archiveState.metric = archiveMetric;
    else return;
    const selector = Array.from(button.attributes).find(attr => attr.name.startsWith('data-archive-'));
    renderRanking();
    $('#archives-detail').querySelector(`[${selector.name}="${selector.value}"]`)?.focus({ preventScroll: true });
  });
  $('#archives-detail').addEventListener('change', event => {
    if (event.target.id !== 'archive-rank-month') return;
    if (!event.target.value || !event.target.validity.valid) {
      event.target.value = archiveState.month;
      return;
    }
    archiveState.month = event.target.value;
    archiveState.period = archiveState.month === archiveState.data.leaderboard.month ? 'current' : 'month';
    renderRanking();
    $('#archive-rank-month').focus({ preventScroll: true });
  });

  function updateArchiveCutoff() {
    const historical = $('#archive-select-cutoff').checked;
    $('#archive-cutoff-row').classList.toggle('hidden', !historical);
    $('#archive-cutoff').disabled = !historical;
    $('#archive-mode-note').textContent = historical ? '按截止时间保存小组累计分，其他榜单依据留存记录恢复。' : '保存当前小组榜、个人榜、月度积分和课均积分。';
  }
  $('#archives-new').addEventListener('click', () => {
    $('#archive-name').value = '';
    $('#archive-select-cutoff').checked = false;
    $('#archive-cutoff').value = inputTime(Date.now());
    updateArchiveCutoff();
    $('#archive-cutoff').min = archiveState.availableFrom ? inputTime(archiveState.availableFrom) : '';
    $('#archive-available').textContent = archiveState.availableFrom ? `最早可归档：${displayTime(archiveState.availableFrom)}` : '';
    $('#archive-create-error').textContent = '';
    $('#archive-create-modal').classList.remove('hidden');
    $('#archive-name').focus();
  });
  $('#archive-select-cutoff').addEventListener('change', updateArchiveCutoff);
  $('#archive-create-cancel').addEventListener('click', closeCreate);
  $('#archive-create-close').addEventListener('click', closeCreate);
  $('#archive-create-modal').addEventListener('click', e => { if (e.target === e.currentTarget) closeCreate(); });
  $('#archive-create-form').addEventListener('submit', async e => {
    e.preventDefault();
    if (archiveState.saving) return;
    const session = archiveState.session;
    archiveState.saving = true;
    $('#archive-create-save').disabled = true;
    $('#archive-create-error').textContent = '';
    let created;
    try {
      created = await api('/api/archives', { method: 'POST', body: {
        title: $('#archive-name').value.trim(), client: CLIENT_ID,
        ...($('#archive-select-cutoff').checked ? { cutoff_at: $('#archive-cutoff').value + '+08:00' } : {}),
      }});
    } catch (error) {
      if (session === archiveState.session) $('#archive-create-error').textContent = error.message;
    } finally {
      if (session === archiveState.session) {
        archiveState.saving = false;
        $('#archive-create-save').disabled = false;
      }
    }
    if (created && session === archiveState.session) {
      closeCreate();
      try { await refreshList(created.id); }
      catch (error) { $('#archives-error').textContent = error.message; }
    }
  });
  document.addEventListener('keydown', e => {
    if (e.key !== 'Escape') return;
    if (!$('#archive-create-modal').classList.contains('hidden')) closeCreate();
    else if (!$('#archives-modal').classList.contains('hidden')) closeArchives();
  });
})();
