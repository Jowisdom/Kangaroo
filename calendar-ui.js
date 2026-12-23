'use strict';

const { Calendar } = require('@fullcalendar/core');
const dayGrid = require('@fullcalendar/daygrid').default;
const timeGrid = require('@fullcalendar/timegrid').default;
const interaction = require('@fullcalendar/interaction').default;
const { Draggable } = require('@fullcalendar/interaction');
const zhCN = require('@fullcalendar/core/locales/zh-cn').default;
const model = require('./calendar-model');

function localDate(date) {
    return `${String(date.getFullYear()).padStart(4, '0')}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function localTime(date) { return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`; }
function fromCalendarDates(start, end, allDay, old = {}) {
    if (!start) return null;
    const resolvedEnd = end || new Date(start.getTime() + (allDay ? 86400000 : 3600000));
    const startDate = localDate(start);
    // An external one-hour task dropped into the all-day row can have an end
    // on the same date. FullCalendar's all-day end is otherwise exclusive.
    const exclusiveAllDayEnd = localDate(resolvedEnd) > startDate ? localDate(resolvedEnd) : model.addCalendarDays(startDate, 1);
    return model.normalizeCalendarSchedule({
        ...old,
        startDate,
        endDate: allDay ? model.addCalendarDays(exclusiveAllDayEnd, -1) : localDate(resolvedEnd),
        startTime: allDay ? null : localTime(start),
        endTime: allDay ? null : localTime(resolvedEnd),
        allDay
    });
}
function toCalendarEvent(todo, emptyTitle = '（空的待办）') {
    const schedule = model.parseCalendarSchedule(todo.calendar);
    if (!schedule) return null;
    const color = schedule.color || model.calendarColorForIdentity(todo.stableId || `${todo.bundlePath}::${todo.kindIndex}`);
    return {
        id: `${todo.bundlePath}::${todo.stableId || todo.kindIndex}`,
        title: todo.text || emptyTitle,
        start: schedule.allDay ? schedule.startDate : `${schedule.startDate}T${schedule.startTime}:00`,
        end: schedule.allDay ? model.addCalendarDays(schedule.endDate, 1) : `${schedule.endDate}T${schedule.endTime}:00`,
        allDay: schedule.allDay,
        display: 'block',
        backgroundColor: `${color}57`,
        textColor: 'var(--text)',
        classNames: todo.checked ? ['calendar-event-done'] : [],
        extendedProps: { todo }
    };
}

function mountCalendarWorkspace(api) {
    const root = document.getElementById('calendar-workspace');
    const openButton = document.getElementById('sidebar-tab-calendar');
    if (!root || !openButton) return null;
    const { t, translateText } = api;
    const monthTitle = date => date.toLocaleDateString(api.language, { year: 'numeric', month: 'long' });
    root.innerHTML = `<div class="calendar-toolbar">
      <button type="button" class="calendar-nav-button" data-action="back" title="返回编辑器" aria-label="返回编辑器"><i class="fa-solid fa-arrow-left" aria-hidden="true"></i></button>
      <button type="button" data-action="today">今天</button>
      <button type="button" class="calendar-nav-button" data-action="previous" title="上一个时间段" aria-label="上一个时间段"><i class="fa-solid fa-chevron-left" aria-hidden="true"></i></button>
      <button type="button" class="calendar-nav-button" data-action="next" title="下一个时间段" aria-label="下一个时间段"><i class="fa-solid fa-chevron-right" aria-hidden="true"></i></button>
      <button type="button" class="calendar-title" data-action="jump" aria-label="选择年份和月份" aria-expanded="false"></button>
      <button type="button" data-view="timeGridDay">日视图</button>
      <button type="button" data-view="timeGridWeek">周视图</button>
      <button type="button" data-view="dayGridMonth">月视图</button>
      <button type="button" data-action="undo" title="撤销上一次安排" disabled>撤销</button>
      <button type="button" data-action="reminders" title="查看待办提醒">提醒</button>
      <button type="button" data-action="background" title="开启后关闭窗口时保留后台运行；完全退出后不再提醒">后台：关</button>
      <button type="button" data-action="new" aria-label="新建待办">＋</button>
    </div><div class="calendar-jump" hidden><form class="calendar-jump-form"><label>年<input name="year" type="number" min="1" max="9999" required></label><label>月<select name="month">${Array.from({ length: 12 }, (_, i) => `<option value="${i + 1}">${i + 1} 月</option>`).join('')}</select></label><button type="submit">跳转</button></form></div><div class="calendar-stage"></div>
    <dialog id="calendar-todo-dialog" class="calendar-dialog" aria-labelledby="calendar-todo-title"><form method="dialog">
      <header class="calendar-dialog-header"><span class="calendar-dialog-header-icon" aria-hidden="true"><i class="fa-solid fa-check"></i></span><div><h2 id="calendar-todo-title">待办安排</h2><p>在日历中创建和管理你的待办事项</p></div><i class="fa-regular fa-calendar-check calendar-dialog-header-art" aria-hidden="true"></i><button type="button" class="calendar-dialog-close" data-dialog="close" aria-label="关闭"><i class="fa-solid fa-xmark" aria-hidden="true"></i></button></header>
      <label><span class="calendar-field-label"><i class="fa-regular fa-file-lines" aria-hidden="true"></i>待办标题</span><input name="title" required maxlength="500" autocomplete="off"></label>
      <label class="calendar-check"><input type="checkbox" name="allDay"> 全天</label>
      <div class="calendar-fields"><label><span class="calendar-field-label"><i class="fa-regular fa-calendar" aria-hidden="true"></i>开始日期</span><input type="date" name="startDate" required></label><label><span class="calendar-field-label"><i class="fa-regular fa-clock" aria-hidden="true"></i>开始时间</span><input type="text" name="startTime" inputmode="numeric" placeholder="HH:mm" maxlength="5" pattern="([01][0-9]|2[0-3]):[0-5][0-9]" title="请输入 00:00 至 23:59" required></label></div>
      <div class="calendar-fields"><label><span class="calendar-field-label"><i class="fa-regular fa-calendar" aria-hidden="true"></i>结束日期</span><input type="date" name="endDate" required></label><label><span class="calendar-field-label"><i class="fa-regular fa-clock" aria-hidden="true"></i>结束时间</span><input type="text" name="endTime" inputmode="numeric" placeholder="HH:mm" maxlength="5" pattern="([01][0-9]|2[0-3]):[0-5][0-9]" title="请输入 00:00 至 23:59" required></label></div>
      <div class="calendar-fields"><label><span class="calendar-field-label"><i class="fa-regular fa-flag" aria-hidden="true"></i>截止日期（可选）</span><input type="date" name="dueDate"></label><label><span class="calendar-field-label"><i class="fa-regular fa-bell" aria-hidden="true"></i>提醒</span><select name="reminder"><option value="">不提醒</option><option value="0">开始时</option><option value="5">提前 5 分钟</option><option value="15">提前 15 分钟</option><option value="30">提前 30 分钟</option><option value="60">提前 1 小时</option><option value="1440">提前 1 天</option><option value="custom">自定义</option></select></label></div>
      <label class="calendar-custom-reminder" hidden>提前分钟数<input name="customReminder" type="number" min="0" max="525600" step="1"></label>
      <small class="calendar-reminder-note"><i class="fa-solid fa-circle-info" aria-hidden="true"></i>全天任务以开始日 09:00 作为提醒时间。</small>
      <div class="calendar-color-field"><span class="calendar-field-label"><i class="fa-solid fa-palette" aria-hidden="true"></i>颜色</span><div class="calendar-color-options" role="group" aria-label="选择颜色">${['#a873e9','#f29db9','#f5b9a5','#f9d77c','#ace3a8','#86dccc','#8bd3eb','#9cb5f2','#aab5ca'].map(color => `<button type="button" class="calendar-color-swatch" data-color="${color}" aria-label="${color}" aria-pressed="false" style="--swatch:${color}"><span></span></button>`).join('')}<label class="calendar-custom-color" title="自定义颜色"><input type="color" name="color" value="#748ce6" aria-label="自定义颜色"><i class="fa-solid fa-plus" aria-hidden="true"></i></label></div></div>
      <label class="calendar-check calendar-completed"><input type="checkbox" name="checked"> 已完成</label>
      <div class="calendar-error" role="alert"></div>
      <div class="calendar-dialog-actions"><div class="calendar-secondary-actions"><button type="button" data-dialog="project"><i class="fa-regular fa-file-lines" aria-hidden="true"></i><span>转为待办项目文档</span></button><button type="button" data-dialog="open"><i class="fa-solid fa-arrow-up-right-from-square" aria-hidden="true"></i><span>打开原文</span></button><button type="button" data-dialog="locate-calendar"><i class="fa-regular fa-calendar" aria-hidden="true"></i><span>跳转到日历</span></button><button type="button" data-dialog="clear"><i class="fa-solid fa-calendar-xmark" aria-hidden="true"></i><span>清除安排</span></button></div><div class="calendar-primary-actions"><button type="button" data-dialog="delete" class="calendar-delete"><i class="fa-regular fa-trash-can" aria-hidden="true"></i><span>删除待办</span></button><button type="button" data-dialog="cancel">取消</button><button class="calendar-primary" type="submit">确定</button></div></div>
    </form></dialog><dialog class="calendar-dialog calendar-reminder-dialog"><form method="dialog"><h2>待办提醒</h2><div class="calendar-reminder-list"></div><div class="calendar-dialog-actions"><button>关闭</button></div></form></dialog>`;
    // Capture only the authored template, before user titles and events are inserted.
    const labels = [];
    for (const element of root.querySelectorAll('*')) {
        for (const attribute of ['title', 'aria-label']) {
            const key = element.getAttribute(attribute);
            if (key && !key.startsWith('#')) labels.push(() => element.setAttribute(attribute, t(key)));
        }
        if (element.closest('.calendar-jump select')) continue;
        for (const node of element.childNodes) {
            if (node.nodeType !== 3 || !node.textContent.trim()) continue;
            const key = node.textContent.trim();
            labels.push(() => { node.textContent = t(key); });
        }
    }
    const stage = root.querySelector('.calendar-stage');
    const title = root.querySelector('.calendar-title');
    const jump = root.querySelector('.calendar-jump');
    const jumpForm = jump.querySelector('form');
    const undoButton = root.querySelector('[data-action="undo"]');
    const dialog = root.querySelector('dialog');
    const form = dialog.querySelector('form');
    const fields = form.elements;
    const locateButton = form.querySelector('[data-dialog="locate-calendar"]');
    function updateLocateTitle() {
        locateButton.title = t(locateButton.disabled ? '待办尚未安排日期' : '跳转到待办开始的日期');
    }
    const errorNode = form.querySelector('.calendar-error');
    let formError = '';
    function showFormError(message) {
        formError = message;
        errorNode.textContent = translateText(message);
    }
    const reminderDialog = root.querySelector('.calendar-reminder-dialog');
    const reminderList = root.querySelector('.calendar-reminder-list');
    const reminderButton = root.querySelector('[data-action="reminders"]');
    const backgroundButton = root.querySelector('[data-action="background"]');
    let active = false;
    let undo = null;
    let editingTodo = null;
    let previousClick = null;
    let externalDrag = null;
    let refreshToken = 0;
    let busy = false;
    let locatedTodo = null;
    let locateTimer = null;
    let diaryMarkerFrame = 0;
    let calendarResizeFrame = 0;

    function refreshDiaryMarkers() {
        if (!active) return;
        const keys = api.diaryDateKeys();
        stage.querySelectorAll('.calendar-diary-marker').forEach(marker => marker.remove());
        const isMonth = calendar.view.type === 'calendarMonthFlow';
        const selector = isMonth ? '.fc-daygrid-day[data-date]' : '.fc-col-header-cell[data-date]';
        for (const cell of stage.querySelectorAll(selector)) {
            const date = cell.getAttribute('data-date');
            if (!model.isDate(date)) continue;
            const hasDiary = keys.has(date);
            const anchor = cell.querySelector(isMonth ? '.fc-daygrid-day-top' : '.fc-col-header-cell-cushion');
            if (!anchor) continue;
            const marker = document.createElement('span');
            marker.className = `calendar-diary-marker ${hasDiary ? 'has-diary' : 'no-diary'}`;
            marker.title = t(hasDiary ? '双击打开日记' : '双击新建日记');
            marker.setAttribute('role', 'button');
            marker.tabIndex = 0;
            marker.setAttribute('aria-label', `${date} · ${marker.title}`);
            // FullCalendar handles date clicks from mousedown/mouseup, before
            // the browser dispatches click or dblclick on the marker.
            marker.addEventListener('mousedown', event => event.stopPropagation());
            marker.addEventListener('touchstart', event => event.stopPropagation(), { passive: true });
            marker.addEventListener('click', event => { event.preventDefault(); event.stopPropagation(); });
            const openDiary = event => {
                event.preventDefault(); event.stopPropagation();
                void api.openDiaryForDate(date);
            };
            marker.addEventListener('dblclick', openDiary);
            marker.addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') openDiary(event); });
            const icon = document.createElement('i');
            icon.className = 'fa-solid fa-pen-nib';
            icon.setAttribute('aria-hidden', 'true');
            marker.appendChild(icon);
            if (isMonth) anchor.appendChild(marker);
            else anchor.prepend(marker);
        }
    }
    function scheduleDiaryMarkers() {
        if (!active || diaryMarkerFrame) return;
        diaryMarkerFrame = window.requestAnimationFrame(() => { diaryMarkerFrame = 0; refreshDiaryMarkers(); });
    }
    stage.addEventListener('contextmenu', event => {
        if (event.target.closest('.fc-event, .fc-more-link, button, input')) return;
        const cell = event.target.closest('.fc-daygrid-day[data-date], .fc-timegrid-col[data-date], .fc-col-header-cell[data-date]');
        let date = cell?.getAttribute('data-date');
        if (!date && event.target.closest('.fc-timegrid-body, .fc-col-header')) {
            const header = Array.from(stage.querySelectorAll('.fc-col-header-cell[data-date]')).find(element => {
                const rect = element.getBoundingClientRect();
                return event.clientX >= rect.left && event.clientX < rect.right;
            });
            date = header?.getAttribute('data-date');
        }
        if (!model.isDate(date)) return;
        event.preventDefault(); event.stopPropagation();
        api.showDiaryMenu(event, date);
    });

    function applyLocateHighlight() {
        if (!active || !locatedTodo) return;
        for (const node of stage.querySelectorAll('.fc-daygrid-day[data-date], .fc-timegrid-col[data-date], .fc-col-header-cell[data-date]')) {
            node.classList.toggle('calendar-locate-date', node.getAttribute('data-date') === locatedTodo.date);
        }
        for (const node of stage.querySelectorAll('.fc-event[data-calendar-todo-id]')) {
            node.classList.toggle('calendar-locate-event', node.dataset.calendarTodoId === locatedTodo.id);
        }
    }
    function clearLocateHighlight() {
        if (locateTimer) window.clearTimeout(locateTimer);
        locateTimer = null; locatedTodo = null;
        stage.querySelectorAll('.calendar-locate-date, .calendar-locate-event').forEach(node => node.classList.remove('calendar-locate-date', 'calendar-locate-event'));
    }
    function highlightLocatedTodo(todo, date) {
        clearLocateHighlight();
        locatedTodo = { date, id: `${todo.bundlePath}::${todo.stableId || todo.kindIndex}` };
        applyLocateHighlight();
        window.requestAnimationFrame(applyLocateHighlight);
        locateTimer = window.setTimeout(clearLocateHighlight, 6000);
    }

    function setUndo(todo, previous, originalPath) {
        undo = { todo, previous: previous || null, originalPath: originalPath || todo.bundlePath };
        undoButton.disabled = false;
    }
    function defaultSchedule(date = new Date(), allDay = false) {
        const end = new Date(date.getTime() + 3600000);
        return model.normalizeCalendarSchedule({ startDate: localDate(date), endDate: allDay ? localDate(date) : localDate(end), allDay,
            startTime: allDay ? null : localTime(date), endTime: allDay ? null : localTime(end), reminderMinutes: null, dueDate: null });
    }
    function displayForm(todo, schedule) {
        if (dialog.open) return;
        editingTodo = todo || null;
        const value = schedule || defaultSchedule();
        if (!value) return;
        fields.title.value = todo?.text || '';
        fields.allDay.checked = value.allDay;
        fields.startDate.value = value.startDate;
        fields.endDate.value = value.endDate;
        fields.startTime.value = value.startTime || '09:00';
        fields.endTime.value = value.endTime || '10:00';
        fields.dueDate.value = value.dueDate || '';
        const reminderValue = value.reminderMinutes == null ? '' : String(value.reminderMinutes);
        fields.reminder.value = Array.from(fields.reminder.options).some(option => option.value === reminderValue) ? reminderValue : 'custom';
        fields.customReminder.value = value.reminderMinutes == null ? '' : String(value.reminderMinutes);
        form.querySelector('.calendar-custom-reminder').hidden = fields.reminder.value !== 'custom';
        fields.color.value = value.color || (todo ? model.calendarColorForIdentity(todo.stableId || `${todo.bundlePath}::${todo.kindIndex}`) : model.randomCalendarColor());
        syncColorChoices();
        fields.checked.checked = Boolean(todo?.checked);
        fields.checked.disabled = !todo;
        fields.startTime.disabled = fields.endTime.disabled = fields.allDay.checked;
        form.querySelector('[data-dialog="open"]').hidden = !todo;
        locateButton.hidden = !todo;
        locateButton.disabled = !todo || !model.parseCalendarSchedule(todo.calendar);
        updateLocateTitle();
        form.querySelector('[data-dialog="clear"]').hidden = !todo;
        if (todo?.calendarInferredFromDiary) form.querySelector('[data-dialog="clear"]').hidden = true;
        form.querySelector('[data-dialog="delete"]').hidden = !todo;
        form.querySelector('[data-dialog="project"]').hidden = !todo;
        showFormError('');
        dialog.showModal();
        fields.title.focus();
    }
    fields.allDay.addEventListener('change', () => { fields.startTime.disabled = fields.endTime.disabled = fields.allDay.checked; });
    function syncColorChoices() {
        const color = fields.color.value.toLowerCase();
        let matched = false;
        form.querySelectorAll('.calendar-color-swatch').forEach(button => {
            const selected = button.dataset.color === color;
            if (selected) matched = true;
            button.setAttribute('aria-pressed', String(selected));
        });
        const custom = form.querySelector('.calendar-custom-color');
        custom.style.setProperty('--custom-color', color);
        custom.classList.toggle('is-selected', !matched);
    }
    form.querySelectorAll('.calendar-color-swatch').forEach(button => button.addEventListener('click', () => { fields.color.value = button.dataset.color; syncColorChoices(); }));
    fields.color.addEventListener('input', syncColorChoices);
    fields.color.addEventListener('change', syncColorChoices);
    fields.reminder.addEventListener('change', () => { form.querySelector('.calendar-custom-reminder').hidden = fields.reminder.value !== 'custom'; });
    form.addEventListener('submit', async event => {
        event.preventDefault();
        if (busy) return;
        const schedule = model.normalizeCalendarSchedule({
            startDate: fields.startDate.value, endDate: fields.endDate.value, allDay: fields.allDay.checked,
            startTime: fields.startTime.value, endTime: fields.endTime.value,
            dueDate: fields.dueDate.value || null, reminderMinutes: fields.reminder.value === '' ? null : Number(fields.reminder.value === 'custom' ? fields.customReminder.value : fields.reminder.value),
            color: fields.color.value
        });
        const nextTitle = fields.title.value.trim();
        if (fields.reminder.value === 'custom' && fields.customReminder.value.trim() === '') { showFormError('请输入提前提醒的分钟数。'); return; }
        if (!nextTitle || !schedule) { showFormError('请填写标题，并检查起止日期与时间。'); return; }
        busy = true;
        try {
            if (!editingTodo) {
                await api.create(nextTitle, schedule);
            } else {
                const previous = editingTodo.calendar || null;
                const identity = await api.schedule(editingTodo, schedule);
                const updatedTodo = { ...editingTodo, ...identity, calendar: schedule };
                if (nextTitle !== editingTodo.text) await api.rename(updatedTodo, nextTitle);
                if (Boolean(fields.checked.checked) !== Boolean(editingTodo.checked)) await api.setChecked(updatedTodo, fields.checked.checked);
                setUndo(updatedTodo, previous, editingTodo.bundlePath);
            }
            dialog.close();
            calendar.refetchEvents();
        } catch (error) { showFormError(error?.message || String(error)); }
        finally { busy = false; }
    });
    form.querySelector('[data-dialog="cancel"]').addEventListener('click', () => dialog.close());
    form.querySelector('[data-dialog="close"]').addEventListener('click', () => dialog.close());
    dialog.addEventListener('close', () => { if (dialog.parentElement !== root) root.appendChild(dialog); });
    form.querySelector('[data-dialog="project"]').addEventListener('click', async () => {
        if (!editingTodo || busy) return;
        busy = true;
        try {
            await api.convertTodo(editingTodo);
            undo = null; undoButton.disabled = true;
            dialog.close(); if (active) calendar.refetchEvents();
        } catch (error) { showFormError(error?.message || String(error)); }
        finally { busy = false; }
    });
    form.querySelector('[data-dialog="delete"]').addEventListener('click', async () => {
        if (!editingTodo || busy) return;
        busy = true;
        try {
            if (await api.deleteTodo(editingTodo)) {
                undo = null; undoButton.disabled = true;
                dialog.close(); calendar.refetchEvents();
            }
        } catch (error) { showFormError(error?.message || String(error)); }
        finally { busy = false; }
    });
    form.querySelector('[data-dialog="open"]').addEventListener('click', async () => {
        const todo = editingTodo;
        dialog.close();
        await close();
        await api.openTodo(todo);
    });
    form.querySelector('[data-dialog="locate-calendar"]').addEventListener('click', async () => {
        if (busy || !editingTodo) return;
        const schedule = model.parseCalendarSchedule(editingTodo.calendar);
        if (!schedule) return;
        busy = true;
        try {
            dialog.close();
            if (!active) await open();
            if (!active) return;
            calendar.gotoDate(schedule.startDate);
            if (calendar.view.type === 'calendarMonthFlow') {
                const [year, month, day] = schedule.startDate.split('-').map(Number);
                window.requestAnimationFrame(() => scrollMonthTo(new Date(year, month - 1, day, 12), 0, true));
            }
            if (!schedule.allDay && calendar.view.type.startsWith('timeGrid')) calendar.scrollToTime(schedule.startTime);
            highlightLocatedTodo(editingTodo, schedule.startDate);
        } catch (error) { api.reportError(error); }
        finally { busy = false; }
    });
    form.querySelector('[data-dialog="clear"]').addEventListener('click', async () => {
        if (!editingTodo || busy) return;
        busy = true;
        try {
            const previous = editingTodo.calendar || null;
            const identity = await api.schedule(editingTodo, null);
            setUndo({ ...editingTodo, ...identity, calendar: null }, previous, editingTodo.bundlePath);
            dialog.close(); calendar.refetchEvents();
        } catch (error) { showFormError(error?.message || String(error)); }
        finally { busy = false; }
    });

    let stored = {};
    try { stored = JSON.parse(localStorage.getItem('kangaroo.calendar.view.v1') || '{}'); } catch { /* use defaults */ }
    let monthVisibleDate = null;
    let monthRecenterPending = false;
    let monthScrollAnchor = null;
    function scrollMonthTo(date, offset = 0, exactDay = false) {
        const key = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(exactDay ? date.getDate() : 1).padStart(2, '0')}`;
        const cell = stage.querySelector(`.fc-daygrid-day[data-date="${key}"]`);
        const scroller = cell?.closest('.fc-scroller');
        if (cell && scroller) scroller.scrollTop += cell.getBoundingClientRect().top - scroller.getBoundingClientRect().top - offset;
    }
    const calendar = new Calendar(stage, {
        plugins: [dayGrid, timeGrid, interaction], locale: api.language === 'en' ? 'en' : zhCN,
        views: { calendarMonthFlow: { type: 'dayGrid', fixedWeekCount: false, visibleRange(date) {
            return { start: new Date(date.getFullYear(), date.getMonth() - 3, 1), end: new Date(date.getFullYear(), date.getMonth() + 4, 1) };
        } } },
        initialView: stored.view === 'dayGridMonth' ? 'calendarMonthFlow' : (['timeGridDay', 'timeGridWeek'].includes(stored.view) ? stored.view : 'timeGridWeek'),
        initialDate: model.isDate(stored.date) ? stored.date : undefined,
        headerToolbar: false, height: '100%', nowIndicator: true, firstDay: 1,
        editable: true, eventResizableFromStart: true, droppable: true, selectable: true, selectMinDistance: 6,
        snapDuration: '00:15:00', slotDuration: '00:30:00', allDayText: t('全天'), dayMaxEvents: true,
        slotLabelFormat: { hour: '2-digit', minute: '2-digit', hour12: false },
        eventTimeFormat: { hour: '2-digit', minute: '2-digit', hour12: false },
        events: async (_info, success, failure) => {
            const token = ++refreshToken;
            try {
                const todos = await api.list();
                if (token !== refreshToken) return success([]);
                success(todos.map(todo => toCalendarEvent(todo, t('(空的待办)'))).filter(Boolean));
            } catch (error) { failure(error); api.reportError(error); }
        },
        datesSet(info) {
            title.textContent = info.view.title;
            root.querySelectorAll('[data-view]').forEach(button => button.classList.toggle('active', button.dataset.view === (info.view.type === 'calendarMonthFlow' ? 'dayGridMonth' : info.view.type)));
            try { localStorage.setItem('kangaroo.calendar.view.v1', JSON.stringify({ view: info.view.type === 'calendarMonthFlow' ? 'dayGridMonth' : info.view.type, date: localDate(calendar.getDate()) })); } catch { /* optional */ }
            if (locatedTodo) window.requestAnimationFrame(applyLocateHighlight);
            scheduleDiaryMarkers();
            if (info.view.type === 'calendarMonthFlow') {
                monthVisibleDate = new Date(calendar.getDate());
                title.textContent = monthTitle(monthVisibleDate);
                monthRecenterPending = true;
                window.requestAnimationFrame(() => {
                    if (calendar.view.type !== 'calendarMonthFlow') return;
                    const anchor = monthScrollAnchor;
                    monthScrollAnchor = null;
                    if (anchor) scrollMonthTo(anchor.date, anchor.offset, true);
                    else scrollMonthTo(monthVisibleDate);
                    monthRecenterPending = false;
                });
            }
        },
        select(info) {
            if (info.jsEvent?.target?.closest?.('.calendar-diary-marker')) { calendar.unselect(); return; }
            const schedule = fromCalendarDates(info.start, info.end, info.allDay);
            calendar.unselect(); displayForm(null, schedule);
        },
        dateClick(info) {
            if (info.jsEvent?.target?.closest?.('.calendar-diary-marker')) return;
            const key = `${info.dateStr}:${info.allDay}`;
            const now = Date.now();
            if (previousClick && previousClick.key === key && now - previousClick.at < 500) {
                displayForm(null, defaultSchedule(info.date, info.allDay));
                previousClick = null;
            } else previousClick = { key, at: now };
        },
        eventContent(info) {
            const todo = info.event.extendedProps.todo;
            const wrapper = document.createElement('span');
            wrapper.className = 'calendar-event-content';
            if (todo) {
                const checkbox = document.createElement('input');
                checkbox.type = 'checkbox';
                checkbox.className = 'calendar-event-checkbox';
                checkbox.checked = Boolean(todo.checked);
                checkbox.setAttribute('aria-label', `${t(todo.checked ? '取消完成' : '完成')} · ${todo.text || t('待办')}`);
                for (const type of ['pointerdown', 'mousedown', 'touchstart', 'click', 'dblclick', 'contextmenu']) checkbox.addEventListener(type, event => event.stopPropagation());
                checkbox.addEventListener('change', async event => {
                    event.stopPropagation();
                    const previous = Boolean(todo.checked);
                    const checked = checkbox.checked;
                    checkbox.disabled = true;
                    try {
                        await api.setChecked(todo, checked);
                        info.event.setExtendedProp('todo', { ...todo, checked });
                        calendar.refetchEvents();
                    } catch (error) {
                        checkbox.checked = previous;
                        api.reportError(error);
                        calendar.refetchEvents();
                    } finally { checkbox.disabled = false; }
                });
                wrapper.appendChild(checkbox);
            }
            if (todo) {
                const icon = document.createElement('i');
                icon.className = `calendar-event-source ${todo.isDiaryTodo ? 'fa-solid fa-pen-nib' : 'fa-regular fa-file-lines'}`;
                icon.title = t(todo.isDiaryTodo ? '日记待办' : '文档待办');
                icon.setAttribute('aria-label', icon.title);
                wrapper.appendChild(icon);
            }
            const text = document.createElement('span');
            text.className = 'calendar-event-text';
            text.textContent = `${info.timeText ? `${info.timeText} ` : ''}${info.event.title}`;
            wrapper.appendChild(text);
            return { domNodes: [wrapper] };
        },
        eventClick(info) { info.jsEvent?.preventDefault(); },
        eventDidMount(info) {
            const todo = info.event.extendedProps.todo;
            info.el.dataset.calendarTodoId = info.event.id;
            if (locatedTodo && info.event.id === locatedTodo.id) info.el.classList.add('calendar-locate-event');
            info.el.style.setProperty('--calendar-event-color', todo?.calendar?.color || model.calendarColorForIdentity(todo?.stableId || `${todo?.bundlePath}::${todo?.kindIndex}`));
            info.el.addEventListener('dblclick', async event => {
                if (event.target.closest('.calendar-event-checkbox')) return;
                event.preventDefault();
                const todo = info.event.extendedProps.todo;
                if (!todo) return;
                try { await close(); await api.openTodo(todo); }
                catch (error) { api.reportError(error); }
            });
            info.el.addEventListener('contextmenu', event => {
                if (event.target.closest('.calendar-event-checkbox')) return;
                event.preventDefault(); event.stopPropagation();
                displayForm(info.event.extendedProps.todo, model.parseCalendarSchedule(info.event.extendedProps.todo.calendar));
            });
        },
        eventDrop: changeEvent,
        eventResize: changeEvent,
        eventReceive: async info => {
            const todo = info.event.extendedProps.todo;
            const received = fromCalendarDates(info.event.start, info.event.end, info.event.allDay, todo?.calendar || {});
            const schedule = received && { ...received, color: model.randomCalendarColor() };
            info.event.remove();
            if (!todo || !schedule) return;
            try {
                const identity = await api.schedule(todo, schedule);
                setUndo({ ...todo, ...identity, calendar: schedule }, todo.calendar || null, todo.bundlePath);
                calendar.refetchEvents();
            } catch (error) { api.reportError(error); calendar.refetchEvents(); }
        }
    });
    function hideJump() { jump.hidden = true; title.setAttribute('aria-expanded', 'false'); }
    jumpForm.addEventListener('submit', event => {
        event.preventDefault();
        if (!jumpForm.reportValidity()) return;
        const year = Number(jumpForm.elements.year.value);
        const month = Number(jumpForm.elements.month.value);
        if (!Number.isInteger(year) || year < 1 || year > 9999 || month < 1 || month > 12) return;
        calendar.gotoDate(`${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-01`);
        if (calendar.view.type === 'calendarMonthFlow') window.requestAnimationFrame(() => scrollMonthTo(new Date(year, month - 1, 1, 12)));
        hideJump(); title.focus();
    });
    document.addEventListener('pointerdown', event => {
        if (!jump.hidden && !jump.contains(event.target) && !title.contains(event.target)) hideJump();
    });
    root.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !jump.hidden) { event.preventDefault(); hideJump(); title.focus(); }
    });
    stage.addEventListener('scroll', event => {
        if (calendar.view.type !== 'calendarMonthFlow' || monthRecenterPending) return;
        const scroller = event.target;
        if (!(scroller instanceof HTMLElement) || !scroller.classList.contains('fc-scroller')) return;
        const top = scroller.getBoundingClientRect().top;
        const cells = Array.from(scroller.querySelectorAll('.fc-daygrid-day[data-date]'));
        const firstVisible = cells.find(cell => cell.getBoundingClientRect().bottom > top + 4);
        const key = firstVisible?.getAttribute('data-date');
        if (!model.isDate(key)) return;
        const [year, month, day] = key.split('-').map(Number);
        const visibleWeek = new Date(year, month - 1, day, 12);
        const middleCell = cells.find(cell => cell.getBoundingClientRect().bottom > top + scroller.clientHeight / 2);
        const middleKey = middleCell?.getAttribute('data-date') || key;
        const [middleYear, middleMonth, middleDay] = middleKey.split('-').map(Number);
        const displayDate = new Date(middleYear, middleMonth - 1, middleDay + 3, 12);
        const previousMonth = monthVisibleDate && `${monthVisibleDate.getFullYear()}-${monthVisibleDate.getMonth()}`;
        monthVisibleDate = displayDate;
        title.textContent = monthTitle(displayDate);
        if (previousMonth !== `${displayDate.getFullYear()}-${displayDate.getMonth()}`) {
            try { localStorage.setItem('kangaroo.calendar.view.v1', JSON.stringify({view:'dayGridMonth', date:localDate(displayDate)})); } catch { /* optional */ }
        }
        if (scroller.scrollTop < 8 || scroller.scrollTop + scroller.clientHeight >= scroller.scrollHeight - 8) {
            monthRecenterPending = true;
            monthScrollAnchor = { date:visibleWeek, offset:firstVisible.getBoundingClientRect().top - top };
            calendar.gotoDate(monthVisibleDate);
        }
    }, true);
    stage.addEventListener('wheel', event => {
        if (event.ctrlKey || event.metaKey || event.target.closest('.fc-popover')) return;
        const view = calendar.view.type;
        if (view !== 'calendarMonthFlow' && view !== 'timeGridWeek') return;
        const horizontal = Math.abs(event.deltaX) > Math.abs(event.deltaY);
        const delta = horizontal ? event.deltaX : event.deltaY;
        if (!delta) return;
        if (view === 'timeGridWeek' && !horizontal && !event.shiftKey) {
            const scroller = event.target.closest('.fc-scroller');
            if (scroller && scroller.scrollHeight > scroller.clientHeight + 1 &&
                (delta < 0 ? scroller.scrollTop > 1 : scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 1)) return;
        }
        if (view === 'calendarMonthFlow') return;
        event.preventDefault();
        calendar[delta > 0 ? 'next' : 'prev']();
    }, { passive: false });
    async function changeEvent(info) {
        const todo = info.event.extendedProps.todo;
        const previous = todo?.calendar || null;
        const schedule = fromCalendarDates(info.event.start, info.event.end, info.event.allDay, previous || {});
        if (!todo || !schedule) { info.revert(); return; }
        try {
            const identity = await api.schedule(todo, schedule);
            setUndo({ ...todo, ...identity, calendar: schedule }, previous, todo.bundlePath);
            calendar.refetchEvents();
        } catch (error) { info.revert(); api.reportError(error); calendar.refetchEvents(); }
    }
    async function open() {
        if (active || !await api.enter()) return;
        active = true; root.hidden = false; document.body.classList.add('calendar-active'); openButton.classList.add('active');
        openButton.setAttribute('aria-pressed', 'true');
        api.syncNavigation();
        calendar.render(); calendar.updateSize(); calendar.refetchEvents();
        scheduleDiaryMarkers();
        updateBackgroundButton(await api.getBackground());
        updateReminderButton();
        if (!externalDrag) externalDrag = new Draggable(document.getElementById('todo-container'), {
            itemSelector: '.todo-item', eventData(element) {
                const todo = element.__calendarTodo;
                if (!todo?.bundlePath) return { create: false };
                const schedule = model.parseCalendarSchedule(todo.calendar);
                let duration = '01:00';
                if (schedule?.allDay) {
                    const start = Date.parse(`${schedule.startDate}T00:00:00Z`);
                    const end = Date.parse(`${schedule.endDate}T00:00:00Z`);
                    duration = { days: Math.round((end - start) / 86400000) + 1 };
                } else if (schedule) {
                    const start = new Date(`${schedule.startDate}T${schedule.startTime}:00`).getTime();
                    const end = new Date(`${schedule.endDate}T${schedule.endTime}:00`).getTime();
                    if (end > start) duration = { milliseconds: end - start };
                }
                return { title: todo.text || t('待办'), duration, extendedProps: { todo } };
            }
        });
    }
    async function close() {
        if (!active) return;
        if (dialog.open) dialog.close();
        if (reminderDialog.open) reminderDialog.close();
        calendar.unselect();
        previousClick = null;
        if (calendarResizeFrame) window.cancelAnimationFrame(calendarResizeFrame);
        calendarResizeFrame = 0;
        hideJump();
        clearLocateHighlight();
        active = false; root.hidden = true; document.body.classList.remove('calendar-active'); openButton.classList.remove('active');
        openButton.setAttribute('aria-pressed', 'false');
        await api.leave();
        api.syncNavigation();
    }
    function updateBackgroundButton(enabled) {
        backgroundButton.textContent = t(enabled ? '后台：开' : '后台：关');
        backgroundButton.classList.toggle('active', Boolean(enabled));
    }
    function updateReminderButton() {
        const count = api.getReminders().length;
        reminderButton.textContent = count ? `${t('提醒')} ${count}` : t('提醒');
    }
    function showReminders() {
        reminderList.replaceChildren();
        const reminders = api.getReminders();
        if (!reminders.length) { reminderList.textContent = t('暂无待处理提醒。'); }
        for (const reminder of reminders) {
            const row = document.createElement('div'); row.className = 'calendar-reminder-row';
            const label = document.createElement('span'); label.textContent = reminder.todo.text || t('待办');
            const open = document.createElement('button'); open.type = 'button'; open.textContent = t('打开');
            open.addEventListener('click', async () => { reminderDialog.close(); await close(); await api.openTodo(reminder.todo); });
            const snooze = document.createElement('button'); snooze.type = 'button'; snooze.textContent = t('10 分钟后');
            snooze.addEventListener('click', () => { api.snoozeReminder(reminder.key, 10); showReminders(); });
            const dismiss = document.createElement('button'); dismiss.type = 'button'; dismiss.textContent = t('知道了');
            dismiss.addEventListener('click', () => { api.dismissReminder(reminder.key); showReminders(); });
            row.append(label, open, snooze, dismiss); reminderList.appendChild(row);
        }
        if (!reminderDialog.open) reminderDialog.showModal();
    }
    openButton.addEventListener('click', () => { void (active ? close() : open()); });
    root.querySelector('.calendar-toolbar').addEventListener('click', async event => {
        const button = event.target.closest('button'); if (!button) return;
        if (button.dataset.view) calendar.changeView(button.dataset.view === 'dayGridMonth' ? 'calendarMonthFlow' : button.dataset.view);
        else if (button.dataset.action === 'back') await close();
        else if (button.dataset.action === 'today') {
            calendar.today();
            if (calendar.view.type === 'calendarMonthFlow') window.requestAnimationFrame(() => scrollMonthTo(new Date()));
        }
        else if (button.dataset.action === 'previous' || button.dataset.action === 'next') {
            if (calendar.view.type === 'calendarMonthFlow' && monthVisibleDate) {
                const direction = button.dataset.action === 'next' ? 1 : -1;
                calendar.gotoDate(new Date(monthVisibleDate.getFullYear(), monthVisibleDate.getMonth() + direction, 1, 12));
            } else if (button.dataset.action === 'next') calendar.next(); else calendar.prev();
        }
        else if (button.dataset.action === 'jump') {
            if (!jump.hidden) hideJump();
            else {
                const date = calendar.view.type === 'calendarMonthFlow' && monthVisibleDate ? monthVisibleDate : calendar.getDate();
                jumpForm.elements.year.value = date.getFullYear();
                jumpForm.elements.month.value = date.getMonth() + 1;
                jump.hidden = false; title.setAttribute('aria-expanded', 'true');
                jumpForm.elements.year.focus(); jumpForm.elements.year.select();
            }
        }
        else if (button.dataset.action === 'new') displayForm(null, defaultSchedule(calendar.getDate(), true));
        else if (button.dataset.action === 'reminders') showReminders();
        else if (button.dataset.action === 'background') {
            try { updateBackgroundButton(await api.setBackground(!(await api.getBackground()))); }
            catch (error) { api.reportError(error); }
        }
        else if (button.dataset.action === 'undo' && undo && !busy) {
            busy = true;
            try { await api.restoreSchedule(undo.todo, undo.previous, undo.originalPath); undo = null; undoButton.disabled = true; calendar.refetchEvents(); }
            catch (error) { api.reportError(error); } finally { busy = false; }
        }
    });
    window.addEventListener('kangaroo:calendar-data-changed', () => { if (active) { calendar.refetchEvents(); scheduleDiaryMarkers(); } });
    window.addEventListener('kangaroo:diary-data-changed', scheduleDiaryMarkers);
    window.addEventListener('kangaroo:calendar-reminders-changed', updateReminderButton);
    function scheduleCalendarResize() {
        if (!active || calendarResizeFrame) return;
        calendarResizeFrame = window.requestAnimationFrame(() => {
            calendarResizeFrame = 0;
            if (active) calendar.updateSize();
        });
    }
    if (typeof ResizeObserver !== 'undefined') {
        let previousWidth = 0;
        let previousHeight = 0;
        const observer = new ResizeObserver(entries => {
            const rect = entries[0]?.contentRect;
            if (!rect || rect.width <= 0 || rect.height <= 0) return;
            if (Math.abs(rect.width - previousWidth) < .5 && Math.abs(rect.height - previousHeight) < .5) return;
            previousWidth = rect.width;
            previousHeight = rect.height;
            scheduleCalendarResize();
        });
        observer.observe(stage);
    }
    window.addEventListener('resize', scheduleCalendarResize);
    document.addEventListener('keydown', event => {
        if (!active || dialog.open || reminderDialog.open || event.target?.closest?.('input, textarea, select, [contenteditable="true"]')) return;
        if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z' && undo) {
            event.preventDefault(); undoButton.click();
        } else if (!event.ctrlKey && !event.metaKey && event.key === 'ArrowLeft') {
            event.preventDefault(); calendar.prev();
        } else if (!event.ctrlKey && !event.metaKey && event.key === 'ArrowRight') {
            event.preventDefault(); calendar.next();
        }
    });
    let renderedLanguage;
    function refreshLanguage() {
        if (renderedLanguage === api.language) return;
        for (const update of labels) update();
        updateLocateTitle();
        showFormError(formError);
        for (const option of jumpForm.elements.month.options) {
            const month = Number(option.value);
            option.textContent = new Date(2024, month - 1, 1).toLocaleDateString(api.language, { month: 'short' });
        }
        updateBackgroundButton(backgroundButton.classList.contains('active'));
        updateReminderButton();
        if (renderedLanguage) {
            calendar.batchRendering(() => {
                calendar.setOption('locale', api.language === 'en' ? 'en' : zhCN);
                calendar.setOption('allDayText', t('全天'));
            });
            if (active) {
                calendar.refetchEvents();
                scheduleDiaryMarkers();
            }
            if (reminderDialog.open) showReminders();
        }
        renderedLanguage = api.language;
    }
    refreshLanguage();
    return { open, close, calendar, refreshLanguage, isOpen: () => active, openNewForDate(dateKey) {
        if (!active || !model.isDate(dateKey)) return;
        displayForm(null, defaultSchedule(new Date(`${dateKey}T09:00:00`), true));
    }, openTodoSettings(todo) {
        if (!todo || dialog.open) return;
        if (!active) document.body.appendChild(dialog);
        displayForm(todo, model.parseCalendarSchedule(todo.calendar));
    } };
}

module.exports = { mountCalendarWorkspace, fromCalendarDates, toCalendarEvent };
