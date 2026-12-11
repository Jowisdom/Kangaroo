const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
if (!process.versions.electron) {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename], { env, stdio:'inherit', timeout:60000 });
    if (result.error) console.error(result.error);
    process.exit(result.status == null ? 1 : result.status);
}
const { app, BrowserWindow } = require('electron');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-calendar-scroll-'));
app.setPath('userData', path.join(temp, 'user-data'));
app.setAppPath(root);
app.whenReady().then(async () => {
    BrowserWindow.prototype.show = () => {}; BrowserWindow.prototype.focus = () => {};
    try {
        let window;
        const ready = new Promise((resolve, reject) => {
            const timeout = setTimeout(() => reject(new Error('Application did not load')), 15000);
            app.once('browser-window-created', (_, created) => {
                window = created;
                const loadFile = created.loadFile.bind(created);
                created.loadFile = () => loadFile(path.join(root, 'index.html'));
                created.webContents.once('did-finish-load', () => {clearTimeout(timeout); resolve();});
            });
        });
        require('../main'); await ready;
        await window.webContents.executeJavaScript(String.raw`(async () => {
            const assert = nodeRequire('assert/strict');
            const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
            const workspace = ${JSON.stringify(path.join(temp,'workspace'))};
            fs.mkdirSync(workspace); workspaceRootPath = workspace; workspaceTodoWorkerDisabled = true;
            await waitForEditorReady(); await calendarWorkspace.open();
            document.querySelector('#calendar-workspace [data-view="dayGridMonth"]').click();
            await wait(700);
            const stage = document.querySelector('.calendar-stage');
            const scroller = [...stage.querySelectorAll('.fc-scroller')].find(el => el.querySelector('.fc-daygrid-day[data-date]'));
            assert.ok(scroller, 'Month has a day grid scroller');
            assert.ok(scroller.scrollHeight > scroller.clientHeight * 2, 'Multiple months are scrollable');
            const start = scroller.scrollTop;
            assert.ok(start > 0, 'Current month starts inside buffered range');
            const e = new WheelEvent('wheel', {deltaY:50, bubbles:true, cancelable:true});
            scroller.dispatchEvent(e); assert.equal(e.defaultPrevented, false, 'Month wheel keeps native scrolling');
            scroller.scrollTop += 80; await wait(120);
            assert.ok(scroller.scrollTop > start, 'Small scroll moves the grid without jumping a whole month');
            const nav = document.querySelector('#calendar-workspace [data-action="next"]'); nav.click(); await wait(400);
            assert.ok(stage.querySelector('.fc-daygrid-day[data-date]'), 'Month navigation keeps the grid available');
            const activeScroller = [...stage.querySelectorAll('.fc-scroller')].find(el => el.querySelector('.fc-daygrid-day[data-date]'));
            activeScroller.scrollTop = activeScroller.scrollHeight; await wait(400);
            const refreshed = [...stage.querySelectorAll('.fc-scroller')].find(el => el.querySelector('.fc-daygrid-day[data-date]'));
            assert.ok(refreshed.scrollTop > 0 && refreshed.scrollTop + refreshed.clientHeight < refreshed.scrollHeight - 10, 'Scrolling beyond the buffer recenters without hitting a hard stop');
        })()`);
        fs.writeFileSync(path.join(temp,'month.png'), (await window.webContents.capturePage()).toPNG());
        console.log('Calendar month scroll check passed:',temp); app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
