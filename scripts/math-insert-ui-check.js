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
const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-math-insert-'));
app.setPath('userData', path.join(temp, 'user-data'));
app.setAppPath(root);
app.whenReady().then(async () => {
    BrowserWindow.prototype.show = () => {};
    BrowserWindow.prototype.focus = () => {};
    try {
        const ready = new Promise((resolve, reject) => {
            const timer = setTimeout(() => reject(new Error('Application did not load')), 15000);
            app.once('browser-window-created', (_, win) => {
                const loadFile = win.loadFile.bind(win);
                win.loadFile = () => loadFile(path.join(root, 'index.html'));
                win.webContents.once('did-finish-load', () => { clearTimeout(timer); resolve(win); });
            });
        });
        require('../main');
        const win = await ready;
        await win.webContents.executeJavaScript(String.raw`(async () => {
            const assert = nodeRequire('assert/strict');
            await waitForEditorReady();
            await createEmptyTab();
            const editor = window.editor.editor;
            const setEmpty = () => { editor.commands.setContent({ type: 'doc', content: [{ type: 'paragraph' }] }); editor.commands.setTextSelection(1); refreshEditorToolbarState(); };
            const edit = async (tool, latex) => {
                const button = document.querySelector('[data-tool="' + tool + '"]');
                assert.equal(button.disabled, false, tool + ' must be enabled');
                button.click();
                const dialog = document.querySelector('.kangaroo-math-editor');
                assert.ok(dialog, tool + ' must open the editor');
                assert.equal(dialog.querySelector('.danger').hidden, true);
                const source = dialog.querySelector('textarea'); source.value = latex; source.dispatchEvent(new Event('input', { bubbles: true }));
                source.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', ctrlKey: tool === 'block-math', bubbles: true }));
                assert.equal(document.querySelector('.kangaroo-math-editor'), null);
            };
            setEmpty(); await edit('inline-math', 'x^2');
            assert.equal(editor.getJSON().content[0].content[0].type, 'kangarooInlineMath');
            assert.equal(editor.getJSON().content[0].content[0].attrs.latex, 'x^2');
            const inline = document.querySelector('.kangaroo-inline-math');
            inline.dispatchEvent(new MouseEvent('dblclick', { bubbles: true }));
            const existing = document.querySelector('.kangaroo-math-editor');
            assert.ok(existing); assert.equal(existing.querySelector('textarea').value, 'x^2');
            existing.querySelector('textarea').value = 'x^3'; existing.querySelector('.primary').click();
            assert.equal(editor.getJSON().content[0].content[0].attrs.latex, 'x^3');
            setEmpty(); await edit('block-math', '\\frac{1}{2}');
            assert.equal(editor.getJSON().content[0].type, 'kangarooBlockMath');
            assert.equal(editor.getJSON().content[0].attrs.latex, '\\frac{1}{2}');
            setEmpty(); document.querySelector('[data-tool="block-math"]').click();
            document.querySelector('.kangaroo-math-editor button:not(.danger):not(.primary)').click();
            assert.equal(editor.getJSON().content[0].type, 'paragraph');
        })()`);
        console.log('Math insertion UI check passed.');
        app.exit(0);
    } catch (error) { console.error(error); app.exit(1); }
});
