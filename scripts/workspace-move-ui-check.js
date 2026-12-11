const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
if (!process.versions.electron) {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename], { env, stdio:'inherit', timeout:90000 });
    if (result.error) console.error(result.error);
    process.exit(result.status == null ? 1 : result.status);
}
const { app, BrowserWindow } = require('electron');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-workspace-move-'));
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
        await win.webContents.executeJavaScript(String.raw`(async () => {
            const assert = nodeRequire('assert/strict');
            const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
            await wait(800); await waitForEditorReady();
            const root = ${JSON.stringify(path.join(temp, 'workspace'))};
            fs.mkdirSync(root, { recursive:true });
            workspaceRootPath = root; workspaceTodoWorkerDisabled = true;
            const source = path.join(root, '待移动.kangaroo');
            const folder = path.join(root, '目标目录'); fs.mkdirSync(folder);
            ensureBundleStructure(source);
            writeBundlePackageToPath(source, buildDefaultBundleContent('待移动'), null, null, { title:'待移动' });
            assert.ok(await appendTodoToBundlePath(source, '移动待办'));
            assert.ok(await openBundleFromExternalPath(source));
            registerWorkspaceWatchers(); registerCurrentBundleAttachmentWatchers(source);
            assert.ok(bundleAttachmentWatchers.length, 'An open bundle has attachment watchers');
            const doc = window.editor.getDocumentJson();
            doc.content.push({ type:'paragraph', content:[{ type:'text', text:'移动时未保存的修改' }] });
            assert.ok(window.editor.setDocumentJson(doc, { emitChange:true, forceRebuild:true }));
            setDirty(true);
            const pending = enqueueBundleWrite(source, async () => {
                await wait(150);
                fs.writeFileSync(path.join(source, 'attachments', 'queued.txt'), 'queued write');
            });
            const external = fs.watch(path.join(source, 'attachments'), () => {});
            setTimeout(() => external.close(), 350);
            const moving = moveWorkspaceEntry(source, folder);
            await wait(30);
            const saving = saveFile({ silent:true });
            assert.equal(await moving, true, 'Moving an open watched bundle succeeds');
            await pending;
            assert.equal(await saving, true, 'A save started during the move follows the new path');
            const moved = path.join(folder, '待移动.kangaroo');
            assert.equal(path.resolve(window.currentPath), path.resolve(moved));
            assert.ok(fs.existsSync(moved)); assert.ok(!fs.existsSync(source));
            assert.equal(fs.readFileSync(path.join(moved, 'attachments', 'queued.txt'), 'utf8'), 'queued write');
            assert.ok(getDocumentJsonTextContent(getDocumentJsonForBundlePath(moved)).includes('移动时未保存的修改'));
            assert.ok(getTodoItemsFromDocumentJson(getDocumentJsonForBundlePath(moved)).some(todo => todo.text === '移动待办'));
            assert.ok(bundleAttachmentWatchers.length && workspaceWatchers.length, 'Watchers resume at the destination');
            assert.equal(await renameWorkspaceEntry(folder, '改名目录', { isBundle:false }), true, 'Renaming a folder with an open bundle works');
            const renamed = path.join(root, '改名目录', '待移动.kangaroo');
            assert.equal(path.resolve(window.currentPath), path.resolve(renamed));
            assert.ok(fs.existsSync(renamed) && !fs.existsSync(moved));
            assert.ok(bundleAttachmentWatchers.length && workspaceWatchers.length, 'Watchers resume after renaming');
            const locked = fs.watch(path.join(renamed, 'attachments'), () => {});
            const originalAlert = window.alert; let message = '';
            window.alert = text => { message = String(text); };
            try {
                assert.equal(await moveWorkspaceEntry(renamed, root), false, 'A persistent external lock is reported');
                assert.ok(message.includes('移动失败'));
                assert.ok(fs.existsSync(renamed) && !fs.existsSync(path.join(root, '待移动.kangaroo')));
                assert.equal(path.resolve(window.currentPath), path.resolve(renamed));
                assert.ok(bundleAttachmentWatchers.length && workspaceWatchers.length, 'Watchers are restored after a failed move');
            } finally { locked.close(); window.alert = originalAlert; }
            workspaceTodoWorkerDisabled = false;
            await requestWorkspaceTodoWorker('reconcile', { rootPath:root }, { timeoutMs:30000 });
            const indexed = await requestWorkspaceTodoWorker('readTodos', { rootPath:root });
            const indexedTask = indexed.todos.filter(todo => todo.text === '移动待办');
            assert.equal(indexedTask.length, 1, 'The moved task is indexed exactly once');
            assert.equal(path.resolve(indexedTask[0].bundlePath), path.resolve(renamed));
        })()`);
        console.log('Workspace move UI check passed.'); app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
