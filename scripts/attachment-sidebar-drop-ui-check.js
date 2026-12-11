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
const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-sidebar-drop-'));
const bundle = path.join(temporaryRoot, 'test.kangaroo');
const attachment = path.join(bundle, 'attachments', '示例.txt');
fs.mkdirSync(path.dirname(attachment), { recursive: true });
fs.writeFileSync(path.join(bundle, 'text.md'), '# Test\n');
fs.writeFileSync(attachment, 'test');
app.setPath('userData', path.join(temporaryRoot, 'profile'));
app.setAppPath(root);
BrowserWindow.prototype.show = () => {};
BrowserWindow.prototype.focus = () => {};

const timeout = setTimeout(() => {
    console.error('Sidebar drag check timed out.');
    app.exit(1);
}, 30000);

app.once('browser-window-created', (_, window) => {
    window.webContents.once('did-finish-load', async () => {
        try {
            let nativeDrag = null;
            window.webContents.startDrag = options => { nativeDrag = options; };
            const message = await window.webContents.executeJavaScript(`(async () => {
                const assert = nodeRequire('assert/strict');
                const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
                await waitForEditorReady();
                assert.ok(await openBundleFromExternalPath(${JSON.stringify(bundle)}, { skipConfirm: true }));

                const container = document.createElement('div');
                document.body.append(container);
                renderAttachmentFilesystemTree([{
                    name: '示例.txt',
                    absolutePath: ${JSON.stringify(attachment)},
                    isDirectory: false
                }], container);
                const card = container.querySelector('.attachment-item');
                const editor = window.editor.getRootElement();
                const rect = editor.getBoundingClientRect();
                const x = rect.left + Math.min(rect.width / 2, 80);
                const y = rect.top + Math.min(rect.height / 2, 35);

                if (processRef.platform === 'win32') {
                    assert.ok(card.draggable);
                    function startDrag(element) {
                        element.dispatchEvent(new DragEvent('dragstart', { bubbles: true, cancelable: true, dataTransfer: new DataTransfer() }));
                        assert.ok(nativeAttachmentDragId);
                    }
                    startDrag(card);
                    await wait(300);
                    assert.equal(nativeAttachmentDragId, '');
                    await insertDroppedPathIntoEditor(${JSON.stringify(attachment)});
                    const documentCard = editor.querySelector('[data-kangaroo-attachment], .attachment-card, [data-type="attachment"], [draggable="true"]');
                    assert.ok(documentCard, 'Document attachment is rendered');
                    startDrag(documentCard);
                    await wait(300);
                    assert.equal(nativeAttachmentDragId, '');
                    assert.equal(getPendingEditorNodeDrag(), null);
                } else {
                    card.dispatchEvent(new PointerEvent('pointerdown', {
                        bubbles: true, cancelable: true, pointerId: 42, button: 0, clientX: 10, clientY: 10
                    }));
                    window.dispatchEvent(new PointerEvent('pointermove', {
                        bubbles: true, cancelable: true, pointerId: 42, button: 0, clientX: x, clientY: y
                    }));
                    assert.ok(getPendingAttachmentSidebarDragPath(), 'Pointer drag tracks the attachment');
                    window.dispatchEvent(new PointerEvent('pointerup', {
                        bubbles: true, cancelable: true, pointerId: 42, button: 0, clientX: x, clientY: y
                    }));
                    for (let attempt = 0; attempt < 100; attempt++) {
                        if (JSON.stringify(window.editor.editor.getJSON()).includes('示例.txt')) break;
                        await wait(20);
                    }
                    assert.ok(JSON.stringify(window.editor.editor.getJSON()).includes('示例.txt'), 'Attachment is inserted');
                    assert.equal(fs.readFileSync(${JSON.stringify(attachment)}, 'utf8'), 'test');
                }
                return 'Sidebar drop and native drag handoff passed.';
            })()`);
            if (process.platform === 'win32' && (!nativeDrag || nativeDrag.file !== attachment)) {
                throw new Error('Native drag was not dispatched with the attachment path');
            }
            console.log(message);
            clearTimeout(timeout);
            app.exit(0);
        } catch (error) {
            console.error(error);
            app.exit(1);
        }
    });
});

require(path.join(root, 'main.js'));
