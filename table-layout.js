const { TableMap } = require('@tiptap/pm/tables');
const { closeHistory } = require('@tiptap/pm/history');

const MIN_COLUMN_WIDTH = 60;
const DEFAULT_COLUMN_WIDTH = 96;
const MAX_COLUMN_WIDTH = 10000;

function validWidth(value) {
    const width = Number(value);
    return Number.isFinite(width) && width > 0 ? Math.max(MIN_COLUMN_WIDTH, Math.min(MAX_COLUMN_WIDTH, Math.round(width))) : null;
}

function getColumnWidths(table) {
    const map = TableMap.get(table);
    return Array.from({ length: map.width }, (_, column) => {
        for (let row = 0; row < map.height; row++) {
            const pos = map.map[row * map.width + column];
            const cell = table.nodeAt(pos);
            const width = validWidth(cell?.attrs.colwidth?.[column - map.colCount(pos)]);
            if (width) return width;
        }
        return DEFAULT_COLUMN_WIDTH;
    });
}

// Proportional fitting with a minimum width for every column, including rounding.
function fitColumnWidths(weights, targetWidth) {
    const widths = weights.map(value => Math.max(1, Number(value) || 96));
    const target = Math.max(widths.length * 60, Math.round(Number(targetWidth) || widths.length * 96));
    const result = new Array(widths.length).fill(0);
    let pending = widths.map((_, index) => index);
    let remaining = target;
    while (pending.length) {
        const total = pending.reduce((sum, index) => sum + widths[index], 0);
        const small = pending.filter(index => remaining * widths[index] / total < 60);
        if (!small.length) {
            const shares = pending.map(index => ({ index, exact: remaining * widths[index] / total }));
            for (const { index, exact } of shares) result[index] = Math.floor(exact);
            const remainder = remaining - pending.reduce((sum, index) => sum + result[index], 0);
            shares.sort((a, b) => (b.exact % 1) - (a.exact % 1));
            for (let offset = 0; offset < remainder; offset++) result[shares[offset].index]++;
            break;
        }
        for (const index of small) { result[index] = 60; remaining -= 60; }
        pending = pending.filter(index => !small.includes(index));
    }
    return result;
}

function getRenderedColumnWidths(editor, table, tablePos) {
    const widths = getColumnWidths(table);
    if (table.attrs.layoutMode === 'fixed') return widths;
    let available = widths.length * DEFAULT_COLUMN_WIDTH;
    try {
        const wrapper = editor.view.nodeDOM(tablePos);
        available = wrapper?.clientWidth || available;
    } catch { /* Headless editors use the default width. */ }
    return fitColumnWidths(widths, available);
}

function writeTableLayout(transaction, tablePos, widths, mode = 'fixed') {
    const table = transaction.doc.nodeAt(tablePos);
    if (table?.type.name !== 'table') return false;
    const map = TableMap.get(table);
    if (widths && (widths.length !== map.width || widths.some(width => !validWidth(width)))) return false;
    transaction.setNodeMarkup(tablePos, undefined, { ...table.attrs, layoutMode: mode === 'fixed' ? 'fixed' : 'auto' });
    const visited = new Set();
    map.map.forEach((offset, index) => {
        if (visited.has(offset)) return;
        visited.add(offset);
        const cell = table.nodeAt(offset);
        const column = index % map.width;
        const colwidth = widths ? widths.slice(column, column + cell.attrs.colspan).map(validWidth) : null;
        transaction.setNodeMarkup(tablePos + 1 + offset, undefined, { ...cell.attrs, colwidth });
    });
    return true;
}

function setTableLayout(editor, tablePos, widths, mode = 'fixed') {
    if (!editor?.isEditable) return false;
    const tr = closeHistory(editor.state.tr);
    if (!writeTableLayout(tr, tablePos, widths, mode)) return false;
    if (tr.doc.eq(editor.state.doc)) return false;
    editor.view.dispatch(tr);
    return true;
}

function collectTableLayouts(documentJson) {
    const layouts = [];
    if (typeof documentJson?.descendants === 'function') {
        documentJson.descendants(node => {
            if (node.type.name !== 'table') return true;
            layouts.push({ mode: node.attrs.layoutMode === 'fixed' ? 'fixed' : 'auto', widths: getColumnWidths(node) });
            return false;
        });
        return layouts;
    }
    const visit = node => {
        if (node?.type === 'table') {
            const rows = node.content || [];
            const first = rows[0]?.content || [];
            const widths = first.flatMap(cell => Array.from({ length: Math.max(1, Number(cell.attrs?.colspan) || 1) }, (_, column) => validWidth(cell.attrs?.colwidth?.[column]) || DEFAULT_COLUMN_WIDTH));
            layouts.push({ mode: node.attrs?.layoutMode === 'fixed' ? 'fixed' : 'auto', widths });
        }
        for (const child of node?.content || []) visit(child);
    };
    visit(documentJson);
    return layouts;
}

function tableLayoutPresentation(layout, columns) {
    const widths = Array.from({ length: columns }, (_, index) => validWidth(layout?.widths?.[index]) || DEFAULT_COLUMN_WIDTH);
    const total = widths.reduce((sum, width) => sum + width, 0);
    const mode = layout?.mode === 'fixed' ? 'fixed' : 'auto';
    return {
        widths, mode,
        style: `width: ${mode === 'fixed' ? `${total}px` : '100%'}; min-width: ${columns * MIN_COLUMN_WIDTH}px; table-layout: fixed`,
        columnStyles: widths.map(width => `width: ${mode === 'fixed' ? `${width}px` : `${100 * width / total}%`}`)
    };
}

// This function also runs inside exported HTML; keep it independent of modules.
function applyRenderedTableLayout(table, fit) {
    const widths = (table.dataset.columnWidths || '').split(',').map(Number).filter(value => Number.isFinite(value) && value >= 60 && value <= 10000);
    if (!widths.length) return;
    const fixed = table.dataset.tableLayout === 'fixed';
    const available = table.parentElement.clientWidth || widths.reduce((sum, width) => sum + width, 0);
    const resolved = fixed ? widths : fit(widths, available);
    const columns = table.querySelectorAll(':scope > colgroup > col');
    columns.forEach((column, index) => { column.style.width = `${resolved[index]}px`; });
    table.style.width = fixed ? `${resolved.reduce((sum, width) => sum + width, 0)}px` : '100%';
    table.style.minWidth = `${widths.length * 60}px`;
}

function observeRenderedTableLayouts(container) {
    const update = () => container.querySelectorAll('table[data-column-widths]').forEach(table => applyRenderedTableLayout(table, fitColumnWidths));
    update();
    if (!container.__kangarooTableLayoutObserver && typeof ResizeObserver !== 'undefined') {
        container.__kangarooTableLayoutObserver = new ResizeObserver(update);
        container.__kangarooTableLayoutObserver.observe(container);
    }
}

function tableLayoutExportScript() {
    return `<script>(() => { const fit = ${fitColumnWidths.toString()}; const apply = ${applyRenderedTableLayout.toString()}; const update = () => document.querySelectorAll('table[data-column-widths]').forEach(table => apply(table, fit)); update(); if (typeof ResizeObserver !== 'undefined') new ResizeObserver(update).observe(document.querySelector('.export-content')); })();</script>`;
}

function translate(ownerWindow, key, values = {}) {
    return ownerWindow.__kangarooI18n?.t?.(key, values) || key.replace(/\{(\w+)\}/g, (_, name) => values[name] ?? '');
}

class ResizableTableView {
    constructor({ node, editor, view, getPos, HTMLAttributes }) {
        this.node = node;
        this.editor = editor;
        this.getPos = getPos;
        this.document = view.dom.ownerDocument;
        this.win = this.document.defaultView;
        this.dom = this.document.createElement('div');
        this.dom.className = 'tableWrapper kangaroo-table-wrapper';
        this.surface = this.dom.appendChild(this.document.createElement('div'));
        this.surface.className = 'kangaroo-table-surface';
        this.table = this.surface.appendChild(this.document.createElement('table'));
        for (const [name, value] of Object.entries(HTMLAttributes || {})) {
            if (name !== 'style' && value != null) this.table.setAttribute(name, String(value));
        }
        this.colgroup = this.table.appendChild(this.document.createElement('colgroup'));
        this.contentDOM = this.table.appendChild(this.document.createElement('tbody'));
        this.controls = this.surface.appendChild(this.document.createElement('div'));
        this.controls.className = 'kangaroo-table-resize-controls';
        this.controls.contentEditable = 'false';
        this.tooltip = null;
        this.drag = null;
        this.onSelection = () => this.updateSelection();
        this.editor.on('selectionUpdate', this.onSelection);
        this.editor.on('update', this.onSelection);
        this.observer = new this.win.ResizeObserver(() => { if (!this.drag) this.renderLayout(); });
        this.observer.observe(this.dom);
        this.renderLayout();
    }

    renderLayout(widths = null) {
        const stored = getColumnWidths(this.node);
        const mode = widths ? 'fixed' : this.node.attrs.layoutMode;
        const resolved = widths || (mode === 'fixed' ? stored : fitColumnWidths(stored, this.dom.clientWidth || stored.length * DEFAULT_COLUMN_WIDTH));
        this.widths = resolved;
        this.surface.style.width = mode === 'fixed' ? `${resolved.reduce((sum, width) => sum + width, 0)}px` : '100%';
        this.surface.style.minWidth = `${resolved.length * MIN_COLUMN_WIDTH}px`;
        this.table.style.width = '100%';
        while (this.colgroup.childElementCount > resolved.length) this.colgroup.lastChild.remove();
        resolved.forEach((width, index) => {
            const column = this.colgroup.children[index] || this.colgroup.appendChild(this.document.createElement('col'));
            column.style.width = `${width}px`;
        });
        if (this.controls.childElementCount !== resolved.length) {
            this.controls.replaceChildren();
            resolved.forEach((_, index) => {
                const handle = this.controls.appendChild(this.document.createElement('span'));
                const whole = index === resolved.length - 1;
                handle.className = `kangaroo-table-resize-handle ${whole ? 'kangaroo-table-width-handle' : 'kangaroo-table-column-handle'}`;
                handle.dataset.tableResize = whole ? 'table' : String(index);
                handle.setAttribute('role', whole ? 'slider' : 'separator');
                handle.setAttribute('aria-orientation', whole ? 'horizontal' : 'vertical');
                handle.tabIndex = 0;
                handle.addEventListener('pointerdown', event => this.startDrag(event, index, whole));
                handle.addEventListener('keydown', event => this.resizeByKeyboard(event, index, whole));
            });
        }
        let left = 0;
        Array.from(this.controls.children).forEach((handle, index) => {
            left += resolved[index];
            const whole = index === resolved.length - 1;
            handle.style.left = whole ? '' : `${left}px`;
            handle.title = translate(this.win, whole ? '调整表格宽度' : '调整第 {column} 列宽', { column: index + 1 });
            handle.setAttribute('aria-label', handle.title);
            handle.setAttribute('aria-valuemin', String(whole ? MIN_COLUMN_WIDTH * resolved.length : MIN_COLUMN_WIDTH));
            handle.setAttribute('aria-valuemax', String(whole ? MAX_COLUMN_WIDTH * resolved.length : MAX_COLUMN_WIDTH));
            handle.setAttribute('aria-valuenow', String(whole ? left : resolved[index]));
        });
        this.updateSelection();
    }

    updateSelection() {
        const pos = this.getPos();
        const selection = this.editor.state.selection;
        this.dom.classList.toggle('is-table-active', this.editor.isEditable && typeof pos === 'number' && selection.from > pos && selection.to < pos + this.node.nodeSize);
        this.controls.hidden = !this.editor.isEditable;
    }

    notify(type, detail = {}) {
        return this.dom.dispatchEvent(new this.win.CustomEvent(`kangaroo-table-resize-${type}`, { bubbles: true, cancelable: true, detail }));
    }

    resizeWidths(initial, delta, index, whole) {
        if (whole) {
            const total = initial.reduce((sum, width) => sum + width, 0);
            const maximum = Math.floor(total * MAX_COLUMN_WIDTH / Math.max(...initial));
            return fitColumnWidths(initial, Math.min(maximum, total + delta));
        }
        const widths = [...initial];
        const movement = Math.max(MIN_COLUMN_WIDTH - widths[index], Math.min(widths[index + 1] - MIN_COLUMN_WIDTH, delta));
        widths[index] += movement;
        widths[index + 1] -= movement;
        return widths;
    }

    startDrag(event, index, whole) {
        if (event.button !== 0 || !this.editor.isEditable || this.drag) return;
        event.preventDefault();
        event.stopPropagation();
        if (!this.notify('start')) return;
        this.drag = { widths: [...this.widths], startX: event.clientX, index, whole, doc: this.editor.state.doc };
        this.activeHandle = event.currentTarget;
        this.activeHandle?.classList.add('is-dragging');
        this.dom.classList.add('is-table-resizing');
        this.document.body.classList.add('is-table-resizing');
        this.tooltip = this.document.body.appendChild(this.document.createElement('div'));
        this.tooltip.className = 'kangaroo-table-resize-tooltip';
        this.onMove = move => {
            move.preventDefault();
            const widths = this.resizeWidths(this.drag.widths, Math.round(move.clientX - this.drag.startX), index, whole);
            this.renderLayout(widths);
            const width = whole ? widths.reduce((sum, value) => sum + value, 0) : widths[index];
            this.tooltip.textContent = translate(this.win, whole ? '表格宽度：{width} px' : '列宽：{width} px', { width });
            this.tooltip.style.left = `${Math.min(this.win.innerWidth - 170, Math.max(8, move.clientX - 70))}px`;
            this.tooltip.style.top = `${Math.max(8, move.clientY - 38)}px`;
        };
        this.onUp = () => this.finishDrag(false);
        this.onCancel = () => this.finishDrag(true);
        this.onKey = key => {
            if (key.key === 'Escape') { key.preventDefault(); key.stopImmediatePropagation(); this.finishDrag(true); }
        };
        this.document.addEventListener('pointermove', this.onMove, { capture: true, passive: false });
        this.document.addEventListener('pointerup', this.onUp, true);
        this.document.addEventListener('pointercancel', this.onCancel, true);
        this.document.addEventListener('keydown', this.onKey, true);
        this.win.addEventListener('blur', this.onCancel);
        this.win.addEventListener('resize', this.onCancel);
        this.onMove(event);
    }

    finishDrag(cancel) {
        if (!this.drag) return;
        const { doc, widths: original } = this.drag;
        const widths = [...this.widths];
        this.drag = null;
        this.document.removeEventListener('pointermove', this.onMove, true);
        this.document.removeEventListener('pointerup', this.onUp, true);
        this.document.removeEventListener('pointercancel', this.onCancel, true);
        this.document.removeEventListener('keydown', this.onKey, true);
        this.win.removeEventListener('blur', this.onCancel);
        this.win.removeEventListener('resize', this.onCancel);
        this.document.body.classList.remove('is-table-resizing');
        this.dom.classList.remove('is-table-resizing');
        this.tooltip?.remove();
        this.activeHandle?.classList.remove('is-dragging');
        this.tooltip = null;
        const changed = widths.some((width, index) => width !== original[index]);
        const pos = this.getPos();
        const commit = !cancel && changed && doc === this.editor.state.doc && typeof pos === 'number';
        if (commit) setTableLayout(this.editor, pos, widths, 'fixed');
        this.renderLayout();
        this.notify('end', { cancelled: !commit });
    }

    resizeByKeyboard(event, index, whole) {
        if (!['ArrowLeft', 'ArrowRight'].includes(event.key) || !this.editor.isEditable) return;
        event.preventDefault();
        event.stopPropagation();
        if (!this.notify('start')) return;
        const widths = this.resizeWidths(this.widths, (event.key === 'ArrowLeft' ? -1 : 1) * (event.shiftKey ? 1 : 10), index, whole);
        setTableLayout(this.editor, this.getPos(), widths, 'fixed');
        this.notify('end');
    }

    update(node) {
        if (node.type !== this.node.type) return false;
        if (this.drag && !node.eq(this.node)) this.finishDrag(true);
        this.node = node;
        if (!this.drag) this.renderLayout();
        return true;
    }
    stopEvent(event) { return Boolean(event.target.closest?.('[data-table-resize]')); }
    ignoreMutation(mutation) { return !this.contentDOM.contains(mutation.target); }
    destroy() {
        this.finishDrag(true);
        this.observer.disconnect();
        this.editor.off('selectionUpdate', this.onSelection);
        this.editor.off('update', this.onSelection);
    }
}

module.exports = {
    MIN_COLUMN_WIDTH, DEFAULT_COLUMN_WIDTH, MAX_COLUMN_WIDTH,
    fitColumnWidths, getColumnWidths, getRenderedColumnWidths, writeTableLayout, setTableLayout,
    collectTableLayouts, tableLayoutPresentation, observeRenderedTableLayouts, tableLayoutExportScript, ResizableTableView
};
