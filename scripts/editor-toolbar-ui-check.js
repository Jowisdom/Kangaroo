const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
if (!process.versions.electron) {
    const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename], { env, stdio: 'inherit', timeout: 60000 });
    if (result.error) console.error(result.error);
    process.exit(result.status ?? 1);
}
const { app, BrowserWindow } = require('electron');
const root = path.resolve(__dirname, '..');
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-toolbar-ui-'));
app.setPath('userData', path.join(temp, 'profile'));
app.setAppPath(root);
BrowserWindow.prototype.show = () => {};
const wait = ms => new Promise(r => setTimeout(r, ms));
const timeout = setTimeout(() => app.exit(1), 55000);
app.once('browser-window-created', (_, win) => {
    win.webContents.setBackgroundThrottling(false);
    win.webContents.on('console-message', (_e, level, message) => { if (level >= 3) console.error(message); });
    win.webContents.once('did-finish-load', async () => {
        const evaluate = async source => {
            const result = await win.webContents.executeJavaScript(`Promise.resolve().then(() => (${source})).catch(e => ({ failure: e.stack }))`);
            if (result?.failure) throw new Error(result.failure);
            return result;
        };
        try {
            await win.webContents.insertCSS('* { transition: none !important; animation: none !important; }');
            await evaluate(`(async () => {
                await waitForEditorReady(); await createEmptyTab(); applyAppLanguage('zh');
                window.toolbarTest = {
                    a: nodeRequire('assert/strict'), ed: window.editor.editor,
                    button: tool => document.querySelector('[data-tool="'+tool+'"]'),
                    click: tool => document.querySelector('[data-tool="'+tool+'"]').click(),
                    reset: (text='alpha beta') => {
                        window.editor.setDocumentJson({type:'doc',content:[{type:'paragraph',content:[{type:'text',text}]}]});
                        window.editor.editor.commands.setTextSelection({from:1,to:6}); refreshEditorToolbarState();
                    }
                };
                toolbarTest.reset();
            })()`);
            await evaluate(`(() => {
                const {a}=toolbarTest;
                const originalTheme=document.documentElement.dataset.theme;
                const wasMac=document.body.classList.contains('is-macos');
                for (const mac of [false,true]) {
                    document.body.classList.toggle('is-macos',mac);
                    for (const theme of ['light-garden','light-snow','dark-ocean']) {
                        applyTheme(theme);
                        const rail=document.querySelector('.editor-toolbar-wrap').getBoundingClientRect();
                        a.equal(rail.width,36,'Compact rail width in every platform and theme');
                        a.equal(getComputedStyle(document.querySelector('.editor-toolbar-wrap')).marginLeft,'0px');
                        for (const button of document.querySelectorAll('#editor-toolbar button')) {
                            const rect=button.getBoundingClientRect();
                            a.ok(rect.left>=rail.left && rect.right<=rail.right,'Tool fits inside the rail');
                        }
                    }
                }
                document.body.classList.toggle('is-macos',wasMac);
                applyTheme(originalTheme);
            })()`);
            await evaluate(`(() => {
                const {a,ed,button,click,reset}=toolbarTest;
                a.equal(document.querySelector('.editor-toolbar-wrap').getBoundingClientRect().width,36);
                for (const b of document.querySelectorAll('#editor-toolbar button')) {
                    a.equal(b.getBoundingClientRect().width,28); a.equal(b.getBoundingClientRect().height,28);
                    a.ok(b.getAttribute('aria-label'));
                }
                for (const tool of ['bold','underline','strike']) {
                    reset(); click(tool);
                    a.ok(ed.state.doc.nodeAt(1).marks.some(m=>m.type.name===tool),tool+' affects selection');
                    a.equal(ed.state.doc.textBetween(6,11),' beta');
                    a.equal(ed.state.doc.nodeAt(6).marks.length,0,'unselected text unchanged');
                    ed.commands.setTextSelection(2); refreshEditorToolbarState();
                    a.equal(button(tool).getAttribute('aria-pressed'),'true');
                    ed.commands.setTextSelection(8); refreshEditorToolbarState();
                    a.equal(button(tool).getAttribute('aria-pressed'),'false');
                }
                reset(); click('heading-menu');
                a.equal(button('heading-menu').getAttribute('aria-expanded'),'true');
                a.equal(button('heading-menu').getAttribute('aria-pressed'),'false');
                document.querySelector('[data-heading-level="2"]').click();
                a.equal(ed.state.doc.firstChild.type.name,'heading');
                a.equal(button('heading-menu').dataset.headingLevel,'2'); a.ok(button('heading-menu').title.includes('H2')); a.ok(button('heading-menu').querySelector('svg')); a.equal(button('heading-menu').querySelector('#heading-menu-label'),null);
                click('heading-menu'); document.querySelector('[data-heading-level="2"]').click();
                a.equal(ed.state.doc.firstChild.attrs.level,2,'Choosing current format does not toggle it off');
                click('heading-menu'); document.querySelector('[data-heading-level="0"]').click();
                a.equal(ed.state.doc.firstChild.type.name,'paragraph');
                a.equal(button('heading-menu').dataset.headingLevel,'0'); a.ok(button('heading-menu').title.includes('正文'));
                reset(); click('text-color');
                document.querySelector('#text-color-panel [data-color="#d94949"]').focus();
                document.querySelector('#text-color-panel [data-color="#d94949"]').click();
                a.equal(ed.state.doc.nodeAt(1).marks.find(m=>m.type.name==='textColor').attrs.color,'#d94949');
                ed.commands.setTextSelection(2); refreshEditorToolbarState();
                a.equal(button('text-color').style.getPropertyValue('--current-text-color'),'#d94949');
                reset(); click('text-highlight'); document.querySelector('#text-highlight-panel [data-color="#e9bb32"]').click();
                ed.commands.setTextSelection(2); refreshEditorToolbarState();
                a.equal(button('text-highlight').style.getPropertyValue('--current-highlight-color'),'#e9bb32');
                reset(); ed.commands.setTextSelection(6); click('make-link');
                const form=document.querySelector('#toolbar-link-panel form');
                form.elements.label.value='Kangaroo'; form.elements.href.value='https://example.com';
                form.requestSubmit();
                a.ok(ed.state.doc.textContent.includes('alpha[Kangaroo](https://example.com) beta'),'Link inserted at original caret: '+JSON.stringify(ed.getJSON()));
                let hasLink=false; ed.state.doc.descendants(n=>{if(n.marks.some(m=>m.type.name==='link')) hasLink=true;});
                a.ok(hasLink);
                reset(); ed.commands.setTextSelection(6); click('insert-date');
                a.ok(/^alpha\\d{4}-\\d{2}-\\d{2} beta$/.test(ed.state.doc.textContent));
                reset(); click('code-block');
                a.equal(ed.state.doc.firstChild.type.name,'codeBlock');
                reset(); click('table'); document.querySelector('#table-size-grid [data-row="2"][data-column="2"]').click();
                a.ok(ed.isActive('table'));
                reset(); click('heading-menu');
                document.body.dispatchEvent(new PointerEvent('pointerdown',{bubbles:true}));
                a.equal(document.getElementById('heading-toolbar-submenu').classList.contains('show'),false);
                click('heading-menu');
            })()`);
            // Native keyboard Escape restores the keyboard trigger, preserving selection.
            win.webContents.sendInputEvent({ type: 'keyDown', keyCode: 'ESCAPE' });
            win.webContents.sendInputEvent({ type: 'keyUp', keyCode: 'ESCAPE' });
            await wait(100);
            await evaluate(`(() => { const {a,ed,button}=toolbarTest;
                a.equal(document.activeElement,button('heading-menu'));
                a.equal(button('heading-menu').getAttribute('aria-expanded'),'false');
                a.equal(ed.state.selection.from,1); a.equal(ed.state.selection.to,6);
            })()`);
            // Real pointer click must keep the selection and return editing focus on cancel.
            const rect = await evaluate(`(() => { const b=toolbarTest.button('text-color').getBoundingClientRect(); return {x:Math.round(b.x+b.width/2),y:Math.round(b.y+b.height/2)}; })()`);
            win.webContents.sendInputEvent({type:'mouseDown',button:'left',clickCount:1,...rect});
            win.webContents.sendInputEvent({type:'mouseUp',button:'left',clickCount:1,...rect});
            await wait(100);
            await evaluate(`toolbarTest.a.equal(document.getElementById('text-color-panel').classList.contains('show'),true)`);
            win.webContents.sendInputEvent({type:'keyDown',keyCode:'ESCAPE'});
            win.webContents.sendInputEvent({type:'keyUp',keyCode:'ESCAPE'});
            await wait(100);
            await evaluate(`toolbarTest.a.ok(window.editor.getRootElement().contains(document.activeElement))`);
            await evaluate(`(async () => {
                const {a,ed,click,button,reset}=toolbarTest;
                await createEmptyTab(); toolbarTest.ed=window.editor.editor;
                window.editor.editor.commands.insertContent('undo me');
                flushScheduledPersistActiveTabState(); refreshEditorToolbarState();
                a.equal(button('undo').disabled,false); click('undo');
                await new Promise(r=>setTimeout(r,150)); refreshEditorToolbarState();
                a.equal(window.editor.editor.state.doc.textContent,'');
                a.equal(button('redo').disabled,false); click('redo');
                await new Promise(r=>setTimeout(r,150));
                a.equal(window.editor.editor.state.doc.textContent,'undo me');
            })()`);
            await evaluate(`(() => {
                toolbarTest.reset();
                window.editor.editor.commands.setTextSelection({from:1,to:6});
                window.editor.editor.commands.toggleBold();
                window.editor.editor.commands.setTextSelection(2);
            })()`);
            await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
            await evaluate(`toolbarTest.a.equal(toolbarTest.button('bold').getAttribute('aria-pressed'),'true',JSON.stringify({doc:window.editor.editor.getJSON(),selection:window.editor.editor.state.selection.toJSON(),state:window.editor.getToolbarState()}))`);
            await evaluate(`window.editor.editor.commands.setTextSelection(8)`);
            await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
            await evaluate(`toolbarTest.a.equal(toolbarTest.button('bold').getAttribute('aria-pressed'),'false')`);
            // Exercise Chromium's composition path, not a simulated text replacement.
            await evaluate(`(() => { toolbarTest.reset('输入：'); window.editor.editor.commands.setTextSelection(4); window.editor.editor.view.focus(); })()`);
            win.webContents.debugger.attach('1.3');
            await win.webContents.debugger.sendCommand('Input.imeSetComposition', {text:'中文',selectionStart:2,selectionEnd:2});
            await win.webContents.debugger.sendCommand('Input.insertText', {text:'中文'});
            win.webContents.debugger.detach();
            await evaluate(`toolbarTest.a.equal(window.editor.editor.state.doc.textContent,'输入：中文')`);
            for (const theme of ['light-snow', 'dark-ocean', 'light-luoxiaohei', 'light-garden', 'dark-forest']) {
                win.setSize(1200, 800);
                win.webContents.setZoomFactor(1);
                await evaluate(`(() => {
                    editorToolbarUi.hide(); applyTheme('${theme}'); toolbarTest.reset('工具栏设计与交互验证');
                    applySidebarVisibility(false); applyDiaryPanelVisibility(false);
                    toolbarTest.click('heading-menu');
                })()`);
                await wait(800);
                await evaluate('new Promise(r=>requestAnimationFrame(()=>requestAnimationFrame(r)))');
                await evaluate(`(() => {
                    const {a}=toolbarTest;
                    const panel=document.getElementById('heading-toolbar-submenu'), p=panel.getBoundingClientRect();
                    const trigger=toolbarTest.button('heading-menu').getBoundingClientRect();
                    a.ok(p.right <= trigger.left); a.ok(p.bottom <= innerHeight-7); a.ok(p.top >= 7);
                    a.ok(panel.contains(document.elementFromPoint(p.x+15,p.y+15)),'Popover not clipped');
                    const probe=document.createElement('span');
                    probe.style.backgroundImage='linear-gradient(180deg, var(--editor-bg-start), var(--editor-bg-end))';
                    probe.style.backgroundColor='var(--menu-bg)'; probe.style.color='var(--text-soft)';
                    document.body.appendChild(probe);
                    const expected=getComputedStyle(probe), rail=document.querySelector('.editor-toolbar-wrap');
                    a.equal(getComputedStyle(panel).backgroundColor,expected.backgroundColor,'Popup inherits theme menu surface');
                    a.equal(getComputedStyle(toolbarTest.button('insert-date')).color,expected.color,'Icons inherit theme foreground');
                    if (document.body.classList.contains('is-macos')) {
                        probe.style.backgroundColor='color-mix(in srgb, var(--editor-bg-start) 94%, var(--sidebar-bg-start))';
                        a.equal(getComputedStyle(rail).backgroundColor,expected.backgroundColor,'macOS rail inherits theme surfaces');
                    } else {
                        a.equal(getComputedStyle(rail).backgroundImage,expected.backgroundImage,'Rail inherits theme surfaces');
                    }
                    probe.remove();
                    a.equal(document.querySelector('[data-tool="more-tools"]'),null);
                    for (const tool of ['inline-math','block-math','code-block','insert-date']) {
                        const b=document.querySelector('#editor-toolbar [data-tool="'+tool+'"]');
                        a.ok(b && b.getBoundingClientRect().height===28,tool+' remains on the toolbar');
                    }
                })()`);
                const bounds = await evaluate(`(() => { const r=document.querySelector('.editor-toolbar-wrap').getBoundingClientRect(); return {x:Math.max(0,Math.floor(r.x-270)),y:0,width:Math.min(330,innerWidth-Math.max(0,Math.floor(r.x-270))),height:Math.floor(innerHeight)}; })()`);
                const capture = await win.webContents.capturePage(bounds);
                const output = path.join(temp, `${theme}.png`); fs.writeFileSync(output,capture.toPNG());
                console.log('Toolbar screenshot: '+output);
            }
            for (const zoom of [0.8, 1.25, 1.5]) {
                win.setMinimumSize(400,300); win.setSize(900,400); win.webContents.setZoomFactor(zoom);
                await wait(100);
                await evaluate(`(() => {
                    const {a,button,click}=toolbarTest;
                    editorToolbarUi.hide(); button('insert-date').focus(); button('insert-date').scrollIntoView({block:'nearest'});
                    const rail=document.getElementById('editor-toolbar');
                    a.ok(rail.scrollHeight > rail.clientHeight,'Short windows scroll instead of shrinking controls');
                    a.ok(Math.abs(button('insert-date').getBoundingClientRect().height-28)<0.1);
                    const last=button('insert-date').getBoundingClientRect();
                    a.ok(last.top>=0 && last.bottom<=innerHeight,'Last tool can scroll into view');
                    button('heading-menu').scrollIntoView({block:'nearest'}); click('heading-menu');
                    const panel=document.getElementById('heading-toolbar-submenu').getBoundingClientRect();
                    a.ok(panel.top>=7 && panel.bottom<=innerHeight-7,'Panel remains within viewport');
                    click('heading-menu'); a.equal(document.getElementById('heading-toolbar-submenu').classList.contains('show'),false);
                })()`);
            }
            console.log('Editor toolbar UI checks passed: selection, formats, headings, colors, links, date/code/table, history, native input, themes and zoom.');
            clearTimeout(timeout); win.destroy(); app.exit(0);
        } catch (error) { console.error(error); clearTimeout(timeout); win.destroy(); app.exit(1); }
    });
});
require('../main');
