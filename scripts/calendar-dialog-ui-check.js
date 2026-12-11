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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-calendar-dialog-'));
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
            const workspace = ${JSON.stringify(path.join(temp, 'workspace'))};
            fs.mkdirSync(workspace); workspaceRootPath = workspace; workspaceTodoWorkerDisabled = true;
            await waitForEditorReady(); applyTheme('light-snow');
            await calendarWorkspace.open(); calendarWorkspace.openNewForDate('2031-05-12'); await wait(100);
            const dialog = document.getElementById('calendar-todo-dialog');
            assert.ok(dialog.open);
            assert.equal(dialog.querySelector('[name="startDate"]').value, '2031-05-12');
            assert.ok(dialog.querySelector('[name="startTime"]').disabled);
            assert.equal(dialog.querySelectorAll('.calendar-color-swatch').length, 9);
            assert.ok(dialog.querySelector('[name="color"]'), 'Custom colors remain available');
            const box = dialog.getBoundingClientRect();
            assert.ok(box.left >= 0 && box.right <= innerWidth && box.top >= 0 && box.bottom <= innerHeight);
            const color = dialog.querySelector('.calendar-color-swatch'); color.click();
            assert.equal(color.getAttribute('aria-pressed'), 'true');
            dialog.querySelector('[name="title"]').value = '我的待办事项';
            dialog.querySelector('[name="allDay"]').click();
            assert.equal(dialog.querySelector('[name="startTime"]').disabled, false);
        })()`);
        const light = path.join(temp, 'calendar-dialog-light.png');
        fs.writeFileSync(light, (await window.webContents.capturePage()).toPNG());
        await window.webContents.executeJavaScript(String.raw`(async () => {
            const assert = nodeRequire('assert/strict');
            document.getElementById('calendar-todo-dialog').close();
            const todo = await createCalendarTodo('WSK/PETS5英语等级考试', { startDate:'2031-05-12', endDate:'2031-05-12', allDay:false, startTime:'10:37', endTime:'11:37', reminderMinutes:null, color:'#a873e9' });
            calendarWorkspace.openTodoSettings(todo);
            const dialog = document.getElementById('calendar-todo-dialog');
            assert.ok(dialog.open);
            for (const name of ['project', 'open', 'locate-calendar', 'clear', 'delete']) assert.equal(dialog.querySelector('[data-dialog="' + name + '"]').hidden, false, name + ' action is available for an existing todo');
            assert.equal(dialog.querySelector('[name="checked"]').disabled, false);
            await new Promise(resolve => setTimeout(resolve, 120));
        })()`);
        const editing = path.join(temp, 'calendar-dialog-edit.png');
        fs.writeFileSync(editing, (await window.webContents.capturePage()).toPNG());
        await window.webContents.executeJavaScript(`(async () => { applyTheme('dark-ocean'); await new Promise(resolve => setTimeout(resolve, 150)); })()`);
        const dark = path.join(temp, 'calendar-dialog-dark.png');
        fs.writeFileSync(dark, (await window.webContents.capturePage()).toPNG());
        window.setContentSize(600, 640);
        await window.webContents.executeJavaScript(String.raw`(async () => {
            const assert = nodeRequire('assert/strict'); await new Promise(resolve => setTimeout(resolve, 100));
            const dialog = document.getElementById('calendar-todo-dialog');
            const box = dialog.getBoundingClientRect();
            assert.ok(box.top >= 0 && box.bottom <= innerHeight, 'Dialog fits a small window');
            dialog.scrollTop = dialog.scrollHeight;
            const save = dialog.querySelector('[type="submit"]').getBoundingClientRect();
            assert.ok(save.bottom <= box.bottom + 1 && save.top >= box.top, 'Save stays reachable');
        })()`);
        console.log(`Calendar dialog UI check passed. Light: ${light} Edit: ${editing} Dark: ${dark}`);
        app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
