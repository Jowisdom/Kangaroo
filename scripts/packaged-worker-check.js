const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { Worker } = require('node:worker_threads');

// Exercise the shipped worker outside the checkout so development dependencies
// cannot hide missing files in app.asar.unpacked.
const defaultAppPath = process.platform === 'win32' ? 'dist/win-unpacked' : `dist/${process.arch === 'arm64' ? 'mac-arm64' : 'mac'}/Kangaroo.app`;
const appPath = path.resolve(process.argv[2] || defaultAppPath);
if (!process.versions.electron) {
    const executable = process.platform === 'win32' ? path.join(appPath, 'Kangaroo.exe') : path.join(appPath, 'Contents', 'MacOS', 'Kangaroo');
    const result = spawnSync(executable, [__filename, appPath], {
        env: { ...process.env, ELECTRON_RUN_AS_NODE: '1', NODE_PATH: '' },
        stdio: 'inherit',
        timeout: 30000
    });
    if (result.error) console.error(result.error);
    process.exit(result.status == null ? 1 : result.status);
}

async function run() {
    const temporaryRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-packaged-worker-'));
    const runtimePath = path.join(temporaryRoot, 'runtime');
    const workspacePath = path.join(temporaryRoot, 'workspace');
    const unpackedPath = process.platform === 'win32'
        ? path.join(appPath, 'resources', 'app.asar.unpacked')
        : path.join(appPath, 'Contents', 'Resources', 'app.asar.unpacked');
    let worker;
    try {
        for (const entry of [
            'workspace-todo-worker.js', 'search-core.js', 'text-color.js', 'calendar-model.js', 'todo-date-filter.js',
            'node_modules/pinyin-pro', 'node_modules/better-sqlite3',
            'node_modules/bindings', 'node_modules/file-uri-to-path'
        ]) {
            const source = path.join(unpackedPath, entry);
            assert.ok(fs.existsSync(source), `Missing packaged worker dependency: ${entry}`);
            const destination = path.join(runtimePath, entry);
            fs.mkdirSync(path.dirname(destination), { recursive: true });
            fs.cpSync(source, destination, { recursive: true });
        }

        const bundlePath = path.join(workspacePath, '项目计划.kangaroo');
        fs.mkdirSync(bundlePath, { recursive: true });
        fs.writeFileSync(path.join(bundlePath, 'text.md'), '# 项目计划\n\n- [ ] 检查启动速度\n');
        fs.writeFileSync(path.join(bundlePath, 'document.json'), JSON.stringify({ type:'doc', content:[{ type:'taskList', content:[{ type:'taskItem', attrs:{ checked:true, id:'finished-task', completedAt:'2026-11-04T08:30:00.000Z' }, content:[{ type:'paragraph', content:[{ type:'text', text:'已完成检查' }] }] }] }] }));
        worker = new Worker(path.join(runtimePath, 'workspace-todo-worker.js'), {
            workerData: { databasePath: path.join(temporaryRoot, 'index.sqlite') }
        });
        let nextId = 0;
        const request = (type, payload = {}) => new Promise((resolve, reject) => {
            const requestId = `packaged-check:${++nextId}`;
            const cleanup = () => {
                clearTimeout(timer);
                worker.off('message', onMessage);
                worker.off('error', onError);
                worker.off('exit', onExit);
            };
            const onError = (error) => { cleanup(); reject(error); };
            const onExit = (code) => onError(new Error(`Worker exited before ${type}: ${code}`));
            const onMessage = (message) => {
                if (message.requestId !== requestId) return;
                cleanup();
                if (message.ok) resolve(message.result);
                else reject(new Error(message.error || `${type} failed`));
            };
            const timer = setTimeout(() => onError(new Error(`${type} timed out`)), 10000);
            worker.on('message', onMessage);
            worker.once('error', onError);
            worker.once('exit', onExit);
            worker.postMessage({ requestId, type, payload: { rootPath: workspacePath, ...payload } });
        });
        assert.equal((await request('initWorkspace')).ok, true);
        await request('reconcile');
        for (const query of ['项目', 'xiangmu', 'xmjh']) {
            const result = await request('searchWorkspace', { query, limit: 20 });
            assert.ok(result.matches.some((entry) => entry.text.includes('项目计划')), `Packaged search failed: ${query}`);
        }
        const todoResult = await request('readTodos');
        assert.equal(todoResult.todos.find(todo => todo.stableId === 'finished-task')?.completedAt, '2026-11-04T08:30:00.000Z', 'The packaged worker indexes the completion time');
        await request('shutdown');
        console.log(`Packaged worker check passed (${process.arch}): SQLite, indexing, Chinese/pinyin search and todo reads.`);
    } finally {
        if (worker) await worker.terminate();
        fs.rmSync(temporaryRoot, { recursive: true, force: true });
    }
}

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
