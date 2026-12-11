const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');

const editorSource = fs.readFileSync(path.join(__dirname, '..', 'wysiwyg-editor.js'), 'utf8');
const rendererSource = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
const sizeHelpers = editorSource.slice(editorSource.indexOf('function formatCompactBytes('), editorSource.indexOf('function isVideoAttachmentHref('));
const refreshMethod = editorSource.slice(editorSource.indexOf('    refreshAttachmentNodeLabels(force = false) {'), editorSource.indexOf('    refreshLinkDomState(force = false) {'));
const statHelper = rendererSource.match(/function getFileStatSignature\(filePath\) \{[\s\S]*?\n\}/)[0];

async function withTimeout(promise) {
    let timer;
    try {
        return await Promise.race([
            promise,
            new Promise((_, reject) => {
                timer = setTimeout(() => reject(new Error('Folder size calculation did not finish')), 2000);
            })
        ]);
    } finally {
        clearTimeout(timer);
    }
}

async function main() {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-attachment-size-'));
    try {
        const folder = path.join(tempRoot, 'folder');
        const nested = path.join(folder, 'nested');
        fs.mkdirSync(nested, { recursive: true });
        fs.writeFileSync(path.join(nested, 'content.txt'), Buffer.alloc(1024));
        fs.writeFileSync(path.join(folder, '.hidden'), Buffer.alloc(500));
        const meta = { textContent: '' };
        const attributes = new Map([['data-href', folder], ['data-label', 'folder']]);
        const card = {
            className: 'kangaroo-file-card kangaroo-attachment-card kangaroo-attachment-attachment-folder is-selected',
            classList: { contains: (name) => card.className.split(' ').includes(name) },
            getAttribute: (name) => attributes.get(name) || '',
            setAttribute: (name, value) => attributes.set(name, value),
            matches: () => false,
            querySelector: (selector) => selector === '.kangaroo-file-card-meta' ? meta : null
        };
        const context = vm.createContext({
            fs, path, setTimeout,
            window: { setTimeout, requestAnimationFrame: (callback) => setTimeout(callback, 0) },
            wt: (text) => text,
            getAttachmentDisplayLabel: (_, label) => label,
            resolvePreviewLinkTarget: (href) => ({ value: href })
        });
        vm.runInContext(`${statHelper}\n${sizeHelpers}\nthis.TestEditor = class { ${refreshMethod} };`, context);
        const editor = new context.TestEditor();
        editor.bundlePath = tempRoot;
        editor.root = { querySelectorAll: (selector) => selector.includes('[data-kangaroo-attachment]') ? [card] : [] };
        editor.resolveLinkDisplayMeta = (href) => ({ kind: 'attachment-folder', badge: '文件夹', absolutePath: href });
        context.window.editor = editor;

        meta.textContent = context.getFileCardSizeLabel({}, folder);
        assert.strictEqual(meta.textContent, '正在计算…');
        const pending = [...context.getDirectorySizeInfo.pending.values()];
        context.getFileCardSizeLabel({}, folder);
        assert.strictEqual(context.getDirectorySizeInfo.pending.size, 1, 'Repeated card renders must share one scan');
        await withTimeout(Promise.all(pending));
        await new Promise((resolve) => setTimeout(resolve, 20));
        assert.strictEqual(meta.textContent, '1.0 KB', 'Scan completion must replace the loading label without user interaction');
        assert.ok(card.classList.contains('kangaroo-file-card'), 'Refreshing the size must preserve file card styling');
        assert.ok(card.classList.contains('is-selected'), 'Refreshing the size must preserve selection');
        assert.strictEqual(context.getDirectorySizeInfo.pending.size, 0);
        assert.strictEqual(context.getFileCardSizeLabel({}, folder), '1.0 KB');
        assert.strictEqual(context.getDirectorySizeInfo.pending.size, 0, 'A cached result must not launch another scan');

        // A hidden window may never receive an animation frame.
        context.window.requestAnimationFrame = () => {};
        for (let index = 0; index < 85; index++) {
            fs.writeFileSync(path.join(nested, `${index}.txt`), 'x');
        }
        const info = await withTimeout(context.calculateDirectorySizeInfoAsync(folder));
        assert.strictEqual(info.bytes, 1024 + 85);
        assert.strictEqual(info.count, 87);
        const emptyFolder = path.join(tempRoot, 'empty');
        fs.mkdirSync(emptyFolder);
        const empty = await context.calculateDirectorySizeInfoAsync(emptyFolder);
        assert.strictEqual(context.formatCompactBytes(empty.bytes), '0 B');
        console.log('Attachment size check passed.');
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
