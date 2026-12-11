const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
const start = source.indexOf('function renderWorkspaceTodoListContainerChunked(');
const end = source.indexOf('\nfunction renderStructuredDocumentTodoList', start);
assert.ok(start >= 0 && end > start);
const queue = [];
let createdItems = 0;
function element() {
    return { children: [], dataset: {}, appendChild(child) { this.children.push(child); } };
}
const context = {
    workspaceTodoRenderChunkToken: 0,
    document: { createElement: element },
    window: { requestIdleCallback(callback) { queue.push(callback); } },
    performance: { now: () => 0 },
    t: (text) => text,
    sortTodoEntries: (items) => items,
    createTodoItemElement(todo) { createdItems++; return { todo }; }
};
vm.createContext(context);
vm.runInContext(source.slice(start, end), context);
const container = element();
container.dataset.renderKey = 'first';
const todos = Array.from({ length: 300 }, (_, i) => ({ relativeFolder: '', bundlePath: 'one', documentTitle: 'One', kindIndex: i }));
context.renderWorkspaceTodoListContainerChunked(container, todos, {}, 'first');
assert.ok(createdItems > 0 && createdItems < todos.length, 'A large single document must yield before rendering all its todos');
while (queue.length) queue.shift()();
assert.strictEqual(createdItems, todos.length, 'All todos must eventually render');
assert.strictEqual(container.children[0].children[1].children.length, todos.length + 1);

createdItems = 0;
container.dataset.renderKey = 'second';
context.renderWorkspaceTodoListContainerChunked(container, todos, {}, 'second');
const countBeforeCancel = createdItems;
container.dataset.renderKey = 'other-view';
while (queue.length) queue.shift()();
assert.strictEqual(createdItems, countBeforeCancel, 'Changing views must cancel pending batches');

const empty = element();
empty.dataset.renderKey = 'empty';
context.renderWorkspaceTodoListContainerChunked(empty, [{ checked: true }], { hideCompleted: true }, 'empty');
assert.strictEqual(empty.children[0].className, 'sidebar-empty');
console.log('Workspace todo render check passed.');
