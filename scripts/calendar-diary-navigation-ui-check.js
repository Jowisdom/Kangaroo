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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-calendar-navigation-'));
app.setPath('userData', path.join(temp, 'user-data'));
app.setAppPath(root);
app.whenReady().then(async () => {
    BrowserWindow.prototype.show = () => {};
    BrowserWindow.prototype.focus = () => {};
    try {
        const ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Application did not load')), 15000);
            app.once('browser-window-created', (_, win) => {
                win.webContents.setBackgroundThrottling(false);
                const load = win.loadFile.bind(win);
                win.loadFile = () => load(path.join(root, 'index.html'));
                win.webContents.once('did-finish-load', () => { clearTimeout(timer); resolve(win); });
            });
        });
        require('../main');
        const win = await ready;
        win.webContents.setBackgroundThrottling(false);
        await win.webContents.executeJavaScript(String.raw`(async () => {
            const assert = nodeRequire('assert/strict');
            const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
            await wait(800);
            const root = ${JSON.stringify(path.join(temp, 'workspace'))};
            fs.mkdirSync(root, { recursive: true });
            workspaceRootPath = root;
            workspaceTodoWorkerDisabled = true;
            await waitForEditorReady();
            const day = new Date(2030, 3, 4, 12);
            assert.ok(await createDiaryBundleForDate(day, { revealInWorkspace: false }));
            for (let i = 0; i < 60; i++) fs.mkdirSync(path.join(root, 'folder-' + i));
            expandedWorkspaceEntries.clear();
            pendingWorkspaceRevealPath = null;
            setSidebarTab('workspace');
            applySidebarVisibility(true);
            invalidateWorkspaceStructureCaches();
            workspaceTreeRenderVersion += 1;
            renderWorkspaceTree(true);
            await wait(300);
            const panel = document.getElementById('workspace-panel');
            panel.scrollTop = 300;
            assert.ok(panel.scrollTop > 0);
            for (const date of ['2030-04-04', '2030-04-12']) {
                const before = [...expandedWorkspaceEntries].sort();
                const scroll = panel.scrollTop;
                await calendarWorkspace.open();
                await wait(500);
                calendarWorkspace.calendar.changeView('calendarMonthFlow');
                calendarWorkspace.calendar.gotoDate(date);
                await wait(300);
                let marker = null;
                for (let attempt = 0; attempt < 100 && !marker; attempt++) {
                    marker = document.querySelector('.fc-daygrid-day[data-date="' + date + '"] .calendar-diary-marker');
                    if (!marker) await wait(50);
                }
                assert.ok(marker, 'Calendar diary marker is ready for ' + date);
                marker.dispatchEvent(new MouseEvent('dblclick', { bubbles: true, cancelable: true }));
                const expected = getDiaryBundlePath(new Date(date + 'T12:00:00'));
                for (let i = 0; i < 100 && (calendarWorkspace.isOpen() || window.currentPath !== expected); i++) await wait(20);
                await wait(300);
                assert.equal(calendarWorkspace.isOpen(), false);
                assert.equal(window.currentPath, expected);
                assert.ok(fs.existsSync(expected));
                assert.deepEqual([...expandedWorkspaceEntries].sort(), before);
                assert.equal(panel.scrollTop, scroll);
                assert.equal(pendingWorkspaceRevealPath, null);
            }
        })()`);
        console.log('Calendar diary navigation UI check passed.'); app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
