const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { Schema } = require('@tiptap/pm/model');
const { markdownPasteSource, findRanges, documents, exportMarkdown } = require('../document-tools');

const schema = new Schema({
    nodes: { doc: { content: 'p+' }, p: { content: 'inline*' }, text: { group: 'inline' },
        image: { group: 'inline', inline: true, atom: true } },
    marks: { bold: {} }
});
const doc = schema.node('doc', null, [
    schema.node('p', null, [schema.text('🌏Fo'), schema.text('o.*', [schema.mark('bold')])]),
    schema.node('p', null, [schema.text('foo'), schema.node('image'), schema.text('.*')])
]);
assert.deepEqual(findRanges(doc, 'foo.*'), [{ from: 3, to: 8 }]);
assert.deepEqual(findRanges(doc, 'foo.*', true), []);
assert.deepEqual(findRanges(doc, '.*foo'), []);
assert.equal(markdownPasteSource('\\# Heading\r\n\r\n\\- item'), '# Heading\n- item');
assert.equal(markdownPasteSource('abc\nxyz'), null);
assert.equal(markdownPasteSource('![X](file:///etc/passwd)'), null);
assert.equal(markdownPasteSource('![X](https://example.org/x.png)'), '![X](https://example.org/x.png)');
assert.equal(markdownPasteSource('# hi\n<img src="file:///foo">'), null);

async function checkFiles() {
    const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'kangaroo-docs-'));
    try {
        const notebook = path.join(temp, 'workspace');
        const source = path.join(notebook, 'Note.kangaroo');
        const out = path.join(temp, 'exports');
        const mkdir = dir => fs.mkdir(dir, { recursive: true });
        await mkdir(out);
        await mkdir(path.join(source, 'attachments', 'nested'));
        await fs.writeFile(path.join(source, 'attachments', 'nested', 'x y.txt'), 'bytes');
        await fs.writeFile(path.join(source, 'text.md'), '# Note');
        await fs.writeFile(path.join(notebook, 'draft.md'), 'draft');
        for (const dir of ['.hidden', '回收站']) {
            await mkdir(path.join(notebook, dir));
            await fs.writeFile(path.join(notebook, dir, 'hidden.md'), '');
        }
        if (process.platform !== 'win32') await fs.symlink(notebook, path.join(notebook, 'link'));
        const found = [];
        for await (const file of documents(notebook)) found.push(path.basename(file));
        assert.deepEqual(found.sort(), ['Note.kangaroo', 'draft.md']);
        for await (const file of documents(notebook, () => true)) assert.fail(file);
        const md = '[file](attachments/nested/x%20y.txt) [link](https://example.org/)';
        const output = await exportMarkdown(out, 'Copy', md, source);
        assert.equal(await fs.readFile(output, 'utf8'), '[file](assets/1-x%20y.txt) [link](https://example.org/)');
        assert.equal(await fs.readFile(path.join(out, 'Copy', 'assets', '1-x y.txt'), 'utf8'), 'bytes');
        assert.notEqual(await exportMarkdown(out, 'Copy', md, source), output);
        for (const name of ['../draft.md', 'missing.txt', '%2e%2e/draft.md']) {
            await assert.rejects(exportMarkdown(out, 'Unsafe', '[x](' + name + ')', source));
        }
        if (process.platform !== 'win32') {
            await fs.symlink(path.join(notebook, 'draft.md'), path.join(source, 'link'));
            await assert.rejects(exportMarkdown(out, 'Unsafe', '[x](link)', source));
        }
        assert.deepEqual((await fs.readdir(out)).sort(), ['Copy', 'Copy-1']);
        console.log('Document tools check passed');
    } finally {
        await fs.rm(temp, { force: true, recursive: true });
    }
}
checkFiles().catch(error => { console.error(error); process.exitCode = 1; });
