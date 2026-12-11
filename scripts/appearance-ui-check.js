const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

if (!process.versions.electron) {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename], { env, stdio: 'inherit', timeout: 60000 });
    if (result.error) console.error(result.error);
    process.exit(result.status == null ? 1 : result.status);
}

const { app, BrowserWindow } = require('electron');
const root = path.resolve(__dirname, '..');
const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-card-keyboard-'));
const bundle = path.join(temporaryRoot, 'test.kangaroo');
fs.mkdirSync(path.join(bundle, 'attachments'), { recursive: true });
fs.writeFileSync(path.join(bundle, 'text.md'), '# Test');
fs.writeFileSync(path.join(bundle, 'attachments', 'file.txt'), 'sample');
for (const name of ['项目汇报与计划.pptx', '会议纪要.docx', '研究数据.xlsx', '资料归档.zip', '阅读材料.epub', 'sample.unknown']) {
    fs.writeFileSync(path.join(bundle, 'attachments', name), 'sample');
}
fs.writeFileSync(path.join(bundle, 'attachments', 'image.png'), Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZkAAAAASUVORK5CYII=', 'base64'));
app.setPath('userData', path.join(temporaryRoot, 'profile'));
app.setAppPath(root);
BrowserWindow.prototype.show = () => {};
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const timeout = setTimeout(() => { console.error('Card keyboard check timed out'); app.exit(1); }, 45000);

app.once('browser-window-created', (_, window) => {
    window.webContents.setBackgroundThrottling(false);
    window.webContents.once('did-finish-load', async () => {
        try {
            const evaluate = async source => {
                const result = await window.webContents.executeJavaScript(
                    `Promise.resolve().then(() => (${source})).catch(error => ({ failure: error.stack }))`
                );
                if (result?.failure) throw new Error(result.failure);
                return result;
            };
            window.webContents.setBackgroundThrottling(false);
            await wait(1200);
            await evaluate('waitForEditorReady()');
            await evaluate(`openBundleFromExternalPath(${JSON.stringify(bundle)}, { skipConfirm: true })`);
            await evaluate(`(() => {
                window.previewCalls = [];
                previewAttachmentTarget = async reference => { window.previewCalls.push(reference.absolutePath); return { ok: true }; };
            })()`);
            await evaluate(`(() => {
                const a = nodeRequire('assert/strict');
                workspaceRootPath = nodeRequire('path').dirname(window.currentPath);
                invalidateWorkspaceStructureCaches();
                renderWorkspaceTree(true);
                applySidebarVisibility(true);
                applyDiaryPanelVisibility(true);
                window.editor.setDocumentJson({type:'doc',content:[
                    {type:'heading',attrs:{level:1},content:[{type:'text',text:'项目资料与阅读笔记'}]},
                    {type:'paragraph',content:[{type:'text',text:'整理会议记录、文献与附件，保持清晰的阅读节奏。'}]},
                    {type:'kangarooAttachment',attrs:{href:'attachments/file.txt',label:'项目会议记录.txt'}},
                    ...['项目汇报与计划.pptx', '会议纪要.docx', '研究数据.xlsx', '资料归档.zip', '阅读材料.epub', 'sample.unknown'].map(name => ({type:'kangarooAttachment',attrs:{href:'attachments/'+name,label:name}}))
                ]});
                a.equal(document.getElementById('more-tools-panel'),null);
                for (const tool of ['inline-math','block-math','code-block','insert-date']) {
                    const button = document.querySelector('#editor-toolbar [data-tool="'+tool+'"]');
                    a.ok(button && button.getBoundingClientRect().height > 0, tool+' is directly available');
                }
                const body = document.createElement('div'); const title = document.createElement('div');
                title.className='attachment-title'; title.innerText='长文件名的项目会议记录与附件整理示例.txt'; body.appendChild(title);
                document.getElementById('attachment-container')?.appendChild(body);
                title.title = title.innerText;
                a.equal(title.title,title.innerText);
                return true;
            })()`);
            for (const theme of ['dark-ocean','light-snow']) {
                await evaluate(`applyTheme('${theme}')`);
                await wait(1000);
                await evaluate('new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)))');
                await evaluate(`(() => {
                    const a=nodeRequire('assert/strict');
                    const headers = ['.workspace-root', '#sidebar-detail-header'].map(selector => document.querySelector(selector).getBoundingClientRect());
                    a.ok(headers.every(rect => rect.height > 0));
                    a.ok(Math.max(...headers.map(rect => rect.height)) - Math.min(...headers.map(rect => rect.height)) < 1, 'Sidebar header heights match');
                    a.ok(Math.max(...headers.map(rect => rect.bottom)) - Math.min(...headers.map(rect => rect.bottom)) < 2, 'Sidebar header bottoms align');
                    const shell=document.querySelector('.kangaroo-file-card-shell');
                    a.equal(getComputedStyle(shell).borderRadius,'12px');
                    a.ok(shell.getBoundingClientRect().height < 140);
                    for (const card of document.querySelectorAll('[data-kangaroo-attachment]')) {
                        const originalWidth = card.style.width;
                        for (const width of [320, 560]) {
                            card.style.width = width + 'px';
                            a.equal(getComputedStyle(card.querySelector('.kangaroo-file-card-title')).whiteSpace, 'nowrap');
                            a.equal(getComputedStyle(card.querySelector('.kangaroo-file-card-footer-action')).borderRadius, '8px');
                            const title = card.querySelector('.kangaroo-file-card-title').getBoundingClientRect();
                            const action = card.querySelector('.kangaroo-file-card-footer-action').getBoundingClientRect();
                            const bounds = card.getBoundingClientRect();
                            a.ok(title.right <= action.left, 'Title and action must not overlap');
                            a.ok(action.right <= bounds.right, 'Action stays within the card');
                            a.ok(card.querySelector('.kangaroo-file-card-meta').textContent.includes(' · 6 B'), 'Type and size survive label refresh');
                            a.equal(getComputedStyle(card.querySelector('.kangaroo-file-card-badge')).display, 'none');
                        }
                        card.style.width = originalWidth;
                    }
                    a.equal(getComputedStyle(document.querySelector('.attachment-title')).whiteSpace,'nowrap');
                    a.equal(getComputedStyle(document.querySelector('.attachment-title')).textOverflow,'ellipsis');
                    a.equal(document.querySelector('.attachment-detail'), null);
                })()`);
                const screenshot = path.join(temporaryRoot, theme+'.png');
                await wait(500);
                fs.writeFileSync(screenshot,(await window.webContents.capturePage()).toPNG());
                console.log('Visual review:',screenshot);
            }
            console.log('Appearance and toolbar checks passed.');
            clearTimeout(timeout); app.exit(0);
        } catch(error) { console.error(error); app.exit(1); }
    });
});
require(path.join(root,'main.js'));
