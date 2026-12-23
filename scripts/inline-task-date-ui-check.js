const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
if (!process.versions.electron) {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename], { env, stdio: 'inherit', timeout: 60000 });
    if (result.error) console.error(result.error);
    process.exit(result.status == null ? 1 : result.status);
}
const { app, BrowserWindow } = require('electron');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-inline-date-'));
app.setPath('userData', path.join(temp, 'user-data'));
app.setAppPath(root);
app.whenReady().then(async () => {
    BrowserWindow.prototype.show = () => {};
    BrowserWindow.prototype.focus = () => {};
    try {
        const ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Application did not load')), 15000);
            app.once('browser-window-created', (_, win) => {
                const load = win.loadFile.bind(win);
                win.loadFile = () => load(path.join(root, 'index.html'));
                win.webContents.once('did-finish-load', () => { clearTimeout(timer); resolve(win); });
            });
        });
        require('../main');
        const win = await ready;
        await win.webContents.executeJavaScript(`(async () => {
            const assert = nodeRequire('assert/strict');
            const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
            await waitForEditorReady();
            // The welcome view keeps the editor mounted but hides its layout.
            await createEmptyTab();
            assert.ok(window.editor.getRootElement().checkVisibility(), 'A visible editor is required for line measurements');
            window.editor.setValue('- [ ] 项目方案', { emitChange: true });
            const tiptap = window.editor.editor;
            tiptap.setEditable(true);
            let end;
            tiptap.state.doc.descendants((node, pos) => { if (node.type.name === 'paragraph' && end == null) end = pos + 1 + node.content.size; });
            tiptap.commands.setTextSelection(end);
            const view = tiptap.view;
            const handled = view.someProp('handleTextInput', fn => fn(view, end, end, '@'));
            assert.equal(handled, true);
            assert.ok(document.querySelector('.inline-task-calendar'));
            const assertCalendarFits = () => {
                const popup = document.querySelector('.inline-task-calendar');
                const bounds = popup.getBoundingClientRect();
                for (const cell of popup.querySelectorAll('.inline-task-calendar-grid > *')) {
                    const rect = cell.getBoundingClientRect();
                    assert.ok(rect.left >= bounds.left && rect.right <= bounds.right, 'Calendar cells stay inside the popup');
                }
                assert.equal(popup.querySelectorAll('.inline-task-calendar-grid > span').length >= 7, true);
                assert.ok(bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight);
            };
            assertCalendarFits();
            const initialMonth = document.activeElement.dataset.date.slice(0, 7);
            document.querySelector('.inline-task-calendar-header .month-nav:last-child').click();
            assertCalendarFits();
            const nextDate = document.activeElement.dataset.date;
            assert.notEqual(nextDate.slice(0, 7), initialMonth);
            document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowLeft', bubbles: true }));
            assert.equal(document.activeElement.dataset.date, calendarModel.addCalendarDays(nextDate, -1));
            document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowRight', bubbles: true }));
            document.activeElement.dispatchEvent(new KeyboardEvent('keydown', { key: 'PageUp', bubbles: true }));
            assert.equal(document.activeElement.dataset.date.slice(0, 7), initialMonth);
            document.querySelector('.inline-task-calendar-shortcuts button').click();
            await wait(300);
            let task = window.editor.getTodoItems()[0];
            assert.equal(task.text, '项目方案');
            assert.equal(task.calendar.startDate, getDateKey(new Date()));
            assert.equal(task.calendar.allDay, true);
            const badge = document.querySelector('.inline-task-date:not([hidden])');
            assert.ok(badge && badge.textContent.includes(task.calendar.startDate));
            assert.equal(badge.parentElement.tagName, 'P', 'The date is inline in the task paragraph');
            const range = document.createRange();
            range.selectNodeContents(badge.parentElement);
            range.setEndBefore(badge);
            const textRects = Array.from(range.getClientRects()).filter(rect => rect.width > 0);
            assert.ok(textRects.length, 'The task text must be laid out before the date');
            const textEnd = textRects[textRects.length - 1];
            const badgeRect = badge.getBoundingClientRect();
            assert.ok(badgeRect.left - textEnd.right >= 0 && badgeRect.left - textEnd.right < 20, 'The date sits directly after the task text');
            assert.ok(Math.abs(badgeRect.top - textEnd.top) < textEnd.height, 'The date shares the same line as short task text');
            badge.click();
            assertCalendarFits();
            assert.ok(document.querySelector('.inline-task-calendar'), JSON.stringify({task, editable:tiptap.isEditable, current:window.editor.editor === tiptap, html:badge.outerHTML}));
            document.querySelector('.inline-task-calendar-shortcuts button:last-child').click();
            await wait(300);
            task = window.editor.getTodoItems()[0];
            assert.equal(task.calendar, null);
            assert.equal(document.querySelector('.inline-task-date'), null);
            tiptap.commands.setTextSelection(end);
            view.someProp('handleTextInput', fn => fn(view, end, end, '@'));
            document.querySelector('.inline-task-calendar').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
            assert.ok(window.editor.getTodoItems()[0].text.endsWith('@'));
            workspaceRootPath = ${JSON.stringify(path.join(temp, 'workspace'))};
            fs.mkdirSync(workspaceRootPath, { recursive: true });
            workspaceTodoWorkerDisabled = true;
            const note = path.join(workspaceRootPath, '正文测试.kangaroo');
            ensureBundleStructure(note);
            writeBundlePackageToPath(note, buildDefaultBundleContent('正文测试'), null, null, { title: '正文测试' });
            assert.ok(await appendTodoToBundlePath(note, '同步测试'));
            assert.ok(await openBundleFromExternalPath(note, { skipConfirm: true }));
            const current = window.editor.editor;
            let pos;
            current.state.doc.descendants((node, offset) => {
                if (node.type.name === 'paragraph' && node.textContent === '同步测试') pos = offset + 1 + node.content.size;
            });
            assert.ok(pos);
            current.commands.setTextSelection(pos);
            assert.equal(current.view.someProp('handleTextInput', fn => fn(current.view, pos, pos, '@')), true);
            document.querySelector('.inline-task-calendar-shortcuts button:nth-child(2)').click();
            for (let i = 0; i < 100 && !window.editor.getTodoItems().find(item => item.text === '同步测试')?.calendar; i++) await wait(30);
            const saved = getTodoItemsFromDocumentJson(getDocumentJsonForBundlePath(note)).find(item => item.text === '同步测试');
            const tomorrow = calendarModel.addCalendarDays(getDateKey(new Date()), 1);
            assert.equal(saved.calendar.startDate, tomorrow);
            assert.ok(getWorkspaceTodoEntries().some(item => item.text === '同步测试' && item.calendar?.startDate === tomorrow));
            assert.ok(document.querySelector('.inline-task-date:not([hidden])').textContent.includes(tomorrow));
            current.commands.insertContentAt(pos, '补充文字'.repeat(80));
            const wrappedBadge = document.querySelector('.inline-task-date');
            assert.ok(wrappedBadge && wrappedBadge.parentElement.tagName === 'P');
            const wrappedRange = document.createRange();
            wrappedRange.selectNodeContents(wrappedBadge.parentElement);
            wrappedRange.setEndBefore(wrappedBadge);
            const lineRects = Array.from(wrappedRange.getClientRects()).filter(rect => rect.width > 0);
            assert.ok(lineRects.length > 1, 'Long task text wraps');
            const lastLine = lineRects[lineRects.length - 1];
            const wrappedRect = wrappedBadge.getBoundingClientRect();
            assert.ok(wrappedRect.top >= lastLine.top - 2 && wrappedRect.top <= lastLine.bottom + 5, 'The date follows the end of the wrapped text');
            wrappedBadge.click();
            assertCalendarFits();


        })()`);
        console.log('Inline task date UI check passed.');
        app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
