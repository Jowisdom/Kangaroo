const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const BUNDLE_FORMAT_VERSION = 2;
const DEFAULT_MANIFEST_FILE = 'manifest.json';
const DEFAULT_DOCUMENT_FILE = 'document.json';
const DEFAULT_MARKDOWN_FILE = 'text.md';

function hashText(value) {
    return crypto.createHash('sha256').update(String(value ?? ''), 'utf8').digest('hex');
}

function serializeJson(value) {
    return `${JSON.stringify(value, null, 2)}\n`;
}

function readJsonFileIfExists(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
        return JSON.parse(fs.readFileSync(filePath, 'utf8'));
    } catch {
        return null;
    }
}

function diffBundleAttachmentSnapshots(previousSnapshot, nextSnapshot) {
    const toEntries = (snapshot) => {
        if (!snapshot) return [];
        if (snapshot instanceof Map) return Array.from(snapshot.values());
        if (Array.isArray(snapshot)) return snapshot;
        if (typeof snapshot[Symbol.iterator] === 'function') return Array.from(snapshot);
        return [];
    };
    const groupEntries = (entries, readKey) => {
        const groups = new Map();
        for (const entry of entries) {
            const key = readKey(entry);
            if (!key) continue;
            const group = groups.get(key) || [];
            group.push(entry);
            groups.set(key, group);
        }
        return groups;
    };
    const metadataMatches = (previousEntry, nextEntry) => {
        if (Boolean(previousEntry?.isDirectory) !== Boolean(nextEntry?.isDirectory)) {
            return false;
        }
        if (
            previousEntry?.size != null
            && nextEntry?.size != null
            && Number(previousEntry.size) !== Number(nextEntry.size)
        ) {
            return false;
        }
        if (
            previousEntry?.mtimeMs != null
            && nextEntry?.mtimeMs != null
            && Math.round(Number(previousEntry.mtimeMs)) !== Math.round(Number(nextEntry.mtimeMs))
        ) {
            return false;
        }
        return true;
    };

    const previousEntries = toEntries(previousSnapshot);
    const nextEntries = toEntries(nextSnapshot);
    const identityKey = (entry) => entry?.identity
        ? `${entry.isDirectory ? 'dir' : 'file'}:${entry.identity}`
        : '';
    const fallbackKey = (entry) => !entry?.identity
        ? `${entry?.isDirectory ? 'dir' : 'file'}:${path.basename(String(entry?.relativePath || ''))}|${entry?.size ?? ''}|${entry?.mtimeMs ?? ''}`
        : '';
    const previousByIdentity = groupEntries(previousEntries, identityKey);
    const nextByIdentity = groupEntries(nextEntries, identityKey);
    const previousFallback = groupEntries(previousEntries, fallbackKey);
    const nextFallback = groupEntries(nextEntries, fallbackKey);
    const renamePairs = [];
    const renamedDirectorySources = [];
    const matchedPreviousPaths = new Set();
    const matchedNextPaths = new Set();
    const isInsideRenamedDirectory = (absolutePath) => {
        const normalizedPath = path.resolve(String(absolutePath || ''));
        return renamedDirectorySources.some((directoryPath) => {
            const normalizedDirectory = path.resolve(String(directoryPath || ''));
            return normalizedPath === normalizedDirectory || normalizedPath.startsWith(`${normalizedDirectory}${path.sep}`);
        });
    };
    const addUniqueMatches = (previousGroups, nextGroups) => {
        for (const [key, previousGroup] of previousGroups) {
            const nextGroup = nextGroups.get(key) || [];
            // A filesystem identity is only safe when it identifies exactly one
            // entry in both snapshots. Network and synchronized filesystems can
            // return duplicate or reused inode values.
            if (previousGroup.length !== 1 || nextGroup.length !== 1) {
                continue;
            }

            const previousEntry = previousGroup[0];
            const nextEntry = nextGroup[0];
            if (
                !previousEntry?.absolutePath
                || !nextEntry?.absolutePath
                || previousEntry.relativePath === nextEntry.relativePath
                || matchedPreviousPaths.has(previousEntry.absolutePath)
                || matchedNextPaths.has(nextEntry.absolutePath)
                || isInsideRenamedDirectory(previousEntry.absolutePath)
                || !metadataMatches(previousEntry, nextEntry)
            ) {
                continue;
            }

            if (previousEntry.isDirectory) {
                renamedDirectorySources.push(previousEntry.absolutePath);
            }
            matchedPreviousPaths.add(previousEntry.absolutePath);
            matchedNextPaths.add(nextEntry.absolutePath);
            renamePairs.push({
                oldAbsolutePath: previousEntry.absolutePath,
                newAbsolutePath: nextEntry.absolutePath
            });
        }
    };

    addUniqueMatches(previousByIdentity, nextByIdentity);
    addUniqueMatches(previousFallback, nextFallback);
    return renamePairs;
}

function fsyncDirectoryBestEffort(directoryPath) {
    if (process.platform === 'win32') return;
    let descriptor = null;
    try {
        descriptor = fs.openSync(directoryPath, 'r');
        fs.fsyncSync(descriptor);
    } catch {
        // Some network and virtual file systems do not support directory fsync.
    } finally {
        if (descriptor != null) {
            try {
                fs.closeSync(descriptor);
            } catch {
                // Ignore close failures after the content file has been committed.
            }
        }
    }
}

async function fsyncDirectoryBestEffortAsync(directoryPath) {
    if (process.platform === 'win32') return;
    let handle = null;
    try {
        handle = await fs.promises.open(directoryPath, 'r');
        await handle.sync();
    } catch {
        // Some network and virtual file systems do not support directory fsync.
    } finally {
        if (handle) {
            try {
                await handle.close();
            } catch {
                // Ignore close failures after the content file has committed.
            }
        }
    }
}

function atomicWriteFileSync(filePath, content, options = {}) {
    const directoryPath = path.dirname(filePath);
    fs.mkdirSync(directoryPath, { recursive: true });

    const encoding = options.encoding === undefined ? 'utf8' : options.encoding;
    const mode = options.mode;
    const nonce = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const temporaryPath = path.join(directoryPath, `.${path.basename(filePath)}.${nonce}.tmp`);
    let descriptor = null;

    try {
        descriptor = fs.openSync(temporaryPath, 'wx', mode);
        if (Buffer.isBuffer(content)) {
            fs.writeFileSync(descriptor, content);
        } else {
            fs.writeFileSync(descriptor, String(content ?? ''), encoding);
        }
        fs.fsyncSync(descriptor);
        fs.closeSync(descriptor);
        descriptor = null;
        fs.renameSync(temporaryPath, filePath);
        fsyncDirectoryBestEffort(directoryPath);
    } catch (error) {
        if (descriptor != null) {
            try {
                fs.closeSync(descriptor);
            } catch {
                // Preserve the original write error.
            }
        }
        try {
            fs.rmSync(temporaryPath, { force: true });
        } catch {
            // Preserve the original write error.
        }
        throw error;
    }

    return filePath;
}

async function atomicWriteFile(filePath, content, options = {}) {
    const directoryPath = path.dirname(filePath);
    await fs.promises.mkdir(directoryPath, { recursive: true });

    const encoding = options.encoding === undefined ? 'utf8' : options.encoding;
    const mode = options.mode;
    const nonce = `${process.pid}-${Date.now()}-${crypto.randomBytes(6).toString('hex')}`;
    const temporaryPath = path.join(directoryPath, `.${path.basename(filePath)}.${nonce}.tmp`);
    let handle = null;

    try {
        handle = await fs.promises.open(temporaryPath, 'wx', mode);
        await handle.writeFile(Buffer.isBuffer(content) ? content : String(content ?? ''), Buffer.isBuffer(content) ? undefined : encoding);
        await handle.sync();
        await handle.close();
        handle = null;
        await fs.promises.rename(temporaryPath, filePath);
        await fsyncDirectoryBestEffortAsync(directoryPath);
    } catch (error) {
        if (handle) {
            try {
                await handle.close();
            } catch {
                // Preserve the original write error.
            }
        }
        try {
            await fs.promises.rm(temporaryPath, { force: true });
        } catch {
            // Preserve the original write error.
        }
        throw error;
    }

    return filePath;
}

function normalizeRevision(value) {
    const revision = Number(value || 0);
    return Number.isSafeInteger(revision) && revision >= 0 ? revision : 0;
}

function buildCommittedManifest({ manifest = {}, documentText, markdownText, now = new Date().toISOString() }) {
    const previousRevision = normalizeRevision(manifest.revision);
    const documentFile = String(manifest.document?.file || DEFAULT_DOCUMENT_FILE);
    const markdownFile = String(manifest.markdown?.file || DEFAULT_MARKDOWN_FILE);
    const revision = previousRevision + 1;

    return {
        ...manifest,
        format: 'kangaroo',
        formatVersion: Math.max(BUNDLE_FORMAT_VERSION, Number(manifest.formatVersion || 0)),
        revision,
        updatedAt: now,
        documentFormat: manifest.documentFormat || 'tiptap-json',
        document: {
            ...(manifest.document && typeof manifest.document === 'object' ? manifest.document : {}),
            file: documentFile,
            sha256: hashText(documentText),
            revision
        },
        markdown: {
            ...(manifest.markdown && typeof manifest.markdown === 'object' ? manifest.markdown : {}),
            file: markdownFile,
            sha256: hashText(markdownText),
            generatedFromRevision: revision
        }
    };
}

function commitBundleFilesSync(options = {}) {
    const rawFolderPath = String(options.folderPath || '').trim();
    if (!rawFolderPath) throw new Error('A bundle folder path is required.');
    const folderPath = path.resolve(rawFolderPath);
    if (!options.documentJson || typeof options.documentJson !== 'object') {
        throw new Error('A serializable document JSON object is required.');
    }

    fs.mkdirSync(folderPath, { recursive: true });
    const manifestPath = path.join(folderPath, options.manifestFile || DEFAULT_MANIFEST_FILE);
    const previousManifest = readJsonFileIfExists(manifestPath) || {};
    const manifestBase = {
        ...previousManifest,
        ...(options.manifest && typeof options.manifest === 'object' ? options.manifest : {})
    };
    const documentText = serializeJson(options.documentJson);
    const markdownText = String(options.markdown ?? '');
    const committedManifest = buildCommittedManifest({
        manifest: manifestBase,
        documentText,
        markdownText,
        now: options.now
    });

    const documentPath = path.join(folderPath, committedManifest.document.file);
    const markdownPath = path.join(folderPath, committedManifest.markdown.file);

    // The manifest is committed last. A stale manifest therefore identifies an
    // interrupted multi-file save and can be repaired from the authoritative JSON.
    atomicWriteFileSync(documentPath, documentText);
    atomicWriteFileSync(markdownPath, markdownText);
    atomicWriteFileSync(manifestPath, serializeJson(committedManifest));

    return {
        manifest: committedManifest,
        manifestPath,
        documentPath,
        markdownPath,
        documentText,
        markdownText
    };
}

async function commitBundleFiles(options = {}) {
    const rawFolderPath = String(options.folderPath || '').trim();
    if (!rawFolderPath) throw new Error('A bundle folder path is required.');
    const folderPath = path.resolve(rawFolderPath);
    if (!options.documentJson || typeof options.documentJson !== 'object') {
        throw new Error('A serializable document JSON object is required.');
    }

    await fs.promises.mkdir(folderPath, { recursive: true });
    const manifestPath = path.join(folderPath, options.manifestFile || DEFAULT_MANIFEST_FILE);
    const previousManifest = readJsonFileIfExists(manifestPath) || {};
    const manifestBase = {
        ...previousManifest,
        ...(options.manifest && typeof options.manifest === 'object' ? options.manifest : {})
    };
    const documentText = serializeJson(options.documentJson);
    const markdownText = String(options.markdown ?? '');
    const committedManifest = buildCommittedManifest({
        manifest: manifestBase,
        documentText,
        markdownText,
        now: options.now
    });

    const documentPath = path.join(folderPath, committedManifest.document.file);
    const markdownPath = path.join(folderPath, committedManifest.markdown.file);

    await atomicWriteFile(documentPath, documentText);
    await atomicWriteFile(markdownPath, markdownText);
    await atomicWriteFile(manifestPath, serializeJson(committedManifest));

    return {
        manifest: committedManifest,
        manifestPath,
        documentPath,
        markdownPath,
        documentText,
        markdownText
    };
}

function inspectBundleFilesSync(folderPath, options = {}) {
    const normalizedFolder = path.resolve(String(folderPath || ''));
    const manifestPath = path.join(normalizedFolder, options.manifestFile || DEFAULT_MANIFEST_FILE);
    const manifest = readJsonFileIfExists(manifestPath);
    if (!manifest) {
        return { ok: false, reason: 'missing-or-invalid-manifest', manifestPath };
    }

    const documentPath = path.join(normalizedFolder, String(manifest.document?.file || DEFAULT_DOCUMENT_FILE));
    const markdownPath = path.join(normalizedFolder, String(manifest.markdown?.file || DEFAULT_MARKDOWN_FILE));
    if (!fs.existsSync(documentPath)) {
        return { ok: false, reason: 'missing-document', manifest, manifestPath, documentPath, markdownPath };
    }

    const documentText = fs.readFileSync(documentPath, 'utf8');
    const markdownText = fs.existsSync(markdownPath) ? fs.readFileSync(markdownPath, 'utf8') : '';
    const documentHashMatches = !manifest.document?.sha256 || manifest.document.sha256 === hashText(documentText);
    const markdownHashMatches = !manifest.markdown?.sha256 || manifest.markdown.sha256 === hashText(markdownText);

    return {
        ok: documentHashMatches && markdownHashMatches,
        reason: documentHashMatches ? (markdownHashMatches ? '' : 'markdown-hash-mismatch') : 'document-hash-mismatch',
        manifest,
        manifestPath,
        documentPath,
        markdownPath,
        documentText,
        markdownText,
        documentHashMatches,
        markdownHashMatches
    };
}

module.exports = {
    BUNDLE_FORMAT_VERSION,
    atomicWriteFile,
    atomicWriteFileSync,
    buildCommittedManifest,
    commitBundleFiles,
    commitBundleFilesSync,
    diffBundleAttachmentSnapshots,
    hashText,
    inspectBundleFilesSync,
    readJsonFileIfExists,
    serializeJson
};
