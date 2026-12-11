'use strict';
const { parseCalendarSchedule } = require('./calendar-model');

function reminderForTodo(root, todo) {
    const schedule = parseCalendarSchedule(todo?.calendar);
    if (!root || !todo?.bundlePath || !schedule || schedule.reminderMinutes == null || todo.checked) return null;
    const start = new Date(`${schedule.startDate}T${schedule.allDay ? '09:00' : schedule.startTime}:00`).getTime();
    if (!Number.isFinite(start)) return null;
    const identity = todo.stableId || `kind:${todo.kindIndex}`;
    const key = JSON.stringify([root, todo.bundlePath, identity, schedule.startDate, schedule.startTime, schedule.allDay, schedule.reminderMinutes]);
    return { key, todo, dueAt: start - schedule.reminderMinutes * 60000 };
}

function createReminderController({ storage, now = () => Date.now(), notify, onChange = () => {} }) {
    const storageKey = 'kangaroo.calendar.reminders.v1';
    let records = {};
    let pending = [];
    try { records = JSON.parse(storage.getItem(storageKey) || '{}') || {}; } catch { records = {}; }
    function save() {
        try { storage.setItem(storageKey, JSON.stringify(records)); } catch { /* reminders still work for this session */ }
    }
    async function check(root, todos) {
        const current = (todos || []).map(todo => reminderForTodo(root, todo)).filter(Boolean);
        const time = now();
        for (const reminder of current) {
            if (reminder.dueAt > time) continue;
            const state = records[reminder.key] || {};
            if (state.dismissed || (state.snoozeUntil && state.snoozeUntil > time)) continue;
            if (!state.firedAt || (state.snoozeUntil && state.snoozeUntil <= time)) {
                records[reminder.key] = { firedAt: time, pending: true };
                save();
                try { await notify(reminder); } catch (error) { console.warn('Reminder notification failed:', error); }
            }
        }
        pending = current.filter(item => records[item.key]?.pending && !records[item.key]?.dismissed);
        onChange(pending);
        return pending;
    }
    function dismiss(key) {
        if (!records[key]) return;
        records[key] = { ...records[key], pending: false, dismissed: true };
        pending = pending.filter(item => item.key !== key); save(); onChange(pending);
    }
    function snooze(key, minutes = 10) {
        if (!records[key]) return;
        const amount = Math.max(1, Math.min(1440, Number(minutes) || 10));
        records[key] = { ...records[key], pending: false, dismissed: false, snoozeUntil: now() + amount * 60000 };
        pending = pending.filter(item => item.key !== key); save(); onChange(pending);
    }
    return { check, dismiss, snooze, getPending: () => pending.slice() };
}
module.exports = { reminderForTodo, createReminderController };
