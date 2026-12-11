const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const crypto = require('crypto');

const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
const helpers = source.slice(source.indexOf('function copyFileBufferedSync('), source.indexOf('function movePathRobustSync('));

function loadHelpers(copyError = '', writeLimit = Infinity) {
    let opens = 0;
    function rejectCopy(from, to) {
        if (!copyError) return fs.copyFileSync(from, to);
        if (['ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EIO', 'EBUSY', 'EXDEV'].includes(copyError)) {
            fs.writeFileSync(to, 'partial native copy that must be replaced');
        }
        throw Object.assign(new Error(copyError), { code: copyError });
    }
    const wrappedFs = {
        ...fs,
        copyFileSync: rejectCopy,
        openSync(...args) { opens++; return fs.openSync(...args); },
        writeSync(fd, buffer, offset, length) {
            return fs.writeSync(fd, buffer, offset, Math.min(length, writeLimit));
        },
        promises: {
            ...fs.promises,
            async copyFile(from, to) { return rejectCopy(from, to); },
            async open(...args) {
                opens++;
                const handle = await fs.promises.open(...args);
                return {
                    read: (...readArgs) => handle.read(...readArgs),
                    write: (buffer, offset, length) => handle.write(buffer, offset, Math.min(length, writeLimit)),
                    close: () => handle.close()
                };
            }
        }
    };
    const context = vm.createContext({ fs: wrappedFs, path, Buffer,
        ensureDirectory: dir => fs.mkdirSync(dir, { recursive: true }) });
    vm.runInContext(helpers, context);
    return { context, opens: () => opens };
}

async function main() {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-file-copy-'));
    let nasRoot;
    try {
        const bytes = crypto.randomBytes(2 * 1024 * 1024 + 97);
        const from = path.join(root, 'source.bin');
        fs.writeFileSync(from, bytes);
        for (const code of ['', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EIO', 'EBUSY', 'EXDEV']) {
            const { context } = loadHelpers(code, 8191);
            for (const mode of ['Sync', 'Async']) {
                const to = path.join(root, `${code || 'native'}-${mode}`, '附件.bin');
                await context[`copyFileRobust${mode}`](from, to);
                assert.deepStrictEqual(fs.readFileSync(to), bytes, `${code} ${mode}: all bytes must survive short writes`);
                fs.writeFileSync(from, '');
                await context[`copyFileRobust${mode}`](from, to);
                assert.strictEqual(fs.statSync(to).size, 0, 'Empty input must truncate any partial native copy');
                fs.writeFileSync(from, bytes);
            }
        }
        for (const code of ['EACCES', 'EPERM', 'ENOENT', 'ENOSPC']) {
            const { context, opens } = loadHelpers(code);
            assert.throws(() => context.copyFileRobustSync(from, path.join(root, 'denied')), { code });
            await assert.rejects(context.copyFileRobustAsync(from, path.join(root, 'denied')), { code });
            assert.strictEqual(opens(), 0, 'Unrelated errors must not trigger fallback');
        }
        const { context } = loadHelpers('ENOTSUP', 0);
        assert.throws(() => context.copyFileRobustSync(from, path.join(root, 'stalled')), { code: 'EIO' });
        await assert.rejects(context.copyFileRobustAsync(from, path.join(root, 'stalled')), { code: 'EIO' });

        if (process.env.KANGAROO_COPY_TEST_DIR) {
            nasRoot = fs.mkdtempSync(path.join(process.env.KANGAROO_COPY_TEST_DIR, '.kangaroo-copy-check-'));
            const real = vm.createContext({ fs, path, Buffer,
                ensureDirectory: dir => fs.mkdirSync(dir, { recursive: true }) });
            vm.runInContext(helpers, real);
            for (const mode of ['Sync', 'Async']) {
                const to = path.join(nasRoot, `中文 空格-${mode}.bin`);
                await real[`copyFileRobust${mode}`](from, to);
                assert.deepStrictEqual(fs.readFileSync(to), bytes, `NAS ${mode}: content must match`);
            }
            console.log('NAS copy verification passed (sync and async, >2 MB, Chinese filenames).');
        }
        console.log('File copy checks passed.');
    } finally {
        if (nasRoot) fs.rmSync(nasRoot, { recursive: true, force: true });
        fs.rmSync(root, { recursive: true, force: true });
    }
}

main().catch(error => { console.error(error); process.exitCode = 1; });
