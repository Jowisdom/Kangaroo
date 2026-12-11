const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

if (!process.versions.electron) {
    const env = { ...process.env };
    delete env.ELECTRON_RUN_AS_NODE;
    const result = spawnSync(require('electron'), [__filename, ...process.argv.slice(2)], { env, stdio: 'inherit', timeout: 60000 });
    if (result.error) console.error(result.error);
    process.exit(result.status == null ? 1 : result.status);
}

const { app, BrowserWindow, dialog } = require('electron');
const root = path.resolve(__dirname, '..');
const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-virtual-drop-check-'));
const bundle = path.join(temporaryRoot, 'test.kangaroo');
fs.mkdirSync(bundle);
fs.writeFileSync(path.join(bundle, 'text.md'), '# Test\n');
const externalFile = path.join(temporaryRoot, 'explorer.txt');
fs.writeFileSync(externalFile, 'Explorer file');
const testHome = path.join(temporaryRoot, 'home');
const weChatDragDir = path.join(testHome, 'Library', 'Containers', 'com.tencent.xinWeChat', 'temp', 'drag');
const weChatSource = path.join(weChatDragDir, '“会议通知”-盖章版.pdf');
const protectedSource = path.join(weChatDragDir, '“微信附件”会议通知.docx');
const unreadableSource = path.join(weChatDragDir, '无权限附件.txt');
const mainProcessReads = [];
let pickerCount = 0;
const checkWeChatRecovery = process.argv.includes('--wechat-recovery');
if (checkWeChatRecovery && process.platform === 'darwin') {
    const { Readable } = require('node:stream');
    fs.mkdirSync(weChatDragDir, { recursive: true });
    fs.writeFileSync(weChatSource, 'WeChat PDF bytes');
    fs.writeFileSync(protectedSource, 'WeChat file read by the main process');
    fs.writeFileSync(unreadableSource, 'Permission denied');
    os.homedir = () => testHome;
    const createReadStream = fs.createReadStream;
    fs.createReadStream = (source, ...args) => {
        if ([weChatSource, protectedSource, unreadableSource].includes(source)) mainProcessReads.push(source);
        if (source !== unreadableSource) return createReadStream(source, ...args);
        return new Readable({
            read() { this.destroy(Object.assign(new Error('macOS denied app data access'), { code: 'EPERM', path: source })); }
        });
    };
    dialog.showOpenDialog = async () => {
        pickerCount++;
        throw new Error('WeChat drop must not open a file picker');
    };
}
app.setPath('userData', path.join(temporaryRoot, 'profile'));
BrowserWindow.prototype.show = () => {};
BrowserWindow.prototype.focus = () => {};

app.whenReady().then(async () => {
    try {
        const ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Application did not load')), 15000);
            app.once('browser-window-created', (_, window) => {
                const loadFile = window.loadFile.bind(window);
                window.loadFile = () => loadFile(path.join(root, 'index.html'));
                window.webContents.once('did-finish-load', () => {
                    clearTimeout(timer);
                    resolve(window);
                });
            });
        });
        require('../main');
        const window = await ready;
        const message = await window.webContents.executeJavaScript(`(async () => {
            const assert = nodeRequire('assert/strict');
            const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
            window.alert = message => { throw new Error('Unexpected alert: ' + message); };
            await waitForEditorReady();
            assert.ok(await openBundleFromExternalPath(${JSON.stringify(bundle)}, { skipConfirm: true }));
            const root = window.editor.getRootElement();
            const rect = root.getBoundingClientRect();
            const x = rect.left + Math.min(rect.width / 2, 100);
            const y = rect.top + Math.min(rect.height / 2, 35);
            async function waitForDrop() {
                for (let attempt = 0; attempt < 200 && activeHistoryTransaction; attempt++) await wait(25);
                assert.equal(activeHistoryTransaction, null, 'Drop must complete');
            }
            if (${checkWeChatRecovery}) {
                if (!IS_MACOS) return 'WeChat recovery check applies to macOS.';
                os.homedir = () => ${JSON.stringify(testHome)};
                const alerts = [];
                window.alert = message => alerts.push(String(message));
                const attachmentDir = path.join(window.currentPath, 'attachments');
                async function drop(source, contents) {
                    const file = new File(contents === null ? [] : [contents], path.basename(source));
                    Object.defineProperty(file, 'path', { value: source });
                    if (contents === null) {
                        file.stream = () => new ReadableStream({
                            start(controller) { controller.error(new DOMException('Denied', 'NotReadableError')); }
                        });
                    }
                    const transfer = {
                        types: ['Files', 'text/plain', 'text/uri-list'],
                        items: [{ kind: 'file', getAsFile: () => file }],
                        files: source === fallbackPath ? [] : [file],
                        dropEffect: 'copy',
                        getData(type) {
                            if (type === 'text/plain') return file.name;
                            if (type === 'text/uri-list') return url.pathToFileURL(source).href;
                            return '';
                        }
                    };
                    const view = window.editor.editor.view;
                    const before = view.state.doc.textContent;
                    const point = view.coordsAtPos(2);
                    for (const type of ['dragenter', 'dragover', 'drop']) {
                        const event = new DragEvent(type, {
                            bubbles: true, cancelable: true, clientX: point.left, clientY: point.top + 2
                        });
                        Object.defineProperty(event, 'dataTransfer', { value: transfer });
                        view.dom.dispatchEvent(event);
                    }
                    await waitForDrop();
                    assert.equal(view.state.doc.textContent, before, 'WeChat filename must not be inserted as text');
                }
                const assertSingleCard = (name, type) => {
                    const matches = [];
                    window.editor.editor.state.doc.descendants(node => {
                        if (node.type.name === type && node.attrs.label === name) matches.push(node);
                    });
                    assert.equal(matches.length, 1, 'Expected one card for ' + name);
                };
                const [directPath, fallbackPath, deniedPath] = ${JSON.stringify([weChatSource, protectedSource, unreadableSource])};
                await drop(directPath, 'WeChat PDF bytes');
                assertSingleCard(path.basename(directPath), 'kangarooPdf');
                await drop(fallbackPath, '');
                assertSingleCard(path.basename(fallbackPath), 'kangarooAttachment');
                for (const [source, contents] of [
                    [directPath, 'WeChat PDF bytes'],
                    [fallbackPath, 'WeChat file read by the main process']
                ]) {
                    const name = path.basename(source);
                    assert.equal(fs.readFileSync(path.join(attachmentDir, name), 'utf8'), contents);
                }
                await drop(deniedPath, null);
                assert.equal(fs.existsSync(path.join(attachmentDir, path.basename(deniedPath))), false);
                assert.equal(alerts.length, 1);
                assert.match(alerts[0], /macOS/);
                const textTransfer = new DataTransfer();
                textTransfer.setData('text/plain', '普通拖拽文字');
                const view = window.editor.editor.view;
                const point = view.coordsAtPos(2);
                view.dom.dispatchEvent(new DragEvent('drop', {
                    bubbles: true, cancelable: true, clientX: point.left, clientY: point.top + 2,
                    dataTransfer: textTransfer
                }));
                assert.ok(view.state.doc.textContent.includes('普通拖拽文字'), 'Plain text drops must still work');
                return 'WeChat PDF and Word cards, text isolation, access failures and ordinary text drops passed.';
            }
            const transfer = new DataTransfer();
            transfer.items.add(new File(['微信附件内容'], '微信资料.txt', { type: 'text/plain' }));
            transfer.items.add(new File(['PDF TEST'], '测试.pdf', { type: 'application/pdf' }));
            const imageBytes = fs.readFileSync(path.join(__dirname, 'build', 'icon.png'));
            transfer.items.add(new File([Uint8Array.from(imageBytes)], '图片.png', { type: 'image/png' }));
            assert.equal(getDroppedFilePath(transfer.files[0]), '');
            for (const type of ['dragenter', 'dragover', 'drop']) {
                root.dispatchEvent(new DragEvent(type, {
                    bubbles: true, cancelable: true, clientX: x, clientY: y, dataTransfer: transfer
                }));
            }
            const attachmentDir = path.join(window.currentPath, 'attachments');
            await waitForDrop();
            assert.equal(fs.readFileSync(path.join(attachmentDir, '微信资料.txt'), 'utf8'), '微信附件内容');
            assert.equal(fs.readFileSync(path.join(attachmentDir, '测试.pdf'), 'utf8'), 'PDF TEST');
            const documentJson = JSON.stringify(window.editor.editor.getJSON());
            assert.ok(documentJson.includes('微信资料.txt'), documentJson);
            assert.ok(documentJson.includes('测试.pdf'), documentJson);
            assert.ok(documentJson.includes('"type":"image"'), 'Dropped image must be inserted');
            const explorerPath = ${JSON.stringify(externalFile)};
            const explorerTransfer = {
                types: ['Files'], items: [],
                files: [{ name: 'explorer.txt', path: explorerPath, type: 'text/plain' }],
                dropEffect: 'copy', getData: () => ''
            };
            for (const type of ['dragenter', 'dragover', 'drop']) {
                const event = new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
                Object.defineProperty(event, 'dataTransfer', { value: explorerTransfer });
                root.dispatchEvent(event);
            }
            const explorerTarget = path.join(attachmentDir, 'explorer.txt');
            await waitForDrop();
            assert.equal(fs.readFileSync(explorerTarget, 'utf8'), 'Explorer file');
            const itemFile = new File(['item data'], 'item.txt', { type: 'text/plain' });
            const itemTransfer = {
                types: [], files: [], dropEffect: 'copy', getData: () => '',
                items: [{ kind: 'file', getAsFile: () => itemFile }]
            };
            for (const type of ['dragenter', 'dragover', 'drop']) {
                const event = new DragEvent(type, { bubbles: true, cancelable: true, clientX: x, clientY: y });
                Object.defineProperty(event, 'dataTransfer', { value: itemTransfer });
                root.dispatchEvent(event);
            }
            const itemTarget = path.join(attachmentDir, 'item.txt');
            await waitForDrop();
            assert.equal(fs.readFileSync(itemTarget, 'utf8'), 'item data');
            return 'Virtual file drag check passed.';
        })()`);
        if (checkWeChatRecovery && process.platform === 'darwin') {
            const assert = require('node:assert/strict');
            assert.equal(pickerCount, 0);
            assert.deepEqual(mainProcessReads, [protectedSource, unreadableSource]);
        }
        console.log(message);
        app.exit(0);
    } catch (error) {
        console.error(error);
        app.exit(1);
    }
});
