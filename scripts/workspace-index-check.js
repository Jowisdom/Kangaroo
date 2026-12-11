const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { Worker } = require('worker_threads');
const { commitBundleFilesSync } = require('../bundle-storage');

if (!process.versions.electron) {
    const electronPath = require('electron');
    const result = spawnSync(electronPath, [__filename], {
        env: {
            ...process.env,
            ELECTRON_RUN_AS_NODE: '1'
        },
        stdio: 'inherit'
    });
    process.exit(result.status == null ? 1 : result.status);
}

const BetterSqlite3 = require('better-sqlite3');

async function run() {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'kangaroo-workspace-index-'));
    const workspacePath = path.join(tempRoot, 'workspace');
    const bundlePath = path.join(workspacePath, 'File Name.kangaroo');
    const databasePath = path.join(tempRoot, 'cache', 'index.sqlite');
    fs.mkdirSync(workspacePath, { recursive: true });

    try {
        commitBundleFilesSync({
            folderPath: bundlePath,
            documentJson: {
                type: 'doc',
                content: [
                    { type: 'heading', attrs: { level: 1 }, content: [{ type: 'text', text: 'Indexed heading' }] },
                    { type: 'paragraph', content: [{ type: 'text', text: 'Indexed body' }] },
                    {
                        type: 'paragraph',
                        content: [{
                            type: 'text',
                            text: '会议纪要',
                            marks: [{ type: 'link', attrs: { href: 'attachments/会议纪要.pdf' } }]
                        }]
                    },
                    { type: 'taskList', content: [{ type: 'taskItem', attrs: {
                        checked: false, id: 'scheduled-task', calendar: {
                            startDate: '2030-04-03', endDate: '2030-04-05', allDay: true, reminderMinutes: 30, diaryOwned: true
                        }
                    }, content: [{ type: 'paragraph', content: [{ type: 'text', text: '跨天安排' }] }] }] }
                ]
            },
            markdown: '# Indexed heading\n\nIndexed body\n',
            manifest: {
                documentId: 'stable-document-id',
                title: '项目计划',
                createdAt: '2026-01-01T00:00:00.000Z'
            }
        });

        const worker = new Worker(path.join(__dirname, '..', 'workspace-todo-worker.js'), {
            workerData: { databasePath }
        });
        let nextRequestId = 0;
        const request = (type, payload = {}) => new Promise((resolve, reject) => {
            const requestId = `test:${++nextRequestId}`;
            const timer = setTimeout(() => reject(new Error(`Worker request timed out: ${type}`)), 10000);
            const onMessage = (message) => {
                if (message?.requestId !== requestId) return;
                clearTimeout(timer);
                worker.off('message', onMessage);
                if (message.ok) resolve(message.result);
                else reject(new Error(message.error || `Worker request failed: ${type}`));
            };
            worker.on('message', onMessage);
            worker.postMessage({ requestId, type, payload: { ...payload, rootPath: workspacePath } });
        });

        await request('initWorkspace');
        await request('reconcile');
        const indexedTodos = await request('readTodos');
        const indexedSchedule = indexedTodos.todos.find(todo => todo.stableId === 'scheduled-task')?.calendar;
        assert.strictEqual(indexedSchedule?.startDate, '2030-04-03');
        assert.strictEqual(indexedSchedule?.endDate, '2030-04-05');
        assert.strictEqual(indexedSchedule?.reminderMinutes, 30);
        for (const query of ['项目', 'xiangmu', 'xm', 'xmjh', 'xianmgu', '项目 jihua', '计划 项目']) {
            const search = await request('searchWorkspace', { query, limit: 20 });
            assert.ok(search.matches.some((entry) => entry.text === '项目计划'), `Expected workspace search match for ${query}`);
        }
        const attachmentSearch = await request('searchWorkspace', { query: 'hyjy', limit: 20 });
        assert.ok(
            attachmentSearch.matches.some((entry) => entry.kind === 'attachment' && entry.text.includes('会议纪要')),
            'Expected attachment label/path to support pinyin initials search'
        );
        await request('shutdown');

        const database = new BetterSqlite3(databasePath, { readonly: true });
        try {
            const meta = database.prepare('SELECT * FROM document_meta WHERE bundle_path = ?').get(path.resolve(bundlePath));
            assert.ok(meta);
            assert.strictEqual(meta.document_id, 'stable-document-id');
            assert.strictEqual(meta.document_title, '项目计划');
            assert.strictEqual(Number(meta.format_version), 2);

            const content = database.prepare('SELECT document_json FROM document_content WHERE bundle_path = ?').get(path.resolve(bundlePath));
            assert.ok(JSON.parse(content.document_json));
        } finally {
            database.close();
        }

        assert.strictEqual(fs.existsSync(path.join(workspacePath, '.kangaroo-todos.sqlite')), false);
        console.log('Workspace index check passed.');
    } finally {
        fs.rmSync(tempRoot, { recursive: true, force: true });
    }
}

run().catch((error) => {
    console.error(error);
    process.exitCode = 1;
});
