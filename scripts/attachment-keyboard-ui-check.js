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
            await evaluate('waitForEditorReady()');
            await evaluate(`openBundleFromExternalPath(${JSON.stringify(bundle)}, { skipConfirm: true })`);
            await evaluate(`(() => {
                window.previewCalls = [];
                previewAttachmentTarget = async reference => { window.previewCalls.push(reference.absolutePath); return { ok: true }; };
            })()`);
            let checked = 0;
            for (const key of ['Space', 'Return', 'Right']) {
                for (const type of ['kangarooAttachment', 'kangarooPdf', 'image']) {
                    for (const trailing of [true, false]) {
                        const position = await evaluate(`(async () => {
                            const card = { type: ${JSON.stringify(type)}, attrs: {
                                href: ${JSON.stringify(type === 'kangarooPdf' ? 'attachments/file.pdf' : 'attachments/file.txt')},
                                label: 'file', src: 'attachments/image.png', width: 180, height: 180
                            }};
                            const content = card.type === 'kangarooAttachment'
                                ? [{ type: 'paragraph', content: [card] }] : [card];
                            if (${trailing}) content.push({ type: 'paragraph', content: [{ type: 'text', text: 'next' }] });
                            window.editor.setDocumentJson({ type: 'doc', content });
                            const element = window.editor.editor.view.dom.querySelector(
                                card.type === 'image' ? '[data-kangaroo-image-line] img' : card.type === 'kangarooAttachment' ? '.kangaroo-file-card-title' : '.kangaroo-pdf-label'
                            );
                            await new Promise(resolve => setTimeout(resolve, 100));
                            element.scrollIntoView({ block: 'center' });
                            const rect = element.getBoundingClientRect();
                            return { x: Math.round(rect.x + rect.width / 2), y: Math.round(rect.y + rect.height / 2) };
                        })()`);
                        window.webContents.sendInputEvent({ type: 'mouseDown', ...position, button: 'left', clickCount: 1 });
                        window.webContents.sendInputEvent({ type: 'mouseUp', ...position, button: 'left', clickCount: 1 });
                        await wait(80);
                        await evaluate('window.editor.editor.view.focus()');
                        assert.equal(await evaluate('window.editor.editor.state.selection.node?.type.name'), type);
                        const before = await evaluate('JSON.stringify(window.editor.editor.getJSON())');
                        await evaluate('window.previewCalls.length = 0');
                        window.webContents.sendInputEvent({ type: 'keyDown', keyCode: key });
                        if (key !== 'Right') {
                            window.webContents.sendInputEvent({ type: 'char', keyCode: key === 'Space' ? ' ' : '\r' });
                        }
                        window.webContents.sendInputEvent({ type: 'keyUp', keyCode: key });
                        await wait(100);
                        if (key === 'Space') {
                            assert.equal(await evaluate('JSON.stringify(window.editor.editor.getJSON())'), before, 'Preview must not change document content');
                            assert.equal(await evaluate('window.editor.editor.state.selection.node?.type.name'), type);
                            const filename = type === 'image' ? 'image.png' : type === 'kangarooPdf' ? 'file.pdf' : 'file.txt';
                            assert.deepEqual(await evaluate('window.previewCalls'), [path.join(bundle, 'attachments', filename)]);
                            checked++;
                            continue;
                        }
                        await evaluate(`(() => {
                            const assert = nodeRequire('assert/strict');
                            const editor = window.editor.editor;
                            const selection = editor.state.selection;
                            assert.equal(selection.constructor.name, 'TextSelection');
                            assert.ok(selection.empty);
                            assert.equal(selection.$from.index(0), 1);
                            assert.equal(selection.$from.parentOffset, 0);
                            assert.equal(editor.state.doc.childCount, 2);
                            assert.equal(editor.state.doc.textContent, ${JSON.stringify(trailing ? 'next' : '')});
                            assert.equal(editor.view.dom.querySelectorAll('.ProseMirror-selectednode, .is-selected').length, 0);
                            assert.equal(editor.view.dom.classList.contains('ProseMirror-hideselection'), false);
                            assert.equal(document.activeElement, editor.view.dom);
                        })()`);
                        window.webContents.sendInputEvent({ type: 'char', keyCode: 'X' });
                        await wait(60);
                        assert.equal(await evaluate('window.editor.editor.state.doc.child(1).textContent'), trailing ? 'Xnext' : 'X');
                        checked++;
                    }
                }
            }
            const migrationResult = await evaluate(`(() => {
                const assert = nodeRequire('assert/strict');
                const editor = window.editor;
                const p = content => ({ type: 'paragraph', content });
                const text = text => ({ type: 'text', text });
                const attachment = { type: 'kangarooAttachment', attrs: { href: 'attachments/file.txt', label: 'file', id: 'old-attachment' } };
                const image = { type: 'image', attrs: { src: 'attachments/image.png', alt: 'picture', width: 180, id: 'old-image' } };
                const mixed = [text('before'), attachment, text('between'), image, text('after')];
                const containers = [
                    p(mixed),
                    { type: 'heading', attrs: { level: 2 }, content: mixed },
                    { type: 'bulletList', content: [{ type: 'listItem', content: [p([attachment, image])] }] },
                    { type: 'taskList', content: [{ type: 'taskItem', attrs: { checked: true }, content: [p([attachment, image])] }] },
                    { type: 'blockquote', content: [p(mixed)] },
                    { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableHeader', content: [p(mixed)] }] }] }
                ];
                const media = () => {
                    const nodes = [];
                    editor.editor.state.doc.descendants((node, pos, parent) => {
                        if (!['image', 'kangarooAttachment'].includes(node.type.name)) return;
                        assert.ok(node.isBlock);
                        assert.equal(parent.isTextblock, false);
                        nodes.push({ type: node.type.name, href: node.attrs.href || node.attrs.src });
                    });
                    editor.editor.state.doc.check();
                    return nodes;
                };
                for (const container of containers) {
                    assert.ok(editor.setDocumentJson({ type: 'doc', content: [container] }));
                    const before = media();
                    assert.equal(before.length, 2);
                    const json = editor.editor.getJSON();
                    const originalText = editor.editor.state.doc.textContent;
                    assert.ok(JSON.stringify(json).includes('old-image'));
                    assert.ok(JSON.stringify(json).includes('old-attachment'));
                    assert.ok(editor.setDocumentJson(json));
                    assert.deepEqual(editor.editor.getJSON(), json, 'JSON reload is idempotent');
                    const markdown = editor.getValue();
                    assert.ok(markdown.includes('attachments/image.png'), markdown);
                    assert.ok(markdown.includes('attachments/file.txt'), markdown);
                    editor.setValue(markdown);
                    assert.deepEqual(media(), before, markdown);
                    assert.equal(editor.editor.state.doc.textContent.replace(/\\s/g, ''), originalText.replace(/\\s/g, ''));
                }
                editor.setDocumentJson({ type: 'doc', content: [p([])] });
                assert.ok(editor.insertSliceJson({ content: [p(mixed)], openStart: 1, openEnd: 1 }));
                assert.equal(media().length, 2);
                assert.equal(editor.editor.state.doc.textContent, 'beforebetweenafter');
                editor.setDocumentJson({ type: 'doc', content: [p([])] });
                assert.ok(editor.insertSliceJson({ content: [p([image])], openStart: 1, openEnd: 1 }));
                assert.equal(media().length, 1);
                editor.setValue('before ![picture](attachments/image.png) after');
                assert.equal(media().length, 1);
                assert.ok(editor.editor.state.doc.textContent.includes('before'));
                assert.ok(editor.editor.state.doc.textContent.includes('after'));
                editor.setValue('**before ![picture](attachments/image.png) after**');
                assert.equal(media().length, 1);
                assert.ok(editor.editor.state.doc.firstChild.firstChild.marks.some(mark => mark.type.name === 'bold'));
                for (const insert of [
                    () => editor.insertImage('attachments/image.png'),
                    () => editor.editor.commands.insertAttachmentLink('attachments/file.txt')
                ]) {
                    editor.setDocumentJson({ type: 'doc', content: [p([text('beforeafter')])] });
                    editor.editor.commands.setTextSelection(7);
                    assert.ok(insert());
                    assert.equal(media().length, 1);
                    assert.equal(editor.editor.state.doc.textContent, 'beforeafter');
                }
                editor.setDocumentJson({ type: 'doc', content: [p([])] });
                assert.ok(editor.insertHtml('<p>before<span data-kangaroo-attachment data-href="attachments/file.txt" data-label="file"></span><img src="attachments/image.png">after</p>'));
                assert.equal(media().length, 2);
                assert.equal(editor.editor.state.doc.textContent, 'beforeafter');
                editor.setDocumentJson({ type: 'doc', content: [attachment, image] });
                editor.editor.view.dom.querySelector('[data-kangaroo-attachment]').style.width = '280px';
                const originalPosition = document.body.dataset.inlineMediaPosition;
                const positions = [];
                for (const position of ['left', 'center', 'right']) {
                    document.body.dataset.inlineMediaPosition = position;
                    positions.push(Array.from(editor.editor.view.dom.querySelectorAll(
                        '[data-kangaroo-attachment], [data-kangaroo-image-line]'
                    )).map(element => element.getBoundingClientRect().left));
                }
                for (let index = 0; index < 2; index++) {
                    assert.ok(positions[1][index] > positions[0][index], 'Center alignment moves the block');
                    assert.ok(positions[2][index] > positions[1][index], 'Right alignment moves the block');
                }
                if (originalPosition) document.body.dataset.inlineMediaPosition = originalPosition;
                else delete document.body.dataset.inlineMediaPosition;
                return 'Legacy JSON, Markdown, lists, tables and clipboard migration passed.';
            })()`);
            console.log(`${checked} native card keyboard checks passed. ${migrationResult}`);
            clearTimeout(timeout);
            app.exit(0);
        } catch (error) {
            console.error(error);
            app.exit(1);
        }
    });
});

require(path.join(root, 'main.js'));
