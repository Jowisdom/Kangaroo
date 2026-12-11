const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFile } = require('child_process');

if (process.platform !== 'win32') {
    console.log('Windows clipboard check skipped on this platform.');
    process.exit(0);
}

const root = path.resolve(__dirname, '..');
const code = fs.readFileSync(path.join(root, 'main.js'), 'utf8');
const start = code.indexOf('function copyPathsWithWindowsClipboard(');
const end = code.indexOf('\nasync function copyPathToSystemClipboard', start);
assert.ok(start >= 0 && end > start, 'Clipboard function must be present');

const temp = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-clipboard-test-'));
const source = path.join(temp, "中文 文件'名.txt");
fs.writeFileSync(source, 'test');
let actual = '';
const execWithoutChangingClipboard = (command, args, options, callback) => {
    let script = Buffer.from(args.at(-1), 'base64').toString('utf16le');
    const clipboardWrite = '[System.Windows.Forms.Clipboard]::SetFileDropList($files);';
    assert.ok(script.includes(clipboardWrite));
    script = script.replace(clipboardWrite, '[Console]::OutputEncoding = [Text.UTF8Encoding]::new(); $files | ForEach-Object { [Console]::WriteLine($_) };');
    const modifiedArgs = [...args];
    modifiedArgs[modifiedArgs.length - 1] = Buffer.from(script, 'utf16le').toString('base64');
    execFile(command, modifiedArgs, { ...options, encoding: 'buffer' }, (error, stdout, stderr) => {
        actual = stdout.toString('utf8').trim();
        callback(error, stdout.toString('utf8'), stderr.toString('utf8'));
    });
};

const sandbox = { path, process, Buffer, execFile: execWithoutChangingClipboard };
vm.runInNewContext(`${code.slice(start, end)}\nthis.copy = copyPathsWithWindowsClipboard;`, sandbox);
sandbox.copy([source]).then((result) => {
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(actual, source);
    console.log('Windows clipboard path handling passed.');
}).catch((error) => {
    console.error(error);
    process.exitCode = 1;
}).finally(() => fs.rmSync(temp, { recursive: true, force: true }));
