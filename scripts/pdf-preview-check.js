const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { fileURLToPath, pathToFileURL } = require('url');
const { getPdfJsDocumentOptions } = require('../wysiwyg-editor');
const packageJson = require('../package.json');

// An unembedded Chinese font using the same predefined encoding as railway PDFs.
// Keep the fixture synthetic so no personal attachment data enters the repository.
function createPdf(width, height, rotation = 0) {
    const content = 'BT /F1 24 Tf 40 100 Td <d6d0cec4d4a4c0c0> Tj ET\n'
        + 'BT /F2 18 Tf 40 60 Td (Preview 123) Tj ET\n';
    const objects = [
        '<< /Type /Catalog /Pages 2 0 R >>',
        '<< /Type /Pages /Kids [3 0 R] /Count 1 >>',
        `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${width} ${height}] /Rotate ${rotation} /Resources << /Font << /F1 4 0 R /F2 6 0 R >> >> /Contents 7 0 R >>`,
        '<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /GBK-EUC-H /DescendantFonts [5 0 R] >>',
        '<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 4 >> >>',
        '<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>',
        `<< /Length ${Buffer.byteLength(content)} >>\nstream\n${content}endstream`
    ];
    let pdf = '%PDF-1.7\n';
    const offsets = [0];
    objects.forEach((object, index) => {
        offsets.push(Buffer.byteLength(pdf));
        pdf += `${index + 1} 0 obj\n${object}\nendobj\n`;
    });
    const xref = Buffer.byteLength(pdf);
    pdf += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`;
    pdf += offsets.slice(1).map(offset => `${String(offset).padStart(10, '0')} 00000 n \n`).join('');
    pdf += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`;
    return new Uint8Array(Buffer.from(pdf));
}

async function run() {
    const pdfjs = await import(pathToFileURL(require.resolve('pdfjs-dist/legacy/build/pdf.mjs')).href);
    const { createCanvas } = require('@napi-rs/canvas');
    const options = getPdfJsDocumentOptions(createPdf(600, 400));
    assert.strictEqual(options.cMapPacked, true);
    assert.strictEqual(options.useWorkerFetch, false);

    const resources = [
        ['cMapUrl', 'cmaps', 'GBK-EUC-H.bcmap'],
        ['standardFontDataUrl', 'standard_fonts', 'LiberationSans-Regular.ttf'],
        ['wasmUrl', 'wasm', 'jbig2.wasm']
    ];
    for (const [option, directory, probe] of resources) {
        assert.ok(options[option]?.endsWith('/'), `${option} must be a directory URL`);
        assert.ok(fs.existsSync(fileURLToPath(new URL(probe, options[option]))));
        assert.ok(packageJson.build.extraResources.some(resource =>
            resource.from === `node_modules/pdfjs-dist/${directory}`
            && resource.to === `pdfjs-${directory.replace(/_/g, '-')}`
        ), `${directory} must ship outside the archive for file URL loading`);
    }

    // Packaged resources must take precedence over development dependencies.
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-pdf-resources-'));
    const originalResourcesPath = process.resourcesPath;
    try {
        for (const [, directory, probe] of resources) {
            const target = path.join(tempRoot, `pdfjs-${directory.replace(/_/g, '-')}`, probe);
            fs.mkdirSync(path.dirname(target), { recursive: true });
            fs.writeFileSync(target, 'resource resolution probe');
        }
        process.resourcesPath = tempRoot;
        const packagedOptions = getPdfJsDocumentOptions(null);
        for (const [option] of resources) {
            assert.ok(fileURLToPath(packagedOptions[option]).startsWith(tempRoot + path.sep));
        }
    } finally {
        if (originalResourcesPath === undefined) delete process.resourcesPath;
        else process.resourcesPath = originalResourcesPath;
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }

    // Electron uses file URLs through the DOM loader. Node's loader needs paths.
    const nodeResources = Object.fromEntries(resources.map(([option]) => {
        const localPath = fileURLToPath(options[option]).replace(/\\/g, '/');
        return [option, localPath.endsWith('/') ? localPath : `${localPath}/`];
    }));
    for (const [width, height, rotation] of [[600, 400, 0], [400, 600, 0], [400, 600, 90]]) {
        const task = pdfjs.getDocument({
            ...getPdfJsDocumentOptions(createPdf(width, height, rotation)),
            ...nodeResources,
            verbosity: 0
        });
        try {
            const pdf = await task.promise;
            const page = await pdf.getPage(1);
            const text = (await page.getTextContent()).items.map(item => item.str).join('');
            assert.ok(text.includes('中文预览'), 'Chinese text must survive predefined CMap decoding');
            assert.ok(text.includes('Preview 123'), 'Standard fonts must remain readable');
            const viewport = page.getViewport({ scale: 1 });
            assert.strictEqual(viewport.width, rotation === 90 ? height : width);
            assert.strictEqual(viewport.height, rotation === 90 ? width : height);
            const canvas = createCanvas(viewport.width, viewport.height);
            const context = canvas.getContext('2d');
            await page.render({ canvasContext: context, viewport }).promise;
            const pixels = context.getImageData(0, 0, canvas.width, canvas.height).data;
            let inkPixels = 0;
            for (let index = 0; index < pixels.length; index += 4) {
                if (pixels[index] < 128 && pixels[index + 1] < 128 && pixels[index + 2] < 128) inkPixels++;
            }
            assert.ok(inkPixels > 300, 'Preview must contain rendered text');
        } finally {
            await task.destroy();
        }
    }
    console.log('PDF preview check passed.');
}

run().catch(error => {
    console.error(error);
    process.exitCode = 1;
});
