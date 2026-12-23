// Loaded after renderer.js so all commands share the active editor, history and workspace.
'use strict';
window.documentCommands = (() => {
    const tools = nodeRequire(path.join(__dirname, 'document-tools.js'));
    const byId = id => document.getElementById(id);
    // Untitled tabs have no auto-save path. Keep independent local drafts until
    // an explicit discard or save. A temporary safe-mode profile sees none.
    const draftPrefix = 'kangaroo.untitled.v1.';
    const pendingDrafts = new Map();
    function updateDraft(tab) {
        if (!tab) return;
        clearTimeout(pendingDrafts.get(tab));
        pendingDrafts.delete(tab);
        if (tab.path || !tab.isDirty) {
            if (tab.draftKey) localStorage.removeItem(tab.draftKey);
            return;
        }
        const timer = setTimeout(() => {
            pendingDrafts.delete(tab);
            if (tab.path || !tab.isDirty || !getTabById(tab.id)) return;
            const snapshot = tab === getActiveTab() ? getActiveEditorSnapshot()
                : { markdown: tab.content, documentJson: tab.documentJson };
            tab.draftKey ??= draftPrefix + crypto.randomUUID();
            try {
                localStorage.setItem(tab.draftKey, JSON.stringify(snapshot));
            } catch (error) {
                if (!tab.draftWarning) alert(t('无法暂存草稿，请手动保存文档。'));
                tab.draftWarning = true;
            }
        }, 600);
        pendingDrafts.set(tab, timer);
    }
    async function restoreDrafts() {
        const keys = Object.keys(localStorage).filter(key => key.startsWith(draftPrefix));
        if (!keys.length) return;
        await waitForEditorReady();
        for (const key of keys) {
            if (editorTabs.some(tab => tab.draftKey === key)) continue;
            let draft;
            try { draft = JSON.parse(localStorage.getItem(key)); } catch { continue; }
            if (typeof draft?.markdown !== 'string') continue;
            const tab = openTabWithContent(null, draft.markdown, { documentJson: draft.documentJson });
            if (tab) {
                tab.draftKey = key;
                setDirty(true);
            }
        }
    }

    const recentKey = 'kangaroo.recent-documents.v1';
    const closed = [];
    let recent = [];
    try {
        recent = JSON.parse(localStorage.getItem(recentKey) || '[]')
            .filter(file => typeof file === 'string' && path.isAbsolute(file)).slice(0, 20);
    } catch { recent = []; }

    function saveRecent() {
        try { localStorage.setItem(recentKey, JSON.stringify(recent)); } catch { /* temporary profile */ }
        showRecent();
    }
    function remember(file) {
        if (!file || isInsideWorkspaceTrash(file) || recent[0] === file) return;
        recent = [file, ...recent.filter(other => other !== file)].slice(0, 20);
        saveRecent();
    }
    function moved(from, to) {
        const relocate = file => isSameOrNestedPath(file, from) ? path.join(to, path.relative(from, file)) : file;
        recent = [...new Set(recent.map(relocate))].filter(file => !isInsideWorkspaceTrash(file));
        closed.splice(0, closed.length, ...closed.map(relocate).filter(file => !isInsideWorkspaceTrash(file)));
        saveRecent();
    }
    async function openEntry({ file, tabId }) {
        const tab = getTabById(tabId || '') || findTabByPath(file);
        if (tab) { activateTab(tab.id); return true; }
        if (!file) return false;
        return openBundleFromExternalPath(file);
    }
    function fileButton(entry) {
        const button = document.createElement('button');
        button.type = 'button';
        const label = document.createElement('strong');
        label.textContent = entry.title;
        const detail = document.createElement('span');
        detail.textContent = entry.file ? path.dirname(entry.file) : t('未保存文档');
        button.title = entry.file || entry.title;
        button.append(label, detail);
        return button;
    }
    function showRecent() {
        const panel = byId('recent-files');
        panel.hidden = !recent.length;
        const list = byId('recent-rows');
        list.replaceChildren();
        for (const file of recent.slice(0, 5)) {
            const button = fileButton({ file, title: path.basename(file) });
            button.onclick = () => openEntry({ file });
            list.append(button);
        }
    }
    function clearRecent() {
        recent = [];
        closed.length = 0;
        saveRecent();
    }
    byId('clear-recent').onclick = clearRecent;
    byId('recent-rows').onkeydown = event => {
        if (!['ArrowUp', 'ArrowDown'].includes(event.key)) return;
        event.preventDefault();
        (event.key === 'ArrowUp' ? event.target.previousElementSibling : event.target.nextElementSibling)?.focus();
    };

    const picker = byId('quick-open');
    const query = byId('quick-query');
    const results = byId('quick-results');
    let generation = 0;
    let entries, visible, selected;
    function select(index) {
        selected = index;
        Array.from(results.children).forEach((row, i) => row.classList.toggle('chosen', i === index));
        const row = results.children[index];
        if (row) {
            query.setAttribute('aria-activedescendant', row.id);
            row.scrollIntoView({ block: 'nearest' });
        } else query.removeAttribute('aria-activedescendant');
    }
    function updatePicker(reset = false) {
        const last = reset ? null : visible?.[selected];
        const term = query.value.trim();
        const parsed = parseSearchQuery(term);
        const ranked = [];
        for (const entry of entries.values()) {
            let score = 0;
            if (term) {
                const match = matchSearchText(entry.title, parsed, { kind: 'title' });
                if (match) score = match.score;
                else if (!entry.relative?.toLowerCase().includes(term.toLowerCase())) continue;
            }
            ranked.push({ entry, score });
            if (!term && ranked.length >= 80) break;
        }
        visible = ranked.sort((a, b) => b.score - a.score).slice(0, 80).map(hit => hit.entry);
        results.replaceChildren(...visible.map((entry, i) => {
            const row = fileButton(entry);
            row.id = 'quick-hit-' + i;
            row.tabIndex = -1;
            row.onclick = () => choose(entry);
            return row;
        }));
        byId('quick-empty').hidden = visible.length > 0;
        select(Math.max(0, visible.indexOf(last)));
    }
    async function choose(entry) {
        if (!entry) return;
        picker.close();
        await openEntry(entry);
    }
    async function quickOpen() {
        if (picker.open) return;
        const ticket = ++generation;
        const root = workspaceRootPath;
        const cancelled = () => ticket !== generation || !picker.open || root !== workspaceRootPath;
        entries = new Map();
        for (const tab of editorTabs) {
            entries.set(tab.path || tab.id, { file: tab.path, tabId: tab.id,
                title: tab.path ? path.basename(tab.path) : getDocumentTitleFromMarkdown(tab.content) || getTabTitle(tab) });
        }
        const add = file => {
            if (!entries.has(file)) entries.set(file, { file, title: path.basename(file) });
            entries.get(file).relative = root ? path.relative(root, file) : file;
        };
        recent.forEach(add);
        query.value = '';
        picker.showModal();
        query.focus();
        updatePicker(true);
        let nextPaint = performance.now() + 70;
        for await (const file of tools.documents(root, cancelled)) {
            add(file);
            if (performance.now() > nextPaint) {
                updatePicker();
                await yieldToUiFrame();
                nextPaint = performance.now() + 150;
            }
        }
        if (!cancelled()) updatePicker();
    }
    query.oninput = () => updatePicker(true);
    picker.onclose = () => { if (!picker.open) generation++; };
    query.onkeydown = event => {
        if (event.isComposing || event.keyCode === 229 || !visible.length) return;
        if (event.key === 'Enter') { event.preventDefault(); void choose(visible[selected]); }
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
            event.preventDefault();
            select((selected + (event.key === 'ArrowDown' ? 1 : -1) + visible.length) % visible.length);
        }
    };

    async function searchMarkdown(term, cancelled) {
        const hits = [];
        const root = workspaceRootPath;
        const parsed = parseSearchQuery(term);
        for await (const file of tools.documents(root, cancelled)) {
            if (!isMarkdownFilePath(file) || file === window.currentPath) continue;
            try {
                const text = findTabByPath(file)?.content ?? await fs.promises.readFile(file, 'utf8');
                if (cancelled()) return [];
                hits.push(...getMarkdownSearchMatches(text, parsed, { bundlePath: file,
                    meta: path.relative(root, file), limit: 40 }));
                if (hits.length >= 240) break;
            } catch (error) { if (!error.code) throw error; }
        }
        return hits;
    }

    const find = byId('doc-find');
    const needle = byId('find-text');
    const replacement = byId('replace-text');
    const exact = byId('find-case');
    let index = 0, ranges = [], lastDoc;
    function refreshFind(direction = 0) {
        const editor = window.editor?.editor;
        if (!editor || find.hidden) return;
        lastDoc = editor.state.doc;
        ranges = tools.findRanges(lastDoc, needle.value, exact.checked);
        index = ranges.length ? (index + direction + ranges.length) % ranges.length : 0;
        byId('match-count').textContent = (ranges.length ? index + 1 : 0) + ' / ' + ranges.length;
        CSS.highlights?.delete('document-match');
        if (!ranges.length) return;
        editor.commands.setTextSelection(ranges[index]);
        editor.commands.scrollIntoView();
        if (CSS.highlights) {
            const range = document.createRange();
            const start = editor.view.domAtPos(ranges[index].from, 1);
            const end = editor.view.domAtPos(ranges[index].to, -1);
            range.setStart(start.node, start.offset);
            range.setEnd(end.node, end.offset);
            CSS.highlights.set('document-match', new Highlight(range));
        }
    }
    function replace(all) {
        const editor = window.editor?.editor;
        if (!editor || editor.view.composing || find.hidden) return;
        if (lastDoc !== editor.state.doc) return refreshFind();
        if (!ranges.length) return;
        // A single reverse-order transaction keeps positions stable and undo atomic.
        const { closeHistory } = nodeRequire('@tiptap/pm/history');
        const tr = closeHistory(editor.state.tr);
        for (const { from, to } of all ? ranges.slice().reverse() : [ranges[index]]) {
            tr.insertText(replacement.value, from, to);
        }
        editor.view.dispatch(tr);
        editor.view.dispatch(closeHistory(editor.state.tr));
        refreshFind();
    }
    function showFind() {
        const editor = window.editor?.editor;
        if (!editor) return;
        const { from, to } = editor.state.selection;
        const selectedText = editor.state.doc.textBetween(from, to, '\n');
        if (selectedText && !selectedText.includes('\n')) needle.value = selectedText;
        find.hidden = false;
        index = 0;
        refreshFind();
        needle.focus();
        needle.select();
    }
    function closeFind() {
        CSS.highlights?.delete('document-match');
        find.hidden = true;
        lastDoc = null;
        ranges = [];
    }
    needle.oninput = exact.onchange = () => { index = 0; refreshFind(); };
    byId('find-next').onclick = () => refreshFind(1);
    byId('find-prev').onclick = () => refreshFind(-1);
    byId('replace-one').onclick = () => replace(false);
    byId('replace-all').onclick = () => replace(true);
    byId('find-close').onclick = () => { closeFind(); window.editor?.focus(); };
    find.onkeydown = event => {
        if (event.isComposing || event.key !== 'Enter') return;
        event.preventDefault();
        if (event.target === replacement) replace(false);
        else refreshFind(event.shiftKey ? -1 : 1);
    };

    function focusCount() {
        if (!document.body.classList.contains('writing-focus')) return;
        const text = window.editor?.editor?.state.doc.textContent || '';
        byId('writing-count').textContent = Array.from(text.replace(/\s/g, '')).length + ' ' + t('字符');
    }
    let countTimer;
    function scheduleFocusCount() {
        if (!document.body.classList.contains('writing-focus')) return;
        clearTimeout(countTimer);
        countTimer = setTimeout(focusCount, 150);
    }
    function focusWriting(on = !document.body.classList.contains('writing-focus')) {
        document.body.classList.toggle('writing-focus', Boolean(on && getActiveTab()));
        focusCount();
        window.dispatchEvent(new Event('resize'));
    }
    byId('focus-exit').onclick = () => focusWriting(false);
    async function exportMarkdown(tabId = activeTabId) {
        const tab = getTabById(tabId);
        if (!tab) return;
        const destination = await ipcRenderer.invoke('dialog:openFolder', { title: t('导出为 Markdown') });
        if (!destination || tab !== getTabById(tabId) || rejectDiaryDestination(destination)) return;
        const root = tab.path && (isMarkdownFilePath(tab.path) ? path.dirname(tab.path) : tab.path);
        try {
            const result = await tools.exportMarkdown(destination, sanitizeFileNameSegment(getTabTitle(tab)),
                getTabMarkdownContent(tabId), root);
            nodeRequire('electron').shell.showItemInFolder(result);
        } catch (error) { alert(t('无法导出，请检查本地资源和目标目录。') + '\n' + error.message); }
    }

    for (const button of document.querySelectorAll('.doc-dialog [data-dismiss]')) {
        button.dataset.docTitle = '关闭面板';
        button.onclick = () => button.closest('dialog').close();
    }
    byId('tab-export-markdown').onclick = () => {
        const id = tabContextTargetId;
        hideTabContextMenu();
        if (id) void exportMarkdown(id);
    };

    // The same transaction as a dropped file preserves attachment undo and redo.
    const createDialog = byId('new-attachment');
    const nameInput = byId('attachment-name');
    function createAttachment(folder) {
        byId('editor-paste-copy-menu').classList.remove('show');
        const tab = getActiveTab();
        if (!tab?.path || isMarkdownFilePath(tab.path)) return;
        const source = tab.path;
        const selection = window.editor.getSelectionSnapshot();
        byId('attachment-kind').textContent = t(folder ? '新建附件文件夹' : '新建附件文件');
        nameInput.value = folder ? '' : '.txt';
        nameInput.setCustomValidity('');
        nameInput.oninput = () => nameInput.setCustomValidity('');
        createDialog.showModal();
        nameInput.focus();
        nameInput.setSelectionRange(0, 0);
        createDialog.querySelector('form').onsubmit = async event => {
            event.preventDefault();
            const name = nameInput.value.trim();
            if (!name || /[<>:"/\\|?*\x00-\x1f]|^[.]|[. ]$/.test(name)
                || /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) {
                nameInput.setCustomValidity(t('无效的名称'));
                nameInput.reportValidity();
                return;
            }
            createDialog.close();
            let staging;
            try {
                staging = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'kangaroo-create-'));
                const child = path.join(staging, name);
                if (folder) await fs.promises.mkdir(child);
                else await fs.promises.writeFile(child, '', { flag: 'wx' });
                if (getActiveTab() !== tab || tab.path !== source) return;
                if (selection) window.editor.restoreSelectionSnapshot?.(selection);
                await handleAttachmentPath(child);
            } catch (error) { alert(error.message); }
            finally { if (staging) await fs.promises.rm(staging, { recursive: true, force: true }); }
        };
    }
    byId('new-attachment-file').onclick = () => createAttachment(false);
    byId('new-attachment-folder').onclick = () => createAttachment(true);

    async function compareDisk() {
        const tab = getActiveTab();
        if (!tab?.path) { alert(t('先将笔记保存到磁盘。')); return; }
        const file = tab.path;
        const plain = isMarkdownFilePath(file);
        const dialog = byId('disk-compare');
        const disk = plain ? file : resolveBundleMarkdownFilePath(file, { createIfMissing: false });
        try {
            const saved = await fs.promises.readFile(disk, 'utf8');
            if (getActiveTab() !== tab || tab.path !== file) return;
            byId('current-source').value = getTabMarkdownContent(tab.id);
            byId('disk-source').value = saved;
            dialog.showModal();
            byId('keep-both').onclick = async () => {
                dialog.close();
                if (getActiveTab() !== tab || tab.path !== file) return;
                try {
                    if (saved !== await fs.promises.readFile(disk, 'utf8')) {
                        alert(t('比较期间文件已更改，请重新比较。'));
                        return;
                    }
                    if (getActiveTab() !== tab || tab.path !== file) return;
                    const { markdown, documentJson } = getActiveEditorSnapshot();
                    const ext = path.extname(file);
                    const base = path.basename(file, ext) + ' copy';
                    let target;
                    for (let i = 0; ; i++) {
                        target = path.join(path.dirname(file), base + (i ? '-' + i : '') + ext);
                        try {
                            if (plain) await fs.promises.writeFile(target, buildMarkdownFileContent(tab, markdown), { flag: 'wx' });
                            else await fs.promises.mkdir(target);
                            break;
                        } catch (error) { if (error.code !== 'EEXIST') throw error; }
                    }
                    if (!plain) await writeBundlePackageToPathAsync(target, markdown, documentJson, file);
                    if (getActiveTab() !== tab || tab.path !== file || markdown !== getActiveEditorSnapshot().markdown) return;
                    // Only relinquish dirty state after writing a separate verified copy.
                    const bytes = await fs.promises.readFile(plain ? target : resolveBundleMarkdownFilePath(target), 'utf8');
                    if (bytes !== (plain ? buildMarkdownFileContent(tab, markdown) : normalizeMarkdownImageResourcePaths(markdown))) {
                        throw new Error(t('保存失败: ') + target);
                    }
                    if (getActiveTab() !== tab || tab.path !== file || markdown !== getActiveEditorSnapshot().markdown) return;
                    if (saved !== await fs.promises.readFile(disk, 'utf8')) {
                        alert(t('比较期间文件已更改，请重新比较。') + '\n' + target);
                        return;
                    }
                    if (getActiveTab() !== tab || tab.path !== file || markdown !== getActiveEditorSnapshot().markdown) return;
                    clearPendingAutoSave();
                    tab.path = target;
                    window.currentPath = target;
                    if (plain) {
                        const stat = fs.statSync(target);
                        tab.markdownSourceContent = bytes;
                        tab.markdownEditorBaseline = markdown;
                        tab.markdownFileStat = { mtimeMs: stat.mtimeMs, size: stat.size };
                        tab.markdownConflictReported = false;
                    } else {
                        tab.manifest = readJsonFileIfExists(getBundleManifestPath(target));
                        tab.diskSignature = getBundleContentSignature(target);
                        tab.savedImages = managedImages(documentJson);
                        tab.retiredImages = null;
                    }
                    tab.content = tab.previousContent = markdown;
                    tab.documentJson = documentJson;
                    tab.previousIsDirty = false;
                    setDirty(false);
                    tab.editorNeedsContentSync = true;
                    applyTabToEditor(tab);
                    resetTabHistory(tab, markdown);
                    persistPinnedEditorTabPathsFromOpenTabs();
                    renderEditorTabs();
                } catch (error) { alert(error.message); }
            };
        } catch (error) { alert(error.message); }
    }

    const actions = {
        compareDisk,
        quickOpen, clearRecent, focusWriting, findReplace: showFind, exportMarkdown,
        async reopenClosed() {
            const file = closed.at(-1);
            if (file && await openEntry({ file })) closed.pop();
        }
    };
    document.addEventListener('keydown', event => {
        if (event.isComposing || event.keyCode === 229 || event.defaultPrevented || document.querySelector('dialog[open]')) return;
        const key = event.key.toLowerCase();
        let action;
        if (event.key === 'F6' && !event.ctrlKey && !event.metaKey && !event.altKey) {
            const regions = [byId('sidebar'), window.editor?.editor?.view.dom, byId('right-sidebar')]
                .filter(el => el?.checkVisibility() && el.getBoundingClientRect().width > 0);
            if (!regions.length) return;
            const current = regions.findIndex(el => el.contains(document.activeElement));
            const next = current < 0 ? (event.shiftKey ? regions.length - 1 : 0)
                : (current + (event.shiftKey ? -1 : 1) + regions.length) % regions.length;
            action = () => {
                const el = regions[next];
                if (el.isContentEditable) el.focus({ preventScroll: true });
                else Array.from(el.querySelectorAll('button:enabled, input:enabled, [tabindex="0"]'))
                    .find(control => control.checkVisibility())?.focus();
            };
        }
        else if (event.key === 'Escape' && !find.hidden) action = () => byId('find-close').click();
        else if (event.key === 'Escape' && document.body.classList.contains('writing-focus')) action = () => focusWriting(false);
        else if (event.ctrlKey || event.metaKey) {
            if (!event.shiftKey && !event.altKey && key === 'p') action = quickOpen;
            if (event.shiftKey && !event.altKey && key === 't') action = actions.reopenClosed;
            if (event.shiftKey && !event.altKey && key === 'd') action = () => focusWriting();
            if (event.altKey && !event.shiftKey && event.code === 'KeyF') action = showFind;
            if (!event.altKey && key === 'g' && !find.hidden) action = () => refreshFind(event.shiftKey ? -1 : 1);
        }
        if (action) {
            event.preventDefault();
            event.stopImmediatePropagation();
            void action();
        }
    }, true);
    function labelEditor() {
        window.editor?.editor?.view.dom.setAttribute('aria-label', t('笔记正文'));
    }
    function localize() {
        labelEditor();
        for (const el of document.querySelectorAll('[data-doc-title]')) {
            el.title = t(el.dataset.docTitle);
            el.setAttribute('aria-label', el.title);
        }
        for (const el of document.querySelectorAll('[data-doc-label]')) el.textContent = t(el.dataset.docLabel);
        for (const el of document.querySelectorAll('[data-doc-placeholder]')) {
            el.placeholder = t(el.dataset.docPlaceholder);
            el.setAttribute('aria-label', el.placeholder);
        }
        showRecent();
        focusCount();
    }
    localize();
    return {
        actions, updateDraft, restoreDrafts, markdownPasteSource: tools.markdownPasteSource, scheduleFocusCount, remember, moved, searchMarkdown, localize, exportMarkdown,
        closed(file) { if (file) { closed.push(file); if (closed.length > 20) closed.shift(); } },
        activeChanged(tab) { labelEditor(); closeFind(); if (!tab) focusWriting(false); else { remember(tab.path); focusCount(); } }
    };
})();
