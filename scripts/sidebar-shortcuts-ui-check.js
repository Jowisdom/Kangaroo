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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-sidebar-shortcuts-'));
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
        await window.webContents.executeJavaScript(String.raw`(async () => {
            const assert = nodeRequire('assert/strict');
            const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
            const press = async (code, extra = {}) => {
                window.dispatchEvent(new KeyboardEvent('keydown', { code, key: code.slice(-1), bubbles: true, cancelable: true, metaKey: IS_MACOS, ctrlKey: !IS_MACOS, ...extra }));
                await wait(60);
            };
            await waitForEditorReady(); await createEmptyTab();
            assert.equal(document.getElementById('timeline-toggle-button'), null, 'Diary sidebar entry is removed');
            assert.equal(document.getElementById('timeline-panel-content'), null, 'Diary sidebar panel is removed');
            localStorage.setItem(SIDEBAR_SHORTCUTS_KEY, JSON.stringify({ ...DEFAULT_SIDEBAR_SHORTCUTS, timeline: 'Primary+4', todo: 'Primary+4' }));
            assert.equal(loadSidebarShortcuts().timeline, undefined, 'Legacy diary shortcut is ignored');
            assert.equal(loadSidebarShortcuts().todo, 'Primary+4', 'Customized todo shortcuts are preserved');
            openSettingsModal(); setSettingsTab('shortcuts');
            assert.equal(document.getElementById('shortcut-timeline'), null, 'Removed sidebar is absent from shortcut settings');
            assert.equal(document.getElementById('settings-feature-timeline'), null, 'Removed sidebar is absent from feature settings');
            closeSettingsModal(); localStorage.removeItem(SIDEBAR_SHORTCUTS_KEY);
            setSidebarTab('workspace'); saveSidebarVisibilityPreference(true);
            await press('Digit1');
            assert.ok(document.body.classList.contains('sidebar-collapsed'), 'Pressing the active workspace shortcut hides the left panel');
            await press('Digit1');
            assert.ok(!document.body.classList.contains('sidebar-collapsed'), 'Pressing again restores the panel');
            await press('Digit2');
            assert.equal(currentSidebarTab, 'search');
            assert.ok(!document.body.classList.contains('sidebar-collapsed'), 'Switching panels keeps the left panel open');
            await wait(100);
            await press('Digit2');
            assert.ok(document.body.classList.contains('sidebar-collapsed'));
            assert.notEqual(document.activeElement, document.getElementById('toolbar-search-input'), 'Closing search removes focus from the hidden input');
            await press('Digit1');
            assert.equal(currentSidebarTab, 'workspace');
            assert.ok(!document.body.classList.contains('sidebar-collapsed'), 'A different shortcut opens the requested panel');
            applyDiaryPanelVisibility(false);
            await press('Digit6');
            assert.equal(currentRightSidebarTab, 'todo'); assert.equal(diaryPanelOpen, true);
            await press('Digit6'); assert.equal(diaryPanelOpen, false);
            await press('Digit7');
            assert.equal(currentRightSidebarTab, 'attachment'); assert.equal(diaryPanelOpen, true);
            await press('Digit6');
            assert.equal(currentRightSidebarTab, 'todo'); assert.equal(diaryPanelOpen, true, 'Switching right panels leaves them open');
            localStorage.setItem(SIDEBAR_SHORTCUTS_KEY, JSON.stringify({ ...DEFAULT_SIDEBAR_SHORTCUTS, todo: 'Primary+Shift+6' }));
            await press('Digit6', { shiftKey: true }); assert.equal(diaryPanelOpen, false, 'Customized shortcuts toggle too');
            await press('Digit6'); assert.equal(diaryPanelOpen, false, 'Old binding no longer triggers');
            const actualCalendar = calendarWorkspace;
            let calendarOpen = false;
            calendarWorkspace = { isOpen: () => calendarOpen, open: async () => { calendarOpen = true; }, close: async () => { calendarOpen = false; } };
            try {
                await press('Digit3'); assert.equal(calendarOpen, true);
                await press('Digit3'); assert.equal(calendarOpen, false, 'Calendar shortcut returns to the editor');
                await press('Digit3'); await press('Digit1');
                assert.equal(calendarOpen, false);
                assert.ok(!document.body.classList.contains('sidebar-collapsed'), 'Leaving calendar for the current panel keeps it open');
                localStorage.setItem(SIDEBAR_SHORTCUTS_KEY, JSON.stringify({ ...DEFAULT_SIDEBAR_SHORTCUTS, timeline: '', todo: 'Primary+4' }));
                currentRightSidebarTab = 'todo'; applyDiaryPanelVisibility(true);
                await press('Digit3'); await press('Digit4');
                assert.equal(calendarOpen, true, 'Toggling the todo panel does not leave the calendar');
                assert.equal(diaryPanelOpen, false, 'Customized todo shortcut closes the visible panel');
                await press('Digit4');
                assert.equal(calendarOpen, true); assert.equal(currentRightSidebarTab, 'todo'); assert.equal(diaryPanelOpen, true);
                await press('Digit7');
                assert.equal(calendarOpen, true); assert.equal(currentRightSidebarTab, 'attachment'); assert.equal(diaryPanelOpen, true, 'Switching right panels keeps the calendar open');
            } finally { calendarWorkspace = actualCalendar; }
        })()`);
        console.log('Sidebar shortcuts UI check passed.'); app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
