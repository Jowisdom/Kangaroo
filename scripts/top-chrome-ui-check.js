const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert/strict');
const { spawnSync } = require('child_process');
if (!process.versions.electron) {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename, ...process.argv.slice(2)], { env, stdio: 'inherit', timeout: process.argv.includes('--manual') ? 900000 : 90000 });
    process.exit(result.status ?? 1);
}
const { app, BrowserWindow } = require('electron');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-top-chrome-'));
const workspace = path.join(temp, '00 KangarooNotes');
fs.mkdirSync(workspace);
for (const name of ['项目计划', '会议记录', '资料与附件']) {
    const folder = path.join(workspace, name + '.kangaroo');
    fs.mkdirSync(path.join(folder, 'attachments'), { recursive: true });
    fs.writeFileSync(path.join(folder, 'text.md'), '# ' + name + '\n\n整理思路，专注写作。');
}
app.setPath('userData', path.join(temp, 'profile')); app.setAppPath(root);
const manual = process.argv.includes('--manual');
if (!manual) BrowserWindow.prototype.show = () => {};
const wait = ms => new Promise(r => setTimeout(r, ms));
const timeout = setTimeout(() => app.exit(1), manual ? 880000 : 85000);
app.once('browser-window-created', (_, win) => {
    win.webContents.on('console-message', (_e, level, message) => { if (level >= 3) console.error(message); });
    win.webContents.once('did-finish-load', async () => {
        const evaluate = async source => {
            const result = await win.webContents.executeJavaScript(`Promise.resolve().then(() => (${source})).catch(e => ({ failure: e.stack }))`);
            if (result?.failure) throw new Error(result.failure);
            return result;
        };
        try {
            if (!manual) {
                await win.webContents.insertCSS('* { transition: none !important; animation: none !important; }');
                // ResizeObserver/rAF require a rendered window; keep this isolated test invisible.
                win.setOpacity(0); win.showInactive(); await wait(300);
            }
            if (manual) await wait(1000);
            await evaluate(`(async () => {
                await waitForEditorReady(); applyAppLanguage('zh'); applyLocalizedChromeText(); applyTheme('light-luoxiaohei');
                workspaceRootPath = ${JSON.stringify(workspace)};
                invalidateWorkspaceStructureCaches(); renderWorkspaceTree(true);
                applySidebarVisibility(true); toggleRightSidebarTab('attachment'); applyDiaryPanelVisibility(true);
                for (const name of ['项目计划','会议记录','资料与附件']) await openBundleFromExternalPath(nodeRequire('path').join(workspaceRootPath,name+'.kangaroo'), {skipConfirm:true});
                window.chromeTest = { a: nodeRequire('assert/strict'), originalConfirm: confirmUnsavedChanges };
            })()`);
            win.setSize(1400, 850); await wait(600);
            console.log('CHROME TEST', temp);
            if (manual) { win.show(); win.focus(); win.setTitle('Kangaroo 顶部验证 · 资料与附件'); console.log('Manual inspection ready'); return; }
            await evaluate(`(() => {
                const {a}=chromeTest;
                a.equal(document.querySelector('.app-titlebar').getBoundingClientRect().height,40);
                const headerHeight = process.platform === 'linux' ? 36 : 30;
                for (const selector of ['.workspace-root','#sidebar-detail-header']) a.equal(document.querySelector(selector).getBoundingClientRect().height,headerHeight);
                a.equal(getComputedStyle(document.querySelector('.app-titlebar-space')).webkitAppRegion,process.platform === 'darwin' ? 'no-drag' : 'drag');
                a.equal(getComputedStyle(document.querySelector('.window-controls')).webkitAppRegion,'no-drag');
                a.equal(document.querySelectorAll('.editor-tab').length,3);
                a.ok(document.title.includes('资料与附件'));
            })()`);
            if (process.platform === 'linux') {
                const debuggerClient = win.webContents.debugger;
                debuggerClient.attach();
                try {
                    await debuggerClient.sendCommand('DOM.enable');
                    await debuggerClient.sendCommand('CSS.enable');
                    const { root: { nodeId } } = await debuggerClient.sendCommand('DOM.getDocument');
                    const minimize = await debuggerClient.sendCommand('DOM.querySelector', { nodeId, selector: '#window-minimize' });
                    const close = await debuggerClient.sendCommand('DOM.querySelector', { nodeId, selector: '#window-close' });
                    for (const theme of ['light-garden', 'dark-pure-black']) {
                        await evaluate(`applyTheme('${theme}')`);
                        await debuggerClient.sendCommand('CSS.forcePseudoState', { ...minimize, forcedPseudoClasses: ['focus', 'focus-visible'] });
                        await debuggerClient.sendCommand('CSS.forcePseudoState', { ...close, forcedPseudoClasses: ['hover'] });
                        await evaluate(`(() => {
                            const {a} = chromeTest;
                            const titlebar = getComputedStyle(document.getElementById('app-titlebar'));
                            const minimize = getComputedStyle(document.getElementById('window-minimize'));
                            const close = getComputedStyle(document.getElementById('window-close'));
                            a.equal(minimize.backgroundImage, 'none', 'Keyboard focus has no selected-button gradient');
                            a.equal(minimize.backgroundColor, 'rgba(0, 0, 0, 0)');
                            a.equal(minimize.color, titlebar.color);
                            a.equal(minimize.outlineStyle, 'solid');
                            a.equal(close.backgroundColor, 'rgb(196, 43, 28)', 'Close hover uses its red background');
                            a.equal(close.color, 'rgb(255, 255, 255)');
                        })()`);
                    }
                } finally {
                    debuggerClient.detach();
                }
            }
            if (process.platform === 'darwin') {
                const startPosition = win.getPosition();
                await evaluate(`(() => {
                    const space=document.querySelector('.app-titlebar-space');
                    space.dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,screenX:600,screenY:200}));
                    window.dispatchEvent(new MouseEvent('mousemove',{screenX:650,screenY:240}));
                    window.dispatchEvent(new MouseEvent('mouseup',{button:0}));
                })()`);
                await wait(150);
                assert.deepEqual(win.getPosition(),[startPosition[0]+50,startPosition[1]+40]);
                await evaluate(`(() => {
                    window.dispatchEvent(new MouseEvent('mousemove',{screenX:700,screenY:300}));
                    document.querySelector('.editor-tab').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,screenX:650,screenY:240}));
                    window.dispatchEvent(new MouseEvent('mousemove',{screenX:720,screenY:320}));
                    window.dispatchEvent(new MouseEvent('mouseup',{button:0}));
                })()`);
                await wait(100);
                assert.deepEqual(win.getPosition(),[startPosition[0]+50,startPosition[1]+40],'Release and tab interaction do not move the window');
                await evaluate(`(() => {
                    document.querySelector('.app-titlebar-space').dispatchEvent(new MouseEvent('mousedown',{bubbles:true,button:0,screenX:600,screenY:200}));
                    window.dispatchEvent(new Event('blur'));
                    window.dispatchEvent(new MouseEvent('mousemove',{screenX:800,screenY:400}));
                })()`);
                await wait(100);
                assert.deepEqual(win.getPosition(),[startPosition[0]+50,startPosition[1]+40],'Losing focus ends dragging');
                win.setPosition(...startPosition);
            }
            for (const theme of ['light-luoxiaohei','light-snow','dark-ocean','dark-forest','dark-pure-black']) {
                await evaluate(`applyTheme('${theme}')`); await wait(200);
                const result = await evaluate(`(() => {
                    const {a}=chromeTest;
                    const rect=s=>document.querySelector(s).getBoundingClientRect();
                    const headers=['.workspace-root','#sidebar-detail-header'].map(rect);
                    a.ok(Math.max(...headers.map(r=>r.top))-Math.min(...headers.map(r=>r.top))<1,'header top alignment '+JSON.stringify(headers.map(r=>({y:r.y,h:r.height}))));
                    a.ok(rect('.tab-strip').bottom <= rect('#app-titlebar').bottom || document.body.classList.contains('is-linux'));
                    a.ok(Math.abs(rect('#editor-main').top - rect('#app-titlebar').bottom) <= 1 || document.body.classList.contains('is-linux'));
                    a.ok(rect('.editor-tab-close').right<=rect('.editor-tab').right);
                    a.ok(rect('#tab-add-button').left-rect('.editor-tabs').right<10,'new tab follows group');
                    const probe=document.createElement('span'); probe.style.color='var(--text)';document.body.appendChild(probe);
                    const expected=getComputedStyle(probe).color; probe.remove();
                    if('${theme}'!=='light-luoxiaohei') a.equal(getComputedStyle(document.querySelector('.app-menu-button')).color,expected,'menu readable in theme');
                    return true;
                })()`);
                const screenshot = path.join(temp,theme+'.png');
                fs.writeFileSync(screenshot,(await win.webContents.capturePage({x:0,y:0,width:1398,height:220})).toPNG());
                console.log('Top screenshot:',screenshot,result);
            }

            // At high zoom, menus and window controls keep their own row.
            win.setMinimumSize(400, 300);
            win.setSize(540, 600);
            for (const macStyle of [true, false]) {
                await evaluate(`document.body.classList.toggle('is-macos', ${macStyle})`);
                await wait(100);
                await evaluate(`(() => {
                    const {a}=chromeTest, rect=s=>document.querySelector(s).getBoundingClientRect();
                    a.ok(rect('.tab-strip').top >= rect('.app-brand').bottom);
                    a.ok(rect('#tab-add-button').right <= innerWidth);
                    a.ok(rect('.tab-strip').bottom <= rect('#app-titlebar').bottom || document.body.classList.contains('is-linux'));
                    if (!${macStyle}) a.ok(rect('#window-close').right <= innerWidth);
                })()`);
            }
            win.setSize(1400, 850);
            await evaluate(`(async () => {
                const {a}=chromeTest;
                document.body.classList.add('is-macos');
                for (const visible of [false, true]) {
                    applySidebarVisibility(visible); applyDiaryPanelVisibility(visible);
                    await new Promise(resolve => setTimeout(resolve,250));
                    const left=document.getElementById('sidebar').getBoundingClientRect();
                    const right=document.getElementById('right-sidebar').getBoundingClientRect();
                    a.equal(left.top,right.top,'Collapsed macOS rails start together');
                    a.equal(left.height,right.height,'Collapsed macOS rails fill the content');
                    const firstLeft=document.querySelector('#sidebar .sidebar-nav-primary').getBoundingClientRect();
                    const firstRight=document.querySelector('#right-sidebar .sidebar-nav-primary').getBoundingClientRect();
                    a.equal(firstLeft.top,firstRight.top,'Navigation controls align in both states');
                }
            })()`);
            // Exercise the in-window menu and custom controls used by Windows and Linux.
            await evaluate(`document.body.classList.remove('is-macos')`);
            await evaluate(`(() => {
                const {a}=chromeTest, ed=window.editor.editor;
                window.editor.setDocumentJson({type:'doc',content:[{type:'paragraph',content:[{type:'text',text:'alpha beta'}]}]});
                ed.commands.setTextSelection({from:1,to:6}); ed.view.focus();
                const button=document.getElementById('app-menu-edit-button');
                button.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true,button:0,cancelable:true}));
                button.dispatchEvent(new MouseEvent('click',{bubbles:true,detail:1}));
                a.equal(document.querySelector('.app-menu-group.active').dataset.menu,'edit');
                a.equal(document.getElementById('app-menu-edit-copy').disabled,false);
                const originalExec=document.execCommand;
                let copiedSelection='';
                document.execCommand=command=>{a.equal(command,'copy');copiedSelection=String(window.getSelection());return true;};
                document.getElementById('app-menu-edit-copy').click();
                document.execCommand=originalExec;
                a.equal(copiedSelection,'alpha');
                a.equal(ed.state.selection.from,1); a.equal(ed.state.selection.to,6);
                ed.view.focus();
                document.dispatchEvent(new KeyboardEvent('keydown',{key:'F10',bubbles:true}));
                a.equal(document.activeElement.id,'app-menu-file-button');
                document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowRight',bubbles:true}));
                a.equal(document.activeElement.id,'app-menu-edit-button');
                document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'ArrowDown',bubbles:true}));
                a.equal(document.activeElement.getAttribute('role'),'menuitem');
                document.activeElement.dispatchEvent(new KeyboardEvent('keydown',{key:'Escape',bubbles:true}));
                a.equal(document.querySelector('.app-menu-group.active'),null);
                a.ok(ed.view.hasFocus()); a.equal(ed.state.selection.to,6);
            })()`);
            await evaluate(`(async () => {
                const {a}=chromeTest;
                persistActiveTabState();
                await undoActiveTabState(); refreshEditorToolbarState();
                a.equal(document.getElementById('app-menu-edit-redo').disabled,false);
                await handleAppMenuAction('redo');
                a.ok(window.editor.editor.state.doc.textContent.includes('alpha beta'));
                a.equal(document.getElementById('app-menu-edit-redo').disabled,true);
                // Tab close cancellation uses the real renderer flow; dialog choice is injected below.
                chromeTest.activeId=activeTabId; setDirty(true); clearPendingAutoSave();
            })()`);
            const { dialog, clipboard } = require('electron');
            const originalDialog = dialog.showMessageBox;
            let prompts = 0;
            dialog.showMessageBox = async () => { prompts++; return {response:2}; };
            await evaluate(`closeEditorTab(activeTabId)`);
            assert.equal(prompts,1);
            assert.equal(await evaluate(`activeTabId===chromeTest.activeId`),true);
            dialog.showMessageBox = async () => { prompts++; return {response:1}; };
            await evaluate(`closeEditorTab(activeTabId)`);
            assert.equal(await evaluate(`editorTabs.length`),2);
            dialog.showMessageBox = originalDialog;
            await evaluate(`(async () => {
                const {a}=chromeTest;
                const ids=editorTabs.map(t=>t.id);
                document.querySelector('.editor-tab:not(.active)').click();
                a.equal(document.querySelector('.editor-tab.active').dataset.tabId,activeTabId);
                setEditorTabPinned(activeTabId,true);
                a.equal(editorTabs[0].id,activeTabId); a.equal(document.querySelector('.editor-tab.pinned').draggable,false);
                setEditorTabPinned(activeTabId,false);
                const from=document.querySelector('.editor-tab'), target=from.nextElementSibling;
                const fromId=from.dataset.tabId, toId=target.dataset.tabId;
                const transfer=new DataTransfer();
                from.dispatchEvent(new DragEvent('dragstart',{bubbles:true,dataTransfer:transfer}));
                target.dispatchEvent(new DragEvent('drop',{bubbles:true,dataTransfer:transfer,clientX:target.getBoundingClientRect().right-1}));
                a.ok(editorTabs.findIndex(t=>t.id===fromId)>editorTabs.findIndex(t=>t.id===toId),'drag reorder');
                for(let n=0;n<8;n++) {
                    await createEmptyTab(); getActiveTab().title='很长的文档名称用于检查窄窗口中标签省略以及关闭按钮 '+n;
                }
                renderEditorTabs();
                a.equal(document.querySelectorAll('#editor-tabs .editor-tab').length,10);
                document.querySelector('.editor-tab.active').dispatchEvent(new KeyboardEvent('keydown',{key:'Home',bubbles:true}));
                a.equal(activeTabId,editorTabs[0].id);
                document.querySelector('.editor-tab.active').dispatchEvent(new KeyboardEvent('keydown',{key:'End',bubbles:true}));
                a.equal(activeTabId,editorTabs.at(-1).id);
            })()`);
            for (const zoom of [0.8,1,1.25,1.5]) {
                win.setSize(980,600); win.webContents.setZoomFactor(zoom);
                await wait(200);
                for(const visible of [true,false]) {
                    await evaluate(`(() => {
                        const {a}=chromeTest;
                        applyLayoutSettings({sidebarWidth:22}); applyRightSidebarLayoutSettings({width:24,visible:${visible}});
                        applySidebarVisibility(${visible}); applyDiaryPanelVisibility(${visible});
                    })()`);
                    await wait(100);
                    await evaluate(`(() => {
                        const {a}=chromeTest, rect=s=>document.querySelector(s).getBoundingClientRect();
                        a.ok(rect('#tab-add-button').right<=rect('.tab-strip').right,'new tab remains reachable');
                        a.ok(rect('.editor-tab.active').right<=rect('.editor-tabs').right+1,'active tab visible '+JSON.stringify({zoom:${zoom},visible:${visible},tab:rect('.editor-tab.active').toJSON(),strip:rect('.editor-tabs').toJSON(),scroll:document.getElementById('editor-tabs').scrollLeft}));
                        a.ok(rect('.editor-tab.active .editor-tab-label').right<=rect('.editor-tab.active .editor-tab-close').left,'title and close do not overlap');
                        a.ok(rect('#window-close').right<=innerWidth+0.5,'window close stays in viewport '+JSON.stringify({zoom:${zoom},right:rect('#window-close').right,viewport:innerWidth}));
                        if(${visible} && !document.body.classList.contains('is-linux')) a.equal(rect('.workspace-root').top,rect('#editor-main').top);
                    })()`);
                }
            }
            win.webContents.setZoomFactor(1); win.setSize(1200,800);
            await evaluate(`(async () => {
                const {a}=chromeTest;
                while (editorTabs.length) await closeEditorTab(activeTabId);
                a.equal(document.getElementById('editor-empty-state').hidden,false);
                a.equal(document.querySelector('.editor-toolbar-wrap').getBoundingClientRect().width,0);
                document.getElementById('empty-new-document').click();
                await new Promise(resolve => setTimeout(resolve,100));
                a.equal(editorTabs.length,1);
                a.equal(document.getElementById('editor-empty-state').hidden,true);
                a.ok(document.querySelector('.editor-toolbar-wrap').getBoundingClientRect().width>0);
            })()`);
            // Real window IPC, including main-process close confirmation.
            await evaluate(`document.getElementById('window-maximize').click()`); await wait(200);
            assert.equal(win.isMaximized(),true);
            assert.equal(await evaluate(`document.body.classList.contains('window-maximized')`),true);
            await evaluate(`document.getElementById('window-maximize').click()`); await wait(200);
            assert.equal(win.isMaximized(),false);
            await evaluate(`document.getElementById('window-minimize').click()`); await wait(200);
            assert.equal(win.isMinimized(),true); win.restore();
            await evaluate(`(() => {window.editor.editor.commands.insertContent('unsaved'); persistActiveTabState(); setDirty(true); clearPendingAutoSave();})()`);
            dialog.showMessageBox = async () => ({response:1}); // unsaved scratch document: cancel
            await evaluate(`document.getElementById('window-close').click()`); await wait(250);
            assert.equal(win.isDestroyed(),false);
            console.log('Top chrome checks passed: themes, menus/selection, history, tabs, pin/reorder, close cancellation, layout/zoom, window controls.');
            clearTimeout(timeout); app.exit(0);
        } catch (error) { console.error(error); app.exit(1); }
    });
});
require(path.join(root,'main.js'));
