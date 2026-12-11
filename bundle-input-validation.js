const fs = require('fs');
const path = require('path');

function isFile(filePath) {
    try { return fs.statSync(filePath).isFile(); } catch { return false; }
}

function inspectBundleInput(input, { textBundleOnly = false } = {}) {
    const target = String(input || '').trim();
    let stat;
    try { stat = fs.statSync(target); } catch { return { ok: false, reason: 'missing' }; }
    if (!stat.isDirectory()) return { ok: false, reason: 'unsupported' };
    const extension = path.extname(target).toLowerCase();
    let textBundleMetadata = false;
    try {
        const info = JSON.parse(fs.readFileSync(path.join(target, 'info.json'), 'utf8'));
        textBundleMetadata = typeof info.type === 'string' && /(?:^|[./])markdown$/i.test(info.type);
    } catch { /* A named TextBundle may have no metadata. */ }
    const kangaroo = extension === '.kangaroo';
    const textBundle = !kangaroo && (extension === '.textbundle' || textBundleMetadata);
    if ((!kangaroo && !textBundle) || (textBundleOnly && !textBundle)) return { ok: false, reason: 'unsupported' };
    const hasMarkdown = ['text.md', 'text.markdown'].some(name => isFile(path.join(target, name)));
    const documentPath = path.join(target, 'document.json');
    const hasDocument = isFile(documentPath);
    if (textBundle && !hasMarkdown) return { ok: false, reason: 'missing-markdown' };
    if (kangaroo && !hasMarkdown && !hasDocument) return { ok: false, reason: 'missing-content' };
    if (fs.existsSync(documentPath)) {
        try {
            const document = JSON.parse(fs.readFileSync(documentPath, 'utf8'));
            if (!document || document.type !== 'doc') throw new Error('Invalid document');
        } catch { return { ok: false, reason: 'corrupt-document' }; }
    }
    return { ok: true, kind: kangaroo ? 'kangaroo' : 'textbundle' };
}

module.exports = { inspectBundleInput };
