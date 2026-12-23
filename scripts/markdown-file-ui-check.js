const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
if (!process.versions.electron) {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename], { env, stdio: 'inherit', timeout: 90000 });
    if (result.error) console.error(result.error);
    process.exit(result.status == null ? 1 : result.status);
}
const { app, BrowserWindow } = require('electron');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-markdown-ui-'));
const sample = process.env.KANGAROO_MARKDOWN_SAMPLE || path.join(temp, 'sample');
app.setPath('userData', path.join(temp, 'user-data'));
app.whenReady().then(async () => {
    let window;
    BrowserWindow.prototype.show = () => {};
    BrowserWindow.prototype.focus = () => {};
    try {
        const ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Application did not load')), 15000);
            app.once('browser-window-created', (_, created) => {
                window = created;
                const loadFile = created.loadFile.bind(created);
                created.loadFile = () => loadFile(path.join(root, 'index.html'));
                created.webContents.once('did-finish-load', () => { clearTimeout(timer); resolve(); });
            });
        });
        require('../main'); await ready;
        const result = await window.webContents.executeJavaScript(String.raw`(async () => {
            const assert = nodeRequire('assert/strict');
            const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
            const root = ${JSON.stringify(temp)};
            const source = path.join(root, 'source');
            const workspace = path.join(root, 'workspace');
            fs.mkdirSync(workspace);
            const sample = ${JSON.stringify(sample)};
            if (fs.existsSync(sample)) fs.cpSync(sample, source, { recursive: true });
            else {
                fs.mkdirSync(path.join(source, 'note.assets'), { recursive: true });
                fs.writeFileSync(path.join(source, 'note.assets', 'image.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+/a6sAAAAASUVORK5CYII=', 'base64'));
                fs.writeFileSync(path.join(source, 'note.md'), '# Test\n\n![image](note.assets/image.png)\n');
            }
            const markdownFile = fs.readdirSync(source).find(name => /\.md$/i.test(name));
            const file = path.join(source, markdownFile);
            const original = fs.readFileSync(file, 'utf8');
            const firstImage = /!\[[^\]]*\]\(([^)]+)\)/.exec(original)[1];
            window.alert = message => { throw new Error(message); };
            await waitForEditorReady();
            assert.equal(await openBundleFromExternalPath(source, { skipConfirm: true }), true);
            const tab = getActiveTab();
            assert.equal(tab.path, file);
            assert.equal(window.editor.bundlePath, source, 'Images resolve relative to the Markdown directory');
            assert.equal(fs.readFileSync(file, 'utf8'), original, 'Opening does not change source');
            assert.equal(window.editor.resolveImagePath(firstImage), path.join(source, firstImage));
            const image = document.querySelector('.kangaroo-prosemirror img');
            assert.ok(image && image.src.startsWith('file:'), 'Local image is rendered');
            for (let i = 0; i < 30 && !image.complete; i++) await wait(100);
            assert.ok(image.naturalWidth > 0, 'Local image loads successfully');
            window.editor.editor.commands.focus('end');
            window.editor.editor.commands.insertContent(' EDITEDMARKDOWNTEST');
            await wait(100);
            assert.equal(await saveFile(), true);
            const saved = fs.readFileSync(file, 'utf8');
            assert.ok(saved.includes('EDITEDMARKDOWNTEST'), 'Edits save back to the Markdown file');
            assert.ok(saved.includes(firstImage), 'Saving preserves relative image paths');
            assert.ok(saved.startsWith(original.slice(0, -2)), 'Saving does not rewrite the untouched original document');
            window.editor.editor.commands.focus('end');
            window.editor.editor.commands.insertContent(' UNSAVEDIMPORTTEST');
            await wait(100);
            clearPendingAutoSave();
            setWorkspaceRoot(workspace);
            const tabId = tab.id;
            showTabContextMenu({ clientX: 200, clientY: 200, preventDefault() {} }, tabId);
            assert.equal(document.getElementById('tab-menu-import-markdown').hidden, false);
            hideTabContextMenu();
            assert.equal(await importMarkdownTabIntoWorkspace(tabId), true);
            const converted = getActiveTab();
            assert.notEqual(converted.id, tabId, 'Import opens the Kangaroo document in a new tab');
            assert.equal(getTabById(tabId).path, file, 'Original Markdown tab remains open');
            assert.equal(getTabById(tabId).isDirty, true, 'Original tab retains unsaved edits');
            assert.ok(converted.path.startsWith(workspace + path.sep) && converted.path.endsWith('.kangaroo'));
            assert.equal(fs.readFileSync(file, 'utf8'), saved, 'Import leaves original Markdown unchanged');
            const imported = fs.readFileSync(path.join(converted.path, 'text.md'), 'utf8');
            assert.ok(imported.includes('EDITEDMARKDOWNTEST'));
            assert.ok(imported.includes('UNSAVEDIMPORTTEST'), 'Import includes unsaved edits');
            const imageRef = /!\[[^\]]*\]\(([^)]+)\)/.exec(imported);
            assert.ok(imageRef, 'Imported Markdown retains images');
            assert.ok(fs.existsSync(path.join(converted.path, decodeURIComponent(imageRef[1]))), 'Imported image exists in bundle');
            assert.deepEqual(fs.readFileSync(path.join(converted.path, decodeURIComponent(imageRef[1]))), fs.readFileSync(path.join(source, firstImage)));
            for (const match of imported.matchAll(/!\[[^\]]*\]\(([^)]+)\)/g)) {
                assert.ok(fs.existsSync(path.join(converted.path, decodeURIComponent(match[1]))), 'Every imported image exists: ' + match[1]);
            }
            await wait(1000);
            const images = Array.from(window.editor.host.querySelectorAll('.kangaroo-prosemirror img[src]'));
            assert.ok(images.length >= (imported.match(/!\[/g) || []).length, 'All images appear on first open');
            assert.equal(new Set(images.map(image => image.src)).size, (imported.match(/!\[/g) || []).length, 'Each imported image has a distinct resolved source');
            for (const image of images) {
                for (let i = 0; i < 50 && !image.complete; i++) await wait(100);
                assert.ok(image.complete && image.naturalWidth > 0, 'Imported image loads on first open: ' + image.src);
                assert.ok(image.src.startsWith('file:'), 'Imported image uses a local file URL');
                assert.ok(nodeRequire('url').fileURLToPath(image.src).startsWith(converted.path + path.sep), 'Imported image resolves inside its new Kangaroo document');
            }
            showTabContextMenu({ clientX: 200, clientY: 200, preventDefault() {} }, converted.id);
            assert.equal(getComputedStyle(document.getElementById('tab-menu-import-markdown')).display, 'none', 'Import action is hidden for Kangaroo tabs');
            hideTabContextMenu();
            const beforeFolder = fs.readFileSync(file, 'utf8');
            const folderTarget = path.join(root, 'folder-import');
            const [folderBundle] = await importMarkdownFolderToTarget(source, folderTarget, { markdownFiles: [file] });
            const folderMarkdown = fs.readFileSync(path.join(folderBundle, 'text.md'), 'utf8');
            const folderImage = /!\[[^\]]*\]\(([^)]+)\)/.exec(folderMarkdown);
            assert.ok(fs.existsSync(path.join(folderBundle, decodeURIComponent(folderImage[1]))), 'Folder import keeps copied images');
            assert.equal(fs.readFileSync(file, 'utf8'), beforeFolder);
            assert.equal(await openBundleFromExternalPath(file, { skipConfirm: true }), true);
            const saveAsTarget = path.join(root, 'copy.md');
            const originalInvoke = ipcRenderer.invoke;
            ipcRenderer.invoke = function (channel, ...args) { return channel === 'dialog:saveMarkdownAs' ? Promise.resolve(saveAsTarget) : originalInvoke.call(this, channel, ...args); };
            try { assert.equal(await saveMarkdownAs(), true); } finally { ipcRenderer.invoke = originalInvoke; }
            assert.equal(getActiveTab().path, saveAsTarget);
            const copied = fs.readFileSync(saveAsTarget, 'utf8');
            const copiedImage = /!\[[^\]]*\]\(([^)]+)\)/.exec(copied)[1];
            assert.equal(path.resolve(path.dirname(saveAsTarget), decodeURIComponent(copiedImage)), path.join(source, firstImage), 'Save As retains working links to original assets');
            assert.equal(fs.readFileSync(file, 'utf8'), saved, 'Save As does not change the source');
            window.editor.editor.commands.focus('end');
            window.editor.editor.commands.insertContent(' IN-APP-EDIT');
            await wait(100); clearPendingAutoSave();
            fs.appendFileSync(saveAsTarget, '\nEXTERNAL-EDIT\n');
            const externalContent = fs.readFileSync(saveAsTarget, 'utf8');
            const oldAlert = window.alert; window.alert = () => {};
            try { assert.equal(await saveFile(), false, 'Externally modified file is not overwritten'); }
            finally { window.alert = oldAlert; }
            assert.equal(fs.readFileSync(saveAsTarget, 'utf8'), externalContent);
            return { source: markdownFile, images: (imported.match(/!\[/g) || []).length, imported: path.basename(converted.path) };
        })()`);
        console.log('Markdown file UI check passed:', result);
        app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
