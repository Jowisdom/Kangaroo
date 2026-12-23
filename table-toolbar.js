function createTableToolbar({ document, getEditor, getTabId, t, refresh, beforeCommand, afterCommand = () => {}, closeOtherMenus }) {
    const panel = document.getElementById('table-toolbar-panel');
    const trigger = document.getElementById('table-toolbar-button');
    const picker = document.getElementById('table-insert-panel');
    const actions = document.getElementById('table-edit-panel');
    const grid = document.getElementById('table-size-grid');
    const label = document.getElementById('table-size-label');
    const form = document.getElementById('table-custom-form');
    const rowInput = document.getElementById('table-row-count');
    const columnInput = document.getElementById('table-column-count');
    const error = document.getElementById('table-size-error');
    const layoutPanel = document.getElementById('table-layout-panel');
    const widthForm = document.getElementById('table-column-width-form');
    const widthInput = document.getElementById('table-column-width');
    const widthError = document.getElementById('table-column-width-error');
    const win = document.defaultView;
    let saved = null;
    let keyboardOpened = false;
    let pickedRows = 3;
    let pickedColumns = 3;

    function hide({ focus = false } = {}) {
        const previous = saved;
        saved = null;
        panel.classList.remove('show');
        trigger.setAttribute('aria-expanded', 'false');
        if (focus && previous?.editor === getEditor() && previous.tabId === getTabId()) {
            if (keyboardOpened) trigger.focus({ preventScroll: true });
            else previous.editor.editor.view.focus();
        }
    }

    function isCurrent() {
        return saved && saved.editor === getEditor() && saved.tabId === getTabId()
            && saved.doc === saved.editor.editor.state.doc;
    }

    function restore() {
        if (!isCurrent()) { hide(); return null; }
        const editor = saved.editor;
        editor.editor.view.dispatch(editor.editor.state.tr.setSelection(saved.selection));
        return editor;
    }

    function updateSize(rows, columns) {
        pickedRows = rows;
        pickedColumns = columns;
        label.textContent = t('{columns} 列 × {rows} 行', { columns, rows });
        for (const cell of grid.children) {
            cell.classList.toggle('highlighted', Number(cell.dataset.row) <= rows && Number(cell.dataset.column) <= columns);
            cell.classList.toggle('is-current', Number(cell.dataset.row) === rows && Number(cell.dataset.column) === columns);
            cell.tabIndex = Number(cell.dataset.row) === rows && Number(cell.dataset.column) === columns ? 0 : -1;
        }
    }

    function insert(rows, columns) {
        const editor = restore();
        if (!editor) return;
        beforeCommand();
        if (editor.insertTable(rows, columns)) {
            afterCommand();
            hide();
            editor.editor.view.focus();
            refresh();
        }
    }

    function execute(action) {
        const editor = restore();
        if (!editor) return;
        beforeCommand();
        editor.runTableCommand(action);
        afterCommand();
        hide();
        editor.editor.view.focus();
        refresh();
    }

    function executeLayout(action, value) {
        const editor = restore();
        if (!editor) return;
        beforeCommand();
        editor.runTableLayoutCommand(action, value);
        afterCommand();
        hide();
        editor.editor.view.focus();
        refresh();
    }

    function refreshLabels() {
        for (const element of panel.querySelectorAll('[data-table-label]')) {
            element.textContent = t(element.dataset.tableLabel);
        }
        grid.setAttribute('aria-label', t('选择表格大小'));
        rowInput.setAttribute('aria-label', t('行数（含表头）'));
        columnInput.setAttribute('aria-label', t('列数'));
        for (const cell of grid.children) {
            cell.setAttribute('aria-label', t('{columns} 列 × {rows} 行', { columns: cell.dataset.column, rows: cell.dataset.row }));
        }
        widthInput.setAttribute('aria-label', t('当前列宽（px）'));
        updateSize(pickedRows, pickedColumns);
    }

    function show(anchor, point = null) {
        const editor = getEditor();
        if (!editor || !getTabId()) return;
        const state = editor.getToolbarState();
        if (!state.table && !state.canInsertTable) return;
        closeOtherMenus();
        saved = { editor, tabId: getTabId(), doc: editor.editor.state.doc, selection: editor.editor.state.selection };
        picker.hidden = Boolean(state.table);
        actions.hidden = !state.table;
        form.hidden = true;
        layoutPanel.hidden = true;
        widthError.hidden = true;
        error.hidden = true;
        rowInput.value = '3';
        columnInput.value = '3';
        updateSize(3, 3);
        if (state.table) {
            label.textContent = t('{columns} 列 × {rows} 行', { columns: state.table.columns, rows: state.table.rows });
            for (const button of actions.querySelectorAll('[data-table-command]')) {
                const action = button.dataset.tableCommand;
                button.disabled = action === 'deleteRow' ? !state.table.canDeleteRow
                    : action === 'deleteColumn' ? !state.table.canDeleteColumn
                    : /^addRow/.test(action) ? state.table.rows >= Number(rowInput.max)
                    : /^addColumn/.test(action) ? state.table.columns >= Number(columnInput.max) : false;
                button.classList.toggle('active', action === `align${state.table.align[0].toUpperCase()}${state.table.align.slice(1)}`);
            }
        }
        panel.style.left = '-9999px';
        panel.style.top = '-9999px';
        panel.classList.add('show');
        trigger.setAttribute('aria-expanded', 'true');
        const rect = anchor.getBoundingClientRect();
        const width = panel.offsetWidth;
        const height = panel.offsetHeight;
        const onRight = document.body.dataset.toolbarPosition === 'right';
        const left = point ? point.x : onRight ? rect.left - width - 8 : rect.left;
        const top = point ? point.y : onRight ? rect.top : rect.bottom + 6;
        panel.style.left = `${Math.max(8, Math.min(left, win.innerWidth - width - 8))}px`;
        panel.style.top = `${Math.max(8, Math.min(top, win.innerHeight - height - 8))}px`;
        const focusTarget = state.table ? actions.querySelector('button:not(:disabled)') : grid.querySelector('[tabindex="0"]');
        focusTarget?.focus({ preventScroll: true });
    }

    for (let row = 1; row <= 8; row++) {
        for (let column = 1; column <= 8; column++) {
            const cell = document.createElement('button');
            cell.type = 'button';
            cell.className = 'table-grid-cell';
            cell.dataset.row = row;
            cell.dataset.column = column;
            cell.setAttribute('aria-label', t('{columns} 列 × {rows} 行', { columns: column, rows: row }));
            cell.addEventListener('mouseenter', () => updateSize(row, column));
            cell.addEventListener('focus', () => updateSize(row, column));
            cell.addEventListener('click', () => insert(row, column));
            grid.appendChild(cell);
        }
    }
    grid.addEventListener('keydown', event => {
        const directions = { ArrowUp: [-1, 0], ArrowDown: [1, 0], ArrowLeft: [0, -1], ArrowRight: [0, 1] };
        const change = directions[event.key];
        if (!change) return;
        event.preventDefault();
        const row = Math.max(1, Math.min(8, pickedRows + change[0]));
        const column = Math.max(1, Math.min(8, pickedColumns + change[1]));
        grid.querySelector(`[data-row="${row}"][data-column="${column}"]`).focus();
    });
    trigger.addEventListener('mousedown', event => event.preventDefault());
    panel.addEventListener('click', event => event.stopPropagation());
    // Action buttons keep the editor selection; custom inputs remain focusable.
    actions.addEventListener('mousedown', event => event.preventDefault());
    actions.addEventListener('click', event => {
        const button = event.target.closest('[data-table-command]');
        if (button && !button.disabled) execute(button.dataset.tableCommand);
    });
    document.getElementById('table-layout-toggle').addEventListener('click', () => {
        if (!isCurrent()) { hide(); return; }
        const state = saved.editor.getTableState();
        actions.hidden = true;
        layoutPanel.hidden = false;
        widthForm.hidden = false;
        widthInput.value = String(state.columnWidth);
        widthInput.setAttribute('aria-label', t('当前列宽（px）'));
        document.getElementById('table-layout-summary').textContent = t('表格宽度：{width} px', { width: state.tableWidth });
        layoutPanel.querySelector('[data-table-layout-command="fit"]').classList.toggle('active', state.layoutMode === 'auto');
        widthInput.focus();
        panel.style.top = `${Math.max(8, Math.min(parseFloat(panel.style.top), win.innerHeight - panel.offsetHeight - 8))}px`;
    });
    document.getElementById('table-layout-back').addEventListener('click', () => {
        layoutPanel.hidden = true;
        actions.hidden = false;
        actions.querySelector('button').focus();
    });
    layoutPanel.addEventListener('mousedown', event => {
        if (event.target.closest('button')) event.preventDefault();
    });
    layoutPanel.addEventListener('click', event => {
        const button = event.target.closest('[data-table-layout-command]');
        if (button) executeLayout(button.dataset.tableLayoutCommand);
    });
    widthForm.addEventListener('submit', event => {
        event.preventDefault();
        const value = Number(widthInput.value);
        const valid = Number.isInteger(value) && value >= 60 && value <= 10000;
        widthError.hidden = valid;
        if (valid) executeLayout('columnWidth', value);
    });
    document.getElementById('table-custom-toggle').addEventListener('click', () => {
        form.hidden = !form.hidden;
        if (!form.hidden) {
            rowInput.value = String(pickedRows);
            columnInput.value = String(pickedColumns);
            rowInput.focus();
            panel.style.top = `${Math.max(8, Math.min(parseFloat(panel.style.top), win.innerHeight - panel.offsetHeight - 8))}px`;
        }
    });
    form.addEventListener('submit', event => {
        event.preventDefault();
        const rows = Number(rowInput.value);
        const columns = Number(columnInput.value);
        const valid = Number.isInteger(rows) && rows >= 1 && rows <= Number(rowInput.max)
            && Number.isInteger(columns) && columns >= 1 && columns <= Number(columnInput.max);
        error.hidden = valid;
        if (valid) insert(rows, columns);
    });
    document.addEventListener('pointerdown', event => {
        if (saved && !panel.contains(event.target) && !trigger.contains(event.target)) hide();
    }, true);
    document.addEventListener('keydown', event => {
        if (!saved) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            event.stopImmediatePropagation();
            hide({ focus: true });
        }
    }, true);
    document.addEventListener('contextmenu', event => {
        const editor = getEditor();
        const cell = event.target.closest?.('td, th');
        if (!editor || !cell || !editor.getRootElement().contains(cell) || event.defaultPrevented) return;
        if (event.target.closest('a, [data-kangaroo-attachment], [data-kangaroo-pdf], [data-resize-container]')) return;
        if (!editor.selectTableCellFromElement(cell)) return;
        event.preventDefault();
        event.stopImmediatePropagation();
        show(cell, { x: event.clientX, y: event.clientY });
        refresh();
    }, true);
    win.addEventListener('resize', () => hide());
    win.addEventListener('blur', () => hide());
    document.addEventListener('scroll', event => {
        if (saved && !panel.contains(event.target)) hide();
    }, true);

    return {
        hide,
        refreshLabels,
        toggle(anchor, { keyboard = false } = {}) { if (saved) hide({ focus: true }); else { keyboardOpened = keyboard; show(anchor); } },
        refresh() { if (saved && !isCurrent()) hide(); }
    };
}

module.exports = { createTableToolbar };
