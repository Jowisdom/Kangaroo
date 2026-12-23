'use strict';
const { addCalendarDays, parseCalendarSchedule } = require('./calendar-model');

const DATE_FILTERS = ['unfinished', 'today', 'overdue', 'upcoming', 'later', 'unscheduled', 'completed'];
function classifyTodo(todo, today) {
    if (todo?.checked) return 'completed';
    const schedule = parseCalendarSchedule(todo?.calendar);
    if (!schedule) return 'unscheduled';
    if (schedule.endDate < today) return 'overdue';
    if (schedule.startDate <= today) return 'today';
    return schedule.startDate <= addCalendarDays(today, 7) ? 'upcoming' : 'later';
}
function groupTodosByDate(todos, today) {
    const groups = Object.fromEntries(DATE_FILTERS.map(key => [key, []]));
    for (const todo of todos || []) {
        groups[classifyTodo(todo, today)].push(todo);
        if (!todo.checked) groups.unfinished.push(todo);
        else {
            const schedule = parseCalendarSchedule(todo.calendar);
            if (schedule && schedule.startDate <= today && schedule.endDate >= today) groups.today.push(todo);
        }
    }
    for (const group of Object.values(groups)) {
        group.sort((a, b) => {
            const left = a.calendar ? `${a.calendar.startDate} ${a.calendar.startTime || ''}` : '9999';
            const right = b.calendar ? `${b.calendar.startDate} ${b.calendar.startTime || ''}` : '9999';
            return left.localeCompare(right) || String(a.text || '').localeCompare(String(b.text || ''), 'zh-CN');
        });
    }
    return groups;
}
function completionTimestamp(value, rawText = '') {
    const raw = String(value || '').trim() || String(rawText || '').match(/\s@\+(\d{4}-\d{2}-\d{2}(?: \d{2}:\d{2})?)\s*$/)?.[1] || '';
    if (!raw) return null;
    const date = new Date(/^\d{4}-\d{2}-\d{2}$/.test(raw) ? `${raw}T00:00:00` : raw.replace(' ', 'T'));
    return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}
function completionDate(value) {
    const normalized = completionTimestamp(value);
    if (!normalized) return '';
    const date = new Date(normalized);
    return `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}-${String(date.getDate()).padStart(2, '0')}`;
}
function groupDateList(items, filter, t = key => key) {
    if (!['unfinished', 'unscheduled', 'completed'].includes(filter)) return [{ key: '', label: '', items }];
    const groups = new Map();
    for (const item of items) {
        const key = filter === 'completed' ? completionDate(item.completedAt) : String(item.bundlePath || '');
        const label = filter === 'completed' ? (key || t('完成时间未知')) : (item.documentTitle || t('未命名文档'));
        if (!groups.has(key)) groups.set(key, { key, label, items: [] });
        groups.get(key).items.push(item);
    }
    return Array.from(groups.values()).sort((a, b) => {
        if (filter === 'completed') return a.key && b.key ? b.key.localeCompare(a.key) : (a.key ? -1 : b.key ? 1 : 0);
        return a.label.localeCompare(b.label, 'zh-CN') || a.key.localeCompare(b.key, 'zh-CN');
    }).map(group => {
        if (filter === 'completed') group.items.sort((a, b) => String(b.completedAt || '').localeCompare(String(a.completedAt || '')));
        return group;
    });
}
module.exports = { DATE_FILTERS, classifyTodo, groupTodosByDate, groupDateList, completionTimestamp, completionDate };
