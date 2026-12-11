const { Table, TableRow, TableHeader, TableCell } = require('@tiptap/extension-table');
const { TextSelection } = require('@tiptap/pm/state');
const { selectedRect } = require('@tiptap/pm/tables');
const {
    MIN_COLUMN_WIDTH, MAX_COLUMN_WIDTH, ResizableTableView, getColumnWidths, getRenderedColumnWidths,
    fitColumnWidths, writeTableLayout, setTableLayout, collectTableLayouts, tableLayoutPresentation
} = require('./table-layout');

const MAX_TABLE_ROWS = 100;
const MAX_TABLE_COLUMNS = 30;

function tableInlineTokens(tokens) {
    return (tokens || []).map(token => {
        if (token.type === 'html' && /^<br\s*\/?>$/i.test(String(token.raw || token.text || '').trim())) {
            return { type: 'br', raw: '  \n' };
        }
        return Array.isArray(token.tokens) ? { ...token, tokens: tableInlineTokens(token.tokens) } : token;
    });
}

function renderTableMarkdown(node, helpers) {
    const renderCell = cell => (cell.content || []).map(block => {
        if (['image', 'kangarooAttachment', 'kangarooPdf', 'kangarooVideo'].includes(block.type)) {
            return helpers.renderChildren([block]);
        }
        let output = '';
        let run = [];
        const flush = () => {
            if (run.length) output += helpers.renderChildren(run);
            run = [];
        };
        for (const child of block.content || []) {
            if (child.type === 'hardBreak') {
                flush();
                output += '<br>';
            } else {
                run.push(child);
            }
        }
        flush();
        return output;
    }).join('<br>').replace(/\r?\n/g, '<br>').replace(/\|/g, '\\|').trim();
    const rows = node.content || [];
    if (!rows.length) return '';
    const columns = Math.max(...rows.map(row => (row.content || []).length));
    const rowText = row => `| ${Array.from({ length: columns }, (_, column) => renderCell(row.content?.[column] || {})).join(' | ')} |`;
    const separator = `| ${Array.from({ length: columns }, (_, column) => {
        const align = rows[0].content?.[column]?.attrs?.align;
        return align === 'center' ? ':---:' : align === 'right' ? '---:' : align === 'left' ? ':---' : '---';
    }).join(' | ')} |`;
    const hasHeader = rows[0].content?.some(cell => cell.type === 'tableHeader');
    return [hasHeader ? rowText(rows[0]) : rowText({}), separator, ...rows.slice(hasHeader ? 1 : 0).map(rowText)].join('\n');
}

const KangarooTable = Table.extend({
    addAttributes() {
        return {
            ...this.parent?.(),
            layoutMode: {
                default: 'auto',
                parseHTML: element => element.getAttribute('data-table-layout') === 'fixed' ? 'fixed' : 'auto',
                renderHTML: attrs => ({ 'data-table-layout': attrs.layoutMode })
            }
        };
    },
    renderHTML({ node, HTMLAttributes }) {
        const widths = getColumnWidths(node);
        const layout = tableLayoutPresentation({ mode: node.attrs.layoutMode, widths }, widths.length);
        return ['div', { class: 'tableWrapper' }, ['table', { ...HTMLAttributes, style: layout.style, 'data-column-widths': layout.widths.join(',') },
            ['colgroup', ...layout.columnStyles.map(style => ['col', { style }])], ['tbody', 0]]];
    },
    addNodeView() {
        return props => new ResizableTableView(props);
    },
    parseMarkdown(token, helpers) {
        return Table.config.parseMarkdown(token, {
            ...helpers,
            parseInline: tokens => helpers.parseInline(tableInlineTokens(tokens))
        });
    },
    renderMarkdown: renderTableMarkdown,
    addKeyboardShortcuts() {
        return {
            ...this.parent?.(),
            Tab: () => {
                if (this.editor.commands.goToNextCell()) return true;
                if (!runTableCommand(this.editor, 'addRowAfter')) return false;
                return this.editor.commands.goToNextCell();
            },
            Enter: () => this.editor.isActive('table') && this.editor.commands.setHardBreak()
        };
    }
}).configure({ resizable: false, renderWrapper: true, cellMinWidth: MIN_COLUMN_WIDTH });

function createTableExtensions() {
    return [KangarooTable, TableRow, TableHeader, TableCell];
}

function getTableContext(state) {
    if (!state?.selection) return null;
    try {
        const rect = selectedRect(state);
        return rect?.table?.type?.name === 'table' ? rect : null;
    } catch {
        return null;
    }
}

function canInsertTable(editor) {
    return Boolean(editor?.isEditable && editor.schema?.nodes.table && !getTableContext(editor.state)
        && !editor.isActive('codeBlock') && !editor.isActive('kangarooBlockMath') && !editor.isActive('kangarooInlineMath'));
}

function getTableState(editor) {
    const context = getTableContext(editor?.state);
    if (!context) return null;
    const { map, table, left, right, top, bottom } = context;
    const widths = getRenderedColumnWidths(editor, table, context.tableStart - 1);
    return {
        rows: map.height,
        columns: map.width,
        canDeleteRow: bottom - top < map.height,
        canDeleteColumn: right - left < map.width,
        align: table.nodeAt(map.map[top * map.width + left])?.attrs.align || 'left',
        columnWidth: widths[left],
        tableWidth: widths.reduce((sum, width) => sum + width, 0),
        layoutMode: table.attrs.layoutMode || 'auto'
    };
}

// Keep the first row as the Markdown header, and alignment consistent per column.
function normalizeTableStructure(transaction) {
    const context = getTableContext(transaction);
    if (!context) return;
    const { table, tableStart } = context;
    const nodes = transaction.doc.type.schema.nodes;
    const alignments = [];
    table.forEach(row => row.forEach((cell, offset, column) => {
        if (!alignments[column] && cell.attrs.align) alignments[column] = cell.attrs.align;
    }));
    table.forEach((row, rowOffset, rowIndex) => {
        row.forEach((cell, cellOffset, column) => {
            const type = rowIndex === 0 ? nodes.tableHeader : nodes.tableCell;
            const align = alignments[column] || null;
            if (cell.type !== type || cell.attrs.align !== align) {
                transaction.setNodeMarkup(tableStart + rowOffset + 1 + cellOffset, type, { ...cell.attrs, align });
            }
        });
    });
    writeTableLayout(transaction, tableStart - 1, getColumnWidths(table), table.attrs.layoutMode);
}

function runTableLayoutCommand(editor, action, value) {
    const context = getTableContext(editor?.state);
    if (!context || !editor.isEditable) return false;
    const pos = context.tableStart - 1;
    const widths = getRenderedColumnWidths(editor, context.table, pos);
    if (action === 'reset') return setTableLayout(editor, pos, null, 'auto');
    if (action === 'fit') return setTableLayout(editor, pos, widths, 'auto');
    if (action === 'equal') {
        const total = widths.reduce((sum, width) => sum + width, 0);
        return setTableLayout(editor, pos, fitColumnWidths(widths.map(() => 1), total), context.table.attrs.layoutMode);
    }
    if (action === 'columnWidth' && Number.isInteger(value) && value >= MIN_COLUMN_WIDTH && value <= MAX_COLUMN_WIDTH) {
        widths[context.left] = value;
        return setTableLayout(editor, pos, widths, 'fixed');
    }
    return false;
}

function insertTable(editor, rows = 3, columns = 3) {
    if (!canInsertTable(editor) || !Number.isInteger(rows) || !Number.isInteger(columns)
        || rows < 1 || columns < 1 || rows > MAX_TABLE_ROWS || columns > MAX_TABLE_COLUMNS) return false;
    return editor.chain()
        // Inserting a table must never replace text selected before opening the menu.
        .setTextSelection(editor.state.selection.to)
        .insertTable({ rows, cols: columns, withHeaderRow: true })
        .command(({ tr }) => {
            const context = getTableContext(tr);
            if (!context) return false;
            const after = context.tableStart - 1 + context.table.nodeSize;
            if (!tr.doc.nodeAt(after)) tr.insert(after, editor.schema.nodes.paragraph.create());
            return true;
        }).run();
}

function runTableCommand(editor, action) {
    const tableState = getTableState(editor);
    if (!tableState || !editor.isEditable) return false;
    if (action === 'deleteRow' && !tableState.canDeleteRow) return false;
    if (action === 'deleteColumn' && !tableState.canDeleteColumn) return false;
    if (/^addRow/.test(action) && tableState.rows >= MAX_TABLE_ROWS) return false;
    if (/^addColumn/.test(action) && tableState.columns >= MAX_TABLE_COLUMNS) return false;
    if (['alignLeft', 'alignCenter', 'alignRight'].includes(action)) {
        const align = action.slice(5).toLowerCase();
        const { map, tableStart, left, right } = getTableContext(editor.state);
        const tr = editor.state.tr;
        const visited = new Set();
        for (let row = 0; row < map.height; row++) {
            for (let column = left; column < right; column++) {
                const pos = tableStart + map.map[row * map.width + column];
                if (visited.has(pos)) continue;
                visited.add(pos);
                const cell = tr.doc.nodeAt(pos);
                tr.setNodeMarkup(pos, undefined, { ...cell.attrs, align });
            }
        }
        editor.view.dispatch(tr);
        return true;
    }
    if (!['addRowBefore', 'addRowAfter', 'deleteRow', 'addColumnBefore', 'addColumnAfter', 'deleteColumn', 'deleteTable'].includes(action)) return false;
    return editor.chain()[action]().command(({ tr }) => {
        normalizeTableStructure(tr);
        return true;
    }).run();
}

function insertMarkdownTable(editor, text) {
    if (!canInsertTable(editor) || !editor.markdown) return false;
    const source = String(text || '').trim();
    // Ordinary clipboard text keeps the application's existing plain-text behavior.
    if (!source.includes('|') || !/^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)*\|?\s*$/m.test(source)) return false;
    const document = editor.markdown.parse(source);
    if (!document.content?.length || document.content.some(node => node.type !== 'table')) return false;
    return editor.commands.insertContent(document.content);
}

const tableEditorMethods = {
    insertTable(rows, columns) { return insertTable(this.editor, rows, columns); },
    getTableState() { return getTableState(this.editor); },
    getTableLayouts() { return collectTableLayouts(this.editor.state.doc); },
    runTableLayoutCommand(action, value) { return runTableLayoutCommand(this.editor, action, value); },
    runTableCommand(action) { return runTableCommand(this.editor, action); },
    insertMarkdownTable(text) { return insertMarkdownTable(this.editor, text); },
    selectTableCellFromElement(element) {
        const cell = element?.closest?.('td, th');
        if (!cell || !this.editor.view.dom.contains(cell)) return false;
        const pos = this.editor.view.posAtDOM(cell, 0);
        const selection = TextSelection.near(this.editor.state.doc.resolve(pos + 1));
        this.editor.view.dispatch(this.editor.state.tr.setSelection(selection));
        return Boolean(getTableState(this.editor));
    }
};

module.exports = {
    MAX_TABLE_ROWS, MAX_TABLE_COLUMNS, createTableExtensions, KangarooTable,
    getTableState, canInsertTable, insertTable, runTableCommand, runTableLayoutCommand, insertMarkdownTable, tableEditorMethods
};
