const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
    commitBundleFiles,
    inspectBundleFilesSync,
    readJsonFileIfExists
} = require('../bundle-storage');

async function main() {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-bundle-storage-async-'));
    try {
        const bundlePath = path.join(tempRoot, 'Async.kangaroo');
        const documentJson = {
            type: 'doc',
            content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Async' }] }]
        };
        const committed = await commitBundleFiles({
            folderPath: bundlePath,
            documentJson,
            markdown: '# Async\n',
            manifest: { documentId: 'async-document', title: 'Async' },
            now: '2026-01-01T00:00:00.000Z'
        });

        assert.strictEqual(committed.manifest.revision, 1);
        assert.deepStrictEqual(readJsonFileIfExists(committed.documentPath), documentJson);
        assert.strictEqual(fs.readFileSync(committed.markdownPath, 'utf8'), '# Async\n');
        assert.strictEqual(inspectBundleFilesSync(bundlePath).ok, true);

        const secondCommit = await commitBundleFiles({
            folderPath: bundlePath,
            documentJson: {
                type: 'doc',
                content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Async second revision' }] }]
            },
            markdown: '# Async second revision\n',
            manifest: committed.manifest,
            now: '2026-01-01T00:00:01.000Z'
        });
        assert.strictEqual(secondCommit.manifest.revision, 2);
        assert.strictEqual(inspectBundleFilesSync(bundlePath).ok, true);
        assert.deepStrictEqual(
            fs.readdirSync(bundlePath).filter((name) => name.endsWith('.tmp')),
            []
        );
        console.log('Async bundle storage check passed.');
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

main().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
