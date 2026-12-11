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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-diary-folders-'));
app.setPath('userData', path.join(temp, 'user-data'));
app.setAppPath(root);
app.whenReady().then(async () => {
    BrowserWindow.prototype.show = () => {};
    BrowserWindow.prototype.focus = () => {};
    try {
        let window;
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
        await window.webContents.executeJavaScript(String.raw`(async () => {
            const assert = nodeRequire('assert/strict');
            const workspace = ${JSON.stringify(path.join(temp, 'workspace'))};
            fs.mkdirSync(workspace, { recursive: true }); workspaceRootPath = workspace; workspaceTodoWorkerDisabled = true;
            await waitForEditorReady();
            const diaryRoot = path.join(workspace, 'Dairy'); fs.mkdirSync(diaryRoot);
            const legacy = path.join(diaryRoot, '2030-04-03日记.kangaroo');
            ensureBundleStructure(legacy); writeBundlePackageToPath(legacy, buildDefaultBundleContent('2030-04-03日记'), null, null, {title:'2030-04-03日记'});
            assert.ok(getDiaryBundlePathsForDate(new Date(2030,3,3)).includes(legacy));
            await migrateLegacyDiaryBundles(workspace);
            const migrated = path.join(diaryRoot, '2030', '04', '2030-04-03日记.kangaroo');
            assert.ok(fs.existsSync(migrated)); assert.ok(!fs.existsSync(legacy));
            const newDiary = await ensureCalendarDiaryBundle('2031-01-05');
            assert.equal(newDiary, path.join(diaryRoot, '2031', '01', '2031-01-05日记.kangaroo'));
            assert.equal(await ensureCalendarDiaryBundle('2031-01-05'), newDiary);
            const collision = path.join(diaryRoot, '2032-02-03日记.kangaroo');
            ensureBundleStructure(collision); writeBundlePackageToPath(collision, buildDefaultBundleContent('old'), null, null, {title:'old'});
            const existing = path.join(diaryRoot, '2032', '02', '2032-02-03日记.kangaroo');
            fs.mkdirSync(path.dirname(existing), {recursive:true}); ensureBundleStructure(existing); writeBundlePackageToPath(existing, buildDefaultBundleContent('new'), null, null, {title:'new'});
            await migrateLegacyDiaryBundles(workspace); assert.ok(fs.existsSync(collision)); assert.ok(fs.existsSync(existing));
            const fakePath = path.join(workspace, 'DairyArchive', '2033-03-03日记.kangaroo');
            fs.mkdirSync(path.dirname(fakePath), {recursive:true}); ensureBundleStructure(fakePath);
            writeBundlePackageToPath(fakePath, buildDefaultBundleContent('other'), null, null, {title:'other'});
            const stalePath = path.join(diaryRoot, '2033', '03', '2033-03-04日记.kangaroo');
            const originalRows = getWorkspaceDocumentMetaRows;
            getWorkspaceDocumentMetaRows = () => [
                { bundlePath: fakePath, relativeFolder:'DairyArchive' },
                { bundlePath: stalePath, relativeFolder:'Dairy/2033/03' }
            ];
            assert.deepEqual(getDiaryBundlePathsForDate(new Date(2033,2,3)), [], 'Nearby folders must not be treated as Dairy');
            assert.deepEqual(getDiaryBundlePathsForDate(new Date(2033,2,4)), [], 'Missing indexed diaries must not be returned');
            assert.equal(getDiaryDateKeys().has('2033-03-03'), false);
            assert.equal(getDiaryDateKeys().has('2033-03-04'), false);
            getWorkspaceDocumentMetaRows = originalRows;
        })()`);
        console.log('Diary folder migration check passed.'); app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
