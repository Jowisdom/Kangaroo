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
const { app, BrowserWindow, ipcMain, dialog } = require('electron');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-input-check-'));
app.setPath('userData', path.join(temp, 'user-data'));
app.whenReady().then(async () => {
    let window, selections = [], calls = [], warnings = [];
    BrowserWindow.prototype.show = () => {};
    BrowserWindow.prototype.focus = () => {};
    dialog.showOpenDialog = async options => { calls.push(options.title); if (!selections.length) throw new Error('Unexpected dialog'); return selections.shift(); };
    dialog.showMessageBox = async options => { warnings.push(options); return { response: 0 }; };
    try {
        const ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Application did not load')), 10000);
            app.once('browser-window-created', (_, created) => {
                window = created;
                const loadFile = created.loadFile.bind(created);
                created.loadFile = () => loadFile(path.join(root, 'index.html'));
                created.webContents.once('did-finish-load', () => { clearTimeout(timer); resolve(); });
            });
        });
        require('../main'); await ready;
        ipcMain.handle('test:selections', (_, next) => { selections = next; calls = []; });
        ipcMain.handle('test:dialogCount', () => calls.length);
        ipcMain.handle('test:worker', async (_, rootPath, bundlePath) => {
            const { Worker } = require('worker_threads');
            const worker = new Worker(path.join(root, 'workspace-todo-worker.js'));
            let id = 0;
            const send = (type, payload) => new Promise((resolve, reject) => {
                const requestId = String(++id);
                const listener = message => {
                    if (message.requestId !== requestId) return;
                    worker.off('message', listener);
                    if (message.ok) resolve(message.result); else reject(new Error(message.error));
                };
                worker.on('message', listener); worker.postMessage({ requestId, type, payload });
            });
            try {
                await send('indexBundles', { rootPath, bundlePaths: [bundlePath], skipUnchanged: true });
                return await send('readTodos', { rootPath });
            } finally { await worker.terminate(); }
        });
        app.emit('will-finish-launching');
        ipcMain.handle('test:openFileEvent', async (_, target) => {
            warnings = []; let prevented = false;
            app.emit('open-file', { preventDefault: () => { prevented = true; } }, target);
            await new Promise(resolve => setImmediate(resolve)); return { prevented, warnings };
        });
        const result = await window.webContents.executeJavaScript(String.raw`(async () => {
            const assert = nodeRequire('assert/strict');
            const testRoot = ${JSON.stringify(temp)};
            const inspect = nodeRequire(${JSON.stringify(path.join(root, 'bundle-input-validation.js'))}).inspectBundleInput;
            const dir = name => { const p = path.join(testRoot, name); fs.mkdirSync(p, { recursive: true }); return p; };
            const empty = dir('empty'), ordinary = dir('ordinary'), textBundle = dir('valid.textbundle');
            const extensionless = dir('extensionless'), kangaroo = dir('valid.kangaroo'), corrupt = dir('corrupt.kangaroo');
            const incomplete = dir('incomplete.textbundle'), markdown = dir('markdown-source'), packageOnly = dir('package-only'), destination = dir('target');
            const unsupported = path.join(testRoot, 'document.pdf'); fs.writeFileSync(unsupported, 'not a bundle');
            fs.writeFileSync(path.join(ordinary, 'text.md'), 'ordinary');
            for (const p of [textBundle, extensionless]) {
                fs.writeFileSync(path.join(p, 'text.md'), '# TextBundle');
                fs.writeFileSync(path.join(p, 'info.json'), JSON.stringify({ version: 2, type: 'net.daringfireball.markdown' }));
            }
            fs.writeFileSync(path.join(kangaroo, 'text.md'), '# Kangaroo');
            fs.writeFileSync(path.join(corrupt, 'text.md'), '# Keep original');
            fs.writeFileSync(path.join(corrupt, 'document.json'), '{invalid');
            fs.mkdirSync(path.join(markdown, 'nested')); fs.writeFileSync(path.join(markdown, 'nested', 'note.md'), '# Markdown');
            fs.mkdirSync(path.join(packageOnly, 'nested.textbundle')); fs.writeFileSync(path.join(packageOnly, 'nested.textbundle', 'text.md'), '# Not standalone');
            assert.ok(inspect(textBundle, { textBundleOnly: true }).ok); assert.ok(inspect(extensionless, { textBundleOnly: true }).ok);
            assert.ok(inspect(kangaroo).ok); assert.equal(inspect(kangaroo, { textBundleOnly: true }).ok, false);
            assert.equal(inspect(ordinary).ok, false); assert.equal(inspect(corrupt).reason, 'corrupt-document');
            assert.equal(inspect(incomplete).reason, 'missing-markdown');
            const selected = (...filePaths) => ({ canceled: false, filePaths }), canceled = { canceled: true, filePaths: [] };
            let alerts = []; window.alert = message => alerts.push(String(message));
            await ipcRenderer.invoke('settings:setLanguage', 'zh'); applyAppLanguage('zh'); ensureEditorInitialized();
            for (let i = 0; i < 200 && !isEditorReady; i++) await new Promise(resolve => setTimeout(resolve, 25));
            assert.ok(isEditorReady); workspaceRootPath = null;
            async function action(name, choices) {
                alerts = []; await ipcRenderer.invoke('test:selections', choices); await handleAppMenuAction(name);
                return { alerts, count: await ipcRenderer.invoke('test:dialogCount') };
            }
            for (const p of [unsupported, empty]) {
                const state = await action('open', [selected(p)]);
                assert.equal(state.count, 1); assert.ok(state.alerts[0].includes('请选择有效的 Kangaroo 或 TextBundle'));
            }
            const ordinaryState = await action('open', [selected(ordinary)]);
            assert.deepEqual(ordinaryState.alerts, []);
            assert.equal(window.currentPath, path.join(ordinary, 'text.md'), 'A folder with one Markdown file opens that file');
            let state = await action('open', [selected(corrupt)]); assert.ok(state.alerts[0].includes('损坏'));
            assert.equal(fs.readFileSync(path.join(corrupt, 'document.json'), 'utf8'), '{invalid');
            state = await action('open', [selected(incomplete)]); assert.ok(state.alerts[0].includes('缺少 text.md'));
            state = await action('open', [canceled]); assert.deepEqual(state.alerts, []);
            for (const p of [empty, ordinary, kangaroo, unsupported]) {
                state = await action('importTextBundleFolder', [selected(p)]);
                assert.equal(state.count, 1); assert.ok(state.alerts[0].includes('未导入任何文件')); assert.ok(state.alerts[0].includes(path.basename(p)));
            }
            state = await action('importTextBundleFolder', [selected(textBundle, empty)]);
            assert.equal(state.count, 1); assert.ok(state.alerts[0].includes('未导入任何文件')); assert.deepEqual(fs.readdirSync(destination), []);
            state = await action('importTextBundleFolder', [canceled]); assert.deepEqual(state.alerts, []);
            state = await action('importTextBundleFolder', [selected(textBundle), canceled]); assert.deepEqual(state.alerts, []);
            for (const p of [empty, packageOnly]) {
                state = await action('importMarkdownFolder', [selected(p)]);
                assert.equal(state.count, 1); assert.ok(state.alerts[0].includes('没有找到 Markdown 文件'));
            }
            state = await action('importMarkdownFolder', [selected(textBundle)]); assert.ok(state.alerts[0].includes('包含 Markdown 文件的文件夹'));
            state = await action('importMarkdownFolder', [canceled]); assert.deepEqual(state.alerts, []);
            state = await action('importMarkdownFolder', [selected(markdown), canceled]); assert.deepEqual(state.alerts, []);
            state = await action('importMarkdownFolder', [selected(markdown), selected(destination)]);
            assert.ok(state.alerts.some(message => message.includes('导入完成')));
            assert.ok(fs.existsSync(path.join(destination, 'nested', 'note.kangaroo', 'document.json')));
            assert.equal(fs.readFileSync(path.join(markdown, 'nested', 'note.md'), 'utf8'), '# Markdown');
            const openFile = await ipcRenderer.invoke('test:openFileEvent', unsupported);
            assert.ok(openFile.prevented); assert.equal(openFile.warnings.length, 1); assert.ok(openFile.warnings[0].message.includes('无法打开该文件'));
            const taskDoc = { type: 'doc', content: [{ type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: false, id: 'colored-task' }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '明天提交报告' }] }] }] }] };
            window.editor.editor.commands.setContent(taskDoc);
            const pos = (() => { let p; window.editor.editor.state.doc.descendants((node, at) => { if (node.isText && p == null) p = at; }); return p; })();
            window.editor.editor.commands.setTextSelection({ from: pos + 2, to: pos + 4 });
            document.querySelector('#text-color-toolbar-button').click();
            assert.ok(document.querySelector('#text-color-panel').classList.contains('show'));
            await new Promise(requestAnimationFrame);
            const panel = document.querySelector('#text-color-panel');
            const bounds = panel.getBoundingClientRect();
            assert.ok(bounds.left >= 0 && bounds.right <= innerWidth && bounds.top >= 0 && bounds.bottom <= innerHeight);
            for (const option of panel.querySelectorAll('.text-color-option')) {
                const outer = option.getBoundingClientRect(), inner = option.querySelector('.text-color-swatch').getBoundingClientRect();
                assert.ok(Math.abs((outer.left + outer.right) / 2 - (inner.left + inner.right) / 2) < 1, 'Swatch must be centered horizontally');
                assert.ok(Math.abs((outer.top + outer.bottom) / 2 - (inner.top + inner.bottom) / 2) < 1, 'Swatch must be centered vertically');
                assert.ok(inner.left >= outer.left && inner.right <= outer.right && inner.top >= outer.top && inner.bottom <= outer.bottom);
            }
            document.querySelector('#text-color-panel [data-color="#d94949"]').click();
            let doc = window.editor.getDocumentJson();
            assert.ok(await undoActiveTabState(), 'Color changes must be undoable');
            assert.ok(!JSON.stringify(window.editor.getDocumentJson()).includes('#d94949'));
            assert.ok(await redoActiveTabState(), 'Color changes must be redoable');
            assert.ok(JSON.stringify(window.editor.getDocumentJson()).includes('#d94949'));
            doc = window.editor.getDocumentJson();
            const item = getTodoItemsFromDocumentJson(doc)[0];
            assert.deepEqual(item.textSegments.map(p => [p.text, p.color]), [['明天', ''], ['提交', '#d94949'], ['报告', '']]);
            const live = window.editor.getTodoItems()[0];
            assert.deepEqual(live.textSegments, item.textSegments);
            const element = createTodoItemElement({ ...item, bundlePath: path.join(testRoot, 'note.kangaroo') });
            assert.equal(element.querySelector('.todo-item-meta').textContent, '明天提交报告');
            assert.equal(element.querySelectorAll('.todo-item-meta span')[1].style.color, 'rgb(217, 73, 73)');
            const stored = path.join(testRoot, 'color-workspace', 'saved.kangaroo');
            fs.mkdirSync(stored, { recursive: true });
            writeBundlePackageToPath(stored, window.editor.getValue(), doc, null, { title: 'saved' });
            const reopened = await readBundleContentForOpenAsync(stored);
            assert.deepEqual(getTodoItemsFromDocumentJson(reopened.documentJson)[0].textSegments, item.textSegments);
            const workerResult = await ipcRenderer.invoke('test:worker', path.dirname(stored), stored);
            assert.equal(workerResult.todos.length, 1);
            assert.deepEqual(workerResult.todos[0].textSegments, item.textSegments);
            const Database = nodeRequire('better-sqlite3');
            const legacyDb = new Database(path.join(path.dirname(stored), '.kangaroo-todos.sqlite'));
            legacyDb.exec('ALTER TABLE todo_items DROP COLUMN text_segments'); legacyDb.close();
            const migrated = await ipcRenderer.invoke('test:worker', path.dirname(stored), stored);
            assert.deepEqual(migrated.todos[0].textSegments, item.textSegments, 'Old indexes must rebuild colors');
            assert.equal(replaceBundleTodoRows(stored, [item], 'signature', path.dirname(stored)), true);
            const rows = readWorkspaceTodoRowsFromDatabase(path.dirname(stored));
            assert.deepEqual(rows[0].textSegments, item.textSegments);
            assert.deepEqual(buildDocumentJsonIndexFields(doc, stored).todos[0].textSegments, item.textSegments);
            const md = window.editor.getValue();
            assert.ok(md.includes('<span style="color: #d94949">提交</span>'), md);
            const html = sanitizeRenderedHtml(getMarkdownRenderer().render(md));
            assert.ok(html.includes('color:'), html);
            const edited = setTodoTextInDocumentJson(doc, item, '明天提交报告吧');
            assert.deepEqual(getTodoItemsFromDocumentJson(edited)[0].textSegments.map(p => [p.text, p.color]), [['明天', ''], ['提交', '#d94949'], ['报告', ''], ['吧', '']]);
            window.editor.editor.commands.setContent(md, { contentType: 'markdown' });
            assert.ok(JSON.stringify(window.editor.getDocumentJson()).includes('#d94949'), JSON.stringify(window.editor.getDocumentJson()));
            window.editor.editor.commands.setTextSelection({ from: pos + 4, to: pos + 6 });
            window.editor.setTextColor('#2477c5');
            const multiDoc = window.editor.getDocumentJson();
            const multiItem = getTodoItemsFromDocumentJson(multiDoc)[0];
            assert.deepEqual(multiItem.textSegments.map(p => [p.text, p.color]), [['明天', ''], ['提交', '#d94949'], ['报告', '#2477c5']]);
            const multiMarkdown = window.editor.getValue();
            assert.ok(multiMarkdown.includes('#d94949') && multiMarkdown.includes('#2477c5'), multiMarkdown);
            window.editor.editor.commands.setContent(multiMarkdown, { contentType: 'markdown' });
            assert.deepEqual(getTodoItemsFromDocumentJson(window.editor.getDocumentJson())[0].textSegments, multiItem.textSegments);
            window.editor.editor.commands.setTextSelection({ from: pos + 2, to: pos + 4 });
            window.editor.setTextColor('');
            assert.equal(getTodoItemsFromDocumentJson(window.editor.getDocumentJson())[0].textSegments[1].color, '#2477c5');
            const persisted = JSON.parse(fs.readFileSync(path.join(stored, 'document.json'), 'utf8'));
            window.editor.setDocumentJson(persisted);
            assert.deepEqual(window.editor.getTodoItems()[0].textSegments, item.textSegments);
            window.editor.editor.commands.setTextSelection(pos + 6);
            window.editor.setTextColor('#7954b3');
            window.editor.editor.commands.insertContent('！');
            assert.equal(getTodoItemsFromDocumentJson(window.editor.getDocumentJson())[0].textSegments.at(-1).color, '#7954b3');
            const { SimpleTiptapKangarooEditor } = nodeRequire(${JSON.stringify(path.join(root, 'wysiwyg-editor.js'))});
            const host = document.createElement('div'); document.body.appendChild(host);
            const simple = new SimpleTiptapKangarooEditor(host, '测试文字');
            simple.editor.commands.setTextSelection({ from: 1, to: 3 });
            assert.ok(simple.setTextColor('#32865b'));
            assert.ok(JSON.stringify(simple.getDocumentJson()).includes('#32865b'));
            assert.ok(simple.getValue().includes('#32865b'));
            simple.editor.commands.setTextSelection({ from: 1, to: 3 });
            assert.ok(simple.setTextHighlight('#e9bb32'));
            assert.ok(simple.getValue().includes('data-kangaroo-highlight'));
            simple.editor.commands.setContent(simple.getValue(), { contentType: 'markdown' });
            simple.editor.state.doc.check();
            assert.ok(JSON.stringify(simple.getDocumentJson()).includes('textHighlight'));
            simple.destroy(); host.remove();
            window.editor.setDocumentJson(persisted);
            window.editor.editor.commands.setTextSelection({ from: pos + 2, to: pos + 4 });
            document.querySelector('#text-color-toolbar-button').click();
            document.querySelector('#text-highlight-toolbar-button').click();
            assert.ok(!document.querySelector('#text-color-panel').classList.contains('show'));
            assert.ok(document.querySelector('#text-highlight-panel').classList.contains('show'));
            await new Promise(requestAnimationFrame);
            for (const option of document.querySelectorAll('#text-highlight-panel .text-color-option')) {
                const outer = option.getBoundingClientRect(), inner = option.querySelector('.text-color-swatch').getBoundingClientRect();
                assert.ok(Math.abs((outer.left + outer.right) / 2 - (inner.left + inner.right) / 2) < 1);
                assert.ok(Math.abs((outer.top + outer.bottom) / 2 - (inner.top + inner.bottom) / 2) < 1);
            }
            document.querySelector('#text-highlight-panel [data-color="#e9bb32"]').click();
            const highlightDoc = window.editor.getDocumentJson();
            let highlightTodo = getTodoItemsFromDocumentJson(highlightDoc)[0];
            assert.equal(highlightTodo.textSegments[1].color, '#d94949');
            assert.equal(highlightTodo.textSegments[1].highlight, '#e9bb32');
            assert.deepEqual(window.editor.getTodoItems()[0].textSegments, highlightTodo.textSegments);
            const highlightedElement = createTodoItemElement(highlightTodo);
            assert.ok(highlightedElement.querySelectorAll('.todo-item-meta span')[1].style.backgroundColor.includes('0.32'));
            const highlightedMarkdown = window.editor.getValue();
            assert.ok(highlightedMarkdown.includes('data-kangaroo-highlight'), highlightedMarkdown);
            assert.ok(sanitizeRenderedHtml(getMarkdownRenderer().render(highlightedMarkdown)).includes('background-color'));
            const editedHighlight = setTodoTextInDocumentJson(highlightDoc, highlightTodo, '明天提交报告吧');
            assert.equal(getTodoItemsFromDocumentJson(editedHighlight)[0].textSegments[1].highlight, '#e9bb32');
            assert.ok(await undoActiveTabState());
            assert.ok(!JSON.stringify(window.editor.getDocumentJson()).includes('textHighlight'));
            assert.ok(await redoActiveTabState());
            assert.ok(JSON.stringify(window.editor.getDocumentJson()).includes('textHighlight'));
            window.editor.editor.commands.setContent(highlightedMarkdown, { contentType: 'markdown' });
            assert.deepEqual(getTodoItemsFromDocumentJson(window.editor.getDocumentJson())[0].textSegments, highlightTodo.textSegments);
            window.editor.editor.state.doc.check();
            writeBundlePackageToPath(stored, highlightedMarkdown, highlightDoc, null, { title: 'saved' });
            const reopenedHighlight = await readBundleContentForOpenAsync(stored);
            assert.deepEqual(getTodoItemsFromDocumentJson(reopenedHighlight.documentJson)[0].textSegments, highlightTodo.textSegments);
            const highlightedIndex = await ipcRenderer.invoke('test:worker', path.dirname(stored), stored);
            assert.deepEqual(highlightedIndex.todos[0].textSegments, highlightTodo.textSegments);
            assert.equal(replaceBundleTodoRows(stored, [highlightTodo], 'highlight', path.dirname(stored)), true);
            assert.deepEqual(readWorkspaceTodoRowsFromDatabase(path.dirname(stored))[0].textSegments, highlightTodo.textSegments);
            window.editor.editor.commands.setTextSelection({ from: pos + 2, to: pos + 4 });
            document.querySelector('#text-highlight-toolbar-button').click();
            document.querySelector('#text-highlight-panel [data-color=""]').click();
            highlightTodo = getTodoItemsFromDocumentJson(window.editor.getDocumentJson())[0];
            assert.equal(highlightTodo.textSegments[1].color, '#d94949');
            assert.equal(highlightTodo.textSegments[1].highlight, undefined);
            window.editor.editor.commands.setTextSelection(pos + 6);
            document.querySelector('#text-highlight-toolbar-button').click();
            document.querySelector('#text-highlight-panel [data-color="#50a4dc"]').click();
            window.editor.editor.commands.insertContent('！');
            assert.equal(getTodoItemsFromDocumentJson(window.editor.getDocumentJson())[0].textSegments.at(-1).highlight, '#50a4dc');
            return 'Text color and highlight UI check passed.';
        })().catch(error => ({ error: error.stack }))`);
        if (result.error) throw new Error(result.error);
        console.log(result);
    } finally {
        if (window && !window.isDestroyed()) window.destroy();
        fs.rmSync(temp, { recursive: true, force: true });
    }
}).then(() => app.exit(0)).catch(error => { console.error(error); fs.rmSync(temp, { recursive: true, force: true }); app.exit(1); });
