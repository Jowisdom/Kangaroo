const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
const names = ['captureWorkspaceTreeViewportState', 'restoreWorkspaceTreeViewportState'];
const functions = names.map(name => {
    const match = source.match(new RegExp(`function ${name}\\([\\s\\S]*?\\n\\}`));
    assert.ok(match, `Missing ${name}`);
    return match[0];
}).join('\n');

const panel = {
    scrollTop: 900, scrollLeft: 12,
    scrollHeight: 2000, clientHeight: 300,
    scrollWidth: 400, clientWidth: 300
};
const context = vm.createContext({
    document: { getElementById: id => id === 'workspace-panel' ? panel : null }
});
vm.runInContext(functions, context);
const saved = context.captureWorkspaceTreeViewportState();
panel.scrollTop = 0;
panel.scrollLeft = 0;
context.restoreWorkspaceTreeViewportState(saved);
assert.strictEqual(panel.scrollTop, 900);
assert.strictEqual(panel.scrollLeft, 12);

// Folding a long folder near the bottom clamps to the new bottom.
panel.scrollHeight = 800;
context.restoreWorkspaceTreeViewportState(saved);
assert.strictEqual(panel.scrollTop, 500);

console.log('Workspace tree scroll check passed.');
