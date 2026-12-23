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
    let window, selections = [], calls = [], warnings = [], saveSelection = null;
    BrowserWindow.prototype.show = () => {};
    BrowserWindow.prototype.focus = () => {};
    dialog.showOpenDialog = async options => { calls.push(options.title); if (!selections.length) throw new Error('Unexpected dialog'); return selections.shift(); };
    dialog.showSaveDialog = async () => saveSelection || { canceled: true };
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
        ipcMain.handle('test:saveSelection', (_, value) => { saveSelection = value; });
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
            const opened = await action('open', [selected(ordinary)]);
            assert.equal(opened.count, 1);
            assert.deepEqual(opened.alerts, []);
            assert.equal(window.currentPath, path.join(ordinary, 'text.md'), 'A folder with one Markdown file opens that file');
            assert.equal(fs.readFileSync(window.currentPath, 'utf8'), 'ordinary');
            await closeEditorTab(activeTabId);
            const ambiguous = dir('several-notes');
            for (const name of ['a.md', 'b.markdown']) fs.writeFileSync(path.join(ambiguous, name), name);
            for (const p of [unsupported, empty, ambiguous]) {
                const state = await action('open', [selected(p)]);
                assert.equal(state.count, 1); assert.ok(state.alerts[0].includes('请选择有效的 Kangaroo 或 TextBundle'));
            }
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
            const output = path.join(testRoot, 'export-output.pdf');
            const original = path.join(destination, 'nested', 'note.kangaroo');
            const images = path.join(original, 'attachments', 'images'); fs.mkdirSync(images, { recursive: true });
            fs.writeFileSync(path.join(images, 'picture.png'), Buffer.concat([Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/aWkAAAAASUVORK5CYII=', 'base64'), nodeRequire('crypto').randomBytes(1600000)]));
            const markdownText = '# PDF-EXPORT-TITLE\n\nFirst paragraph with **bold**.\n\n- [ ] TODO-CONTENT\n\n![image](attachments/images/picture.png)\n\n| Column-A | Column-B |\n| --- | --- |\n| Alpha | Beta |\n\nEquation: $x^2$\n\n' + Array.from({ length: 150 }, (_, i) => 'PDF-ROW-' + i + ' Long paragraph content.').join('\n\n');
            const headingTasks = [
                '- [ ] # FIRST-TASK',
                '- [x] ## <span style="color: #d94949"><mark data-kangaroo-highlight="#e9bb32" style="background-color: rgba(233, 187, 50, 0.32); color: inherit">COLORED-TASK</mark></span>',
                '- [ ] ### THIRD-TASK', '- [ ] #### FOURTH-TASK', '- [ ] ##### FIFTH-TASK', '- [ ] ###### SIXTH-TASK',
                '- [ ] plain task', '  - nested ordinary item'
            ].join('\n');
            const beforeText = getMarkdownRenderer().render(headingTasks);
            const exports = ['html', 'pdf'].map(format => buildSingleFileHtmlExport(headingTasks, { format, title: 'Headings' }));
            for (const markup of exports) {
                const template = document.createElement('template'); template.innerHTML = markup;
                const headingItems = [...template.content.querySelectorAll('.task-list-item[data-heading-level]')];
                assert.equal(headingItems.length, 6);
                for (let i = 0; i < 6; i++) {
                    assert.equal(headingItems[i].dataset.headingLevel, String(i + 1));
                    assert.equal(headingItems[i].querySelector('[role="heading"]').getAttribute('aria-level'), String(i + 1));
                    assert.ok(!headingItems[i].querySelector('[role="heading"]').textContent.startsWith('#'));
                    assert.ok(headingItems[i].querySelector('input[type="checkbox"]'));
                }
                assert.equal(headingItems[1].querySelector('input').checked, true);
                assert.ok(headingItems[1].classList.contains('task-list-checked'));
                assert.ok(headingItems[1].querySelector('[style*="color: #d94949"]'));
                assert.ok(headingItems[1].querySelector('mark[data-kangaroo-highlight]'));
                assert.equal(template.content.querySelectorAll('.task-list-item:not([data-heading-level])').length, 1);
                assert.equal(template.content.querySelectorAll('li:not(.task-list-item)').length, 1, 'Ordinary nested list remains ordinary');
            }
            assert.equal(getMarkdownRenderer().render(headingTasks), beforeText, 'Export must not alter the preview');
            window.editor.setValue(markdownText + '\n\n' + headingTasks);
            let coloredPos = null;
            window.editor.editor.state.doc.descendants((node, at) => { if (node.isText && node.text.includes('COLORED-TASK')) coloredPos = at; });
            assert.notEqual(coloredPos, null);
            window.editor.editor.commands.setTextSelection({ from: coloredPos, to: coloredPos + 'COLORED-TASK'.length });
            window.editor.setTextColor('#d94949');
            window.editor.setTextHighlight('#e9bb32');
            assert.ok(window.editor.getValue().includes('#d94949') && window.editor.getValue().includes('data-kangaroo-highlight'));

            const html = buildSingleFileHtmlExport(window.editor.getValue(), { format: 'pdf', title: 'Test', bundlePath: original, documentJson: window.editor.getDocumentJson() });
            assert.ok(html.length > 2000000, 'Large embedded images must work');
            assert.ok(html.includes('@page { size: A4'));
            assert.ok(html.includes('data:image/png;base64,'), 'Local images must be embedded');
            assert.ok(html.includes('data:font/woff2;base64,'), 'Math fonts must be embedded');
            assert.ok(!html.includes('由 Kangaroo 导出为单个 HTML 文件'));
            await ipcRenderer.invoke('test:saveSelection', { canceled: true });
            assert.equal(await handleExportPdf(), false); assert.equal(fs.existsSync(output), false);
            await ipcRenderer.invoke('test:saveSelection', { canceled: false, filePath: output });
            assert.equal(await handleExportPdf(), true, alerts.join('\n'));
            assert.equal(fs.readFileSync(output).subarray(0, 5).toString(), '%PDF-');
            if (processRef.env.KANGAROO_PDF_TEST_COPY) fs.copyFileSync(output, processRef.env.KANGAROO_PDF_TEST_COPY);
            const cp = nodeRequire('child_process');
            const bundled = path.join(os.homedir(), '.cache', 'codex-runtimes', 'codex-primary-runtime', 'dependencies', 'native', 'poppler', 'poppler', 'bin') + path.sep;
            const bin = fs.existsSync(path.join(bundled, 'pdfinfo')) ? bundled : '';
            let info;
            try { info = cp.execFileSync(bin + 'pdfinfo', [output], { encoding: 'utf8' }); }
            catch (error) { if (error.code !== 'ENOENT') throw error; }
            if (info) {

            assert.ok(Number(info.match(/Pages:\s+(\d+)/)?.[1]) > 1, info);
            assert.ok(info.includes('A4'), info);
            const imagesInfo = cp.execFileSync(bin + 'pdfimages', ['-list', output], { encoding: 'utf8' });
            assert.ok(/^\s*\d+\s+\d+\s+image\s/m.test(imagesInfo), imagesInfo);
            const text = cp.execFileSync(bin + 'pdftotext', [output, '-'], { encoding: 'utf8' });
            for (const phrase of ['PDF-EXPORT-TITLE', 'TODO-CONTENT', 'Column-A', 'PDF-ROW-149', 'FIRST-TASK', 'COLORED-TASK']) assert.ok(text.includes(phrase), phrase + ' ' + text.slice(0, 500));
            assert.ok(!text.includes('由 Kangaroo 导出为单个 HTML 文件'));
            assert.ok(!text.includes('# FIRST-TASK') && !text.includes('## COLORED-TASK'));
            }
            const sourceTabId = activeTabId;
            await createEmptyTab();
            window.editor.setValue('# SECOND-TAB-CONTENT');
            const inactiveOutput = path.join(testRoot, 'inactive.pdf');
            await ipcRenderer.invoke('test:saveSelection', { canceled: false, filePath: inactiveOutput });
            assert.equal(await handleExportPdf(sourceTabId), true, 'Exporting an inactive tab must succeed');
            if (info) {
                const inactiveText = cp.execFileSync(bin + 'pdftotext', [inactiveOutput, '-'], { encoding: 'utf8' });
                assert.ok(inactiveText.includes('PDF-EXPORT-TITLE'));
                assert.ok(!inactiveText.includes('SECOND-TAB-CONTENT'));
            }
            const fromMenu = path.join(testRoot, 'menu-output');
            await ipcRenderer.invoke('test:saveSelection', { canceled: false, filePath: fromMenu });
            await handleAppMenuAction('exportPdf');
            assert.ok(fs.existsSync(fromMenu + '.pdf'), 'The file menu must export and append the extension');
            const protectedFile = path.join(testRoot, 'protected.pdf'); fs.writeFileSync(protectedFile, 'original');
            await assert.rejects(() => ipcRenderer.invoke('export:pdf', { targetPath: protectedFile, html: null }));
            assert.equal(fs.readFileSync(protectedFile, 'utf8'), 'original');
            const targetDirectory = path.join(testRoot, 'directory.pdf'); fs.mkdirSync(targetDirectory);
            await assert.rejects(() => ipcRenderer.invoke('export:pdf', { targetPath: targetDirectory, html: '<p>test</p>' }));
            assert.ok(fs.statSync(targetDirectory).isDirectory());
            assert.ok(!fs.readdirSync(testRoot).some(name => name.endsWith('.tmp')));
            return 'PDF export UI check passed.';
        })().catch(error => ({ error: error.stack }))`);
        if (result.error) throw new Error(result.error);
        console.log(result);
    } finally {
        if (window && !window.isDestroyed()) window.destroy();
        fs.rmSync(temp, { recursive: true, force: true });
    }
}).then(() => app.exit(0)).catch(error => { console.error(error); fs.rmSync(temp, { recursive: true, force: true }); app.exit(1); });
