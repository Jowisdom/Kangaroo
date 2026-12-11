const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Editor } = require('@tiptap/core');
const { StarterKit } = require('@tiptap/starter-kit');
const { Markdown } = require('@tiptap/markdown');
const { closeHistory, history } = require('@tiptap/pm/history');
const { CellSelection } = require('@tiptap/pm/tables');
const { createTableExtensions, getTableState, insertTable, runTableCommand, runTableLayoutCommand, insertMarkdownTable, KangarooTable } = require('../table-editor');
const { fitColumnWidths, getColumnWidths, setTableLayout, collectTableLayouts } = require('../table-layout');
const { KangarooLink, restoreEditableMarkdownLinkSerialization } = require('../wysiwyg-editor');
const { commitBundleFilesSync, inspectBundleFilesSync } = require('../bundle-storage');

function createEditor(content = { type: 'doc', content: [{ type: 'paragraph' }] }, markdown = false) {
    const editor = new Editor({
        element: null,
        extensions: [StarterKit.configure({ link: false }), KangarooLink, ...createTableExtensions(), Markdown],
        content,
        ...(markdown ? { contentType: 'markdown' } : {})
    });
    // Headless Tiptap does not mount plugins; exercise real ProseMirror history.
    editor.view.updateState(editor.state.reconfigure({ plugins: [history()] }));
    return editor;
}
function table(editor) { return editor.getJSON().content.find(node => node.type === 'table'); }
function selectCell(editor, row, column) {
    let target;
    let rowIndex = -1;
    let columnIndex = -1;
    editor.state.doc.descendants((node, pos) => {
        if (node.type.name === 'tableRow') { rowIndex++; columnIndex = -1; }
        if (['tableHeader', 'tableCell'].includes(node.type.name)) {
            columnIndex++;
            if (rowIndex === row && columnIndex === column) target = pos;
        }
    });
    assert.ok(Number.isInteger(target));
    editor.commands.setTextSelection(target + 2);
    return target;
}
const serialize = editor => restoreEditableMarkdownLinkSerialization(editor.getMarkdown());

const editor = createEditor({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '前文后文' }] }] });
try {
    editor.commands.setTextSelection(3);
    assert.strictEqual(insertTable(editor, 3, 3), true);
    assert.strictEqual(editor.state.doc.firstChild.textContent, '前文');
    assert.strictEqual(editor.state.doc.lastChild.textContent, '后文');
    assert.strictEqual(getTableState(editor).rows, 3);
    assert.strictEqual(getTableState(editor).columns, 3);
    assert.strictEqual(insertTable(editor, 2, 2), false, 'Tables must not nest');
    assert.strictEqual(runTableCommand(editor, 'alignCenter'), true);
    assert.ok(table(editor).content.every(row => row.content[0].attrs.align === 'center'));

    for (const action of ['addRowBefore', 'addRowAfter', 'addColumnBefore', 'addColumnAfter']) {
        const before = editor.getJSON();
        editor.view.dispatch(closeHistory(editor.state.tr));
        assert.strictEqual(runTableCommand(editor, action), true);
        editor.state.doc.check();
        assert.ok(table(editor).content[0].content.every(cell => cell.type === 'tableHeader'));
        assert.ok(table(editor).content.slice(1).every(row => row.content.every(cell => cell.type === 'tableCell')));
        assert.strictEqual(editor.commands.undo(), true);
        assert.deepStrictEqual(editor.getJSON(), before, `${action} must undo in one step`);
    }
    selectCell(editor, 0, 0);
    assert.strictEqual(runTableCommand(editor, 'deleteRow'), true);
    assert.ok(table(editor).content[0].content.every(cell => cell.type === 'tableHeader'), 'Deleting the header must promote the next row');
    selectCell(editor, 1, 1);
    editor.commands.insertContent({ type: 'text', text: '需要保留的内容' });
    selectCell(editor, 0, 0);
    assert.strictEqual(runTableCommand(editor, 'deleteColumn'), true);
    assert.ok(editor.state.doc.textContent.includes('需要保留的内容'), 'Deleting another column must preserve content');
    const first = selectCell(editor, 0, 0);
    const last = selectCell(editor, 1, 1);
    editor.view.dispatch(editor.state.tr.setSelection(CellSelection.create(editor.state.doc, first, last)));
    assert.strictEqual(runTableCommand(editor, 'deleteRow'), false, 'Whole-table row selections require explicit table deletion');
    assert.strictEqual(runTableCommand(editor, 'deleteColumn'), false);
} finally { editor.destroy(); }

const single = createEditor();
try {
    for (const [rows, columns] of [[0, 3], [2, 0], [101, 3], [3, 31], [1.5, 2]]) {
        assert.strictEqual(insertTable(single, rows, columns), false);
    }
    assert.strictEqual(insertTable(single, 1, 1), true);
    assert.strictEqual(single.state.doc.lastChild.type.name, 'paragraph', 'A table at the document end needs a way to continue writing');
    assert.strictEqual(runTableCommand(single, 'deleteRow'), false);
    assert.strictEqual(runTableCommand(single, 'deleteColumn'), false);
    assert.strictEqual(runTableCommand(single, 'deleteTable'), true);
    single.state.doc.check();
    assert.strictEqual(table(single), undefined);
} finally { single.destroy(); }

const selection = createEditor({ type: 'doc', content: [{ type: 'paragraph', content: [{ type: 'text', text: '保留选中的文字' }] }] });
try {
    selection.commands.setTextSelection({ from: 1, to: 8 });
    assert.strictEqual(insertTable(selection, 2, 2), true);
    assert.ok(selection.state.doc.textContent.includes('保留选中的文字'));
} finally { selection.destroy(); }

const source = '| 标题 A | 标题 B |\n| :--- | ---: |\n| 中文 **加粗**、~~删除线~~ | [链接](https://example.com) |\n| 竖线 a\\|b、`x\\|y` | 第一行<br>第二行<br><br>第四行 |\n| 字面量 &lt;br&gt; | 路径 C:\\\\资料、&amp; &lt; &gt; |';
const roundtrip = createEditor(source, true);
const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-table-check-'));
try {
    const initial = roundtrip.getJSON();
    assert.strictEqual(table(roundtrip).content.length, 4);
    const multiline = table(roundtrip).content[2].content[1].content[0].content;
    assert.strictEqual(multiline.filter(node => node.type === 'hardBreak').length, 3);
    const markdown = serialize(roundtrip);
    assert.ok(markdown.includes('<br>'));
    assert.ok(markdown.includes('\\|'));
    for (let iteration = 0; iteration < 3; iteration++) {
        roundtrip.commands.setContent(serialize(roundtrip), { contentType: 'markdown' });
        assert.deepStrictEqual(roundtrip.getJSON(), initial, 'Markdown round trips must preserve cells, marks, pipes, line breaks and alignment');
    }
    const bundlePath = path.join(tempRoot, 'tables.kangaroo');
    commitBundleFilesSync({ folderPath: bundlePath, documentJson: initial, markdown, manifest: { title: 'Table regression' } });
    const stored = inspectBundleFilesSync(bundlePath);
    assert.strictEqual(stored.ok, true);
    const reopened = createEditor(JSON.parse(fs.readFileSync(path.join(bundlePath, 'document.json'), 'utf8')));
    assert.deepStrictEqual(reopened.getJSON(), initial);
    reopened.destroy();
} finally { roundtrip.destroy(); fs.rmSync(tempRoot, { recursive: true, force: true }); }

const keyboard = createEditor();
try {
    insertTable(keyboard, 2, 2);
    selectCell(keyboard, 1, 1);
    const shortcuts = KangarooTable.config.addKeyboardShortcuts.call({ editor: keyboard });
    assert.strictEqual(shortcuts.Enter(), true);
    assert.strictEqual(table(keyboard).content.length, 2, 'Enter must insert a cell line break, not a table row');
    assert.strictEqual(shortcuts.Tab(), true);
    assert.strictEqual(table(keyboard).content.length, 3, 'Tab in the last cell must append a row');
    keyboard.commands.setContent({ type: 'doc', content: [{ type: 'codeBlock' }] });
    assert.strictEqual(insertTable(keyboard, 2, 2), false);
    assert.strictEqual(insertMarkdownTable(keyboard, source), false);
    keyboard.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] });
    assert.strictEqual(insertMarkdownTable(keyboard, '普通文本 | 不是表格'), false);
    assert.strictEqual(insertMarkdownTable(keyboard, source), true);
    assert.strictEqual(table(keyboard).content.length, 4);
} finally { keyboard.destroy(); }

for (const [weights, target, expected] of [
    [[100, 200, 300], 1200, [200, 400, 600]],
    [[100, 200, 300], 120, [60, 60, 60]],
    [[1, 100, 100], 300, [60, 120, 120]]
]) assert.deepStrictEqual(fitColumnWidths(weights, target), expected);
for (let columns = 1; columns <= 30; columns++) {
    const target = 237 + columns * 17;
    const widths = fitColumnWidths(Array.from({ length: columns }, (_, index) => index + 1), target);
    assert.ok(widths.every(width => Number.isInteger(width) && width >= 60));
    assert.strictEqual(widths.reduce((sum, width) => sum + width, 0), Math.max(target, columns * 60));
}

const layout = createEditor();
const layoutRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-table-layout-'));
try {
    insertTable(layout, 3, 3);
    const tablePos = () => { let found; layout.state.doc.descendants((node, pos) => { if (node.type.name === 'table') { found = pos; return false; } }); return found; };
    const widths = () => getColumnWidths(layout.state.doc.nodeAt(tablePos()));
    assert.strictEqual(setTableLayout(layout, tablePos(), [120, 240, 360]), true);
    const sized = layout.getJSON();
    assert.strictEqual(runTableLayoutCommand(layout, 'columnWidth', 59), false);
    assert.strictEqual(runTableLayoutCommand(layout, 'columnWidth', 10001), false);
    selectCell(layout, 1, 1);
    assert.strictEqual(runTableLayoutCommand(layout, 'columnWidth', 180), true);
    assert.deepStrictEqual(widths(), [120, 180, 360]);
    assert.strictEqual(layout.commands.undo(), true);
    assert.deepStrictEqual(layout.getJSON(), sized, 'One undo must restore the previous sizes');
    assert.strictEqual(layout.commands.redo(), true);
    assert.deepStrictEqual(widths(), [120, 180, 360]);
    assert.strictEqual(runTableLayoutCommand(layout, 'equal'), true);
    assert.deepStrictEqual(widths(), [220, 220, 220], 'Equal columns must retain the total table width');
    setTableLayout(layout, tablePos(), [120, 240, 360]);
    selectCell(layout, 1, 1);
    runTableCommand(layout, 'addColumnBefore');
    assert.deepStrictEqual(widths(), [120, 96, 240, 360], 'Existing widths must stay with their columns');
    selectCell(layout, 1, 2);
    runTableCommand(layout, 'deleteColumn');
    assert.deepStrictEqual(widths(), [120, 96, 360]);
    runTableCommand(layout, 'addRowBefore');
    selectCell(layout, 0, 0);
    runTableCommand(layout, 'deleteRow');
    assert.ok(table(layout).content.every(row => row.content.every((cell, index) => cell.attrs.colwidth[0] === widths()[index])));
    const json = layout.getJSON();
    const markdown = serialize(layout);
    const bundlePath = path.join(layoutRoot, 'sizes.kangaroo');
    commitBundleFilesSync({ folderPath: bundlePath, documentJson: json, markdown, manifest: { title: 'Table sizes' } });
    const reopened = createEditor(JSON.parse(fs.readFileSync(path.join(bundlePath, 'document.json'), 'utf8')));
    assert.deepStrictEqual(collectTableLayouts(reopened.state.doc), [{ mode: 'fixed', widths: [120, 96, 360] }]);
    assert.deepStrictEqual(collectTableLayouts(json), collectTableLayouts(reopened.state.doc));
    reopened.destroy();
    const plain = createEditor(markdown, true);
    assert.strictEqual(plain.state.doc.textContent, layout.state.doc.textContent);
    assert.strictEqual(table(plain).attrs.layoutMode, 'auto', 'Plain Markdown retains content but has no size metadata');
    plain.destroy();
    runTableLayoutCommand(layout, 'fit');
    assert.strictEqual(table(layout).attrs.layoutMode, 'auto');
    assert.deepStrictEqual(widths(), [120, 96, 360], 'Fit mode must preserve column proportions');
    runTableLayoutCommand(layout, 'reset');
    assert.strictEqual(table(layout).attrs.layoutMode, 'auto');
    assert.ok(table(layout).content.every(row => row.content.every(cell => cell.attrs.colwidth === null)));
} finally { layout.destroy(); fs.rmSync(layoutRoot, { recursive: true, force: true }); }

console.log('Table check passed: structure, layout, history, keyboard, Markdown and bundle round trips.');
