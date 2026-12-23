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
                window.dispatchEvent(new KeyboardEvent('keydown', { code, shiftKey: code.startsWith('Key'), key: code.slice(-1), bubbles: true, cancelable: true, metaKey: IS_MACOS, ctrlKey: !IS_MACOS, ...extra }));
                await wait(60);
            };
            await waitForEditorReady(); await createEmptyTab();
            assert.equal(document.getElementById('timeline-toggle-button'), null, 'Diary sidebar entry is removed');
            assert.equal(document.getElementById('timeline-panel-content'), null, 'Diary sidebar panel is removed');
            localStorage.setItem(SIDEBAR_SHORTCUTS_KEY, JSON.stringify({ timeline: 'Primary+7', todo: 'Primary+7', workspace: 'Primary+1' }));
            assert.equal(loadSidebarShortcuts().timeline, undefined, 'Legacy diary shortcut is ignored');
            assert.equal(loadSidebarShortcuts().todo, 'Primary+7', 'Customized todo shortcuts are preserved');
            assert.equal(loadSidebarShortcuts().workspace, 'Primary+Shift+E', 'Ignore old bindings that conflict with headings');
            localStorage.removeItem(SIDEBAR_SHORTCUTS_KEY);
            openSettingsModal(); setSettingsTab('sidebars');
            const change = (id, value) => {
                const control = document.getElementById('shortcut-' + id);
                assert.ok(control.checkVisibility());
                control.value = value;
                control.dispatchEvent(new Event('change', { bubbles: true }));
            };
            change('todo', 'Primary+Shift+A');
            assert.equal(document.getElementById('shortcut-attachment').value, 'Primary+Shift+J', 'Swap duplicate assignments');
            assert.equal(loadSidebarShortcuts().todo, 'Primary+Shift+J', 'Changing a draft does not save it');
            assert.equal(document.getElementById('shortcut-timeline'), null, 'Removed sidebar is absent from shortcut settings');
            assert.equal(document.getElementById('settings-feature-timeline'), null, 'Removed sidebar is absent from feature settings');
            closeSettingsModal(); localStorage.removeItem(SIDEBAR_SHORTCUTS_KEY);
            setSidebarTab('workspace'); saveSidebarVisibilityPreference(true);
            await press('Digit1');
            await press('KeyE', { isComposing: true });
            await press('KeyE', { repeat: true });
            assert.ok(!document.body.classList.contains('sidebar-collapsed'), 'Do not claim heading, composition or repeated keys');
            await press('KeyE');
            assert.ok(document.body.classList.contains('sidebar-collapsed'), 'Pressing the active workspace shortcut hides the left panel');
            await press('KeyE');
            assert.ok(!document.body.classList.contains('sidebar-collapsed'), 'Pressing again restores the panel');
            await press('KeyF');
            assert.equal(currentSidebarTab, 'search');
            assert.ok(!document.body.classList.contains('sidebar-collapsed'), 'Switching panels keeps the left panel open');
            await wait(100);
            const search = document.getElementById('toolbar-search-input');
            assert.equal(document.activeElement, search);
            search.value = '草稿';
            search.dispatchEvent(new Event('input', { bubbles: true }));
            const request = toolbarSearchRequestToken;
            await press('KeyF');
            assert.ok(toolbarSearchRequestToken > request && !toolbarSearchRenderTimer);
            assert.equal(getActiveTab().searchQuery, '草稿');
            assert.ok(document.body.classList.contains('sidebar-collapsed'));
            assert.notEqual(document.activeElement, document.getElementById('toolbar-search-input'), 'Closing search removes focus from the hidden input');
            await press('KeyE');
            assert.equal(currentSidebarTab, 'workspace');
            assert.ok(!document.body.classList.contains('sidebar-collapsed'), 'A different shortcut opens the requested panel');
            focusToolbarSearch();
            assert.equal(document.activeElement, search);
            assert.equal(search.value, '草稿');
            search.dispatchEvent(new KeyboardEvent('keydown', { key:'Escape', isComposing:true, bubbles:true }));
            assert.equal(document.activeElement, search);
            await press('KeyE');
            applyDiaryPanelVisibility(false);
            await press('KeyJ');
            assert.equal(currentRightSidebarTab, 'todo'); assert.equal(diaryPanelOpen, true);
            await press('KeyJ'); assert.equal(diaryPanelOpen, false);
            await press('KeyA');
            assert.equal(currentRightSidebarTab, 'attachment'); assert.equal(diaryPanelOpen, true);
            await press('KeyJ');
            assert.equal(currentRightSidebarTab, 'todo'); assert.equal(diaryPanelOpen, true, 'Switching right panels leaves them open');
            openSettingsModal(); setSettingsTab('sidebars');
            await press('KeyJ'); assert.equal(diaryPanelOpen, true, 'Settings must not toggle panels');
            change('todo', 'Primary+9');
            await handleSaveSettings();
            assert.equal(loadSidebarShortcuts().todo, 'Primary+9');
            assert.equal(document.getElementById('todo-toggle-button').getAttribute('aria-keyshortcuts'), IS_MACOS ? 'Meta+9' : 'Control+9');
            await press('Digit9'); assert.equal(diaryPanelOpen, false, 'Customized shortcuts toggle too');
            await press('KeyJ'); assert.equal(diaryPanelOpen, false, 'Old binding no longer triggers');
            const actualCalendar = calendarWorkspace;
            let calendarOpen = false;
            calendarWorkspace = { isOpen: () => calendarOpen, open: async () => { calendarOpen = true; }, close: async () => { calendarOpen = false; } };
            try {
                await press('KeyK'); assert.equal(calendarOpen, true);
                await press('KeyK'); assert.equal(calendarOpen, false, 'Calendar shortcut returns to the editor');
                await press('KeyK'); await press('KeyE');
                assert.equal(calendarOpen, false);
                assert.ok(!document.body.classList.contains('sidebar-collapsed'), 'Leaving calendar for the current panel keeps it open');
                assert.equal(loadSidebarShortcuts().todo, 'Primary+9');
                currentRightSidebarTab = 'todo'; applyDiaryPanelVisibility(true);
                await press('KeyK'); await press('Digit9');
                assert.equal(calendarOpen, true, 'Toggling the todo panel does not leave the calendar');
                assert.equal(diaryPanelOpen, false, 'Customized todo shortcut closes the visible panel');
                await press('Digit9');
                assert.equal(calendarOpen, true); assert.equal(currentRightSidebarTab, 'todo'); assert.equal(diaryPanelOpen, true);
                await press('KeyA');
                assert.equal(calendarOpen, true); assert.equal(currentRightSidebarTab, 'attachment'); assert.equal(diaryPanelOpen, true, 'Switching right panels keeps the calendar open');
            } finally { calendarWorkspace = actualCalendar; }
        })()`);
        console.log('Sidebar shortcuts UI check passed.'); app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
