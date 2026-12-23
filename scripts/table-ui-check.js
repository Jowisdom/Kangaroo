const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

if (!process.versions.electron) {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename], { env, stdio: 'inherit', timeout: 60000 });
    if (result.error) console.error(result.error);
    process.exit(result.status == null ? 1 : result.status);
}

const { app, BrowserWindow } = require('electron');
const { pathToFileURL } = require('url');
const root = path.resolve(__dirname, '..');
const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-table-ui-'));
app.setPath('userData', path.join(temporaryRoot, 'user-data'));
app.whenReady().then(async () => {
    let window;
    try {
        const source = fs.readFileSync(path.join(root, 'index.html'), 'utf8');
        const styles = source.match(/<style[^>]*>[\s\S]*?<\/style>/g).join('\n');
        const trigger = source.match(/<button id="table-toolbar-button"[\s\S]*?<\/button>/)[0];
        const panel = source.slice(source.indexOf('<div id="table-toolbar-panel"'), source.indexOf('<div id="settings-modal"'));
        const html = `<!doctype html><html data-theme="dark-ocean"><head><meta charset="utf-8"><base href="${pathToFileURL(root + path.sep).href}">${styles}
            <link rel="stylesheet" href="node_modules/@fortawesome/fontawesome-free/css/all.min.css">
            <link rel="stylesheet" href="editor-toolbar.css">
            <style>body{display:block;padding:30px;margin:0;background:var(--app-bg);box-sizing:border-box}#table-ui-editor{height:640px;margin-right:60px}#table-toolbar-button{position:fixed;right:18px;top:80px}.wysiwyg-editor-host{padding:20px}.kangaroo-prosemirror{min-height:500px}</style>
            </head><body data-toolbar-position="right"><div id="table-ui-editor"></div>${trigger}${panel}</body></html>`;
        const harness = path.join(temporaryRoot, 'table.html');
        fs.writeFileSync(harness, html);
        window = new BrowserWindow({ width: 1080, height: 760, show: false, webPreferences: { nodeIntegration: true, contextIsolation: false, sandbox: false } });
        await window.loadFile(harness);
        const result = await window.webContents.executeJavaScript(String.raw`(async () => {
            const assert = require('assert');
            const { createI18n } = require(${JSON.stringify(path.join(root, 'i18n.js'))});
            const t = createI18n('zh').t;
            window.__kangarooI18n = { t };
            window.safeDecodeUri = value => { try { return decodeURIComponent(value); } catch { return value; } };
            const { KangarooWysiwygEditor, SimpleTiptapKangarooEditor } = require(${JSON.stringify(path.join(root, 'wysiwyg-editor.js'))});
            const { createTableToolbar } = require(${JSON.stringify(path.join(root, 'table-toolbar.js'))});
            const host = document.getElementById('table-ui-editor');
            const button = document.getElementById('table-toolbar-button');
            const panel = document.getElementById('table-toolbar-panel');
            let instance = null;
            let tabId = 'test-tab';
            let historyCaptures = 0;
            const refresh = () => {
                const state = instance.getToolbarState();
                button.classList.toggle('active', Boolean(state.table));
                toolbar.refresh();
            };
            const toolbar = createTableToolbar({document, getEditor: () => instance, getTabId: () => tabId, t, refresh,
                beforeCommand: () => historyCaptures++, closeOtherMenus: () => {}});
            button.addEventListener('click', () => toolbar.toggle(button));
            const tableNode = () => instance.editor.getJSON().content.find(node => node.type === 'table');
            const click = selector => document.querySelector(selector).click();
            const key = (key, code, keyCode, extra = {}) => {
                const event = new KeyboardEvent('keydown', {key, code, keyCode, bubbles: true, cancelable: true, ...extra});
                instance.editor.view.dom.dispatchEvent(event);
                return event.defaultPrevented;
            };
            const wait = () => new Promise(resolve => setTimeout(resolve, 35));
            for (const Type of [KangarooWysiwygEditor, SimpleTiptapKangarooEditor]) {
                instance = new Type(host, '前文后文');
                window.editor = instance;
                await wait();
                instance.editor.commands.setTextSelection(3);
                instance.editor.view.focus();
                const original = instance.editor.getJSON();
                button.click();
                assert.strictEqual(panel.classList.contains('show'), true);
                assert.strictEqual(document.querySelectorAll('.table-grid-cell').length, 64);
                assert.strictEqual(document.activeElement.dataset.row, '3');
                const themes = ['dark-ocean', 'dark-graphite', 'dark-amber', 'dark-terracotta', 'dark-forest', 'light-luoxiaohei', 'light-snow', 'light-mist', 'light-apricot', 'light-garden'];
                for (const theme of themes) {
                    document.documentElement.dataset.theme = theme;
                    const target = document.querySelector('.table-grid-cell[data-row="5"][data-column="7"]');
                    target.dispatchEvent(new MouseEvent('mouseenter'));
                    const idle = document.querySelector('.table-grid-cell[data-row="8"][data-column="8"]');
                    const selected = document.querySelector('.table-grid-cell[data-row="1"][data-column="1"]');
                    const idleStyle = getComputedStyle(idle);
                    const selectedStyle = getComputedStyle(selected);
                    assert.notStrictEqual(idleStyle.borderTopColor, 'rgba(0, 0, 0, 0)', theme + ': grid borders must remain visible');
                    assert.notStrictEqual(selectedStyle.backgroundColor, idleStyle.backgroundColor, theme + ': selected cells need a visible fill');
                    assert.strictEqual(document.querySelectorAll('.table-grid-cell.highlighted').length, 35);
                    assert.strictEqual(document.querySelectorAll('.table-grid-cell.is-current').length, 1);
                    assert.ok(target.classList.contains('is-current'), 'The selected corner must follow the pointer');
                    assert.strictEqual(document.getElementById('table-size-label').textContent, '7 列 × 5 行');
                }
                document.documentElement.dataset.theme = 'dark-ocean';
                document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
                assert.strictEqual(panel.classList.contains('show'), false);
                assert.deepStrictEqual(instance.editor.getJSON(), original, 'Canceling the picker cannot change content');
                button.click();
                click('.table-grid-cell[data-row="3"][data-column="4"]');
                assert.strictEqual(tableNode().content.length, 3);
                assert.strictEqual(tableNode().content[0].content.length, 4);
                assert.strictEqual(instance.editor.state.doc.firstChild.textContent, '前文');
                assert.strictEqual(instance.editor.state.doc.lastChild.textContent, '后文');
                assert.strictEqual(button.classList.contains('active'), true);
                const root = instance.getRootElement();
                const wrapperForSize = root.querySelector('.kangaroo-table-wrapper');
                const renderedWidths = () => Array.from(root.querySelectorAll('col')).map(col => parseFloat(col.style.width));
                const total = values => values.reduce((sum, value) => sum + value, 0);
                const drag = (selector, delta, cancel = false) => {
                    const handle = root.querySelector(selector);
                    const rect = handle.getBoundingClientRect();
                    const start = { clientX: rect.left + rect.width / 2, clientY: rect.top + rect.height / 2, button: 0, bubbles: true, cancelable: true };
                    const before = instance.getDocumentJson();
                    const selection = instance.editor.state.selection.toJSON();
                    const scrollTop = host.scrollTop;
                    handle.dispatchEvent(new PointerEvent('pointerdown', start));
                    assert.notStrictEqual(getComputedStyle(handle, '::after').backgroundColor, 'rgba(0, 0, 0, 0)', 'Dragging must highlight the boundary');
                    document.dispatchEvent(new PointerEvent('pointermove', { ...start, clientX: start.clientX + delta }));
                    assert.deepStrictEqual(instance.getDocumentJson(), before, 'Drag preview cannot change the saved document');
                    assert.ok(document.querySelector('.kangaroo-table-resize-tooltip').textContent.includes('px'));
                    if (cancel) document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
                    else document.dispatchEvent(new PointerEvent('pointerup', { ...start, clientX: start.clientX + delta }));
                    assert.strictEqual(document.querySelector('.kangaroo-table-resize-tooltip'), null);
                    assert.strictEqual(document.body.classList.contains('is-table-resizing'), false);
                    assert.deepStrictEqual(instance.editor.state.selection.toJSON(), selection, 'Resizing must retain the cell selection');
                    assert.strictEqual(host.scrollTop, scrollTop, 'Resizing must retain the document scroll position');
                    if (cancel) assert.deepStrictEqual(instance.getDocumentJson(), before, 'Esc must restore the original layout');
                };
                await wait();
                const rightBoundary = root.querySelector('.kangaroo-table-width-handle');
                for (const theme of ['light-snow', 'dark-ocean']) {
                    document.documentElement.dataset.theme = theme;
                    const boundary = rightBoundary.getBoundingClientRect();
                    const tableBounds = root.querySelector('table').getBoundingClientRect();
                    assert.ok(wrapperForSize.scrollWidth <= wrapperForSize.clientWidth, 'Auto layout includes the outer border inside the viewport');
                    assert.ok(Math.abs(boundary.height - tableBounds.height) < 1, 'The outer resize target must span the full right border');
                    assert.ok(Math.abs(boundary.right - tableBounds.right) < 1, 'The target must align with the right table edge: '+JSON.stringify({right:boundary.right,table:tableBounds.right}));
                    assert.strictEqual(getComputedStyle(rightBoundary).cursor, getComputedStyle(root.querySelector('.kangaroo-table-column-handle')).cursor);
                    assert.strictEqual(getComputedStyle(rightBoundary).borderTopWidth, '0px', 'The separate outlined grip must be removed');
                    assert.strictEqual(getComputedStyle(rightBoundary).backgroundColor, 'rgba(0, 0, 0, 0)');
                    for (const fraction of [.1, .9]) {
                        assert.strictEqual(document.elementFromPoint(boundary.right - 1, boundary.top + boundary.height * fraction), rightBoundary, 'The right border must be draggable near both top and bottom');
                    }
                }
                const initialWidths = renderedWidths();
                drag('.kangaroo-table-column-handle', 15);
                assert.deepStrictEqual(instance.getTableLayouts()[0].widths, [initialWidths[0] + 15, initialWidths[1] - 15, ...initialWidths.slice(2)]);
                assert.strictEqual(total(renderedWidths()), total(initialWidths), 'An internal divider must preserve total width');
                drag('.kangaroo-table-column-handle', 90, true);
                drag('.kangaroo-table-column-handle', 10000);
                assert.strictEqual(renderedWidths()[1], 60, 'Dragging a divider must respect the minimum width');
                const beforeWhole = renderedWidths();
                drag('.kangaroo-table-width-handle', 180);
                assert.strictEqual(total(renderedWidths()), total(beforeWhole) + 180);
                assert.ok(Math.abs(renderedWidths()[0] / renderedWidths()[2] - beforeWhole[0] / beforeWhole[2]) < .03, 'Whole-table sizing must preserve proportions');
                drag('.kangaroo-table-width-handle', 90, true);
                button.click(); click('#table-layout-toggle');
                assert.strictEqual(document.activeElement.id, 'table-column-width');
                document.getElementById('table-column-width').value = '59';
                document.getElementById('table-column-width-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
                assert.strictEqual(document.getElementById('table-column-width-error').hidden, false);
                document.getElementById('table-column-width').value = '180';
                document.getElementById('table-column-width-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
                assert.strictEqual(instance.getTableState().columnWidth, 180);
                assert.strictEqual(panel.classList.contains('show'), false);
                const fixedTotal = total(renderedWidths());
                button.click(); click('#table-layout-toggle'); click('[data-table-layout-command="equal"]');
                assert.strictEqual(total(renderedWidths()), fixedTotal);
                assert.ok(Math.max(...renderedWidths()) - Math.min(...renderedWidths()) <= 1);
                button.click(); click('#table-layout-toggle'); click('[data-table-layout-command="fit"]');
                assert.strictEqual(instance.getTableLayouts()[0].mode, 'auto');
                host.style.width = '620px';
                await wait();
                assert.strictEqual(total(renderedWidths()), Math.max(4 * 60, wrapperForSize.clientWidth), 'Auto tables must adapt to the document width');
                drag('.kangaroo-table-width-handle', 500);
                assert.strictEqual(instance.getTableLayouts()[0].mode, 'fixed');
                assert.ok(wrapperForSize.scrollWidth > wrapperForSize.clientWidth);
                const keyboardHandle = root.querySelector('.kangaroo-table-column-handle');
                const beforeKeyboard = renderedWidths();
                keyboardHandle.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true, cancelable: true, shiftKey: true }));
                assert.strictEqual(renderedWidths()[0], beforeKeyboard[0] + 1, 'Keyboard resizing must allow precise adjustment');
                instance.editor.setEditable(false);
                assert.strictEqual(root.querySelector('.kangaroo-table-resize-controls').hidden, true);
                instance.editor.setEditable(true);
                button.click(); click('#table-layout-toggle'); click('[data-table-layout-command="reset"]');
                assert.strictEqual(instance.getTableLayouts()[0].mode, 'auto');
                assert.ok(tableNode().content.every(row => row.content.every(cell => cell.attrs.colwidth === null)));
                host.style.width = '';
                await wait();
                button.click();
                assert.strictEqual(document.getElementById('table-edit-panel').hidden, false);
                click('[data-table-command="addRowBefore"]');
                assert.strictEqual(tableNode().content.length, 4);
                assert.ok(tableNode().content[0].content.every(cell => cell.type === 'tableHeader'));
                button.click(); click('[data-table-command="alignRight"]');
                assert.ok(tableNode().content.every(row => row.content[0].attrs.align === 'right'));
                assert.strictEqual(key('Enter', 'Enter', 13), true);
                assert.strictEqual(tableNode().content.length, 4);
                assert.ok(tableNode().content.some(row => row.content.some(cell => cell.content.some(block => block.content?.some(node => node.type === 'hardBreak')))));
                let lastCell;
                instance.editor.state.doc.descendants((node, pos) => { if (node.type.name === 'tableCell') lastCell = pos; });
                instance.editor.commands.setTextSelection(lastCell + 2);
                assert.strictEqual(key('Tab', 'Tab', 9), true);
                assert.strictEqual(tableNode().content.length, 5);
                const nextPosition = instance.editor.state.selection.from;
                assert.strictEqual(key('Tab', 'Tab', 9, {shiftKey: true}), true);
                assert.ok(instance.editor.state.selection.from < nextPosition);
                instance.getRootElement().querySelector('td').dispatchEvent(new MouseEvent('contextmenu', {bubbles: true, cancelable: true, clientX: 900, clientY: 650}));
                assert.strictEqual(panel.classList.contains('show'), true, 'Right click must show table actions');
                assert.ok(panel.getBoundingClientRect().bottom <= innerHeight - 7);
                click('[data-table-command="deleteColumn"]');
                assert.strictEqual(tableNode().content[0].content.length, 3);
                const markdown = instance.getValue();
                const json = instance.getDocumentJson();
                instance.setValue(markdown);
                assert.strictEqual(tableNode().content.length, 5);
                instance.setDocumentJson(json);
                assert.deepStrictEqual(instance.getDocumentJson(), json);
                instance.selectTableCellFromElement(instance.getRootElement().querySelector('td'));
                button.click();
                tabId = 'other-tab';
                refresh();
                assert.strictEqual(panel.classList.contains('show'), false, 'Switching tabs must invalidate the saved selection');
                tabId = 'test-tab';
                button.click(); click('[data-table-command="deleteTable"]');
                assert.strictEqual(tableNode(), undefined);
                button.click(); click('#table-custom-toggle');
                document.getElementById('table-row-count').value = '2';
                document.getElementById('table-column-count').value = '12';
                document.getElementById('table-custom-form').dispatchEvent(new Event('submit', {bubbles: true, cancelable: true}));
                assert.strictEqual(tableNode().content[0].content.length, 12);
                const wrapper = instance.getRootElement().querySelector('.tableWrapper');
                assert.ok(wrapper.scrollWidth > wrapper.clientWidth, 'Wide tables must scroll inside their wrapper');
                const bounds = wrapper.getBoundingClientRect();
                assert.ok(bounds.right <= innerWidth);
                toolbar.hide();
                instance.destroy();
            }
            instance = new KangarooWysiwygEditor(host, '# 表格工具\n\n| 项目 | 状态 | 备注 |\n| :--- | :---: | --- |\n| 工具栏插入 | 已完成 | 选择行列即可插入 |\n| 行列编辑 | 已完成 | 支持撤销与右键菜单 |\n| 保存与预览 | 已完成 | 换行、竖线与对齐保持一致 |');
            window.editor = instance;
            await wait();
            let cellPos;
            instance.editor.state.doc.descendants((node, pos) => { if (cellPos == null && node.type.name === 'tableCell') cellPos = pos; });
            instance.editor.commands.setTextSelection(cellPos + 2);
            button.click();
            return {historyCaptures, tableRows: tableNode().content.length};
        })().catch(error => ({ error: error.stack }))`);
        if (result.error) throw new Error(result.error);
        if (process.env.KANGAROO_TABLE_SCREENSHOT) {
            fs.writeFileSync(process.env.KANGAROO_TABLE_SCREENSHOT, (await window.capturePage()).toPNG());
        }
        console.log('Table UI check passed: both editors, picker, menus, right click, selection, keyboard and wide-table scrolling.', result);
        const originalShow = BrowserWindow.prototype.show;
        const originalFocus = BrowserWindow.prototype.focus;
        BrowserWindow.prototype.show = () => {};
        BrowserWindow.prototype.focus = () => {};
        let appWindow;
        try {
            const ready = new Promise((resolve, reject) => {
                const timer = setTimeout(() => reject(new Error('Full application page did not load')), 10000);
                app.once('browser-window-created', (event, created) => {
                    appWindow = created;
                    created.webContents.on('console-message', event => {
                        if (event.level === 'error') console.error('Application renderer:', event.message);
                    });
                    // A direct Electron test script has a different app path than the packaged app.
                    const loadFile = created.loadFile.bind(created);
                    created.loadFile = () => loadFile(path.join(root, 'index.html'));
                    created.webContents.once('did-finish-load', () => { clearTimeout(timer); resolve(); });
                });
            });
            require('../main');
            await ready;
            const integration = await appWindow.webContents.executeJavaScript(String.raw`(async () => {
                const check = (condition, message) => { if (!condition) throw new Error(message); };
                ensureEditorInitialized();
                for (let attempt = 0; attempt < 200 && (typeof isEditorReady === 'undefined' || !isEditorReady); attempt++) {
                    await new Promise(resolve => setTimeout(resolve, 25));
                }
                check(isEditorReady, 'Editor initialization failed');
                await createEmptyTab();
                window.editor.setValue('前文后文', { emitChange: true });
                persistActiveTabState();
                window.editor.editor.commands.setTextSelection(3);
                const original = window.editor.getDocumentJson();
                const trigger = document.getElementById('table-toolbar-button');
                check(!trigger.disabled, 'Table toolbar must be enabled in an open document');
                trigger.click();
                document.querySelector('.table-grid-cell[data-row="3"][data-column="3"]').click();
                flushScheduledPersistActiveTabState();
                check(window.editor.getTableState()?.rows === 3, 'The production toolbar did not insert a table');
                const inserted = window.editor.getDocumentJson();
                check(await undoActiveTabState(), 'Application undo did not record table insertion');
                check(JSON.stringify(window.editor.getDocumentJson()) === JSON.stringify(original), 'Undo must restore the original document');
                check(await redoActiveTabState(), 'Application redo failed');
                check(JSON.stringify(window.editor.getDocumentJson()) === JSON.stringify(inserted), 'Redo must restore the table');
                window.editor.selectTableCellFromElement(window.editor.getRootElement().querySelector('td'));
                trigger.click();
                document.querySelector('[data-table-command="addRowAfter"]').click();
                check(window.editor.getTableState()?.rows === 4, 'The production menu did not add a row');
                check(await undoActiveTabState(), 'Application undo did not record the row operation');
                check(window.editor.getDocumentJson().content.find(node => node.type === 'table').content.length === 3, 'One undo must reverse just the row operation');
                await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                const beforeResize = window.editor.getDocumentJson();
                const handle = window.editor.getRootElement().querySelector('.kangaroo-table-width-handle');
                const rect = handle.getBoundingClientRect();
                const pointer = { clientX: rect.left + 5, clientY: rect.top + 15, button: 0, bubbles: true, cancelable: true };
                handle.dispatchEvent(new PointerEvent('pointerdown', pointer));
                document.dispatchEvent(new PointerEvent('pointermove', { ...pointer, clientX: pointer.clientX + 25 }));
                document.dispatchEvent(new PointerEvent('pointerup', { ...pointer, clientX: pointer.clientX + 25 }));
                const afterResize = window.editor.getDocumentJson();
                check(JSON.stringify(afterResize) !== JSON.stringify(beforeResize), 'Dragging did not change table sizes');
                check(await undoActiveTabState(), 'Application undo did not record resizing');
                check(JSON.stringify(window.editor.getDocumentJson()) === JSON.stringify(beforeResize), 'One undo must reverse exactly one drag');
                check(await redoActiveTabState(), 'Application redo did not restore resizing');
                check(JSON.stringify(window.editor.getDocumentJson()) === JSON.stringify(afterResize), 'Redo must restore the table sizes');
                window.editor.selectTableCellFromElement(window.editor.getRootElement().querySelector('td'));
                trigger.click(); document.getElementById('table-layout-toggle').click();
                document.getElementById('table-column-width').value = '180';
                document.getElementById('table-column-width-form').dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
                check(window.editor.getTableState().columnWidth === 180, 'Production size menu did not set the column width');
                check(await undoActiveTabState(), 'Application undo did not record the size menu');
                check(JSON.stringify(window.editor.getDocumentJson()) === JSON.stringify(afterResize), 'One undo must reverse exactly one size menu action');
                window.editor.selectTableCellFromElement(window.editor.getRootElement().querySelector('td'));
                window.editor.insertText('测试表格检索');
                flushScheduledPersistActiveTabState();
                check(getDocumentJsonSearchMatches(window.editor.getDocumentJson(), '表格检索').length > 0, 'Live search must find cell text');
                const layouts = window.editor.getTableLayouts();
                const rendered = getMarkdownRenderer().render(window.editor.getValue(), { tableLayouts: layouts });
                const preview = document.createElement('div');
                preview.innerHTML = rendered;
                check(preview.querySelector('.tableWrapper table tbody td').textContent.includes('测试表格检索'), 'Preview must contain the cell text');
                check(preview.querySelectorAll('tr').length === 3, 'Preview must retain the table rows');
                check(preview.querySelector('table').dataset.columnWidths === layouts[0].widths.join(','), 'Preview must retain column widths');
                check(preview.querySelector('table').style.width === layouts[0].widths.reduce((sum, width) => sum + width, 0) + 'px', 'Preview must retain fixed table width');
                const exported = buildSingleFileHtmlExport(window.editor.getValue(), { title: 'Table sizing', documentJson: window.editor.getDocumentJson() });
                const frame = document.createElement('iframe');
                frame.style.width = '420px';
                frame.style.height = '300px';
                const loaded = new Promise(resolve => frame.onload = resolve);
                frame.srcdoc = exported;
                document.body.appendChild(frame);
                await loaded;
                const exportedTable = frame.contentDocument.querySelector('table');
                check(exportedTable.dataset.columnWidths === layouts[0].widths.join(','), 'HTML export must retain widths');
                const exportedWrapper = exportedTable.parentElement;
                check(exportedWrapper.scrollWidth > exportedWrapper.clientWidth, 'Wide exported tables must scroll');
                exportedTable.dataset.tableLayout = 'auto';
                frame.contentWindow.dispatchEvent(new Event('resize'));
                frame.style.width = '510px';
                await new Promise(resolve => setTimeout(resolve, 80));
                const exportedWidths = Array.from(exportedTable.querySelectorAll('col')).map(col => parseFloat(col.style.width));
                const expectedWidths = getTableLayoutModule().fitColumnWidths(layouts[0].widths, exportedWrapper.clientWidth);
                check(JSON.stringify(exportedWidths) === JSON.stringify(expectedWidths), 'Exported HTML must adapt with the same proportions and minimum widths');
                frame.remove();
                const bundlePath = ${JSON.stringify(path.join(temporaryRoot, 'saved-table.kangaroo'))};
                const bundleMarkdown = '# 尺寸保存\n\n| 项目 | 状态 | 备注 |\n| --- | --- | --- |\n| 保存列宽 | 完成 | 关闭后重开 |\n\n[资料.rar](attachments/资料.rar "/Volumes/Old/旧笔记.kangaroo/attachments/资料.rar")[资料](attachments/资料 "/Volumes/Old/旧笔记.kangaroo/attachments/资料")';
                ensureBundleStructure(bundlePath);
                fs.writeFileSync(path.join(bundlePath, 'attachments', '资料.rar'), 'attachment fixture');
                fs.mkdirSync(path.join(bundlePath, 'attachments', '资料'));
                writeBundlePackageToPath(bundlePath, bundleMarkdown, createDocumentJsonFromMarkdown(bundleMarkdown), bundlePath);
                check(await openBundleFromExternalPath(bundlePath, { skipConfirm: true }), 'Opening the saved test bundle failed');
                for (const selector of ['.kangaroo-table-column-handle', '.kangaroo-table-width-handle']) {
                    window.editor.selectTableCellFromElement(window.editor.getRootElement().querySelector('td'));
                    await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
                    const boundary = window.editor.getRootElement().querySelector(selector).getBoundingClientRect();
                    const event = { clientX: boundary.left + boundary.width / 2, clientY: boundary.top + 15, button: 0, bubbles: true, cancelable: true };
                    window.editor.getRootElement().querySelector(selector).dispatchEvent(new PointerEvent('pointerdown', event));
                    document.dispatchEvent(new PointerEvent('pointermove', { ...event, clientX: event.clientX + 20 }));
                    document.dispatchEvent(new PointerEvent('pointerup', { ...event, clientX: event.clientX + 20 }));
                    const expected = window.editor.getTableLayouts();
                    check(expected[0].mode === 'fixed', 'Dragging must produce a fixed table layout');
                    check(isDirty, 'A size-only change must mark the document as changed');
                    check(await saveFile({ silent: true }), 'Saving a size-only change failed');
                    const stored = JSON.parse(fs.readFileSync(path.join(bundlePath, 'document.json'), 'utf8'));
                    check(JSON.stringify(getTableLayoutModule().collectTableLayouts(stored)) === JSON.stringify(expected), 'Saving must write the adjusted sizes to document.json');
                    const closedTab = activeTabId;
                    await closeEditorTab(closedTab);
                    check(!getTabById(closedTab), 'The test must close and destroy the document tab');
                    check(await openBundleFromExternalPath(bundlePath, { skipConfirm: true }), 'Reopening the document failed');
                    check(JSON.stringify(window.editor.getTableLayouts()) === JSON.stringify(expected), selector + ': Closing and reopening must retain the saved table sizes');
                    const surface = window.editor.getRootElement().querySelector('.kangaroo-table-surface');
                    check(surface.style.width === expected[0].widths.reduce((sum, width) => sum + width, 0) + 'px', 'Reopening must render the saved fixed table width');
                    check(window.editor.getRootElement().querySelectorAll('[data-kangaroo-attachment]').length === 2, 'Opening JSON must retain normalization of adjacent legacy attachment links');
                }
                window.editor.selectTableCellFromElement(window.editor.getRootElement().querySelector('td'));
                window.editor.runTableLayoutCommand('fit');
                const fittedLayout = window.editor.getTableLayouts();
                check(await saveFile({ silent: true }), 'Saving an automatic layout failed');
                await closeEditorTab(activeTabId);
                check(await openBundleFromExternalPath(bundlePath, { skipConfirm: true }), 'Reopening the automatic layout failed');
                check(JSON.stringify(window.editor.getTableLayouts()) === JSON.stringify(fittedLayout), 'Auto layout must retain saved proportions when reopened');
                check(window.editor.getRootElement().querySelector('.kangaroo-table-surface').style.width === '100%', 'Auto layout must remain responsive after reopening');
                await closeEditorTab(activeTabId);
                const originalConfirm = window.confirm;
                try {
                    for (const importMarkdown of [false, true]) {
                        fs.appendFileSync(path.join(bundlePath, 'text.md'), '\n\n外部编辑 ' + importMarkdown + '\n');
                        let confirmed = false;
                        window.confirm = () => { confirmed = true; return importMarkdown; };
                        check(await openBundleFromExternalPath(bundlePath, { skipConfirm: true }), 'Opening externally edited Markdown failed');
                        check(confirmed, 'External Markdown edits must still ask whether to import');
                        if (importMarkdown) {
                            check(window.editor.editor.state.doc.textContent.includes('外部编辑 true'), 'An explicit Markdown import must use the external content');
                            check(window.editor.getTableLayouts()[0].widths.every(width => width === 96), 'An explicit Markdown import must rebuild its own table layout');
                        } else {
                            check(JSON.stringify(window.editor.getTableLayouts()) === JSON.stringify(fittedLayout), 'Keeping the rich document must retain its table layout');
                            check(!window.editor.editor.state.doc.textContent.includes('外部编辑'), 'Keeping JSON must discard unaccepted external edits');
                        }
                        await closeEditorTab(activeTabId);
                    }
                } finally { window.confirm = originalConfirm; }
                const plainBundlePath = ${JSON.stringify(path.join(temporaryRoot, 'plain-markdown.textbundle'))};
                fs.mkdirSync(plainBundlePath);
                fs.writeFileSync(path.join(plainBundlePath, 'text.md'), '| 标题 | 状态 |\n| --- | --- |\n| 普通 Markdown | 正常 |');
                check(await openBundleFromExternalPath(plainBundlePath, { skipConfirm: true }), 'Bundles containing only Markdown must still open');
                check(window.editor.getTableLayouts()[0].mode === 'auto', 'Plain Markdown tables must use their default automatic layout');
                return { toolbar: true, appHistory: true, resizing: true, sizeMenu: true, preview: true, htmlExport: true, liveSearch: true, saveCloseReopen: true, externalMarkdown: true, legacyAttachments: true };
            })().catch(error => ({ error: error.stack }))`);
            if (integration.error) throw new Error(integration.error);
            console.log('Full application table check passed.', integration);
            if (process.env.KANGAROO_TABLE_LAYOUT_SCREENSHOT) {
                for (const theme of ['light-snow', 'dark-ocean']) {
                    await appWindow.webContents.executeJavaScript(`(() => {
                        tableToolbar.hide();
                        applyTheme(${JSON.stringify(theme)});
                        applyAppLanguage('zh', { persist: false });
                    })()`);
                    await appWindow.webContents.executeJavaScript(`(() => {
                        window.editor.setValue(${JSON.stringify('# 表格尺寸调整\n\n| 项目 | 状态 | 备注 |\n| --- | --- | --- |\n| 调整列宽 | 已完成 | 拖动分隔线 |\n| 整表宽度 | 已完成 | 拖动右侧边框 |\n| 保存尺寸 | 已完成 | 再次打开保持 |')});
                        window.editor.selectTableCellFromElement(window.editor.getRootElement().querySelector('td'));
                        let pos; window.editor.editor.state.doc.descendants((node, offset) => { if (node.type.name === 'table') { pos = offset; return false; } });
                        getTableLayoutModule().setTableLayout(window.editor.editor, pos, [180, 150, 150]);
                        refreshEditorToolbarState();
                    })()`);
                    await new Promise(resolve => setTimeout(resolve, 120));
                    await appWindow.webContents.executeJavaScript(`(() => {
                        const handle = window.editor.getRootElement().querySelector('.kangaroo-table-width-handle');
                        const rect = handle.getBoundingClientRect();
                        const event = {clientX: rect.left + 5, clientY: rect.top + 45, button: 0, bubbles: true, cancelable: true};
                        handle.dispatchEvent(new PointerEvent('pointerdown', event));
                        document.dispatchEvent(new PointerEvent('pointermove', {...event, clientX: event.clientX + 20}));
                    })()`);
                    await new Promise(resolve => setTimeout(resolve, 80));
                    fs.writeFileSync(`${process.env.KANGAROO_TABLE_LAYOUT_SCREENSHOT}-${theme}-drag.png`, (await appWindow.capturePage()).toPNG());
                    await appWindow.webContents.executeJavaScript(`(() => {
                        document.dispatchEvent(new KeyboardEvent('keydown', {key: 'Escape', bubbles: true, cancelable: true}));
                        document.getElementById('table-toolbar-button').click();
                        document.getElementById('table-layout-toggle').click();
                    })()`);
                    await new Promise(resolve => setTimeout(resolve, 100));
                    fs.writeFileSync(`${process.env.KANGAROO_TABLE_LAYOUT_SCREENSHOT}-${theme}.png`, (await appWindow.capturePage()).toPNG());
                }
            }
            if (process.env.KANGAROO_TABLE_PICKER_SCREENSHOT) {
                for (const theme of ['light-snow', 'dark-ocean']) {
                    const bounds = await appWindow.webContents.executeJavaScript(`(() => {
                        tableToolbar.hide();
                        applyTheme(${JSON.stringify(theme)});
                        applyAppLanguage('zh', { persist: false });
                        window.editor.editor.commands.setTextSelection(1);
                        refreshEditorToolbarState();
                        document.getElementById('table-toolbar-button').click();
                        document.querySelector('.table-grid-cell[data-row="5"][data-column="7"]').dispatchEvent(new MouseEvent('mouseenter'));
                        const rect = document.getElementById('table-toolbar-panel').getBoundingClientRect();
                        return {x: Math.max(0, Math.floor(rect.left) - 10), y: Math.max(0, Math.floor(rect.top) - 10), width: Math.ceil(rect.width) + 20, height: Math.ceil(rect.height) + 20};
                    })()`);
                    await new Promise(resolve => setTimeout(resolve, 200));
                    fs.writeFileSync(`${process.env.KANGAROO_TABLE_PICKER_SCREENSHOT}-${theme}.png`, (await appWindow.capturePage(bounds)).toPNG());
                }
            }
        } finally {
            if (appWindow && !appWindow.isDestroyed()) appWindow.destroy();
            BrowserWindow.prototype.show = originalShow;
            BrowserWindow.prototype.focus = originalFocus;
        }
    } finally {
        if (window && !window.isDestroyed()) window.destroy();
        // Chromium may retain profile handles until process exit on Windows.
        if (process.platform !== 'win32') fs.rmSync(temporaryRoot, { recursive: true, force: true });
    }
}).then(() => app.exit(0)).catch(error => {
    console.error(error);
    // Chromium may retain profile handles until process exit on Windows.
    if (process.platform !== 'win32') fs.rmSync(temporaryRoot, { recursive: true, force: true });
    app.exit(1);
});
