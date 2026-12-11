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
            return 'Input validation UI check passed.';
        })().catch(error => ({ error: error.stack }))`);
        if (result.error) throw new Error(result.error);
        console.log(result);
    } finally {
        if (window && !window.isDestroyed()) window.destroy();
        fs.rmSync(temp, { recursive: true, force: true });
    }
}).then(() => app.exit(0)).catch(error => { console.error(error); fs.rmSync(temp, { recursive: true, force: true }); app.exit(1); });
