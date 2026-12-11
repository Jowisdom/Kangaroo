const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
const start = source.indexOf('async function moveTimelineTodoItemToBundle(');
const end = source.indexOf('\nasync function reorderTimelineTodoItemWithinBundle', start);
assert.ok(start >= 0 && end > start);

async function run(failedPath, duringDestinationWrite = null) {
    const from = path.resolve('source');
    const to = path.resolve('target');
    const writes = [];
    const messages = [];
    const documents = new Map([[from, { tasks: ['task'] }], [to, { tasks: [] }]]);
    const context = {
        path, console: { error() {} }, alert: message => messages.push(message),
        getDocumentJsonForBundlePath: name => documents.get(name),
        removeTodoTaskItemFromDocumentJson: doc => ({ documentJson: { tasks: doc.tasks.slice(1) }, taskNode: doc.tasks[0] }),
        appendTodoTaskNodeToDocumentJson: (doc, task) => ({ tasks: [...doc.tasks, task] }),
        getDefaultBundleTitleFromPath: name => name,
        getTodoItemsFromDocumentJson: () => [],
        areSerializableValuesEqual: (left, right) => JSON.stringify(left) === JSON.stringify(right),
        persistTodoDocumentJsonUpdate: async (name, doc) => {
            writes.push(name);
            if (name === failedPath) throw new Error('simulated write failure');
            documents.set(name, doc);
            if (name === to && duringDestinationWrite) duringDestinationWrite(documents, from);
            return true;
        },
        diaryPanelOpen: false, currentRightSidebarTab: 'todo'
    };
    vm.createContext(context);
    vm.runInContext(source.slice(start, end), context);
    const result = await context.moveTimelineTodoItemToBundle({ bundlePath: from }, to);
    return { result, documents, writes, messages, from, to };
}

(async () => {
    const destinationFailure = await run(path.resolve('target'));
    assert.strictEqual(destinationFailure.result, false);
    assert.deepStrictEqual(destinationFailure.documents.get(destinationFailure.from).tasks, ['task']);
    assert.strictEqual(destinationFailure.writes.length, 1);

    const sourceFailure = await run(path.resolve('source'));
    assert.strictEqual(sourceFailure.result, false);
    assert.deepStrictEqual(sourceFailure.documents.get(sourceFailure.from).tasks, ['task']);
    assert.deepStrictEqual(sourceFailure.documents.get(sourceFailure.to).tasks, ['task']);
    assert.ok(sourceFailure.messages.length);

    const success = await run(null);
    assert.strictEqual(success.result, true);
    assert.deepStrictEqual(success.documents.get(success.from).tasks, []);
    assert.deepStrictEqual(success.documents.get(success.to).tasks, ['task']);
    const unrelatedEdit = await run(null, (documents, from) => documents.set(from, { tasks: ['task', 'new task'] }));
    assert.strictEqual(unrelatedEdit.result, true);
    assert.deepStrictEqual(unrelatedEdit.documents.get(unrelatedEdit.from).tasks, ['new task'], 'Edits made while moving are preserved');
    const editedTask = await run(null, (documents, from) => documents.set(from, { tasks: ['edited task'] }));
    assert.strictEqual(editedTask.result, false);
    assert.deepStrictEqual(editedTask.documents.get(editedTask.from).tasks, ['edited task']);
    assert.deepStrictEqual(editedTask.documents.get(editedTask.to).tasks, ['task']);
    console.log('Todo move safety checks passed.');
})().catch(error => { console.error(error); process.exitCode = 1; });
