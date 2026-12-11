const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const {
    atomicWriteFileSync,
    commitBundleFilesSync,
    diffBundleAttachmentSnapshots,
    inspectBundleFilesSync,
    readJsonFileIfExists
} = require('../bundle-storage');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-bundle-storage-'));

try {
    const bundlePath = path.join(tempRoot, 'Example.kangaroo');
    const firstDocument = {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'First' }] }]
    };
    const firstCommit = commitBundleFilesSync({
        folderPath: bundlePath,
        documentJson: firstDocument,
        markdown: '# First\n',
        manifest: {
            documentId: 'document-1',
            title: 'First',
            createdAt: '2026-01-01T00:00:00.000Z'
        },
        now: '2026-01-01T00:00:01.000Z'
    });

    assert.strictEqual(firstCommit.manifest.formatVersion, 2);
    assert.strictEqual(firstCommit.manifest.revision, 1);
    assert.strictEqual(firstCommit.manifest.documentId, 'document-1');
    assert.deepStrictEqual(readJsonFileIfExists(firstCommit.documentPath), firstDocument);
    assert.strictEqual(fs.readFileSync(firstCommit.markdownPath, 'utf8'), '# First\n');
    assert.strictEqual(inspectBundleFilesSync(bundlePath).ok, true);

    const secondDocument = {
        type: 'doc',
        content: [{ type: 'paragraph', content: [{ type: 'text', text: 'Second' }] }]
    };
    const secondCommit = commitBundleFilesSync({
        folderPath: bundlePath,
        documentJson: secondDocument,
        markdown: '# Second\n',
        manifest: firstCommit.manifest,
        now: '2026-01-01T00:00:02.000Z'
    });
    assert.strictEqual(secondCommit.manifest.revision, 2);
    assert.strictEqual(secondCommit.manifest.documentId, 'document-1');
    assert.strictEqual(inspectBundleFilesSync(bundlePath).ok, true);

    atomicWriteFileSync(secondCommit.markdownPath, '# Changed outside Kangaroo\n');
    const changedMarkdownInspection = inspectBundleFilesSync(bundlePath);
    assert.strictEqual(changedMarkdownInspection.ok, false);
    assert.strictEqual(changedMarkdownInspection.reason, 'markdown-hash-mismatch');
    assert.strictEqual(changedMarkdownInspection.documentHashMatches, true);

    atomicWriteFileSync(secondCommit.documentPath, '{"type":"doc","content":[]}\n');
    const changedDocumentInspection = inspectBundleFilesSync(bundlePath);
    assert.strictEqual(changedDocumentInspection.ok, false);
    assert.strictEqual(changedDocumentInspection.reason, 'document-hash-mismatch');

    assert.throws(
        () => commitBundleFilesSync({ folderPath: '', documentJson: firstDocument, markdown: '' }),
        /bundle folder path/i
    );

    const temporaryFiles = fs.readdirSync(bundlePath).filter((name) => name.endsWith('.tmp'));
    assert.deepStrictEqual(temporaryFiles, []);

    const attachmentEntry = (name, identity, overrides = {}) => ({
        absolutePath: path.join(bundlePath, 'attachments', name),
        relativePath: name,
        identity,
        size: 128,
        mtimeMs: 123456,
        isDirectory: false,
        ...overrides
    });
    assert.deepStrictEqual(
        diffBundleAttachmentSnapshots(
            new Map([['old', attachmentEntry('old.pdf', '1:100')]]),
            new Map([['new', attachmentEntry('renamed.pdf', '1:100')]])
        ),
        [{
            oldAbsolutePath: path.join(bundlePath, 'attachments', 'old.pdf'),
            newAbsolutePath: path.join(bundlePath, 'attachments', 'renamed.pdf')
        }]
    );
    assert.deepStrictEqual(
        diffBundleAttachmentSnapshots(
            new Map([
                ['first', attachmentEntry('first.pdf', '1:200')],
                ['second', attachmentEntry('second.pdf', '1:200')]
            ]),
            new Map([
                ['first', attachmentEntry('first.pdf', '1:200')],
                ['second', attachmentEntry('second.pdf', '1:200')],
                ['inserted', attachmentEntry('inserted.pdf', '1:200')]
            ])
        ),
        [],
        'Duplicate filesystem identities must never be interpreted as attachment renames'
    );
    assert.deepStrictEqual(
        diffBundleAttachmentSnapshots(
            new Map([['old', attachmentEntry('old.pdf', '1:300')]]),
            new Map([['inserted', attachmentEntry('inserted.pdf', '1:300', { size: 256, mtimeMs: 654321 })]])
        ),
        [],
        'A reused inode with different metadata must not be interpreted as a rename'
    );
    assert.deepStrictEqual(
        diffBundleAttachmentSnapshots(
            new Map([['existing', attachmentEntry('existing.pdf', '1:400')]]),
            new Map([
                ['existing', attachmentEntry('existing.pdf', '1:400')],
                ['inserted', attachmentEntry('inserted.pdf', '1:500')]
            ])
        ),
        [],
        'Adding an attachment must not rename an existing attachment'
    );

    console.log('Bundle storage check passed.');
} finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
}
