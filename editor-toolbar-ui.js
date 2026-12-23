// Toolbar-only interaction layer. Commands and history remain owned by the editor.
function createEditorToolbarUi({ document, getEditor, getTabId, runCommand, beforeCommand, afterCommand, tableToolbar, refresh, t, modifier }) {
    const win = document.defaultView;
    const toolbar = document.getElementById('editor-toolbar');
    const panels = {
        'heading-menu': document.getElementById('heading-toolbar-submenu'),
        'text-color': document.getElementById('text-color-panel'),
        'text-highlight': document.getElementById('text-highlight-panel'),
        'make-link': document.getElementById('toolbar-link-panel')
    };
    let opened = null;
    const buttonFor = tool => toolbar.querySelector(`[data-tool="${tool}"]`);
    const snapshot = () => {
        const editor = getEditor();
        return editor?.editor ? { editor, tab: getTabId(), doc: editor.editor.state.doc, selection: editor.editor.state.selection } : null;
    };
    const isCurrent = saved => saved && saved.editor === getEditor() && saved.tab === getTabId() && saved.doc === saved.editor.editor.state.doc;
    function restore(saved) {
        if (!isCurrent(saved)) return false;
        const editor = saved.editor.editor;
        editor.view.dispatch(editor.state.tr.setSelection(saved.selection));
        return true;
    }
    function hide(tool, { focus = false } = {}) {
        if (!opened || (tool && opened.tool !== tool)) return;
        const previous = opened;
        opened = null;
        previous.panel.classList.remove('show');
        previous.trigger.setAttribute('aria-expanded', 'false');
        if (focus) {
            if (previous.keyboard) previous.trigger.focus({ preventScroll: true });
            else if (restore(previous.saved)) previous.saved.editor.editor.view.focus();
        }
    }
    function position() {
        if (!opened) return;
        const { panel, trigger } = opened;
        const rect = trigger.getBoundingClientRect();
        panel.style.left = `${Math.max(8, Math.min(rect.left - panel.offsetWidth - 8, win.innerWidth - panel.offsetWidth - 8))}px`;
        panel.style.top = `${Math.max(8, Math.min(rect.top, win.innerHeight - panel.offsetHeight - 8))}px`;
    }
    function show(tool, trigger = buttonFor(tool), keyboard = false) {
        const saved = snapshot();
        if (!saved || !saved.tab || trigger?.disabled) return;
        hide(); tableToolbar.hide();
        const panel = panels[tool];
        if (!panel) return;
        opened = { tool, trigger, panel, saved, keyboard };
        if (tool === 'text-color' || tool === 'text-highlight') {
            const current = saved.editor.editor.getAttributes(tool === 'text-color' ? 'textColor' : 'textHighlight')?.color || '';
            panel.querySelectorAll('[data-color]').forEach(b => b.setAttribute('aria-pressed', String(b.dataset.color === current)));
        }
        if (tool === 'make-link') {
            const { from, to } = saved.selection;
            const selected = saved.doc.textBetween(from, to, ' ');
            panel.querySelector('[name="label"]').value = selected;
            panel.querySelector('[name="href"]').value = /^(https?:\/\/|mailto:)/i.test(selected) ? selected : '';
        }
        panel.classList.add('show');
        trigger.setAttribute('aria-expanded', 'true');
        position();
        if (keyboard || tool === 'make-link') {
            (panel.querySelector('[aria-checked="true"]') || panel.querySelector('button:not(:disabled), input'))?.focus({ preventScroll: true });
        }
    }
    function execute(action, saved = opened?.saved) {
        if (saved && !restore(saved)) { hide(); return; }
        hide();
        beforeCommand();
        action();
        afterCommand();
        refresh();
    }
    // Preserve the ProseMirror selection for pointer users. Keyboard focus stays native.
    for (const host of [toolbar, ...Object.values(panels)]) {
        host.addEventListener('mousedown', event => {
            if (event.button === 0 && event.target.closest('button')) event.preventDefault();
        });
    }
    for (const button of document.querySelectorAll('#editor-toolbar [data-tool]')) {
        const tool = button.dataset.tool;
        if (panels[tool]) {
            button.setAttribute('aria-haspopup', tool === 'heading-menu' ? 'menu' : 'dialog');
            button.setAttribute('aria-controls', panels[tool].id);
            button.setAttribute('aria-expanded', 'false');
        }
        button.addEventListener('click', event => {
            event.stopPropagation();
            if (button.disabled) return;
            if (tool === 'table') { hide(); tableToolbar.toggle(button, { keyboard: event.detail === 0 }); return; }
            if (panels[tool]) {
                if (opened?.tool === tool) hide(undefined, { focus: true });
                else show(tool, button, event.detail === 0);
                return;
            }
            tableToolbar.hide();
            execute(() => runCommand(tool));
        });
    }
    for (const [tool, panel] of Object.entries(panels)) {
        panel.addEventListener('click', event => {
            event.stopPropagation();
            const button = event.target.closest('button');
            if (!button || button.disabled) return;
            if (button.hasAttribute('data-heading-level')) execute(() => runCommand('heading', { level: Number(button.dataset.headingLevel), set: true }));
            if (button.hasAttribute('data-color')) execute(() => {
                const editor = getEditor();
                if (tool === 'text-highlight') editor.setTextHighlight(button.dataset.color);
                else editor.setTextColor(button.dataset.color);
            });
        });
        panel.addEventListener('keydown', event => {
            if (event.target.matches('input')) return;
            const buttons = [...panel.querySelectorAll('button:not(:disabled)')].filter(b => b.getClientRects().length);
            const index = buttons.indexOf(document.activeElement);
            const stride = tool.startsWith('text-') ? 4 : 1;
            const step = { ArrowDown: stride, ArrowUp: -stride, ArrowRight: 1, ArrowLeft: -1 }[event.key];
            if (step != null || event.key === 'Home' || event.key === 'End') {
                event.preventDefault();
                const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + step + buttons.length) % buttons.length;
                buttons[next]?.focus();
            }
        });
    }
    panels['make-link'].querySelector('form').addEventListener('submit', event => {
        event.preventDefault();
        const form = event.currentTarget;
        const href = form.elements.href.value.trim();
        if (!href) return;
        execute(() => getEditor().insertLink(form.elements.label.value.trim() || href, href, { insertTrailingParagraph: false }));
        getEditor()?.editor.view.focus();
    });
    toolbar.addEventListener('keydown', event => {
        const buttons = [...toolbar.querySelectorAll('button:not(:disabled)')];
        const index = buttons.indexOf(event.target);
        if (index < 0) return;
        if (event.key === 'ArrowDown' || event.key === 'ArrowUp' || event.key === 'Home' || event.key === 'End') {
            event.preventDefault();
            const next = event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowDown' ? 1 : -1) + buttons.length) % buttons.length;
            buttons[next]?.focus();
        } else if (event.key === 'Escape') getEditor()?.editor.view.focus();
    });
    document.addEventListener('pointerdown', event => {
        if (opened && !opened.panel.contains(event.target) && !opened.trigger.contains(event.target)) hide();
    }, true);
    document.addEventListener('keydown', event => {
        if (opened && event.key === 'Escape' && !event.isComposing) {
            event.preventDefault(); event.stopImmediatePropagation(); hide(undefined, { focus: true });
        }
    }, true);
    document.addEventListener('focusin', event => {
        if (opened && !opened.panel.contains(event.target) && !opened.trigger.contains(event.target)) hide();
    });
    document.addEventListener('scroll', event => { if (opened && !opened.panel.contains(event.target)) position(); }, true);
    win.addEventListener('resize', position);
    win.addEventListener('blur', () => hide());

    // Ctrl/Cmd+Shift+S belongs to Save As in this application, not strikethrough.
    const shortcuts = { undo: 'Z', redo: 'Shift+Z', bold: 'B', underline: 'U', 'task-list': 'T', 'bullet-list': 'Shift+8', 'ordered-list': 'Shift+7', blockquote: 'Shift+B', 'code-block': 'Alt+C' };
    const staticLabels = {
        undo: '撤销', redo: '重做', 'bullet-list': '无序列表', 'ordered-list': '有序列表',
        bold: '加粗', underline: '下划线', strike: '删除线', 'insert-date': '插入当前日期'
    };
    function shortcutTitle(label, shortcut) {
        const keys = modifier + '+' + shortcut;
        return document.documentElement.lang === 'en' ? `${label} (${keys})` : `${label}（${keys}）`;
    }
    function refreshLabels() {
        for (const b of document.querySelectorAll('#editor-toolbar [data-tool]')) {
            const shortcut = shortcuts[b.dataset.tool];
            const key = staticLabels[b.dataset.tool];
            const label = key ? t(key) : b.title.replace(/(?:（.*）| \(.*\))$/, '');
            b.title = shortcut ? shortcutTitle(label, shortcut) : label;
            b.setAttribute('aria-label', b.title);
            if (shortcut) b.setAttribute('aria-keyshortcuts', `${modifier === 'Cmd' ? 'Meta' : 'Control'}+${shortcut}`);
        }
        if (opened && !isCurrent(opened.saved)) hide();
        for (const b of panels['heading-menu'].querySelectorAll('[data-heading-level]')) {
            const level = Number(b.dataset.headingLevel);
            b.title = level ? shortcutTitle(b.textContent, level) : t('正文');
            if (level) b.setAttribute('aria-keyshortcuts', `${modifier === 'Cmd' ? 'Meta' : 'Control'}+${level}`);
        }
        panels['make-link'].querySelector('.toolbar-panel-title').textContent = t('插入链接');
        panels['make-link'].querySelector('button[type="submit"]').textContent = t('插入链接');
        for (const [name, label] of [['label', '显示文字'], ['href', '链接地址']]) {
            const input = panels['make-link'].querySelector(`[name="${name}"]`);
            input.setAttribute('aria-label', t(label));
            input.parentElement.firstChild.textContent = t(label);
        }
    }
    return { hide, show, refresh: refreshLabels };
}

module.exports = { createEditorToolbarUi };
