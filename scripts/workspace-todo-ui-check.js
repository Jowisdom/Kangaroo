const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
if (!process.versions.electron) {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename], { env, stdio: 'inherit', timeout: 45000 });
    if (result.error) console.error(result.error);
    process.exit(result.status == null ? 1 : result.status);
}
const { app, BrowserWindow } = require('electron');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-todo-ui-'));
app.setPath('userData', path.join(temp, 'user-data'));
app.setAppPath(root);
app.whenReady().then(async () => {
    let window;
    BrowserWindow.prototype.show = () => {};
    BrowserWindow.prototype.focus = () => {};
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
        require('../main');
        await ready;
        const result = await window.webContents.executeJavaScript(String.raw`(async () => {
            const assert = nodeRequire('assert/strict');
            const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
            await wait(1200);
            const container = document.getElementById('todo-container');
            const root = ${JSON.stringify(temp)};
            workspaceRootPath = root;
            workspaceTodoWorkerDisabled = true;
            window.currentPath = null;
            workspaceTodoWorkerRowsCacheRoot = path.resolve(root);
            workspaceTodoWorkerRowsCacheDirty = false;
            workspaceTodoWorkerRowsCacheVersion = 1;
            workspaceTodoWorkerRowsCache = Array.from({ length: 500 }, (_, i) => ({
                relativeFolder: '', bundlePath: path.join(root, 'large.kangaroo'), documentTitle: 'Large',
                text: 'Task ' + i, lineNumber: i + 1, kindIndex: i, documentOrder: 0, checked: i % 5 === 0
            }));
            updateTodoPanelSettings({ view: 'date', dateFilter: 'unfinished', sort: 'position', hideCompleted: false });
            assert.equal(loadTodoPanelSettings().scope, 'workspace');
            const firstCount = container.querySelectorAll('.todo-item').length;
            assert.ok(firstCount < 400, 'A large document must not render in one turn');
            let heartbeat = false;
            setTimeout(() => { heartbeat = true; }, 0);
            for (let i = 0; i < 300 && container.querySelectorAll('.todo-item').length < 400; i++) await wait(20);
            assert.ok(heartbeat, 'The event loop must remain responsive during rendering');
            assert.equal(container.querySelectorAll('.todo-item').length, 400, 'Completed todos should be hidden');
            document.querySelector('[data-todo-date="completed"]').click();
            for (let i = 0; i < 300 && container.querySelectorAll('.todo-item').length < 100; i++) await wait(20);
            assert.equal(container.querySelectorAll('.todo-item').length, 100, 'Completed category must include completed tasks');
            document.querySelector('[data-todo-view="document"]').click();
            await wait(300);
            assert.equal(loadTodoPanelSettings().scope, 'document');
            assert.ok(!container.dataset.renderKey.startsWith('todo::workspace'), 'Old batches must not replace the current document view');
            // Exercise the first-load reconciliation path with the real worker.
            const actualRoot = path.join(root, 'workspace');
            fs.mkdirSync(actualRoot, { recursive: true });
            for (let i = 0; i < 80; i++) {
                const bundle = path.join(actualRoot, 'Note ' + i + '.kangaroo');
                fs.mkdirSync(bundle);
                fs.writeFileSync(path.join(bundle, 'text.md'), '# Note ' + i + '\n\n- [ ] Task ' + i + '\n');
                fs.writeFileSync(path.join(bundle, 'document.json'), JSON.stringify({ type: 'doc', content: [{ type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: false }, content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Task ' + i }] }] }] }] }));
            }
            workspaceRootPath = actualRoot;
            workspaceTodoWorkerDisabled = false;
            workspaceDatabaseNeedsReconcile = true;
            resetWorkspaceTodoWorkerRowsCache(actualRoot);
            const originalReconcile = reconcileWorkspaceDatabaseWithFilesystem;
            reconcileWorkspaceDatabaseWithFilesystem = () => { throw new Error('Synchronous reconciliation must not run'); };
            diaryPanelOpen = true;
            currentRightSidebarTab = 'todo';
            updateTodoPanelSettings({ view: 'date', dateFilter: 'unfinished', sort: 'position', hideCompleted: false });
            scheduleWorkspaceDatabaseReconcile(actualRoot, { delay: 0 });
            let ticked = false;
            setTimeout(() => { ticked = true; }, 0);
            for (let i = 0; i < 500 && workspaceDatabaseNeedsReconcile; i++) await wait(20);
            assert.ok(ticked, 'First-load reconciliation must leave the UI responsive');
            assert.equal(workspaceDatabaseNeedsReconcile, false, 'The real worker must finish reconciliation');
            for (let i = 0; i < 500 && container.querySelectorAll('.todo-item').length < 80; i++) await wait(20);
            assert.equal(container.querySelectorAll('.todo-item').length, 80, 'Newly indexed todos must appear');
            reconcileWorkspaceDatabaseWithFilesystem = originalReconcile;
            return { firstCount, rendered: 500, indexed: 80 };
        })()`);
        console.log('Workspace todo UI check passed:', result);
    } catch (error) {
        console.error(error);
        process.exitCode = 1;
    } finally {
        if (window && !window.isDestroyed()) window.destroy();
        fs.rmSync(temp, { recursive: true, force: true });
        app.exit(process.exitCode || 0);
    }
});
