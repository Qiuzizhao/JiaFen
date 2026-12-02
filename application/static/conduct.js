(() => {
  const prefix = '/api/conduct';
  const page = $('#conduct-page');
  const assign = $('#conduct-assign');
  const templatePanel = $('#conduct-template-panel');
  const assignmentPanel = $('#conduct-assignment-panel');
  const classList = $('#conduct-classes');
  const mobileNav = $('#conduct-mobile-nav');
  const mobileLayout = page.querySelector('.conduct-layout');
  const narrowScreen = window.matchMedia('(max-width: 720px)');
  const topbar = $('#app > .topbar');
  const visualViewport = window.visualViewport;
  const studentTapTolerance = 12;
  const studentList = $('#conduct-student-list');
  const search = $('#conduct-search');
  const statusFilter = $('#conduct-status-filter');
  const batchButton = $('#conduct-batch');
  const templates = $('#conduct-template-form');
  const detail = $('#conduct-detail');
  const edit = $('#conduct-edit');
  const editPanel = $('#conduct-edit-panel');
  const recordList = $('#conduct-record-list');
  const execution = $('#conduct-execution');
  const field = (form, name) => form.elements.namedItem(name);
  const executionToggle = $('#conduct-toggle-execution');
  const executionState = status => status === 'completed' ? 'executed' : 'unexecuted';
  const executionOptions = { unexecuted: '未执行', executed: '已执行' };
  const executionLabel = status => executionOptions[executionState(status)];
  const toggleLabel = state => state === 'executed' ? '标为未执行' : '标为已执行';
  const toggleStatus = state => state === 'executed' ? 'pending' : 'completed';
  const actionNames = { created: '新增记录', edited: '修改内容', status_changed: '更新执行状态', revoked: '撤销记录' };
  const changeNames = { content: '惩罚措施', reason: '原因', notes: '补充说明', status: '执行状态', completed_at: '执行时间' };
  const emptyLibraries = () => ({ measures: [], reasons: [] });
  let templateLibrary = 'student';
  let classes = [];
  let selectedClass = null;
  let roster = [];
  let rosterLoad = 0;
  let studentTouch = null;
  let assignment = null;
  const picked = new Set();
  let libraries = emptyLibraries();
  let editingTemplate = null;
  let currentRecord = null;
  let assignmentRequest = null;
  let appliedFilters = null;
  let nextBefore = null;
  let epoch = 0;
  let pageLoad = 0;
  let recordsLoad = 0;
  let batch = false;
  let detailLoad = 0;

  function options(select, choices, placeholder) {
    const previous = select.value;
    select.replaceChildren(...(placeholder === undefined ? [] : [new Option(placeholder, '')]),
                           ...choices.map(([id, name]) => new Option(name, id)));
    if ([...select.options].some(option => option.value === previous)) select.value = previous;
  }

  function message(text, error = false) {
    const target = templatePanel.open ? '#conduct-template-message'
      : assignmentPanel.open ? '#conduct-assignment-message' : '#conduct-message';
    const node = $(target);
    node.textContent = text;
    node.classList.toggle('err', error);
  }

  function errorText(error) {
    return error.message || '操作失败，请稍后重试';
  }

  function showEmpty(node, text) {
    const label = document.createElement('p');
    label.className = 'empty';
    label.textContent = text;
    node.replaceChildren(label);
  }

  function uuid() {
    if (crypto.randomUUID) return crypto.randomUUID();
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    bytes[6] = (bytes[6] & 15) | 64;
    bytes[8] = (bytes[8] & 63) | 128;
    const hex = Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
    return [hex.slice(0, 8), hex.slice(8, 12), hex.slice(12, 16), hex.slice(16, 20), hex.slice(20)].join('-');
  }

  function normalizeName(value) {
    return value.toLowerCase().replace(/u:/g, 'v').normalize('NFKD').replace(/u\u0308/g, 'v')
      .replace(/[\p{M}\s.'’·-]/gu, '');
  }

  function matchName(student, query) {
    if (!query || normalizeName(student.name).includes(query)) return true;
    let offsets = new Set();
    for (const syllable of student.search) {
      if (!syllable.length) continue;
      offsets.add(0);
      const next = new Set();
      for (const offset of offsets) {
        const remaining = query.slice(offset);
        for (const spelling of syllable) {
          if (spelling.startsWith(remaining)) return true;
          if (remaining.startsWith(spelling)) next.add(offset + spelling.length);
        }
      }
      offsets = next;
    }
    return false;
  }

  function visibleStudents() {
    const query = normalizeName(search.value);
    return roster.filter(student => matchName(student, query));
  }

  function beginStudentTouch(event) {
    if (event.pointerType !== 'touch') {
      studentTouch = null;
      return;
    }
    if (!event.isPrimary) {
      if (studentTouch) studentTouch.cancelled = true;
      return;
    }
    studentTouch = {
      id: event.pointerId,
      card: event.target.closest('[data-student-id]'),
      x: event.clientX,
      y: event.clientY,
      scrollY: window.scrollY,
      cancelled: false,
    };
  }

  function updateStudentTouch(event) {
    if (!studentTouch || studentTouch.id !== event.pointerId) return;
    if (event.type === 'pointercancel'
      || Math.hypot(event.clientX - studentTouch.x, event.clientY - studentTouch.y) > studentTapTolerance) {
      studentTouch.cancelled = true;
    }
  }

  function ignoreStudentClick(event, button) {
    if (!studentTouch || (!event.detail && event.pointerType !== 'touch')) return false;
    if (studentTouch.cancelled || studentTouch.card !== button || Math.abs(window.scrollY - studentTouch.scrollY) > 4) {
      return true;
    }
    studentTouch = null;
    return false;
  }

  function renderRoster() {
    const filtered = visibleStudents();
    if (!filtered.length) {
      showEmpty(studentList, search.value.trim() ? '没有找到匹配的学生。' : '本班还没有学生。');
    } else {
      studentList.innerHTML = filtered.map(student => `
        <button type="button" class="conduct-student" data-student-id="${student.id}"${batch ? ` aria-pressed="${picked.has(student.id)}"` : ''}>
          <strong>${esc(student.name)}</strong>
          ${student.group_name ? `<small>${esc(student.group_name)}</small>` : ''}
        </button>`).join('');
    }
    const save = $('#conduct-save-batch');
    save.disabled = !picked.size || picked.size > 300;
    save.textContent = picked.size > 300 ? '单次最多 300 人'
      : picked.size ? `为 ${picked.size} 人记录` : '选择学生';
  }

  function setBatch(enabled) {
    batch = enabled;
    picked.clear();
    batchButton.setAttribute('aria-pressed', String(batch));
    batchButton.textContent = batch ? '取消批量' : '批量';
    $('#conduct-batch-actions').classList.toggle('hidden', !batch);
    renderRoster();
  }

  function updateMobileTopbarOffset() {
    const sticky = getComputedStyle(topbar).position === 'sticky';
    page.style.setProperty('--conduct-topbar-height', `${sticky ? topbar.offsetHeight : 0}px`);
  }

  function setMobileView(view) {
    mobileLayout.dataset.mobileView = view;
    for (const button of mobileNav.querySelectorAll('button')) {
      button.setAttribute('aria-pressed', String(button.dataset.conductMobileView === view));
    }
  }

  function revealSelectedClass() {
    if (!narrowScreen.matches) return;
    const selected = classList.querySelector('[aria-pressed="true"]');
    if (!selected) return;
    const rail = classList.getBoundingClientRect();
    const chip = selected.getBoundingClientRect();
    if (chip.left < rail.left) classList.scrollLeft += chip.left - rail.left;
    else if (chip.right > rail.right) classList.scrollLeft += chip.right - rail.right;
  }

  function fitMobileAssignment() {
    const style = assignmentPanel.style;
    if (!assignmentPanel.open || !narrowScreen.matches || !visualViewport) {
      style.removeProperty('--conduct-visible-height');
      style.removeProperty('--conduct-viewport-bottom');
      return;
    }
    const bottom = document.documentElement.clientHeight - visualViewport.height - visualViewport.offsetTop;
    style.setProperty('--conduct-visible-height', `${Math.floor(visualViewport.height)}px`);
    style.setProperty('--conduct-viewport-bottom', `${Math.max(0, Math.floor(bottom))}px`);
  }

  function renderClasses() {
    classList.innerHTML = classes.map(cls => `
      <button type="button" class="ghost" data-class-id="${cls.id}" aria-pressed="${cls.id === selectedClass?.id}">${esc(cls.name)}</button>
    `).join('');
    revealSelectedClass();
  }

  function selectClass(cls) {
    selectedClass = cls;
    roster = [];
    search.value = '';
    search.disabled = true;
    setBatch(false);
    renderClasses();
    statusFilter.value = '';
    $('#conduct-class-action').disabled = !cls;
    batchButton.disabled = true;
    message('');
    void queryRecords();
    const load = ++rosterLoad;
    if (!cls) {
      showEmpty(studentList, '请先在记分板添加班级。');
      return;
    }
    showEmpty(studentList, '正在读取名单…');
    void api(`${prefix}/classes/${cls.id}/roster`).then(students => {
      if (load !== rosterLoad) return;
      roster = students.map(student => ({
        ...student,
        search: student.search.map(variants => [...new Set(variants.flatMap(value => {
          const normalized = normalizeName(value);
          return normalized ? [normalized, normalized[0]] : [];
        }))]),
      }));
      search.disabled = !roster.length;
      batchButton.disabled = roster.length < 2;
      renderRoster();
    }).catch(error => {
      if (load !== rosterLoad) return;
      showEmpty(studentList, '名单加载失败。');
      message(errorText(error), true);
    });
  }

  function openAssignment(targetType, students = []) {
    if (!selectedClass || assignmentPanel.open) return;
    const changedScope = assignment && assignment.target_type !== targetType;
    assignment = {
      class_id: selectedClass.id,
      target_type: targetType,
      target_ids: targetType === 'class' ? [selectedClass.id] : students.map(student => student.id),
    };
    for (const name of ['content', 'reason']) {
      field(assign, name).value = '';
      field(assign, `save_${name}_template`).checked = false;
    }
    const label = targetType === 'class' ? `${selectedClass.name} · 全班`
      : `${selectedClass.name} · ${students.map(student => student.name).join('、')}`;
    $('#conduct-assignment-target').textContent = label;
    $('#conduct-assignment-title').textContent = targetType === 'class' ? '新增班级惩罚' : '新增学生惩罚';
    $('#conduct-submit').textContent = students.length > 1 ? `保存 ${students.length} 条记录` : '保存记录';
    updateAssignmentTemplates(changedScope);
    assignmentPanel.showModal();
    fitMobileAssignment();
    const choices = assign.querySelector('[data-conduct-choices="content"]');
    (choices.querySelector(':checked') || choices.querySelector('input'))?.focus({ preventScroll: true });
    message('');
  }

  function assignmentChoice(name) {
    return assign.querySelector(`[name="${name}_template_id"]:checked`)?.value || '';
  }

  function updateAssignmentSubmit() {
    const button = $('#conduct-submit');
    button.disabled = button.dataset.saving === '1' || ['content', 'reason'].some(name => {
      const choice = assignmentChoice(name);
      return !choice || (choice === 'custom' && !field(assign, name).value.trim());
    });
  }

  function templateItems(library) {
    if (library === 'reasons') return libraries.reasons;
    return libraries.measures.filter(item => item.target_type === library);
  }

  function updateAssignmentTemplates(resetMeasure = false) {
    const scope = assignment?.target_type || 'student';
    for (const [fieldName, library] of [['content', scope], ['reason', 'reasons']]) {
      const available = templateItems(library).filter(item => item.enabled);
      const container = assign.querySelector(`[data-conduct-choices="${fieldName}"]`);
      const previous = fieldName === 'content' && resetMeasure ? '' : assignmentChoice(fieldName);
      const hadOnlyCustom = previous === 'custom' && container.children.length === 1;
      const keepCustom = previous === 'custom' && (!hadOnlyCustom || field(assign, fieldName).value.trim());
      const previousTemplate = previous === 'custom' ? '' : previous;
      const selected = !available.length || keepCustom ? 'custom' : previousTemplate;
      const choices = [...available.map(item => [String(item.id), item.name]), ['custom', '自定义']];
      container.innerHTML = choices.map(([id, label]) => `
        <label class="conduct-option${id === 'custom' ? ' conduct-option-custom' : ''}">
          <input type="radio" name="${fieldName}_template_id" value="${id}" required${id === selected ? ' checked' : ''}>
          <span>${esc(label)}</span>
        </label>`).join('');
      updateCustomField(fieldName);
    }
    updateAssignmentSubmit();
  }

  function updateCustomField(name) {
    const selectedId = assignmentChoice(name);
    const custom = selectedId === 'custom';
    const editor = field(assign, name);
    assign.querySelector(`[data-conduct-custom="${name}"]`).classList.toggle('hidden', !custom);
    editor.required = custom;
    editor.disabled = !custom;
    if (name === 'content') {
      const selected = libraries.measures.find(item => String(item.id) === selectedId);
      const preview = $('#conduct-content-preview');
      const description = selected && selected.content !== selected.name ? selected.content : '';
      preview.textContent = description;
      preview.classList.toggle('hidden', !description);
    }
  }

  async function loadLibraries() {
    const [measures, reasons] = await Promise.all([
      api(`${prefix}/templates/measures`), api(`${prefix}/templates/reasons`),
    ]);
    return { measures, reasons };
  }

  function showTemplateLibrary(library) {
    templateLibrary = library;
    for (const button of page.querySelectorAll('[data-conduct-library]')) {
      const active = button.dataset.conductLibrary === library;
      button.classList.toggle('on', active);
      button.setAttribute('aria-pressed', String(active));
    }
    resetTemplateEditor();
    renderTemplates();
  }

  async function open() {
    if (!sessionVerified || !dataReady) return;
    if (!openConductWorkspace()) return;
    const version = epoch;
    const load = ++pageLoad;
    try {
      const [loadedClasses, loaded] = await Promise.all([api('/api/classes'), loadLibraries()]);
      if (version !== epoch || load !== pageLoad || page.classList.contains('hidden')) return;
      classes = loadedClasses;
      libraries = loaded;
      const preferred = selectedClass?.id ?? state.currentClassId;
      selectClass(classes.find(cls => cls.id === preferred) || classes[0] || null);
      updateAssignmentTemplates();
      renderTemplates();
    } catch (error) {
      if (version === epoch && load === pageLoad) message(errorText(error), true);
    }
  }

  async function distribute(event) {
    event.preventDefault();
    const submit = $('#conduct-submit');
    if (submit.disabled || !assignment) return;
    const body = { ...assignment };
    for (const name of ['content', 'reason']) {
      const id = assignmentChoice(name);
      if (id !== 'custom') body[`${name}_template_id`] = Number(id);
      else {
        body[name] = field(assign, name).value;
        body[`save_${name}_template`] = field(assign, `save_${name}_template`).checked;
      }
    }
    const signature = JSON.stringify(body);
    if (assignmentRequest?.signature !== signature) assignmentRequest = { signature, id: uuid() };
    body.request_id = assignmentRequest.id;
    const version = epoch;
    const controls = [...assign.elements, $('#conduct-assignment-close'), $('#conduct-assignment-cancel')]
      .filter(control => !control.disabled);
    submit.dataset.saving = '1';
    controls.forEach(control => { control.disabled = true; });
    message('');
    try {
      const result = await api(`${prefix}/records`, { method: 'POST', body });
      if (version !== epoch) return;
      assignmentRequest = null;
      assignmentPanel.close();
      message(`已保存 ${result.ids.length} 条记录。`);
      statusFilter.value = '';
      if (batch) setBatch(false);
      void queryRecords();
      for (const name of ['content', 'reason']) {
        field(assign, name).value = '';
        field(assign, `save_${name}_template`).checked = false;
      }
      if (body.save_content_template || body.save_reason_template) {
        const loaded = await loadLibraries();
        if (version !== epoch) return;
        libraries = loaded;
        updateAssignmentTemplates();
        renderTemplates();
      }
    } catch (error) {
      if (version === epoch) message(errorText(error), true);
    } finally {
      if (version === epoch) {
        controls.forEach(control => { control.disabled = false; });
        delete submit.dataset.saving;
        updateAssignmentSubmit();
      }
    }
  }

  function timeLabel(stamp) {
    return stamp ? stamp.slice(0, 19) : '—';
  }

  function recordTarget(record) {
    if (record.target_type === 'class') return `${record.class_name} · 全班`;
    return [record.target_name, record.class_name, record.group_name].filter(Boolean).join(' · ');
  }

  async function queryRecords(append = false) {
    const more = $('#conduct-more');
    if (append && (!appliedFilters || !nextBefore)) return;
    const query = append ? new URLSearchParams(appliedFilters) : new URLSearchParams();
    if (append) query.set('before', nextBefore);
    else {
      if (!selectedClass) {
        recordsLoad++;
        nextBefore = null;
        more.classList.add('hidden');
        showEmpty(recordList, '选班后查看记录。');
        return;
      }
      query.set('class_id', selectedClass.id);
      if (statusFilter.value) query.set('status', statusFilter.value);
      appliedFilters = query;
      nextBefore = null;
      more.classList.add('hidden');
      showEmpty(recordList, '正在读取记录…');
    }
    const version = epoch;
    const load = ++recordsLoad;
    more.disabled = true;
    try {
      const data = await api(`${prefix}/records?${query}`);
      if (version !== epoch || load !== recordsLoad) return;
      if (!data.records.length && !append) {
        showEmpty(recordList, '暂无符合条件的记录。');
      } else {
        const rows = data.records.map(record => {
          const name = record.target_type === 'class' ? '全班' : record.target_name;
          const state = executionState(record.status);
          return `
            <li class="conduct-row">
              <button type="button" class="conduct-record-button" data-record-id="${record.id}" aria-label="${esc(name)}的惩罚详情">
                <strong>${esc(name)}</strong>
                <span class="conduct-record-text">${esc(record.content)}</span>
                <small>${timeLabel(record.created_at).slice(0, 16)}</small>
              </button>
              <button type="button" class="conduct-status" data-execution-id="${record.id}" data-revision="${record.revision}"
                data-status="${state}" data-name="${esc(name)}" aria-label="${esc(name)}：${executionOptions[state]}，${toggleLabel(state)}"
                title="${toggleLabel(state)}">${executionOptions[state]}</button>
            </li>`;
        }).join('');
        if (append) recordList.querySelector('ul').insertAdjacentHTML('beforeend', rows);
        else recordList.innerHTML = `<ul class="conduct-rows">${rows}</ul>`;
      }
      nextBefore = data.next_before;
      more.classList.toggle('hidden', !nextBefore);
    } catch (error) {
      if (version === epoch && load === recordsLoad) {
        if (!append) recordList.replaceChildren();
        message(errorText(error), true);
      }
    } finally {
      if (version === epoch && load === recordsLoad) more.disabled = false;
    }
  }

  async function toggleRowExecution(button) {
    if (button.disabled) return;
    const { executionId, name, revision } = button.dataset;
    const status = toggleStatus(button.dataset.status);
    const state = executionState(status);
    const classId = selectedClass?.id;
    const version = epoch;
    const load = recordsLoad;
    const hadFocus = document.activeElement === button;
    const detailButton = button.closest('.conduct-row').querySelector('[data-record-id]');
    button.disabled = true;
    detailButton.disabled = true;
    try {
      const result = await api(`${prefix}/records/${executionId}`, {
        method: 'PATCH', body: { revision: Number(revision), status },
      });
      if (version !== epoch || selectedClass?.id !== classId || page.classList.contains('hidden')) return;
      const currentButton = recordList.querySelector(`[data-execution-id="${executionId}"]`);
      if (!currentButton) {
        if (load !== recordsLoad) void queryRecords();
        return;
      }
      if (Number(currentButton.dataset.revision) > result.revision) return;
      if (statusFilter.value && statusFilter.value !== state) {
        const row = currentButton.closest('.conduct-row');
        const adjacent = row.nextElementSibling || row.previousElementSibling;
        row.remove();
        if (hadFocus && document.activeElement === document.body) {
          const next = adjacent?.querySelector('[data-execution-id]:not(:disabled)');
          (next || statusFilter).focus();
        }
        if (!recordList.querySelector('li')) void queryRecords();
        return;
      }
      currentButton.dataset.status = state;
      currentButton.dataset.revision = String(result.revision);
      currentButton.textContent = executionOptions[state];
      currentButton.title = toggleLabel(state);
      currentButton.setAttribute('aria-label', `${name}：${executionOptions[state]}，${toggleLabel(state)}`);
    } catch (error) {
      if (version !== epoch || selectedClass?.id !== classId || page.classList.contains('hidden')) return;
      const text = errorText(error);
      message(text.startsWith('记录已更新') ? '记录已更新，请重新确认状态。' : text, true);
      void queryRecords();
    } finally {
      button.disabled = false;
      detailButton.disabled = false;
      if (hadFocus && button.isConnected && document.activeElement === document.body) button.focus();
    }
  }

  function detailError(text) {
    $('#conduct-detail-message').textContent = text;
  }

  function renderRecord(record, preserveDraft = false) {
    currentRecord = record;
    const meta = [
      ['对象', recordTarget(record)], ['措施', record.content], ['原因', record.reason],
      ...(record.notes ? [['备注', record.notes]] : []),
      ['执行状态', executionLabel(record.status)],
      ...(record.completed_at ? [['执行时间', timeLabel(record.completed_at)]] : []),
    ];
    $('#conduct-detail-meta').innerHTML = meta.map(([key, value]) => `<dt>${key}</dt><dd>${esc(value)}</dd>`).join('');
    const revoked = record.status === 'revoked';
    for (const key of ['content', 'reason', 'notes']) {
      if (!preserveDraft || revoked) field(edit, key).value = record[key];
      field(edit, key).readOnly = revoked;
    }
    editPanel.classList.toggle('hidden', revoked);
    execution.classList.toggle('hidden', revoked);
    executionToggle.textContent = toggleLabel(executionState(record.status));
    $('#conduct-audit').innerHTML = record.history.map(item => {
      const changes = Object.entries(item.changes).map(([key, { before, after }]) => {
        if (key === 'status' && (after === 'revoked' || executionState(before) === executionState(after))) return '';
        const show = value => esc(key === 'status' ? executionLabel(value) : value || '—');
        return `<p>${changeNames[key]}　${show(before)} → ${show(after)}</p>`;
      }).join('');
      return `<li><strong>${actionNames[item.action]}</strong>
        <small>${timeLabel(item.created_at)} · ${esc(item.actor_name)}</small>${changes}</li>`;
    }).join('');
  }

  async function openRecord(id) {
    const version = epoch;
    const load = ++detailLoad;
    try {
      const record = await api(`${prefix}/records/${id}`);
      if (version !== epoch || load !== detailLoad || page.classList.contains('hidden')) return;
      detailError('');
      detail.querySelectorAll('details').forEach(section => { section.open = false; });
      renderRecord(record);
      if (!detail.open) detail.showModal();
    } catch (error) {
      if (version === epoch && load === detailLoad) message(errorText(error), true);
    }
  }

  async function updateRecord(changes) {
    if (!currentRecord) return;
    const controls = [...detail.querySelectorAll('button:not(#conduct-detail-close)')];
    if (controls.some(control => control.disabled)) return;
    const { id, revision } = currentRecord;
    const version = epoch;
    const load = detailLoad;
    controls.forEach(control => { control.disabled = true; });
    detailError('');
    try {
      await api(`${prefix}/records/${id}`, { method: 'PATCH', body: { revision, ...changes } });
      if (version !== epoch) return;
      void queryRecords();
      if (changes.status === 'revoked' && load === detailLoad && detail.open) {
        detail.close();
        message('已撤销记录。');
        return;
      }
      if (load === detailLoad && detail.open) {
        const record = await api(`${prefix}/records/${id}`);
        if (version === epoch && load === detailLoad && detail.open) {
          renderRecord(record, Boolean(changes.status));
        }
      }
    } catch (error) {
      if (version === epoch && load === detailLoad && detail.open) detailError(errorText(error));
    } finally {
      if (version === epoch) controls.forEach(control => { control.disabled = false; });
    }
  }

  function resetTemplateEditor(template = null) {
    editingTemplate = template?.id ?? null;
    templates.reset();
    const measures = templateLibrary !== 'reasons';
    $('#conduct-template-content').classList.toggle('hidden', !measures);
    if (template) {
      field(templates, 'name').value = template.name;
      field(templates, 'sort_order').value = template.sort_order;
      field(templates, 'enabled').checked = Boolean(template.enabled);
      if (measures) {
        field(templates, 'content').value = template.content;
      }
    }
    templates.querySelector('[type=submit]').textContent = template ? '保存模板' : '新增模板';
    $('#conduct-template-cancel').classList.toggle('hidden', !template);
  }

  function renderTemplates() {
    const container = $('#conduct-template-list');
    const library = templateItems(templateLibrary);
    if (!library.length) {
      showEmpty(container, '暂无模板，可在上方新增。');
      return;
    }
    container.innerHTML = `<ul class="conduct-rows">${library.map(template => `
      <li class="conduct-row">
        <div><strong>${esc(template.name)}</strong>
          ${template.content && template.content !== template.name ? `<p>${esc(template.content)}</p>` : ''}
          <small>${template.enabled ? '启用' : '停用'} · 排序 ${template.sort_order}</small></div>
        <div class="conduct-actions">
          <button class="ghost" type="button" data-template-edit="${template.id}">编辑</button>
          <button class="ghost" type="button" data-template-delete="${template.id}">删除</button>
        </div>
      </li>`).join('')}</ul>`;
  }

  async function saveTemplate(button, id, method, body) {
    if (button.disabled) return;
    const library = templateLibrary;
    const endpoint = library === 'reasons' ? 'reasons' : 'measures';
    const version = epoch;
    button.disabled = true;
    message('');
    try {
      await api(`${prefix}/templates/${endpoint}${id ? `/${id}` : ''}`, { method, body });
      if (version !== epoch) return;
      const list = await api(`${prefix}/templates/${endpoint}`);
      if (version !== epoch) return;
      libraries[endpoint] = list;
      if (templateLibrary === library) {
        if (method !== 'DELETE' || id === editingTemplate) resetTemplateEditor();
        renderTemplates();
        message(method === 'DELETE' ? '已删除模板。' : '已保存模板。');
      }
      updateAssignmentTemplates();
    } catch (error) {
      if (version === epoch) message(errorText(error), true);
    } finally {
      button.disabled = false;
    }
  }

  $('#btn-conduct').addEventListener('click', () => {
    if (page.classList.contains('hidden')) void open();
    else closeConductWorkspace();
  });
  page.querySelector('.conduct-nav').addEventListener('click', event => {
    const button = event.target.closest('[data-conduct-library]');
    if (button && button.dataset.conductLibrary !== templateLibrary) showTemplateLibrary(button.dataset.conductLibrary);
  });
  classList.addEventListener('click', event => {
    const item = event.target.closest('[data-class-id]');
    if (!item || Number(item.dataset.classId) === selectedClass?.id) return;
    selectClass(classes.find(cls => cls.id === Number(item.dataset.classId)));
    classList.querySelector('[aria-pressed="true"]')?.focus({ preventScroll: true });
  });
  mobileNav.addEventListener('click', event => {
    const button = event.target.closest('[data-conduct-mobile-view]');
    if (!button || button.getAttribute('aria-pressed') === 'true') return;
    setMobileView(button.dataset.conductMobileView);
    const top = parseFloat(getComputedStyle(mobileNav).top);
    const panelTop = mobileLayout.getBoundingClientRect().top;
    const visibleTop = top + mobileNav.offsetHeight + 10;
    if (panelTop < visibleTop) window.scrollBy(0, panelTop - visibleTop);
  });
  new ResizeObserver(updateMobileTopbarOffset).observe(topbar);
  narrowScreen.addEventListener('change', () => {
    updateMobileTopbarOffset();
    revealSelectedClass();
    fitMobileAssignment();
  });
  visualViewport?.addEventListener('resize', fitMobileAssignment);
  visualViewport?.addEventListener('scroll', fitMobileAssignment);
  assignmentPanel.addEventListener('close', fitMobileAssignment);
  search.addEventListener('input', renderRoster);
  search.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.isComposing || batch) return;
    const matches = visibleStudents();
    if (matches.length === 1) {
      event.preventDefault();
      openAssignment('student', matches);
    }
  });
  page.addEventListener('pointerdown', beginStudentTouch, { capture: true, passive: true });
  for (const name of ['pointermove', 'pointerup', 'pointercancel']) {
    document.addEventListener(name, updateStudentTouch, { capture: true, passive: true });
  }
  studentList.addEventListener('click', event => {
    const button = event.target.closest('[data-student-id]');
    if (!button || ignoreStudentClick(event, button)) return;
    const student = roster.find(item => item.id === Number(button.dataset.studentId));
    if (!student) return;
    if (!batch) {
      openAssignment('student', [student]);
      return;
    }
    if (picked.has(student.id)) picked.delete(student.id);
    else picked.add(student.id);
    renderRoster();
    studentList.querySelector(`[data-student-id="${student.id}"]`)?.focus();
  });
  batchButton.addEventListener('click', () => setBatch(!batch));
  $('#conduct-save-batch').addEventListener('click', () =>
    openAssignment('student', roster.filter(student => picked.has(student.id))));
  $('#conduct-class-action').addEventListener('click', () => openAssignment('class'));
  for (const button of ['#conduct-assignment-close', '#conduct-assignment-cancel']) {
    $(button).addEventListener('click', () => assignmentPanel.close());
  }
  assignmentPanel.addEventListener('cancel', event => {
    if ($('#conduct-submit').dataset.saving === '1') event.preventDefault();
  });
  assign.addEventListener('change', event => {
    const group = event.target.closest('[data-conduct-choices]');
    if (!group) return;
    updateCustomField(group.dataset.conductChoices);
    updateAssignmentSubmit();
  });
  assign.addEventListener('input', event => {
    if (event.target.matches('textarea')) updateAssignmentSubmit();
  });
  assign.addEventListener('submit', distribute);
  options(statusFilter, Object.entries(executionOptions), '全部状态');
  statusFilter.addEventListener('change', () => queryRecords());
  $('#conduct-template-open').addEventListener('click', () => {
    templatePanel.showModal();
    message('');
  });
  $('#conduct-template-close').addEventListener('click', () => templatePanel.close());
  $('#conduct-more').addEventListener('click', () => queryRecords(true));
  recordList.addEventListener('click', event => {
    const status = event.target.closest('[data-execution-id]');
    if (status) void toggleRowExecution(status);
    const record = event.target.closest('[data-record-id]');
    if (record) void openRecord(record.dataset.recordId);
  });
  $('#conduct-detail-close').addEventListener('click', () => detail.close());
  detail.addEventListener('close', () => {
    if (!detail.open) { currentRecord = null; detailLoad++; }
  });
  edit.addEventListener('submit', event => {
    event.preventDefault();
    void updateRecord(Object.fromEntries(new FormData(edit)));
  });
  executionToggle.addEventListener('click', () => {
    if (currentRecord) void updateRecord({ status: toggleStatus(executionState(currentRecord.status)) });
  });
  $('#conduct-revoke').addEventListener('click', () => {
    if (confirm('撤销这条惩罚记录？记录和操作历史会保留。')) void updateRecord({ status: 'revoked' });
  });
  templates.addEventListener('submit', event => {
    event.preventDefault();
    const body = {
      name: field(templates, 'name').value, sort_order: field(templates, 'sort_order').valueAsNumber,
      enabled: field(templates, 'enabled').checked,
    };
    if (templateLibrary !== 'reasons') {
      body.target_type = templateLibrary;
      body.content = field(templates, 'content').value.trim() || body.name;
    }
    void saveTemplate(templates.querySelector('[type=submit]'), editingTemplate, editingTemplate ? 'PUT' : 'POST', body);
  });
  $('#conduct-template-cancel').addEventListener('click', () => resetTemplateEditor());
  $('#conduct-template-list').addEventListener('click', event => {
    const editor = event.target.closest('[data-template-edit]');
    if (editor) {
      resetTemplateEditor(templateItems(templateLibrary).find(item => item.id === Number(editor.dataset.templateEdit)));
      field(templates, 'name').focus();
    }
    const remove = event.target.closest('[data-template-delete]');
    if (remove && confirm('删除该模板？历史记录中的内容会保留。')) {
      void saveTemplate(remove, Number(remove.dataset.templateDelete), 'DELETE');
    }
  });

  document.addEventListener('jiafen:conduct-session-ended', () => {
    epoch++;
    pageLoad++;
    recordsLoad++;
    detailLoad++;
    rosterLoad++;
    studentTouch = null;
    classes = [];
    selectedClass = null;
    roster = [];
    libraries = emptyLibraries();
    assignmentRequest = currentRecord = appliedFilters = nextBefore = null;
    detail.close();
    templatePanel.close();
    assignmentPanel.close();
    assignment = null;
    statusFilter.value = '';
    search.value = '';
    search.disabled = true;
    batchButton.disabled = true;
    $('#conduct-class-action').disabled = true;
    for (const form of [assign, templates, edit]) {
      form.reset();
      form.querySelectorAll(':disabled').forEach(control => { control.disabled = false; });
    }
    execution.querySelectorAll('button').forEach(button => { button.disabled = false; });
    edit.querySelectorAll('textarea').forEach(control => { control.value = ''; });
    renderClasses();
    for (const selector of ['#conduct-record-list', '#conduct-template-list', '#conduct-detail-meta', '#conduct-audit']) {
      $(selector).replaceChildren();
    }
    delete $('#conduct-submit').dataset.saving;
    $('#conduct-assignment-close').disabled = false;
    $('#conduct-assignment-cancel').disabled = false;
    setBatch(false);
    setMobileView('students');
    page.querySelectorAll('details').forEach(section => { section.open = false; });
    showTemplateLibrary('student');
    updateAssignmentTemplates();
    message('');
    detailError('');
  });
  updateAssignmentTemplates();
})();
