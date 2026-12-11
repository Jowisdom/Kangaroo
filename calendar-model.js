'use strict';

const crypto = require('crypto');
const CALENDAR_COLORS = ['#365db8', '#8246a6', '#18776c', '#a44c35', '#6b52a1', '#246c95', '#9c3c60', '#756117'];
function createCalendarColorPicker(randomInt = crypto.randomInt) {
    let previous = null;
    return () => {
        const choices = previous ? CALENDAR_COLORS.filter(color => color !== previous) : CALENDAR_COLORS;
        previous = choices[randomInt(choices.length)];
        return previous;
    };
}
const pickCalendarColor = createCalendarColorPicker();
function randomCalendarColor(random) {
    if (typeof random !== 'function') return pickCalendarColor();
    const value = Number(random());
    const index = Number.isFinite(value) ? Math.max(0, Math.min(CALENDAR_COLORS.length - 1, Math.floor(value * CALENDAR_COLORS.length))) : 0;
    return CALENDAR_COLORS[index];
}
function calendarColorForIdentity(identity) {
    const hash = crypto.createHash('sha256').update(String(identity || '')).digest();
    return CALENDAR_COLORS[hash.readUInt32BE(0) % CALENDAR_COLORS.length];
}

// Local dates are stored without UTC conversion so an all-day task stays on
// the same calendar day when a workspace is moved between time zones.
function isDate(value) {
    if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(0);
    date.setUTCFullYear(year, month - 1, day);
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

function isTime(value) {
    return typeof value === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(value);
}

function normalizeCalendarSchedule(value) {
    if (!value || typeof value !== 'object' || !isDate(value.startDate) || !isDate(value.endDate)) return null;
    const allDay = value.allDay === true;
    if (value.endDate < value.startDate) return null;
    if (!allDay && (!isTime(value.startTime) || !isTime(value.endTime)
        || (value.startDate === value.endDate && value.endTime <= value.startTime))) return null;
    const reminderMinutes = value.reminderMinutes == null ? null : Number(value.reminderMinutes);
    if (reminderMinutes !== null && (!Number.isInteger(reminderMinutes) || reminderMinutes < 0 || reminderMinutes > 525600)) return null;
    if (value.dueDate != null && !isDate(value.dueDate)) return null;
    if (value.color != null && !/^#[0-9a-f]{6}$/i.test(value.color)) return null;
    return {
        startDate: value.startDate,
        endDate: value.endDate,
        allDay,
        startTime: allDay ? null : value.startTime,
        endTime: allDay ? null : value.endTime,
        dueDate: value.dueDate || null,
        color: value.color ? value.color.toLowerCase() : null,
        reminderMinutes,
        diaryOwned: value.diaryOwned === true
    };
}

function parseCalendarSchedule(value) {
    try {
        return normalizeCalendarSchedule(typeof value === 'string' ? JSON.parse(value) : value);
    } catch {
        return null;
    }
}

function addCalendarDays(value, days) {
    if (!isDate(value) || !Number.isSafeInteger(days)) return null;
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(0);
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCFullYear(year, month - 1, day + days);
    if (!Number.isFinite(date.getTime()) || date.getUTCFullYear() < 0 || date.getUTCFullYear() > 9999) return null;
    return `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

// Move the complete interval while retaining wall-clock times and duration in
// calendar days, including when the move crosses a daylight-saving transition.
function moveCalendarSchedule(value, days) {
    const schedule = normalizeCalendarSchedule(value);
    if (!schedule) return null;
    const startDate = addCalendarDays(schedule.startDate, days);
    const endDate = addCalendarDays(schedule.endDate, days);
    return startDate && endDate ? normalizeCalendarSchedule({ ...schedule, startDate, endDate }) : null;
}

function resizeCalendarSchedule(value, edge, date) {
    const schedule = normalizeCalendarSchedule(value);
    if (!schedule || !isDate(date) || (edge !== 'start' && edge !== 'end')) return null;
    return normalizeCalendarSchedule({ ...schedule, [edge === 'start' ? 'startDate' : 'endDate']: date });
}

module.exports = { CALENDAR_COLORS, createCalendarColorPicker, randomCalendarColor, calendarColorForIdentity, isDate, isTime, normalizeCalendarSchedule, parseCalendarSchedule, addCalendarDays, moveCalendarSchedule, resizeCalendarSchedule };
