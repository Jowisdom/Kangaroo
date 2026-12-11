const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { prunePackagedCanvasPackages } = require('./prepare-native-deps');

const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-native-deps-check-'));

try {
    const appOutDir = path.join(tempRoot, 'mac-arm64');
    const napiRoot = path.join(
        appOutDir,
        'Kangaroo.app',
        'Contents',
        'Resources',
        'app.asar.unpacked',
        'node_modules',
        '@napi-rs'
    );
    const keepDir = path.join(napiRoot, 'canvas-darwin-arm64');
    const removeDir = path.join(napiRoot, 'canvas-linux-x64-gnu');
    fs.mkdirSync(keepDir, { recursive: true });
    fs.mkdirSync(removeDir, { recursive: true });
    fs.writeFileSync(path.join(keepDir, 'skia.darwin-arm64.node'), 'test');
    fs.writeFileSync(path.join(removeDir, 'skia.linux-x64-gnu.node'), 'test');

    prunePackagedCanvasPackages({
        electronPlatformName: 'darwin',
        arch: 3,
        appOutDir
    });

    assert.strictEqual(fs.existsSync(keepDir), true);
    assert.strictEqual(fs.existsSync(removeDir), false);
    console.log('Native dependency packaging check passed.');
} finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
}
