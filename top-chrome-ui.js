'use strict';

// Owns only chrome interactions; all document actions remain in the renderer.
function initTopChrome({ ipcRenderer, openMenu, closeMenus, runAction, getEditor, getTabId, getMenuState }) {
    // Keep macOS window movement independent of AppKit's native drag session.
    if (process.platform === 'darwin') {
        const titlebar = document.getElementById('app-titlebar');
        let dragging = false;
        const isControl = target => !!target.closest('button, [role="tab"], #app-menu-bar, .window-controls');
        function finishDrag() {
            if (!dragging) return;
            dragging = false;
            ipcRenderer.send('window:titlebarDrag', { phase: 'end' });
        }
        titlebar.addEventListener('mousedown', event => {
            if (event.button !== 0 || isControl(event.target)) return;
            event.preventDefault();
            dragging = true;
            ipcRenderer.send('window:titlebarDrag', { phase: 'start', x: event.screenX, y: event.screenY });
        });
        window.addEventListener('mousemove', event => {
            if (!dragging) return;
            ipcRenderer.send('window:titlebarDrag', { phase: 'move', x: event.screenX, y: event.screenY });
        });
        window.addEventListener('mouseup', finishDrag);
        window.addEventListener('blur', finishDrag);
        titlebar.addEventListener('dblclick', event => {
            if (event.button === 0 && !isControl(event.target)) {
                ipcRenderer.send('window:titlebarDoubleClick');
            }
        });
    }
    const bar = document.getElementById('app-menu-bar');
    const groups = Array.from(bar.querySelectorAll('.app-menu-group'));
    const buttons = groups.map(group => group.querySelector('.app-menu-button'));
    let savedFocus = null;
    let maximized = false;
    const shortcuts = { quickOpen: 'Ctrl+P', reopenClosed: 'Ctrl+Shift+T', findReplace: 'Ctrl+Alt+F', focusWriting: 'Ctrl+Shift+D', new: 'Ctrl+N', open: 'Ctrl+O', openFolder: 'Ctrl+Shift+O', closeFolder: 'Ctrl+Shift+W', importMarkdownFolder: 'Ctrl+Alt+I', save: 'Ctrl+S', saveAs: 'Ctrl+Shift+S', exportHtml: 'Ctrl+Alt+E', settings: 'Ctrl+,', undo: 'Ctrl+Z', redo: 'Ctrl+Shift+Z', cut: 'Ctrl+X', copy: 'Ctrl+C', paste: 'Ctrl+V', pasteAttachmentCopy: 'Ctrl+Shift+V', selectAll: 'Ctrl+A' };
    for (const item of bar.querySelectorAll('.app-menu-item')) {
        item.setAttribute('role', 'menuitem');
        item.tabIndex = -1;
        const shortcut = shortcuts[item.dataset.appMenuAction];
        if (shortcut) {
            item.dataset.shortcut = process.platform === 'darwin' ? shortcut.replace('Ctrl', 'Cmd') : shortcut;
            item.setAttribute('aria-keyshortcuts', item.dataset.shortcut.replace('Ctrl', 'Control').replace('Cmd', 'Meta'));
        }
    }
    for (const button of buttons) button.setAttribute('aria-controls', button.nextElementSibling.id);

    function rememberFocus(element = document.activeElement) {
        if (!element || bar.contains(element)) return;
        const editor = getEditor();
        savedFocus = { element, tabId: getTabId(), editorFocused: !!editor && (editor.view.hasFocus() || editor.view.dom.contains(element)),
            selection: editor?.state.selection, doc: editor?.state.doc,
            start: element?.selectionStart, end: element?.selectionEnd };
    }
    function restoreFocus() {
        if (!savedFocus || savedFocus.tabId !== getTabId()) return;
        const { element, editorFocused, selection, doc, start, end } = savedFocus;
        const editor = getEditor();
        if (editorFocused && editor && editor.state.doc === doc) {
            editor.view.dispatch(editor.state.tr.setSelection(selection));
            editor.view.focus();
        } else if (element?.isConnected) {
            element.focus({ preventScroll: true });
            if (typeof start === 'number' && element.setSelectionRange) element.setSelectionRange(start, end);
        }
    }
    function refreshMenus() {
        const state = getMenuState();
        const selection = savedFocus?.tabId === getTabId() && savedFocus.editorFocused ? savedFocus.selection : getEditor()?.state.selection;
        for (const item of bar.querySelectorAll('.app-menu-item')) {
            const action = item.dataset.appMenuAction;
            if (action === 'undo') item.disabled = !state.hasTab || !state.canUndo;
            else if (action === 'redo') item.disabled = !state.hasTab || !state.canRedo;
            else if (action === 'closeFolder') item.disabled = !state.hasWorkspace;
            else if (['save', 'saveAs', 'exportHtml', 'exportPdf', 'exportMarkdown', 'compareDisk', 'findReplace', 'focusWriting', 'pasteAttachmentCopy'].includes(action)) item.disabled = !state.hasTab;
            else if (['cut', 'copy'].includes(action)) {
                const inputSelected = savedFocus && typeof savedFocus.start === 'number' && savedFocus.start !== savedFocus.end;
                item.disabled = !inputSelected && !(selection && !selection.empty) && !String(window.getSelection());
            }
        }
        const names = state.english ? ['Minimize', maximized ? 'Restore' : 'Maximize', 'Close window'] : ['最小化', maximized ? '还原' : '最大化', '关闭窗口'];
        ['minimize', 'maximize', 'close'].forEach((name, index) => {
            const button = document.getElementById('window-' + name);
            button.title = names[index]; button.setAttribute('aria-label', names[index]);
        });
        document.getElementById('app-menu-window-maximize').textContent = names[1];
    }
    function show(group, keyboard = false, last = false) {
        refreshMenus();
        openMenu(group.dataset.menu);
        const panel = group.querySelector('.app-menu-dropdown');
        panel.style.left = '0px';
        const overflow = panel.getBoundingClientRect().right - window.innerWidth + 6;
        if (overflow > 0) panel.style.left = -overflow + 'px';
        if (keyboard) {
            const items = panel.querySelectorAll('.app-menu-item:not(:disabled)');
            items[last ? items.length - 1 : 0]?.focus();
        }
    }
    bar.addEventListener('pointerdown', event => {
        rememberFocus();
        // Mouse menus must not collapse an editor or input selection.
        if (event.button === 0 && event.target.closest('button')) event.preventDefault();
    });
    bar.addEventListener('click', event => {
        const button = event.target.closest('.app-menu-button');
        if (button) {
            event.stopPropagation();
            const group = button.closest('.app-menu-group');
            if (group.classList.contains('active')) { closeMenus(); restoreFocus(); }
            else { if (!savedFocus) rememberFocus(); show(group, event.detail === 0); }
            return;
        }
        const item = event.target.closest('.app-menu-item');
        if (item && !item.disabled) {
            event.stopPropagation();
            restoreFocus();
            void runAction(item.dataset.appMenuAction);
            savedFocus = null;
        }
    });
    for (const group of groups) group.addEventListener('pointerenter', () => {
        if (bar.querySelector('.app-menu-group.active')) show(group);
    });
    document.addEventListener('keydown', event => {
        if (event.isComposing) return;
        const shortcutIndex = event.altKey && !event.ctrlKey && !event.metaKey ? ['f', 'e', 'w', 'h'].indexOf(event.key.toLowerCase()) : -1;
        if ((event.key === 'F10' && !event.shiftKey) || shortcutIndex >= 0) {
            event.preventDefault(); event.stopImmediatePropagation(); rememberFocus();
            if (shortcutIndex >= 0) show(groups[shortcutIndex], true);
            else { closeMenus(); buttons[0].focus(); }
            return;
        }
        const active = bar.querySelector('.app-menu-group.active');
        if (!bar.contains(event.target) && !active) return;
        if (event.key === 'Escape') {
            event.preventDefault(); event.stopImmediatePropagation(); closeMenus(); restoreFocus(); savedFocus = null; return;
        }
        if (event.key === 'Tab') { closeMenus(); return; }
        const group = event.target.closest('.app-menu-group') || active;
        if (!group) return;
        const index = groups.indexOf(group);
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
            event.preventDefault(); event.stopImmediatePropagation();
            const next = groups[(index + (event.key === 'ArrowLeft' ? groups.length - 1 : 1)) % groups.length];
            if (active) show(next, true); else next.querySelector('.app-menu-button').focus();
        } else if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
            event.preventDefault(); event.stopImmediatePropagation();
            if (!active || event.target.classList.contains('app-menu-button')) { show(group, true, event.key === 'ArrowUp'); return; }
            const items = Array.from(group.querySelectorAll('.app-menu-item:not(:disabled)'));
            let next = items.indexOf(document.activeElement) + (event.key === 'ArrowUp' ? -1 : 1);
            if (event.key === 'Home') next = 0;
            if (event.key === 'End') next = items.length - 1;
            items[(next + items.length) % items.length]?.focus();
        }
    }, true);
    document.addEventListener('focusin', event => {
        if (!bar.contains(event.target)) savedFocus = null;
        else if (!savedFocus) rememberFocus(event.relatedTarget);
    });
    window.addEventListener('blur', () => { closeMenus(); savedFocus = null; });
    window.addEventListener('resize', () => closeMenus());

    function syncWindowState(state) {
        if (!state) return;
        maximized = !!state.maximized;
        document.body.classList.toggle('window-maximized', maximized);
        document.body.classList.toggle('window-fullscreen', !!state.fullscreen);
        refreshMenus();
    }
    document.getElementById('window-minimize').addEventListener('click', () => ipcRenderer.invoke('window:minimize'));
    document.getElementById('window-maximize').addEventListener('click', () => ipcRenderer.invoke('window:toggleMaximize').then(syncWindowState));
    document.getElementById('window-close').addEventListener('click', () => ipcRenderer.invoke('window:close'));
    ipcRenderer.on('window:state', (_event, state) => syncWindowState(state));
    void ipcRenderer.invoke('window:getState').then(syncWindowState);
    refreshMenus();
    const tabs = document.getElementById('editor-tabs');
    new ResizeObserver(() => tabs.querySelector('.active')?.scrollIntoView({ block: 'nearest', inline: 'nearest' })).observe(tabs);
    tabs.addEventListener('wheel', event => {
        if (tabs.scrollWidth > tabs.clientWidth && Math.abs(event.deltaY) > Math.abs(event.deltaX)) {
            tabs.scrollLeft += event.deltaY; event.preventDefault();
        }
    }, { passive: false });
    return { refreshMenus };
}
module.exports = { initTopChrome };
