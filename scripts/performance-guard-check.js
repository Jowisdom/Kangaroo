const assert = require('assert');
const fs = require('fs');
const path = require('path');

const renderer = fs.readFileSync(path.join(__dirname, '..', 'renderer.js'), 'utf8');
const editor = fs.readFileSync(path.join(__dirname, '..', 'wysiwyg-editor.js'), 'utf8');

const autoSaveDelay = Number(renderer.match(/const AUTO_SAVE_DELAY = (\d+);/)?.[1] || 0);
assert.ok(autoSaveDelay >= 500, 'Autosave must remain coalesced instead of running on nearly every pause in typing');

const previewDelay = Number(renderer.match(/const PREVIEW_RENDER_DEBOUNCE_MS = (\d+);/)?.[1] || 0);
assert.ok(previewDelay >= 250, 'Preview rendering must wait for a meaningful typing pause');

const searchDelay = Number(renderer.match(/const SEARCH_RENDER_DEBOUNCE_MS = (\d+);/)?.[1] || 0);
assert.ok(searchDelay >= 200, 'Live search must not scan the document on nearly every keystroke');

const contentChangeHandler = renderer.match(/function handleEditorContentChanged\(\) \{([\s\S]*?)\n\}/)?.[1] || '';
assert.ok(contentChangeHandler, 'Unable to locate the editor content-change handler');
assert.ok(!contentChangeHandler.includes('captureBundleAttachmentSnapshot'), 'Typing must not scan the attachment directory');
assert.ok(!contentChangeHandler.includes('syncBundleTodosToDatabase'), 'Typing must not write SQLite on the renderer thread');
assert.ok(!contentChangeHandler.includes('.getValue('), 'Typing must not serialize the full document to Markdown immediately');
assert.ok(!contentChangeHandler.includes('.getDocumentJson('), 'Typing must not clone the full document JSON immediately');
assert.ok(!contentChangeHandler.includes('getEditorTotalLines()'), 'Typing must not serialize the full document just to count lines');
assert.ok(!contentChangeHandler.includes('restoreRecoveredEntries'), 'Typing must not touch recovery files on disk');
assert.ok(contentChangeHandler.includes('schedulePersistActiveTabState'), 'Typing must use the coalesced history path');

const editorRenderHandler = renderer.match(/function scheduleEditorRender\([\s\S]*?\n\}/)?.[0] || '';
assert.ok(editorRenderHandler.includes('scheduleVisibleRightSidebarRender'), 'Typing must defer right-sidebar rendering');
assert.ok(!editorRenderHandler.includes('flushScheduledPreviewRender'), 'Typing must not force a full preview render');
assert.ok(renderer.includes('function scheduleVisibleRightSidebarRender'), 'Right-sidebar rendering must be coalesced');

const virtualTreeThreshold = Number(renderer.match(/const WORKSPACE_TREE_VIRTUALIZATION_THRESHOLD = (\d+);/)?.[1] || 0);
assert.ok(virtualTreeThreshold >= 100, 'Large workspaces must switch to virtual tree rendering');
assert.ok(renderer.includes('function renderWorkspaceTreeVirtualized'), 'Workspace tree must support virtual rendering');
assert.ok(renderer.includes('renderWorkspaceTreeVirtualized(expandedEntries, tree, panel, renderToken, viewportState)'), 'Large workspaces must use the virtual tree renderer');

assert.ok(renderer.includes('function getCurrentBundleAttachmentWatchDirectories'), 'Attachment watchers must be scoped to referenced paths');
assert.ok(!renderer.includes('fs.watch(attachmentsDir, { recursive: true }'), 'Attachment watchers must not recursively watch every nested file');
assert.ok(editor.includes('findAttachmentRelativePathByIdentity(identity, options = {})'), 'Identity repair must accept scoped search roots');
assert.ok(editor.includes('async function calculateDirectorySizeInfoAsync'), 'Folder attachment sizes must be calculated asynchronously');
const directorySizeFunction = editor.match(/function getDirectorySizeInfo\(targetPath\) \{([\s\S]*?)\n\}/)?.[1] || '';
assert.ok(directorySizeFunction, 'Unable to locate the folder attachment size helper');
assert.ok(!directorySizeFunction.includes('fs.readdirSync'), 'Opening a folder attachment must not synchronously scan its descendants');

const primaryEditorStart = editor.indexOf('class KangarooWysiwygEditor');
const simpleEditorStart = editor.indexOf('class SimpleTiptapKangarooEditor');
const primaryEditorExtensions = primaryEditorStart >= 0 && simpleEditorStart > primaryEditorStart
    ? editor.slice(primaryEditorStart, simpleEditorStart)
    : '';
assert.ok(primaryEditorExtensions, 'Unable to locate the primary editor implementation');
assert.strictEqual(
    (primaryEditorExtensions.match(/KangarooAssetWhitespaceSelectionBehavior/g) || []).length,
    1,
    'The whitespace selection extension must only be registered once'
);

assert.ok(renderer.includes("ipcRenderer.invoke('bundle:commitFiles'"), 'Regular saves must use the asynchronous bundle commit path');
assert.ok(renderer.includes('const MAX_CACHED_EDITOR_INSTANCES = 3;'), 'Inactive editor instances must remain bounded');
assert.ok(!renderer.includes("const MarkdownIt = window.nodeRequire('markdown-it');"), 'Markdown preview must not load before it is used');
assert.ok(!renderer.includes("BetterSqlite3 = window.nodeRequire('better-sqlite3');"), 'Renderer SQLite must remain lazily loaded');
assert.ok(renderer.includes('function getWysiwygEditorModule()'), 'The editor module must remain lazily loaded');

const reconcileScheduler = renderer.match(/function scheduleWorkspaceDatabaseReconcile\([\s\S]*?\n\}/)?.[0] || '';
assert.ok(reconcileScheduler.includes("requestWorkspaceTodoWorker('reconcile'"), 'Workspace reconciliation must run in the worker');
assert.ok(!reconcileScheduler.includes('reconcileWorkspaceDatabaseWithFilesystem('), 'Opening the todo sidebar must not synchronously scan the workspace');

require('./workspace-todo-render-check');

console.log('Performance guard check passed.');
