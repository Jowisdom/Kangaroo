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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-tree-switch-'));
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
            await wait(800);
            const root = ${JSON.stringify(path.join(temp, 'workspace'))};
            fs.mkdirSync(root, { recursive:true });
            workspaceRootPath = root; workspaceTodoWorkerDisabled = true;
            const folder = path.join(root, 'folder');
            const nested = path.join(folder, 'nested');
            fs.mkdirSync(nested, { recursive: true });
            const a = path.join(root, 'a.kangaroo');
            const b = path.join(nested, 'b.kangaroo');
            for (const bundle of [a, b]) {
                ensureBundleStructure(bundle);
                writeBundlePackageToPath(bundle, '# Test', null, null, { title: 'Test' });
            }
            renderWorkspaceTree(true);
            const row = getWorkspaceTreeRowElement;
            assert.equal(isEditorReady, false, 'The first click must exercise lazy editor initialization');
            const originalOpen = openBundleFromExternalPath;
            let firstClickFinished;
            const firstClick = new Promise(resolve => { firstClickFinished = resolve; });
            openBundleFromExternalPath = async (...args) => {
                const result = await originalOpen(...args);
                firstClickFinished(result);
                return result;
            };
            row(a).click();
            assert.equal(await firstClick, true, 'The first click must open the document');
            assert.equal(window.currentPath, a);
            assert.equal(getWorkspaceSelectedEntryPath(), a);
            openBundleFromExternalPath = originalOpen;
            row(folder).click();
            assert.ok(row(nested), 'Folder children are ready before the next paint');
            row(nested).click();
            assert.ok(row(b), 'Nested rows are ready together');
            const read = readBundleContentForOpenAsync;
            let started, release;
            const reading = new Promise(resolve => { started = resolve; });
            const gate = new Promise(resolve => { release = resolve; });
            readBundleContentForOpenAsync = async target => {
                if (target === a) { started(); await gate; }
                return read(target);
            };
            let finished;
            const firstOpen = new Promise(resolve => { finished = resolve; });
            const open = openBundleFromExternalPath;
            openBundleFromExternalPath = async (...args) => {
                const result = await open(...args);
                if (args[0] === a) finished(result);
                return result;
            };
            row(a).click();
            await reading;
            row(b).click();
            for (let i = 0; window.currentPath !== b && i < 100; i++) await wait(20);
            assert.equal(window.currentPath, b);
            row(nested).click();
            release();
            assert.equal(await firstOpen, false);
            assert.equal(window.currentPath, b, 'An older read cannot replace the newer document');
            assert.ok(row(nested).classList.contains('active'), 'Folder selection survives the older read');
            assert.equal(row(b), null);
            const many = path.join(root, 'many');
            fs.mkdirSync(many);
            for (let i = 0; i < 170; i++) fs.mkdirSync(path.join(many, String(i)));
            renderWorkspaceTree(true);
            row(many).click();
            assert.ok(workspaceTreeVirtualState, 'Large folders use the virtual tree');
            const panel = document.getElementById('workspace-panel');
            panel.scrollTop = 900;
            const before = panel.scrollTop;
            assert.ok(before > 0);
            renderWorkspaceTree(true);
            assert.equal(panel.scrollTop, before, 'Virtual tree scroll is restored before the next paint');
            const dairy = getDiaryFolderPath();
            assert.ok(fs.statSync(dairy).isDirectory(), 'Dairy exists as a dedicated workspace folder');
            assert.equal(isInsideWorkspaceDiary(path.join(root, 'Dairy2')), false);
            if (processRef.platform === 'win32') assert.ok(isWorkspaceDiaryRootPath(dairy.toLowerCase()));
            const originalAlert = window.alert;
            const notices = [];
            window.alert = message => notices.push(message);
            try {
                const month = path.join(dairy, '2030', '04');
                fs.mkdirSync(month, { recursive: true });
                for (const target of [dairy, month]) {
                    assert.equal(await createBundleInWorkspace(target), false);
                    assert.equal(await createFolderInWorkspace(target), false);
                    assert.equal(await copyWorkspaceEntry(a, target), false);
                    assert.equal(await moveWorkspaceEntry(a, target), false);
                    assert.equal(await importExternalBundlesIntoWorkspace([a], target), false);
                    writeWorkspaceClipboardEntry({ path: a, isBundle: true, isDirectory: true });
                    assert.equal(await pasteWorkspaceEntryFromClipboard(target), false);
                }
                assert.ok(notices.every(message => message.includes('Dairy')));
                assert.equal(await renameWorkspaceEntry(dairy, 'other'), false);
                assert.equal(await moveWorkspaceEntry(dairy, folder), false);
                assert.equal(await deleteWorkspaceEntry({ path: dairy }, { prompt: false }), false);
                assert.ok(fs.existsSync(a));
                assert.deepEqual(fs.readdirSync(month), []);
                assert.ok(await createDiaryBundleForDate(new Date(2030, 3, 4), { revealInWorkspace: false }));
                assert.ok(fs.existsSync(getDiaryBundlePath(new Date(2030, 3, 4))));
                assert.ok(await ensureSomedayBundlePath());
                const legacy = path.join(dairy, '2029-02-03日记.kangaroo');
                ensureBundleStructure(legacy);
                writeBundlePackageToPath(legacy, '# Legacy', null, null, { title: 'Legacy' });
                await migrateLegacyDiaryBundles(root);
                assert.ok(fs.existsSync(path.join(dairy, '2029', '02', path.basename(legacy))));
                assert.ok(!fs.existsSync(legacy));
                expandedWorkspaceEntries.clear();
                renderWorkspaceTree(true);
                const diaryRow = row(dairy);
                assert.equal(diaryRow.draggable, false);
                assert.ok(diaryRow.querySelector('.workspace-node-icon .fa-calendar-days'));
                diaryRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
                for (const id of ['new-bundle', 'new-folder', 'rename', 'duplicate', 'delete']) {
                    assert.equal(document.getElementById('workspace-menu-' + id).style.display, 'none');
                }
            } finally {
                window.alert = originalAlert;
            }
        })()`);
        console.log('Workspace tree switch UI check passed.'); app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
