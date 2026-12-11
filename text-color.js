const COLOR_PATTERN = /^#[0-9a-f]{6}$/i;
function normalizeColor(value) {
    const color = String(value || '').toLowerCase();
    return COLOR_PATTERN.test(color) ? color : '';
}
function highlightBackground(value) {
    const color = normalizeColor(value);
    if (!color) return '';
    const channels = [1, 3, 5].map(index => parseInt(color.slice(index, index + 2), 16));
    return `rgba(${channels.join(', ')}, 0.32)`;
}
function getColoredTextSegments(node, displayText) {
    const segments = [];
    function walk(item) {
        if (!item || typeof item !== 'object') return;
        if (typeof item.text === 'string') {
            const mark = (item.marks || []).find(entry => entry?.type === 'textColor');
            const highlight = normalizeColor((item.marks || []).find(entry => entry?.type === 'textHighlight')?.attrs?.color);
            segments.push({ text: item.text, color: normalizeColor(mark?.attrs?.color), ...(highlight ? { highlight } : {}) });
        } else if (item.type === 'hardBreak') segments.push({ text: '\n', color: '' });
        else for (const child of item.content || []) walk(child);
    }
    walk(node);
    const full = segments.map(item => item.text).join('');
    const text = String(displayText ?? full);
    const start = full.indexOf(text);
    if (start < 0 || !text) return [];
    let position = 0;
    return segments.flatMap(item => {
        const from = Math.max(start, position), to = Math.min(start + text.length, position + item.text.length);
        const value = to > from ? item.text.slice(from - position, to - position) : '';
        position += item.text.length;
        return value ? [{ text: value, color: item.color, ...(item.highlight ? { highlight: item.highlight } : {}) }] : [];
    });
}
function sanitizeTextSegments(segments, text) {
    if (!Array.isArray(segments)) return [];
    const result = segments.map(part => {
        const highlight = normalizeColor(part?.highlight);
        return { text: String(part?.text || ''), color: normalizeColor(part?.color), ...(highlight ? { highlight } : {}) };
    }).filter(part => part.text);
    return result.map(part => part.text).join('') === String(text || '') ? result : [];
}
function parseTextSegments(value, text) {
    try { return sanitizeTextSegments(JSON.parse(value || '[]'), text); } catch { return []; }
}
module.exports = { normalizeColor, highlightBackground, getColoredTextSegments, sanitizeTextSegments, parseTextSegments };
