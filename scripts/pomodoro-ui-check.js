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
const { app, BrowserWindow, screen } = require('electron');
const assert = require('assert/strict');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-pomodoro-'));
app.setPath('userData', path.join(temp, 'user-data'));
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
app.whenReady().then(async () => {
    let main;
    BrowserWindow.prototype.show = () => {};
    BrowserWindow.prototype.focus = () => {};
    try {
        const ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Application did not load')), 15000);
            app.once('browser-window-created', (_, created) => {
                main = created;
                const loadFile = created.loadFile.bind(created);
                created.loadFile = () => loadFile(path.join(root, 'index.html'));
                created.webContents.once('did-finish-load', () => { clearTimeout(timer); resolve(); });
            });
        });
        require('../main'); await ready;
        const run = code => main.webContents.executeJavaScript(code);
        const overlay = async () => {
            for (let i = 0; i < 100; i++) {
                const child = BrowserWindow.getAllWindows().find(win => win !== main && !win.isDestroyed());
                if (child && !child.webContents.isLoading()) { await wait(100); return child; }
                await wait(50);
            }
            throw new Error('Break window did not appear');
        };
        const dockWasVisible = process.platform === 'darwin' && app.dock.isVisible();
        await run(`(async()=>{ await waitForEditorReady(); localStorage.removeItem(POMODORO_HISTORY_KEY); startPomodoroWork(); pomodoroState.endsAt=Date.now()-1; await tickPomodoroState(); })()`);
        let child = await overlay();
        if (dockWasVisible) assert.equal(app.dock.isVisible(), false, 'The full-screen interruption temporarily hides the Dock icon');
        assert.deepEqual(child.getBounds(), screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).bounds);
        assert.equal(await child.webContents.executeJavaScript(`document.querySelectorAll('[data-action]').length`), 4);
        assert.equal(await run(`loadPomodoroHistory().length`), 1);
        await child.webContents.executeJavaScript(`document.querySelector('[data-action="snooze"]').click()`); await wait(150);
        if (dockWasVisible) {
            for (let i = 0; i < 20 && !app.dock.isVisible(); i++) await wait(100);
            assert.equal(app.dock.isVisible(), true, 'The Dock icon returns after the interruption closes');
        }
        assert.equal(await run(`pomodoroState.phase`), 'work-snooze');
        await run(`(async()=>{pomodoroState.endsAt=Date.now()-1; await tickPomodoroState()})()`);
        child = await overlay(); assert.equal(await run(`loadPomodoroHistory().length`), 1);
        await child.webContents.executeJavaScript(`document.querySelector('[data-action="start-break"]').click()`); await wait(150);
        assert.equal(await run(`pomodoroState.phase`), 'break');
        assert.equal(await child.webContents.executeJavaScript(`document.getElementById('countdown').hidden`), false);
        fs.writeFileSync(path.join(temp, 'break.png'), (await child.webContents.capturePage()).toPNG());
        await child.webContents.executeJavaScript(`document.querySelector('[data-action="continue"]').click()`); await wait(150);
        assert.equal(await run(`pomodoroState.phase`), 'work');
        await run(`(async()=>{pomodoroState.endsAt=Date.now()-1; await tickPomodoroState()})()`);
        child = await overlay(); assert.equal(await run(`loadPomodoroHistory().length`), 2);
        await child.webContents.executeJavaScript(`document.querySelector('[data-action="stop"]').click()`); await wait(150);
        assert.equal(await run(`pomodoroState.phase`), 'idle');
        await run(`(async()=>{
            const original = window.createTomatoDial;
            window.pomodoroDrawCount = 0;
            window.createTomatoDial = canvas => {
                const draw = original(canvas);
                return value => { window.pomodoroDrawCount++; draw(value); };
            };
            diaryPanelOpen=false;setSidebarTab('pomodoro');renderPomodoroPanel();
            await new Promise(r=>setTimeout(r,100));
        })()`);
        const initialDrawCount = await run(`window.pomodoroDrawCount`);
        await wait(350);
        assert.equal(await run(`window.pomodoroDrawCount`), initialDrawCount, 'An idle dial does not redraw continuously');
        await run(`document.querySelector('[data-pomodoro-clock]').tomatoDrawDial(24.5)`);
        assert.equal(await run(`window.pomodoroDrawCount`), initialDrawCount + 1, 'A timer update draws the dial once');
        await wait(350);
        assert.equal(await run(`window.pomodoroDrawCount`), initialDrawCount + 1, 'A timer update does not start a continuous redraw');
        assert.deepEqual(await run(`getPomodoroStats().days.map(d=>d.count).slice(-1)`), [2]);
        assert.equal(await run(`document.querySelectorAll('.pomodoro-stats-day').length`), 7);
        await run(`(() => {
            const dial = document.querySelector('.pomodoro-reference-dial');
            dial.setPointerCapture = () => {}; dial.hasPointerCapture = () => true;
            const fire = (type, x) => dial.dispatchEvent(new PointerEvent(type, { bubbles:true, pointerId:1, button:0, clientX:x }));
            fire('pointerdown', 100); fire('pointermove', 145); fire('pointerup', 145);
        })()`);
        await wait(150);
        assert.ok(await run(`pomodoroState.workMinutes < 25`), 'Dragging right rotates the dial in the same direction as the pointer');
        const previousMinutes = await run(`pomodoroState.workMinutes`);
        await run(`document.querySelector('.pomodoro-reference-dial').dispatchEvent(new KeyboardEvent('keydown', { key:'ArrowRight', bubbles:true, cancelable:true }))`);
        assert.equal(await run(`pomodoroState.workMinutes`), previousMinutes + 1, 'The dial changes by one minute and keeps that value after rendering');
        await run(`(() => {
            const today = new Date(); today.setHours(12,0,0,0);
            const yesterday = new Date(today); yesterday.setDate(today.getDate()-1);
            localStorage.setItem(POMODORO_HISTORY_KEY, JSON.stringify([
                {id:'today', completedAt:Math.min(Date.now(),today.getTime()), minutes:25},
                {id:'yesterday', completedAt:yesterday.getTime(), minutes:35}
            ]));
            renderPomodoroPanel();
        })()`);
        assert.equal(await run(`document.querySelector('.pstats-metric strong').textContent.trim()`), '1');
        assert.ok((await run(`document.querySelectorAll('.pstats-metric strong')[2].textContent`)).includes('2'), 'Streak includes consecutive days');
        await run(`document.querySelector('[data-period="week"]').click()`);
        assert.equal(await run(`document.querySelector('[data-period="week"]').getAttribute('aria-pressed')`), 'true');
        await run(`(() => {const s=document.querySelector('.pstats-select');s.value='30';s.dispatchEvent(new Event('change',{bubbles:true}));})()`);
        assert.equal(await run(`document.querySelectorAll('.pstats-chart-day').length`), 30);
        const originalMonth = await run(`document.querySelector('.pstats-month-nav strong').textContent`);
        await run(`document.querySelector('.pstats-month-nav [data-month="-1"]').click()`);
        assert.notEqual(await run(`document.querySelector('.pstats-month-nav strong').textContent`), originalMonth);
        await run(`document.querySelector('.pstats').scrollIntoView({block:'start'})`);
        fs.writeFileSync(path.join(temp, 'statistics.png'), (await main.webContents.capturePage()).toPNG());
        fs.writeFileSync(path.join(temp, 'sidebar.png'), (await main.webContents.capturePage()).toPNG());
        console.log(`Pomodoro UI check passed. Screenshots: ${temp}`);
        app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
