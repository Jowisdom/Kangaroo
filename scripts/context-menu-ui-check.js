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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-menu-ui-'));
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
            await waitForEditorReady();
            const workspace = ${JSON.stringify(path.join(temp, 'workspace'))};
            fs.mkdirSync(workspace); setWorkspaceRoot(workspace);
            applyTheme('light-snow');
            const event = { clientX: window.innerWidth - 2, clientY: window.innerHeight - 2 };
            showWorkspaceContextMenu(event, { path: workspace, allowOpenBundle:true, allowCreate:true, allowCreateFolder:true, allowRename:true, allowDuplicate:true, allowDelete:true, createLabel:'新建测试文档' });
            const menu = document.getElementById('workspace-context-menu');
            const visibleButtons = () => Array.from(menu.querySelectorAll(':scope > button')).filter(button => getComputedStyle(button).display !== 'none');
            const visible = visibleButtons();
            assert.equal(visible.length, 7);
            assert.equal(document.getElementById('workspace-menu-new-bundle').textContent, '新建测试文档');
            assert.equal(menu.querySelectorAll(':scope > .context-menu-separator').length, 2, 'Visible actions have two meaningful groups');
            assert.ok(visible.every(button => button.dataset.menuIcon && getComputedStyle(button, '::before').content !== 'none'), 'Every action has an icon');
            assert.ok(parseFloat(getComputedStyle(visible[0]).borderRadius) > 0, 'Menu rows are rounded');
            const bounds = menu.getBoundingClientRect();
            assert.ok(bounds.right <= innerWidth && bounds.bottom <= innerHeight, 'Menu stays inside the window');
            const danger = document.getElementById('workspace-menu-delete');
            assert.equal(danger.dataset.menuDanger, 'true');
            assert.notEqual(getComputedStyle(danger, '::before').color, getComputedStyle(visible[0], '::before').color, 'Delete icon uses the danger color');
            hideWorkspaceContextMenu();
            showWorkspaceContextMenu({ clientX:100, clientY:100 }, { path: workspace });
            assert.equal(menu.querySelectorAll(':scope > .context-menu-separator').length, 0, 'Hidden actions do not leave empty separators');
            applyLocalizedChromeText();
            assert.ok(document.getElementById('workspace-menu-new-bundle').dataset.menuIcon, 'Localization preserves icons');
            hideWorkspaceContextMenu();
            const groups = document.querySelectorAll('.attachment-context-menu, .preview-image-context-menu, .tab-context-menu');
            for (const group of groups) for (const button of group.querySelectorAll(':scope > button')) assert.ok(button.dataset.menuIcon, group.id + ' action has an icon');
            applyTheme('dark-ocean');
            showWorkspaceContextMenu({ clientX:100, clientY:100 }, { path: workspace, allowOpenBundle:true, allowCreate:true, allowCreateFolder:true, allowRename:true, allowDuplicate:true, allowDelete:true });
            assert.notEqual(getComputedStyle(menu).backgroundColor, 'rgba(0, 0, 0, 0)');
            hideWorkspaceContextMenu(); applyTheme('light-snow');
            showWorkspaceContextMenu({ clientX:150, clientY:110 }, { path: workspace, allowOpenBundle:true, allowCreate:true, allowCreateFolder:true, allowRename:true, allowDuplicate:true, allowDelete:true });
            document.getElementById('workspace-menu-open-bundle').classList.add('active');
            await wait(100);
        })()`);
        const screenshot = path.join(temp, 'menus.png');
        fs.writeFileSync(screenshot, (await window.webContents.capturePage()).toPNG());
        console.log(`Context menu UI check passed. Screenshot: ${screenshot}`);
        app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
