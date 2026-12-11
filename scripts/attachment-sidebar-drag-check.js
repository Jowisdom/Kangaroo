const assert = require('assert/strict');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const source = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
const start = source.indexOf('function prepareAttachmentSidebarDragEvent(');
const end = source.indexOf('\nfunction attachAttachmentSidebarPointerDrag(', start);
assert.ok(start >= 0 && end > start);

let pending = '';
let cleanupCount = 0;
let request;
let shouldFail = false;
const context = {
    processRef: { platform: 'win32' },
    path,
    url: require('url'),
    console,
    crypto: { randomUUID: () => 'test-drag' },
    nativeAttachmentDragId: '',
    startAttachmentSystemDrag(file) { pending = file; return true; },
    finishAttachmentSystemDrag() { pending = ''; cleanupCount++; },
    ipcRenderer: { send(channel, payload) { if (shouldFail) throw new Error('IPC failed'); request = { channel, payload }; } },
    pendingAttachmentSidebarDragClientX: null,
    pendingAttachmentSidebarDragClientY: null
};
const nativeRequest = source.match(/function requestNativeAttachmentDrag\([\s\S]*?\n\}/)[0];
vm.runInNewContext(nativeRequest + "\n" + `${source.slice(start, end)}\nthis.prepare = prepareAttachmentSidebarDragEvent;`, context);
function event() {
    return { clientX: 12, clientY: 24, prevented: false, stopped: false,
        preventDefault() { this.prevented = true; }, stopPropagation() { this.stopped = true; } };
}
const sourcePath = path.resolve('附件 test.pdf');
const first = event();
assert.equal(context.prepare(first, sourcePath), true);
assert.equal(first.prevented, true);
assert.equal(first.stopped, true);
assert.equal(request.channel, 'attachment:startDrag');
assert.equal(request.payload.path, sourcePath);
assert.equal(request.payload.id, 'test-drag');
assert.equal(pending, sourcePath);
assert.equal(context.pendingAttachmentSidebarDragClientX, 12);
shouldFail = true;
assert.equal(context.prepare(event(), sourcePath), false);
assert.equal(pending, '');
assert.equal(cleanupCount, 1);
console.log('Attachment sidebar Windows drag dispatch passed.');
