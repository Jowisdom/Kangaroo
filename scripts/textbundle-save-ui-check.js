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

const { app, BrowserWindow, ipcMain } = require('electron');
const root = path.resolve(__dirname, '..');
const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-textbundle-save-'));
app.setPath('userData', path.join(temporaryRoot, 'user-data'));

app.whenReady().then(async () => {
    let window;
    const originalShow = BrowserWindow.prototype.show;
    const originalFocus = BrowserWindow.prototype.focus;
    BrowserWindow.prototype.show = () => {};
    BrowserWindow.prototype.focus = () => {};
    try {
        const ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Application did not load')), 10000);
            app.once('browser-window-created', (event, created) => {
                window = created;
                const loadFile = created.loadFile.bind(created);
                created.loadFile = () => loadFile(path.join(root, 'index.html'));
                created.webContents.once('did-finish-load', () => { clearTimeout(timer); resolve(); });
            });
        });
        require('../main');
        await ready;
        ipcMain.removeHandler('dialog:saveBundleAs');
        let saveTarget = path.join(temporaryRoot, 'Saved copy.kangaroo');
        ipcMain.handle('dialog:saveBundleAs', () => saveTarget);
        ipcMain.handle('test:saveTarget', (_, target) => { saveTarget = target; });
        let importChoice = 'existing';
        let promptCount = 0;
        ipcMain.removeHandler('dialog:chooseTextBundleImport');
        ipcMain.handle('dialog:chooseTextBundleImport', () => { promptCount++; return importChoice; });
        ipcMain.handle('test:importChoice', (_, choice) => { importChoice = choice; return promptCount; });
        let menuSources = [];
        let menuTarget = '';
        ipcMain.removeHandler('dialog:selectTextBundleImportSource');
        ipcMain.removeHandler('dialog:selectMarkdownImportTarget');
        ipcMain.handle('dialog:selectTextBundleImportSource', () => menuSources);
        ipcMain.handle('dialog:selectMarkdownImportTarget', () => menuTarget);
        ipcMain.handle('test:configureImportMenu', (_, options) => { menuSources = options.sources; menuTarget = options.target; });
        const fixturePath = process.env.KANGAROO_TEXTBUNDLE_FIXTURE || '';
        const result = await window.webContents.executeJavaScript(String.raw`(async () => {
            const assert = nodeRequire('assert/strict');
            await ipcRenderer.invoke('settings:setLanguage', 'zh');
            const crypto = nodeRequire('crypto');
            const Buffer = nodeRequire('buffer').Buffer;
            const testRoot = ${JSON.stringify(temporaryRoot)};
            const fixturePath = ${JSON.stringify(fixturePath)};
            window.alert = message => { throw new Error('Unexpected alert: ' + String(message)); };
            const inventory = directory => {
                const files = {};
                const visit = (folder, prefix = '') => {
                    for (const entry of fs.readdirSync(folder, { withFileTypes: true })) {
                        const relative = prefix + entry.name;
                        const absolute = path.join(folder, entry.name);
                        if (entry.isDirectory()) visit(absolute, relative + '/');
                        else if (entry.isFile()) files[relative] = crypto.createHash('sha256').update(fs.readFileSync(absolute)).digest('hex');
                    }
                };
                visit(directory);
                return files;
            };
            const assertResources = (folder, expected) => {
                const actual = inventory(folder);
                const available = Object.entries(actual).filter(([relative]) => relative.startsWith('attachments/')).map(([, hash]) => hash);
                for (const [relative, hash] of Object.entries(expected)) {
                    if (relative.startsWith('assets/') || relative.startsWith('images/')) {
                        const index = available.indexOf(hash);
                        assert.ok(index >= 0, 'Import must preserve resource bytes: ' + relative);
                        available.splice(index, 1);
                    }
                }
                assert.ok(!fs.existsSync(path.join(folder, 'assets')), 'Imported resources must use the Kangaroo layout');
                assert.ok(!fs.existsSync(path.join(folder, 'images')), 'Imported images must use the Kangaroo layout');
            };
            const fixtureInventory = fixturePath ? inventory(fixturePath) : null;
            const makeBundle = name => {
                const folder = path.join(testRoot, name + '.textbundle');
                fs.mkdirSync(path.join(folder, 'assets', '附件 文件夹'), { recursive: true });
                fs.mkdirSync(path.join(folder, 'images'), { recursive: true });
                const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl6VxkAAAAASUVORK5CYII=', 'base64');
                fs.writeFileSync(path.join(folder, 'assets', '邮件 - 说明.pdf'), '%PDF-1.4\nfixture\n%%EOF');
                fs.writeFileSync(path.join(folder, 'assets', '资料.zip'), 'archive fixture');
                fs.writeFileSync(path.join(folder, 'assets', '未引用附件.bin'), 'unreferenced fixture');
                fs.writeFileSync(path.join(folder, 'assets', '附件 文件夹', '内容.txt'), 'nested fixture');
                fs.writeFileSync(path.join(folder, 'assets', '附件 文件夹', '嵌套.png'), Buffer.concat([png, Buffer.from('nested')]));
                fs.writeFileSync(path.join(folder, 'assets', '图片.png'), png);
                fs.writeFileSync(path.join(folder, 'images', '旧图片.png'), png);
                fs.writeFileSync(path.join(folder, 'images', '图片.png'), Buffer.concat([png, Buffer.from('collision')]));
                fs.writeFileSync(path.join(folder, 'info.json'), JSON.stringify({ version: 2, type: 'net.daringfireball.markdown' }));
                const href = file => 'assets/' + encodeURIComponent(file);
                const markdown = '# Legacy bundle\n\n[邮件 - 说明.pdf](' + href('邮件 - 说明.pdf') + ')\n\n[资料.zip](' + href('资料.zip') + ')\n\n[附件文件夹](' + href('附件 文件夹') + ')\n\n![嵌套图片](' + href('附件 文件夹') + '/' + encodeURIComponent('嵌套.png') + ')\n\n![图片](' + href('图片.png') + ')\n\n![重名图片](images/' + encodeURIComponent('图片.png') + ')\n\n[引用链接][zip]\n\n[zip]: ' + href('资料.zip') + '\n\n' + String.fromCharCode(96) + '[代码中的链接](assets/not-real.pdf)' + String.fromCharCode(96) + '\n\n<img src="images/' + encodeURIComponent('旧图片.png') + '" width="180">';
                fs.writeFileSync(path.join(folder, 'text.md'), markdown);
                return folder;
            };
            const checkImageRefs = folder => {
                const document = JSON.parse(fs.readFileSync(path.join(folder, 'document.json'), 'utf8'));
                const visit = node => {
                    if (node.type === 'image') {
                        const src = decodeURIComponent(node.attrs.src);
                        assert.ok(fs.existsSync(path.resolve(folder, src)), 'Saved image reference must resolve: ' + src);
                    }
                    if (['kangarooPdf', 'kangarooAttachment', 'kangarooVideo'].includes(node.type)) {
                        const href = decodeURIComponent(node.attrs.href || '');
                        if (/^(assets|images|attachments)\//.test(href)) assert.ok(fs.existsSync(path.resolve(folder, href)), 'Saved rich attachment must resolve: ' + href);
                    }
                    for (const child of node.content || []) visit(child);
                };
                visit(document);
                const markdown = fs.readFileSync(path.join(folder, 'text.md'), 'utf8');
                const visitTokens = tokens => {
                    for (const token of tokens) {
                        if (token.type === 'link_open') {
                            const href = decodeURIComponent(token.attrGet('href') || '');
                            if (href.startsWith('assets/') || href.startsWith('attachments/')) assert.ok(fs.existsSync(path.resolve(folder, href)), 'Saved attachment link must resolve: ' + href);
                        }
                        if (token.children) visitTokens(token.children);
                    }
                };
                visitTokens(getMarkdownRenderer().parse(markdown, {}));
            };
            ensureEditorInitialized();
            for (let attempt = 0; attempt < 200 && !isEditorReady; attempt++) await new Promise(resolve => setTimeout(resolve, 25));
            assert.ok(isEditorReady);
            for (const mode of ['manual', 'automatic', 'saveAs', ...(fixturePath ? ['realFixture'] : [])]) {
                let folder;
                if (mode === 'realFixture') {
                    folder = path.join(testRoot, 'Real fixture.textbundle');
                    fs.cpSync(fixturePath, folder, { recursive: true });
                } else folder = makeBundle(mode);
                const expected = inventory(folder);
                if (mode === 'manual') {
                    fs.mkdirSync(path.join(testRoot, 'manual.kangaroo'));
                    fs.writeFileSync(path.join(testRoot, 'manual.kangaroo', 'existing.txt'), 'existing document');
                }
                assert.ok(await openBundleFromExternalPath(folder, { skipConfirm: true }));
                const importedPath = window.currentPath;
                assert.ok(importedPath.endsWith('.kangaroo'));
                assert.notEqual(importedPath, folder);
                assert.deepEqual(inventory(folder), expected, 'Opening must never modify the original TextBundle');
                assertResources(importedPath, expected);
                checkImageRefs(importedPath);
                const importedMarkdown = fs.readFileSync(path.join(importedPath, 'text.md'), 'utf8');
                if (mode === 'realFixture') {
                    const pdf = window.editor.getRootElement().querySelector('[data-kangaroo-pdf]');
                    const kinds = [];
                    window.editor.editor.state.doc.descendants((node, pos) => { if (node.type.name === 'kangarooPdf' || node.type.name === 'kangarooAttachment' || node.marks?.some(mark => mark.type.name === 'link')) { const resolved = window.editor.editor.state.doc.resolve(pos); kinds.push({type: node.type.name, href: node.attrs.href || node.marks?.find(mark => mark.type.name === 'link')?.attrs.href, parent: resolved.parent.type.name, ancestors: Array.from({length: resolved.depth + 1}, (_, depth) => resolved.node(depth).type.name)}); } });
                    assert.ok(pdf, 'The original PDF must remain visible in the converted document: ' + JSON.stringify({ kinds, bundlePath: window.editor.bundlePath, metadata: window.editor.resolveLinkDisplayMeta(kinds[0]?.href) }));
                    assert.ok(String(pdf.getAttribute('data-href')).startsWith('attachments/'), 'The PDF must reference the standard attachment directory');
                }
                if (mode !== 'realFixture') {
                    assert.ok(importedMarkdown.includes(String.fromCharCode(96) + '[代码中的链接](assets/not-real.pdf)' + String.fromCharCode(96)), 'Code must not be rewritten as a resource link');
                    assert.ok(fs.existsSync(path.join(importedPath, 'attachments', '附件 文件夹', '嵌套.png')), 'Linked folders must retain their contents');
                    assert.ok(fs.existsSync(path.join(importedPath, 'attachments', 'images', '附件 文件夹', '嵌套.png')), 'Nested images must also use the standard image directory');
                    const candidates = getUnreferencedAttachmentCleanupCandidatesForBundlePath(importedPath, { syncPreservedEntries: false });
                    assert.ok(!candidates.some(item => item.entryName === '未引用附件.bin'), 'Automatic cleanup must protect imported unreferenced files');
                    const manualCandidates = getUnreferencedAttachmentCleanupCandidatesForBundlePath(importedPath, { syncPreservedEntries: false, includeImportedProtected: true });
                    assert.ok(manualCandidates.some(item => item.entryName === '未引用附件.bin'), 'Explicit cleanup must still offer unreferenced files');
                }
                if (mode === 'manual') assert.equal(fs.readFileSync(path.join(testRoot, 'manual.kangaroo', 'existing.txt'), 'utf8'), 'existing document');
                if (mode === 'saveAs') assert.ok(await handleSaveAs());
                else assert.ok(await saveFile({ silent: mode === 'automatic' }));
                const savedPath = window.currentPath;
                assert.equal(window.editor.bundlePath, savedPath, 'The active editor must resolve resources against the saved bundle path');
                assertResources(savedPath, expected);
                checkImageRefs(savedPath);
                assert.ok(inspectBundleFilesSync(savedPath).ok);
                assert.deepEqual(inventory(folder), expected, 'Saving must leave the source bundle intact');
                if (mode !== 'saveAs') assert.equal(savedPath, importedPath);
                await closeEditorTab(activeTabId);
                assert.ok(await openBundleFromExternalPath(savedPath, { skipConfirm: true }));
                assertResources(savedPath, expected);
                checkImageRefs(savedPath);
                assert.ok(await saveFile({ silent: true }));
                assertResources(savedPath, expected);
                await closeEditorTab(activeTabId);
                assert.ok(await openBundleFromExternalPath(folder, { skipConfirm: true }));
                assert.equal(window.currentPath, importedPath, 'Opening an unchanged TextBundle must reuse its imported document');
                await closeEditorTab(activeTabId);
            }
            const changedSource = makeBundle('changed');
            const originalSource = inventory(changedSource);
            assert.ok(await openBundleFromExternalPath(changedSource, { skipConfirm: true }));
            const firstImport = window.currentPath;
            await closeEditorTab(activeTabId);
            assert.deepEqual(inventory(changedSource), originalSource);
            fs.appendFileSync(path.join(changedSource, 'text.md'), '\n\n外部新增内容\n');
            const changedInventory = inventory(changedSource);
            const beforePrompts = await ipcRenderer.invoke('test:importChoice', 'existing');
            assert.ok(await openBundleFromExternalPath(changedSource, { skipConfirm: true }));
            assert.equal(window.currentPath, firstImport, 'Choosing the existing document must preserve its edits');
            assert.ok(!window.editor.editor.state.doc.textContent.includes('外部新增内容'));
            await closeEditorTab(activeTabId);
            assert.equal(await ipcRenderer.invoke('test:importChoice', 'import'), beforePrompts + 1);
            assert.ok(await openBundleFromExternalPath(changedSource, { skipConfirm: true }));
            const secondImport = window.currentPath;
            assert.notEqual(secondImport, firstImport);
            assert.ok(window.editor.editor.state.doc.textContent.includes('外部新增内容'));
            assertResources(secondImport, changedInventory);
            assert.deepEqual(inventory(changedSource), changedInventory);
            await closeEditorTab(activeTabId);
            assert.ok(await openBundleFromExternalPath(changedSource, { skipConfirm: true }));
            assert.equal(window.currentPath, secondImport, 'Reopening after reimport must use the newest copy');
            await closeEditorTab(activeTabId);
            fs.appendFileSync(path.join(changedSource, 'text.md'), '\n再次修改\n');
            await ipcRenderer.invoke('test:importChoice', 'cancel');
            assert.equal(await openBundleFromExternalPath(changedSource, { skipConfirm: true }), false);
            assert.ok(fs.existsSync(firstImport) && fs.existsSync(secondImport));

            const broken = makeBundle('missing');
            fs.appendFileSync(path.join(broken, 'text.md'), '\n\n[缺失文件](assets/missing.pdf)\n');
            const brokenBefore = inventory(broken);
            const originalAlert = window.alert;
            let alertText = '';
            window.alert = message => { alertText = String(message); };
            try { assert.equal(await openBundleFromExternalPath(broken, { skipConfirm: true }), false); }
            finally { window.alert = originalAlert; }
            assert.ok(alertText.includes('missing.pdf'));
            assert.deepEqual(inventory(broken), brokenBefore);
            assert.ok(!fs.existsSync(path.join(testRoot, 'missing.kangaroo')));
            assert.ok(!fs.readdirSync(testRoot).some(name => name.startsWith('.kangaroo-import-')), 'Failed imports must clean up temporary directories');

            const symlinkSource = makeBundle('symlink');
            fs.symlinkSync('资料.zip', path.join(symlinkSource, 'assets', '快捷方式.zip'));
            alertText = '';
            window.alert = message => { alertText = String(message); };
            try { assert.equal(await openBundleFromExternalPath(symlinkSource, { skipConfirm: true }), false); }
            finally { window.alert = originalAlert; }
            assert.ok(alertText.includes('符号链接'));
            assert.ok(fs.lstatSync(path.join(symlinkSource, 'assets', '快捷方式.zip')).isSymbolicLink());
            assert.ok(!fs.existsSync(path.join(testRoot, 'symlink.kangaroo')));

            const racingSource = makeBundle('changing-during-import');
            const importModule = nodeRequire(path.join(${JSON.stringify(root)}, 'textbundle-import.js'));
            const originalInspect = importModule.inspectSource;
            let inspectCount = 0;
            importModule.inspectSource = async source => {
                if (++inspectCount === 2) fs.appendFileSync(path.join(source, 'text.md'), '\n外部变更\n');
                return originalInspect(source);
            };
            alertText = '';
            window.alert = message => { alertText = String(message); };
            try { assert.equal(await openBundleFromExternalPath(racingSource, { skipConfirm: true }), false); }
            finally { importModule.inspectSource = originalInspect; window.alert = originalAlert; }
            assert.ok(alertText.includes('源文件发生了变化'));
            assert.ok(!fs.existsSync(path.join(testRoot, 'changing-during-import.kangaroo')));
            assert.ok(!fs.readdirSync(testRoot).some(name => name.startsWith('.kangaroo-import-')));

            const batch = makeBundle('batch');
            const batchBefore = inventory(batch);
            const batchTarget = path.join(testRoot, 'batch-target');
            fs.mkdirSync(batchTarget);
            assert.ok(await importExternalBundlesIntoWorkspace([batch], batchTarget));
            const batchResult = path.join(batchTarget, 'batch.kangaroo');
            assertResources(batchResult, batchBefore);
            checkImageRefs(batchResult);
            assert.deepEqual(inventory(batch), batchBefore, 'Batch import must preserve the source');

            for (const useWorkspace of [false, true]) {
                const menuSource = useWorkspace && fixturePath ? path.join(testRoot, 'Menu real fixture.textbundle') : makeBundle(useWorkspace ? 'menu-workspace-source' : 'menu-selected');
                if (useWorkspace && fixturePath) fs.cpSync(fixturePath, menuSource, { recursive: true });
                const menuBefore = inventory(menuSource);
                const menuDirectory = path.join(testRoot, useWorkspace ? 'menu-workspace' : 'menu-target');
                fs.mkdirSync(menuDirectory);
                await ipcRenderer.invoke('test:configureImportMenu', { sources: [menuSource], target: menuDirectory });
                const previousRoot = workspaceRootPath;
                const previousAlert = window.alert;
                const messages = [];
                workspaceRootPath = useWorkspace ? menuDirectory : null;
                window.alert = message => { messages.push(String(message)); };
                try { await handleAppMenuAction('importTextBundleFolder'); }
                finally { workspaceRootPath = previousRoot; window.alert = previousAlert; }
                assert.ok(messages.some(message => message.includes('导入完成')), 'File > Import TextBundle must finish successfully: ' + messages.join(' '));
                const menuResult = path.join(menuDirectory, path.basename(menuSource, '.textbundle') + '.kangaroo');
                assert.ok(fs.existsSync(menuResult), 'The menu must create a Kangaroo document in the selected target');
                assertResources(menuResult, menuBefore);
                checkImageRefs(menuResult);
                const menuManifest = JSON.parse(fs.readFileSync(path.join(menuResult, 'manifest.json'), 'utf8'));
                assert.equal(menuManifest.textbundleImport.sourcePath, menuSource);
                assert.deepEqual(inventory(menuSource), menuBefore, 'The menu must preserve the source TextBundle');
            }

            const extensionBundle = makeBundle('extensionless-batch');
            const plainFolder = path.join(testRoot, 'extensionless-batch');
            fs.renameSync(extensionBundle, plainFolder);
            const plainBefore = inventory(plainFolder);
            assert.ok(await importExternalBundlesIntoWorkspace([plainFolder], batchTarget));
            const plainResult = path.join(batchTarget, 'extensionless-batch.kangaroo');
            assertResources(plainResult, plainBefore);
            checkImageRefs(plainResult);
            assert.deepEqual(inventory(plainFolder), plainBefore, 'Importing a TextBundle folder without an extension must preserve its source');

            const extensionOpen = makeBundle('extensionless-open');
            const openFolder = path.join(testRoot, 'extensionless-open');
            fs.renameSync(extensionOpen, openFolder);
            const openBefore = inventory(openFolder);
            assert.ok(await openBundleFromExternalPath(openFolder, { skipConfirm: true }));
            assert.ok(window.currentPath.endsWith('.kangaroo'), 'Opening a valid bundle without a suffix must create a Kangaroo document');
            const convertedPlainPath = window.currentPath;
            assertResources(convertedPlainPath, openBefore);
            assert.ok(await saveFile({ silent: true }));
            assertResources(convertedPlainPath, openBefore);
            assert.deepEqual(inventory(openFolder), openBefore);
            await closeEditorTab(activeTabId);
            assert.ok(await openBundleFromExternalPath(openFolder, { skipConfirm: true }));
            assert.equal(window.currentPath, convertedPlainPath, 'Reopening an unchanged extensionless bundle must reuse the converted document');
            await closeEditorTab(activeTabId);

            const rich = makeBundle('rich');
            const richMarkdown = fs.readFileSync(path.join(rich, 'text.md'), 'utf8') + '\n\n| A | B |\n| --- | --- |\n| a | b |\n';
            const richJson = createDocumentJsonFromMarkdown(richMarkdown);
            const richTable = richJson.content.find(node => node.type === 'table');
            richTable.attrs = { ...richTable.attrs, layoutMode: 'fixed' };
            for (const row of richTable.content) row.content.forEach((cell, index) => { cell.attrs = { ...cell.attrs, colwidth: [[130], [240]][index] }; });
            commitBundleFilesSync({ folderPath: rich, documentJson: richJson, markdown: richMarkdown, manifest: { title: 'rich', documentId: 'legacy-id' } });
            const richBefore = inventory(rich);
            assert.ok(await openBundleFromExternalPath(rich, { skipConfirm: true }));
            assert.deepEqual(window.editor.getTableLayouts(), [{ mode: 'fixed', widths: [130, 240] }], 'Import must preserve rich table metadata');
            assert.deepEqual(inventory(rich), richBefore);
            const richPath = window.currentPath;
            checkImageRefs(richPath);
            assert.ok(await saveFile({ silent: true }));
            await closeEditorTab(activeTabId);
            assert.ok(await openBundleFromExternalPath(richPath, { skipConfirm: true }));
            assert.deepEqual(window.editor.getTableLayouts(), [{ mode: 'fixed', widths: [130, 240] }]);
            await closeEditorTab(activeTabId);

            const mixed = makeBundle('mixed-pdf');
            const pdfHref = 'assets/' + encodeURIComponent('邮件 - 说明.pdf');
            const absolutePdfHref = nodeRequire('url').pathToFileURL(path.join(mixed, 'assets', '邮件 - 说明.pdf')).href;
            const mixedMarkdown = '# 文档\n\n前文 [第一个 PDF](' + pdfHref + ') 中间文字 [第二个 PDF](' + absolutePdfHref + ') 后文\n\n- [列表里的 PDF](' + pdfHref + ')\n\n| 内容 |\n| --- |\n| [表格里的 PDF](' + pdfHref + ') |';
            fs.writeFileSync(path.join(mixed, 'text.md'), mixedMarkdown);
            assert.ok(await openBundleFromExternalPath(mixed, { skipConfirm: true }));
            let pdfs = [];
            window.editor.editor.state.doc.descendants(node => { if (node.type.name === 'kangarooPdf') pdfs.push(node); });
            assert.equal(pdfs.length, 3, 'PDF links in mixed paragraphs and lists must become preview cards');
            assert.ok(window.editor.editor.state.doc.textContent.includes('前文'));
            assert.ok(window.editor.editor.state.doc.textContent.includes('中间文字'));
            assert.ok(window.editor.editor.state.doc.textContent.includes('后文'));
            assert.ok(window.editor.getValue().includes('表格里的 PDF'), 'PDF links inside tables must survive Markdown serialization');
            const mixedPath = window.currentPath;
            assert.ok(await saveFile({ silent: true }));
            await closeEditorTab(activeTabId);
            assert.ok(await openBundleFromExternalPath(mixedPath, { skipConfirm: true }));
            pdfs = [];
            window.editor.editor.state.doc.descendants(node => { if (node.type.name === 'kangarooPdf') pdfs.push(node); });
            assert.equal(pdfs.length, 3);
            assert.ok(window.editor.getValue().includes('表格里的 PDF'));
            await closeEditorTab(activeTabId);

            for (const importExternal of [false, true]) {
                const drift = makeBundle('external-drift-' + importExternal);
                const baseline = fs.readFileSync(path.join(drift, 'text.md'), 'utf8');
                commitBundleFilesSync({ folderPath: drift, documentJson: createDocumentJsonFromMarkdown(baseline), markdown: baseline, manifest: { documentId: 'drift-source' } });
                fs.appendFileSync(path.join(drift, 'text.md'), '\n\n外部 Markdown 新内容\n');
                const driftBefore = inventory(drift);
                const originalConfirm = window.confirm;
                let prompted = false;
                window.confirm = () => { prompted = true; return importExternal; };
                try { assert.ok(await openBundleFromExternalPath(drift, { skipConfirm: true })); }
                finally { window.confirm = originalConfirm; }
                assert.ok(prompted);
                assert.equal(window.editor.editor.state.doc.textContent.includes('外部 Markdown 新内容'), importExternal);
                assert.equal(fs.readFileSync(path.join(window.currentPath, 'text.md'), 'utf8').includes('外部 Markdown 新内容'), importExternal, 'Markdown must reflect the selected document authority');
                assert.deepEqual(inventory(drift), driftBefore);
                await closeEditorTab(activeTabId);
            }

            const corrupt = makeBundle('corrupt');
            fs.writeFileSync(path.join(corrupt, 'document.json'), '{invalid');
            const corruptBefore = inventory(corrupt);
            alertText = '';
            window.alert = message => { alertText = String(message); };
            try { assert.equal(await openBundleFromExternalPath(corrupt, { skipConfirm: true }), false); }
            finally { window.alert = originalAlert; }
            assert.equal(alertText, t('无法打开文档：') + t('文档数据无法读取或已损坏。'));
            assert.deepEqual(inventory(corrupt), corruptBefore);
            assert.ok(!fs.existsSync(path.join(testRoot, 'corrupt.kangaroo')));

            const invalid = makeBundle('invalid-structure');
            fs.writeFileSync(path.join(invalid, 'document.json'), JSON.stringify({ type: 'doc', content: [{ type: 'unknown-node' }] }));
            const invalidBefore = inventory(invalid);
            alertText = '';
            window.alert = message => { alertText = String(message); };
            try { assert.equal(await openBundleFromExternalPath(invalid, { skipConfirm: true }), false); }
            finally { window.alert = originalAlert; }
            assert.ok(alertText.includes('无法识别或不完整'));
            assert.deepEqual(inventory(invalid), invalidBefore);
            assert.ok(!fs.existsSync(path.join(testRoot, 'invalid-structure.kangaroo')));

            const sourceFolder = path.join(testRoot, 'readonly');
            const alternateFolder = path.join(testRoot, 'alternate');
            fs.mkdirSync(sourceFolder); fs.mkdirSync(alternateFolder);
            const fallbackSource = makeBundle('fallback');
            const movedSource = path.join(sourceFolder, 'fallback.textbundle');
            fs.renameSync(fallbackSource, movedSource);
            const fallbackBefore = inventory(movedSource);
            await ipcRenderer.invoke('test:saveTarget', path.join(alternateFolder, 'fallback.kangaroo'));
            const originalMkdtemp = fs.promises.mkdtemp;
            fs.promises.mkdtemp = async (prefix, ...args) => {
                if (prefix === path.join(sourceFolder, '.kangaroo-import-')) { const error = new Error('Read only'); error.code = 'EACCES'; throw error; }
                return originalMkdtemp(prefix, ...args);
            };
            try { assert.ok(await openBundleFromExternalPath(movedSource, { skipConfirm: true })); }
            finally { fs.promises.mkdtemp = originalMkdtemp; }
            const fallbackPath = window.currentPath;
            assert.ok(fallbackPath.startsWith(alternateFolder));
            assertResources(fallbackPath, fallbackBefore);
            await closeEditorTab(activeTabId);
            assert.ok(await openBundleFromExternalPath(movedSource, { skipConfirm: true }));
            assert.equal(window.currentPath, fallbackPath, 'Imports saved elsewhere must also be found on reopening');
            assert.deepEqual(inventory(movedSource), fallbackBefore);
            await closeEditorTab(activeTabId);
            if (fixturePath) assert.deepEqual(inventory(fixturePath), fixtureInventory, 'The supplied fixture must remain unchanged');
            return { fileMenuSelectedTarget: true, fileMenuWorkspaceTarget: true, manual: true, automatic: true, saveAs: true, reopen: true, collisions: true, sourceChanges: true, missingResource: true, richDocument: true, readonlyFallback: true, realFixture: Boolean(fixturePath) };
        })().catch(error => ({ error: error.stack }))`);
        if (result.error) throw new Error(result.error);
        console.log('TextBundle save check passed.', result);
    } finally {
        if (window && !window.isDestroyed()) window.destroy();
        BrowserWindow.prototype.show = originalShow;
        BrowserWindow.prototype.focus = originalFocus;
        fs.rmSync(temporaryRoot, { recursive: true, force: true });
    }
}).then(() => app.exit(0)).catch(error => {
    console.error(error);
    fs.rmSync(temporaryRoot, { recursive: true, force: true });
    app.exit(1);
});
